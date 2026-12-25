import type { OnlineOrderStatus, OrderStatus } from '@prisma/client'
import logger from '@/config/logger'
import { socketManager } from '@/communication/sockets/managers/socketManager'
import { SocketEventType } from '@/communication/sockets/types'
import { haciaAfuera, type FolioCambiado } from './constants'

/**
 * Aviso en vivo a la bandeja (hoy lo escucha el panel; las apps sondean). Lo usan las transiciones y las dos sincronizaciones
 * al leer (R2 y «pagado al recoger»), siempre DESPUÉS del commit. `orderStatus` (la cuenta) va sólo cuando esa misma pasada la
 * movió (M-7). Nunca lanza.
 */
export function emitOnlineOrderUpdated(e: {
  venueId: string
  orderId: string
  orderNumber: string
  onlineStatus: OnlineOrderStatus
  orderStatus?: OrderStatus | null
  now: Date
}): void {
  try {
    socketManager.broadcastToVenue(e.venueId, SocketEventType.ORDER_UPDATED, {
      orderId: e.orderId,
      orderNumber: e.orderNumber,
      venueId: e.venueId,
      onlineStatus: haciaAfuera(e.onlineStatus),
      ...(e.orderStatus ? { status: e.orderStatus } : {}),
      eventType: 'updated',
      timestamp: e.now.toISOString(),
    })
  } catch (error) {
    logger.error('[OnlineOrdering] socket emit falló (no fatal)', { orderId: e.orderId, error })
  }
}

/**
 * hz:433063d4:D18: lo que dejó `reabrirSiRecibeDinero` en un folio (`FolioCambiado`), publicado por quien cobró DESPUÉS del commit.
 * Sólo si la reapertura dejó el folio en un estado nuevo (hoy: un folio sólo de paquetes, «Entregado»). Nunca lanza.
 */
export function publicarFolioCambiado(venueId: string, orderId: string, f: FolioCambiado | undefined, now: Date = new Date()): void {
  if (!f?.estado || !f.orderNumber) return
  emitOnlineOrderUpdated({ venueId, orderId, orderNumber: f.orderNumber, onlineStatus: f.estado, now })
}

/**
 * D662 v4 (hueco 5): el estado de la tienda cambió (Reanudar, pausar 15/30/60, ajustes, o se pausó sola). Sólo avisa: el panel vuelve a
 * leer el estado y se queda con la lectura más nueva (`storeReadAt`). Siempre DESPUÉS del commit. Nunca lanza.
 */
export function emitStoreChanged(venueId: string, now: Date = new Date()): void {
  try {
    socketManager.broadcastToVenue(venueId, SocketEventType.ONLINE_ORDERING_STORE_CHANGED, { venueId, timestamp: now.toISOString() })
  } catch (error) {
    logger.error('[OnlineOrdering] socket emit del estado de la tienda falló (no fatal)', { venueId, error })
  }
}
