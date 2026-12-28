import { MovementType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import AppError from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { deductStockForModifiers, deductStockForRecipe, OrderModifierForInventory } from './rawMaterial.service'
import { logAction } from './activity-log.service'
import { ensureQuantityInventoryRow } from './quantityInventoryRow'
import type { Revisar } from '@/utils/ensayar'
import { operationHash } from '@/utils/operationHash'
import { acquireRecipeCostGraphVenueLockV1, lockRecipeCostProductForUpdateV1 } from './recipe-cost-graph-lock'
import { pedirCuadreAlVolverACantidad, suspenderParejaPorReceta } from '../commerce-channels/shopify/shopify.store.service'
import { assertPostingFence, PostingFence } from '../inventory/postingFence'
import { piezasQueAlcanzan, porPorcion } from './recipe-cost-calculator'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { metodoDeInventarioEfectivo } from '../shared/productoComprable'

/**
 * Product Inventory Integration Service
 * Handles different inventory models for different business types:
 * - NONE: Services (classes, consultations) - no inventory tracking
 * - QUANTITY: Retail (jewelry, clothing) - direct unit counting
 * - RECIPE: Restaurants - ingredient-based costing (FIFO)
 *
 * ✅ WORLD-CLASS PATTERN: Toast/Square/Shopify naming
 */

export type InventoryMethod = 'QUANTITY' | 'RECIPE'

/**
 * Determine inventory method based on product configuration
 * Returns null if product doesn't track inventory
 */
export async function getProductInventoryMethod(productId: string, venueId?: string): Promise<InventoryMethod | null> {
  // `venueId` (opcional para los caminos internos que ya validaron la orden): con él, un producto de
  // otro negocio no existe (404). La ruta del dashboard SIEMPRE lo pasa.
  const product = await prisma.product.findUnique({
    where: { id: productId, ...(venueId ? { venueId } : {}) },
    include: {
      recipe: {
        select: {
          id: true,
        },
      },
      venue: {
        select: {
          features: {
            where: {
              feature: {
                code: 'INVENTORY_TRACKING',
              },
            },
            select: {
              active: true,
            },
          },
        },
      },
    },
  })

  if (!product) {
    throw new AppError('Product not found', 404)
  }

  // If product doesn't track inventory, return null
  if (!product.trackInventory) {
    return null
  }

  // ✅ WORLD-CLASS: Read from dedicated column (not JSON!)
  // Use explicit inventoryMethod if set
  if (product.inventoryMethod) {
    return product.inventoryMethod
  }

  // Fallback for legacy products: infer from relations
  if (product.recipe) {
    return 'RECIPE'
  }

  // Default: null (no tracking)
  return null
}

/**
 * Batch variant of getProductInventoryMethod: classifies N products with ONE
 * query. Nació para createSalePostingInTx, que clasificaba item por item
 * DENTRO de la transacción del cobro (N+1 sobre la ruta del dinero, contra el
 * timeout de 5s de la tx interactiva). Un producto inexistente simplemente no
 * aparece en el mapa — el caller decide (el posting lo trata como no-deducible).
 *
 * @param client - pásale la tx cuando corras dentro de una transacción; así la
 *                 consulta usa la MISMA conexión en vez de pedir otra al pool.
 */
export async function getProductInventoryMethods(
  productIds: string[],
  client: Pick<typeof prisma, 'product'> = prisma,
  // 🔴 Aislamiento por tenant (fase 5, audit Codex): sin este filtro la
  // clasificación sólo miraba el productId, así que un camino de cobro que
  // acepta un `orderId` externo sin verificar el negocio (B4BIT, links) podía
  // acabar creando una línea de deducción contra el producto de OTRO venue.
  // Opcional para no romper los callers legacy; los caminos de venta SÍ lo pasan.
  venueId?: string,
): Promise<Map<string, InventoryMethod | null>> {
  const methods = new Map<string, InventoryMethod | null>()
  const uniqueIds = [...new Set(productIds)].filter(Boolean)
  if (uniqueIds.length === 0) return methods

  const products = await client.product.findMany({
    where: { id: { in: uniqueIds }, ...(venueId ? { venueId } : {}) },
    select: {
      id: true,
      trackInventory: true,
      inventoryMethod: true,
      recipe: { select: { id: true } },
    },
  })

  for (const product of products) methods.set(product.id, metodoDeInventarioEfectivo(product))

  return methods
}

/**
 * Process inventory deduction when a product is sold
 * Automatically determines the correct method based on inventory configuration
 *
 * ✅ WORLD-CLASS: Supports modifier inventory tracking (Toast/Square pattern)
 * - ADDITION modifiers: Add extra ingredients on top of the recipe
 * - SUBSTITUTION modifiers: Replace variable ingredients in the recipe
 *
 * @param orderModifiers - Optional: Modifiers selected for this order item
 */
export async function deductInventoryForProduct(
  venueId: string,
  productId: string,
  quantity: number,
  orderId: string,
  staffId?: string,
  orderModifiers?: OrderModifierForInventory[],
  // Fase 2 (posting durable): liga los movimientos QUANTITY a su línea de
  // posting. Opcional y aditivo — los callers legacy no cambian.
  // `fence` (bloque 0): la cerca del vale; cada transacción que descuenta la revisa adentro (`postingFence.ts`).
  options?: { postingLineId?: string; fence?: PostingFence },
) {
  const inventoryMethod = await getProductInventoryMethod(productId)

  // Venta por peso (fase 3, 2026-08-13): en una línea pesada los callers pasan
  // `quantity` = KILOS pesados (effectiveQuantity), y esas líneas siempre
  // llevan quantity=1. Los modificadores ADDITION son POR LÍNEA (una selección
  // por renglón): escalar "extra salsa" por los kilos deducía 0.435× o 2.5× lo
  // configurado. La receta/el stock del producto SÍ escalan por kilos — solo
  // la escala del modificador se corrige. Se resuelve AQUÍ para cubrir a todos
  // los callers (TPV, pagos, payment links, dashboard) sin tocarlos.
  let modifierScaleQuantity = quantity
  if (orderModifiers?.length) {
    const productScale = await prisma.product.findUnique({
      where: { id: productId },
      select: { soldByWeight: true },
    })
    if (productScale?.soldByWeight) {
      modifierScaleQuantity = 1
    }
  }

  // No inventory tracking for product
  if (!inventoryMethod) {
    // ✅ Still process ADDITION modifiers even if product doesn't track inventory
    // Example: "Extra Bacon" on a product without recipe tracking
    if (orderModifiers?.length) {
      await deductStockForModifiers(
        venueId,
        modifierScaleQuantity,
        orderModifiers,
        orderId,
        staffId,
        options?.postingLineId,
        options?.fence,
      )
      await deductLinkedProductsForModifiers(venueId, modifierScaleQuantity, orderModifiers, orderId, staffId, options)
    }
    return {
      inventoryMethod: null,
      message: orderModifiers?.length ? 'No product inventory, modifiers processed' : 'No inventory deduction needed',
    }
  }

  switch (inventoryMethod) {
    case 'QUANTITY': {
      const result = await deductSimpleStock(venueId, productId, quantity, orderId, staffId, options?.postingLineId, options?.fence)
      // ✅ Also deduct ADDITION modifiers for QUANTITY products
      if (orderModifiers?.length) {
        await deductStockForModifiers(
          venueId,
          modifierScaleQuantity,
          orderModifiers,
          orderId,
          staffId,
          options?.postingLineId,
          options?.fence,
        )
        await deductLinkedProductsForModifiers(venueId, modifierScaleQuantity, orderModifiers, orderId, staffId, options)
      }
      return result
    }

    case 'RECIPE': {
      // ✅ Pass modifiers to recipe deduction (handles SUBSTITUTION)
      const result = await deductRecipeBasedInventory(
        venueId,
        productId,
        quantity,
        orderId,
        staffId,
        orderModifiers,
        options?.postingLineId,
        options?.fence,
      )
      // ✅ Also deduct ADDITION modifiers (SUBSTITUTION handled in deductStockForRecipe)
      if (orderModifiers?.length) {
        await deductStockForModifiers(
          venueId,
          modifierScaleQuantity,
          orderModifiers,
          orderId,
          staffId,
          options?.postingLineId,
          options?.fence,
        )
        await deductLinkedProductsForModifiers(venueId, modifierScaleQuantity, orderModifiers, orderId, staffId, options)
      }
      return result
    }

    default:
      throw new AppError(`Unknown inventory method: ${inventoryMethod}`, 500)
  }
}

/**
 * Extra ligado a un PLATILLO del menú (encargo 27771e; founder, 16-nov-2026: como Fudo «opcionales = productos» y Toast «New Modifier
 * from Existing Item»). Por cada extra con `linkedProductId`, descuenta 1 porción de ese platillo por selección × la escala del renglón
 * (las piezas del renglón, o 1 en una línea pesada: igual que los extras de insumo). Va por `deductInventoryForProduct` del platillo
 * ligado —sus piezas o su receta completa— con la MISMA línea del vale y la misma cerca, y SIN extras: nunca hay recursión, tampoco si
 * el extra está ligado al mismo platillo que lo lleva.
 *
 * El platillo ligado NO es un renglón de la venta: no suma a las ventas por producto (eso sale de `OrderItem`), sólo mueve inventario.
 *
 * Se salta (con aviso en el log, sin error) un ligado que ya no existe en este negocio o que hoy se vende por kilo: descontar «1» sería
 * adivinar 1 kg. Un ligado sin inventario no descuenta nada (`deductInventoryForProduct` lo resuelve solo).
 */
async function deductLinkedProductsForModifiers(
  venueId: string,
  modifierScaleQuantity: number,
  orderModifiers: OrderModifierForInventory[],
  orderId: string,
  staffId: string | undefined,
  options: { postingLineId?: string; fence?: PostingFence } | undefined,
) {
  // Porciones por platillo ligado: dos extras del renglón ligados al mismo platillo se descuentan en UNA pasada (Codex r2 #6).
  const portionsByProduct = new Map<string, { portions: Decimal; modifierIds: string[] }>()
  for (const orderModifier of orderModifiers) {
    const linkedProductId = orderModifier.modifier.linkedProductId
    if (!linkedProductId) continue
    const portions = new Decimal(modifierScaleQuantity).mul(orderModifier.quantity)
    if (portions.lessThanOrEqualTo(0)) continue
    const current = portionsByProduct.get(linkedProductId)
    if (current) {
      current.portions = current.portions.add(portions)
      current.modifierIds.push(orderModifier.modifier.id)
    } else portionsByProduct.set(linkedProductId, { portions, modifierIds: [orderModifier.modifier.id] })
  }
  if (portionsByProduct.size === 0) return

  // UNA lectura para todos los ligados del renglón, y SIEMPRE con su negocio: el ligado viene del snapshot del vale y nunca se confía
  // en un id sin su negocio.
  const ids = [...portionsByProduct.keys()]
  const linkedProducts = await prisma.product.findMany({
    where: { id: { in: ids }, venueId },
    select: { id: true, name: true, soldByWeight: true },
    take: ids.length,
  })
  const byId = new Map(linkedProducts.map(p => [p.id, p]))

  for (const [linkedProductId, { portions, modifierIds }] of portionsByProduct) {
    const linked = byId.get(linkedProductId)
    if (!linked) {
      logger.warn('⚠️ [Inventario] Extra ligado a un platillo que ya no existe en este negocio — no se descuenta', {
        venueId,
        orderId,
        modifierIds,
        linkedProductId,
      })
      continue
    }
    if (linked.soldByWeight) {
      logger.warn('⚠️ [Inventario] Extra ligado a un platillo que se vende por kilo — no se descuenta (sería adivinar 1 kg)', {
        venueId,
        orderId,
        modifierIds,
        linkedProductId,
        linkedProductName: linked.name,
      })
      continue
    }

    await deductInventoryForProduct(venueId, linkedProductId, portions.toNumber(), orderId, staffId, undefined, options)
  }
}

/**
 * Deduct simple stock (for retail products like jewelry, clothing)
 * ✅ FIX (2025-11-29): Uses Inventory table consistently
 * - Status check uses Inventory table (getProductInventoryStatus)
 * - Deduction uses Inventory table (this function)
 * - Movement tracked in InventoryMovement table
 *
 * This ensures QUANTITY products have a single source of truth
 * (unlike the previous implementation that used RawMaterial for deduction)
 */
/**
 * Deduct simple stock (for retail products like jewelry, clothing)
 * ✅ FIX (2026-01-16): Uses ATOMIC DECREMENT to prevent race conditions
 * - Uses interactive transaction to ensure consistency
 * - Decrements stock atomically
 * - Creates movement log with correct values
 */
async function deductSimpleStock(
  venueId: string,
  productId: string,
  quantity: number,
  orderId: string,
  staffId?: string,
  postingLineId?: string,
  fence?: PostingFence,
) {
  // Un cruce con otra transacción de los mismos productos (40P01) repite la transacción completa (hz:a66e7173:D1): sólo escribe en la
  // base; la bitácora va después.
  const result = await withDeadlockRetry(
    async tx => {
      // 0. La cerca del vale va PRIMERO y dentro de la tx: si otro trabajador ya re-reclamó, no se descuenta nada.
      await assertPostingFence(tx, fence)

      // 1. Get product for metadata
      const product = await tx.product.findUnique({
        where: { id: productId },
      })

      if (!product) {
        throw new AppError('Product not found', 404)
      }

      // 2. UNCONDITIONAL ATOMIC DECREMENT — single SQL statement, race-safe by
      // itself. El stock PUEDE quedar negativo, y es a propósito (decisión
      // founder+Claude 2026-08-12, espejo de Square): una venta COBRADA es un
      // hecho — el producto ya salió por la puerta — y el registro tiene que
      // anotarla aunque el número guardado estuviera desfasado. El negativo ES
      // la señal de descuadre que el dueño necesita ver ("vendiste 3 y yo tenía
      // 2 anotadas: algo no se está capturando").
      //
      // 🔴 Historia, para que nadie lo "arregle" de vuelta: este decremento fue
      // condicional (`AND currentStock >= qty`) y con stock insuficiente lanzaba
      // "Insufficient stock" — lo que arriba REVERTÍA una orden ya cobrada a
      // PENDING: cliente pagado, cuenta abierta, y sin señal en inventario. La
      // condición nació de un E2E destructivo (2026-04-27) que trataba el
      // negativo como corrupción; hoy el negativo es dato. La atomicidad del
      // UPDATE único se conserva: dos ventas concurrentes siguen sin pisarse.
      const updateResult = await tx.$queryRaw<Array<{ id: string; currentStock: any; previousStock: any }>>`
      UPDATE "Inventory"
      SET "currentStock" = "currentStock" - ${new Decimal(quantity)},
          "updatedAt" = NOW()
      WHERE "productId" = ${productId}
        AND EXISTS (SELECT 1 FROM "Product" p WHERE p.id = ${productId} AND p."inventoryMethod" IS DISTINCT FROM 'RECIPE')
      RETURNING id, "currentStock", ("currentStock" + ${new Decimal(quantity)}) AS "previousStock"
    `

      if (updateResult.length === 0) {
        // Sin condición de stock, cero filas sólo significa una cosa: el
        // producto no tiene fila de Inventory. Eso sigue siendo error de
        // configuración, no de existencias.
        // hz:7dc9092c:D13: o pasó a receta después de que la venta eligió «por pieza». Su fila se conserva (es su historial) y
        // no se descuenta: falla igual que cuando se borraba, y el reintento ya descuenta los insumos.
        throw new AppError(
          `No inventory record for product "${product.name}". Create inventory via Product Wizard or manual stock adjustment.`,
          404,
        )
      }

      const inventoryId = updateResult[0].id
      const newStock = new Decimal(updateResult[0].currentStock)
      const previousStock = new Decimal(updateResult[0].previousStock)
      // Synthetic shape to keep downstream code happy
      const inventory = { id: inventoryId } as { id: string }

      await tx.inventoryMovement.create({
        data: {
          inventoryId: inventory.id,
          type: MovementType.SALE,
          quantity: new Decimal(-quantity),
          previousStock,
          newStock,
          reason: `Sold ${quantity}x ${product.name}`,
          reference: orderId,
          createdBy: staffId,
          // Liga al posting durable (fase 2) — null en los callers legacy.
          postingLineId: postingLineId ?? null,
          unitCost: product.cost, // costo vigente al vender, congelado: lo suma el costo de ventas (hz:7dc9092c:D1)
        },
      })

      return {
        inventoryMethod: 'QUANTITY',
        inventoryId: inventory.id,
        quantityDeducted: quantity,
        remainingStock: newStock.toNumber(),
        previousStock: previousStock.toNumber(),
        productName: product.name,
        message: `Deducted ${quantity} unit(s) from inventory tracking`,
      }
    },
    { etiqueta: 'deductSimpleStock' },
  )

  // Cruzar a negativo es la ANOMALÍA que el dueño audita — se registra fuera
  // de la transacción (logAction es fire-and-forget y jamás puede tumbar ni
  // retrasar un cobro ya aprobado). El InventoryMovement de adentro ya guarda
  // el detalle; esto lo hace visible en la bitácora del dueño (regla
  // dual-write de ActivityLog).
  if (result.remainingStock < 0) {
    logger.warn('⚠️ [Inventario] La venta dejó el stock en NEGATIVO — señal de descuadre, la venta NO se bloquea', {
      venueId,
      productId,
      productName: result.productName,
      orderId,
      previousStock: result.previousStock,
      newStock: result.remainingStock,
      quantitySold: quantity,
    })
    void logAction({
      staffId: staffId ?? null,
      venueId,
      action: 'STOCK_WENT_NEGATIVE',
      entity: 'Inventory',
      entityId: productId,
      data: {
        productName: result.productName,
        orderId,
        previousStock: result.previousStock,
        newStock: result.remainingStock,
        quantitySold: quantity,
      },
    })
  }

  return result
}

/**
 * Deduct recipe-based inventory (for restaurants)
 * Deducts all ingredients used in the recipe
 *
 * ✅ WORLD-CLASS: Passes modifiers to support SUBSTITUTION mode
 * Variable ingredients in recipes can be substituted by modifier selections
 */
async function deductRecipeBasedInventory(
  venueId: string,
  productId: string,
  quantity: number,
  orderId: string,
  staffId?: string,
  orderModifiers?: OrderModifierForInventory[],
  postingLineId?: string,
  fence?: PostingFence,
) {
  // Use existing recipe deduction logic with modifier support
  await deductStockForRecipe(venueId, productId, quantity, orderId, staffId, orderModifiers, postingLineId, fence)

  return {
    inventoryMethod: 'RECIPE',
    message: `Deducted ingredients for ${quantity} portion(s) based on recipe`,
  }
}

/**
 * Get inventory status for a product
 * Returns different information based on inventory method
 */
export async function getProductInventoryStatus(venueId: string, productId: string) {
  // Con `venueId`, un producto de otro negocio es 404 aquí, antes de leer su receta o existencias.
  const inventoryMethod = await getProductInventoryMethod(productId, venueId)

  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: {
      recipe: {
        include: {
          lines: {
            include: {
              rawMaterial: {
                select: {
                  id: true,
                  name: true,
                  currentStock: true,
                  reorderPoint: true,
                  unit: true,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!product) {
    throw new AppError('Product not found', 404)
  }

  // No inventory tracking
  if (!inventoryMethod) {
    return {
      inventoryMethod: null,
      available: true,
      message: 'No inventory tracking',
    }
  }

  switch (inventoryMethod) {
    case 'QUANTITY': {
      // ✅ FIX: QUANTITY method should use Inventory table (per productWizard.service.ts design)
      // First, check the Inventory table (primary source for QUANTITY products)
      const inventoryRecord = await prisma.inventory.findUnique({
        where: { productId },
      })

      if (inventoryRecord) {
        const currentStock = inventoryRecord.currentStock.toNumber()
        const minimumStock = inventoryRecord.minimumStock.toNumber()
        return {
          inventoryMethod: 'QUANTITY',
          available: currentStock > 0,
          currentStock,
          reorderPoint: minimumStock,
          lowStock: currentStock <= minimumStock,
          message: `${currentStock} unit(s) in stock`,
        }
      }

      // Fallback: Check RawMaterial (legacy or externalData.rawMaterialId linkage)
      const externalData = product.externalData as any
      let rawMaterial = null

      if (externalData?.rawMaterialId) {
        rawMaterial = await prisma.rawMaterial.findUnique({
          where: { id: externalData.rawMaterialId },
        })
      }

      // Fallback: search by conventional SKU pattern
      if (!rawMaterial) {
        rawMaterial = await prisma.rawMaterial.findFirst({
          where: {
            venueId,
            sku: `PRODUCT-${productId}`,
          },
        })
      }

      return {
        inventoryMethod: 'QUANTITY',
        available: rawMaterial ? rawMaterial.currentStock.greaterThan(0) : false,
        currentStock: rawMaterial?.currentStock.toNumber() || 0,
        reorderPoint: rawMaterial?.reorderPoint.toNumber() || 0,
        lowStock: rawMaterial ? rawMaterial.currentStock.lessThanOrEqualTo(rawMaterial.reorderPoint) : false,
        message: rawMaterial ? `${rawMaterial.currentStock.toNumber()} unit(s) in stock` : 'Not tracked in inventory',
      }
    }

    case 'RECIPE': {
      if (!product.recipe) {
        return {
          inventoryMethod: 'RECIPE',
          available: true,
          message: 'Recipe not configured yet',
        }
      }

      // Calculate yield per ingredient and identify bottleneck
      const ingredientYields = product.recipe.lines
        .filter(line => !line.isOptional) // Skip optional ingredients for bottleneck calculation
        .map(line => {
          const available = line.rawMaterial.currentStock
          // Por porción (la receta guarda la tanda, D13) y en la unidad del insumo, como la venta.
          const lineUnit = line.unit
          const rmUnit = line.rawMaterial.unit
          const tanda =
            lineUnit !== rmUnit && areUnitsCompatible(lineUnit, rmUnit)
              ? convertUnit(line.quantity, lineUnit, rmUnit)
              : new Decimal(line.quantity)
          return {
            line,
            portions: piezasQueAlcanzan(available, tanda, product.recipe!.portionYield),
            available: available.toNumber(),
            required: porPorcion(tanda, product.recipe!.portionYield).toNumber(),
          }
        })
        .sort((a, b) => a.portions - b.portions)

      const bottleneck = ingredientYields[0]

      // If no mandatory ingredients, assume infinite capacity (or handling logic)
      // But typically we treat "no ingredients" as "0 capacity" or "Not configured"
      let maxPortions = bottleneck ? bottleneck.portions : 0

      // If we have no mandatory ingredients but have recipe, strictly speaking yield is undefined/0
      if (product.recipe.lines.length === 0) maxPortions = 0

      // Map existing insufficientIngredients (legacy support + specific "completely missing" list)
      // Los que no alcanzan ni para una pieza, con la MISMA cuenta (y unidad) que el cuello de botella (Codex D13 r2 #5).
      const insufficientIngredients = ingredientYields
        .filter(y => y.portions <= 0)
        .map(y => ({
          rawMaterialId: y.line.rawMaterial.id,
          name: y.line.rawMaterial.name,
          required: y.required,
          available: y.available,
          unit: y.line.rawMaterial.unit,
        }))

      return {
        inventoryMethod: 'RECIPE',
        available: maxPortions > 0,
        maxPortions,
        insufficientIngredients,
        // ✅ NEW: Explicit Limiting Factor (Bottleneck)
        limitingIngredient: bottleneck
          ? {
              rawMaterialId: bottleneck.line.rawMaterial.id,
              name: bottleneck.line.rawMaterial.name,
              required: bottleneck.required,
              available: bottleneck.available,
              unit: bottleneck.line.rawMaterial.unit,
              maxPortions: bottleneck.portions, // How many this ingredient allows
            }
          : null,
        recipeCost: product.recipe.totalCost.toNumber(),
        message: bottleneck ? `Limited by ${bottleneck.line.rawMaterial.name} (${bottleneck.portions})` : 'Recipe needs ingredients',
      }
    }

    default:
      throw new AppError(`Unknown inventory type: ${inventoryMethod}`, 500)
  }
}

/**
 * Wizard step 1: Check if product should use inventory
 * Returns recommendation based on venue type and features
 */
export async function shouldProductUseInventory(
  venueId: string,
  /**
   * Quien pregunta es superadmin de verdad (no suplantando): el candado de plan lo deja pasar (`checkFeatureAccess`), así que la
   * recomendación contesta lo mismo (na1d52b5, Codex r3 #5). El DASHBOARD decide con esta respuesta, no con un cálculo propio.
   */
  opciones: {
    quienPreguntaEsSuperadmin?: boolean
    /**
     * na1d52b5, Codex r11 #2: si quien pregunta puede GUARDAR un alta con piezas sin Premium (permiso efectivo de inventario y de alta
     * de productos, con marca blanca). Sin dato (otro llamador), como antes: habilitada.
     */
    puedeGuardarPiezasSinPremium?: boolean
    /**
     * Encargo 27fd34 (Codex r1 #2): si quien pregunta puede guardar un alta CON inventario en cualquier plan (`inventory:update` con la
     * función de marca blanca, y no en «ver como»). `false` cierra piezas y receta también con Premium. Sin dato, como antes.
     */
    puedeGuardarConInventario?: boolean
  } = {},
) {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true } })

  if (!venue) {
    throw new AppError('Venue not found', 404)
  }

  // D4 + D6 (5-nov-2026): el mismo resolver que el portero de inventario. Antes bastaba una fila `active` propia (una
  // prueba vencida o una gracia de cobranza vencida contaban) y un plan PREMIUM sin fila propia no contaba.
  const hasInventoryFeature = opciones.quienPreguntaEsSuperadmin === true || (await venueHasFeatureAccess(venueId, 'INVENTORY_TRACKING'))

  // Encargo 27fd34: con Premium pero sin permiso de escribir inventario (le quitaron `inventory:update`, «ver como»), no se ofrece
  // guardar con inventario y se dice por qué (no es el plan). `hasInventoryFeature` sigue diciendo sólo el plan.
  const sinPermisoDeEscribir = opciones.puedeGuardarConInventario === false
  return {
    hasInventoryFeature,
    // Sin permiso, el porqué es el permiso, con o sin Premium (Codex r2 #3: en Pro decía «contacta a soporte para habilitarlo»).
    recommendation: sinPermisoDeEscribir
      ? 'wizard.step2.recommendationNoAccess'
      : hasInventoryFeature
        ? 'wizard.step2.recommendationEnabled'
        : 'wizard.step2.recommendationDisabled',
    options: [
      {
        type: 'NONE' as const,
        label: 'wizard.step2.noInventory',
        description: 'wizard.step2.noInventoryDesc',
        enabled: true,
      },
      {
        type: 'QUANTITY' as const,
        label: 'wizard.step2.simpleStock',
        description: 'wizard.step2.simpleStockDesc',
        // Contar piezas por producto es de todos los planes (founder, 29-sep, «B»; tarjeta na1d52b5, 17-nov). La receta, no.
        enabled: hasInventoryFeature ? !sinPermisoDeEscribir : opciones.puedeGuardarPiezasSinPremium !== false,
      },
      {
        type: 'RECIPE' as const,
        label: 'wizard.step2.recipeBased',
        description: 'wizard.step2.recipeBasedDesc',
        enabled: hasInventoryFeature && !sinPermisoDeEscribir,
      },
    ],
  }
}

/**
 * Set inventory method for a product
 * ✅ WORLD-CLASS: Updates dedicated column (not JSON!)
 */
/** The confirmation binds both the product settings and the recipe version. */
export function recipeInventoryFingerprint(product: { id: string; updatedAt: Date; recipe: { id: string; updatedAt: Date } | null }) {
  return operationHash({
    productId: product.id,
    updatedAt: product.updatedAt.toISOString(),
    recipeId: product.recipe?.id,
    recipeUpdatedAt: product.recipe?.updatedAt.toISOString(),
  })
}

/** hz:39ee10e9:D9 · Lo que cambia además del método, para enseñarlo antes de confirmar: si con esto deja de sincronizarse con Shopify. */
export interface LoQueCambiaElMetodo {
  sueltaShopify: boolean
}

export async function setProductInventoryMethod(
  venueId: string,
  productId: string,
  inventoryMethod: InventoryMethod,
  actor?: { staffId?: string; source?: string; expectedSourceFingerprint?: string; revisar?: Revisar<LoQueCambiaElMetodo> },
) {
  // 🔴 Por negocio: el permiso se autorizó en `venueId`; un producto de otro negocio no existe.
  const product = await prisma.product.findUnique({
    where: { id: productId, venueId },
  })

  if (!product) {
    throw new AppError('Product not found', 404)
  }

  // ✅ Write to dedicated column (world-class pattern)
  await prisma.$transaction(async tx => {
    if (actor?.expectedSourceFingerprint) {
      await acquireRecipeCostGraphVenueLockV1(tx, venueId)
      await lockRecipeCostProductForUpdateV1(tx, venueId, productId)
      const live = await tx.product.findFirst({
        where: { id: productId, venueId, active: true, deletedAt: null },
        include: { recipe: { include: { _count: { select: { lines: true } } } } },
      })
      if (!live || !live.recipe || !live.recipe._count.lines)
        throw new AppError('El producto necesita una receta con ingredientes antes de activar el descuento.', 409)
      if (recipeInventoryFingerprint(live) !== actor.expectedSourceFingerprint)
        throw new AppError('El producto o la receta cambió. Solicita una nueva vista previa antes de activar el inventario.', 409)
    }
    const pareja =
      actor?.revisar &&
      (await tx.shopifyVariantLink.findUnique({
        where: { productId },
        select: { suspendedReason: true, locationLink: { select: { status: true } } },
      }))
    const updated = await tx.product.update({
      where: { id: productId, venueId },
      data: {
        trackInventory: true, // Enable tracking
        inventoryMethod, // Set method (QUANTITY | RECIPE)
      },
    })
    // Conector Shopify (B7): con el Product ya escrito (su candado) y antes de Inventory, la pareja se suspende al irse a
    // receta (bajo receta la venta no escribe Inventory: Shopify no se enteraría) y pide su cuadre al volver a cantidad.
    if (inventoryMethod === 'RECIPE') await suspenderParejaPorReceta(tx, updated)
    else await pedirCuadreAlVolverACantidad(tx, productId)
    // Si el asistente se abandona tras este paso, el producto ya es «por cantidad»: necesita su fila.
    await ensureQuantityInventoryRow(tx, updated)
    actor?.revisar?.({
      sueltaShopify: inventoryMethod === 'RECIPE' && !!pareja && !pareja.suspendedReason && pareja.locationLink.status !== 'DISCONNECTED',
    })
  })

  logAction({
    venueId: product.venueId,
    staffId: actor?.staffId,
    action: 'PRODUCT_INVENTORY_METHOD_SET',
    entity: 'Product',
    entityId: productId,
    data: { inventoryMethod, ...(actor?.source ? { source: actor.source } : {}) },
  })

  return {
    success: true,
    inventoryMethod,
    message: `Product inventory method set to ${inventoryMethod}`,
  }
}
