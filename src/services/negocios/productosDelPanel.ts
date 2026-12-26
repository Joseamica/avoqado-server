/**
 * Lo que más se vende en los negocios del panel: un renglón por producto, aunque se venda en varias sucursales.
 *
 * El dinero y las piezas son los de «Ventas por artículo» (`getSalesByItem`): el neto de cada renglón (`lineRevenueSql`), no
 * `OrderItem.total`, que a veces no trae los extras ni su parte del descuento de la cuenta. Dos diferencias a propósito: sólo cuentan las
 * cuentas que ya son venta, como en las demás cifras del panel, y sólo lo que es un producto del menú. Los compara
 * `tests/integration/negocios/productosDelPanel.integration.test.ts`.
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
 * Los 5 que más dinero dejaron en el periodo, de cada zona con su rango; vacía si no se vendió nada. Es el mismo producto si está ligado
 * al mismo artículo del catálogo maestro o si se llama igual sin mayúsculas, acentos ni espacios de sobra. Todo en una consulta: con los
 * 5 primeros de cada zona se perdería el que va sexto en dos y primero en la suma.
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
    con_llave AS (
      SELECT v."organizationId", v.currency, vendido.*, btrim(p.name) AS nombre,
             COALESCE('catalogo:' || b."catalogItemId", 'nombre:' || ${sqlClave(Prisma.sql`normalize(p.name, NFC)`)}) AS llave
      FROM vendido
      JOIN "Venue" v ON v.id = vendido."venueId"
      JOIN "Product" p ON p.id = vendido."productId"
      LEFT JOIN "CatalogVenueBinding" b ON b."productId" = p.id AND b."venueId" = v.id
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
