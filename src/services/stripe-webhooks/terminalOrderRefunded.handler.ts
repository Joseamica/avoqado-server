import type Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'

/**
 * `charge.refunded` de un pedido de terminal (hz:7ec64f51:D2). El dinero se devuelve en Stripe, a mano; aquí sólo se registra, para que una
 * terminal ya devuelta no se envíe después, cuando por fin se aprueben los documentos.
 *
 * Sólo la devolución COMPLETA cambia el pedido: una parcial (p. ej. un descuento) no quita el derecho a la terminal.
 */
export async function handleTerminalOrderRefunded(charge: Stripe.Charge): Promise<void> {
  if (!charge.refunded) return
  const orderId = charge.metadata?.terminalOrderId
  const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id
  if (!orderId && !paymentIntentId) return

  const order = await prisma.terminalOrder.findFirst({
    where: orderId ? { id: orderId } : { stripePaymentIntentId: paymentIntentId },
    select: { id: true, venueId: true, orderNumber: true, paymentStatus: true, fulfillmentStatus: true, totalCents: true },
  })
  if (!order || order.paymentStatus !== 'PAID') return

  const { count } = await prisma.terminalOrder.updateMany({
    where: { id: order.id, paymentStatus: 'PAID', fulfillmentStatus: order.fulfillmentStatus },
    data:
      order.fulfillmentStatus === 'AWAITING_SERIALS'
        ? { paymentStatus: 'REFUNDED', fulfillmentStatus: 'CANCELLED', serialAssignmentToken: null, serialAssignmentTokenExpiresAt: null }
        : { paymentStatus: 'REFUNDED' },
  })
  // Alguien le asignó series en este mismo instante: el evento queda FAILED y `stripe-webhook-reconciliation` lo vuelve a correr.
  if (count !== 1) throw new Error(`El pedido ${order.orderNumber} cambió mientras se registraba su devolución`)

  void logAction({
    staffId: null,
    venueId: order.venueId,
    action: 'PEDIDO_TERMINAL_REEMBOLSADO',
    entity: 'TerminalOrder',
    entityId: order.id,
    data: { orderNumber: order.orderNumber, totalCents: order.totalCents, envio: order.fulfillmentStatus, stripeChargeId: charge.id },
  })
  logger.info('Stripe webhook: TerminalOrder refunded', { orderId: order.id, fulfillmentStatus: order.fulfillmentStatus })
}
