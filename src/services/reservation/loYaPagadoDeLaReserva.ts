/**
 * Los servicios de una reserva que ya se pagaron con créditos de paquete, para que la cuenta del check-in no los vuelva a cobrar
 * (hz:fefa11b6:D20, bloque 0a).
 *
 * Antes, `createOrderFromReservation` abría la cuenta a precio de lista aunque la clienta hubiera pagado la clase con créditos: salía
 * en «Sin cobrar» y la caja podía cobrarla dos veces. Ahora los lugares pagados con créditos entran en $0 con la nota «Pagada con
 * paquete» y los demás a su precio. Si un servicio tiene lugares de los dos tipos (p. ej. la reserva pasó de 1 a 2 personas después
 * del canje, Codex 0-r3), se parte en dos renglones, y CADA renglón lleva los extras de SUS lugares (precio × sus lugares, la misma
 * forma que el renglón entero de siempre): inventario, ingresos y factura leen cada extra una vez por lugar (Codex 0-r2 #8). Los
 * extras se siguen cobrando. La cuenta sigue ABIERTA aunque quede en $0: se le puede agregar un consumo, deshacer la llegada no deja
 * una venta, y el turno y el cobro corren como siempre (Codex 0-r1 #4-#6, #9).
 *
 * Créditos = el NETO por producto de los movimientos de ESTA reserva: canjes (`REDEEM`, cantidad negativa) menos devoluciones
 * positivas (`REFUND` > 0; un `REFUND` de 0 es sólo la marca de una cancelación tardía). Un pase Ilimitado deja el mismo `REDEEM −1`
 * y se trata igual. 🔴 Nunca se leen los saldos (`remainingQuantity`, `originalQuantity`): en un Ilimitado valen 99,999 por dentro.
 * No se depende de `creditPackItemId` (puede ser null). Un canje ya hecho cubre aunque después marquen la compra «reembolsada»: esa
 * marca sólo anula lo que quedaba (`refundPurchase`).
 *
 * El depósito en línea NO se aplica aquí: aplicarlo bien pide registrarlo como pago de la cuenta (forma «aplicación de anticipos»),
 * no como precio rebajado (perdería extras y comisiones a precio de lista; Codex 0-r1 #1, #7, #14). Va a la deuda.
 */
import { Prisma } from '@prisma/client'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'

export const NOTA_PAGADA_CON_PAQUETE = 'Pagada con paquete'

/** Una reserva tiene pocos movimientos (uno por servicio y lugar, más su devolución); el tope sólo cuida la consulta. */
const TOPE_DE_MOVIMIENTOS = 200

export async function creditosDeLaReserva(
  tx: Prisma.TransactionClient,
  args: { venueId: string; reservationId: string },
): Promise<Map<string, number>> {
  const movimientos = await tx.creditTransaction.findMany({
    where: { venueId: args.venueId, reservationId: args.reservationId, type: { in: ['REDEEM', 'REFUND'] } },
    select: { type: true, quantity: true, creditItemBalance: { select: { productId: true } } },
    take: TOPE_DE_MOVIMIENTOS,
  })
  const porProducto = new Map<string, number>()
  for (const m of movimientos) {
    const gastados = m.type === 'REDEEM' ? Math.abs(m.quantity) : m.quantity > 0 ? -m.quantity : 0
    const pid = m.creditItemBalance.productId
    porProducto.set(pid, (porProducto.get(pid) ?? 0) + gastados)
  }
  for (const [pid, n] of porProducto) if (n <= 0) porProducto.delete(pid)
  return porProducto
}

/** Un tramo de lugares de un servicio: `pagado` = esos lugares ya los pagó un crédito. */
export type Tramo = { quantity: number; pagado: boolean }

/**
 * Los tramos de cada servicio (por su posición en la reserva): primero los lugares pagados con créditos, luego los demás. Sin créditos
 * es un solo tramo con todos los lugares, igual que antes. Los créditos de un producto se gastan una vez aunque se repita en la reserva.
 */
