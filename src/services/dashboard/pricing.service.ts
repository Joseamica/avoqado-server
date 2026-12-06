import { PricingPolicy, PricingStrategy } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import AppError from '../../errors/AppError'
import { CreatePricingPolicyDto, UpdatePricingPolicyDto } from '../../schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import { logAction } from './activity-log.service'
import { SELECT_RECETA_PARA_COSTO, SELECT_RESTA_RECETA, costoDelProducto, usaReceta } from '../inventory/restaReceta'

/**
 * Get pricing policy for a product
 */
export async function getPricingPolicy(venueId: string, productId: string) {
  const policy = await prisma.pricingPolicy.findUnique({
    where: { productId },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          price: true,
          venueId: true,
        },
      },
    },
  })

  if (policy && policy.product.venueId !== venueId) {
    throw new AppError('Pricing policy not found', 404)
  }

  return policy
}

/**
 * Calculate suggested price based on strategy
 */
function calculateSuggestedPrice(
  recipeCost: Decimal,
  strategy: PricingStrategy,
  targetFoodCostPercentage?: Decimal | null,
  targetMarkupPercentage?: Decimal | null,
): Decimal {
  if (strategy === PricingStrategy.MANUAL) {
    return new Decimal(0) // No auto-calculation
  }

  if (strategy === PricingStrategy.AUTO_TARGET_MARGIN) {
    if (!targetFoodCostPercentage) {
      throw new AppError('Target food cost percentage is required for AUTO_TARGET_MARGIN strategy', 400)
    }
    // Price = Cost / (Target Food Cost %)
    // Example: Cost = $5, Target = 30% → Price = $5 / 0.30 = $16.67
    const targetDecimal = targetFoodCostPercentage.div(100)
    return recipeCost.div(targetDecimal)
  }

  if (strategy === PricingStrategy.AUTO_MARKUP) {
    if (!targetMarkupPercentage) {
      throw new AppError('Target markup percentage is required for AUTO_MARKUP strategy', 400)
    }
    // Price = Cost × (1 + Markup %)
    // Example: Cost = $5, Markup = 50% → Price = $5 × 1.50 = $7.50
    const markupDecimal = targetMarkupPercentage.div(100).add(1)
    return recipeCost.mul(markupDecimal)
  }

  return new Decimal(0)
}

/**
 * Calculate food cost percentage
 */
function calculateFoodCostPercentage(recipeCost: Decimal, salePrice: Decimal): Decimal {
  if (salePrice.equals(0)) return new Decimal(0)
  // Food Cost % = (Cost / Price) × 100
  return recipeCost.div(salePrice).mul(100)
}

/**
 * Create a pricing policy for a product
 */
export async function createPricingPolicy(venueId: string, productId: string, data: CreatePricingPolicyDto): Promise<PricingPolicy> {
  // Verify product exists and belongs to venue
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      venueId,
    },
    include: {
      recipe: SELECT_RECETA_PARA_COSTO,
    },
  })

  if (!product) {
    throw new AppError(`Product with ID ${productId} not found in venue ${venueId}`, 404)
  }

  if (!product.recipe) {
    throw new AppError(`Product ${product.name} does not have a recipe. Create a recipe first.`, 400)
  }
  // hz:ddfcd1d0:D4: una receta dormida (por pieza sin la casilla) no fija el precio.
  if (!usaReceta(product)) {
    throw new AppError(`Este producto no se costea por su receta (es por pieza sin «restar su receta»): su margen usa su costo.`, 400)
  }

  // Check if policy already exists
  const existingPolicy = await prisma.pricingPolicy.findUnique({
    where: { productId },
  })

  if (existingPolicy) {
    throw new AppError(`Pricing policy already exists for product ${product.name}`, 400)
  }

  const recipeCost = product.recipe.totalCost
  const suggestedPrice = calculateSuggestedPrice(
    recipeCost,
    data.pricingStrategy,
    data.targetFoodCostPercentage ? new Decimal(data.targetFoodCostPercentage) : null,
    data.targetMarkupPercentage ? new Decimal(data.targetMarkupPercentage) : null,
  )

  const currentPrice = product.price
  const foodCostPercentage = calculateFoodCostPercentage(recipeCost, currentPrice)

  const policy = await prisma.pricingPolicy.create({
    data: {
      venueId,
      productId,
      pricingStrategy: data.pricingStrategy,
      targetFoodCostPercentage: data.targetFoodCostPercentage,
      targetMarkupPercentage: data.targetMarkupPercentage,
      calculatedCost: recipeCost,
      suggestedPrice: data.pricingStrategy !== PricingStrategy.MANUAL ? suggestedPrice : null,
      minimumPrice: data.minimumPrice,
      currentPrice,
      foodCostPercentage,
    },
    include: {
      product: true,
    },
  })

  logAction({
    venueId,
    action: 'PRICING_POLICY_CREATED',
    entity: 'PricingPolicy',
    entityId: policy.id,
  })

  return policy as any
}

