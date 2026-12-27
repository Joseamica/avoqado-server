import { Prisma, type Reservation } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import { CATEGORIA_ANTICIPO_SIN_RESPUESTA, CATEGORIA_SOBRANTE_DEL_ANTICIPO } from '@/services/moneyCases/anticiposSinRespuesta'
import { CATEGORIA_DEVOLUCION_RECHAZADA } from '@/services/moneyCases/depositosRechazados'
import { etapaDelReclamo, type Etapa } from '@/services/payments/avisoDelReclamoDeVenta'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '@/services/payments/devolucionDelDeposito'
import type { DisputeState } from '@/services/payments/providers/provider.interface'
import { casoAbierto, casoCerrado, comoQuedaElCaso, terminoBien } from '@/services/payments/reclamoDeVenta'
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
 * espera a otro reclamo del mismo pago.
 */
export const CATEGORIA_RECLAMO_DE_CITA = 'DEPOSIT_DISPUTED'
const llave = (disputeId: string) => `reclamo:${disputeId}`

/** En `expectedState` del caso, desde que la cita cambió por este reclamo. Se queda ahí: dice que el reclamo es el que la movió. */
export type ComoEstaba = { depositStatus: 'PAID' | 'FORFEITED'; refundStatus: 'PENDING' | 'FAILED' | null }
/** `observedState`. `etapa: null` = todavía sin cita, o espera a otro reclamo del mismo pago: caso abierto, y se reintenta cada hora. */
export type Visto = { estado: string | null; etapa: Etapa | null; avisada: Etapa | null; limite: string | null; razon: string | null }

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

const alDia = (r: DisputeState, visto: Visto | undefined) =>
  visto ? visto.estado === r.status && visto.etapa !== null : terminoBien(etapaDelReclamo(r.status))

/** Los reclamos de citas y clases de UNA cuenta. Uno que truena no frena a los demás, pero al final lanza (como `aplicarReclamosDeVentas`). */
export async function aplicarReclamosDeCitas(
  cuenta: { id: string; venueId: string },
  reclamos: DisputeState[],
  ahora: Date,
): Promise<void> {
  if (reclamos.length === 0) return
  const casos = await prisma.moneyAnomaly.findMany({
    where: { category: CATEGORIA_RECLAMO_DE_CITA, stripeEventId: { in: reclamos.map(r => llave(r.id)) } },
    select: { stripeEventId: true, observedState: true },
    take: reclamos.length,
  })
  const vistos = new Map(casos.map(c => [c.stripeEventId, c.observedState as unknown as Visto]))
  const fallas: unknown[] = []
  for (const reclamo of reclamos) {
    if (alDia(reclamo, vistos.get(llave(reclamo.id)))) continue
    try {
      await aplicar(cuenta, reclamo, ahora)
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

type Cambio = Pick<Reservation, 'depositStatus' | 'refundStatus'> & { depositRefundedAt?: Date | null }

/** Lo que el banco cambia de la cita, o `null` si nada. `estaba`: cómo la encontró ESTE reclamo; otro del mismo pago no la saca de ahí. */
function loQueCambia(cita: Cita, r: DisputeState, etapa: Etapa, estaba: ComoEstaba | undefined, ahora: Date): Cambio | null {
  const enDisputa = !!estaba && cita.depositStatus === 'DISPUTED'
  const perdida = !!estaba && cita.depositStatus === 'REFUNDED' && !cita.refundStatus
  // 90 %: una comisión no lo hace «por una parte». Lo que ya se devolvió por fuera también cuenta. En otra moneda no se puede comparar con
  // el cargo, que siempre es en MXN: cuenta como por todo.
  const porTodo = r.currency !== 'MXN' || (r.amountRefundedCents + r.amountCents) * 10 >= r.chargeAmountCents * 9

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

const BITACORA: Partial<Record<Etapa, string>> = {
  RETIRADO: 'RESERVATION_DEPOSIT_DISPUTED',
  PERDIDO: 'RESERVATION_DEPOSIT_DISPUTE_LOST',
  GANADO: 'RESERVATION_DEPOSIT_DISPUTE_WON',
}

/** Un reclamo que cambió: la cita y su caso quedan juntos o no queda nada. Orden de candados: cita → caso. */
async function aplicar(cuenta: { id: string; venueId: string }, r: DisputeState, ahora: Date): Promise<void> {
  const { venueId } = cuenta
  const movida = await withDeadlockRetry(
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
      if (alDia(r, antes)) return null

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
            where: { reservationId: cita.id, category: { in: SE_CIERRAN }, resolvedAt: null },
            data: casoCerrado(ahora, YA_NO_SE_RESUELVE_AQUI),
          })
          if (cita.depositStatus !== 'DISPUTED')
            expectedState = { ...expectedState, comoEstaba: { depositStatus: cita.depositStatus, refundStatus: cita.refundStatus } }
        }
      }
      const observedState = {
        estado: r.status,
        etapa,
        avisada: antes.avisada,
        limite: r.dueBy?.toISOString() ?? null,
        razon: r.reason,
      } satisfies Visto
      const queda = etapa ? comoQuedaElCaso(etapa, caso.loCerroAlguien, ahora) : casoAbierto(ahora)
      await tx.moneyAnomaly.update({
        where: { id: caso.id },
        data: { reservationId, expectedState, observedState, ...(antes.etapa === etapa ? {} : queda) },
      })
      return cambio && etapa && { cita, etapa, queda: cambio.depositStatus }
    },
    { etiqueta: 'aplicarReclamoDeCita' },
  )
  if (movida)
    void logAction({
      staffId: null,
      venueId,
      action: BITACORA[movida.etapa]!,
      entity: 'Reservation',
      entityId: movida.cita.id,
      data: {
        confirmationCode: movida.cita.confirmationCode,
        disputeId: r.id,
        depositStatus: { antes: movida.cita.depositStatus, queda: movida.queda },
        source: 'SYSTEM',
      },
    })
}
