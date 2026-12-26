// src/services/online-ordering/card/refundDeLiga.service.ts
/**
 * hz:866db0a4:D5 — reembolsar una liga de pago (o un cobro en línea) de Stripe y que el dinero regrese de verdad a la tarjeta. Lleva la
 * misma máquina de los pedidos en línea (`refund.service.ts`); aquí sólo vive lo propio de una liga: qué cobro puede, cómo se decide y qué
 * enseña el detalle del pago. Antes de mover dinero corre `issueRefund` completo como ensayo, para que ninguna de sus reglas truene después.
 */
import type { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  bloquearCobroParaReembolso,
  devolucionesVistasEnElCobro,
  ensayarReembolso,
  reembolsoEnCaminoALaTarjeta,
  type RefundReason,
} from '@/services/dashboard/refund.dashboard.service'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { exigirSoloSaldoFueraDelPos } from '@/services/storeCredit/storeCreditRefund.service'
import { operationHash } from '@/utils/operationHash'
import prisma from '@/utils/prismaClient'
import { CARD_REFUND_KEY_PATTERN, CARD_REFUND_REASONS } from '../constants'
import { COBRO_DE_LIGA_SELECT, STRIPE_CONNECT, esDeLiga, puedeIrALaTarjeta, type CobroDeLiga } from './cobroDeLiga'
import { leerCargoDeLiga, otraCuentaDeStripe, porFueraSegunStripe } from './leerPorFuera'
import { chargeMerchant, type MerchantSnapshot } from './merchant'
import { avanzarYContestar, listLigaCardRefunds, pesos, type CardRefundResult, type DetalleDeLiga } from './refund.service'

const buscarCobro = (venueId: string, paymentId: string) =>
  prisma.payment.findFirst({ where: { id: paymentId, venueId }, select: COBRO_DE_LIGA_SELECT })

const ultimos4 = (p: CobroDeLiga) => p.maskedPan?.match(/\d{4}$/)?.[0] ?? null

/** Lo que el detalle del pago agrega (`cardRefund`); `undefined` si el cobro no es de una liga de Stripe. */
export async function cardRefundDelPago(venueId: string, paymentId: string) {
  const cobro = await buscarCobro(venueId, paymentId)
  if (!cobro || !esDeLiga(cobro)) return undefined
  const refunds = await listLigaCardRefunds(venueId, paymentId)
  return {
    available: puedeIrALaTarjeta(cobro) && (await prisma.onlineOrderCardRefund.count({ where: yaNoLlegoALaTarjeta(paymentId) })) === 0,
    last4: ultimos4(cobro),
    refunds,
  }
}

/**
 * Los reembolsos que Stripe tuvo y no completó: el banco los regresó, o quedaron en camino y fallaron (con id de Stripe; sin él, ni los
 * aceptó y se puede otra vez). Tras uno así Stripe rechaza otro a esa tarjeta («A previous attempt to refund charge … failed», medido el
 * 25-dic) y pide devolverlo por otro medio: docs.stripe.com/refunds.
 */
const yaNoLlegoALaTarjeta = (paymentId: string): Prisma.OnlineOrderCardRefundWhereInput => ({
  paymentId,
  OR: [{ status: { in: ['REVERSED', 'RESOLVED'] } }, { status: 'FAILED', stripeRefundId: { not: null } }],
})

/** Si el rebote sigue sin cerrar, eso va primero. «Sólo anotarlo» sigue abierto. Bajo el candado del cobro. */
async function exigirSinRebote(tx: Prisma.TransactionClient, paymentId: string) {
  const rebotes = await tx.onlineOrderCardRefund.findMany({
    where: yaNoLlegoALaTarjeta(paymentId),
    select: { amountCents: true, status: true },
    take: 100,
  })
  if (!rebotes.length) return
  const rebote = rebotes.find(r => r.status === 'REVERSED')
  if (!rebote) {
    throw new ConflictError(
      'Stripe ya no pudo completar un reembolso de este cobro y no deja mandar otro a esa tarjeta. Devuélveselo de otra forma y anótalo.',
      'NOT_REFUNDABLE_TO_CARD',
    )
  }
  throw new ConflictError(
    `El banco regresó un reembolso de $${pesos(rebote.amountCents)} de este cobro. Registra primero, en el pago, cómo se lo vas a devolver.`,
    'CARD_REFUND_REVERSAL_OPEN',
  )
}

