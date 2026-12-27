import { Prisma, type Reservation } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import {
  CATEGORIA_ANTICIPO_SIN_RESPUESTA,
  CATEGORIA_SOBRANTE_DEL_ANTICIPO,
  motivoDelSobrante,
} from '@/services/moneyCases/anticiposSinRespuesta'
import { CATEGORIA_DEVOLUCION_RECHAZADA } from '@/services/moneyCases/depositosRechazados'
import { avisoDelReclamoDeCita, reclamaTodo } from '@/services/payments/avisoDelReclamoDeCita'
import { etapaDelReclamo, type Etapa } from '@/services/payments/avisoDelReclamoDeVenta'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '@/services/payments/devolucionDelDeposito'
import type { DisputeState } from '@/services/payments/providers/provider.interface'
import {
  aQuienSeAvisa,
  casoAbierto,
  casoCerrado,
  comoQuedaElCaso,
  crearAvisos,
  emitirAvisos,
  esLecturaVieja,
  type Lectura,
  laPedida,
  tocaAvisar,
  terminoBien,
} from '@/services/payments/reclamoDeVenta'
import { depositoSinDecidir, descontadoEnSusCuentas, enPesos, palabraDelDeposito } from '@/services/reservation/preguntaDelAnticipo'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

/**
 * hz:0e9fdf20:D5: un cliente le reclama a su banco lo que pagó al reservar una cita o una clase. La cita queda como dice el banco:
 *
 *  - Le retiró el dinero al negocio ⇒ «En disputa» (`DISPUTED`) y sin devolución pedida: ni se descuenta en la caja ni se devuelve.
 *  - Lo perdió ⇒ «Reembolsado» sin `refundStatus`: se lo regresó el banco, no es una devolución.
 *  - Lo ganó ⇒ como estaba, que se guarda en el caso del reclamo.
 *
 * Es lo único que pone o quita `DISPUTED`. En qué va cada reclamo vive en su caso de dinero, igual que en `reclamoDeVenta.ts`: cerrado
 * mientras el banco decide o si terminó bien, y abierto si se perdió, si Stripe dijo algo que no conocemos, si no se encontró la cita o si
 * espera a otro reclamo del mismo pago. El dueño y los gerentes se enteran en cada etapa, una vez (`avisoDelReclamoDeCita.ts`).
 *
 * Si lo ganó y todavía hay que decidir qué se hace con ese dinero, nace otro caso (`reclamo-ganado:<id>`): el del reclamo pudo cerrarse
 * meses antes, y uno cerrado no se reabre ni vuelve a sonar.
 *
 * Con más de un reclamo del mismo pago (extremadamente raro) la cita puede no quedar como el dinero: perdido uno, abierto otro y luego
 * ganado el primero, o dos por partes que juntos cubren todo. Ahí no se adivina: un caso (`reclamos-del-mismo-pago:<pago>`) lo coteja una
 * persona con Stripe enfrente.
 */
export const CATEGORIA_RECLAMO_DE_CITA = 'DEPOSIT_DISPUTED'
const llave = (disputeId: string) => `reclamo:${disputeId}`
const GANADO_POR_DECIDIR = 'reclamo-ganado:'
const PARA_COTEJAR = 'reclamos-del-mismo-pago:'
/** Los estados del banco en que el negocio no tiene ese dinero. */
const SIGUE_FUERA: Array<string | null> = ['needs_response', 'under_review', 'lost']

/** En `expectedState` del caso, desde que la cita cambió por este reclamo. Se queda ahí: dice que el reclamo es el que la movió. */
export type ComoEstaba = { depositStatus: 'PAID' | 'FORFEITED'; refundStatus: 'PENDING' | 'FAILED' | null }
/**
 * `observedState`. `etapa: null` = todavía sin cita, o espera a otro reclamo del mismo pago: caso abierto, y se reintenta cada hora. El que
 * espera sí se avisa (`avisada`): cada reclamo se contesta por separado y tiene su propia fecha límite.
 */
