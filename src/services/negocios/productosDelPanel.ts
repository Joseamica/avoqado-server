/**
 * Lo que más se vende en los negocios del panel: un renglón por producto, aunque se venda en varias sucursales.
 *
 * El dinero y las piezas son los de «Ventas por artículo» (`getSalesByItem`): el neto de cada renglón (`lineRevenueSql`), no
 * `OrderItem.total`, que a veces no trae los extras ni su parte del descuento de la cuenta. Los compara
 * `tests/integration/negocios/productosDelPanel.integration.test.ts`, con sus tres diferencias a propósito:
 * - sólo cuentan las cuentas que ya son venta, como en las demás cifras del panel; el reporte suma también las abiertas y las borradas;
 * - sólo sale lo que es un producto del menú. Los paquetes de clases quedan fuera en esta fase: en la caja viajan como importe libre, sin
 *   producto, y contar sólo los de la tienda en línea diría menos de lo vendido;
 * - una cortesía de mesa no mueve el dinero; el reporte le resta de más a lo vendido si es de 2 piezas o más con un extra cobrado.
 */
import { Prisma } from '@prisma/client'

import { lineRevenueSql } from '@/services/dashboard/lineRevenue'
import { sqlCuentaQueEsVenta } from '@/services/dashboard/salesSummaryPoblacion'
import { sqlClave } from '@/services/menus/marcaDelProducto'
import type { RangoDeZona } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { sqlRangoHoraRealSql } from '@/services/shared/horaRealDelAparato'
import prisma from '@/utils/prismaClient'

export interface TopProduct {
  organizationId: string
  name: string
  /** En cuántas sucursales se vendió. */
  venues: number
  quantity: number
  revenue: number
  currency: string
}

/** Lo que vendió cada producto en las sucursales de una zona. El LATERAL con OFFSET 0 calcula una vez por cuenta si ya es venta. */
function sqlVendidoEnLaZona(venueIds: string[], { actual }: RangoDeZona): Prisma.Sql {
  return Prisma.sql`
    SELECT o."venueId", oi."productId", SUM(oi.quantity) AS piezas,
           -- Lo regalado no es dinero: con extras, el neto de una cortesía de mesa sale negativo.
           COALESCE(SUM(${Prisma.raw(lineRevenueSql('oi'))}) FILTER (WHERE NOT oi."isCortesia"), 0) AS importe
    FROM "Order" o
    CROSS JOIN LATERAL (SELECT ${Prisma.raw(sqlCuentaQueEsVenta('o'))} AS es OFFSET 0) venta
    JOIN "OrderItem" oi ON oi."orderId" = o.id
    WHERE o."venueId" = ANY(${venueIds}::text[])
      AND ${sqlRangoHoraRealSql('o', actual.desde, actual.hasta)}
      AND venta.es
      AND oi."removedAt" IS NULL
    GROUP BY 1, 2`
}

/**
 * Los 5 que más dinero dejaron en el periodo, de cada zona con su rango; vacía si no se vendió nada. Todo en una consulta: con los 5
 * primeros de cada zona se perdería el que va sexto en dos y primero en la suma.
 *
 * Es el mismo producto si está ligado al mismo artículo del catálogo maestro o si se llama igual sin mayúsculas, acentos ni espacios de
 * sobra. El que no está ligado va con el artículo de su homónimo, de los vendidos en el periodo; si dos artículos se llaman igual, con el
 * de menor id: uno, siempre el mismo, y ellos siguen separados.
 */
export async function topProductos(sucursales: SucursalDelPanel[], rangos: Map<string, RangoDeZona>): Promise<TopProduct[]> {
  const zonas: Prisma.Sql[] = []
  for (const [zona, rango] of rangos) {
    const venueIds = sucursales.filter(s => s.timezone === zona).map(s => s.id)
    if (venueIds.length > 0) zonas.push(sqlVendidoEnLaZona(venueIds, rango))
  }
  if (zonas.length === 0) return []

  const filas = await prisma.$queryRaw<Array<Omit<TopProduct, 'revenue'> & { revenue: Prisma.Decimal }>>`
    WITH vendido AS (${Prisma.join(zonas, ' UNION ALL ')}),
    con_articulo AS (
      SELECT v."organizationId", v.currency, vendido.*, btrim(p.name) AS nombre,
             ${sqlClave(Prisma.sql`normalize(p.name, NFC)`)} AS plegado, b."catalogItemId" AS articulo
      FROM vendido
      JOIN "Venue" v ON v.id = vendido."venueId"
      JOIN "Product" p ON p.id = vendido."productId"
      LEFT JOIN "CatalogVenueBinding" b ON b."productId" = p.id AND b."venueId" = v.id
    ),
    con_llave AS (
      SELECT *, COALESCE(articulo, MIN(articulo) OVER (PARTITION BY "organizationId", currency, plegado), 'nombre:' || plegado) AS llave
      FROM con_articulo
    ),
    con_nombre AS (
      SELECT *, SUM(piezas) OVER (PARTITION BY "organizationId", currency, llave, nombre) AS piezas_del_nombre FROM con_llave
    )
    SELECT "organizationId", currency,
           (array_agg(nombre ORDER BY piezas_del_nombre DESC, nombre COLLATE "C"))[1] AS name,
           COUNT(DISTINCT "venueId")::int AS venues,
           SUM(piezas)::int AS quantity,
           SUM(importe) AS revenue
    FROM con_nombre
    GROUP BY "organizationId", currency, llave
    ORDER BY SUM(importe) DESC, SUM(piezas) DESC, "organizationId", currency, llave COLLATE "C"
    LIMIT 5
  `
  return filas.map(f => ({ ...f, revenue: Math.round(Number(f.revenue) * 100) / 100 }))
}