export function tramosPorCreditos(productIds: string[], lugares: number, creditos: Map<string, number>): Tramo[][] {
  const quedan = new Map(creditos)
  return productIds.map(pid => {
    const pagados = Math.min(lugares, quedan.get(pid) ?? 0)
    quedan.set(pid, (quedan.get(pid) ?? 0) - pagados)
    const tramos: Tramo[] = []
    if (pagados > 0) tramos.push({ quantity: pagados, pagado: true })
    if (lugares - pagados > 0) tramos.push({ quantity: lugares - pagados, pagado: false })
    return tramos
  })
}

/** Los servicios de la reserva, en su orden: la lista de varios servicios o, si no hay, el servicio suelto. */
export function productIdsDeLaReserva(r: { productIds: string[] | null; productId: string | null }): string[] {
  return r.productIds && r.productIds.length > 0 ? r.productIds : r.productId ? [r.productId] : []
}

/**
 * hz:nube0000:na59c6c6 · ¿La cuenta trae EXACTAMENTE lo que hoy reserva su cita (cada servicio, por sus lugares)? Ni de más (un producto
 * agregado) ni de menos (se separó o se quitó algo, o la reserva ya es para más personas). La de un folio que se cambió de clase, no; ni
 * la que recibió otra cuenta: lo que llegó puede tapar lo que se separó (Codex código r1 #3). Por lo mismo, un renglón que no nació con la
 * cuenta no es de la reserva aunque sea el mismo servicio (r2 #2).
 *
 * `yaCerrada`: la cuenta se cerró y no le queda dinero; lo de más ya no importa, sólo que no le hayan separado nada (lo anulado sigue
 * siendo suyo).
 */
export async function traeSoloLoReservado(
  tx: Pick<Prisma.TransactionClient, 'order'>,
  a: { venueId: string; orderId: string; yaCerrada?: boolean },
): Promise<boolean> {
  const cuenta = await tx.order.findFirst({
    where: { id: a.orderId, venueId: a.venueId },
    select: {
      createdAt: true,
      reservation: { select: { productId: true, productIds: true, partySize: true, changedToReservationId: true } },
      items: { where: a.yaCerrada ? {} : { removedAt: null }, select: { productId: true, quantity: true, createdAt: true } },
    },
  })
  if (!cuenta?.reservation || cuenta.reservation.changedToReservationId) return false
  if ((await tx.order.count({ where: { venueId: a.venueId, mergedIntoOrderId: a.orderId } })) > 0) return false
  const diferencia = new Map<string | null, number>()
  const suma = (id: string | null, n: number) => diferencia.set(id, (diferencia.get(id) ?? 0) + n)
  for (const id of productIdsDeLaReserva(cuenta.reservation)) suma(id, cuenta.reservation.partySize ?? 1)
  // La cuenta y sus renglones se guardan en la misma transacción, que no dura más que esto; lo que se agrega a mano llega después.
  const nacioConElla = (r: { createdAt: Date }) =>
    Math.abs(r.createdAt.getTime() - cuenta.createdAt.getTime()) <= ORDER_LOCK_WAIT_BUDGET.timeout
  for (const renglon of cuenta.items) {
    if (nacioConElla(renglon)) suma(renglon.productId, -renglon.quantity)
    else if (!a.yaCerrada) return false
  }
  return [...diferencia.values()].every(n => (a.yaCerrada ? n <= 0 : n === 0))
}

/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4): los servicios de la reserva con al menos un lugar pagado por un crédito (un tramo
 * `pagado`), con la MISMA regla que la cuenta del check-in. Un crédito de un servicio que ya no está en la reserva no cuenta.
 */
export function productosPagadosConPaquete(productIds: string[], lugares: number, creditos: Map<string, number>): string[] {
  const tramos = tramosPorCreditos(productIds, lugares, creditos)
  return productIds.filter((_, i) => tramos[i].some(t => t.pagado))
}
