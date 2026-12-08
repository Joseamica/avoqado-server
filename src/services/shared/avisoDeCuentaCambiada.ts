import logger from '@/config/logger'
import socketManager from '@/communication/sockets'
import { SocketEventType } from '@/communication/sockets/types'

/**
 * D2 (hz:bfdfe409:D2): avisa por el socket que cambió el total de una cuenta (se puso o se quitó un descuento o un cargo por
 * servicio), igual que una ronda. La lista de Mesas de la TPV y la cuenta abierta se releen solas con este aviso: sin él, la lista
 * que se pidió ANTES de que el descuento terminara de guardarse se quedaba con el total viejo hasta salir y volver.
 *
 * Se llama DESPUÉS de guardar, nunca dentro de la transacción. Nunca lanza: el descuento ya quedó guardado y un socket caído no
 * puede volverlo un error (el cliente reintentaría algo que ya pasó).
 */
export function avisarQueCambioLaCuenta(venueId: string, orderId: string): void {
  try {
    socketManager.getBroadcastingService()?.broadcastToVenue(venueId, SocketEventType.ORDER_UPDATED, { orderId })
  } catch (error) {
    logger.warn('D2: no se pudo avisar que cambió la cuenta', { venueId, orderId, error })
  }
}
