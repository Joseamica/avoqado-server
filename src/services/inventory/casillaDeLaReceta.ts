/**
 * hz:ddfcd1d0:D4 «la concha con receta», regla 3 del spec: la casilla «Al vender, restar también los ingredientes de su receta» se
 * valida DESPUÉS de escribir el producto, en la misma transacción. Escribir la fila ya tomó su candado, así que un escritor de recetas
 * (que bloquea el producto `FOR UPDATE` con su grafo) no puede vaciar la receta en medio. El trigger `Product_casilla_solo_pieza` ya
 * la apagó si el producto no es por pieza, es por kilo o no lleva inventario; aquí se dice por qué.
 *
 * Lo usan el asistente (paso 3 por piezas), la ficha del panel y el MCP. Quien llama deja el `ActivityLog` después del commit si
 * `cambio` es true.
 */
import type { Prisma } from '@prisma/client'
import AppError from '@/errors/AppError'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'

export async function asegurarCasilla(
  tx: Prisma.TransactionClient,
  p: { venueId: string; productId: string; antes: boolean; pedida?: boolean },
): Promise<{ cambio: boolean; ahora: boolean }> {
  const producto = await tx.product.findUnique({
    where: { id: p.productId },
    select: {
      deductRecipeOnSale: true,
      inventoryMethod: true,
      trackInventory: true,
      soldByWeight: true,
      inventory: { select: { id: true } },
      recipe: { select: { lines: { where: { isOptional: false }, select: { id: true }, take: 1 } } },
    },
  })
  if (!producto) throw new AppError('Producto no encontrado', 404)
  const ahora = producto.deductRecipeOnSale
  const pedida = p.pedida ?? ahora
  // Apagarla, o no tocarla, nunca falla: un plan vencido no impide guardar lo demás.
  if (!pedida || p.antes) return { cambio: ahora !== p.antes, ahora }

  if (!(await venueHasFeatureAccess(p.venueId, 'INVENTORY_TRACKING'))) {
    throw new AppError(
      'Restar la receta al vender viene con el control de inventario del plan Premium. Mejora tu plan para usarlo.',
      403,
      true,
      'RECIPE_DEDUCTION_REQUIRES_PLAN',
    )
  }
  if (!ahora || producto.inventoryMethod !== 'QUANTITY' || !producto.trackInventory || producto.soldByWeight || !producto.inventory) {
    throw new AppError(
      'Sólo un producto que se controla por piezas, con inventario y que no se vende por peso puede restar su receta al venderse.',
      409,
      true,
      'RECIPE_DEDUCTION_NOT_PIECE',
    )
  }
  if (!producto.recipe?.lines.length) {
    throw new AppError(
      'Agrega al menos un ingrediente obligatorio a su receta antes de prender «Al vender, restar también los ingredientes de su receta».',
      409,
      true,
      'RECIPE_DEDUCTION_NEEDS_RECIPE',
    )
  }
  // Una venta en Shopify no pasa por el vale de venta: no restaría los gramos (regla 5).
  const pareja = await tx.shopifyVariantLink.findFirst({ where: { productId: p.productId, suspendedReason: null }, select: { id: true } })
  if (pareja) {
    throw new AppError(
      'Este producto está ligado a Shopify, y una venta en Shopify no restaría su receta. Quita su liga con Shopify antes de prender la casilla.',
      409,
      true,
      'RECIPE_DEDUCTION_SHOPIFY',
    )
  }
  return { cambio: true, ahora }
}
