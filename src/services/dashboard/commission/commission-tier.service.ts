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
import { limites, medidaDeLosNiveles, nivelesAlCrear } from './nivelesDelEsquema'
import { conLaRegla, exigirLoQueSeVio } from './conLaRegla'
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
  expectedUpdatedAt?: string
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
  return conLaRegla(configId, async tx => {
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

  alDerecho(data)

  const tier = await conSusNiveles(configId, async (tx, hermano) => {
    const medida = medidaDeLosNiveles([data], hermano)
    await queQuepan(tx, configId, [data])
    await tx.commissionTier.updateMany({ where: { configId, NOT: medida }, data: medida })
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

  nivelesAlCrear('TIERED', tiers)

  // Create all tiers in transaction
  const createdTiers = await conSusNiveles(configId, async (tx, hermano) => {
    const medida = medidaDeLosNiveles(tiers, hermano)
    await queQuepan(tx, configId, tiers)
    await tx.commissionTier.updateMany({ where: { configId, NOT: medida }, data: medida })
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

  const updateData: Prisma.CommissionTierUpdateInput = {}

  if (data.name !== undefined) updateData.tierName = data.name
  if (data.minThreshold !== undefined) updateData.minThreshold = data.minThreshold
  if (data.maxThreshold !== undefined) updateData.maxThreshold = data.maxThreshold
  if (data.minThresholdType !== undefined) updateData.minThresholdType = data.minThresholdType
  if (data.maxThresholdType !== undefined) updateData.maxThresholdType = data.maxThresholdType
  if (data.rate !== undefined) updateData.rate = data.rate
  if (data.active !== undefined) updateData.active = data.active

  const tier = await conSusNiveles(existing.configId, async tx => {
    const hoy = await tx.commissionTier.findUniqueOrThrow({ where: { id: tierId } })
    exigirLoQueSeVio(hoy, data.expectedUpdatedAt)
    const cambiaElRango = [data.minThreshold, data.maxThreshold, data.minThresholdType, data.maxThresholdType].some(x => x !== undefined)
    if (cambiaElRango || data.active) {
      const queda = {
        minThreshold: data.minThreshold ?? hoy.minThreshold,
        maxThreshold: data.maxThreshold === undefined ? hoy.maxThreshold : data.maxThreshold,
        minThresholdType: data.minThresholdType ?? hoy.minThresholdType,
        maxThresholdType: data.maxThresholdType ?? hoy.maxThresholdType,
      }
      alDerecho(queda)
      await rangoLibre(tx, existing.configId, queda, tierId)
    }
    const medida = { tierType: data.tierType ?? hoy.tierType, tierPeriod: data.period ?? hoy.tierPeriod }
    await tx.commissionTier.updateMany({ where: { configId: existing.configId, NOT: medida }, data: medida })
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
        orderBy: [{ minThreshold: 'asc' }, { tierLevel: 'asc' }],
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

  // Se sube nivel por nivel y se para en el primero que no se alcanza: quien no tiene meta no se la salta hacia el de más arriba.
  const minimoDe = (t: (typeof config.tiers)[number]) => resolveBoundary(t.minThreshold, t.minThresholdType, 0)
  const falta = config.tiers.findIndex(t => currentValue < minimoDe(t))
  const siguiente = falta === -1 ? undefined : config.tiers[falta]
  const alcanzado = config.tiers.at(falta === -1 ? -1 : falta - 1)
  // Si el siguiente empieza en la meta, éste dura hasta ella, aunque le haya quedado un tope en pesos.
  const sigueEnEl =
    falta !== 0 &&
    alcanzado &&
    (siguiente?.minThresholdType === ThresholdType.STAFF_GOAL ||
      currentValue < resolveBoundary(alcanzado.maxThreshold, alcanzado.maxThresholdType, Infinity))
  const currentTier = sigueEnEl ? alcanzado.tierLevel : null
  const nextTier = sigueEnEl ? (siguiente?.tierLevel ?? null) : null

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

function alDerecho(nivel: Parameters<typeof limites>[0]): void {
  const { min, max } = limites(nivel)
  if (min >= max) throw new BadRequestError('El mínimo debe ser menor que el máximo')
}

/** Ningún nivel se encima con otro. Con la regla tomada: dos personas que ensanchan a la vez dos niveles vecinos pasaban las dos. */
async function rangoLibre(
  tx: Prisma.TransactionClient,
  configId: string,
  nivel: Parameters<typeof limites>[0],
  excepto?: string,
): Promise<void> {
  const { min, max } = limites(nivel)
  const tiers = await tx.commissionTier.findMany({ where: { configId, active: true, id: { not: excepto } } })
  const choca = tiers.find(t => {
    const otro = limites(t)
    return Object.is(min, otro.min) || (min < otro.max && otro.min < max) // `Object.is`: dos que empiezan en la meta también chocan
  })
  if (choca) {
    throw new BadRequestError(
      `El rango se sobrepone con el nivel "${choca.tierName}" ($${choca.minThreshold} - $${choca.maxThreshold ?? '∞'})`,
    )
  }
}

/** Los niveles que se agregan a una regla: ni su número ni su rango están ocupados. Uno apagado no se ve y ocupaba su número: se quita. */
async function queQuepan(tx: Prisma.TransactionClient, configId: string, nuevos: CreateCommissionTierInput[]): Promise<void> {
  const tierLevel = { in: nuevos.map(n => n.tierLevel) }
  const ocupado = await tx.commissionTier.findFirst({ where: { configId, active: true, tierLevel } })
  if (ocupado) throw new BadRequestError(`El nivel ${ocupado.tierLevel} ya existe para esta configuración`)
  for (const n of nuevos) await rangoLibre(tx, configId, n)
  await tx.commissionTier.deleteMany({ where: { configId, active: false, tierLevel } })
}
