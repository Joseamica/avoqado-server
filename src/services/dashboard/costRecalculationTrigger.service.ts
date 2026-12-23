import prisma from '../../utils/prismaClient'
import { recalculateRecipeCost } from './recipe.service'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { calculateRecipeCostV1, RecipeCostCalculationError } from './recipe-cost-calculator'
import logger from '@/config/logger'
import { retry } from '@/utils/retry'
import { esErrorTransitorio } from '@/services/shared/erroresTransitorios'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '@/services/inventory/decimalesDelCosto'

/**
 * Cost Recalculation Trigger Service
 * Automatically recalculates recipe costs when ingredient prices change
 * This service should be called whenever a raw material's costPerUnit is updated
 */

/**
 * Trigger: Called when a raw material's costPerUnit changes
 * Recalculates all affected recipes and optionally updates pricing policies
 */
export async function onRawMaterialCostChange(
  rawMaterialId: string,
  oldCost: number,
  newCost: number,
  options?: {
    recalculateRecipes?: boolean // Default: true
    updatePricingPolicies?: boolean // Default: false (requires manual review)
    notifyManagers?: boolean // Default: true
  },
) {
  const { recalculateRecipes = true, updatePricingPolicies: _updatePricingPolicies = false, notifyManagers = true } = options || {}

  const rawMaterial = await prisma.rawMaterial.findUnique({
    where: { id: rawMaterialId },
    select: {
      id: true,
      name: true,
      venueId: true,
      costPerUnit: true,
    },
  })

  if (!rawMaterial) {
    logger.error(`Raw material ${rawMaterialId} not found`)
    return {
      success: false,
      error: 'Raw material not found',
    }
  }

  const costChange = newCost - oldCost
  const percentageChange = oldCost > 0 ? (costChange / oldCost) * 100 : 0

  logger.info(
    `🔄 Cost change detected for ${rawMaterial.name}: $${oldCost.toFixed(2)} → $${newCost.toFixed(2)} (${percentageChange > 0 ? '+' : ''}${percentageChange.toFixed(1)}%)`,
  )

  // Find all recipes using this ingredient
  const affectedRecipes = await prisma.recipe.findMany({
    where: {
      lines: {
        some: {
          rawMaterialId,
        },
      },
      product: {
        venueId: rawMaterial.venueId,
      },
    },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          price: true,
        },
      },
      lines: {
        where: {
          rawMaterialId,
        },
        select: {
          quantity: true,
        },
      },
    },
  })

  if (affectedRecipes.length === 0) {
    logger.info(`ℹ️ No recipes affected by this cost change`)
    return {
      success: true,
      affectedRecipes: 0,
      message: 'No recipes use this ingredient',
    }
  }

  logger.info(`📊 Found ${affectedRecipes.length} recipe(s) affected`)

  const results = {
    success: true,
    rawMaterialId,
    rawMaterialName: rawMaterial.name,
    costChange: {
      old: oldCost,
      new: newCost,
      difference: costChange,
      percentageChange,
    },
    affectedRecipes: [] as Array<{
      recipeId: string
      productName: string
      oldRecipeCost: number
      newRecipeCost: number
      costDifference: number
      percentageChange: number
      pricingImpact: {
        currentPrice: number
        oldMargin: number
        newMargin: number
        marginChange: number
        oldFoodCostPercentage: number
        newFoodCostPercentage: number
        needsReview: boolean
      }
    }>,
    summary: {
      totalRecipes: affectedRecipes.length,
      recalculated: 0,
      errors: 0,
      needsPriceReview: 0,
    },
  }

  // Recalculate each affected recipe
  for (const recipe of affectedRecipes) {
    try {
      const oldRecipeCost = recipe.totalCost.toNumber()

      // Recalculate recipe cost
      if (recalculateRecipes) {
        const updatedRecipe = await recalculateRecipeCost(recipe.id)
        const newRecipeCost = updatedRecipe.totalCost.toNumber()
        const recipeCostChange = newRecipeCost - oldRecipeCost
        const recipePercentageChange = oldRecipeCost > 0 ? (recipeCostChange / oldRecipeCost) * 100 : 0

        // Calculate pricing impact
        const currentPrice = recipe.product.price.toNumber()
        const oldMargin = currentPrice - oldRecipeCost
        const newMargin = currentPrice - newRecipeCost
        const marginChange = newMargin - oldMargin

        const oldFoodCostPercentage = currentPrice > 0 ? (oldRecipeCost / currentPrice) * 100 : 0
        const newFoodCostPercentage = currentPrice > 0 ? (newRecipeCost / currentPrice) * 100 : 0

        // Flag for review if food cost % exceeds thresholds
        const needsReview = newFoodCostPercentage > 35 || Math.abs(newFoodCostPercentage - oldFoodCostPercentage) > 5

        results.affectedRecipes.push({
          recipeId: recipe.id,
          productName: recipe.product.name,
          oldRecipeCost,
          newRecipeCost,
          costDifference: recipeCostChange,
          percentageChange: recipePercentageChange,
          pricingImpact: {
            currentPrice,
            oldMargin,
            newMargin,
            marginChange,
            oldFoodCostPercentage,
            newFoodCostPercentage,
            needsReview,
          },
        })

        results.summary.recalculated++
        if (needsReview) results.summary.needsPriceReview++

        logger.info(
          `  ✅ ${recipe.product.name}: $${oldRecipeCost.toFixed(2)} → $${newRecipeCost.toFixed(2)} (Food cost: ${oldFoodCostPercentage.toFixed(1)}% → ${newFoodCostPercentage.toFixed(1)}%)`,
        )
      }
    } catch (error) {
      logger.error(`  ❌ Error recalculating recipe ${recipe.id}:`, error)
      results.summary.errors++
    }
  }

  // TODO: Send notification to managers if enabled
  if (notifyManagers && results.summary.needsPriceReview > 0) {
    logger.info(`📧 TODO: Send notification to managers - ${results.summary.needsPriceReview} product(s) need price review`)
  }

  return results
}

