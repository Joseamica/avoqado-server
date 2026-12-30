import { committedAndPendingCommissionProgress } from './commission-utils'
/**
 * Commission Tier Service
 *
 * CRUD operations for commission tiers.
 * Tiers allow progressive commission rates based on performance.
 *
 * Key Business Rules:
 * - Tiers belong to a config and have levels (1, 2, 3...)
 * - Threshold type can be BY_QUANTITY or BY_AMOUNT
 * - Period defines when tiers reset (DAILY, WEEKLY, MONTHLY, etc.)
 * - Higher tier levels have higher rates
 */

import prisma from '../../../utils/prismaClient'
import logger from '../../../config/logger'
import { Prisma, TierType, TierPeriod, CommissionCalcType, ThresholdType } from '@prisma/client'
import { BadRequestError, NotFoundError } from '../../../errors/AppError'
import { validateRate, getPeriodDateRange, decimalToNumber, getVenueTimezone, CommissionConfigWithRelations } from './commission-utils'
import { medidaDeLosNiveles } from './nivelesDelEsquema'
import { logAction } from '../activity-log.service'
import { getStaffSalesGoalPolicy } from './sales-goal.service'
import { getVenueMonthlyGoalPolicy } from './goal-resolution.service'
import { getContext } from '@/observability/executionContext'

// ============================================
// Type Definitions
// ============================================

export interface CreateCommissionTierInput {
  tierLevel: number
  name: string
  tierType?: TierType
  minThreshold: number
  maxThreshold?: number | null
  // FIXED (default) = use the numeric threshold. STAFF_GOAL = resolve the
  // boundary to the staff member's active sales goal at calculation time.
  minThresholdType?: ThresholdType
  maxThresholdType?: ThresholdType
  rate: number // As decimal, e.g., 0.05 for 5%
  period?: TierPeriod
}

export interface UpdateCommissionTierInput {
  name?: string
  tierType?: TierType
  minThreshold?: number
  maxThreshold?: number | null
  minThresholdType?: ThresholdType
  maxThresholdType?: ThresholdType
  rate?: number
  period?: TierPeriod
  active?: boolean
}

export interface StaffTierProgress {
  staffId: string
  currentValue: number // Current period sales/quantity
  currentTier: number | null
  nextTier: number | null
  progressToNext: number // 0-1 percentage to next tier
  tiers: Array<{
    level: number
    name: string
    minThreshold: number
    rate: number
    achieved: boolean
  }>
}

// ============================================
// Read Operations
// ============================================

/**
 * Get all tiers for a commission config
 */
export async function getTiersForConfig(configId: string, venueId: string, includeInactive: boolean = false): Promise<any[]> {
  // Verify config belongs to venue
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, venueId, deletedAt: null },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  const where: Prisma.CommissionTierWhereInput = { configId }
  if (!includeInactive) {
    where.active = true
  }

  return prisma.commissionTier.findMany({
    where,
    orderBy: { tierLevel: 'asc' },
  })
}

/**
 * Get a single tier by ID
 */
