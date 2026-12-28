import Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'

/**
 * Handles Stripe `checkout.session.completed` events that belong to a
 * TerminalOrder (identified by metadata.terminalOrderId).
 *
 * Idempotent: if the order is already PAID, this is a no-op. Stripe retries
 * webhooks aggressively, and the same event can also be received from
 * different listeners, so we must not double-process.
 *
 * Emails (#4 customer + #5 sales) are fired after the status update by
 * `avisarPagoAprobado`, shared with the SPEI approvals. It swallows email
 * failures so they don't roll back the status update.
 */
export async function handleTerminalOrderCheckoutCompleted(session: Stripe.Checkout.Session) {
  const orderId = session.metadata?.terminalOrderId
  if (!orderId) {
    // Not a terminal-order session — handled elsewhere
    return
  }

  const order = await prisma.terminalOrder.findUnique({
    where: { id: orderId },
    include: { items: true },
  })
  if (!order) {
    logger.warn('Stripe webhook: TerminalOrder not found', { orderId, sessionId: session.id })
    return
  }

  // REFUNDED también: un «pago completado» repetido no puede revivir un pedido que ya se devolvió (hz:7ec64f51:D2).
  if (order.paymentStatus === 'PAID' || order.paymentStatus === 'REFUNDED') {
    logger.info('Stripe webhook: order already processed, skipping (idempotent)', { orderId, paymentStatus: order.paymentStatus })
    return
  }

  const paymentIntentId = typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent?.id ?? null)

  const { signSerialAssignmentToken } = await import('@/services/dashboard/terminalOrder/token.service')
  const serialToken = signSerialAssignmentToken(order.id)
  const tokenExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)

  const updated = await prisma.terminalOrder.update({
    where: { id: order.id },
    data: {
      paymentStatus: 'PAID',
      stripePaymentIntentId: paymentIntentId ?? undefined,
      fulfillmentStatus: 'AWAITING_SERIALS',
      serialAssignmentToken: serialToken,
      serialAssignmentTokenExpiresAt: tokenExpires,
    },
  })

  logger.info('Stripe webhook: TerminalOrder marked PAID', {
    orderId: order.id,
    orderNumber: order.orderNumber,
  })

  // Import dinámico: `terminalOrder.service` arrastra correo y depósitos, y este archivo lo carga el despachador de Stripe.
  const { avisarPagoAprobado } = await import('@/services/dashboard/terminalOrder/terminalOrder.service')
  await avisarPagoAprobado(updated, order.items, serialToken)
}
