/**
 * «Para revisar», las existencias: productos e insumos con mínimo puesto que se quedaron en cero o menos, para varias sucursales a la vez
 * (hz:fefe1a4f:D11). Es lo de este momento, no lo de ayer. Una lectura que falla truena: la atrapa quien llama.
 */
import prisma from '@/utils/prismaClient'

export type AvisoDeExistencias = { type: 'PRODUCTS_OUT' | 'SUPPLIES_OUT'; venueId: string; count: number }

/** Dos listas, porque los productos y los insumos pueden venir en planes distintos. */
export function avisosDeExistencias(productosDe: string[], insumosDe: string[]): Promise<AvisoDeExistencias[]> {
  // Un producto que pasó a receta conserva su fila de cuando era por pieza: no es su existencia.
  return prisma.$queryRaw<AvisoDeExistencias[]>`
    SELECT 'PRODUCTS_OUT' AS type, p."venueId", COUNT(*)::int AS count
    FROM "Product" p JOIN "Inventory" i ON i."productId" = p.id AND i."venueId" = p."venueId"
    WHERE p."venueId" = ANY(${productosDe}::text[]) AND p."deletedAt" IS NULL AND p.active AND p."trackInventory"
      AND p."inventoryMethod" = 'QUANTITY' AND i."minimumStock" > 0 AND i."currentStock" <= 0
    GROUP BY p."venueId"
    UNION ALL
    SELECT 'SUPPLIES_OUT', rm."venueId", COUNT(*)::int
    FROM "RawMaterial" rm
    WHERE rm."venueId" = ANY(${insumosDe}::text[]) AND rm."deletedAt" IS NULL AND rm.active
      AND rm."reorderPoint" > 0 AND rm."currentStock" <= 0
    GROUP BY rm."venueId"
    ORDER BY 1, 2`
}
