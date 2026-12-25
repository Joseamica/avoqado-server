// src/services/online-ordering/card/refundDeLiga.service.ts
/**
 * hz:866db0a4:D5 — reembolsar una liga de pago (o un cobro en línea) de Stripe y que el dinero regrese de verdad a la tarjeta. Lleva la
 * misma máquina de los pedidos en línea (`refund.service.ts`); aquí sólo vive lo propio de una liga: qué cobro puede, cómo se decide y qué
 * enseña el detalle del pago. Antes de mover dinero corre `issueRefund` completo como ensayo, para que ninguna de sus reglas truene después.
 */
import { PaymentMethod, PaymentType, Prisma, TransactionStatus } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError, ServiceUnavailableError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { errorPermanenteDelIntento } from '@/services/dashboard/paymentLink.service'
import {
  bloquearCobroParaReembolso,
  devolucionesVistasEnElCobro,
  ensayarReembolso,
  reembolsoEnCaminoALaTarjeta,
  type RefundReason,
} from '@/services/dashboard/refund.dashboard.service'
import { getProvider } from '@/services/payments/provider-registry'
import type { ChargeRefunds } from '@/services/payments/providers/provider.interface'
import { centavosDevueltosDeclarados } from '@/services/shared/devueltoDeUnCobro'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { exigirSoloSaldoFueraDelPos } from '@/services/storeCredit/storeCreditRefund.service'
import { operationHash } from '@/utils/operationHash'
import prisma from '@/utils/prismaClient'
import { CARD_REFUND_KEY_PATTERN, CARD_REFUND_REASONS } from '../constants'
import { chargeMerchant, type MerchantSnapshot } from './merchant'
import { FILA_DE_LIGA_SELECT, devueltoPorFueraCents, porFueraDeUnaLiga } from './porFuera'
import { avanzarYContestar, listLigaCardRefunds, type CardRefundResult, type DetalleDeLiga } from './refund.service'

const STRIPE_CONNECT = 'STRIPE_CONNECT'
/** Un cobro real trae un puñado de reembolsos. */
const TOPE_DE_FILAS = 200
const pesos = (cents: number) => (cents / 100).toFixed(2)

const COBRO_SELECT = {
  id: true,
  orderId: true,
  status: true,
  type: true,
  method: true,
  processor: true,
  processorId: true,
  processorData: true,
  maskedPan: true,
  ecommerceMerchantId: true,
  ecommerceMerchant: { select: { providerCredentials: true, sandboxMode: true, provider: { select: { code: true } } } },
  order: { select: { onlineOrder: { select: { id: true } } } },
} satisfies Prisma.PaymentSelect
type Cobro = Prisma.PaymentGetPayload<{ select: typeof COBRO_SELECT }>

const buscarCobro = (venueId: string, paymentId: string) =>
  prisma.payment.findFirst({ where: { id: paymentId, venueId }, select: COBRO_SELECT })

/** Un cobro en línea del Stripe del negocio que no es de un pedido (ésos llevan su propia pantalla) ni un reembolso. */
const esDeLiga = (p: Cobro) =>
  p.processor === 'stripe' &&
  p.type !== PaymentType.REFUND &&
  p.ecommerceMerchant?.provider.code === STRIPE_CONNECT &&
  !p.order?.onlineOrder

const A_TARJETA: ReadonlySet<PaymentMethod> = new Set([PaymentMethod.CREDIT_CARD, PaymentMethod.DEBIT_CARD, PaymentMethod.DIGITAL_WALLET])

/** LA regla de qué cobro puede ir «A su tarjeta»: el detalle la enseña, el panel obedece y la ruta rechaza lo demás. OXXO y SPEI, no. */
export const puedeIrALaTarjeta = (p: Cobro): boolean =>
  esDeLiga(p) &&
  p.status === TransactionStatus.COMPLETED &&
  A_TARJETA.has(p.method) &&
  !!p.orderId &&
  p.processorId?.startsWith('pi_') === true

