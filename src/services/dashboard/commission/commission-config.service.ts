/**
 * Commission Config Service
 *
 * CRUD operations for commission configurations.
 * Only ADMIN/OWNER can create/update/delete configs.
 *
 * Key Business Rules:
 * - Configs have effectiveFrom/effectiveTo date bounds
 * - Only one config with highest priority is active at any time
 * - Soft delete with audit trail (deletedAt, deletedBy)
 * - Cannot delete config with active calculations
 */

import prisma from '../../../utils/prismaClient'
import logger from '../../../config/logger'
import { Prisma, CommissionRecipient, CommissionTrigger, CommissionCalcType } from '@prisma/client'
import { BadRequestError, NotFoundError } from '../../../errors/AppError'
import { RoleRates, suyasODelNegocio } from './commission-utils'
import { validarTasasDelEsquema } from './tasasDelEsquema'
import { personasElegidasAGuardar } from './personasElegidas'
import { rechazarCambiosConComisiones, sinLoQueNoCambia } from './cambiosConComisiones'
import { asegurarIdsDelNegocio, exigirCategorias } from './idsDelNegocio'
import { nivelesAlCrear, nivelesAlPasarANiveles, nivelesParaGuardar, reemplazarNiveles } from './nivelesDelEsquema'
import { excepcionesAlCrear } from './commission-override.service'
import { conReemplazadoPor } from './reemplazadoPor'
import { logAction } from '../activity-log.service'
import { writeLegacyActivityAuditTx } from '../../activityAudit.service'

// ============================================
// Type Definitions
// ============================================

type Vigencia = { effectiveFrom?: Date | string | null; effectiveTo?: Date | string | null; active?: boolean }

/**
 * La vigencia que QUEDA no puede terminar antes de empezar: la comisión saldría «Activa» sin pagar nada. La usan crear y editar, la de la
 * sucursal y la del negocio (hz:db4e970e:D2). Sin fecha de inicio, una nueva empieza ahora. Si no se tocan las fechas no se revisan: una que
 * ya quedó al revés se puede desactivar o renombrar, pero no reactivar así.
 */
export function validarVigencia(data: Vigencia, existing: Vigencia = { effectiveFrom: new Date() }): void {
  if (data.effectiveFrom === undefined && data.effectiveTo === undefined && data.active !== true) return
  const desde = data.effectiveFrom ?? existing.effectiveFrom
  const hasta = data.effectiveTo === undefined ? existing.effectiveTo : data.effectiveTo
  if (desde && hasta && new Date(hasta) <= new Date(desde)) {
    throw new BadRequestError('La fecha de fin debe ser posterior a la de inicio.')
  }
}

/**
 * Asistencia → comisiones: el porcentaje de castigo vive en (0, 1] — 0.25 = pierde el 25% del
 * día con retardo. Prender la regla sin porcentaje sería un interruptor que no hace nada.
 */
export function validateAttendanceRule(data: { attendanceLinked?: boolean; attendanceLatePenaltyRate?: number | null }): void {
  const rate = data.attendanceLatePenaltyRate
  if (rate !== undefined && rate !== null && (!Number.isFinite(rate) || rate <= 0 || rate > 1)) {
    throw new BadRequestError('El castigo por retardo debe ser un porcentaje entre 1 y 100 (0.25 = 25%).')
  }
  if (data.attendanceLinked === true && (rate === undefined || rate === null)) {
    throw new BadRequestError('La regla de asistencia necesita su porcentaje de castigo para poder prenderse.')
  }
}

export interface CreateCommissionConfigInput {
  name: string
  description?: string
  priority?: number
  recipient?: CommissionRecipient
  trigger?: CommissionTrigger
  calcType?: CommissionCalcType
  defaultRate: number // As decimal, e.g., 0.03 for 3%
  minAmount?: number
  maxAmount?: number
  includeTips?: boolean
  includeDiscount?: boolean
  includeTax?: boolean
  roleRates?: RoleRates
  filterByCategories?: boolean
  categoryIds?: string[]
  // D-ELEGIDOS: «sólo personas elegidas» (`personasElegidas.ts`).
  filterByStaff?: boolean
  staffIds?: string[] | null
  useGoalAsTier?: boolean
  goalBonusRate?: number | null
  effectiveFrom?: Date
  effectiveTo?: Date | null
  orgId?: string
  attendanceLinked?: boolean
  attendanceLatePenaltyRate?: number | null
  /** S-NIVELES-ATÓMICO: los niveles de un esquema TIERED, con el formato del cuerpo de `/tiers/batch` (`nivelesDelEsquema.ts`). */
  tiers?: unknown
  /** Las excepciones con que nace la regla, con el formato del cuerpo de `/overrides` (`excepcionesAlCrear`). */
  overrides?: unknown
}

