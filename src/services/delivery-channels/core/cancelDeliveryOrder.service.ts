/**
 * El proveedor canceló un pedido. Deja de contar como venta y deja de cocinarse.
 *
 * 🔴 POR QUÉ EXISTE: Uber manda `orders.cancel`, y hasta el 2026-08-20 lo marcábamos
 * "procesado" y lo IGNORÁBAMOS. La venta se quedaba CONFIRMED/PAID, la cocina seguía
 * cocinando comida que nadie iba a recoger, y ese dinero jamás llegaba — pero en los
 * reportes seguía contado. El síntoma era invisible: nada fallaba, todo mentía.
 */
import { DeliveryProvider, OrderStatus, Prisma } from '@prisma/client'

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { findLiveTerminalCharge } from '@/services/shared/orderCancelGuard'
import { notificarConciliacionDeReparto } from '@/services/shared/avisoDeRappiEfectivo'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'

export interface CancelResult {
  outcome: 'CANCELLED' | 'ORDER_NOT_FOUND' | 'ALREADY_CANCELLED'
  orderId?: string
}

/**
 * @param externalOrderId  El id del pedido EN EL PROVEEDOR (sin el prefijo del namespace).
 * @param provider         Con qué prefijo buscarlo: dos marketplaces pueden repetir folio.
 */