export async function getTierById(tierId: string, venueId: string): Promise<any> {
  const tier = await prisma.commissionTier.findFirst({
    where: {
      id: tierId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
    include: {
      config: {
        select: {
          id: true,
          name: true,
          calcType: true,
        },
      },
    },
  })

  if (!tier) {
    throw new NotFoundError(`Commission tier ${tierId} not found`)
  }

  return tier
}

// ============================================
// Create Operations
// ============================================

/**
 * Todos los niveles de una regla se miden igual (`medidaDeLosNiveles`), así que el cambio de uno llega a todos. Con la regla tomada: quien
 * agrega un nivel mientras otro cambia el periodo espera y lee el nuevo.
 */
function conSusNiveles<T>(
  configId: string,
  escribir: (tx: Prisma.TransactionClient, hermano: { tierType: TierType; tierPeriod: TierPeriod } | null) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "CommissionConfig" WHERE id = ${configId} FOR UPDATE`)
    const hermano = await tx.commissionTier.findFirst({
      where: { configId, active: true },
      orderBy: { tierLevel: 'asc' },
      select: { tierType: true, tierPeriod: true },
    })
    return escribir(tx, hermano)
  })
}

/**
 * Create a new commission tier
 */
export async function createCommissionTier(configId: string, venueId: string, data: CreateCommissionTierInput): Promise<any> {
  // Verify config belongs to venue and is TIERED type
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, venueId, deletedAt: null },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  if (config.calcType !== CommissionCalcType.TIERED) {
    throw new BadRequestError('Can only add tiers to configs with calcType TIERED')
  }

  // Validate rate
  validateRate(data.rate, 'La tasa de un nivel')

  // Validate thresholds
  if (data.maxThreshold !== undefined && data.maxThreshold !== null) {
    if (data.minThreshold >= data.maxThreshold) {
      throw new BadRequestError('minThreshold must be less than maxThreshold')
    }
  }

  // Check tier level doesn't already exist
  const existingTier = await prisma.commissionTier.findFirst({
    where: {
      configId,
      tierLevel: data.tierLevel,
      active: true,
    },
  })

  if (existingTier) {
    throw new BadRequestError(`El nivel ${data.tierLevel} ya existe para esta configuración`)
  }

  // Check for overlapping thresholds
  const overlapping = await checkTierOverlap(configId, data.minThreshold, data.maxThreshold ?? null)
  if (overlapping) {
    throw new BadRequestError(
      `El rango se sobrepone con el nivel "${overlapping.tierName}" ($${overlapping.minThreshold} - $${overlapping.maxThreshold ?? '∞'})`,
    )
  }

  const tier = await conSusNiveles(configId, async (tx, hermano) => {
    const medida = medidaDeLosNiveles([data], hermano)
    await tx.commissionTier.updateMany({ where: { configId }, data: medida })
    return tx.commissionTier.create({
      data: {
        configId,
        tierLevel: data.tierLevel,
        tierName: data.name,
        minThreshold: data.minThreshold,
        maxThreshold: data.maxThreshold,
        minThresholdType: data.minThresholdType ?? ThresholdType.FIXED,
        maxThresholdType: data.maxThresholdType ?? ThresholdType.FIXED,
        rate: data.rate,
        ...medida,
      },
    })
  })

  logger.info('Commission tier created', {
    tierId: tier.id,
    configId,
    tierLevel: data.tierLevel,
    rate: data.rate,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_TIER_CREATED',
    entity: 'CommissionTier',
    entityId: tier.id,
    data: { name: data.name, tierLevel: data.tierLevel, rate: data.rate },
  })

  return tier
}

/**
 * Create multiple tiers at once (batch)
 */
export async function createTiersBatch(configId: string, venueId: string, tiers: CreateCommissionTierInput[]): Promise<any[]> {
  // Verify config belongs to venue and is TIERED type
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, venueId, deletedAt: null },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  if (config.calcType !== CommissionCalcType.TIERED) {
    throw new BadRequestError('Can only add tiers to configs with calcType TIERED')
  }

  // Validate all tiers
  const tierLevels = new Set<number>()
  for (const tier of tiers) {
    validateRate(tier.rate, 'La tasa de un nivel')

    if (tierLevels.has(tier.tierLevel)) {
      throw new BadRequestError(`Duplicate tier level: ${tier.tierLevel}`)
    }
    tierLevels.add(tier.tierLevel)
  }

  // Sort by tier level for threshold validation
  const sortedTiers = [...tiers].sort((a, b) => a.tierLevel - b.tierLevel)

  // Validate thresholds don't overlap
  for (let i = 0; i < sortedTiers.length - 1; i++) {
    const current = sortedTiers[i]
    const next = sortedTiers[i + 1]

    const currentMax = current.maxThreshold ?? Infinity
    if (currentMax > next.minThreshold) {
      throw new BadRequestError(
        `El límite máximo del nivel ${current.tierLevel} ($${currentMax}) se sobrepone con el mínimo del nivel ${next.tierLevel} ($${next.minThreshold})`,
      )
    }
  }

  // Create all tiers in transaction
  const createdTiers = await conSusNiveles(configId, async (tx, hermano) => {
    const medida = medidaDeLosNiveles(tiers, hermano)
    await tx.commissionTier.updateMany({ where: { configId }, data: medida })
    const creados = []
    for (const tier of tiers) {
      creados.push(
        await tx.commissionTier.create({
          data: {
            configId,
            tierLevel: tier.tierLevel,
            tierName: tier.name,
            minThreshold: tier.minThreshold,
            maxThreshold: tier.maxThreshold,
            minThresholdType: tier.minThresholdType ?? ThresholdType.FIXED,
            maxThresholdType: tier.maxThresholdType ?? ThresholdType.FIXED,
            rate: tier.rate,
            ...medida,
          },
        }),
      )
    }
    return creados
  })

  logger.info('Commission tiers batch created', {
    configId,
    count: createdTiers.length,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_TIERS_BATCH_CREATED',
    entity: 'CommissionTier',
    data: { configId, count: createdTiers.length },
  })

  return createdTiers
}

// ============================================
// Update Operations
// ============================================

/**
 * Update a commission tier
 */
export async function updateCommissionTier(tierId: string, venueId: string, data: UpdateCommissionTierInput): Promise<any> {
  // Verify tier exists and belongs to venue
  const existing = await prisma.commissionTier.findFirst({
    where: {
      id: tierId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission tier ${tierId} not found`)
  }

  // Validate rate if provided
  if (data.rate !== undefined) {
    validateRate(data.rate, 'La tasa de un nivel')
  }

  // Validate thresholds
  const minThreshold = data.minThreshold ?? decimalToNumber(existing.minThreshold)
  const maxThreshold =
    data.maxThreshold === undefined ? (existing.maxThreshold ? decimalToNumber(existing.maxThreshold) : null) : data.maxThreshold

  if (maxThreshold !== null && minThreshold >= maxThreshold) {
    throw new BadRequestError('El mínimo debe ser menor que el máximo')
  }

  // Check for overlapping thresholds (excluding self)
  if (data.minThreshold !== undefined || data.maxThreshold !== undefined) {
    const overlapping = await checkTierOverlap(existing.configId, minThreshold, maxThreshold, tierId)
    if (overlapping) {
      throw new BadRequestError(
        `El rango se sobrepone con el nivel "${overlapping.tierName}" ($${overlapping.minThreshold} - $${overlapping.maxThreshold ?? '∞'})`,
      )
    }
  }

  const updateData: Prisma.CommissionTierUpdateInput = {}

  if (data.name !== undefined) updateData.tierName = data.name
  if (data.minThreshold !== undefined) updateData.minThreshold = data.minThreshold
  if (data.maxThreshold !== undefined) updateData.maxThreshold = data.maxThreshold
  if (data.minThresholdType !== undefined) updateData.minThresholdType = data.minThresholdType
  if (data.maxThresholdType !== undefined) updateData.maxThresholdType = data.maxThresholdType
  if (data.rate !== undefined) updateData.rate = data.rate
  if (data.active !== undefined) updateData.active = data.active

  const tier = await conSusNiveles(existing.configId, async tx => {
    await tx.commissionTier.updateMany({
      where: { configId: existing.configId },
      data: { tierType: data.tierType, tierPeriod: data.period },
    })
    return tx.commissionTier.update({ where: { id: tierId }, data: updateData })
  })

  logger.info('Commission tier updated', {
    tierId,
    changes: Object.keys(data),
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_TIER_UPDATED',
    entity: 'CommissionTier',
    entityId: tierId,
    data: { changes: Object.keys(data) },
  })

  return tier
}