/**
 * Bulk trigger: Called when multiple raw materials are updated
 * (e.g., after receiving a purchase order)
 */
export async function onBulkRawMaterialCostChange(
  updates: Array<{
    rawMaterialId: string
    oldCost: number
    newCost: number
  }>,
) {
  const results = []

  for (const update of updates) {
    const result = await onRawMaterialCostChange(update.rawMaterialId, update.oldCost, update.newCost, {
      recalculateRecipes: true,
      updatePricingPolicies: false,
      notifyManagers: false, // Will send single notification at the end
    })
    results.push(result)
  }

  const summary = {
    totalRawMaterialsUpdated: updates.length,
    totalRecipesAffected: results.reduce((sum, r) => {
      if ('affectedRecipes' in r && Array.isArray(r.affectedRecipes)) {
        return sum + r.affectedRecipes.length
      }
      return sum
    }, 0),
    totalRecipesRecalculated: results.reduce((sum, r) => {
      if ('summary' in r && r.summary) {
        return sum + r.summary.recalculated
      }
      return sum
    }, 0),
    totalNeedingPriceReview: results.reduce((sum, r) => {
      if ('summary' in r && r.summary) {
        return sum + r.summary.needsPriceReview
      }
      return sum
    }, 0),
    errors: results.reduce((sum, r) => {
      if ('summary' in r && r.summary) {
        return sum + r.summary.errors
      }
      return sum
    }, 0),
  }

  logger.info(`\n📊 Bulk Cost Update Summary:`)
  logger.info(`   - Raw materials updated: ${summary.totalRawMaterialsUpdated}`)
  logger.info(`   - Recipes affected: ${summary.totalRecipesAffected}`)
  logger.info(`   - Recipes recalculated: ${summary.totalRecipesRecalculated}`)
  logger.info(`   - Products needing price review: ${summary.totalNeedingPriceReview}`)

  return {
    success: true,
    summary,
    details: results,
  }
}

/**
 * Preview cost change impact WITHOUT applying changes
 * Useful for "what-if" analysis before updating costs
 */
