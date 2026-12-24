/**
 * hz:be9ff982:D1 — «Ya se entregó» del panel: el pedido se pagó con tarjeta, venció sin que nadie marcara la llegada y el dueño dice que sí
 * se lo llevaron. En una transacción, bajo el candado de la orden: se cierra «Entregado», crea su vale de inventario y deja quién lo dijo.
 * El vale se aplica después del commit; si el proceso muere ahí, lo termina `inventory-posting-sweeper`.
 *
 * No cobra, no devuelve y no manda comanda (la comida ya salió). `arrivedAt` se queda vacío: nadie registró la llegada, y con eso la venta
 * sigue sin verse como una por preparar. Repetirlo (respuesta perdida, doble toque) contesta STALE con COMPLETED y no mueve nada.
 */
import { OnlineOrderStatus } from '@prisma/client'
import logger from '@/config/logger'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { announceCancelledElsewhere } from '../cancelledOrderSync'
import { casTransitionInTx, settled, type TransitionResult } from '../transitions.service'
import { emitOnlineOrderUpdated } from '../traySocket'

/** El `PAYMENT_REQUIRED` de aquí: ya se había pagado, así que si hoy debe algo es por sus cobros o devoluciones. Nunca se manda a cobrar. */
export const MENSAJE_YA_NO_ESTA_PAGADA =
  'La cuenta de este pedido ya no está pagada completa. Revisa sus cobros y devoluciones antes de marcarlo entregado.'

export async function entregadoSinLlegada(p: {
  venueId: string
  orderId: string
  staffId: string | null
  now?: Date
}): Promise<TransitionResult> {
  const { venueId, orderId, staffId } = p
  const { r, postingId } = await withDeadlockRetry(
    async tx => {
      const r = await casTransitionInTx(tx, {
        kind: 'DELIVER_LATE',
        venueId,
        orderId,
        now: p.now,
        onlineData: now => ({ completedAt: now }),
        // Su venta quedó completada al cobrarse, con su `completedAt` real: sólo se completa la que el panel haya reabierto.
        orderExtra: now => ({ completedAt: now }),
      })
      if (r.r !== 'OK') return { r, postingId: null }

      const { items } = await tx.order.findFirstOrThrow({
        where: { id: orderId, venueId },
        select: { items: { include: { modifiers: { include: { modifier: true } } } } },
      })
      const posting = await createSalePostingInTx(tx, { venueId, orderId, items: items as any, staffId })
      await tx.activityLog.create({
        data: {
          action: 'ONLINE_ORDER_DELIVERED_LATE',
          entity: 'OnlineOrder',
          entityId: r.onlineOrderId,
          staffId,
          venueId,
          data: { orderNumber: r.orderNumber, orderId },
        },
      })
      return { r, postingId: posting?.id ?? null }
    },
    { etiqueta: 'entregadoSinLlegada', ...ORDER_LOCK_WAIT_BUDGET },
  )

  if (r.r === 'STALE' && r.cancelledElsewhere) announceCancelledElsewhere(r.cancelledElsewhere, r.now)
  if (r.r !== 'OK') return settled(r)
  if (postingId) {
    void applySalePosting(postingId, staffId).catch(error =>
      logger.error('[al-llegar] no se pudo descontar el inventario de un pedido que ya se entregó; lo retoma su barrido', {
        postingId,
        orderId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  emitOnlineOrderUpdated({
    venueId,
    orderId,
    orderNumber: r.orderNumber,
    onlineStatus: r.onlineStatus,
    orderStatus: r.orderStatus,
    now: r.now,
  })
  return { outcome: 'OK', status: OnlineOrderStatus.COMPLETED }
}