export type Visto = {
  estado: string | null
  etapa: Etapa | null
  avisada: Etapa | null
  pedida?: string | null
  limite: string | null
  razon: string | null
  leida?: string
}

/** Los casos de ese pago que ya no tienen qué resolver. El de lo devuelto por fuera (`devolucionesPorFuera.ts`) no: lo coteja una persona. */
const SE_CIERRAN = [
  CATEGORIA_COBRO_EN_CANCELADA,
  CATEGORIA_DEVOLUCION_TARDA,
  CATEGORIA_DEVOLUCION_RECHAZADA,
  CATEGORIA_ANTICIPO_SIN_APLICAR,
  CATEGORIA_ANTICIPO_SIN_RESPUESTA,
  CATEGORIA_SOBRANTE_DEL_ANTICIPO,
]
const YA_NO_SE_RESUELVE_AQUI =
  'El cliente reclamó este pago a su banco: ya no se devuelve ni se descuenta desde aquí. Si el banco le da la razón al negocio, se abre otro caso.'

const alDia = (r: DisputeState, visto: Visto | undefined, lectura: Lectura) =>
  visto
    ? esLecturaVieja(lectura, visto.leida) || (visto.estado === r.status && visto.etapa !== null && !tocaAvisar(r, visto))
    : terminoBien(etapaDelReclamo(r.status))

/** Los reclamos de citas y clases de UNA cuenta. Uno que truena no frena a los demás, pero al final lanza (como `aplicarReclamosDeVentas`). */
export async function aplicarReclamosDeCitas(
  cuenta: { id: string; venueId: string },
  reclamos: DisputeState[],
  ahora: Date,
  lectura: Lectura = { empezo: ahora, termino: ahora },
): Promise<void> {
  if (reclamos.length === 0) return
  const casos = await prisma.moneyAnomaly.findMany({
    where: { category: CATEGORIA_RECLAMO_DE_CITA, stripeEventId: { in: reclamos.map(r => llave(r.id)) } },
    select: { stripeEventId: true, observedState: true },
    take: reclamos.length,
  })
  const vistos = new Map(casos.map(c => [c.stripeEventId, c.observedState as unknown as Visto]))
  const porVer = reclamos.filter(r => !alDia(r, vistos.get(llave(r.id)), lectura))
  if (porVer.length === 0) return
  const aQuien = await aQuienSeAvisa(cuenta.venueId)
  const fallas: unknown[] = []
  for (const reclamo of porVer) {
    try {
      await aplicar(cuenta, reclamo, aQuien, ahora, lectura)
    } catch (error) {
      logger.error('❌ [RECLAMOS] No se pudo aplicar el reclamo de una cita', { disputeId: reclamo.id, venueId: cuenta.venueId, error })
      fallas.push(error)
    }
  }
  if (fallas.length > 0) throw fallas[0]
}

const CITA = {
  id: true,
  confirmationCode: true,
  status: true,
  depositStatus: true,
  refundStatus: true,
  depositRequestedAt: true,
  depositAmount: true,
  depositSettledAt: true,
  startsAt: true,
  classSession: { select: { startsAt: true, status: true } },
  guestName: true,
  customer: { select: { firstName: true, lastName: true } },
} satisfies Prisma.ReservationSelect
type Cita = Prisma.ReservationGetPayload<{ select: typeof CITA }>

