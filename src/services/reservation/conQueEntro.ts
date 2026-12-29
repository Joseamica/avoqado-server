/**
 * Con qué entró cada persona a su clase (hz:99e19f75:D14): para la lista de la clase del DASHBOARD, las apps y el MCP. Sólo lee y sólo
 * dice lo que quedó LIGADO a la reserva. Un descuento hecho a mano desde la ficha del paquete no trae la reserva: aquí sale `NONE`, que
 * quiere decir «no hay pago registrado», nunca «debe».
 *
 * 🔴 No lo deduce de la etiqueta de la cuenta: una devolución no cambia `paymentStatus` y una cortesía la cierra como PAID. Pregunta dónde
 * está HOY el renglón de su clase (su marca lo sigue al separar, juntar o cambiar de clase) y cuánto cobró ese renglón, con cortesías,
 * descuentos y premios (`leerCobradoDeLasOrdenes`, lo mismo que usan las devoluciones). Los créditos, el NETO de los movimientos de esta
 * reserva: nunca los saldos (un Ilimitado vale 99,999 por dentro).
 */
import type { AggregatorProvider, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { refundedItemsOfOrder } from '@/services/dashboard/refund.dashboard.service'
import { leerCobradoDeLasOrdenes } from '@/services/fiscal/cobradoDeLaOrden'
import { ALIVE_ORDER_EXCLUDED_STATUSES } from './createOrderFromReservation'
import { laApartaronGratis } from './cuentaDeLaLlegada'
import {
  etiquetaDeSuLlegadaDeshecha,
  isReservationPrepaymentTenderKind,
  marcasDeLaLlegada,
  reservaDeSuMarca,
  sinReversoDelAnticipo,
} from './reservationPrepaymentPredicates'

export type ConQueEntro =
  | { kind: 'PASS'; provider: AggregatorProvider }
  /** `coveredSeats` = lugares que pagó el paquete; menos que `partySize` = los demás no. */
  | { kind: 'CREDIT_PACK'; packName: string; coveredSeats: number }
  /** `NO_CHARGE` = en su cuenta la clase quedó en $0 (cortesía, descuento, premio o puntos): nadie la pagó, y no era gratis. */
  | { kind: 'PAID_ORDER' | 'PARTIAL_ORDER' | 'REFUNDED' | 'NO_CHARGE' | 'FREE' | 'NONE' }
  | { kind: 'ONLINE_PAYMENT'; amount: number }

interface Persona {
  id: string
  partySize: number
  depositStatus: string | null
  depositAmount: Prisma.Decimal | null
  refundStatus: string | null
  depositSettledAt: Date | null
  aggregatorBooking: { provider: AggregatorProvider } | null
}

/** Los campos de la reserva que hacen falta, para sumarlos al `select` de quien la lee. */
export const PARA_SABER_CON_QUE_ENTRO = {
  depositStatus: true,
  depositAmount: true,
  refundStatus: true,
  depositSettledAt: true,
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
  /** La transacción de quien ya tiene tomada la reserva («Sí llegó»): se lee por ella y no por otra conexión. */
  client: Prisma.TransactionClient = prisma,
): Promise<Map<string, ConQueEntro>> {
  if (personas.length === 0) return new Map()
  const ids = personas.map(p => p.id)
  const viva = { venueId, status: { notIn: ALIVE_ORDER_EXCLUDED_STATUSES } } satisfies Prisma.OrderWhereInput
  // Una clase es un solo servicio: a lo más dos renglones, lo de paquete y lo demás.
  const marcas = ids.flatMap(id => marcasDeLaLlegada(id).slice(0, 2))
  const [movimientos, marcados] = await Promise.all([
    client.creditTransaction.findMany({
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
    client.orderItem.findMany({
      where: { externalId: { in: marcas }, order: viva },
      select: { orderId: true, externalId: true, order: { select: { tags: true } } },
      orderBy: { id: 'asc' }, // si hubiera dos, manda la más nueva
      take: marcas.length,
    }),
  ])
  const cuentaDeSuMarca = new Map<string, string>()
  for (const { externalId, orderId, order } of marcados) {
    const reservationId = reservaDeSuMarca(externalId)!
    // La que soltó «Deshacer llegada» es historia: su siguiente llegada abre otra.
    if (!order.tags.includes(etiquetaDeSuLlegadaDeshecha(reservationId))) cuentaDeSuMarca.set(reservationId, orderId)
  }
  // Donde está su renglón o, si no nació con la llegada («Inscribir y cobrar» en la caja), la cuenta viva de la reserva.
  const cuentas = await client.order.findMany({
    where: { ...viva, OR: [{ reservationId: { in: ids } }, { id: { in: [...cuentaDeSuMarca.values()] } }] },
    select: {
      id: true,
      reservationId: true,
      paymentStatus: true,
      serviceChargeAmount: true,
      payments: {
        where: { status: 'COMPLETED' },
        select: { amount: true, tipAmount: true, reopenedAmount: true, type: true, tenderType: { select: { systemKind: true } } },
      },
      // Por tipo y no sólo por producto: al cambiarla de clase, su cuenta conserva el renglón de la anterior.
      items: {
        where: { OR: [{ productId: clase.id }, { product: { type: 'CLASS' } }] },
        select: { id: true, externalId: true, quantity: true },
      },
    },
    take: ids.length * 2, // a lo más la suya y la que recibió su renglón
  })
  const conPago = cuentas.filter(c => c.paymentStatus === 'PAID' || c.paymentStatus === 'PARTIAL')
  const cobrado = await leerCobradoDeLasOrdenes(
    client,
    venueId,
    conPago.map(c => c.id),
  )

  const paquetes = new Map<string, { nombres: Set<string>; lugares: number }>()
  for (const m of movimientos) {
    const p = paquetes.get(m.reservationId!) ?? { nombres: new Set<string>(), lugares: 0 }
    // Un REFUND de 0 es la marca de una cancelación tardía, no una devolución.
    p.lugares += m.type === 'REDEEM' ? Math.abs(m.quantity) : -Math.max(0, m.quantity)
    if (m.type === 'REDEEM') p.nombres.add(m.creditPackPurchase.creditPack.name)
    paquetes.set(m.reservationId!, p)
  }

  /** Lo que el dinero dice de la clase de ESA reserva, o `null` si nada: sin cobrar, o su clase ya no está en ninguna cuenta. */
  const loQueDice = async (reservationId: string): Promise<ConQueEntro | null> => {
    const suya = cuentaDeSuMarca.get(reservationId)
    const c = conPago.find(o => (suya ? o.id === suya : o.reservationId === reservationId))
    if (!c) return null
    // Con marca, sólo SU renglón (la cuenta puede traer la clase de alguien más). Sin ella (venta de la caja, o cambió de clase), los que haya.
    const renglones = suya ? c.items.filter(i => reservaDeSuMarca(i.externalId) === reservationId) : c.items
    if (renglones.length === 0) return null

    const { atribuible, cobradoCents } = cobrado.get(c.id)!
    const cents = (n: unknown) => Math.round(Math.abs(Number(n)) * 100)
    const cobros = c.payments.filter(p => p.type !== 'REFUND' && Number(p.amount) > 0)
    const venta = cobros.reduce((suma, p) => suma + cents(p.amount), 0)
    const devoluciones = sinReversoDelAnticipo(c.payments).filter(p => p.type === 'REFUND')
    // Si no se puede saber cuánto cobró cada renglón, se toma la cuenta entera.
    const deLaClase = atribuible ? renglones.reduce((suma, i) => suma + (cobradoCents.get(i.id) ?? 0), 0) : venta
    if (deLaClase <= 0) return { kind: 'NO_CHARGE' }
    if (devoluciones.length > 0) {
      // Devolver es raro: se pregunta cuenta por cuenta qué artículos fueron.
      const articulos = await refundedItemsOfOrder(client, venueId, c.id)
      const porArticulo = (ids: string[]) =>
        ids.reduce((suma, id) => suma + (articulos.get(id)?.amountCents ?? 0) + (articulos.get(id)?.serviceChargeCents ?? 0), 0)
      const suClase = porArticulo(renglones.map(i => i.id))
      const devuelto = devoluciones.reduce((suma, p) => suma + cents(p.amount), 0)
      const queda = venta - devuelto
      // La clase devuelta por artículo, salvo que se haya cobrado dos veces: sin ese dinero, lo demás todavía paga la cuenta (hz:2d212ea6:D5).
      const laCuenta = atribuible ? [...cobradoCents.values()].reduce((suma, n) => suma + n, cents(c.serviceChargeAmount)) : Infinity
      // Un abono devuelto que se volvió a deber no es dinero de más: lo cobraron otra vez.
      const reabierto = devoluciones.reduce((suma, p) => suma + cents(p.reopenedAmount), 0)
      const todaPorArticulo = renglones.every(i => (articulos.get(i.id)?.quantity ?? 0) >= i.quantity)
      if (todaPorArticulo && venta - reabierto - suClase < laCuenta) return { kind: 'REFUNDED' }
      // Por importe no se guarda qué se devolvió: es la clase si lo que queda ya no le alcanza y lo devuelto así la cubre. Con su propina: quien
      // teclea el precio de la clase con «Incluir propina» marcada devuelve ese total, y el sistema lo reparte entre venta y propina.
      const porImporte = devoluciones.reduce((suma, p) => suma + cents(p.tipAmount), devuelto) - porArticulo([...articulos.keys()])
      const falta = deLaClase - suClase
      if (queda <= 0 || (queda < deLaClase && porImporte >= Math.min(venta, falta > 0 ? falta : deLaClase))) return { kind: 'REFUNDED' }
    }
    if (c.paymentStatus === 'PARTIAL') return { kind: 'PARTIAL_ORDER' }
    // La llegada aplica en la cuenta lo que ya había pagado en línea: si no hay otro cobro, sigue siendo eso.
    return cobros.length > 0 && cobros.every(p => isReservationPrepaymentTenderKind(p.tenderType?.systemKind))
      ? { kind: 'ONLINE_PAYMENT', amount: venta / 100 }
      : { kind: 'PAID_ORDER' }
  }
  const pago = new Map(await Promise.all(ids.map(async id => [id, await loQueDice(id)] as const)))

  const sinMonto = clase.requireCreditForBooking ? [] : personas.filter(p => p.depositAmount == null).map(p => p.id)
  const eraGratis = await laApartaronGratis(client, venueId, clase, sinMonto)

  const deEsta = (p: Persona): ConQueEntro => {
    if (p.aggregatorBooking) return { kind: 'PASS', provider: p.aggregatorBooking.provider }
    const paquete = paquetes.get(p.id)
    if (paquete && paquete.lugares > 0) {
      return { kind: 'CREDIT_PACK', packName: [...paquete.nombres].join(' + '), coveredSeats: Math.min(paquete.lugares, p.partySize) }
    }
    // Una clase en $0 «sólo con paquete» no es gratis: quien entra sin paquete no trae nada.
    const gratis = !clase.requireCreditForBooking && (Number(p.depositAmount ?? clase.price) <= 0 || eraGratis.has(p.id))
    const cuenta = pago.get(p.id)
    // hz:0e9fdf20:D1: ya dijeron que en la caja se cobró, aunque ese cobro no haya quedado ligado: nunca «sin pago» ni a medias.
    if (p.depositSettledAt && cuenta?.kind !== 'REFUNDED') return { kind: 'PAID_ORDER' }
    if (cuenta && !(gratis && cuenta.kind === 'NO_CHARGE')) return cuenta
    // hz:0e9fdf20:D1: uno que ya se le está devolviendo no es su pago.
    if (!p.refundStatus && (p.depositStatus === 'PAID' || p.depositStatus === 'FORFEITED'))
      return { kind: 'ONLINE_PAYMENT', amount: Number(p.depositAmount ?? 0) }
    return { kind: gratis ? 'FREE' : 'NONE' }
  }
  return new Map(personas.map(p => [p.id, deEsta(p)]))
}
