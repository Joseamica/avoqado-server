/**
 * Inventory restock on refund — shared by dashboard and TPV refund flows.
 *
 * Extracted from `refund.dashboard.service.ts` so the TPV refund path
 * (`recordRefund` in `src/services/tpv/refund.tpv.service.ts`) restocks
 * inventory with EXACTLY the same semantics — no drift between the two refund
 * entry points. Both ultimately call `adjustStock`, which keeps the FIFO
 * invariant (`RawMaterial.currentStock === Σ active StockBatch.remainingQuantity`)
 * consistent by creating a new batch + incrementing the aggregate atomically.
 */
import { MovementType, Prisma, RawMaterialMovementType } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { adjustStock } from './rawMaterial.service'
import { paraElAlmacen, porPorcion } from './recipe-cost-calculator'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { renglonesQueSeReponen } from '../inventory/reponerLoQueFalta'

/** El motivo que lee el DUEÑO en el Historial, igual que el de las piezas («Devolución: regresa al inventario»), sin ids. */
export type OrigenDelRegreso = 'Devolución' | 'Cambio de producto'

/**
 * Add stock back for a single refunded item.
 *
 * Routes by inventoryMethod:
 *   - QUANTITY: atomic increment on the product's `Inventory` row + ADJUSTMENT
 *     movement.
 *   - RECIPE:   for each recipe line (skipping optional/variable lines), call
 *     `adjustStock` on the raw material with `quantity * portions`. With the
 *     refunded `orderItemId` (its CUSTOMER_RETURN line), the new batch enters
 *     at the cost that left for THAT renglón and the movement is linked to the
 *     line (hz:fadcb147:D33); without it, at current cost, as before.
 *
 *     Modifier substitutions (SUBSTITUTION mode) are *not* reversed here —
 *     the default recipe ingredients are the ones restocked.
 *
 * No-op for products that don't track inventory or use serialized inventory.
 */
