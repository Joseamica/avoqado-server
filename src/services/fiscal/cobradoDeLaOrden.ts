/**
 * C2 A-R1/A-R3/A-R4 (decisión A del founder, 9-oct): el ÚNICO cargador de «lo que cobró cada renglón» de UNA orden. Lo usan el escritor
 * de devoluciones (`issueRefund`, dentro de su transacción y después del candado del cobro) y los dos detalles que alimentan las
 * pantallas (POS móvil y dashboard), para que lo que la pantalla ofrece y lo que el servidor devuelve nunca difieran.
 * Lecturas acotadas: la cabecera por id, los renglones y los descuentos de la orden con los topes del libro (`TOPES_POR_ORDEN`), uno de
 * más para saber si los pasa. El reparto de cada descuento llega PROYECTADO (`REPARTO_FISCAL`): el ámbito nunca sale de la base.
 */
import { Prisma } from '@prisma/client'
import { SELECT_RENGLON, TOPES_POR_ORDEN, sqlDeLosDescuentos } from './librosDeOrdenes'
import { cobradoPorRenglon } from './mezclaDeOrden'
import { TOPE_POR_SUCURSAL } from '../shared/cargoPorRenglones'
import { baseDeLosCargosPartidos } from '../shared/serviceCharges'
import { partirCargo } from '../mobile/separarCuenta/partirAplicacion'

type Db = Pick<Prisma.TransactionClient, 'order' | 'orderItem' | '$queryRaw'>

/** Por qué no se puede devolver por artículos (C2 A-1 ronda 1, M1): el 400 dice la causa real y manda a devolver por importe. */
export const NO_SE_PUEDE_POR_ARTICULOS = {
  DESCUENTOS: 'Esta venta tiene descuentos que no se pueden repartir por producto; haz la devolución por importe.',
  TOPE: 'Esta venta tiene demasiados productos, descuentos o devoluciones para devolverla por producto; haz la devolución por importe.',
  SERVICIO: 'El cobro por servicio de esta venta no se puede repartir por producto; haz la devolución por importe.',
  SIN_ORDEN: 'No se encontró la venta de este cobro; haz la devolución por importe.',
  SIN_ARTICULO: 'No se pudo leer lo que cobró este producto; haz la devolución por importe.',
} as const

export type CobradoDeLaOrden = {
  /** A-R3: false ⇒ no se puede decir cuánto cobró cada renglón; la devolución por artículos se rechaza y `chargedTotal` se omite. */
  atribuible: boolean
  /** El texto del 400 cuando no es atribuible; null si lo es. */
  motivo: string | null
  /** Los renglones leídos (la regla de promociones del escritor los usa). */
  renglones: Array<Prisma.OrderItemGetPayload<{ select: typeof SELECT_RENGLON }>>
  /** Centavos que cobró cada renglón COMPLETO, por id; vacío si no es atribuible. */
  cobradoCents: Map<string, number>
}

export async function leerCobradoDeLaOrden(db: Db, orderId: string): Promise<CobradoDeLaOrden> {
  const orden = await db.order.findUnique({
    where: { id: orderId },
    select: { discountAmount: true, contratoDePrecio: true, originSystem: true },
  })
  // `take` va primero: el candado de findMany busca el tope en los caracteres que siguen a la llamada.
  const renglones = await db.orderItem.findMany({
    take: TOPES_POR_ORDEN.renglones + 1,
    where: { orderId },
    orderBy: { id: 'asc' },
    select: SELECT_RENGLON,
  })
  const descuentos = await db.$queryRaw<Array<{ amount: Prisma.Decimal; reparto: unknown }>>(
    Prisma.sql`${sqlDeLosDescuentos([orderId])} LIMIT ${TOPES_POR_ORDEN.descuentos + 1}`,
  )
  return cobradoDeFilas(orden, renglones, descuentos)
}

export function cobradoDeFilas(
  orden: { discountAmount: Prisma.Decimal; contratoDePrecio: string | null; originSystem: string | null } | null,
  renglones: CobradoDeLaOrden['renglones'],
  descuentos: Array<{ amount: Prisma.Decimal; reparto: unknown }>,
  excedeTope = renglones.length > TOPES_POR_ORDEN.renglones || descuentos.length > TOPES_POR_ORDEN.descuentos,
): CobradoDeLaOrden {
  const cabe = orden !== null && !excedeTope
  const c = cabe ? cobradoPorRenglon(renglones, { ...orden, orderDiscounts: descuentos }) : null
  return {
    atribuible: c?.atribuible ?? false,
    motivo:
      orden === null
        ? NO_SE_PUEDE_POR_ARTICULOS.SIN_ORDEN
        : !cabe
          ? NO_SE_PUEDE_POR_ARTICULOS.TOPE
          : c?.atribuible
            ? null
            : NO_SE_PUEDE_POR_ARTICULOS.DESCUENTOS,
    renglones,
    cobradoCents: new Map(c?.atribuible ? c.renglones.map(r => [r.llave, r.cents] as const) : []),
  }
}

