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
import { adjustStock } from './rawMaterial.service'
import { paraElAlmacen, porPorcion } from './recipe-cost-calculator'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { renglonesQueSeReponen } from '../inventory/reponerLoQueFalta'

/**
 * Add stock back for a single refunded item.
 *
 * Routes by inventoryMethod:
 *   - QUANTITY: atomic increment on the product's `Inventory` row + ADJUSTMENT
 *     movement.
 *   - RECIPE:   for each recipe line (skipping optional/variable lines), call
 *     `adjustStock` on the raw material. With `venta` (hz:e9a77248:D6) it
 *     restocks what THAT sale deducted for that line's recipe, prorated by the
 *     returned quantity (`loQueDescontoLaReceta`); without a per-line trace,
 *     today's portion (`quantity × batch ÷ yield`). This creates a new batch at
 *     current cost and an ADJUSTMENT movement. Note this is an approximation —
 *     FIFO batches consumed during the original sale aren't tracked back to
 *     their exact origin.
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
  /** El renglón vendido que se devuelve: con él, la receta repone lo que ESA venta descontó (hz:e9a77248:D6). */
  venta?: { orderId: string; orderItemId: string }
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
    await prisma.$transaction(async tx => {
      const updated = await tx.inventory.update({
        where: { productId },
        data: { currentStock: { increment: quantity } },
      })
      const newStock = updated.currentStock
      const previousStock = newStock.sub(quantity)
      await tx.inventoryMovement.create({
        data: {
          inventoryId: inventory.id,
          type: MovementType.ADJUSTMENT,
          quantity: new Prisma.Decimal(quantity),
          previousStock,
          newStock,
          reason: args.reason ?? `Refund restock (paymentId=${refundPaymentId})`,
          reference: refundPaymentId,
          createdBy: staffId,
        },
      })
    })
    logger.info('[INVENTORY RESTOCK] Restocked (QUANTITY)', { venueId, productId, quantity, refundPaymentId })
    return
  }

  if (method === 'RECIPE') {
    const recipe = await prisma.recipe.findUnique({
      where: { productId },
      include: { lines: { include: { rawMaterial: { select: { id: true, name: true, unit: true } } } } },
    })
    if (!recipe) return

    const traza = args.venta ? await loQueDescontoLaReceta(venueId, args.venta.orderId, args.venta.orderItemId, recipe.lines) : null
    const conRastro = new Set<string>()

    for (const line of recipe.lines) {
      if (line.isOptional) continue
      // Skip variable (substitution-capable) lines — we can't know without the
      // original OrderItemModifier set whether the default or substitute was used.
      if (line.isVariable) continue

      let addQty: number
      if (traza && !traza.noSeSepara.has(line.rawMaterialId)) {
        // Lo que ESTA venta descontó del insumo (todas sus líneas de receta juntas), en proporción a lo devuelto. Si no descontó
        // nada de él (la receta se editó después), no hay nada que reponer.
        if (conRastro.has(line.rawMaterialId)) continue
        conRastro.add(line.rawMaterialId)
        const loDescontado = traza.porInsumo.get(line.rawMaterialId)
        if (!loDescontado) continue
        addQty = paraElAlmacen(loDescontado.mul(Prisma.Decimal.min(1, new Prisma.Decimal(quantity).div(traza.vendidas)))).toNumber()
      } else {
        // Sin rastro: la tanda ÷ lo que rinde, en la unidad del insumo y a 3 decimales (D13).
        const enLaReceta = porPorcion(line.quantity, recipe.portionYield).mul(quantity)
        if (line.unit !== line.rawMaterial.unit && !areUnitsCompatible(line.unit, line.rawMaterial.unit)) continue // la venta tampoco pudo
        addQty = paraElAlmacen(convertUnit(enLaReceta, line.unit, line.rawMaterial.unit)).toNumber()
      }
      if (addQty <= 0) continue

      try {
        await adjustStock(
          venueId,
          line.rawMaterialId,
          {
            quantity: addQty,
            type: RawMaterialMovementType.ADJUSTMENT,
            reason: args.reason ?? `Refund restock for ${product.name} (paymentId=${refundPaymentId})`,
            reference: refundPaymentId,
          },
          staffId,
        )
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
      conRastroDeLaVenta: !!traza,
      refundPaymentId,
    })
    return
  }

  logger.info('[INVENTORY RESTOCK] Skipped restock (no inventoryMethod)', { productId })
}