export async function restockItem(args: {
  venueId: string
  productId: string
  quantity: number
  refundPaymentId: string
  staffId?: string
  /** Override del motivo del movimiento (p.ej. reversa por rollback de pago). */
  reason?: string
  /** De dónde viene el regreso, para el Historial del panel: «Devolución» (default) o «Cambio de producto» (hz:79185340:D4). */
  origen?: OrigenDelRegreso
  /** El renglón devuelto: liga el regreso de los insumos a su línea del vale CUSTOMER_RETURN de este reembolso (D33). */
  orderItemId?: string
}) {
  const { venueId, productId, quantity, refundPaymentId, staffId } = args

  const product = await prisma.product.findUnique({
    where: { id: productId },
    select: { id: true, name: true, inventoryMethod: true, trackInventory: true },
  })
  if (!product || !product.trackInventory) return

  // Explicit QUANTITY, or fall back: if an Inventory row exists, treat as QUANTITY.
  const method = product.inventoryMethod
  if (method === 'QUANTITY') {
    const inventory = await prisma.inventory.findUnique({ where: { productId } })
    if (!inventory) return
    // Repite sola si Postgres la elige como víctima de un bloqueo mutuo (40P01, hz:a66e7173:D1): sólo escribe en la base.
    const repuesto = await withDeadlockRetry(
      async tx => {
        // hz:7dc9092c:D13: si pasó a receta después de leer el método, su fila (su historial) se conserva y no se le suma: el
        // reembolso no repone nada, como cuando la fila se borraba.
        const { count } = await tx.inventory.updateMany({
          where: { productId, product: { OR: [{ inventoryMethod: null }, { inventoryMethod: { not: 'RECIPE' } }] } },
          data: { currentStock: { increment: quantity } },
        })
        if (count === 0) return false
        const { currentStock: newStock } = await tx.inventory.findUniqueOrThrow({ where: { productId }, select: { currentStock: true } })
        const previousStock = newStock.sub(quantity)
        await tx.inventoryMovement.create({
          data: {
            inventoryId: inventory.id,
            type: MovementType.ADJUSTMENT,
            quantity: new Prisma.Decimal(quantity),
            previousStock,
            newStock,
            reason: args.reason ?? `${args.origen ?? 'Devolución'}: regresa al inventario`,
            reference: refundPaymentId,
            createdBy: staffId,
          },
        })
        return true
      },
      { etiqueta: 'restockItem' },
    )
    if (repuesto) logger.info('[INVENTORY RESTOCK] Restocked (QUANTITY)', { venueId, productId, quantity, refundPaymentId })
    else logger.info('[INVENTORY RESTOCK] Skipped restock (pasó a receta)', { venueId, productId, refundPaymentId })
    return
  }

  if (method === 'RECIPE') {
    const recipe = await prisma.recipe.findUnique({
      where: { productId },
      include: { lines: { include: { rawMaterial: { select: { id: true, name: true, unit: true } } } } },
    })
    if (!recipe) return
    // D33: la línea CUSTOMER_RETURN de este renglón en el vale de este reembolso (la anota `anotarRegresoEnTx`, también la de receta).
    const lineaDelVale = args.orderItemId
      ? await prisma.inventoryPostingLine.findFirst({
          where: {
            effectKey: args.orderItemId,
            posting: { venueId, sourceKind: 'REFUND_PAYMENT', sourceId: refundPaymentId, effectKind: 'CUSTOMER_RETURN' },
          },
          select: { id: true, posting: { select: { orderId: true } } },
        })
      : null
    const regreso =
      lineaDelVale?.posting.orderId && args.orderItemId
        ? { postingLineId: lineaDelVale.id, orderId: lineaDelVale.posting.orderId, orderItemId: args.orderItemId }
        : undefined

    for (const line of recipe.lines) {
      if (line.isOptional) continue
      // Skip variable (substitution-capable) lines — we can't know without the
      // original OrderItemModifier set whether the default or substitute was used.
      if (line.isVariable) continue

      // Lo mismo que descontó la venta: la tanda ÷ lo que rinde, en la unidad del insumo y a 3 decimales (D13).
      const enLaReceta = porPorcion(line.quantity, recipe.portionYield).mul(quantity)
      if (line.unit !== line.rawMaterial.unit && !areUnitsCompatible(line.unit, line.rawMaterial.unit)) continue // la venta tampoco pudo
      const addQty = paraElAlmacen(convertUnit(enLaReceta, line.unit, line.rawMaterial.unit)).toNumber()
      if (addQty <= 0) continue

      try {
        const ajuste = {
          quantity: addQty,
          type: RawMaterialMovementType.ADJUSTMENT,
          reason: args.reason ?? `${args.origen ?? 'Devolución'}: ${product.name} regresa al inventario`,
          reference: refundPaymentId,
        }
        if (regreso) await adjustStock(venueId, line.rawMaterialId, ajuste, staffId, regreso)
        else await adjustStock(venueId, line.rawMaterialId, ajuste, staffId)
      } catch (err: any) {
        logger.warn('[INVENTORY RESTOCK] Failed to restock raw material', {
          rawMaterialId: line.rawMaterialId,
          productId,
          addQty,
          error: err?.message ?? err,
        })
      }
    }
    logger.info('[INVENTORY RESTOCK] Restocked (RECIPE)', {
      venueId,
      productId,
      portions: quantity,
      lines: recipe.lines.length,
      refundPaymentId,
    })
    return
  }

  logger.info('[INVENTORY RESTOCK] Skipped restock (no inventoryMethod)', { productId })
}

/**
 * Restock every inventory-tracked item of an order — used when an order is
 * fully refunded and there is no per-item breakdown (e.g. TPV amount-based
 * refunds). Restocks the full original quantity of each OrderItem.
 *
 * Best-effort per item: a single item's failure is logged and skipped, never
 * thrown, so the caller's refund is never rolled back. Serialized-inventory
 * items and products without inventory tracking are skipped by `restockItem`.
 */
export async function restockOrderItems(args: {
  venueId: string
  orderId: string
  refundPaymentId: string
  staffId?: string
  items?: Array<{ orderItemId: string; quantity: number }>
  origen?: OrigenDelRegreso
}) {
  const { venueId, orderId, refundPaymentId, staffId } = args
  const renglones = await renglonesQueSeReponen(prisma, venueId, orderId, args.items)
  let restocked = 0
  for (const item of renglones) {
    try {
      await restockItem({
        venueId,
        productId: item.productId,
        quantity: item.quantity,
        refundPaymentId,
        staffId,
        orderItemId: item.orderItemId,
        origen: args.origen,
      })
      restocked++
    } catch (err: any) {
      logger.warn('[INVENTORY RESTOCK] Failed to restock order item', {
        orderId,
        orderItemId: item.orderItemId,
        productId: item.productId,
        error: err?.message ?? err,
      })
    }
  }
  logger.info('[INVENTORY RESTOCK] Restocked order items', { venueId, orderId, refundPaymentId, items: renglones.length, restocked })
  return { items: renglones.length, restocked }
}
