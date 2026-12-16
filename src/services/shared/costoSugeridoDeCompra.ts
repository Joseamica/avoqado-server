import type { Prisma, PrismaClient, Unit } from '@prisma/client'
import AppError from '../../errors/AppError'
import { utcTs } from '../../utils/sqlDates'
import { ivaDeCompraDelProducto } from './ivaDeCompra'
import { motivoParaNoComprarProducto } from './productoComprable'
import type { IvaCompra } from './purchaseOrderAmounts'

export type CostoSugerido = {
  id: string
  tipo: 'PRODUCT' | 'RAW_MATERIAL'
  nombre: string
  unidad: Unit | null
  /** Pesos por unidad del artículo; null = no hay a qué atenerse y la persona lo escribe. */
  costo: number | null
  fuente: 'PROVEEDOR' | 'ARTICULO' | null
  ivaCompra: IvaCompra
  comprable: boolean
  motivo: string | null
}

type Db = PrismaClient | Prisma.TransactionClient

export const MAX_ARTICULOS_POR_CONSULTA = 100

const positivo = (v: Prisma.Decimal | null | undefined): number | null => (v != null && v.gt(0) ? v.toNumber() : null)

/**
 * El costo que se sugiere al armar una orden de compra (hz:99a60f18:D1, diseño v4 #9), en el orden de `ids` y sin los que no son de la
 * sucursal: la tarifa vigente de ESE proveedor en la misma unidad del insumo y > 0 → el costo del artículo > 0 → vacío. Sin descuento
 * por volumen: es un punto de partida que la persona edita. Tres consultas como máximo, acotadas por `ids`.
 */
export async function costosSugeridosDeCompra(
  db: Db,
  venueId: string,
  supplierId: string | null,
  ids: string[],
  asOf: Date = new Date(),
): Promise<CostoSugerido[]> {
  const unicos = [...new Set(ids)]
  if (unicos.length > MAX_ARTICULOS_POR_CONSULTA)
    throw new AppError(`Máximo ${MAX_ARTICULOS_POR_CONSULTA} productos o insumos por consulta.`, 400)
  if (unicos.length === 0) return []

  const insumos = await db.rawMaterial.findMany({
    where: { id: { in: unicos }, venueId, deletedAt: null },
    select: { id: true, name: true, unit: true, costPerUnit: true, ivaCompra: true },
    take: unicos.length,
  })
  const deInsumo = new Set(insumos.map(i => i.id))
  const restantes = unicos.filter(id => !deInsumo.has(id))
  const productos = restantes.length
    ? await db.product.findMany({
        where: { id: { in: restantes }, venueId, deletedAt: null },
        select: {
          id: true,
          name: true,
          unit: true,
          cost: true,
          ivaTratamiento: true,
          trackInventory: true,
          inventoryMethod: true,
          recipe: { select: { id: true } },
          inventory: { select: { id: true } },
        },
        take: restantes.length,
      })
    : []

  const tarifa = new Map<string, Prisma.Decimal>()
  if (supplierId && insumos.length) {
    // Una por insumo: la más reciente de las vigentes en la unidad del insumo (el renglón se recibe en esa unidad).
    const filas = await db.$queryRaw<{ rawMaterialId: string; pricePerUnit: Prisma.Decimal }[]>`
      SELECT DISTINCT ON (p."rawMaterialId") p."rawMaterialId", p."pricePerUnit"
      FROM "SupplierPricing" p
      JOIN "Supplier" s ON s.id = p."supplierId"
      JOIN "RawMaterial" r ON r.id = p."rawMaterialId"
      WHERE s.id = ${supplierId} AND s."venueId" = ${venueId} AND s."deletedAt" IS NULL
        AND p."rawMaterialId" = ANY(${insumos.map(i => i.id)}::text[]) AND p.active AND p."pricePerUnit" > 0 AND p.unit = r.unit
        AND p."effectiveFrom" <= ${utcTs(asOf)} AND (p."effectiveTo" IS NULL OR p."effectiveTo" > ${utcTs(asOf)})
      ORDER BY p."rawMaterialId", p."effectiveFrom" DESC, p.id DESC
    `
    for (const f of filas) tarifa.set(f.rawMaterialId, f.pricePerUnit)
  }

  const porId = new Map<string, CostoSugerido>()
  for (const i of insumos) {
    const delProveedor = positivo(tarifa.get(i.id))
    const delArticulo = positivo(i.costPerUnit)
    porId.set(i.id, {
      id: i.id,
      tipo: 'RAW_MATERIAL',
      nombre: i.name,
      unidad: i.unit,
      costo: delProveedor ?? delArticulo,
      fuente: delProveedor != null ? 'PROVEEDOR' : delArticulo != null ? 'ARTICULO' : null,
      ivaCompra: i.ivaCompra as IvaCompra,
      comprable: true,
      motivo: null,
    })
  }
  for (const p of productos) {
    const motivo = motivoParaNoComprarProducto(p)
    const costo = positivo(p.cost)
    porId.set(p.id, {
      id: p.id,
      tipo: 'PRODUCT',
      nombre: p.name,
      unidad: p.unit,
      costo,
      fuente: costo != null ? 'ARTICULO' : null,
      ivaCompra: ivaDeCompraDelProducto(p.ivaTratamiento),
      comprable: motivo === null,
      motivo,
    })
  }
  return unicos.flatMap(id => porId.get(id) ?? [])
}
