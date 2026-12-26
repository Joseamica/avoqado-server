import { Prisma, type Reservation } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { abrirCasos, type CasoNuevo } from '@/services/moneyCases/abrirCasos'
import { CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import { CATEGORIA_SOBRANTE_DEL_ANTICIPO } from '@/services/moneyCases/anticiposSinRespuesta'
import { CATEGORIA_DEVOLUCION_RECHAZADA } from '@/services/moneyCases/depositosRechazados'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '@/services/payments/devolucionDelDeposito'
import { getProvider } from '@/services/payments/provider-registry'
import { fromStripeAmount } from '@/services/payments/providers/money'
import type { AccountRefund } from '@/services/payments/providers/provider.interface'
import { CUENTA, recorrerCuentasDeStripe, type CuentaDeStripe } from '@/services/payments/recorrerCuentasDeStripe'
import { enPesos, whereCuentaQueLoDescuenta, whereDepositoSinDecidir } from '@/services/reservation/preguntaDelAnticipo'
import prisma from '@/utils/prismaClient'
import { withSerializableRetry } from '@/utils/serializableRetry'

/**
 * El negocio devolvió un depósito desde su PROPIO Stripe (hz:0e9fdf20:D6). Sin esto la cita seguía en «Pagado» y al llegar se le
 * descontaba un dinero que ya se le había regresado.
 *
 *  - Devuelto completo ⇒ la cita queda «Reembolsado» y su cuenta nace sin descuento. También si Avoqado ya no pudo devolverlo (`FAILED`,
 *    que no se reintenta). La devolución que Avoqado pidió y sigue en camino (`PENDING`) es de `devolucionDelDeposito.ts`: no se toca.
 *  - Devuelto en parte, o ya descontado en la caja (en su cuenta o cobrándole sólo lo que faltaba) ⇒ la cita no cambia y cada devolución
 *    deja su caso de dinero.
 *  - Una devolución que ya se daba por hecha no llegó ⇒ otro caso: Stripe dice primero «hecha» y días después «fallida» o «cancelada».
 *
 * El caso dice qué pasó, nunca cuánto cobrar (founder, 25-dic-2026: «B»): Avoqado no ve lo que se cobró en la caja, y la cita o la cuenta
 * pueden cambiar después. Sólo se cierra solo lo que ya quedó saldado.
 *
 * Lee Stripe en la tarea de cada hora: una vuelta perdida la cubre la siguiente. Una sola cita, además, justo antes de decirle al CLIENTE
 * qué pasa con su dinero (`ponerAlDiaLoDevuelto`).
 */
export const CATEGORIA_DEVUELTO_POR_FUERA = 'DEPOSIT_REFUNDED_OUTSIDE_AVOQADO'

/** Stripe deja una pendiente hasta 45 días y el banco la puede rebotar hasta 30 después, como en `devolucionDeVenta.ts`. */
const DIAS_ATRAS = 75
const desdeCuando = () => new Date(Date.now() - DIAS_ATRAS * 24 * 60 * 60_000)
const LIMITES = { timeoutMs: 20_000, maxNetworkRetries: 1 }

const POR_DEVOLVER = {
  depositStatus: { in: ['PAID', 'FORFEITED'] },
  OR: [{ refundStatus: null }, { refundStatus: 'FAILED' }],
} satisfies Prisma.ReservationWhereInput
/** «Le cobramos sólo lo que faltaba»: se lo descontaron en la caja, sin cuenta en Avoqado. Con la devolución pedida, le cobraron todo. */
const LO_COBRARON_EN_LA_CAJA = { depositSettledAt: { not: null }, refundStatus: null } satisfies Prisma.ReservationWhereInput
const REEMBOLSADA = { depositStatus: 'REFUNDED' } satisfies Prisma.ReservationWhereInput

/** Una cuenta suya ya descontó el depósito y sigue contando: viva, o juntada con otra. */
const yaSeLoDescontaron = (): Prisma.OrderWhereInput => {
  const { status, ...loDescuenta } = whereCuentaQueLoDescuenta()
  return { ...loDescuenta, OR: [{ status }, { mergedIntoOrderId: { not: null } }] }
}

/** Los casos de este depósito que se acaban al regresar completo. Los de «sin respuesta» y «sobró» se cierran solos. */
const SE_CIERRAN = [
  CATEGORIA_DEVUELTO_POR_FUERA,
  CATEGORIA_DEVOLUCION_RECHAZADA,
  CATEGORIA_DEVOLUCION_TARDA,
  CATEGORIA_COBRO_EN_CANCELADA,
  CATEGORIA_ANTICIPO_SIN_APLICAR,
]

const CITA = {
  id: true,
  venueId: true,
  confirmationCode: true,
  status: true,
  depositStatus: true,
  depositProcessorRef: true,
  startsAt: true,
} satisfies Prisma.ReservationSelect
type Cita = Prisma.ReservationGetPayload<{ select: typeof CITA }>

/** Devuelve cuántas citas quedaron «Reembolsado». Un error al leer las cuentas de la base sale; una cuenta o una cita que falla, no. */
export async function registrarDevolucionesPorFuera(): Promise<number> {
  let devueltas = 0
  const { fallidas } = await recorrerCuentasDeStripe({
    where: { reservations: { some: { depositProcessorRef: { not: null }, OR: [POR_DEVOLVER, REEMBOLSADA] } } },
    porCuenta: async cuenta => {
      const suyas = await revisarCuenta(cuenta)
      devueltas += suyas
    },
  })
  if (fallidas.length > 0)
    logger.warn(
      `⚠️ [RESERVATION DEPOSIT] ${fallidas.length} cuenta(s) de Stripe sin leer sus devoluciones; se repite en la siguiente vuelta`,
      {
        cuentas: fallidas.map(f => ({ id: f.comercio.id, venueId: f.comercio.venueId, error: (f.error as Error)?.message })),
      },
    )
  return devueltas
}

async function revisarCuenta(cuenta: CuentaDeStripe): Promise<number> {
  const porCobro = new Map<string, AccountRefund[]>()
  for (const d of await getProvider(cuenta).listAccountRefunds(cuenta, { createdSince: desdeCuando() }, LIMITES))
    if (d.paymentIntentId) porCobro.set(d.paymentIntentId, [...(porCobro.get(d.paymentIntentId) ?? []), d])
  if (porCobro.size === 0) return 0

  // Un cobro es de una sola cita: el cambio de clase se lo lleva a la nueva.
  const citas = await prisma.reservation.findMany({
    where: { ecommerceMerchantId: cuenta.id, depositProcessorRef: { in: [...porCobro.keys()] }, OR: [POR_DEVOLVER, REEMBOLSADA] },
    select: CITA,
    take: porCobro.size,
  })
  let devueltas = 0
  for (const cita of citas) {
    try {
      if (await registrar(cita, porCobro.get(cita.depositProcessorRef!)!)) devueltas++
    } catch (error) {
      logger.error(`❌ [RESERVATION DEPOSIT] No se pudo registrar lo devuelto por fuera de ${cita.confirmationCode}`, { error })
    }
  }
  return devueltas
}

/**
 * hz:0e9fdf20:D4 · Antes de decirle al CLIENTE que el negocio tiene su dinero: lo que el negocio devolvió hace un momento queda registrado
 * ya, sin esperar a la tarea. Si Stripe no contesta, se le dice lo que sabe la base: nunca lanza por Stripe.
 */
export async function ponerAlDiaLoDevuelto(venueId: string, reservationIds: string[]): Promise<void> {
  const citas = await prisma.reservation.findMany({
    where: {
      venueId,
      id: { in: reservationIds },
      depositStatus: { in: ['PAID', 'FORFEITED'] },
      refundStatus: null,
      depositSettledAt: null,
      depositProcessorRef: { not: null },
    },
    select: { ...CITA, ecommerceMerchant: { select: CUENTA } },
    take: reservationIds.length,
  })
  // A la vez: con Stripe caído, el aviso de una clase entera espera un solo plazo.
  await Promise.all(
    citas.map(async ({ ecommerceMerchant: cuenta, ...cita }) => {
      if (!cuenta) return
      try {
        const input = { createdSince: desdeCuando(), paymentIntentId: cita.depositProcessorRef! }
        const suyas = await getProvider(cuenta).listAccountRefunds(cuenta, input, LIMITES)
        if (suyas.length > 0) await registrar(cita, suyas)
      } catch (error) {
        logger.error(`❌ [RESERVATION DEPOSIT] No se pudo leer si el negocio ya devolvió el depósito de ${cita.confirmationCode}`, {
          error,
        })
      }
    }),
  )
}

/**
 * hz:0e9fdf20:D4 · Al CLIENTE nunca se le dice que el negocio tiene más de lo que tiene: las mismas citas, y en las que dicen «Pagado» o que
 * se lo quedó, `depositAmount` sin lo que el negocio ya devolvió en parte. Al personal se le dice el depósito completo, y su caso, qué pasó
 * (hz:0e9fdf20:D6).
 */
export async function conLoQueLeQueda<T extends Pick<Reservation, 'id' | 'depositAmount' | 'depositStatus' | 'refundStatus'>>(
  venueId: string,
  citas: T[],
): Promise<T[]> {
  const suyas = citas.filter(c => (c.depositStatus === 'PAID' || c.depositStatus === 'FORFEITED') && !c.refundStatus)
  if (suyas.length === 0) return citas
  const casos = await prisma.moneyAnomaly.groupBy({
    by: ['reservationId', 'category'],
    where: {
      venueId,
      reservationId: { in: suyas.map(c => c.id) },
      OR: [
        { category: CATEGORIA_DEVUELTO_POR_FUERA, stripeEventId: { startsWith: llaveDevolvio('') } },
        // La que no llegó deja también el suyo: se vuelve a sumar, aunque una persona ya hubiera cerrado el primero.
        { category: CATEGORIA_DEVOLUCION_RECHAZADA, stripeEventId: { startsWith: llaveNoLlego('') } },
      ],
    },
    _sum: { amount: true },
  })
  return citas.map(c => {
    const deEsta = casos.filter(x => x.reservationId === c.id)
    if (!c.depositAmount || deEsta.length === 0) return c
    const queda = deEsta.reduce(
      (n, { category, _sum }) => (category === CATEGORIA_DEVUELTO_POR_FUERA ? n.minus(_sum.amount ?? 0) : n.plus(_sum.amount ?? 0)),
      c.depositAmount,
    )
    return { ...c, depositAmount: queda.clamp(0, c.depositAmount) }
  })
}

async function registrar(cita: Cita, devoluciones: AccountRefund[]): Promise<boolean> {
  const { chargeAmountCents, chargeRefundedCents } = devoluciones[0]
  const completa = chargeRefundedCents >= chargeAmountCents
  // Una pendiente ya cuenta en el cargo, pero todavía puede fallar: se decide cuando Stripe la termine.
  const enCamino = devoluciones.some(d => d.status === 'PENDING')
  const hechas = devoluciones.filter(d => d.status === 'SUCCEEDED')
  const noLlegaron = devoluciones.filter(d => d.status === 'FAILED' || d.status === 'CANCELED')

  if (cita.depositStatus === 'REFUNDED') {
    if (!completa)
      await abrirCasos(
        prisma,
        noLlegaron.map(d => casoNoLlego(cita, d)),
      )
    // La devolvió otra vez, o Avoqado devolvió lo que faltaba: ya no se debe nada.
    else if (!enCamino) await cerrarPorDevuelto(prisma, cita)
    return false
  }
  if (noLlegaron.length > 0) await avisarQueNoLlegaron(cita, noLlegaron)
  if (hechas.length === 0 && (!completa || enCamino)) return false

  const { refundId, createdAt } = hechas[0] ?? devoluciones[0]
  const { id, venueId } = cita
  // SERIALIZABLE, como la llegada que abre la cuenta con el descuento: si se cruzan, una de las dos se repite y ve a la otra.
  const quedo = await withSerializableRetry(
    async tx => {
      if (completa && !enCamino) {
        const nadieHaDicho = await sigueLaPregunta(tx, cita)
        const { count } = await tx.reservation.updateMany({
          where: { AND: [{ id, venueId }, POR_DEVOLVER, { orders: { none: yaSeLoDescontaron() } }], NOT: LO_COBRARON_EN_LA_CAJA },
          data: {
            depositStatus: 'REFUNDED',
            depositRefundedAt: createdAt,
            refundStatus: 'SUCCEEDED',
            refundRequestedAt: createdAt,
            refundProcessorRef: refundId,
            refundFailedReason: null,
          },
        })
        if (count === 1) {
          await cerrarPorDevuelto(tx, cita)
          if (nadieHaDicho) await abrirCasos(tx, [casoSinRespuesta(cita, chargeAmountCents)])
          return true
        }
      }
      // En parte, o ya se lo descontaron. Si alguien pidió la devolución en este momento, ya tiene su dueño.
      const sigue = await tx.reservation.findFirst({ where: { AND: [{ id, venueId }, POR_DEVOLVER] }, select: CITA })
      if (!sigue) return false
      await abrirCasos(
        tx,
        hechas.map(d => casoDevolvio(sigue, d)),
      )
      // Ése sí pide un importe («devuélvele $100»): se acaba cuando ya lo devolvió.
      const devuelto = fromStripeAmount(hechas.reduce((total, d) => total + d.amountCents, 0))
      await cerrarCasos(tx, { reservationId: id, category: CATEGORIA_SOBRANTE_DEL_ANTICIPO, amount: { lte: devuelto } })
      return false
    },
    { etiqueta: 'devolucionPorFuera' },
  )
  if (quedo)
    void logAction({
      venueId,
      action: 'RESERVATION_DEPOSIT_REFUNDED',
      entity: 'Reservation',
      entityId: id,
      data: { confirmationCode: cita.confirmationCode, refundProcessorRef: refundId, porFuera: true, source: 'SYSTEM' },
    })
  return quedo
}

/**
 * Nadie ha dicho qué pasó en la caja, y ya pudo pasar algo: la cita empezó o ya llegó. Al quedar «Reembolsado» la pregunta desaparece.
 * Con «No asistió» o «Cancelada» no hubo caja: devolverlo ya contesta qué se hace con el depósito (hz:0e9fdf20:D4).
 */
const sigueLaPregunta = async (tx: Prisma.TransactionClient, { id, venueId }: Cita) =>
  (await tx.reservation.count({
    where: {
      AND: [
        { id, venueId },
        whereDepositoSinDecidir(),
        {
          OR: [
            { status: { in: ['PENDING', 'CONFIRMED'] }, startsAt: { lte: new Date() } },
            { status: { in: ['CHECKED_IN', 'COMPLETED'] } },
          ],
        },
      ],
    },
  })) > 0

type Db = Pick<Prisma.TransactionClient, 'moneyAnomaly'>
const cerrarCasos = (
  db: Db,
  where: Prisma.MoneyAnomalyWhereInput,
  porque = { resolution: 'El negocio lo devolvió desde su Stripe', resolutionKind: 'DEVUELTO' },
) =>
  db.moneyAnomaly.updateMany({ where: { ...where, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedBy: 'SYSTEM', ...porque } })

/** Todos menos el de la caja sin contestar: que el depósito ya esté devuelto no dice cuánto cobraron ahí. */
const cerrarPorDevuelto = (db: Db, cita: Cita) =>
  cerrarCasos(db, { reservationId: cita.id, category: { in: SE_CIERRAN }, stripeEventId: { not: llaveSinRespuesta(cita) } })

/** La cita sigue sin marcar: sólo importa la que ya había dejado su caso «devolvió», aunque una persona ya lo haya cerrado. */
async function avisarQueNoLlegaron(cita: Cita, noLlegaron: AccountRefund[]): Promise<void> {
  const suCaso = { category: CATEGORIA_DEVUELTO_POR_FUERA, stripeEventId: { in: noLlegaron.map(d => llaveDevolvio(d.refundId)) } }
  const conCaso = await prisma.moneyAnomaly.findMany({ where: suCaso, select: { stripeEventId: true }, take: noLlegaron.length })
  if (conCaso.length === 0) return
  const llaves = new Set(conCaso.map(c => c.stripeEventId))
  await abrirCasos(
    prisma,
    noLlegaron.filter(d => llaves.has(llaveDevolvio(d.refundId))).map(d => casoNoLlego(cita, d)),
  )
  await cerrarCasos(prisma, suCaso, { resolution: 'Esa devolución no llegó: sigue en su propio caso', resolutionKind: 'EXPLICADO' })
}

const llaveDevolvio = (refundId: string) => `deposito-devuelto-por-fuera:${refundId}`
const llaveNoLlego = (refundId: string) => `deposito-devolucion-rebotada:${refundId}`
const llaveSinRespuesta = (cita: Cita) => `deposito-devuelto-sin-respuesta:${cita.depositProcessorRef}`

type Hecho = { category: string; key: string; amount: Prisma.Decimal; motivo: string; visto: Prisma.InputJsonObject }
const caso = (cita: Cita, { category, key, amount, motivo, visto }: Hecho): CasoNuevo => ({
  category,
  key,
  venueId: cita.venueId,
  amount,
  reservationId: cita.id,
  expectedState: { venueId: cita.venueId, reservationId: cita.id, confirmationCode: cita.confirmationCode, motivo },
  observedState: { estado: cita.status, ...visto },
})

function casoDevolvio(cita: Cita, d: AccountRefund): CasoNuevo {
  const [deposito, devuelto] = [fromStripeAmount(d.chargeAmountCents), fromStripeAmount(d.amountCents)]
  return caso(cita, {
    category: CATEGORIA_DEVUELTO_POR_FUERA,
    key: llaveDevolvio(d.refundId),
    amount: devuelto,
    motivo: `El negocio devolvió ${enPesos(devuelto)} de ${enPesos(deposito)} del depósito desde su Stripe, y Avoqado sigue contando los ${enPesos(deposito)}. Revisa en su reserva, en Stripe y con el negocio si falta cobrarle o devolverle algo`,
    visto: { deposito: deposito.toFixed(2), devuelto: devuelto.toFixed(2), devolucion: d.refundId },
  })
}

function casoNoLlego(cita: Cita, d: AccountRefund): CasoNuevo {
  const monto = fromStripeAmount(d.amountCents)
  const porque = d.status === 'CANCELED' ? 'se canceló en Stripe' : 'el banco la rechazó'
  return caso(cita, {
    category: CATEGORIA_DEVOLUCION_RECHAZADA,
    key: llaveNoLlego(d.refundId),
    amount: monto,
    motivo: `Una devolución de ${enPesos(monto)} del depósito no llegó: ${porque} y el dinero sigue en el Stripe del negocio. Revisa si ya se repitió; si no, si falta devolvérsela o descontársela, o si se la cobraron otra vez`,
    visto: { motivo: d.failureReason, devolucion: d.refundId },
  })
}

function casoSinRespuesta(cita: Cita, chargeAmountCents: number): CasoNuevo {
  const deposito = fromStripeAmount(chargeAmountCents)
  return caso(cita, {
    category: CATEGORIA_DEVUELTO_POR_FUERA,
    key: llaveSinRespuesta(cita),
    amount: deposito,
    motivo: `El negocio devolvió los ${enPesos(deposito)} del depósito desde su Stripe y nadie dijo qué pasó en la caja. Pregunta cuánto cobraron ahí, y revisa en Stripe si la devolución sigue en pie y si falta cobrarle algo`,
    visto: { deposito: deposito.toFixed(2), devuelto: deposito.toFixed(2) },
  })
}