/** La cuenta de Stripe que cobró, como la dice hoy el canal; se guarda en la fila y ya no cambia. */
function cuentaQueCobro(cobro: CobroDeLiga): MerchantSnapshot {
  const { connectAccountId } = (cobro.ecommerceMerchant!.providerCredentials ?? {}) as { connectAccountId?: unknown }
  if (typeof connectAccountId !== 'string' || !connectAccountId) throw otraCuentaDeStripe()
  return { connectAccountId, sandboxMode: cobro.ecommerceMerchant!.sandboxMode, providerCode: STRIPE_CONNECT }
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
 * Todo lo que se revisa antes de mover dinero, sin escribir nada: el ensayo completo de `issueRefund` y lo que Stripe ya devolvió por
 * fuera. Sin `devolucionesVistas` (la vista previa del MCP) no se comparan: se dicen las que hay.
 */
async function revisarReembolsoDeLiga(
  cobro: CobroDeLiga,
  i: Omit<ReembolsoDeLiga, 'idempotencyKey' | 'devolucionesVistas'> & { devolucionesVistas?: string[] },
) {
  const { venueId, paymentId } = i
  if (!puedeIrALaTarjeta(cobro)) {
    throw new ConflictError('Este cobro no se puede reembolsar a la tarjeta desde Avoqado: aquí sólo se anota.', 'NOT_REFUNDABLE_TO_CARD')
  }
  const reason = i.reason as RefundReason
  let quedanCents = 0
  let devolucionesVistas: string[] = []
  const amountCents = await ensayarReembolso({
    venueId,
    paymentId,
    amount: i.items?.length ? undefined : i.amount,
    items: i.items,
    restockItemIds: i.restockItemIds,
    tipRefundCents: i.tipRefundCents,
    reason,
    note: i.note,
    staffId: i.staffId,
    reglasBajoCandado: async (tx, bloqueado) => {
      await exigirSinRebote(tx, paymentId)
      quedanCents = bloqueado.remainingBeforeCents
      devolucionesVistas = bloqueado.existingRefunds.map(r => r.id)
      if (i.devolucionesVistas) devolucionesVistasEnElCobro(bloqueado, i.devolucionesVistas)
      await exigirSoloSaldoFueraDelPos(tx, { venueId, reason, pagadoConSaldo: false })
    },
  })
  const merchantSnapshot = cuentaQueCobro(cobro) as unknown as Prisma.InputJsonValue
  const estado = await leerCargoDeLiga({
    paymentId,
    paymentIntentId: cobro.processorId!,
    merchant: chargeMerchant({ ecommerceMerchantId: cobro.ecommerceMerchantId!, merchantSnapshot: merchantSnapshot as Prisma.JsonValue }),
  })
  const { sinAnotarCents } = await porFueraSegunStripe(cobro, estado)
  if (sinAnotarCents > 0) {
    // El panel deja puesto `sinAnotarCents` en «Sólo anotarlo», no lo que se iba a mandar.
    throw new ConflictError(`Ya reembolsaste $${pesos(sinAnotarCents)} desde tu Stripe. Sólo falta anotarlo.`, 'EXTERNAL_REFUND_DETECTED', {
      sinAnotarCents,
    })
  }
  return { amountCents, quedanCents, devolucionesVistas, merchantSnapshot }
}

/** Lo que el asistente (MCP) enseña antes de confirmar: las mismas reglas que la devolución, sin mover ni guardar nada. */
export async function vistaPreviaDeLiga(i: Omit<ReembolsoDeLiga, 'idempotencyKey' | 'devolucionesVistas'>) {
  const cobro = await buscarCobro(i.venueId, i.paymentId)
  if (!cobro) throw new NotFoundError('Pago no encontrado')
  const { amountCents, quedanCents, devolucionesVistas } = await revisarReembolsoDeLiga(cobro, i)
  return { amountCents, quedanCents, devolucionesVistas, last4: ultimos4(cobro) }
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

  let id: string
  let amountCents: number
  try {
    const revisado = await revisarReembolsoDeLiga(cobro, { ...i, note })
    const { merchantSnapshot } = revisado
    amountCents = revisado.amountCents
    id = await prisma.$transaction(async tx => {
      const bloqueado = await bloquearCobroParaReembolso(tx, { venueId, paymentId, expectedOrderId: cobro.orderId })
      if (bloqueado.enCaminoALaTarjeta) throw reembolsoEnCaminoALaTarjeta(bloqueado.enCaminoALaTarjeta)
      await exigirSinRebote(tx, paymentId)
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
