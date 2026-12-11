import type { InventoryMethod, Unit } from '@prisma/client'

/**
 * El método de inventario que de verdad aplica a un producto (hz:99a60f18:D1, Codex r3 #6). Un producto viejo con receta puede
 * traer `inventoryMethod` nulo: la receta cuenta igual. Lo usan la venta (`getProductInventoryMethods`), la lista de la tablet y el
 * alta de compras, para que las tres contesten lo mismo.
 */
export function metodoDeInventarioEfectivo(p: {
  trackInventory: boolean
  inventoryMethod: InventoryMethod | null
  recipe: { id: string } | null
}): InventoryMethod | null {
  if (!p.trackInventory) return null
  if (p.inventoryMethod) return p.inventoryMethod
  return p.recipe ? 'RECIPE' : null
}

type ProductoAComprar = {
  name: string
  trackInventory: boolean
  unit: Unit | null
  inventoryMethod: InventoryMethod | null
  recipe: { id: string } | null
  inventory: unknown | null
}

/**
 * Por qué un producto NO se compra como mercancía de reventa, o `null` si sí: lleva inventario por cantidad, tiene unidad y tiene su
 * fila de `Inventory` donde recibir. El mismo texto sale en la hoja de la tablet y en el 400 del alta.
 */
export function motivoParaNoComprarProducto(p: ProductoAComprar): string | null {
  if (metodoDeInventarioEfectivo(p) === 'RECIPE') return `"${p.name}" se prepara con receta: compra sus insumos, no el producto.`
  if (!p.trackInventory) return `"${p.name}" no tiene control de inventario activo: actívalo en el panel.`
  if (p.unit == null) return `"${p.name}" no tiene unidad de medida: defínela en el panel.`
  if (p.inventory == null) return `"${p.name}" todavía no tiene su inventario listo: revísalo en el panel.`
  return null
}

export const productoComprable = (p: Omit<ProductoAComprar, 'name'>): boolean => motivoParaNoComprarProducto({ ...p, name: '' }) === null
