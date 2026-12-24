/**
 * Con qué entró cada persona a su clase (hz:99e19f75:D14): para la lista de la clase del DASHBOARD, las apps y el MCP. Sólo lee y sólo
 * dice lo que quedó LIGADO a la reserva. Un descuento hecho a mano desde la ficha del paquete no trae la reserva: aquí sale `NONE`, que
 * quiere decir «no hay pago registrado», nunca «debe».
 *
 * La cuenta es la viva de la reserva o, si se juntó con otra, la que la recibió. 🔴 Se lee su DINERO, no su etiqueta: una devolución no
 * cambia `paymentStatus`, y una cortesía cierra la cuenta como PAID. Los créditos, el NETO de los movimientos de esta reserva: nunca los
 * saldos (un Ilimitado vale 99,999 por dentro).
 */
import type { AggregatorProvider, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { refundedItemsOfOrder } from '@/services/dashboard/refund.dashboard.service'
import { PAGO_PARA_SALDO_SELECT, summarizeRefunds } from '@/services/shared/orderBalance'
import { ALIVE_ORDER_EXCLUDED_STATUSES, cuentaUnidaDeLaLlegada } from './createOrderFromReservation'
import { isReservationPrepaymentTenderKind, sinReversoDelAnticipo } from './reservationPrepaymentPredicates'

export type ConQueEntro =
  | { kind: 'PASS'; provider: AggregatorProvider }
  /** `coveredSeats` = lugares que pagó el paquete; menos que `partySize` = los demás no. */
  | { kind: 'CREDIT_PACK'; packName: string; coveredSeats: number }
  /** `NO_CHARGE` = su cuenta se cerró en $0 (cortesía, descuento o puntos): nadie pagó, y la clase no era gratis. */
  | { kind: 'PAID_ORDER' | 'PARTIAL_ORDER' | 'REFUNDED' | 'NO_CHARGE' | 'FREE' | 'NONE' }
  | { kind: 'ONLINE_PAYMENT'; amount: number }

interface Persona {
  id: string
  partySize: number
  depositStatus: string | null
  depositAmount: Prisma.Decimal | null
  aggregatorBooking: { provider: AggregatorProvider } | null
}

/** Los campos de la reserva que hacen falta, para sumarlos al `select` de quien la lee. */
export const PARA_SABER_CON_QUE_ENTRO = {
  depositStatus: true,
  depositAmount: true,
  checkedInAt: true,
  statusLog: true,
} satisfies Prisma.ReservationSelect

/**
 * A qué hora llegó, o `null` si no se sabe: «Sí llegó» a mano y una llegada marcada con la clase ya terminada guardan la hora del TOQUE,
 * no la de la persona. El kiosco sí manda la suya.
 */
export function horaDeLlegada(guardada: Date | null, statusLog: Prisma.JsonValue, terminaLaClase: Date): Date | null {
  if (!guardada || guardada > terminaLaClase) return null
  const llegada = (Array.isArray(statusLog) ? (statusLog as any[]) : []).filter(e => e?.status === 'CHECKED_IN').at(-1)
  return llegada?.correctionOf === 'NO_SHOW' && llegada.source !== 'KIOSK' ? null : guardada
}

/** Una reserva tiene pocos movimientos (canje, devolución, a lo más un re-descuento); el tope sólo cuida la consulta. */
const MOVIMIENTOS_POR_RESERVA = 50

export async function conQueEntraron(
  venueId: string,
  personas: Persona[],
  clase: { id: string; price: Prisma.Decimal; requireCreditForBooking: boolean },
): Promise<Map<string, ConQueEntro>> {
  if (personas.length === 0) return new Map()
  const ids = personas.map(p => p.id)
  const CUENTA = {
    id: true,
    paymentStatus: true,
    total: true,
    payments: { where: { status: 'COMPLETED' }, select: { ...PAGO_PARA_SALDO_SELECT, tenderType: { select: { systemKind: true } } } },
    // El renglón de la clase. Por tipo y no sólo por producto: al cambiarla de clase, su cuenta conserva el renglón de la anterior.
    items: {
      where: { OR: [{ productId: clase.id }, { product: { type: 'CLASS' } }] },
      select: { id: true, quantity: true, total: true },
    },
  } satisfies Prisma.OrderSelect
  const [movimientos, cuentas] = await Promise.all([
    prisma.creditTransaction.findMany({
      where: { venueId, reservationId: { in: ids }, type: { in: ['REDEEM', 'REFUND'] } },
      select: {
        reservationId: true,
        type: true,
        quantity: true,
        creditPackPurchase: { select: { creditPack: { select: { name: true } } } },
      },
      orderBy: { createdAt: 'asc' },
      take: ids.length * MOVIMIENTOS_POR_RESERVA,
    }),
    // A lo más una por reserva: índice `Order_reservationId_alive_or_merged_key`.
    prisma.order.findMany({
      where: {
        venueId,
        reservationId: { in: ids },
        OR: [{ status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } }, { mergedIntoOrderId: { not: null } }],
      },
      select: { ...CUENTA, reservationId: true, mergedIntoOrderId: true },
      take: ids.length,
    }),
  ])

  const paquetes = new Map<string, { nombres: Set<string>; lugares: number }>()
  for (const m of movimientos) {
    const p = paquetes.get(m.reservationId!) ?? { nombres: new Set<string>(), lugares: 0 }
    // Un REFUND de 0 es la marca de una cancelación tardía, no una devolución.
    p.lugares += m.type === 'REDEEM' ? Math.abs(m.quantity) : -Math.max(0, m.quantity)
    if (m.type === 'REDEEM') p.nombres.add(m.creditPackPurchase.creditPack.name)
    paquetes.set(m.reservationId!, p)
  }

  /** Lo que el dinero de una cuenta dice de la CLASE, o `null` si nada: sin cobrar, o la clase ya no está ahí (se separó o se quitó). */
  const loQueDice = async (c: Prisma.OrderGetPayload<{ select: typeof CUENTA }>): Promise<ConQueEntro | null> => {
    if ((c.paymentStatus !== 'PAID' && c.paymentStatus !== 'PARTIAL') || c.items.length === 0) return null
    const cobros = c.payments.filter(p => p.type !== 'REFUND' && Number(p.amount) > 0)
    if (c.items.every(i => Number(i.total) <= 0) || (cobros.length === 0 && Number(c.total) <= 0)) return { kind: 'NO_CHARGE' }
    const { refundState } = summarizeRefunds(sinReversoDelAnticipo(c.payments))
    if (refundState === 'FULL') return { kind: 'REFUNDED' }
    if (refundState === 'PARTIAL') {
      // Devolver un artículo es raro: se pregunta cuenta por cuenta si lo devuelto fue la clase.
      const devueltos = await refundedItemsOfOrder(prisma, venueId, c.id)
      if (c.items.every(i => (devueltos.get(i.id)?.quantity ?? 0) >= i.quantity)) return { kind: 'REFUNDED' }
    }
    if (c.paymentStatus === 'PARTIAL') return { kind: 'PARTIAL_ORDER' }
    // La llegada aplica en la cuenta lo que ya había pagado en línea: si no hay otro cobro, sigue siendo eso.
    return cobros.length > 0 && cobros.every(p => isReservationPrepaymentTenderKind(p.tenderType?.systemKind))
      ? { kind: 'ONLINE_PAYMENT', amount: cobros.reduce((suma, p) => suma + Number(p.amount), 0) }
      : { kind: 'PAID_ORDER' }
  }
  const pago = new Map<string, ConQueEntro | null>()
  for (const c of cuentas) {
    let cuenta: Prisma.OrderGetPayload<{ select: typeof CUENTA }> | null = c
    if (c.mergedIntoOrderId) {
      // Juntar la cuenta de una llegada con otra es raro: se sigue una por una.
      const destino = (await cuentaUnidaDeLaLlegada(prisma, { reservationId: c.reservationId!, venueId }))?.destino
      cuenta =
        destino && !ALIVE_ORDER_EXCLUDED_STATUSES.includes(destino.status)
          ? await prisma.order.findFirst({ where: { id: destino.id, venueId }, select: CUENTA })
          : null
    }
    pago.set(c.reservationId!, cuenta && (await loQueDice(cuenta)))
  }

  const deEsta = (p: Persona): ConQueEntro => {
    if (p.aggregatorBooking) return { kind: 'PASS', provider: p.aggregatorBooking.provider }
    const paquete = paquetes.get(p.id)
    if (paquete && paquete.lugares > 0) {
      return { kind: 'CREDIT_PACK', packName: [...paquete.nombres].join(' + '), coveredSeats: Math.min(paquete.lugares, p.partySize) }
    }
    const cuenta = pago.get(p.id)
    if (cuenta) return cuenta
    if (p.depositStatus === 'PAID' || p.depositStatus === 'FORFEITED')
      return { kind: 'ONLINE_PAYMENT', amount: Number(p.depositAmount ?? 0) }
    // ponytail: sin monto guardado, el precio de HOY es la única señal (misma nota que «Sí llegó»).
    // Una clase en $0 «sólo con paquete» no es gratis: quien entra sin paquete no trae nada.
    return { kind: !clase.requireCreditForBooking && Number(p.depositAmount ?? clase.price) <= 0 ? 'FREE' : 'NONE' }
  }
  return new Map(personas.map(p => [p.id, deEsta(p)]))
}