/**
 * hz:e9a77248:D6: cuánto descontó de la RECETA la venta de este renglón, por insumo y en la unidad de hoy del insumo. Se lee de sus
 * movimientos (`postingLineId` de su línea en el vale SALE), no de la receta de hoy: una venta de antes de D13 descontaba la tanda
 * completa por pieza, y la receta pudo cambiar después.
 *
 * Los extras del renglón escriben en la MISMA línea del vale y el motivo del movimiento no los distingue. Por eso un insumo que
 * también puede venir de un extra (o de una línea variable de la receta) va en `noSeSepara` y repone con la regla de hoy.
 * `null` = sin rastro y todo el renglón va con la regla de hoy: venta sin vale o sin línea, sin movimientos, foto sin extras (vale
 * viejo) o con un extra ligado a otro platillo (su receta pudo cambiar: no se puede saber qué insumos descontó).
 */
async function loQueDescontoLaReceta(
  venueId: string,
  orderId: string,
  orderItemId: string,
  lineasDeHoy: Array<{ rawMaterialId: string; isVariable: boolean }>,
): Promise<{ vendidas: Prisma.Decimal; porInsumo: Map<string, Prisma.Decimal>; noSeSepara: Set<string> } | null> {
  const venta = await prisma.inventoryPosting.findUnique({
    where: { venueId_sourceKind_sourceId_effectKind: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE' } },
    select: { payloadSnapshot: true, lines: { where: { effectKey: orderItemId }, select: { id: true }, take: 1 } },
  })
  const linea = venta?.lines[0]
  const foto = ((venta?.payloadSnapshot as any)?.items ?? []).find((i: any) => i?.id === orderItemId)
  if (!linea || !foto || !Array.isArray(foto.modifiers) || !(Number(foto.quantity) > 0)) return null
  const extras = foto.modifiers.map((m: any) => m?.modifier ?? {})
  if (extras.some((m: any) => m.linkedProductId)) return null

  const movimientos = await prisma.rawMaterialMovement.findMany({
    where: { venueId, postingLineId: linea.id, type: RawMaterialMovementType.USAGE, quantity: { lt: 0 } },
    select: { rawMaterialId: true, quantity: true, unit: true, rawMaterial: { select: { unit: true } } },
    take: 1000, // un solo renglón: sus insumos × los lotes que tocó
  })
  if (movimientos.length === 0) return null

  const noSeSepara = new Set<string>([
    ...extras.map((m: any) => m.rawMaterialId).filter(Boolean),
    ...lineasDeHoy.filter(l => l.isVariable).map(l => l.rawMaterialId),
  ])
  const porInsumo = new Map<string, Prisma.Decimal>()
  for (const m of movimientos) {
    const unidad = m.rawMaterial.unit
    if (m.unit !== unidad && !areUnitsCompatible(m.unit, unidad)) {
      noSeSepara.add(m.rawMaterialId) // el insumo cambió de tipo de unidad desde la venta
      continue
    }
    const cantidad = convertUnit(m.quantity.abs(), m.unit, unidad)
    porInsumo.set(m.rawMaterialId, (porInsumo.get(m.rawMaterialId) ?? new Prisma.Decimal(0)).add(cantidad))
  }
  return { vendidas: new Prisma.Decimal(Number(foto.quantity)), porInsumo, noSeSepara }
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
        venta: { orderId, orderItemId: item.orderItemId },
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