export interface UpdateCommissionConfigInput {
  name?: string
  description?: string | null
  priority?: number
  recipient?: CommissionRecipient
  trigger?: CommissionTrigger
  calcType?: CommissionCalcType
  defaultRate?: number
  minAmount?: number | null
  maxAmount?: number | null
  includeTips?: boolean
  includeDiscount?: boolean
  includeTax?: boolean
  roleRates?: RoleRates | null
  filterByCategories?: boolean
  categoryIds?: string[]
  // D-ELEGIDOS: «sólo personas elegidas» (`personasElegidas.ts`).
  filterByStaff?: boolean
  staffIds?: string[] | null
  useGoalAsTier?: boolean
  goalBonusRate?: number | null
  effectiveFrom?: Date
  effectiveTo?: Date | null
  active?: boolean
  attendanceLinked?: boolean
  attendanceLatePenaltyRate?: number | null
}

export interface CommissionConfigFilters {
  active?: boolean
  includeDeleted?: boolean
  effectiveAt?: Date
}

// ============================================
// Read Operations
// ============================================

/**
 * Get all commission configs for a venue
 */
export async function getCommissionConfigs(venueId: string, filters: CommissionConfigFilters = {}): Promise<any[]> {
  const where: Prisma.CommissionConfigWhereInput = {
    venueId,
  }

  // Filter by active status
  if (filters.active !== undefined) {
    where.active = filters.active
  }

  // Exclude deleted unless requested
  if (!filters.includeDeleted) {
    where.deletedAt = null
  }

  // Filter by effective date
  if (filters.effectiveAt) {
    where.effectiveFrom = { lte: filters.effectiveAt }
    where.OR = [{ effectiveTo: null }, { effectiveTo: { gte: filters.effectiveAt } }]
  }

  const configs = await prisma.commissionConfig.findMany({
    where,
    include: {
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
      overrides: {
        where: { active: true },
        select: {
          id: true,
          staffId: true,
          customRate: true,
          excludeFromCommissions: true,
        },
      },
      tiers: {
        where: { active: true },
        orderBy: { tierLevel: 'asc' },
      },
      milestones: {
        where: { active: true },
      },
      _count: {
        select: {
          calculations: true,
        },
      },
    },
    orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
  })

  return conReemplazadoPor(configs) // a quién reemplazó cada uno (S-NIVELES/S-SOLAPE, para el dashboard)
}

/**
 * Get a single commission config by ID
 */
export async function getCommissionConfigById(configId: string, venueId: string): Promise<any> {
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, deletedAt: null, ...suyasODelNegocio(venueId) },
    include: {
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
      overrides: {
        where: { active: true },
        include: {
          staff: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      },
      tiers: {
        where: { active: true },
        orderBy: { tierLevel: 'asc' },
      },
      milestones: {
        where: { active: true },
      },
      _count: {
        select: {
          calculations: true,
        },
      },
    },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  return config
}

// ============================================
// Create Operations
// ============================================

/**
 * Create a new commission config
 */
