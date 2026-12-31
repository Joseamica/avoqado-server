/**
 * El reparto de lo vendido entre categorías. UNA sola definición: la usan el correo diario de ventas (`getCategoryBreakdown`, D21) y el
 * corte de caja del POS (`getCategoriasDelCorte`, hz:310453f8:D3). Cada quien dice QUÉ cuentas y CUÁNTO de cada una; aquí sólo se parte.
 *
 * El importe de cada cuenta se reparte entre las categorías de sus renglones según lo que ganó cada uno (`lineRevenueAsChargedSql`). Los
 * renglones solos no suman la cuenta cuando el descuento vive sólo en ella (una promoción de Rappi/Uber que paga el negocio, un descuento
 * de cuenta de antes del reparto por renglón) ni cuando un renglón por peso se redondeó al cobrar (2 × 0.333 kg a $199.99 cobró $133.20 y
 * los renglones dicen $133.19). Square reparte igual los descuentos de la cuenta.
 *
 * - Un renglón que quitó la app de reparto no vendió piezas, pero aquí conserva su peso: el corte parte del cobro original, que sí lo trae,
 *   y su devolución lo resta. El correo parte de la cuenta, que baja con el ajuste: por eso lo saca él, con `renglones`.
 * - Una cortesía pesa 0 (Codex r2 #1: una parte de combo regalada decía $101 en la fórmula del renglón).
 * - Si los renglones no ganaron nada entre todos pero la cuenta sí cobró, se reparte por su valor de lista (Codex r2 #2). Una cuenta
 *   toda de cortesía, o sin renglones, no se puede repartir: su importe no sale aquí y quien llama lo pone en su propio renglón.
 */
import { Prisma } from '@prisma/client'
import { lineModifiersSql, lineRevenueAsChargedSql } from '../dashboard/lineRevenue'

/** Piezas vendidas de un renglón: 0 si la app de reparto lo quitó. */
const lineUnitsCountSql = `(CASE WHEN oi."removedAt" IS NULL THEN oi.quantity ELSE 0 END)`
/** Precio × piezas + extras, antes de cualquier descuento (quitado o no): el peso de respaldo. */
const lineListValueSql = `(oi."unitPrice" * COALESCE(oi."weightQuantity", oi.quantity) + ${lineModifiersSql()})`

export type VentaDeCategoria = { nombre: string; unidades: number; total: number }

/**
 * Las tres primeras pueden leer `cu` (la fila de `cuentas`, con las columnas que traiga), `oi` (OrderItem), `p` (Product) y `c`
 * (MenuCategory).
 * @returns todas las categorías, de mayor a menor, en pesos; Σ = lo repartible, al centavo (restos mayores). Acotado por las categorías.
 */
export async function repartirPorCategoria(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  o: {
    /** De qué categoría es el renglón. */
    nombre: Prisma.Sql
    /** Qué renglones entran al reparto. Sin él, todos. */
    renglones?: Prisma.Sql
    /**
     * Lo que la cuenta dice que vendió antes de descuentos (pesos). Si es más de lo que valen sus renglones, también antes de descuentos, la
     * diferencia no es de ninguna categoría y no se reparte. Sin él, los renglones se llevan todo el importe.
     */
    vendido?: Prisma.Sql
    /** De cuáles se cuentan las piezas. Sin él, de todos. */
    piezas?: Prisma.Sql
    /** Subconsulta con una fila por cuenta: `order_id` e `importe` (pesos). */
    cuentas: Prisma.Sql
  },
): Promise<VentaDeCategoria[]> {
  const result = await db.$queryRaw<Array<{ name: string; items_sold: unknown; net_sales: unknown }>>`
    WITH cuentas AS (${o.cuentas}),
    lines AS (
      SELECT
        cu.order_id,
        ${o.nombre} AS name,
        CASE WHEN ${o.piezas ?? Prisma.sql`TRUE`} THEN ${Prisma.raw(lineUnitsCountSql)} ELSE 0 END AS quantity,
        CASE WHEN oi."isCortesia" THEN 0 ELSE ${Prisma.raw(lineRevenueAsChargedSql())} END AS revenue,
        CASE WHEN oi."isCortesia" THEN 0 ELSE ${Prisma.raw(lineListValueSql)} END AS list_value,
        ${Prisma.raw(lineListValueSql)} AS gross,
        cu.importe AS order_net,
        ${o.vendido ?? Prisma.sql`0`} AS order_sold
      FROM cuentas cu
      JOIN "OrderItem" oi ON oi."orderId" = cu.order_id
      LEFT JOIN "Product" p ON oi."productId" = p.id
      LEFT JOIN "MenuCategory" c ON p."categoryId" = c.id
      WHERE ${o.renglones ?? Prisma.sql`TRUE`}
    ),
    shared AS (
      SELECT
        name, quantity, revenue, list_value, order_net,
        SUM(revenue) OVER (PARTITION BY order_id) + GREATEST(order_sold - SUM(gross) OVER (PARTITION BY order_id), 0) AS order_revenue,
        SUM(list_value) OVER (PARTITION BY order_id) AS order_list_value
      FROM lines
    )
    SELECT
      name,
      COALESCE(SUM(quantity), 0) AS items_sold,
      COALESCE(SUM(CASE
        WHEN order_revenue > 0 THEN order_net * revenue / order_revenue
        WHEN order_list_value > 0 THEN order_net * list_value / order_list_value
        ELSE 0
      END), 0) AS net_sales
    FROM shared
    GROUP BY name
    ORDER BY net_sales DESC, name
  `

  // Restos mayores: cada categoría se baja al centavo y los centavos que faltan van a las fracciones más grandes.
  const exact = result.map(r => Number(r.net_sales) * 100)
  const floors = exact.map(Math.floor)
  let missing = Math.round(exact.reduce((s, v) => s + v, 0)) - floors.reduce((s, v) => s + v, 0)
  for (const i of exact.map((_, i) => i).sort((a, b) => exact[b] - floors[b] - (exact[a] - floors[a]))) {
    if (missing <= 0) break
    floors[i] += 1
    missing -= 1
  }

  return result.map((r, i) => ({ nombre: r.name, unidades: Number(r.items_sold), total: floors[i] / 100 }))
}
