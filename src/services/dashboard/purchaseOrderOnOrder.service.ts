import { Prisma, PurchaseOrderStatus, Unit } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { BadRequestError } from '../../errors/AppError'
import { OPEN_PO_STATUSES } from './autoReorder.service'

/**
 * D54 (hz:77bc0e80:D54): lo que ya está pedido de un artículo en OTRAS órdenes de compra abiertas de la sucursal, para avisarle
 * al comprador «Ya hay 30 kg pendientes en la orden OC-12 · Enviada» antes de que arme otra compra a mano. Sólo avisa: nunca
 * frena. Dice el ESTADO guardado de la orden y no «viene en camino»: «Enviada» también la pone un botón que no manda nada, y un
 * borrador puede haber mandado ya su correo (Codex r1 #1).
 *
 * «Abierta» es lo mismo que para el reorden (`OPEN_PO_STATUSES`). Cuenta lo que falta por llegar de cada renglón
 * (`quantityOrdered − quantityReceived`), sin los renglones que ya no van a llegar (dañado, «no se tramitará»). No suma entre
 * unidades ni presentaciones: cada orden sale con su cantidad en la unidad en que se pidió.
 */

/** Artículos por consulta: el asistente rara vez pasa de unas decenas de renglones. */
export const MAX_ARTICULOS_YA_PEDIDOS = 100
/** Folios que se enseñan por artículo (los más nuevos); `totalDeOrdenes` dice cuántas son en total. */
export const FOLIOS_POR_ARTICULO = 3
/**
 * Renglones que se enseñan por artículo (una orden trae un renglón por unidad o presentación). El tope es POR ARTÍCULO: con uno
 * global, un artículo con muchas presentaciones dejaba sin aviso a los últimos de la lista (Codex r2 #1). Una orden que no
 * alcance renglón sigue contada en `totalDeOrdenes` («y N órdenes más»).
 */
export const RENGLONES_POR_ARTICULO = 12

/** Van primero entre los folios que se enseñan: tres borradores nuevos no deben tapar una orden que ya se envió (Codex r1 #6). */
const YA_ENVIADAS: PurchaseOrderStatus[] = [
  PurchaseOrderStatus.SENT,
  PurchaseOrderStatus.CONFIRMED,
  PurchaseOrderStatus.SHIPPED,
  PurchaseOrderStatus.PARTIAL,
]

export interface OrdenQueYaLoTrae {
  id: string
  orderNumber: string
  status: PurchaseOrderStatus
  /** Lo que falta por llegar, en la unidad (o presentación) en que se pidió. */
  pendiente: number
  unit: Unit
  presentationName: string | null
}

export interface ArticuloYaPedido {
  rawMaterialId: string | null
  productId: string | null
  ordenes: OrdenQueYaLoTrae[]
  totalDeOrdenes: number
}

interface Fila {
  rawMaterialId: string | null
  productId: string | null
  id: string
  orderNumber: string
  status: PurchaseOrderStatus
  unit: Unit
  presentationName: string | null
  pendiente: Prisma.Decimal
  total: bigint
}