export async function createCommissionConfig(venueId: string, data: CreateCommissionConfigInput, createdById: string): Promise<any> {
  // La tasa según el tipo (en un FIJO, el monto en pesos), las tasas por rol y la de meta superada: 400 en español
  // (final-fijo-niveles, fase 3; `tasasDelEsquema.ts`).
  validarTasasDelEsquema(data)
  const niveles = nivelesAlCrear(data.calcType, data.tiers, data.useGoalAsTier) // S-NIVELES-ATÓMICO: TIERED nace con sus niveles, o no nace
  // D-ELEGIDOS: a quién aplica (todo el equipo, de fábrica, o sólo las personas elegidas de ESTA sede).
  exigirCategorias(data)
  const elegidos = await personasElegidasAGuardar(data, { venueId })
  await asegurarIdsDelNegocio({ venueId }, { categoryIds: data.categoryIds }) // las categorías, de ESTA sede (T1-hermanos)
  const crearExcepciones = await excepcionesAlCrear(data.overrides, venueId, createdById)

  validarVigencia(data)

  // Validate min/max
  if (data.minAmount !== undefined && data.maxAmount !== undefined) {
    if (data.minAmount > data.maxAmount) {
      throw new BadRequestError('minAmount cannot be greater than maxAmount')
    }
  }

  validateAttendanceRule(data)

  // El esquema y sus niveles en UNA transacción: si un nivel falla, no queda un esquema plano que pague (D2 de la QA).
  const config = await prisma.$transaction(async tx => {
    const creado = await tx.commissionConfig.create({
      data: {
        venueId,
        orgId: data.orgId,
        name: data.name,
        description: data.description,
        priority: data.priority ?? 0,
        recipient: data.recipient ?? CommissionRecipient.SERVER,
        trigger: data.trigger ?? CommissionTrigger.PER_PAYMENT,
        calcType: data.calcType ?? CommissionCalcType.PERCENTAGE,
        defaultRate: data.defaultRate,
        minAmount: data.minAmount,
        maxAmount: data.maxAmount,
        includeTips: data.includeTips ?? false, // Tips NOT included by default
        includeDiscount: data.includeDiscount ?? false,
        includeTax: data.includeTax ?? false, // D5 enmendada (fase 3): «sin IVA» de fábrica, igual que la base de datos
        roleRates: data.roleRates ?? Prisma.JsonNull,
        filterByCategories: data.filterByCategories ?? false,
        categoryIds: data.categoryIds ?? [],
        filterByStaff: elegidos.filterByStaff ?? false,
        staffIds: elegidos.staffIds ?? [],
        useGoalAsTier: data.useGoalAsTier ?? false,
        goalBonusRate: data.goalBonusRate ?? null,
        attendanceLinked: data.attendanceLinked ?? false,
        attendanceLatePenaltyRate: data.attendanceLatePenaltyRate ?? null,
        effectiveFrom: data.effectiveFrom ?? new Date(),
        effectiveTo: data.effectiveTo,
        createdById,
      },
      include: { createdBy: { select: { id: true, firstName: true, lastName: true } } },
    })
    await crearExcepciones?.(tx, creado)
    if (!niveles) return creado
    await tx.commissionTier.createMany({ data: nivelesParaGuardar(creado.id, niveles) })
    return {
      ...creado,
      tiers: await tx.commissionTier.findMany({ where: { configId: creado.id }, orderBy: { tierLevel: 'asc' }, take: niveles.length }),
    }
  })

  logger.info('Commission config created', {
    configId: config.id,
    venueId,
    name: config.name,
    defaultRate: config.defaultRate,
    createdById,
  })

  logAction({
    staffId: createdById,
    venueId,
    action: 'COMMISSION_CONFIG_CREATED',
    entity: 'CommissionConfig',
    entityId: config.id,
    data: {
      name: config.name,
      defaultRate: config.defaultRate,
      ...(niveles ? { niveles: niveles.length } : {}),
      ...(crearExcepciones ? { excepciones: data.overrides as Prisma.InputJsonValue } : {}),
    },
  })

  return config
}

// ============================================
// Update Operations
// ============================================

/**
 * Update a commission config
 *
 * Note: Some fields cannot be changed if calculations exist
 */