/**
 * Update a pricing policy
 */
export async function updatePricingPolicy(venueId: string, productId: string, data: UpdatePricingPolicyDto): Promise<PricingPolicy> {
  const existingPolicy = await prisma.pricingPolicy.findUnique({
    where: { productId },
    include: {
      product: {
        include: {
          recipe: SELECT_RECETA_PARA_COSTO,
        },
      },
    },
  })

  if (!existingPolicy || existingPolicy.product.venueId !== venueId) {
    throw new AppError(`Pricing policy not found for product ${productId}`, 404)
  }

  if (!existingPolicy.product.recipe) {
    throw new AppError(`Product does not have a recipe`, 400)
  }
  if (!usaReceta(existingPolicy.product)) {
    throw new AppError(`Este producto no se costea por su receta (es por pieza sin «restar su receta»): su margen usa su costo.`, 400)
  }

  const recipeCost = existingPolicy.product.recipe.totalCost
  const strategy = data.pricingStrategy || existingPolicy.pricingStrategy

  let suggestedPrice = existingPolicy.suggestedPrice

  if (data.pricingStrategy || data.targetFoodCostPercentage !== undefined || data.targetMarkupPercentage !== undefined) {
    suggestedPrice = calculateSuggestedPrice(
      recipeCost,
      strategy,
      data.targetFoodCostPercentage !== undefined
        ? data.targetFoodCostPercentage
          ? new Decimal(data.targetFoodCostPercentage)
          : null
        : existingPolicy.targetFoodCostPercentage,
      data.targetMarkupPercentage !== undefined
        ? data.targetMarkupPercentage
          ? new Decimal(data.targetMarkupPercentage)
          : null
        : existingPolicy.targetMarkupPercentage,
    )
  }

  const currentPrice = data.currentPrice !== undefined ? new Decimal(data.currentPrice) : existingPolicy.currentPrice
  const foodCostPercentage = calculateFoodCostPercentage(recipeCost, currentPrice)

  const policy = await prisma.pricingPolicy.update({
    where: { id: existingPolicy.id },
    data: {
      pricingStrategy: data.pricingStrategy,
      targetFoodCostPercentage: data.targetFoodCostPercentage,
      targetMarkupPercentage: data.targetMarkupPercentage,
      calculatedCost: recipeCost,
      suggestedPrice: strategy !== PricingStrategy.MANUAL ? suggestedPrice : null,
      minimumPrice: data.minimumPrice,
      currentPrice,
      foodCostPercentage,
      lastReviewedAt: new Date(),
    },
    include: {
      product: true,
    },
  })

  logAction({
    venueId,
    action: 'PRICING_POLICY_UPDATED',
    entity: 'PricingPolicy',
    entityId: policy.id,
  })

  return policy as any
}

/**
 * Calculate suggested price for a product (preview without saving)
 */
