/**
 * Con qué entró cada persona a su clase (hz:99e19f75:D14): para la lista de la clase del DASHBOARD, las apps y el MCP. Sólo lee y sólo
 * dice lo que quedó LIGADO a la reserva. Un descuento hecho a mano desde la ficha del paquete no trae la reserva: aquí sale `NONE`, que
 * quiere decir «no hay pago registrado», nunca «debe».
 *
 * Mismas reglas que «Sí llegó» (`undoNoShow.service`): la cuenta viva de la reserva o, si se juntó con otra, la que la recibió; y «gratis»
 * lo dice primero lo que la reserva guardó al reservar. Los créditos, el NETO de los movimientos de esta reserva: nunca los saldos (un
 * Ilimitado vale 99,999 por dentro).
 */
import type { AggregatorProvider, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ALIVE_ORDER_EXCLUDED_STATUSES, cuentaUnidaDeLaLlegada } from './createOrderFromReservation'

export type ConQueEntro =
  | { kind: 'PASS'; provider: AggregatorProvider }
  /** `coveredSeats` = lugares que pagó el paquete; menos que `partySize` = los demás no. */
  | { kind: 'CREDIT_PACK'; packName: string; coveredSeats: number }
  | { kind: 'PAID_ORDER' | 'PARTIAL_ORDER' | 'REFUNDED' | 'FREE' | 'NONE' }
  | { kind: 'ONLINE_PAYMENT'; amount: number }

interface Persona {
  id: string
  partySize: number
  depositStatus: string | null
  depositAmount: Prisma.Decimal | null
  aggregatorBooking: { provider: AggregatorProvider } | null
}

/** Los campos de la reserva que hacen falta, para sumarlos al `select` de quien la lee. */
export const PARA_SABER_CON_QUE_ENTRO = { depositStatus: true, depositAmount: true } satisfies Prisma.ReservationSelect

/** Una reserva tiene pocos movimientos (canje, devolución, a lo más un re-descuento); el tope sólo cuida la consulta. */
const MOVIMIENTOS_POR_RESERVA = 50

export async function conQueEntraron(
  venueId: string,
  personas: Persona[],
  precioDeLaClase: Prisma.Decimal,
): Promise<Map<string, ConQueEntro>> {
  if (personas.length === 0) return new Map()
  const ids = personas.map(p => p.id)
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
      select: { reservationId: true, paymentStatus: true, mergedIntoOrderId: true },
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

  const pago = new Map<string, string | null>()
  for (const c of cuentas) {
    if (!c.mergedIntoOrderId) pago.set(c.reservationId!, c.paymentStatus)
    else {
      // Juntar la cuenta de una llegada con otra es raro: se sigue una por una.
      const destino = (await cuentaUnidaDeLaLlegada(prisma, { reservationId: c.reservationId!, venueId }))?.destino
      pago.set(c.reservationId!, destino && !ALIVE_ORDER_EXCLUDED_STATUSES.includes(destino.status) ? destino.paymentStatus : null)
    }
  }

  const deEsta = (p: Persona): ConQueEntro => {
    if (p.aggregatorBooking) return { kind: 'PASS', provider: p.aggregatorBooking.provider }
    const paquete = paquetes.get(p.id)
    if (paquete && paquete.lugares > 0) {
      return { kind: 'CREDIT_PACK', packName: [...paquete.nombres].join(' + '), coveredSeats: Math.min(paquete.lugares, p.partySize) }
    }
    const cuenta = pago.get(p.id)
    if (cuenta === 'PAID') return { kind: 'PAID_ORDER' }
    if (cuenta === 'PARTIAL') return { kind: 'PARTIAL_ORDER' }
    if (p.depositStatus === 'PAID' || p.depositStatus === 'FORFEITED')
      return { kind: 'ONLINE_PAYMENT', amount: Number(p.depositAmount ?? 0) }
    if (cuenta === 'REFUNDED' || p.depositStatus === 'REFUNDED') return { kind: 'REFUNDED' }
    // ponytail: sin monto guardado, el precio de HOY es la única señal (misma nota que «Sí llegó»).
    return { kind: Number(p.depositAmount ?? precioDeLaClase) <= 0 ? 'FREE' : 'NONE' }
  }
  return new Map(personas.map(p => [p.id, deEsta(p)]))
}