export async function updateCommissionConfig(
  configId: string,
  venueId: string,
  cuerpo: UpdateCommissionConfigInput,
  actorId?: string,
): Promise<any> {
  validateAttendanceRule(cuerpo)
  // Verify config exists and belongs to venue
  const existing = await prisma.commissionConfig.findFirst({
    where: {
      id: configId,
      venueId,
      deletedAt: null,
    },
    include: {
      _count: {
        select: { calculations: true },
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  // FT-GRAVES B1 (`cambiosConComisiones.ts`): lo que llega igual a lo guardado no es un cambio; con comisiones calculadas sólo
  // se rechaza CAMBIAR la tasa, el tipo, a quién se le paga o cuándo se calcula (antes bastaba con que vinieran).
  const data = sinLoQueNoCambia(cuerpo, existing)
  rechazarCambiosConComisiones(data, existing, existing._count.calculations)

  // Lo que QUEDA: un tipo nuevo con la tasa de antes (un fijo de $5 que pasa a niveles sería 500 %) o una tasa nueva con el
  // tipo de antes; y las tasas por rol y de meta superada (final-fijo-niveles, fase 3).
  validarTasasDelEsquema(data, existing)
  exigirCategorias(data, existing)
  const elegidos = await personasElegidasAGuardar(data, { venueId }, existing)
  await asegurarIdsDelNegocio({ venueId }, { categoryIds: data.categoryIds }) // las categorías, de ESTA sede (T1-hermanos)
  // Pasar a niveles editando: los niveles en la misma operación (FT-GRAVES, hermano de S-NIVELES-ATÓMICO).
  const nivelesNuevos = nivelesAlPasarANiveles(
    data.calcType,
    existing.calcType,
    (cuerpo as { tiers?: unknown } | null)?.tiers,
    data.useGoalAsTier ?? existing.useGoalAsTier,
  )

  validarVigencia(data, existing)

  // Build update data
  const updateData: Prisma.CommissionConfigUpdateInput = {}

  if (data.name !== undefined) updateData.name = data.name
  if (data.description !== undefined) updateData.description = data.description
  if (data.priority !== undefined) updateData.priority = data.priority
  if (data.recipient !== undefined) updateData.recipient = data.recipient
  if (data.trigger !== undefined) updateData.trigger = data.trigger
  if (data.calcType !== undefined) updateData.calcType = data.calcType
  if (data.defaultRate !== undefined) updateData.defaultRate = data.defaultRate
  if (data.minAmount !== undefined) updateData.minAmount = data.minAmount
  if (data.maxAmount !== undefined) updateData.maxAmount = data.maxAmount
  if (data.includeTips !== undefined) updateData.includeTips = data.includeTips
  if (data.includeDiscount !== undefined) updateData.includeDiscount = data.includeDiscount
  if (data.includeTax !== undefined) updateData.includeTax = data.includeTax
  if (data.roleRates !== undefined) updateData.roleRates = data.roleRates ?? Prisma.JsonNull
  if (data.filterByCategories !== undefined) updateData.filterByCategories = data.filterByCategories
  if (data.categoryIds !== undefined) updateData.categoryIds = data.categoryIds
  if (elegidos.filterByStaff !== undefined) updateData.filterByStaff = elegidos.filterByStaff
  if (elegidos.staffIds !== undefined) updateData.staffIds = elegidos.staffIds
  if (data.useGoalAsTier !== undefined) updateData.useGoalAsTier = data.useGoalAsTier
  if (data.goalBonusRate !== undefined) updateData.goalBonusRate = data.goalBonusRate
  if (data.attendanceLinked !== undefined) updateData.attendanceLinked = data.attendanceLinked
  if (data.attendanceLatePenaltyRate !== undefined) updateData.attendanceLatePenaltyRate = data.attendanceLatePenaltyRate
  if (data.effectiveFrom !== undefined) updateData.effectiveFrom = data.effectiveFrom
  if (data.effectiveTo !== undefined) updateData.effectiveTo = data.effectiveTo
  if (data.active !== undefined) updateData.active = data.active

  // El cambio y su ActivityLog (con quién, y si se desactivó) en la MISMA transacción (FT-GRAVES B1).
  const config = await prisma.$transaction(async tx => {
    const actualizado = await tx.commissionConfig.update({
      where: { id: configId },
      data: updateData,
      include: { createdBy: { select: { id: true, firstName: true, lastName: true } } },
    })
    if (nivelesNuevos?.length) await reemplazarNiveles(tx, configId, nivelesNuevos)
    await writeLegacyActivityAuditTx(tx, {
      staffId: actorId ?? null,
      venueId,
      action: 'COMMISSION_CONFIG_UPDATED',
      entity: 'CommissionConfig',
      entityId: configId,
      data: { changes: Object.keys(data), ...(data.active !== undefined ? { active: data.active } : {}) },
    })
    return actualizado
  })

  logger.info('Commission config updated', { configId, venueId, changes: Object.keys(data) })

  return config
}

// ============================================
// Delete Operations
// ============================================

/**
 * Soft delete a commission config
 *
 * Sets deletedAt and deactivates the config
 */
export async function softDeleteCommissionConfig(configId: string, venueId: string, deletedById: string): Promise<void> {
  // Verify config exists and belongs to venue
  const existing = await prisma.commissionConfig.findFirst({
    where: {
      id: configId,
      venueId,
      deletedAt: null,
    },
    include: {
      _count: {
        select: {
          calculations: {
            where: {
              status: 'CALCULATED', // Only non-aggregated calculations
            },
          },
        },
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  // Warn if there are pending calculations
  if (existing._count.calculations > 0) {
    logger.warn('Soft deleting config with pending calculations', {
      configId,
      pendingCalculations: existing._count.calculations,
    })
  }

  await prisma.commissionConfig.update({
    where: { id: configId },
    data: {
      active: false,
      deletedAt: new Date(),
      deletedBy: deletedById,
    },
  })

  logger.info('Commission config soft deleted', {
    configId,
    venueId,
    deletedById,
  })

  logAction({
    staffId: deletedById,
    venueId,
    action: 'COMMISSION_CONFIG_DELETED',
    entity: 'CommissionConfig',
    entityId: configId,
  })
}

// ============================================
// Bulk Operations
// ============================================

/**
 * Copy a commission config from one venue to another (org-level inheritance)
 */
export async function copyCommissionConfig(
  sourceConfigId: string,
  targetVenueId: string,
  createdById: string,
  overrides?: Partial<CreateCommissionConfigInput>,
): Promise<any> {
  // El origen se busca CON el filtro del negocio de quien pide: uno de su sede, o uno del grupo (nivel organización) al que
  // pertenece. Cualquier otro id —de otro negocio o ya borrado— es un 404, nunca una copia.
  const venue = await prisma.venue.findUnique({ where: { id: targetVenueId }, select: { organizationId: true } })
  const source = await prisma.commissionConfig.findFirst({
    where: {
      id: sourceConfigId,
      deletedAt: null,
      OR: [{ venueId: targetVenueId }, ...(venue?.organizationId ? [{ venueId: null, orgId: venue.organizationId }] : [])],
    },
    include: {
      tiers: { where: { active: true } },
    },
  })

  if (!source) {
    throw new NotFoundError(`Source config ${sourceConfigId} not found`)
  }

  // Create the new config
  const newConfig = await prisma.$transaction(async tx => {
    const config = await tx.commissionConfig.create({
      data: {
        venueId: targetVenueId,
        orgId: source.orgId,
        name: overrides?.name ?? `${source.name} (Copy)`,
        description: overrides?.description ?? source.description,
        priority: overrides?.priority ?? source.priority,
        recipient: overrides?.recipient ?? source.recipient,
        trigger: overrides?.trigger ?? source.trigger,
        calcType: overrides?.calcType ?? source.calcType,
        defaultRate: overrides?.defaultRate ?? source.defaultRate,
        minAmount: source.minAmount,
        maxAmount: source.maxAmount,
        includeTips: overrides?.includeTips ?? source.includeTips,
        includeDiscount: overrides?.includeDiscount ?? source.includeDiscount,
        includeTax: overrides?.includeTax ?? source.includeTax,
        attendanceLinked: source.attendanceLinked,
        attendanceLatePenaltyRate: source.attendanceLatePenaltyRate,
        roleRates: source.roleRates ?? Prisma.JsonNull,
        filterByCategories: source.filterByCategories,
        categoryIds: source.categoryIds,
        filterByStaff: source.filterByStaff,
        staffIds: source.staffIds,
        useGoalAsTier: source.useGoalAsTier,
        goalBonusRate: source.goalBonusRate,
        effectiveFrom: overrides?.effectiveFrom ?? new Date(),
        effectiveTo: overrides?.effectiveTo ?? null,
        createdById,
      },
    })

    // Copy tiers if they exist
    if (source.tiers.length > 0) {
      await tx.commissionTier.createMany({
        data: source.tiers.map(tier => ({
          configId: config.id,
          tierLevel: tier.tierLevel,
          tierName: tier.tierName,
          tierType: tier.tierType,
          minThreshold: tier.minThreshold,
          maxThreshold: tier.maxThreshold,
          minThresholdType: tier.minThresholdType,
          maxThresholdType: tier.maxThresholdType,
          rate: tier.rate,
          tierPeriod: tier.tierPeriod,
        })),
      })
    }

    return config
  })

  logger.info('Commission config copied', {
    sourceConfigId,
    newConfigId: newConfig.id,
    targetVenueId,
    createdById,
  })

  return newConfig
}

/**
 * Deactivate all configs for a venue (used when resetting)
 */
export async function deactivateAllConfigs(venueId: string, deactivatedById: string): Promise<number> {
  const result = await prisma.commissionConfig.updateMany({
    where: {
      venueId,
      active: true,
      deletedAt: null,
    },
    data: {
      active: false,
    },
  })

  logger.info('All commission configs deactivated', {
    venueId,
    count: result.count,
    deactivatedById,
  })

  return result.count
}
