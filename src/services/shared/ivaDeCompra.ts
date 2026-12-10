import type { Prisma, PrismaClient } from '@prisma/client'
import AppError from '../../errors/AppError'
import type { IvaTratamiento } from '../fiscal/ivaTratamiento'
import type { IvaCompra } from './purchaseOrderAmounts'

/**
 * De dónde sale el IVA de compra de cada renglón (D8, spec §5.3): el de su insumo, o el IVA de venta de su producto traducido.
 * Un Record sobre el enum completo: si aparece un valor nuevo, el build se rompe aquí en vez de caer en un default callado.
 */
const COMPRA_DEL_PRODUCTO: Record<IvaTratamiento, IvaCompra> = {
  IVA_16: 'IVA_16',
  IVA_0: 'IVA_0',
  EXENTO: 'EXENTO',
  NO_OBJETO: 'EXENTO', // los dos son $0
  IVA_8: 'IVA_16', // estimado: el 8 % depende de la operación y quedó fuera de compras
  BLOQUEADO_03: 'IVA_16',
  BLOQUEADO_04: 'IVA_16',
}

export const ivaDeCompraDelProducto = (t: IvaTratamiento): IvaCompra => COMPRA_DEL_PRODUCTO[t]

// Mismos textos que `verificarRenglonesDelVenue` (purchaseOrder.service.ts) y el esquema del panel (inventory.schema.ts).
const SIN_DESTINO = 'Cada renglón debe indicar un insumo o un producto.'

type Db = PrismaClient | Prisma.TransactionClient

/**
 * El IVA de compra de cada renglón, en el mismo orden que `items`. Dos consultas en lote como máximo (insumos y productos de la
 * sucursal; sin filtrar `active`: un artículo inactivo conserva su IVA). Un id que no es de la sucursal da el 404 de
 * `verificarRenglonesDelVenue`; un renglón sin destino, 400.
 */
export async function ivaDeCompraDe(
  db: Db,
  venueId: string,
  items: Array<{ rawMaterialId?: string | null; productId?: string | null }>,
): Promise<IvaCompra[]> {
  // Con los dos ids (el esquema lo prohíbe) gana el insumo.
  const destinos = items.map((i): { esInsumo: boolean; id: string } => {
    if (i.rawMaterialId) return { esInsumo: true, id: i.rawMaterialId }
    if (i.productId) return { esInsumo: false, id: i.productId }
    throw new AppError(SIN_DESTINO, 400)
  })
  const insumoIds = [...new Set(destinos.filter(d => d.esInsumo).map(d => d.id))]
  const productoIds = [...new Set(destinos.filter(d => !d.esInsumo).map(d => d.id))]

  const delInsumo = new Map<string, IvaCompra>()
  if (insumoIds.length > 0) {
    const filas = await db.rawMaterial.findMany({
      where: { id: { in: insumoIds }, venueId, deletedAt: null },
      select: { id: true, ivaCompra: true },
      take: insumoIds.length, // un id, una fila: acotado por los renglones de la orden
    })
    for (const f of filas) delInsumo.set(f.id, f.ivaCompra as IvaCompra)
    const faltantes = insumoIds.filter(id => !delInsumo.has(id))
    if (faltantes.length > 0) throw new AppError(`No se encontraron estos insumos en la sucursal: ${faltantes.join(', ')}`, 404)
  }

  const delProducto = new Map<string, IvaCompra>()
  if (productoIds.length > 0) {
    const filas = await db.product.findMany({
      where: { id: { in: productoIds }, venueId, deletedAt: null },
      select: { id: true, ivaTratamiento: true },
      take: productoIds.length,
    })
    for (const f of filas) delProducto.set(f.id, ivaDeCompraDelProducto(f.ivaTratamiento))
    const faltantes = productoIds.filter(id => !delProducto.has(id))
    if (faltantes.length > 0) throw new AppError(`No se encontraron estos productos en la sucursal: ${faltantes.join(', ')}`, 404)
  }

  return destinos.map(d => (d.esInsumo ? delInsumo : delProducto).get(d.id)!)
}