export async function previewCostChange(rawMaterialId: string, proposedNewCost: number) {
  // WHY (D17, Codex r2/r3): the header and the recipe rows must come from ONE snapshot. Two separate
  // reads let a cost or unit edit (transfer, inventory edit) land in between and mix an old price with a
  // new unit (−$3,995) or flip the impact's sign. REPEATABLE READ is read-only here and short.
  const { rawMaterial, affectedRecipes } = await prisma.$transaction(
    async tx => {
      const rawMaterial = await tx.rawMaterial.findUnique({
        where: { id: rawMaterialId },
        select: {
          id: true,
          name: true,
          unit: true,
          costPerUnit: true,
        },
      })

      if (!rawMaterial) {
        throw new Error('Raw material not found')
      }

      // Find affected recipes with ALL their lines and each line's raw material, so the
      // preview can run the canonical calculator (hz:ddfcd1d0:D17).
      const affectedRecipes = await tx.recipe.findMany({
        where: {
          lines: {
            some: {
              rawMaterialId,
            },
          },
        },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              price: true,
            },
          },
          lines: {
            select: {
              id: true,
              rawMaterialId: true,
              quantity: true,
              unit: true,
              rawMaterial: { select: { unit: true, costPerUnit: true } },
            },
          },
        },
      })

      return { rawMaterial, affectedRecipes }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

  // WHY (D17, Codex r2): RawMaterial.costPerUnit keeps DECIMALES_DEL_COSTO_POR_UNIDAD decimals (8 since hz:ca369b5a:D1). A
  // proposal with more decimals would be rounded when saved, so the preview uses that same stored value (HALF_UP, like
  // recipe costs) to never show an increase that saving would not produce.
  const proposedCostDecimal = new Decimal(proposedNewCost.toString()).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD, Decimal.ROUND_HALF_UP)
  const proposedStoredCost = proposedCostDecimal.toNumber()
  const currentCost = rawMaterial.costPerUnit.toNumber()
  const costChange = proposedStoredCost - currentCost
  const percentageChange = currentCost > 0 ? (costChange / currentCost) * 100 : 0

  const preview = affectedRecipes.map(recipe => {
    // WHY (hz:ddfcd1d0:D17): the preview used to add «batch quantity × cost change» to the STORED
    // Recipe.totalCost. That stored value is per portion when written by recipe.service, but it can be
    // per batch (seed, the pre-8efa691da recalculation) or stale (an inter-venue transfer changes
    // costPerUnit without recalculating). With a yield > 1 the impact, new cost and food-cost % came out
    // N times too high. Both readings now come from calculateRecipeCostV1, the same per-portion truth
    // recipe.service stores, so they are comparable and do not depend on the stored value.
    // WHY (D17, Codex r2): a legacy line stored in 0 costs $0 but makes the calculator refuse the whole
    // recipe; dropping it is exact and keeps the preview off the (possibly stale) stored cost.
    const costableLines = recipe.lines.filter(line => line.quantity.gt(0))
    const linesWithCurrentCost = costableLines.map(line => ({
      id: line.id,
      quantity: line.quantity,
      unit: line.unit,
      rawMaterial: { unit: line.rawMaterial.unit, costPerUnit: line.rawMaterial.costPerUnit },
    }))
    const linesWithProposedCost = costableLines.map(line => ({
      id: line.id,
      quantity: line.quantity,
      unit: line.unit,
      rawMaterial: {
        unit: line.rawMaterial.unit,
        costPerUnit: line.rawMaterialId === rawMaterialId ? proposedCostDecimal : line.rawMaterial.costPerUnit,
      },
    }))

    let currentRecipeCost: number
    let estimatedNewRecipeCost: number
    try {
      currentRecipeCost = calculateRecipeCostV1({
        portionYield: recipe.portionYield,
        lines: linesWithCurrentCost,
      }).costPerPortion.toNumber()
      estimatedNewRecipeCost = calculateRecipeCostV1({
        portionYield: recipe.portionYield,
        lines: linesWithProposedCost,
      }).costPerPortion.toNumber()
    } catch (error) {
      if (!(error instanceof RecipeCostCalculationError)) throw error
      // A recipe the calculator cannot cost (legacy yield 0, negative cost, incompatible unit) keeps the
      // stored cost and only adds this ingredient's per-portion change, so one broken recipe never
      // hides the preview of the others.
      logger.warn(`previewCostChange: recipe ${recipe.id} cannot be recalculated (${error.code}); using stored cost`)
      const portionYield = Number.isSafeInteger(recipe.portionYield) && recipe.portionYield > 0 ? recipe.portionYield : 1
      const ingredientQuantity = recipe.lines
        .filter(line => line.rawMaterialId === rawMaterialId)
        .reduce((sum, line) => {
          if (line.unit === rawMaterial.unit) return sum + line.quantity.toNumber()
          if (!areUnitsCompatible(line.unit, rawMaterial.unit)) return sum
          return sum + convertUnit(line.quantity, line.unit, rawMaterial.unit).toNumber()
        }, 0)
      currentRecipeCost = recipe.totalCost.toNumber()
      estimatedNewRecipeCost = currentRecipeCost + (ingredientQuantity * costChange) / portionYield
    }
    const ingredientCostImpact = estimatedNewRecipeCost - currentRecipeCost

    const currentPrice = recipe.product.price.toNumber()
    const currentFoodCostPercentage = currentPrice > 0 ? (currentRecipeCost / currentPrice) * 100 : 0
    const estimatedNewFoodCostPercentage = currentPrice > 0 ? (estimatedNewRecipeCost / currentPrice) * 100 : 0

    return {
      productId: recipe.product.id,
      productName: recipe.product.name,
      currentRecipeCost,
      estimatedNewRecipeCost,
      costImpact: ingredientCostImpact,
      currentPrice,
      currentFoodCostPercentage,
      estimatedNewFoodCostPercentage,
      recommendation: estimatedNewFoodCostPercentage > 40 ? 'INCREASE_PRICE' : estimatedNewFoodCostPercentage > 35 ? 'REVIEW_PRICE' : 'OK',
    }
  })

  return {
    rawMaterial: {
      id: rawMaterial.id,
      name: rawMaterial.name,
      // WHY (D17, Codex r4): the request carries only a number; saying which unit the preview read it in
      // (the unit of the same snapshot as the rows) makes the answer unambiguous for any caller.
      unit: rawMaterial.unit,
      currentCost,
      proposedNewCost: proposedStoredCost,
      costChange,
      percentageChange,
    },
    affectedRecipes: preview,
    summary: {
      totalRecipes: preview.length,
      needPriceIncrease: preview.filter(p => p.recommendation === 'INCREASE_PRICE').length,
      needPriceReview: preview.filter(p => p.recommendation === 'REVIEW_PRICE').length,
      ok: preview.filter(p => p.recommendation === 'OK').length,
    },
  }
}