// ============================================
// Delete Operations
// ============================================

/**
 * Deactivate a commission tier
 */
export async function deactivateTier(tierId: string, venueId: string): Promise<void> {
  const existing = await prisma.commissionTier.findFirst({
    where: {
      id: tierId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission tier ${tierId} not found`)
  }

  await prisma.commissionTier.update({
    where: { id: tierId },
    data: { active: false },
  })

  logger.info('Commission tier deactivated', { tierId, venueId })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_TIER_DEACTIVATED',
    entity: 'CommissionTier',
    entityId: tierId,
  })
}

/**
 * Delete a tier permanently
 */
export async function deleteTier(tierId: string, venueId: string): Promise<void> {
  const existing = await prisma.commissionTier.findFirst({
    where: {
      id: tierId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission tier ${tierId} not found`)
  }

  await prisma.commissionTier.delete({
    where: { id: tierId },
  })

  logger.info('Commission tier deleted', { tierId, venueId })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_TIER_DELETED',
    entity: 'CommissionTier',
    entityId: tierId,
  })
}

// ============================================
// Tier Progress Calculation
// ============================================

/**
 * Get staff's current tier progress for a config. `fecha`: la de la venta que se comisiona; una de fin de mes calculada después de
 * medianoche cuenta en SU mes (hz:15ec4b14:D21).
 */