export async function cancelDeliveryOrder(externalOrderId: string, provider: DeliveryProvider, motivo?: string): Promise<CancelResult> {
  const externalId = `${provider}:${externalOrderId}`
  const order = await prisma.order.findFirst({
    where: { externalId },
    select: { id: true, venueId: true, orderNumber: true, status: true, total: true },
  })

  // El cancel puede llegar ANTES que la notificación del pedido (Uber no ordena sus
  // webhooks). No es un error: no hay nada que cancelar todavía, y el evento queda
  // persistido para que se vea. Inventar una orden cancelada sería peor.
  if (!order) {
    logger.warn('[🛵 DeliveryCancel] cancelación de un pedido que aún no existe — se ignora', { externalId, motivo })
    return { outcome: 'ORDER_NOT_FOUND' }
  }

  // Idempotente: los webhooks son at-least-once y un reintento no puede volver a auditar
  // ni a repetir la alerta.
  if (order.status === OrderStatus.CANCELLED) {
    // La devolución del stock SÍ se repite (es idempotente): si el proceso murió entre marcar la orden cancelada y devolver,
    // este reintento es la única oportunidad de cancelar el vale de la venta antes de que el barrido lo aplique (hz:a66e7173:D1).
    await devolverElStock(order, motivo, externalId)
    return { outcome: 'ALREADY_CANCELLED', orderId: order.id }
  }

  // 🔴 Diseño §C.6 (auditoría Fable 11-sep, P2-7): el marketplace YA canceló el pedido — es verdad externa y no se
  // rechaza. Pero se marca bajo el MISMO candado de `Order` que la admisión de un cobro de terminal y el registro del
  // dinero, y DENTRO de él se mira si quedaba un cobro de terminal sin desenlace acreditado: ese dinero puede aterrizar
  // sobre una orden CANCELLED y alguien tiene que conciliarlo. No se oculta: 🚨 en el log y rastro en ActivityLog.
  const bajoCandado = await prisma.$transaction(async tx => {
    await lockExistingOrderForPayment(tx, { venueId: order.venueId, orderId: order.id })
    // 🔴 Se RELEE el estado con el candado en la mano: el `status` de arriba se leyó sin él. Dos cancelaciones a la vez (el
    // aviso y su reintento, o la cancelación y el procesador que la encuentra tras registrar) leían las dos «viva» y las dos
    // escribían: dos `DELIVERY_ORDER_CANCELLED` en la bitácora (el stock ya lo cuidaba un UNIQUE). La segunda ve aquí la
    // CANCELLED de la primera y no escribe nada.
    const actual = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } })
    if (actual?.status === OrderStatus.CANCELLED) return { yaCancelada: true as const }
    const cobroVivo = await findLiveTerminalCharge(tx, { venueId: order.venueId, orderId: order.id })
    // 🔴 Rappi 2b (F7/T8): la plataforma canceló un pedido que la caja YA cobró (efectivo con repartidor propio). No se mueve
    // dinero (ni se devuelve solo): se cancela como siempre, el cobro se conserva y una persona concilia con la plataforma. Neutral
    // al proveedor: un pedido pagado en línea sólo tiene cobros de la plataforma (`DELIVERY_PLATFORM`) y no entra aquí. La marca va
    // DENTRO del candado, junto al cambio de estado: una cancelación repetida ya no llega aquí (ve CANCELLED arriba).
    const cobradoEnCaja = await tx.payment.aggregate({
      where: { orderId: order.id, status: 'COMPLETED', type: { not: 'REFUND' }, source: { not: 'DELIVERY_PLATFORM' } },
      _sum: { amount: true, tipAmount: true, thirdPartyCashAmount: true },
      _count: { _all: true },
    })
    if (cobradoEnCaja._count._all > 0) {
      await tx.activityLog.create({
        data: {
          venueId: order.venueId,
          action: 'DELIVERY_CANCELLED_AFTER_CASH',
          entity: 'Order',
          entityId: order.id,
          data: {
            provider,
            externalId,
            motivo: motivo ?? null,
            cobros: cobradoEnCaja._count._all,
            venta: (cobradoEnCaja._sum.amount ?? new Prisma.Decimal(0)).toString(),
            propina: (cobradoEnCaja._sum.tipAmount ?? new Prisma.Decimal(0)).toString(),
            terceros: (cobradoEnCaja._sum.thirdPartyCashAmount ?? new Prisma.Decimal(0)).toString(),
            mensaje:
              'La plataforma canceló un pedido que ya se cobró en la caja: ponte de acuerdo con ella o devuélvele el dinero al cliente',
          },
        },
      })
    }

    // `OrderStatus.CANCELLED` es la señal CANÓNICA de "esto no fue una venta": la
    // contabilidad ya la honra (`autoPosting.service.ts` — "orden cancelada → sin ingreso"),
    // así que con esto sale de los libros sin tocar el Payment, que se conserva como
    // evidencia de lo que el proveedor llegó a reportar.
    await tx.order.update({ where: { id: order.id }, data: { status: OrderStatus.CANCELLED } })

    // Quitar la comanda de la pantalla de cocina: es lo único que de verdad detiene el
    // desperdicio. `KdsOrderStatus` no tiene un estado "cancelado" (sólo NEW/PREPARING/
    // READY/COMPLETED), y marcarla COMPLETED sería mentir — "completada" y "cancelada" no
    // son lo mismo para nadie que lea ese tablero. Se borra; la verdad auditable vive en la
    // Order, en el ActivityLog y en el payload crudo del evento.
    await tx.kdsOrderItem.deleteMany({ where: { kdsOrder: { orderId: order.id } } })
    await tx.kdsOrder.deleteMany({ where: { orderId: order.id } })
    return { yaCancelada: false as const, cobroVivo, cobradoEnCaja: cobradoEnCaja._count._all > 0 }
  }, ORDER_LOCK_WAIT_BUDGET)

  if (bajoCandado.yaCancelada) {
    await devolverElStock(order, motivo, externalId)
    return { outcome: 'ALREADY_CANCELLED', orderId: order.id }
  }
  const { cobroVivo } = bajoCandado
  if (bajoCandado.cobradoEnCaja) {
    // Codex código r1 #6: además de la bitácora (escrita bajo el candado), una notificación a quien concilia. Nunca lanza.
    void notificarConciliacionDeReparto({ motivo: 'DELIVERY_CANCELLED_AFTER_CASH', venueId: order.venueId, orderId: order.id })
    // BetterStack vigila «🚨 [Rappi efectivo]» (mismo prefijo que `avisarDineroDeRappi`).
    logger.error('🚨 [Rappi efectivo] La plataforma canceló un pedido que ya se cobró en la caja: conciliar o devolver al cliente', {
      provider,
      venueId: order.venueId,
      orderId: order.id,
      orderNumber: order.orderNumber,
      externalId,
    })
  }

  if (cobroVivo) {
    logger.error(
      '🚨 [DeliveryCancel] el proveedor canceló una orden con un cobro de terminal sin desenlace acreditado — conciliar ese cobro',
      {
        venueId: order.venueId,
        orderId: order.id,
        orderNumber: order.orderNumber,
        externalId,
        requestId: cobroVivo.requestId,
      },
    )
    void logAction({
      venueId: order.venueId,
      action: 'ORDER_CANCELLED_WITH_LIVE_TERMINAL_CHARGE',
      entity: 'Order',
      entityId: order.id,
      data: { requestId: cobroVivo.requestId, source: 'DELIVERY', provider, externalId, orderNumber: order.orderNumber },
    })
  }

  // Devolver el stock va DESPUÉS y fuera de la transacción de arriba, y el orden es
  // deliberado: lo urgente es sacar la comanda de la cocina —eso detiene el desperdicio en
  // segundos—, y `reverseSalePosting` abre su propia transacción (Prisma no anida
  // interactivas). Si la reversa falla, la cancelación YA quedó firme: se grita, y como la
  // reversa es idempotente el siguiente aviso de la plataforma la vuelve a intentar.
  await devolverElStock(order, motivo, externalId)

  void logAction({
    action: 'DELIVERY_ORDER_CANCELLED',
    entity: 'Order',
    entityId: order.id,
    venueId: order.venueId,
    data: { externalId, provider, motivo: motivo ?? null, total: (order.total as Prisma.Decimal).toString() },
  })

  logger.info('🛵 [DeliveryCancel] pedido cancelado por el proveedor', {
    orderId: order.id,
    orderNumber: order.orderNumber,
    externalId,
    motivo,
  })
  return { outcome: 'CANCELLED', orderId: order.id }
}

/**
 * Devuelve al inventario lo que la venta descontó y cancela lo que todavía no descontaba (`reverseSalePosting`). Nunca lanza:
 * la cancelación ya quedó firme; si esto falla se grita, y como es idempotente el siguiente aviso lo vuelve a intentar.
 */
async function devolverElStock(
  order: { id: string; venueId: string; orderNumber: string },
  motivo: string | undefined | null,
  externalId: string,
) {
  try {
    const rev = await reverseSalePosting({
      venueId: order.venueId,
      orderId: order.id,
      reason: `cancelación de delivery: ${motivo ?? 'sin motivo'}`,
    })
    if (rev.outcome === 'REVERSED') {
      logger.info('♻️ [DeliveryCancel] stock devuelto', { orderId: order.id, movimientos: rev.movements })
    }
  } catch (error) {
    // 🔴 `error` y no `warn`: un faltante de inventario que nadie ve aparece semanas después
    // en un conteo físico, ya sin forma de rastrear de dónde salió.
    logger.error('🚨 [DeliveryCancel] el pedido se canceló pero el STOCK NO SE DEVOLVIÓ — reconciliar a mano', {
      orderId: order.id,
      orderNumber: order.orderNumber,
      externalId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