/** Lo que el detalle del pago agrega (`cardRefund`); `undefined` si el cobro no es de una liga de Stripe. */
export async function cardRefundDelPago(venueId: string, paymentId: string) {
  const cobro = await buscarCobro(venueId, paymentId)
  if (!cobro || !esDeLiga(cobro)) return undefined
  return {
    available: puedeIrALaTarjeta(cobro),
    last4: cobro.maskedPan?.match(/\d{4}$/)?.[0] ?? null,
    refunds: await listLigaCardRefunds(venueId, paymentId),
  }
}

/** La cuenta de Stripe que cobró, como la dice hoy el canal; se guarda en la fila y ya no cambia. */
function cuentaQueCobro(cobro: Cobro): MerchantSnapshot {
  const { connectAccountId } = (cobro.ecommerceMerchant!.providerCredentials ?? {}) as { connectAccountId?: unknown }
  if (typeof connectAccountId !== 'string' || !connectAccountId) throw otraCuenta()
  return { connectAccountId, sandboxMode: cobro.ecommerceMerchant!.sandboxMode, providerCode: STRIPE_CONNECT }
}

const otraCuenta = () =>
  new ConflictError('Se cobró con otra cuenta de Stripe: devuélvelo allá y aquí sólo anótalo.', 'CHARGED_WITH_OTHER_STRIPE_ACCOUNT')