export async function getStaffTierProgress(
  configId: string,
  staffId: string,
  venueId: string,
  db: Prisma.TransactionClient = prisma,
  fecha: Date = new Date(),
): Promise<StaffTierProgress | null> {
  // Get config with tiers
  const config = await db.commissionConfig.findFirst({
    where: { id: configId, venueId, deletedAt: null },
    include: {
      tiers: {
        where: { active: true },
        orderBy: { tierLevel: 'asc' },
      },
    },
  })

  if (!config || config.tiers.length === 0) {
    return null
  }

  const firstTier = config.tiers[0]
  const timezone = await getVenueTimezone(venueId, db)
  const { start, end } = getPeriodDateRange(firstTier.tierPeriod, fecha, timezone)

  // Calculate current period value
  let currentValue: number

  if (db !== prisma) {
    const progress = await committedAndPendingCommissionProgress(db, venueId, staffId, start, end, configId)
    currentValue = firstTier.tierType === TierType.BY_QUANTITY ? progress.count : progress.amount
  } else if (firstTier.tierType === TierType.BY_QUANTITY) {
    // Count orders/payments
    const count = await db.commissionCalculation.count({
      where: {
        staffId,
        venueId,
        configId,
        status: { not: 'VOIDED' },
        calculatedAt: { gte: start, lte: end },
      },
    })
    currentValue = count
  } else {
    // Sum amounts
    const sum = await db.commissionCalculation.aggregate({
      where: {
        staffId,
        venueId,
        configId,
        status: { not: 'VOIDED' },
        calculatedAt: { gte: start, lte: end },
      },
      _sum: {
        baseAmount: true,
      },
    })
    currentValue = decimalToNumber(sum._sum.baseAmount)
  }

  // Resolve STAFF_GOAL boundaries to the staff member's active goal: la del periodo y tipo de los niveles.
  const staffGoal = await getStaffSalesGoalPolicy(venueId, staffId, db, {
    period: firstTier.tierPeriod,
    goalType: firstTier.tierType === TierType.BY_QUANTITY ? 'QUANTITY' : 'AMOUNT',
  })
  const goalValue = staffGoal?.goal ?? null

  const resolveBoundary = (threshold: Prisma.Decimal | null, type: ThresholdType, nullFallback: number): number => {
    if (type === ThresholdType.STAFF_GOAL) return goalValue ?? Infinity // no goal → boundary at infinity
    return threshold === null ? nullFallback : decimalToNumber(threshold)
  }

  // Determine current and next tier
  let currentTier: number | null = null
  let nextTier: number | null = null

  for (const tier of config.tiers) {
    const min = resolveBoundary(tier.minThreshold, tier.minThresholdType as ThresholdType, 0)
    const max = resolveBoundary(tier.maxThreshold, tier.maxThresholdType as ThresholdType, Infinity)

    if (currentValue >= min && currentValue < max) {
      currentTier = tier.tierLevel
      // Find next tier
      const nextTierData = config.tiers.find(t => t.tierLevel > tier.tierLevel)
      nextTier = nextTierData?.tierLevel ?? null
      break
    }
  }

  // Calculate progress to next tier
  let progressToNext = 0
  if (nextTier !== null) {
    const nextTierData = config.tiers.find(t => t.tierLevel === nextTier)
    if (nextTierData) {
      const nextMin = resolveBoundary(nextTierData.minThreshold, nextTierData.minThresholdType as ThresholdType, 0)
      const currentTierData = config.tiers.find(t => t.tierLevel === currentTier)
      const currentMin = currentTierData
        ? resolveBoundary(currentTierData.minThreshold, currentTierData.minThresholdType as ThresholdType, 0)
        : 0
      const range = nextMin - currentMin
      progressToNext = range > 0 ? (currentValue - currentMin) / range : 0
    }
  }

  return {
    staffId,
    currentValue,
    currentTier,
    nextTier,
    progressToNext: Math.min(1, Math.max(0, progressToNext)),
    tiers: config.tiers.map(tier => {
      const min = resolveBoundary(tier.minThreshold, tier.minThresholdType as ThresholdType, 0)
      return {
        level: tier.tierLevel,
        name: tier.tierName,
        minThreshold: min === Infinity ? decimalToNumber(tier.minThreshold) : min,
        rate: decimalToNumber(tier.rate),
        achieved: currentValue >= min,
      }
    }),
  }
}