/** La cita de ese pago, tomada. Por el pago y nunca por la metadata: el depósito se muda al cambiar de clase. */
async function tomarCita(tx: Prisma.TransactionClient, venueId: string, depositProcessorRef: string | null): Promise<Cita | null> {
  if (!depositProcessorRef) return null
  const vista = await tx.reservation.findFirst({ where: { venueId, depositProcessorRef }, select: { id: true } })
  if (!vista) return null
  await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${vista.id} AND "venueId" = ${venueId} FOR UPDATE`
  return tx.reservation.findFirst({ where: { id: vista.id, venueId, depositProcessorRef }, select: CITA })
}

const montos = (r: DisputeState) => ({
  importeCents: r.amountCents,
  cargoCents: r.chargeAmountCents,
  devueltoCents: r.amountRefundedCents,
  moneda: r.currency,
})

type Cambio = Pick<Reservation, 'depositStatus' | 'refundStatus'> & { depositRefundedAt?: Date | null }

/** Lo que el banco cambia de la cita, o `null` si nada. `estaba`: cómo la encontró ESTE reclamo; otro del mismo pago no la saca de ahí. */
function loQueCambia(cita: Cita, r: DisputeState, etapa: Etapa, estaba: ComoEstaba | undefined, ahora: Date): Cambio | null {
  const enDisputa = !!estaba && cita.depositStatus === 'DISPUTED'
  const perdida = !!estaba && cita.depositStatus === 'REFUNDED' && !cita.refundStatus
  const porTodo = reclamaTodo(montos(r))

  // Perdido por una parte sólo si lo devuelto por fuera al final no llegó (el reclamo la detiene): el negocio se queda con el resto.
  if (etapa === 'GANADO' || (etapa === 'PERDIDO' && !porTodo)) {
    if (!estaba || !(enDisputa || perdida)) return null
    // Retenido por «No asistió» o por cancelar, y luego sí vino: ya no hay por qué quedárselo.
    const seRetiene = estaba.depositStatus === 'FORFEITED' && (cita.status === 'CANCELLED' || cita.status === 'NO_SHOW')
    return { depositStatus: seRetiene ? 'FORFEITED' : 'PAID', refundStatus: estaba.refundStatus, depositRefundedAt: null }
  }
  const loTieneElNegocio =
    (cita.depositStatus === 'PAID' || cita.depositStatus === 'FORFEITED') && cita.refundStatus !== 'SUCCEEDED' && porTodo
  // El número de devolución, los intentos y su fecha se quedan: si gana, la devolución sigue donde iba.
  if (etapa === 'RETIRADO' && loTieneElNegocio) return { depositStatus: 'DISPUTED', refundStatus: null }
  if (etapa === 'PERDIDO' && (loTieneElNegocio || enDisputa))
    return { depositStatus: 'REFUNDED', refundStatus: null, depositRefundedAt: ahora }
  return null
}

/**
 * Ganado, y la cita ya volvió a como estaba: qué falta decidir de ese dinero y cuánto es, o `null` si nada. No hay excepción para quien
 * pagó todo: si le bajaron el precio, su cuenta sale por lo que pagó y lo descuenta completo (hz:0e9fdf20:D8).
 */
async function loQueFaltaDecidir(
  tx: Prisma.TransactionClient,
  venueId: string,
  cita: Cita,
  r: DisputeState,
  ahora: Date,
  leDijoQueLoCobrara: boolean,
): Promise<{ motivo: string; amount: Prisma.Decimal } | null> {
  const { id: reservationId, status, classSession, refundStatus, depositAmount: amount } = cita
  // Su devolución sigue sola; y si Stripe dice que ya se le regresó todo, la marca `devolucionesPorFuera.ts`, si tiene menos de 75 días.
  if (!amount || refundStatus === 'PENDING' || r.amountRefundedCents >= r.chargeAmountCents) return null
  if (refundStatus === 'FAILED') {
    const motivo = `La devolución de ${enPesos(amount)} que se había pedido no salió, y el banco le dio la razón al negocio: pregunta si ya se la regresó por otra vía. Si no, que lo haga, o explica por qué no`
    return { motivo, amount }
  }
  if (cita.depositStatus !== 'PAID' || cita.depositSettledAt) return null

  const falta = (porque: string) => ({
    motivo: `El banco le dio la razón al negocio y regresa el ${palabraDelDeposito(cita)}, pero falta decidir ${enPesos(amount)}: ${porque}. Pide que lo decidan en su reserva y cierra este caso`,
    amount,
  })
  if (status === 'CHECKED_IN' || status === 'COMPLETED') {
    const descontado = await descontadoEnSusCuentas(tx, { venueId, reservationId })
    // Al retirárselo, el aviso le dijo al negocio que se los cobrara aparte: si lo hizo, el cliente pagó dos veces.
    if (descontado.gte(amount))
      return leDijoQueLoCobrara
        ? {
            motivo: `El banco le dio la razón al negocio y su cuenta ya traía descontados los ${enPesos(amount)}: pregunta si mientras tanto se lo cobraron aparte al cliente. Si sí, que le regresen justo eso; si no, cierra este caso`,
            amount,
          }
        : null
    if (descontado.isZero()) return falta('ya vino y su cuenta no se los descontó')
    return { motivo: motivoDelSobrante(cita, amount, descontado), amount: amount.minus(descontado) }
  }
  if (status === 'NO_SHOW' && classSession?.status === 'CANCELLED') return falta('no asistió, y su clase se canceló')
  const porque =
    status === 'CANCELLED'
      ? 'se canceló'
      : status === 'NO_SHOW'
        ? 'no asistió'
        : (classSession ?? cita).startsAt <= ahora
          ? 'ya empezó y nadie ha dicho qué pasó en la caja'
          : null
  return porque && (await depositoSinDecidir(tx, { venueId, reservationId })) ? falta(porque) : null
}

const BITACORA: Partial<Record<Etapa, string>> = {
  RETIRADO: 'RESERVATION_DEPOSIT_DISPUTED',
  PERDIDO: 'RESERVATION_DEPOSIT_DISPUTE_LOST',
  GANADO: 'RESERVATION_DEPOSIT_DISPUTE_WON',
}

const verReserva = (reservationId: string) => ({
  entityType: 'ReservationDepositDispute',
  entityId: reservationId,
  actionUrl: `reservations/${reservationId}`,
  actionLabel: 'Ver reserva',
})

/** Un reclamo que cambió: la cita, su caso y sus avisos quedan juntos o no queda nada. Orden de candados: cita → caso. */
async function aplicar(
  cuenta: { id: string; venueId: string },
  r: DisputeState,
  { destinatarios, zona }: Awaited<ReturnType<typeof aQuienSeAvisa>>,
  ahora: Date,
  lectura: Lectura,
): Promise<void> {
  const { venueId } = cuenta
  const hecho = await withDeadlockRetry(
    async tx => {
      const cita = await tomarCita(tx, venueId, r.paymentIntentId)
      const reservationId = cita?.id ?? null
      await abrirCasos(tx, [
        {
          category: CATEGORIA_RECLAMO_DE_CITA,
          key: llave(r.id),
          venueId,
          reservationId,
          amount: r.currency === 'MXN' ? new Prisma.Decimal(r.amountCents).div(100) : null,
          expectedState: { disputeId: r.id, paymentIntentId: r.paymentIntentId, merchantId: cuenta.id },
          observedState: { estado: null, etapa: null, avisada: null, limite: null, razon: null } satisfies Visto,
        },
      ])
      const [caso] = await tx.$queryRaw<
        Array<{ id: string; expectedState: { comoEstaba?: ComoEstaba }; observedState: Visto; loCerroAlguien: boolean }>
      >`
        SELECT id, "expectedState", "observedState",
               ("resolvedAt" IS NOT NULL AND "resolvedBy" IS DISTINCT FROM 'SYSTEM') AS "loCerroAlguien"
        FROM "MoneyAnomaly"
        WHERE "stripeEventId" = ${llave(r.id)} AND category = ${CATEGORIA_RECLAMO_DE_CITA}
        FOR UPDATE`
      const antes = caso.observedState
      if (alDia(r, antes, lectura)) return null

      const { comoEstaba } = caso.expectedState
      const delBanco = etapaDelReclamo(r.status)
      // Otro reclamo del mismo pago ya la tiene en disputa. Si ése se gana, la cita vuelve a «Pagado» con este dinero todavía retirado.
      const esperaAOtro = delBanco === 'RETIRADO' && cita?.depositStatus === 'DISPUTED' && !comoEstaba
      const etapa = cita && !esperaAOtro ? delBanco : null
      const cambio = cita && etapa && loQueCambia(cita, r, etapa, comoEstaba, ahora)
      let expectedState: Prisma.InputJsonObject = caso.expectedState
      if (cambio) {
        await tx.reservation.update({ where: { id: cita.id }, data: cambio })
        if (cambio.depositStatus === 'DISPUTED' || cambio.depositStatus === 'REFUNDED') {
          await tx.moneyAnomaly.updateMany({
            where: {
              reservationId: cita.id,
              resolvedAt: null,
              OR: [
                { category: { in: SE_CIERRAN } },
                // El de ESTE reclamo no: si lo que llegó es una lectura vieja, al volver a ganar ya no nacería.
                {
                  category: CATEGORIA_RECLAMO_DE_CITA,
                  stripeEventId: { startsWith: GANADO_POR_DECIDIR, not: GANADO_POR_DECIDIR + r.id },
                },
              ],
            },
            data: casoCerrado(ahora, YA_NO_SE_RESUELVE_AQUI),
          })
          if (cita.depositStatus !== 'DISPUTED')
            expectedState = { ...expectedState, comoEstaba: { depositStatus: cita.depositStatus, refundStatus: cita.refundStatus } }
        }
      }
      // Por lo que dice el banco y no por `etapa`: el que espera a otro también se avisa, y no se repite cuando toma la cita.
      const toca = cita && tocaAvisar(r, antes)
      // Sólo si ESTE reclamo la dejó en disputa, ahora o en otra vuelta, el aviso dice qué cobrarle.
      const laMovio = 'comoEstaba' in expectedState
      // Los otros reclamos del mismo pago se miran en su caso: el que retiró o perdió sólo una parte no cambia la cita.
      const otros = cita
        ? await tx.moneyAnomaly.findMany({
            where: {
              venueId,
              category: CATEGORIA_RECLAMO_DE_CITA,
              id: { not: caso.id },
              expectedState: { path: ['paymentIntentId'], equals: r.paymentIntentId! },
            },
            select: { expectedState: true, observedState: true },
            take: 100,
          })
        : []
      if (cita && otros.length > 0)
        await abrirCasos(tx, [
          {
            category: CATEGORIA_RECLAMO_DE_CITA,
            key: PARA_COTEJAR + r.paymentIntentId,
            venueId,
            reservationId,
            amount: new Prisma.Decimal(r.chargeAmountCents).div(100),
            // Sin `paymentIntentId`: con él se contaría como otro reclamo.
            expectedState: {
              venueId,
              reservationId,
              confirmationCode: cita.confirmationCode,
              pago: r.paymentIntentId,
              motivo:
                'Este pago tiene más de un reclamo al banco: revisa en Stripe cuánto le retiraron y cuánto le regresaron al negocio, y que su reserva diga lo mismo. Ciérralo cuando los dos terminen',
            },
            observedState: { estado: cita.status, deposito: cita.depositAmount?.toFixed(2) ?? null },
          },
        ])
      const retiradoPorOtro = otros.some(o => SIGUE_FUERA.includes((o.observedState as unknown as Visto).estado))
      // Con otro todavía abierto el banco sigue teniendo ese dinero, así que le toca al último que se gana. Ése pudo no mover la cita: la
      // regresó el que la tenía. Por eso basta con que alguno la haya movido.
      const seMovio = laMovio || otros.some(o => 'comoEstaba' in (o.expectedState as Prisma.JsonObject))
      if (cita && etapa === 'GANADO' && antes.etapa !== etapa && seMovio && !retiradoPorOtro) {
        const queda = { ...cita, ...cambio }
        const leDijoQueLoCobrara = antes.avisada === 'RETIRADO' || antes.avisada === 'PERDIDO'
        const falta = await loQueFaltaDecidir(tx, venueId, queda, r, ahora, leDijoQueLoCobrara)
        if (falta)
          await abrirCasos(tx, [
            {
              category: CATEGORIA_RECLAMO_DE_CITA,
              key: GANADO_POR_DECIDIR + r.id,
              venueId,
              reservationId,
              amount: falta.amount,
              expectedState: {
                venueId,
                reservationId,
                confirmationCode: cita.confirmationCode,
                disputeId: r.id,
                motivo: falta.motivo,
              },
              observedState: { estado: queda.status, devolucion: queda.refundStatus, deposito: cita.depositAmount!.toFixed(2) },
            },
          ])
      }
      const descontado = toca ? await descontadoEnSusCuentas(tx, { venueId, reservationId: cita.id }) : new Prisma.Decimal(0)
      const texto =
        toca &&
        avisoDelReclamoDeCita({
          ...montos(r),
          etapa: delBanco,
          nombre: nombreDeLaClienta(cita.customer) || cita.guestName || null,
          palabra: palabraDelDeposito(cita),
          contestado: r.status.endsWith('under_review'),
          limite: r.dueBy,
          zona,
          ahora,
          devolucion: (comoEstaba ?? cita).refundStatus,
          descontadoCents: descontado.mul(100).toNumber(),
          yaEnSuCuenta: laMovio && descontado.gt(0),
          // «Confirmada» no basta: una cita pasada con depósito sin decidir se queda así.
          porVenir: laMovio && (cita.status === 'PENDING' || cita.status === 'CONFIRMED') && cita.startsAt > ahora,
          // Del caso y no de `falta`: el aviso puede salir en otra vuelta, si cuando se ganó no había a quién.
          porDecidir:
            delBanco === 'GANADO' &&
            (await tx.moneyAnomaly.count({
              where: { stripeEventId: GANADO_POR_DECIDIR + r.id, category: CATEGORIA_RECLAMO_DE_CITA, resolvedAt: null },
            })) > 0,
          retiradoPorOtro,
        })
      const avisos = texto ? await crearAvisos(tx, { venueId, venta: verReserva(cita.id), texto, a: destinatarios }) : []
      const observedState = {
        estado: r.status,
        etapa,
        avisada: avisos.length > 0 ? delBanco : antes.avisada,
        pedida: laPedida(r, antes, avisos.length > 0),
        limite: r.dueBy?.toISOString() ?? null,
        razon: r.reason,
        leida: lectura.termino.toISOString(),
      } satisfies Visto
      const queda = etapa ? comoQuedaElCaso(etapa, caso.loCerroAlguien, ahora) : casoAbierto(ahora)
      await tx.moneyAnomaly.update({
        where: { id: caso.id },
        data: { reservationId, expectedState, observedState, ...(antes.etapa === etapa ? {} : queda) },
      })
      return cita && { cita, avisos, movida: cambio && etapa && { etapa, queda: cambio.depositStatus } }
    },
    { etiqueta: 'aplicarReclamoDeCita' },
  )
  if (!hecho) return
  const { cita, avisos, movida } = hecho
  if (movida)
    void logAction({
      staffId: null,
      venueId,
      action: BITACORA[movida.etapa]!,
      entity: 'Reservation',
      entityId: cita.id,
      data: {
        confirmationCode: cita.confirmationCode,
        disputeId: r.id,
        depositStatus: { antes: cita.depositStatus, queda: movida.queda },
        source: 'SYSTEM',
      },
    })
  await emitirAvisos(venueId, verReserva(cita.id), avisos)
}