export async function leerCobradoDeLasOrdenes(db: Db, venueId: string, orderIds: string[]): Promise<Map<string, CobradoDeLaOrden>> {
  const result = new Map<string, CobradoDeLaOrden>()
  if (orderIds.length === 0) return result
  const orders = await db.order.findMany({
    take: orderIds.length,
    where: { id: { in: orderIds }, venueId },
    select: {
      id: true,
      discountAmount: true,
      contratoDePrecio: true,
      originSystem: true,
      _count: { select: { items: true, orderDiscounts: true } },
    },
  })
  const eligible = orders.filter(o => o._count.items <= TOPES_POR_ORDEN.renglones && o._count.orderDiscounts <= TOPES_POR_ORDEN.descuentos)
  for (const order of orders) result.set(order.id, cobradoDeFilas(order, [], [], true))
  if (eligible.length === 0) return result

  const ids = eligible.map(o => o.id)
  const items = await db.orderItem.findMany({
    take: eligible.reduce<number>((sum, o) => sum + o._count.items, 0),
    where: { orderId: { in: ids } },
    orderBy: [{ orderId: 'asc' }, { id: 'asc' }],
    select: SELECT_RENGLON,
  })
  // Counts bound the discount read; a LIMIT can select a costly generic plan (T8-A).
  const discounts = await db.$queryRaw<Array<{ orderId: string; amount: Prisma.Decimal; reparto: unknown }>>(sqlDeLosDescuentos(ids))
  const itemsByOrder = new Map(ids.map(id => [id, [] as CobradoDeLaOrden['renglones']]))
  const discountsByOrder = new Map(ids.map(id => [id, [] as typeof discounts]))
  for (const item of items) itemsByOrder.get(item.orderId)!.push(item)
  for (const discount of discounts) discountsByOrder.get(discount.orderId)!.push(discount)
  for (const order of eligible) {
    result.set(order.id, cobradoDeFilas(order, itemsByOrder.get(order.id)!, discountsByOrder.get(order.id)!))
  }
  return result
}

/** A-R4: lo que cobró el renglón completo, en pesos; `undefined` (el campo se omite) si la orden no es atribuible. */
export function chargedTotalDe(c: CobradoDeLaOrden | null, orderItemId: string): number | undefined {
  const cents = c?.cobradoCents.get(orderItemId)
  return cents === undefined ? undefined : cents / 100
}

/** Lo que cobró cada renglón y, aparte, su parte de los cobros por servicio en %: lo que se devuelve si regresa ese producto. */
export type DevolvibleDeLaOrden = CobradoDeLaOrden & { servicioCents: Map<string, number> }

/**
 * hz:28d26371:D3 (como Square): quien devuelve un producto recupera también lo que ese producto pagó de servicio. Cada cobro en PORCENTAJE
 * da a cada renglón lo mismo que al separar la cuenta (`partirCargo`): lo guardado si ya se separó o se fusionó, y si no, en proporción.
 * Las partes suman exactamente el importe, así que devolver todo nunca pasa de lo cobrado. Un monto FIJO no es de ningún producto: se
 * devuelve por importe. La usan el escritor de devoluciones y los dos detalles que alimentan sus pantallas; quien mide lo que cobró un
 * producto (comisión, «Cambio», separar) usa `leerCobradoDeLaOrden`.
 *
 * `ventaDelCobroCents`: lo que cobró ESE cobro, sin propina. En una cuenta dividida el producto puede caber en él y su servicio no: regresa
 * el servicio que cabe, en vez de no poder devolver el producto. Es la venta original, no lo que queda, para que la pantalla y el escritor
 * digan siempre lo mismo. Sólo con renglones de una pieza: a los demás les bajaría el importe de cada pieza.
 */
export async function leerDevolvibleDeLaOrden(
  db: Db & Pick<Prisma.TransactionClient, 'orderServiceCharge' | 'orderDiscount'>,
  orderId: string,
  ventaDelCobroCents: number,
): Promise<DevolvibleDeLaOrden> {
  const cobrado = await leerCobradoDeLaOrden(db, orderId)
  const servicioCents = new Map<string, number>()
  if (![...cobrado.cobradoCents.values()].some(c => c > 0)) return { ...cobrado, servicioCents }
  // A lo más uno por cobro del catálogo de la sucursal (`orderId_serviceChargeId`).
  const cargos = await db.orderServiceCharge.findMany({
    take: TOPE_POR_SUCURSAL,
    where: { orderId, type: 'PERCENTAGE' },
    orderBy: { id: 'asc' },
    select: { type: true, value: true, amount: true, renglones: true },
  })
  if (cargos.length === 0) return { ...cobrado, servicioCents }
  const base = await baseDeLosCargosPartidos(db, orderId)
  try {
    for (const cargo of cargos) {
      const suyos = partirCargo(cargo, base, new Set(), new Set(Object.keys(base))).queda.renglones
      for (const id of Object.keys(base)) if (suyos[id]?.cents > 0) servicioCents.set(id, (servicioCents.get(id) ?? 0) + suyos[id].cents)
    }
  } catch {
    // Lo guardado no se lee o no suma lo cobrado: no se adivina (A-R3).
    return { ...cobrado, atribuible: false, motivo: NO_SE_PUEDE_POR_ARTICULOS.SERVICIO, cobradoCents: new Map(), servicioCents: new Map() }
  }
  for (const { id, quantity } of cobrado.renglones) {
    const cabe = ventaDelCobroCents - (cobrado.cobradoCents.get(id) ?? 0)
    if (quantity === 1 && cabe >= 0 && cabe < (servicioCents.get(id) ?? 0)) servicioCents.set(id, cabe)
  }
  return { ...cobrado, servicioCents }
}

/**
 * Lo que las pantallas de reembolso leen de un renglón: `chargedTotal` ya trae su parte del servicio (las apps instaladas devuelven esa
 * cifra sin actualizarse) y `chargedServiceCharge` dice cuánto de eso es servicio. Vacío si la orden no es atribuible (A-R3).
 */
export function devolvibleDe(c: DevolvibleDeLaOrden | null, orderItemId: string): { chargedTotal?: number; chargedServiceCharge?: number } {
  const cents = c?.cobradoCents.get(orderItemId)
  if (!c || cents === undefined) return {}
  const servicio = c.servicioCents.get(orderItemId) ?? 0
  return { chargedTotal: (cents + servicio) / 100, ...(servicio > 0 ? { chargedServiceCharge: servicio / 100 } : {}) }
}