const RECETAS_POR_PAGINA = 200

/**
 * Recalcula el costo guardado (`Recipe.totalCost`) de las recetas del negocio que usan alguno de esos insumos (hz:a66e7173:D10).
 * Lo llaman la compra recibida y el traslado DESPUÉS de su commit, como la bitácora: dentro, los candados de las recetas
 * irían después del insumo, al revés que editar un insumo en el panel. Cada receta usa `recalculateRecipeCost`, con sus propios
 * candados. Lo ya vendido no se toca. Una receta que falla se registra y no frena a las demás.
 */
/**
 * Un fallo pasajero (bloqueo mutuo, serialización, conexión) no deja la receta con el costo viejo: 2 reintentos con espera
 * (Codex r3 #10). Un error permanente (renglón inválido, 422) no se reintenta: retrasaría a las recetas sanas (Codex r4 #3).
 */
const conReintentos = <T>(hacer: () => Promise<T>, context: string) =>
  retry(hacer, { retries: 2, initialDelay: 300, context, shouldRetry: esErrorTransitorio })

export async function recalcularRecetasDeInsumos(venueId: string, rawMaterialIds: readonly string[]): Promise<void> {
  const ids = [...new Set(rawMaterialIds)]
  if (ids.length === 0) return
  let cursor: string | undefined
  do {
    const desde = cursor
    const pagina = await conReintentos(
      () =>
        prisma.recipe.findMany({
          where: { product: { venueId }, lines: { some: { rawMaterialId: { in: ids } } } },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: RECETAS_POR_PAGINA,
          ...(desde ? { cursor: { id: desde }, skip: 1 } : {}),
        }),
      'recetas.paginaTrasEntrada',
    )
    for (const { id } of pagina) {
      try {
        await conReintentos(() => recalculateRecipeCost(id), 'recetas.recalcularTrasEntrada')
      } catch (error) {
        logger.error(`No se pudo recalcular el costo de la receta ${id} tras una entrada de insumos`, { venueId, error })
      }
    }
    cursor = pagina.length === RECETAS_POR_PAGINA ? pagina[pagina.length - 1].id : undefined
  } while (cursor)
}

/** Igual, sin esperar y sin lanzar nunca: quien llama ya confirmó su entrada y no debe fallar por esto. */
export function recalcularRecetasDeInsumosSinEsperar(venueId: string, rawMaterialIds: readonly string[]): void {
  recalcularRecetasDeInsumos(venueId, rawMaterialIds).catch(error =>
    logger.error('No se pudieron recalcular las recetas tras una entrada de insumos', { venueId, error }),
  )
}
