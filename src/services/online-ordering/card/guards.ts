// src/services/online-ordering/card/guards.ts
/**
 * Fase 2 — un pedido pagado con tarjeta en línea ya tiene su dinero en Stripe (apartado o cobrado). Nada de la caja, la terminal,
 * la cola sin red, el panel o el MCP lo cobra otra vez, le cambia el dinero ni le devuelve a mano el cobro de Stripe. Cada
 * guarda corre con el `tx` (y bajo el candado) del escritor que protege. Pagar al recoger no tiene cargo: no cambia nada, salvo que
 * traiga algo pagado con el paquete (`ONLINE_ORDER_PAID_WITH_PACK`).
 */
import { OnlineOrderChargeStatus, OnlineOrderPaymentMode, type Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { movimientosDeLaCuenta } from '@/services/credits/paqueteDelPedido'
import { exigirQueNoSeaDeEncargo } from '@/services/shared/cuentaDeEncargo'
import { esVentaCerrada } from '@/services/shared/orderBalance'

type Db = Pick<Prisma.TransactionClient, 'onlineOrder' | 'payment'>

export const ONLINE_ORDER_PAID_BY_CARD = 'ONLINE_ORDER_PAID_BY_CARD' as const
export const MENSAJE_PAGADO_CON_TARJETA = 'Este pedido ya se pagó con tarjeta en línea. No lo cobres en caja.'

export const cardOnlineOrderError = (details?: unknown) => new ConflictError(MENSAJE_PAGADO_CON_TARJETA, ONLINE_ORDER_PAID_BY_CARD, details)
/**
 * D661: `OPEN_FROM_CAJA` (la API y el MCP). Verdad en los dos casos que lo reciben: la tarjeta sólo apartada y el pedido que otra caja
 * ya cobró. Nunca «ya se pagó» ni «no se cobró nada».
 */
export const MENSAJE_ABRIR_DESDE_LA_CAJA =
  'Este pedido es con tarjeta en línea: se abre desde la caja (TPV o POS actualizados). No se aplicó nada.'

/**
 * hz:be9ff982:D1: cómo se lee un pedido que cerró el corte del día (`notPickedUpAt`). Si llegó y se preparó, «No lo recogió» es falso: sólo
 * faltó tocar «Entregado».
 */
export const marcaDelCorte = (m: { arrivedAt?: Date | string | null }) => (m.arrivedAt ? 'Llegó · nadie marcó Entregado' : 'No lo recogió')

/**
 * D661 (Task 4): por qué «Entregado» (o, Task 5, «Listo») no se aplica (la API y el MCP), según la marca más fuerte del pedido; `null`
 * sin marcas.
 */
export function mensajeNoSeEntrega(
  m: { notPickedUpAt?: string | null; arrivedAt?: string | null; refundRequestedAt?: string | null; refundedAt?: string | null },
  accion: 'entregado' | 'listo' = 'entregado',
) {
  if (m.refundedAt) return `Este pedido ya se devolvió («Devuelto»): no se marca ${accion}. No se aplicó nada.`
  if (m.refundRequestedAt) return `Este pedido se está devolviendo: no se marca ${accion}. No se aplicó nada.`
  if (m.notPickedUpAt)
    return `Este pedido se cerró como «${marcaDelCorte(m)}» al terminar el día: no se marca ${accion}. No se aplicó nada.`
  return null
}

/** El pedido en línea con tarjeta de esta cuenta y el estado de su cargo, o `null` (no es pedido en línea o paga al recoger). */
export async function findCardOnlineOrderInTx(db: Db, i: { venueId: string; orderId: string }) {
  const row = await db.onlineOrder.findFirst({
    where: { orderId: i.orderId, venueId: i.venueId },
    select: { paymentMode: true, charge: { select: { id: true, status: true, paymentIntentId: true } } },
  })
  return row?.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE ? row : null
}

export async function isCardOnlineOrderInTx(db: Db, i: { venueId: string; orderId: string }): Promise<boolean> {
  return (await findCardOnlineOrderInTx(db, i)) != null
}

/** Un cobro NUEVO (efectivo, terminal, manual, liquidar, cripto, saldo) sobre un pedido de tarjeta ⇒ 409. */
export async function assertNotCardOnlineOrderInTx(db: Db, i: { venueId: string; orderId: string }): Promise<void> {
  if (await isCardOnlineOrderInTx(db, i)) throw cardOnlineOrderError()
}

export const ONLINE_ORDER_PAID_WITH_PACK = 'ONLINE_ORDER_PAID_WITH_PACK' as const
export const MENSAJE_PAGADO_CON_PAQUETE = 'Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.'

/**
 * Cambiar el dinero de la cuenta (renglones, descuentos, cortesías, cargos, dividir, juntar) de un pedido de tarjeta sin cobrar ⇒
 * 409: el cargo apartado es por un total fijo. Ya cobrado (`CAPTURED`) la cuenta está PAID y mandan las reglas de hoy.
 *
 * hz:a5bfc2b4:D1: y mover los renglones (o regalarlos) de un pedido sin pagar que trae algo pagado con el paquete ⇒ 400: el crédito ya
 * se gastó por ESE pedido. `soloRebaja` = quien llama sólo mueve el total (descuento, puntos, premio, cobro por servicio, mesa); cada
 * uno está anotado con su razón en `frenoDelPaquete.test.ts`.
 *
 * Y la cuenta de un encargo, siempre ⇒ 400: ni su total ni su mesa se mueven por fuera.
 *
 * Regresa si la cuenta es un pedido en línea: a quien descubre después que lo suyo era una cortesía le ahorra la segunda vuelta en
 * las cuentas de la caja, que aquí se leen una vez y nunca buscan el paquete.
 */
export async function assertCardOrderMoneyFrozenInTx(
  db: Pick<Prisma.TransactionClient, 'order' | 'onlineOrderGuardado' | 'creditTransaction'>,
  { venueId, orderId }: { venueId: string; orderId: string },
  opciones: { soloRebaja?: true } = {},
): Promise<boolean> {
  const cuenta = await db.order.findUnique({
    where: { id: orderId, venueId },
    select: {
      workOrderId: true,
      paymentStatus: true,
      onlineOrder: { select: { paymentMode: true, charge: { select: { status: true } } } },
    },
  })
  exigirQueNoSeaDeEncargo(cuenta?.workOrderId)
  if (!cuenta?.onlineOrder) return false
  const pedido = cuenta.onlineOrder
  if (pedido.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE && pedido.charge?.status !== OnlineOrderChargeStatus.CAPTURED) {
    throw new ConflictError('Este pedido se pagó con tarjeta en línea por un total fijo; no se puede modificar.', ONLINE_ORDER_PAID_BY_CARD)
  }
  if (opciones.soloRebaja || esVentaCerrada(cuenta.paymentStatus)) return true
  // Lo gastado menos lo que ya regresó, por la cuenta o por el pedido que esperó guardado. Un `REFUND` en negativo no es de aquí: es la
  // devolución de un paquete COMPRADO en este pedido.
  const { _sum } = await db.creditTransaction.aggregate({
    _sum: { quantity: true },
    where: {
      venueId,
      AND: [await movimientosDeLaCuenta(db, orderId), { OR: [{ type: 'REDEEM' }, { type: 'REFUND', quantity: { gt: 0 } }] }],
    },
  })
  // 400 y no 409: la TPV cambia el texto de todo 409 por «La cuenta fue modificada por otra terminal.», y el mesero reintentaría en vano.
  if ((_sum.quantity ?? 0) < 0) throw new BadRequestError(MENSAJE_PAGADO_CON_PAQUETE, ONLINE_ORDER_PAID_WITH_PACK)
  return true
}

/**
 * Tienda híbrida (R53): un folio (`requiresAcceptance = false`) no se junta con otra cuenta ni le mueven artículos (de él a otra, ni
 * de otra a él): saldría de «Por pagar»/«Por entregar» o mezclaría su dinero. Un pedido de «Mi equipo» sigue como hoy.
 */
export const ONLINE_ORDER_FOLIO_NO_SE_JUNTA = 'ONLINE_ORDER_FOLIO_NO_SE_JUNTA' as const
export async function assertNotFolioInTx(
  db: Pick<Prisma.TransactionClient, 'onlineOrder'>,
  i: { venueId: string; orderIds: string[] },
): Promise<void> {
  const folio = await db.onlineOrder.findFirst({
    where: { venueId: i.venueId, orderId: { in: i.orderIds }, requiresAcceptance: false },
    select: { id: true },
  })
  if (folio) throw new ConflictError('Este es un pedido en línea: se cobra en su lista de folios.', ONLINE_ORDER_FOLIO_NO_SE_JUNTA)
}

/**
 * Tienda híbrida (S9, decisión 14 del plan): «cuenta de folio» = toda cuenta con `OnlineOrder`, de los dos modos (tarjeta en línea y
 * pagar al recoger; «Nadie» y «Mi equipo»). Es un dato que no cambia: la fila nace con la cuenta y nadie la quita.
 */
export async function esCuentaDeFolioEnTx(
  db: Pick<Prisma.TransactionClient, 'onlineOrder'>,
  i: { venueId: string; orderId: string },
): Promise<boolean> {
  return (await db.onlineOrder.findFirst({ where: { orderId: i.orderId, venueId: i.venueId }, select: { id: true } })) != null
}

export const ONLINE_ORDER_PAID_AT_REGISTER = 'ONLINE_ORDER_PAID_AT_REGISTER' as const
export const MENSAJE_SE_COBRA_EN_CAJA = 'Este pedido se cobra en caja con efectivo, tarjeta o saldo.'

/**
 * S9 (P2-5): un INICIO nuevo de cripto (B4Bit) sobre cualquier pedido en línea ⇒ 409, antes de crear nada. B4Bit confirma minutos
 * después y, si para entonces el folio venció, el dinero quedaba para conciliar a mano. Lo ya iniciado antes no pasa por aquí: su
 * confirmación sigue registrando el dinero.
 */
export async function assertNotOnlineOrderInTx(
  db: Pick<Prisma.TransactionClient, 'onlineOrder'>,
  i: { venueId: string; orderId: string },
): Promise<void> {
  if (await esCuentaDeFolioEnTx(db, i)) throw new ConflictError(MENSAJE_SE_COBRA_EN_CAJA, ONLINE_ORDER_PAID_AT_REGISTER)
}

/** S9: anular TODOS los artículos de un folio es cancelarlo; se cancela por su camino, que regresa sus beneficios. */
export const FOLIO_SE_CANCELA_COMO_PEDIDO = 'FOLIO_SE_CANCELA_COMO_PEDIDO' as const
export const MENSAJE_FOLIO_SE_CANCELA_COMO_PEDIDO = 'Este es un pedido en línea: cancélalo como pedido'

/**
 * ¿Este pago es la tarjeta que Stripe cobró por un pedido en línea? La usan el freno de abajo y el detalle del cobro que lee la caja
 * (hz:801a9cf9:D5), para que la app diga lo mismo que el SERVIDOR va a contestar.
 */
export async function esTarjetaDePedidoEnLinea(
  db: Db,
  i: { venueId: string; orderId: string | null; processorId: string | null },
): Promise<boolean> {
  if (!i.orderId || !i.processorId) return false
  const card = await findCardOnlineOrderInTx(db, { venueId: i.venueId, orderId: i.orderId })
  // `charge.paymentIntentId` siempre existe desde AUTHORIZED (la confirmación lo escribe), y la captura escribe el `processorId` con
  // `state.paymentIntentId ?? charge.paymentIntentId`: el mismo PI. Sin PI (PENDING_AUTH) aún no hay cobro de Stripe que proteger.
  return card?.charge?.paymentIntentId === i.processorId
}

/**
 * El cobro de Stripe de un cargo (su `processorId` es el PaymentIntent del cargo, como lo escribe la captura) sólo se devuelve
 * desde Pedidos en línea, que regresa el dinero a la tarjeta. Otro pago de la misma cuenta (p. ej. un cobro tardío de la TPV) sigue
 * su camino de siempre.
 */
export async function assertCardRefundGoesThroughOnlineOrders(
  db: Db,
  i: {
    venueId: string
    paymentId: string
    viaOnlineOrders?: true
    /** El pago ya leído por quien llama (su `orderId` lo revalida el candado del cobro; `processorId` no cambia): ahorra la lectura. */
    payment?: { orderId: string | null; processorId: string | null }
  },
): Promise<void> {
  if (i.viaOnlineOrders === true) return
  const payment =
    i.payment ??
    (await db.payment.findFirst({ where: { id: i.paymentId, venueId: i.venueId }, select: { orderId: true, processorId: true } }))
  if (payment && (await esTarjetaDePedidoEnLinea(db, { venueId: i.venueId, orderId: payment.orderId, processorId: payment.processorId }))) {
    throw new ConflictError(
      'Devuelve este pago desde Pedidos en línea para que regrese a la tarjeta del cliente.',
      'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS',
    )
  }
}

/**
 * Un cobro YA hecho (la TPV registra dinero que ya se movió) no se rechaza. Si el pedido de tarjeta ya estaba cobrado, el cliente
 * pagó dos veces: 🚨 y bitácora para que el negocio devuelva uno. Va después del commit y nunca lanza.
 */
export async function avisarCobroDobleSobrePedidoConTarjeta(
  db: Db,
  i: { venueId: string; orderId: string; paymentId: string; staffId?: string | null; source: string },
): Promise<void> {
  try {
    const card = await findCardOnlineOrderInTx(db, i)
    if (card?.charge?.status !== OnlineOrderChargeStatus.CAPTURED) return
    logger.error('🚨 [OnlineOrderCard] cobro registrado sobre un pedido ya cobrado con tarjeta: el cliente pagó dos veces', i)
    // Import dinámico: las guardas cargan en `orderCancelGuard` y los cobros; la bitácora sólo hace falta aquí.
    const { logAction } = await import('@/services/dashboard/activity-log.service')
    await logAction({
      staffId: i.staffId ?? null,
      venueId: i.venueId,
      action: 'ONLINE_ORDER_CARD_DOUBLE_PAYMENT',
      entity: 'Order',
      entityId: i.orderId,
      data: { paymentId: i.paymentId, chargeId: card.charge.id, source: i.source },
    })
  } catch (error) {
    logger.error('[OnlineOrderCard] no se pudo revisar el cobro doble', {
      ...i,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
