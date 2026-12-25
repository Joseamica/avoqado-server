// src/services/online-ordering/card/devuelto.ts
/**
 * D661 (Task 5): el cierre «Devuelto» de un pedido con tarjeta de «Nadie», COMPARTIDO por los dos destinos de la devolución (la
 * tarjeta y, en la Task 6, el saldo a favor). No cancela nada («Cierre por devolución» del plan): el pedido pasa a «Entregado»
 * (`COMPLETED`) con `refundedAt` y la venta queda como cualquier venta reembolsada (PAID con renglones REFUND). `COMPLETED` no está en
 * `FOLIO_CERRADO`, así que ni `syncPaidClosedFolios` ni `revivirFolioSaldadoEnTx` lo reviven.
 */
import { OnlineOrderCardRefundStatus as R, OnlineOrderPaymentMode, OnlineOrderStatus, type OnlineOrder, type Prisma } from '@prisma/client'
import { gastoCreditosDePaquete, regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import type { TxConReintento } from '@/utils/serializableRetry'
import { esperaLlegada } from '../alLlegar/visibilidad'
import type { CreditoAlDevolver, EfectoDeDevolucion } from '../constants'

/** Una devolución que YA tiene su renglón REFUND en el libro: a la tarjeta anotada, revertida o resuelta (y el saldo a favor nace RESOLVED). */
export const DEVOLUCION_ANOTADA: R[] = [R.RECORDED, R.REVERSED, R.RESOLVED]
/** Lo que una devolución de «Nadie» reserva (y cierra desde la reserva): por entregar. */
export const ENTREGABLE: OnlineOrderStatus[] = [OnlineOrderStatus.ACCEPTED, OnlineOrderStatus.READY]
/**
 * Ya «Entregado» (una persona) o «No lo recogió» (el cierre del día): sólo se le pone la marca. Se LEE en lista: `status:
 * OnlineOrderStatus.COMPLETED` es la forma de una escritura y la vigila `escritoresDeEntregado`.
 */
export const YA_ENTREGADO: OnlineOrderStatus[] = [OnlineOrderStatus.COMPLETED]
/**
 * hz:be9ff982:D1: pagado con tarjeta y todavía no llegan por él. Se reserva y se cierra igual que lo entregable, pero va aparte: si la
 * devolución falla vuelve a esperar y su cocina NO se rearma (nunca se armó).
 */
export const EN_ESPERA: OnlineOrderStatus[] = [OnlineOrderStatus.AWAITING_ARRIVAL]
/** El filtro de lo `EN_ESPERA`. El de salida comparte el estado, pero se pagó en caja: ninguna devolución de aquí lo toma. */
export const EN_ESPERA_WHERE = { status: { in: EN_ESPERA }, salidaDeReservaId: null } satisfies Prisma.OnlineOrderWhereInput

export const EFECTO_SELECT = {
  requiresAcceptance: true,
  status: true,
  salidaDeReservaId: true,
  pickupDeadlineAt: true,
  noArrivalAt: true,
} satisfies Prisma.OnlineOrderSelect

/** El efecto de devolverlo AHORA: el único cálculo, para lo que se enseña y para la decisión. `null` en «Mi equipo»: no lo cierra. */
export function efectoDeDevolucion(o: Pick<OnlineOrder, keyof typeof EFECTO_SELECT>, ahora: Date): EfectoDeDevolucion | null {
  if (o.requiresAcceptance !== false) return null
  if (esperaLlegada(o)) return o.noArrivalAt || (o.pickupDeadlineAt && o.pickupDeadlineAt <= ahora) ? 'SIN_LLEGADA' : 'EN_ESPERA'
  // Cualquier otro estado (cancelado, rechazado, vencido…) cae en `ENTREGADO` a propósito: se devuelve sin tocar el pedido.
  return ENTREGABLE.includes(o.status) ? 'POR_ENTREGAR' : 'ENTREGADO'
}
/** ¿Se reserva y queda «Devuelto»? */
export const quedaDevuelto = (efecto: EfectoDeDevolucion | null): boolean => efecto !== null && efecto !== 'ENTREGADO'

const ENTREGA_SELECT = {
  status: true,
  arrivedAt: true,
  notPickedUpAt: true,
  order: { select: { orderNumber: true } },
} satisfies Prisma.OnlineOrderSelect
type Entrega = Prisma.OnlineOrderGetPayload<{ select: typeof ENTREGA_SELECT }>
const yaLoRecibio = (o: Entrega): boolean => !!o.arrivedAt || (YA_ENTREGADO.includes(o.status) && !o.notPickedUpAt)

/**
 * hz:a5bfc2b4:D1: lo que ella nunca recibió y se le devuelve completo le regresa también el crédito de su paquete. «Entregado» y «Ya se
 * entregó» quedan `COMPLETED` sin `notPickedUpAt`, y uno con «Ya llegó» trae `arrivedAt`: ésos no. Se decide con el pedido como estaba ANTES
 * de cerrarlo, bajo el candado de la orden.
 */
async function regresarLoNoRecibidoEnTx(tx: TxConReintento, i: { venueId: string; orderId: string }, antes: Entrega): Promise<void> {
  if (yaLoRecibio(antes)) return
  await regresarPaqueteEnTx(tx, { venueId: i.venueId, orderId: i.orderId, folio: antes.order.orderNumber, porque: 'se devolvió' })
}

/**
 * Lo mismo, antes de cerrarlo: el saldo a favor toma su ficha y su sobre, y los créditos van primero (saldos → compras → … → ficha → sobres).
 * El cierre ya no encuentra nada que regresar, y si no cierra, se deshace todo.
 */
export async function regresarPaqueteAntesDeDevolverEnTx(tx: TxConReintento, i: { venueId: string; orderId: string }): Promise<void> {
  const antes = await tx.onlineOrder.findFirst({ where: { orderId: i.orderId, venueId: i.venueId }, select: ENTREGA_SELECT })
  if (antes) await regresarLoNoRecibidoEnTx(tx, i, antes)
}

/**
 * hz:24d26862:D8: qué pasaría con el crédito de su paquete si se devuelve AHORA, para decirlo antes de confirmar; `null` si no gastó ninguno
 * o ya regresó. «Mi equipo» (`requiresAcceptance`) no se cierra «Devuelto», así que ahí el crédito nunca regresa solo.
 */
export async function creditoAlDevolver(
  db: Prisma.TransactionClient,
  i: { venueId: string; orderId: string },
): Promise<CreditoAlDevolver | null> {
  const o = await db.onlineOrder.findFirst({
    where: { ...i, paymentMode: OnlineOrderPaymentMode.CARD_ONLINE },
    select: { requiresAcceptance: true, ...ENTREGA_SELECT },
  })
  if (!o || !(await gastoCreditosDePaquete(db, i.venueId, i.orderId))) return null
  return o.requiresAcceptance || yaLoRecibio(o) ? 'NO_REGRESA' : 'REGRESA'
}

export type CierreDevuelto = { cerrado: false } | { cerrado: true; onlineOrderId: string; orderNumber: string; desde: OnlineOrderStatus }

/**
 * Cierra «Devuelto», bajo el candado de la orden (lo toma aquí: tomarlo otra vez en la misma transacción no espera). Garantías:
 * - Sólo un pedido de «Nadie» (`requiresAcceptance: false`) pagado con tarjeta en línea, y sólo si su cargo ya tiene una devolución
 *   ANOTADA (con su renglón REFUND): nunca «Devuelto» sin el dinero devuelto en el libro.
 * - `ACCEPTED`/`READY`/`AWAITING_ARRIVAL` sólo con su reserva (`refundRequestedAt`) → `COMPLETED` + `completedAt` + `refundedAt`. Ya
 *   `COMPLETED` (entregado o «No lo recogió») → sólo `refundedAt`. Cualquier otro estado, o ya con `refundedAt`: nada (`cerrado: false`).
 * - Cada rama es un CAS que repite todas sus condiciones: idempotente, y la que gana escribe en la MISMA transacción la cocina limpia
 *   (`kitchenPendingAt = null`: lo devuelto ya no se cocina), el crédito de su paquete si nunca lo recibió, y su bitácora
 *   `ONLINE_ORDER_CLOSED_AS_REFUNDED`, una sola vez.
 * Quien llama avisa a la bandeja después del commit.
 */
export async function cerrarComoDevueltoEnTx(
  tx: TxConReintento,
  i: { venueId: string; orderId: string; now: Date; staffId?: string | null },
): Promise<CierreDevuelto> {
  if (!(await lockExistingOrderForPayment(tx, { venueId: i.venueId, orderId: i.orderId }))) return { cerrado: false }
  const row = await tx.onlineOrder.findFirst({
    where: { orderId: i.orderId, venueId: i.venueId },
    select: { id: true, ...ENTREGA_SELECT },
  })
  if (!row) return { cerrado: false }
  const anotada = { charge: { is: { cardRefunds: { some: { status: { in: DEVOLUCION_ANOTADA } } } } } }
  const espera = EN_ESPERA.includes(row.status)
  const cas =
    espera || ENTREGABLE.includes(row.status)
      ? await tx.onlineOrder.updateMany({
          where: {
            id: row.id,
            requiresAcceptance: false,
            paymentMode: OnlineOrderPaymentMode.CARD_ONLINE,
            refundRequestedAt: { not: null },
            ...(espera ? EN_ESPERA_WHERE : { status: { in: ENTREGABLE } }),
            refundedAt: null,
            ...anotada,
          },
          data: { status: OnlineOrderStatus.COMPLETED, completedAt: i.now, refundedAt: i.now },
        })
      : await tx.onlineOrder.updateMany({
          where: {
            id: row.id,
            requiresAcceptance: false,
            paymentMode: OnlineOrderPaymentMode.CARD_ONLINE,
            status: { in: YA_ENTREGADO },
            refundedAt: null,
            ...anotada,
          },
          data: { refundedAt: i.now },
        })
  if (cas.count !== 1) return { cerrado: false }
  await regresarLoNoRecibidoEnTx(tx, i, row)
  await tx.order.updateMany({ where: { id: i.orderId, venueId: i.venueId }, data: { kitchenPendingAt: null } })
  await tx.activityLog.create({
    data: {
      venueId: i.venueId,
      staffId: i.staffId ?? null,
      action: 'ONLINE_ORDER_CLOSED_AS_REFUNDED',
      entity: 'OnlineOrder',
      entityId: row.id,
      data: { orderNumber: row.order.orderNumber, desde: row.status },
    },
  })
  return { cerrado: true, onlineOrderId: row.id, orderNumber: row.order.orderNumber, desde: row.status }
}