/** Lo que Stripe dice HOY que se reembolsó de una liga. Falla cerrado: sin respuesta no se mueve ni se registra nada. */
export async function leerPorFueraDeLiga(i: {
  cobro: { id: string; processorData: unknown }
  paymentIntentId: string
  merchant: ReturnType<typeof chargeMerchant>
}) {
  let estado: ChargeRefunds
  try {
    estado = await getProvider(i.merchant).getChargeRefunds(i.merchant, i.paymentIntentId)
  } catch (error) {
    if (errorPermanenteDelIntento(error)) throw otraCuenta()
    logger.warn('⚠️ [OnlineOrderCardRefund] no se pudo leer el cobro de la liga en Stripe', {
      paymentId: i.cobro.id,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new ServiceUnavailableError('Stripe no contestó: no se movió dinero ni se anotó nada. Intenta otra vez.', 'STRIPE_UNAVAILABLE')
  }
  const filas = await prisma.onlineOrderCardRefund.findMany({
    where: { paymentId: i.cobro.id },
    select: FILA_DE_LIGA_SELECT,
    take: TOPE_DE_FILAS,
  })
  return porFueraDeUnaLiga({
    porFueraCents: devueltoPorFueraCents(estado, new Map(filas.map(f => [f.id, f.stripeRefundId]))),
    declaradoCents: centavosDevueltosDeclarados(i.cobro.processorData),
    filas,
  })
}

export interface ReembolsoDeLiga extends DetalleDeLiga {
  venueId: string
  paymentId: string
  /** Centavos; sin él, `items`. */
  amount?: number
  reason: string
  note?: string | null
  staffId: string
  idempotencyKey: string
  /** Los reembolsos del cobro que tenía enfrente quien confirma. */
  devolucionesVistas: string[]
}

/**
 * Decidir y enviar. Nada se guarda hasta que pasaron el ensayo y la lectura de Stripe; la fila nace bajo los candados de la orden y del
 * cobro, y sólo después del commit se le habla a Stripe. La misma llave contesta lo que ya pasó.
 */
export async function reembolsarLigaALaTarjeta(i: ReembolsoDeLiga): Promise<CardRefundResult> {
  const { venueId, paymentId, idempotencyKey } = i
  if (!CARD_REFUND_KEY_PATTERN.test(idempotencyKey)) {
    throw new BadRequestError('La llave de idempotencia debe tener de 8 a 64 caracteres alfanuméricos, guiones o guiones bajos')
  }
  if (!(CARD_REFUND_REASONS as readonly string[]).includes(i.reason)) throw new BadRequestError('Motivo inválido')
  const reason = i.reason as RefundReason
  const note = i.note?.trim() || null
  const detalle: DetalleDeLiga = { items: i.items, restockItemIds: i.restockItemIds, tipRefundCents: i.tipRefundCents }
  const conRenglones = !!i.items?.length
  const amount = conRenglones ? undefined : i.amount
  const requestHash = operationHash({ amount, ...detalle, reason, note })

  const cobro = await buscarCobro(venueId, paymentId)
  if (!cobro) throw new NotFoundError('Pago no encontrado')
  const repetida = async () => {
    const fila = await prisma.onlineOrderCardRefund.findUnique({ where: { paymentId_key: { paymentId, key: idempotencyKey } } })
    if (!fila) return null
    if (fila.requestHash !== requestHash) {
      throw new ConflictError('Esa llave ya se usó con otros datos. Vuelve a abrir el reembolso.', 'IDEMPOTENCY_KEY_REUSED')
    }
    return avanzarYContestar(fila.id, true)
  }
  const antes = await repetida()
  if (antes) return antes
  if (!puedeIrALaTarjeta(cobro)) {
    throw new ConflictError('Este cobro no se puede reembolsar a la tarjeta desde Avoqado: aquí sólo se anota.', 'NOT_REFUNDABLE_TO_CARD')
  }

  let id: string
  let amountCents: number
  try {
    amountCents = await ensayarReembolso({
      venueId,
      paymentId,
      amount,
      ...detalle,
      reason,
      note,
      staffId: i.staffId,
      reglasBajoCandado: async (tx, bloqueado) => {
        devolucionesVistasEnElCobro(bloqueado, i.devolucionesVistas)
        await exigirSoloSaldoFueraDelPos(tx, { venueId, reason, pagadoConSaldo: false })
      },
    })
    const merchantSnapshot = cuentaQueCobro(cobro) as unknown as Prisma.InputJsonValue
    const { sinAnotarCents } = await leerPorFueraDeLiga({
      cobro,
      paymentIntentId: cobro.processorId!,
      merchant: chargeMerchant({ ecommerceMerchantId: cobro.ecommerceMerchantId!, merchantSnapshot: merchantSnapshot as Prisma.JsonValue }),
    })
    if (sinAnotarCents > 0) {
      throw new ConflictError(`Ya reembolsaste $${pesos(sinAnotarCents)} desde tu Stripe. Sólo falta anotarlo.`, 'EXTERNAL_REFUND_DETECTED')
    }
    id = await prisma.$transaction(async tx => {
      const bloqueado = await bloquearCobroParaReembolso(tx, { venueId, paymentId, expectedOrderId: cobro.orderId })
      if (bloqueado.enCaminoALaTarjeta) throw reembolsoEnCaminoALaTarjeta(bloqueado.enCaminoALaTarjeta)
      devolucionesVistasEnElCobro(bloqueado, i.devolucionesVistas)
      if (amountCents > bloqueado.remainingBeforeCents) {
        throw new BadRequestError(`De este cobro sólo quedan $${pesos(bloqueado.remainingBeforeCents)} por devolver.`)
      }
      const fila = await tx.onlineOrderCardRefund.create({
        data: {
          venueId,
          paymentId,
          merchantSnapshot,
          detalle: detalle as Prisma.InputJsonValue,
          key: idempotencyKey,
          amountCents,
          reason,
          staffId: i.staffId,
          note,
          requestHash,
        },
        select: { id: true },
      })
      return fila.id
    }, ORDER_LOCK_WAIT_BUDGET)
  } catch (error) {
    // Un solo lugar para el doble toque: si mientras tanto la MISMA solicitud ya quedó guardada, se contesta con ella y no con su rechazo.
    const yaGuardada = await repetida()
    if (yaGuardada) return yaGuardada
    throw error
  }

  void logAction({
    staffId: i.staffId,
    venueId,
    action: 'ONLINE_ORDER_CARD_REFUND_REQUESTED',
    entity: 'Payment',
    entityId: paymentId,
    data: { cardRefundId: id, orderId: cobro.orderId, amount: pesos(amountCents), reason, note },
  })
  return avanzarYContestar(id, false)
}
