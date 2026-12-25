import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'
import { abrirCasos, type CasoNuevo } from '@/services/moneyCases/abrirCasos'
import { CATEGORIA_ANTICIPO_SIN_APLICAR } from '@/services/moneyCases/anticiposSinAplicar'
import { CATEGORIA_DEVOLUCION_RECHAZADA } from '@/services/moneyCases/depositosRechazados'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { CATEGORIA_DEVOLUCION_TARDA } from '@/services/payments/devolucionDelDeposito'
import { getProvider } from '@/services/payments/provider-registry'
import { fromStripeAmount } from '@/services/payments/providers/money'
import type { AccountRefund } from '@/services/payments/providers/provider.interface'
import { recorrerCuentasDeStripe, type CuentaDeStripe } from '@/services/payments/recorrerCuentasDeStripe'
import { enPesos, whereCuentaQueLoDescuenta } from '@/services/reservation/preguntaDelAnticipo'
import prisma from '@/utils/prismaClient'
import { withSerializableRetry } from '@/utils/serializableRetry'

/**
 * El negocio devolvió un depósito desde su PROPIO Stripe (hz:0e9fdf20:D6). Sin esto la cita seguía en «Pagado» y al llegar se le
 * descontaba un dinero que ya se le había regresado.
 *
 *  - Devuelto completo ⇒ la cita queda «Reembolsado» y su cuenta nace sin descuento. También si Avoqado ya no pudo devolverlo (`FAILED`,
 *    que no se reintenta). La devolución que Avoqado pidió y sigue en camino (`PENDING`) es de `devolucionDelDeposito.ts`: no se toca.
 *  - Devuelto en parte, o con una cuenta que ya se lo descontó ⇒ la cita no cambia y nace un caso de dinero.
 *  - El banco rebotó una devolución que la cita ya daba por hecha ⇒ caso: Stripe dice primero «hecha» y días después «fallida».
 *
 * Lee Stripe en la tarea de cada hora, 30 días hacia atrás: una vuelta perdida la cubre la siguiente.
 */
export const CATEGORIA_DEVUELTO_POR_FUERA = 'DEPOSIT_REFUNDED_OUTSIDE_AVOQADO'

const DIAS_ATRAS = 30
const LIMITES = { timeoutMs: 20_000, maxNetworkRetries: 1 }

const POR_DEVOLVER = {
  depositStatus: { in: ['PAID', 'FORFEITED'] },
  OR: [{ refundStatus: null }, { refundStatus: 'FAILED' }],
} satisfies Prisma.ReservationWhereInput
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
} satisfies Prisma.ReservationSelect
type Cita = Prisma.ReservationGetPayload<{ select: typeof CITA }>