export async function calculatePrice(venueId: string, productId: string) {
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      venueId,
    },
    include: {
      recipe: SELECT_RECETA_PARA_COSTO,
      pricingPolicy: true,
    },
  })

  if (!product) {
    throw new AppError(`Product not found`, 404)
  }

  if (!product.recipe) {
    throw new AppError(`Product ${product.name} does not have a recipe`, 400)
  }
  if (!usaReceta(product)) {
    throw new AppError(`Este producto no se costea por su receta (es por pieza sin «restar su receta»): su margen usa su costo.`, 400)
  }

  if (!product.pricingPolicy) {
    throw new AppError(`Product ${product.name} does not have a pricing policy`, 400)
  }

  const policy = product.pricingPolicy
  const recipeCost = product.recipe.totalCost

  const suggestedPrice = calculateSuggestedPrice(
    recipeCost,
    policy.pricingStrategy,
    policy.targetFoodCostPercentage,
    policy.targetMarkupPercentage,
  )

  const currentPrice = product.price
  const currentFoodCostPercentage = calculateFoodCostPercentage(recipeCost, currentPrice)
  const suggestedFoodCostPercentage = calculateFoodCostPercentage(recipeCost, suggestedPrice)

  // Calculate markup
  const currentMarkup = currentPrice.minus(recipeCost).div(recipeCost).mul(100)
  const suggestedMarkup = suggestedPrice.minus(recipeCost).div(recipeCost).mul(100)

  // Calculate contribution (profit per unit)
  const currentContribution = currentPrice.minus(recipeCost)
  const suggestedContribution = suggestedPrice.minus(recipeCost)

  return {
    productId: product.id,
    productName: product.name,
    recipeCost: recipeCost.toNumber(),
    currentPrice: currentPrice.toNumber(),
    suggestedPrice: suggestedPrice.toNumber(),
    minimumPrice: policy.minimumPrice?.toNumber() || null,
    pricingStrategy: policy.pricingStrategy,
    targetFoodCostPercentage: policy.targetFoodCostPercentage?.toNumber() || null,
    targetMarkupPercentage: policy.targetMarkupPercentage?.toNumber() || null,
    currentMetrics: {
      foodCostPercentage: currentFoodCostPercentage.toNumber(),
      markupPercentage: currentMarkup.toNumber(),
      contribution: currentContribution.toNumber(),
    },
    suggestedMetrics: {
      foodCostPercentage: suggestedFoodCostPercentage.toNumber(),
      markupPercentage: suggestedMarkup.toNumber(),
      contribution: suggestedContribution.toNumber(),
    },
    recommendation: suggestedPrice.greaterThan(currentPrice) ? 'INCREASE' : suggestedPrice.lessThan(currentPrice) ? 'DECREASE' : 'MAINTAIN',
    priceChange: suggestedPrice.minus(currentPrice).toNumber(),
    priceChangePercentage: suggestedPrice.minus(currentPrice).div(currentPrice).mul(100).toNumber(),
  }
}

/**
 * Apply suggested price to product
 */
export async function applySuggestedPrice(venueId: string, productId: string, staffId?: string) {
  const calculation = await calculatePrice(venueId, productId)

  if (calculation.minimumPrice && calculation.suggestedPrice < calculation.minimumPrice) {
    throw new AppError(`Suggested price ${calculation.suggestedPrice} is below minimum price ${calculation.minimumPrice}`, 400)
  }

  // Update product price and pricing policy
  await prisma.$transaction([
    prisma.product.update({
      where: { id: productId },
      data: { price: calculation.suggestedPrice },
    }),
    prisma.pricingPolicy.update({
      where: { productId },
      data: {
        currentPrice: calculation.suggestedPrice,
        foodCostPercentage: calculation.suggestedMetrics.foodCostPercentage,
        lastReviewedAt: new Date(),
        lastUpdatedBy: staffId,
      },
    }),
  ])

  return calculation
}

/**
 * Get all products with pricing analysis
 */
