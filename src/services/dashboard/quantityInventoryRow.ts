import type { InventoryMethod, Prisma } from '@prisma/client'

/**
 * Método de inventario de un producto NUEVO. Las altas (Artículos de Android/iOS, dashboard, alta
 * rápida del TPV) guardaban `trackInventory` y tiraban el método: el producto nacía «con inventario»
 * pero sin método, sin merma ni descuento en la venta. Sin inventario ⇒ null; con inventario, el que
 * se pidió y, si no llegó ninguno (apps viejas, alta rápida por código de barras), «por cantidad».
 */
export function inventoryMethodForNewProduct(trackInventory: unknown, inventoryMethod: unknown): InventoryMethod | null {
  if (trackInventory !== true) return null
  return inventoryMethod === 'RECIPE' ? 'RECIPE' : 'QUANTITY'
}

/** Tipos que no llevan existencias: una clase, una cita, algo digital o un donativo no se cuentan. */
const NON_INVENTORIABLE_TYPES = ['CLASS', 'APPOINTMENTS_SERVICE', 'DIGITAL', 'DONATION']
export const NON_INVENTORIABLE_MESSAGE = 'Este tipo de producto no puede tener seguimiento de inventario'

/**
 * ¿Pide inventario un tipo que no lo lleva? La regla es UNA para el dashboard (Zod) y para Artículos de
 * Android/iOS: sin ella, un servicio nacía «por cantidad» y la venta le descontaba existencias.
 */
export function isNonInventoriable(type: unknown, trackInventory: unknown): boolean {
  return trackInventory === true && NON_INVENTORIABLE_TYPES.includes(String(type ?? ''))
}

/**
 * hz:fadcb147:D29 — cada venta de un producto «por cantidad» congela `Product.cost` por unidad de venta: pieza, o kilo si se
 * vende por peso (hz:7dc9092c:D1). Si la forma de venta cambia y el costo no viene en la MISMA petición, el de la pieza quedaría
 * como el del kilo. La regla es UNA para el dashboard y el PATCH móvil; se evalúa con el estado FINAL, como `isNonInventoriable`.
 * Un costo escrito, también 0 o vacío, pasa: no se distingue de uno re-enviado igual. Devuelve el texto del rechazo, o null.
 */
export function faltaCostoDeLaFormaDeVenta(
  antes: { soldByWeight?: boolean | null; cost?: unknown },
  despues: { soldByWeight: boolean; trackInventory: boolean; inventoryMethod: InventoryMethod | null },
  traeCosto: boolean,
): string | null {
  const costo = Number(antes.cost ?? 0)
  if (traeCosto || !costo || !despues.trackInventory || despues.inventoryMethod !== 'QUANTITY') return null
  if (despues.soldByWeight === Boolean(antes.soldByWeight)) return null
  const por = despues.soldByWeight ? 'kilo' : 'unidad'
  return `Cambiaste cómo se vende: el costo anterior ($${costo.toFixed(2)}) ya no aplica. Escribe el costo por ${por}.`
}

/**
 * 🔴 Invariante: producto «por cantidad» (trackInventory + QUANTITY) ⇒ tiene fila de Inventory.
 *
 * Sin ella el producto no aparece en «Registrar merma» (INNER JOIN de `catalogSql`) y la venta
 * lanza «No inventory record for product». Llámalo después de CADA escritura que pueda dejar el
 * producto por cantidad, en la MISMA transacción, con el producto YA escrito (su estado final).
 *
 * La fila nace en 0 y sin movimiento de kardex (saldo 0 no es movimiento, misma regla que el
 * asistente). `skipDuplicates` = `ON CONFLICT DO NOTHING`: una fila existente no se toca, y dos
 * activaciones simultáneas no chocan. Módulo sin `prisma` a propósito: recibe la transacción,
 * así ningún `jest.mock` de un servicio de inventario lo deja `undefined` en su llamador.
 */
export async function ensureQuantityInventoryRow(
  tx: Pick<Prisma.TransactionClient, 'inventory'>,
  product: { id: string; venueId: string; trackInventory: boolean; inventoryMethod: InventoryMethod | null },
): Promise<void> {
  if (!product.trackInventory || product.inventoryMethod !== 'QUANTITY') return
  await tx.inventory.createMany({
    data: [{ productId: product.id, venueId: product.venueId, currentStock: 0, minimumStock: 0 }],
    skipDuplicates: true,
  })
}