/** Devuelve cuántas citas quedaron «Reembolsado». Un error al leer las cuentas de la base sale; una cuenta o una cita que falla, no. */
export async function registrarDevolucionesPorFuera(): Promise<number> {
  let devueltas = 0
  const { fallidas } = await recorrerCuentasDeStripe({
    where: { reservations: { some: { depositProcessorRef: { not: null }, OR: [POR_DEVOLVER, REEMBOLSADA] } } },
    porCuenta: async cuenta => {
      devueltas += await revisarCuenta(cuenta)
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
  const createdSince = new Date(Date.now() - DIAS_ATRAS * 24 * 60 * 60_000)
  const porCobro = new Map<string, AccountRefund[]>()
  for (const d of await getProvider(cuenta).listAccountRefunds(cuenta, { createdSince }, LIMITES))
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

async function registrar(cita: Cita, devoluciones: AccountRefund[]): Promise<boolean> {
  const { chargeAmountCents, chargeRefundedCents } = devoluciones[0]
  const completa = chargeRefundedCents >= chargeAmountCents

  if (cita.depositStatus === 'REFUNDED') {
    const rebotada = devoluciones.find(d => d.status === 'FAILED')
    if (rebotada && !completa) await abrirCasos(prisma, [casoRebotada(cita, rebotada)])
    return false
  }
  // Una pendiente ya cuenta en el cargo, pero todavía puede fallar: se decide cuando Stripe la termine.
  if (chargeRefundedCents === 0 || devoluciones.some(d => d.status === 'PENDING')) return false
  const caso = casoDevueltoPorFuera(cita, devoluciones[0])
  if (!completa) {
    await abrirCasos(prisma, [caso])
    return false
  }

  const { refundId, createdAt } = devoluciones.find(d => d.status === 'SUCCEEDED') ?? devoluciones[0]
  const { id, venueId } = cita
  // SERIALIZABLE, como la llegada que abre la cuenta con el descuento: si se cruzan, una de las dos se repite y ve a la otra.
  const quedo = await withSerializableRetry(
    async tx => {
      const { count } = await tx.reservation.updateMany({
        where: { AND: [{ id, venueId }, POR_DEVOLVER, { orders: { none: yaSeLoDescontaron() } }] },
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
        await tx.moneyAnomaly.updateMany({
          where: { reservationId: id, category: { in: SE_CIERRAN }, resolvedAt: null },
          data: {
            resolvedAt: new Date(),
            resolvedBy: 'SYSTEM',
            resolution: 'El negocio lo devolvió completo desde su Stripe',
            resolutionKind: 'DEVUELTO',
          },
        })
        return true
      }
      // No cambió: o ya se lo descontaron, o alguien pidió la devolución en este momento y ya tiene su dueño.
      if (await tx.reservation.count({ where: { AND: [{ id, venueId }, POR_DEVOLVER] } })) await abrirCasos(tx, [caso])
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

function casoDevueltoPorFuera(cita: Cita, ultima: AccountRefund): CasoNuevo {
  const [cobrado, devuelto] = [fromStripeAmount(ultima.chargeAmountCents), fromStripeAmount(ultima.chargeRefundedCents)]
  const queHacer =
    cita.depositStatus === 'FORFEITED'
      ? `Avoqado cuenta los ${enPesos(cobrado)} como retenidos: explica por qué se devolvió sólo una parte`
      : `su cuenta le descuenta los ${enPesos(cobrado)}: pide que le cobren ${enPesos(devuelto)} en la caja, o explica por qué no`
  return {
    category: CATEGORIA_DEVUELTO_POR_FUERA,
    // Con lo devuelto en la llave: si después devuelve otra parte, es otro caso.
    key: `deposito-devuelto-por-fuera:${cita.depositProcessorRef}:${ultima.chargeRefundedCents}`,
    venueId: cita.venueId,
    amount: devuelto,
    reservationId: cita.id,
    expectedState: {
      venueId: cita.venueId,
      reservationId: cita.id,
      confirmationCode: cita.confirmationCode,
      motivo: `El negocio devolvió ${enPesos(devuelto)} de ${enPesos(cobrado)} desde su propio Stripe y ${queHacer}`,
    },
    observedState: {
      estado: cita.status,
      deposito: cobrado.toFixed(2),
      devuelto: devuelto.toFixed(2),
      devolucion: ultima.refundId,
    },
  }
}

function casoRebotada(cita: Cita, rebotada: AccountRefund): CasoNuevo {
  const monto = fromStripeAmount(rebotada.amountCents)
  return {
    category: CATEGORIA_DEVOLUCION_RECHAZADA,
    key: `deposito-devolucion-rebotada:${rebotada.refundId}`,
    venueId: cita.venueId,
    amount: monto,
    reservationId: cita.id,
    expectedState: {
      venueId: cita.venueId,
      reservationId: cita.id,
      confirmationCode: cita.confirmationCode,
      motivo: `La cita dice «Reembolsado», pero el banco rechazó la devolución y los ${enPesos(monto)} regresaron al Stripe del negocio: devuélvelos por otra vía`,
    },
    observedState: { estado: cita.status, motivo: rebotada.failureReason, devolucion: rebotada.refundId },
  }
}