/**
 * Get the applicable tier rate for a staff member
 */
export async function getApplicableTierRate(
  configId: string,
  staffId: string,
  venueId: string,
  db: Prisma.TransactionClient = prisma,
  fecha?: Date,
): Promise<{ tierLevel: number; tierName: string; rate: number } | null> {
  const progress = await getStaffTierProgress(configId, staffId, venueId, db, fecha)

  if (!progress || progress.currentTier === null) {
    return null
  }

  const tier = progress.tiers.find(t => t.level === progress.currentTier)
  if (!tier) {
    return null
  }

  return {
    tierLevel: tier.level,
    tierName: tier.name,
    rate: tier.rate,
  }
}

// ============================================
// Goal-Based Tier Resolution
// ============================================

/**
 * Resolve commission rate using staff's monthly sales goal as tier threshold.
 *
 * When config.useGoalAsTier=true, the staff's active monthly goal becomes
 * the tier boundary:
 * - Below goal → config.defaultRate
 * - Above goal → config.goalBonusRate
 * - No goal assigned → config.defaultRate only
 *
 * @param staffId - Staff member ID
 * @param venueId - Venue ID
 * @param config - Commission config with goal tier settings
 * @param currentPeriodSales - Staff's current period sales amount
 * @returns Tier info with rate, or null if no goal-based tier applies
 */
export async function resolveGoalBasedTier(
  staffId: string,
  venueId: string,
  config: CommissionConfigWithRelations,
  currentPeriodSales: number,
  db: Prisma.TransactionClient = prisma,
): Promise<{ tierLevel: number; tierName: string; rate: number } | null> {
  if (!config.useGoalAsTier || !config.goalBonusRate) {
    return null
  }

  const bonusRate = decimalToNumber(config.goalBonusRate)
  const defaultRate = decimalToNumber(config.defaultRate)

  // Try staff-specific goal first
  const staffGoal = await getStaffSalesGoalPolicy(venueId, staffId, db, { period: 'MONTHLY', goalType: 'AMOUNT' })

  if (staffGoal) {
    if (currentPeriodSales >= staffGoal.goal) {
      logger.debug('Staff exceeded goal, applying bonus rate', {
        staffId,
        goal: staffGoal.goal,
        currentSales: currentPeriodSales,
        bonusRate,
      })
      return {
        tierLevel: 2,
        tierName: 'Meta superada',
        rate: bonusRate,
      }
    }
    return {
      tierLevel: 1,
      tierName: 'Base (bajo meta)',
      rate: defaultRate,
    }
  }

  // Try venue-wide goal
  const venueGoal = await getVenueMonthlyGoalPolicy(venueId, db)

  if (venueGoal) {
    if (currentPeriodSales >= venueGoal.goal) {
      logger.debug('Staff exceeded venue goal, applying bonus rate', {
        staffId,
        goal: venueGoal.goal,
        currentSales: currentPeriodSales,
        bonusRate,
      })
      return {
        tierLevel: 2,
        tierName: 'Meta superada',
        rate: bonusRate,
      }
    }
    return {
      tierLevel: 1,
      tierName: 'Base (bajo meta)',
      rate: defaultRate,
    }
  }

  // No goal assigned → return null (defaultRate will be used by cascade)
  logger.debug('No goal found for staff, goal-based tier not applicable', { staffId, venueId })
  return null
}

// ============================================
// Helper Functions
// ============================================

/**
 * Check for overlapping tier thresholds
 */
async function checkTierOverlap(
  configId: string,
  minThreshold: number,
  maxThreshold: number | null,
  excludeId?: string,
): Promise<any | null> {
  const tiers = await prisma.commissionTier.findMany({
    where: {
      configId,
      active: true,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
  })

  const newMax = maxThreshold ?? Infinity

  for (const tier of tiers) {
    const existingMin = decimalToNumber(tier.minThreshold)
    const existingMax = tier.maxThreshold ? decimalToNumber(tier.maxThreshold) : Infinity

    // Check for overlap
    if (
      (minThreshold >= existingMin && minThreshold < existingMax) ||
      (newMax > existingMin && newMax <= existingMax) ||
      (minThreshold <= existingMin && newMax >= existingMax)
    ) {
      return tier
    }
  }

  return null
}
