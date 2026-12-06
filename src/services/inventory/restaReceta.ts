/**
 * hz:ddfcd1d0:D4 «la concha con receta»: UNA sola regla para saber si un producto por pieza resta también su receta al venderse, y
 * cuánto cuesta un producto. Pieza pura, sin Prisma: la usan la venta (dentro de su transacción), los reportes y el MCP.
 *
 * - `restaReceta`: por cantidad, con inventario, no por kilo, con la casilla y con al menos un ingrediente obligatorio. La pieza sale a
 *   costo 0 y su costo es el de los gramos que resta (los escritores de recetas no dejan la casilla sin ingredientes obligatorios; la
 *   condición de la receta se revisa igual, por si alguien la vació por otro camino).
 * - `usaReceta`: el costo del producto vive en su receta (por receta, el viejo «sin método con receta», o `restaReceta`).
 * - `costoDelProducto`: el costo de UNA pieza o porción. Un producto por pieza con una receta guardada pero sin la casilla se costea por
 *   su `cost`, como siempre: su receta está dormida.
 */
import type { Prisma } from '@prisma/client'

/** Lo que hay que leer del producto para decidir. */
export const SELECT_RESTA_RECETA = {
  trackInventory: true,
  inventoryMethod: true,
  deductRecipeOnSale: true,
  soldByWeight: true,
} as const

/** Lo que hay que leer de su receta: el costo y si tiene al menos un ingrediente obligatorio. */
export const SELECT_RECETA_PARA_COSTO = {
  select: { totalCost: true, lines: { where: { isOptional: false }, select: { id: true }, take: 1 } },
} as const

export interface ProductoParaReceta {
  trackInventory: boolean
  inventoryMethod: string | null
  deductRecipeOnSale: boolean
  soldByWeight: boolean
  cost?: Prisma.Decimal | null
  recipe: { totalCost?: Prisma.Decimal; lines: unknown[] } | null
}

export function restaReceta(p: ProductoParaReceta): boolean {
  return (
    p.trackInventory &&
    p.inventoryMethod === 'QUANTITY' &&
    p.deductRecipeOnSale &&
    !p.soldByWeight &&
    !!p.recipe &&
    p.recipe.lines.length > 0
  )
}

export function usaReceta(p: ProductoParaReceta): boolean {
  return p.inventoryMethod === 'RECIPE' || (!p.inventoryMethod && !!p.recipe) || restaReceta(p)
}

export function costoDelProducto(p: ProductoParaReceta): Prisma.Decimal | null {
  if (usaReceta(p)) return p.recipe?.totalCost ?? null
  return p.cost ?? null
}

/** Para SQL crudo (alias del producto): el mismo `restaReceta`, con la misma condición de ingrediente obligatorio. */
export function sqlRestaReceta(p: string): string {
  return `(${p}."trackInventory" AND ${p}."inventoryMethod" = 'QUANTITY' AND ${p}."deductRecipeOnSale" AND NOT ${p}."soldByWeight" AND EXISTS (SELECT 1 FROM "Recipe" rr JOIN "RecipeLine" rl ON rl."recipeId" = rr.id WHERE rr."productId" = ${p}.id AND NOT rl."isOptional"))`
}

/** Para SQL crudo (alias del producto y de su receta): el mismo `usaReceta`. */
export function sqlUsaReceta(p: string, r: string): string {
  return `(${p}."inventoryMethod" = 'RECIPE' OR (${p}."inventoryMethod" IS NULL AND ${r}.id IS NOT NULL) OR ${sqlRestaReceta(p)})`
}