export async function getPricingAnalysis(venueId: string, options?: { categoryId?: string }) {
  const products = await prisma.product.findMany({
    where: {
      venueId,
      ...(options?.categoryId && { categoryId: options.categoryId }),
    },
    include: {
      recipe: SELECT_RECETA_PARA_COSTO,
      pricingPolicy: true,
      category: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  })

  return products.map(product => {
    if (!product.recipe || !usaReceta(product) || !product.pricingPolicy) {
      return {
        productId: product.id,
        productName: product.name,
        categoryName: product.category.name,
        hasRecipe: !!product.recipe,
        hasPricingPolicy: !!product.pricingPolicy,
        currentPrice: product.price.toNumber(),
      }
    }

    const recipeCost = product.recipe.totalCost
    const currentPrice = product.price
    const foodCostPercentage = calculateFoodCostPercentage(recipeCost, currentPrice)
    const markup = currentPrice.minus(recipeCost).div(recipeCost).mul(100)
    const contribution = currentPrice.minus(recipeCost)

    return {
      productId: product.id,
      productName: product.name,
      categoryName: product.category.name,
      hasRecipe: true,
      hasPricingPolicy: true,
      currentPrice: currentPrice.toNumber(),
      recipeCost: recipeCost.toNumber(),
      foodCostPercentage: foodCostPercentage.toNumber(),
      markupPercentage: markup.toNumber(),
      contribution: contribution.toNumber(),
      pricingStrategy: product.pricingPolicy.pricingStrategy,
      targetFoodCostPercentage: product.pricingPolicy.targetFoodCostPercentage?.toNumber() || null,
      isUnderTarget:
        product.pricingPolicy.targetFoodCostPercentage && foodCostPercentage.greaterThan(product.pricingPolicy.targetFoodCostPercentage),
      profitabilityStatus: foodCostPercentage.lessThan(20)
        ? 'EXCELLENT'
        : foodCostPercentage.lessThan(30)
          ? 'GOOD'
          : foodCostPercentage.lessThan(40)
            ? 'ACCEPTABLE'
            : 'POOR',
    }
  })
}

// ─── Unified Profitability (Recetas + Inventario unitario) ────────────────

export type ProfitabilityType = 'RECIPE' | 'QUANTITY'
export type ProfitabilityStatus = 'EXCELLENT' | 'HEALTHY' | 'ACCEPTABLE' | 'POOR' | 'UNDEFINED'

export interface ProfitabilityRow {
  productId: string
  name: string
  category: string | null
  categoryId: string | null
  type: ProfitabilityType
  price: number
  cost: number | null
  costPct: number | null
  marginAmount: number | null
  marginPct: number | null
  status: ProfitabilityStatus
  strategy: PricingStrategy | 'NONE'
  hasPolicy: boolean
  // v2: cost drift detection requires audit of cost vs price update timestamps
  costDrift: boolean
  costLastUpdatedAt: string | null
  priceLastUpdatedAt: string | null
}

function classify(marginPct: number | null): ProfitabilityStatus {
  if (marginPct === null) return 'UNDEFINED'
  if (marginPct >= 0.65) return 'EXCELLENT'
  if (marginPct >= 0.5) return 'HEALTHY'
  if (marginPct >= 0.35) return 'ACCEPTABLE'
  return 'POOR'
}

/**
 * Unified profitability view across BOTH recipe-costed products and
 * quantity-tracked products that have a wholesale `cost` set.
 *
 * Returns one row per product. Cost is recipe.totalCost when a recipe exists,
 * otherwise Product.cost. Margin/status null when no cost is available.
 */
export async function getProfitability(
  venueId: string,
  options?: { categoryId?: string; includeInactive?: boolean },
): Promise<ProfitabilityRow[]> {
  const products = await prisma.product.findMany({
    where: {
      venueId,
      deletedAt: null,
      ...(options?.categoryId && { categoryId: options.categoryId }),
      ...(!options?.includeInactive && { active: true }),
      OR: [{ recipe: { isNot: null } }, { inventoryMethod: 'QUANTITY' }],
    },
    select: {
      id: true,
      name: true,
      price: true,
      cost: true,
      categoryId: true,
      updatedAt: true,
      ...SELECT_RESTA_RECETA,
      recipe: { select: { totalCost: true, updatedAt: true, lines: SELECT_RECETA_PARA_COSTO.select.lines } },
      pricingPolicy: { select: { pricingStrategy: true } },
      category: { select: { name: true } },
    },
  })

  return products.map(p => {
    // hz:ddfcd1d0:D4: una receta dormida (por pieza sin «restar su receta») no costea; con la casilla, sí.
    const isRecipe = usaReceta(p)
    const type: ProfitabilityType = isRecipe ? 'RECIPE' : 'QUANTITY'
    const costDecimal: Decimal | null = costoDelProducto(p)

    const price = p.price.toNumber()
    const cost = costDecimal?.toNumber() ?? null
    const hasUsableCost = cost !== null && cost > 0 && price > 0
    const marginAmount = hasUsableCost ? price - cost! : null
    const marginPct = hasUsableCost ? (price - cost!) / price : null
    const costPct = hasUsableCost ? cost! / price : null

    return {
      productId: p.id,
      name: p.name,
      category: p.category?.name ?? null,
      categoryId: p.categoryId,
      type,
      price,
      cost,
      costPct,
      marginAmount,
      marginPct,
      status: classify(marginPct),
      strategy: p.pricingPolicy?.pricingStrategy ?? 'NONE',
      hasPolicy: !!p.pricingPolicy,
      costDrift: false,
      costLastUpdatedAt: null,
      priceLastUpdatedAt: null,
    }
  })
}