export async function pedidoEnOrdenesAbiertas(
  venueId: string,
  filtro: { rawMaterialIds?: string[]; productIds?: string[]; excludeOrderId?: string },
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = prisma,
): Promise<ArticuloYaPedido[]> {
  const rawMaterialIds = [...new Set(filtro.rawMaterialIds ?? [])]
  const productIds = [...new Set(filtro.productIds ?? [])]
  if (rawMaterialIds.length + productIds.length === 0) return []
  if (rawMaterialIds.length + productIds.length > MAX_ARTICULOS_YA_PEDIDOS) {
    throw new BadRequestError(`Se pueden consultar hasta ${MAX_ARTICULOS_YA_PEDIDOS} productos o insumos a la vez.`)
  }

  // Una orden hecha en la tablet guarda el producto como un insumo con su mismo SKU y su mismo nombre
  // (`purchase-order.mobile.service.ts`): esos renglones cuentan para el producto. Se pide también el nombre para no atribuirle
  // un insumo DISTINTO que sólo comparte el SKU. Si quien pregunta también pide ese insumo, el renglón sale en los DOS: lo que
  // se contesta de un artículo no depende de por qué otros se pregunte en la misma consulta (Codex r3 #4 y r4 #6). Un insumo
  // eliminado del catálogo también cuenta: su orden sigue abierta y la mercancía sigue por llegar (Codex r5 #7).
  const sombras = productIds.length
    ? await db.$queryRaw<{ insumo: string; producto: string }[]>`
        SELECT rm.id AS insumo, p.id AS producto
        FROM "Product" p
        JOIN "RawMaterial" rm ON rm."venueId" = p."venueId"
          AND rm.sku = COALESCE(NULLIF(p.sku, ''), 'PROD-' || right(p.id, 6))
          AND lower(btrim(rm.name)) = lower(btrim(p.name))
        WHERE p."venueId" = ${venueId} AND p.id = ANY(${productIds}::text[])`
    : []
  const insumosDeProducto = sombras.map(x => x.insumo)
  const productosDeInsumo = sombras.map(x => x.producto)

  // Una sola consulta. `lugar` numera las ÓRDENES de cada artículo: primero las ya enviadas y, dentro de cada grupo, de la más
  // nueva a la más vieja (una orden puede traer el mismo artículo en dos unidades: son dos filas con el mismo lugar); `total`
  // es el lugar más alto = cuántas órdenes son. `renglon` numera lo que se enseña de cada artículo (primero sus órdenes de
  // mejor lugar): el tope por artículo hace que el LIMIT del final nunca corte (artículos × renglones).
  const filas = await db.$queryRaw<Fila[]>`
    WITH pendientes AS (
      SELECT a."rawMaterialId", a."productId",
             po.id, po."orderNumber", po.status, po."createdAt", i.unit, i."presentationName",
             SUM(i."quantityOrdered" - i."quantityReceived") AS pendiente
      FROM "PurchaseOrderItem" i
      JOIN "PurchaseOrder" po ON po.id = i."purchaseOrderId"
      CROSS JOIN LATERAL (
        SELECT i."rawMaterialId", i."productId"
        WHERE i."productId" = ANY(${productIds}::text[]) OR i."rawMaterialId" = ANY(${rawMaterialIds}::text[])
        UNION ALL
        SELECT NULL::text, s.producto
        FROM unnest(${insumosDeProducto}::text[], ${productosDeInsumo}::text[]) AS s(insumo, producto)
        WHERE s.insumo = i."rawMaterialId" AND i."productId" IS NULL
      ) AS a("rawMaterialId", "productId")
      WHERE po."venueId" = ${venueId}
        AND po.status = ANY(${OPEN_PO_STATUSES}::"PurchaseOrderStatus"[])
        AND i."receiveStatus" NOT IN ('DAMAGED', 'NOT_PROCESSED')
        AND i."quantityOrdered" > i."quantityReceived"
        AND (i."rawMaterialId" = ANY(${[...rawMaterialIds, ...insumosDeProducto]}::text[]) OR i."productId" = ANY(${productIds}::text[]))
        ${filtro.excludeOrderId ? Prisma.sql`AND po.id <> ${filtro.excludeOrderId}` : Prisma.empty}
      GROUP BY 1, 2, po.id, po."orderNumber", po.status, po."createdAt", i.unit, i."presentationName"
    ), numeradas AS (
      SELECT *, DENSE_RANK() OVER (
        PARTITION BY "rawMaterialId", "productId"
        ORDER BY (status = ANY(${YA_ENVIADAS}::"PurchaseOrderStatus"[])) DESC, "createdAt" DESC, id DESC
      ) AS lugar
      FROM pendientes
    ), contadas AS (
      SELECT *, MAX(lugar) OVER (PARTITION BY "rawMaterialId", "productId") AS total,
             ROW_NUMBER() OVER (PARTITION BY "rawMaterialId", "productId" ORDER BY lugar, unit, "presentationName") AS renglon
      FROM numeradas
    )
    SELECT "rawMaterialId", "productId", id, "orderNumber", status, unit, "presentationName", pendiente, total
    FROM contadas
    WHERE lugar <= ${FOLIOS_POR_ARTICULO} AND renglon <= ${RENGLONES_POR_ARTICULO}
    ORDER BY "rawMaterialId", "productId", lugar, unit, "presentationName"
    LIMIT ${MAX_ARTICULOS_YA_PEDIDOS * RENGLONES_POR_ARTICULO}`

  const porArticulo = new Map<string, ArticuloYaPedido>()
  for (const f of filas) {
    const llave = `${f.rawMaterialId ?? ''}|${f.productId ?? ''}`
    const articulo = porArticulo.get(llave) ?? {
      rawMaterialId: f.rawMaterialId,
      productId: f.productId,
      ordenes: [],
      totalDeOrdenes: Number(f.total),
    }
    articulo.ordenes.push({
      id: f.id,
      orderNumber: f.orderNumber,
      status: f.status,
      pendiente: Number(f.pendiente),
      unit: f.unit,
      presentationName: f.presentationName,
    })
    porArticulo.set(llave, articulo)
  }
  return [...porArticulo.values()]
}
