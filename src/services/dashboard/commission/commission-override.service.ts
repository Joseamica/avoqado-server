/**
 * Commission Override Service
 *
 * CRUD operations for staff-specific commission overrides.
 * Overrides take priority over config defaults.
 *
 * Key Business Rules:
 * - Each staff can have ONE active override per config
 * - Overrides can exclude staff from commissions entirely
 * - Date bounds must not overlap for same staff/config
 */

import prisma from '../../../utils/prismaClient'
import logger from '../../../config/logger'
import { Prisma } from '@prisma/client'
import { BadRequestError, NotFoundError } from '../../../errors/AppError'
import { suyasODelNegocio, validateRate } from './commission-utils'
import { conLaRegla, exigirLoQueSeVio } from './conLaRegla'
import { logAction } from '../activity-log.service'
import { asegurarIdsDelNegocio } from './idsDelNegocio'
import { getContext } from '@/observability/executionContext'

// ============================================
// Type Definitions
// ============================================

export interface CreateCommissionOverrideInput {
  staffId: string
  customRate?: number // As decimal, e.g., 0.05 for 5%
  excludeFromCommissions?: boolean
  notes?: string
  effectiveFrom?: Date
  effectiveTo?: Date | null
}

export interface UpdateCommissionOverrideInput {
  customRate?: number | null
  excludeFromCommissions?: boolean
  notes?: string | null
  effectiveFrom?: Date
  effectiveTo?: Date | null
  active?: boolean
  expectedUpdatedAt?: string
}

// ============================================
// Read Operations
// ============================================

/**
 * Get all overrides for a commission config
 */
export async function getOverridesForConfig(configId: string, venueId: string, includeInactive: boolean = false): Promise<any[]> {
  // De la sucursal, o la de su negocio que hereda
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, deletedAt: null, ...suyasODelNegocio(venueId) },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  const where: Prisma.CommissionOverrideWhereInput = {
    configId,
  }

  if (!includeInactive) {
    where.active = true
  }

  return prisma.commissionOverride.findMany({
    where,
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
    orderBy: { createdAt: 'desc' },
  })
}

/**
 * Get all overrides for a specific staff member across all configs
 */
export async function getOverridesForStaff(staffId: string, venueId: string): Promise<any[]> {
  return prisma.commissionOverride.findMany({
    where: {
      staffId,
      config: {
        venueId,
        deletedAt: null,
      },
      active: true,
    },
    include: {
      config: {
        select: {
          id: true,
          name: true,
          defaultRate: true,
        },
      },
    },
    orderBy: { effectiveFrom: 'desc' },
  })
}

/**
 * Get a single override by ID
 */
export async function getOverrideById(overrideId: string, venueId: string): Promise<any> {
  const override = await prisma.commissionOverride.findFirst({
    where: {
      id: overrideId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
      config: {
        select: {
          id: true,
          name: true,
          defaultRate: true,
        },
      },
      createdBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  if (!override) {
    throw new NotFoundError(`Commission override ${overrideId} not found`)
  }

  return override
}

// ============================================
// Create Operations
// ============================================

/** El porcentaje propio o la exclusión de UNA persona; lo mismo al agregarla después que al crear la regla. */
function validarExcepcion(data: Pick<CreateCommissionOverrideInput, 'customRate' | 'excludeFromCommissions'>): void {
  if (data.customRate !== undefined && data.customRate !== null) {
    validateRate(data.customRate, 'La tasa propia de una persona')
  }
  // 0 % sí es una tasa: con `!customRate` se rechazaba y la regla quedaba activa sin su excepción (hz:15ec4b14:D15).
  if (data.customRate == null && !data.excludeFromCommissions) {
    throw new BadRequestError('Escribe el porcentaje de esta persona o exclúyela de la comisión.')
  }
}

/** Desde y hasta cuándo aplica una excepción. Al revés nunca coincidía con una venta, y la persona cobraba la tasa general. */
function vigencia(desde: Date | string, hasta: Date | string | null | undefined): { effectiveFrom: Date; effectiveTo: Date | null } {
  const effectiveFrom = new Date(desde)
  const effectiveTo = hasta ? new Date(hasta) : null
  if (Number.isNaN(effectiveFrom.getTime()) || (effectiveTo && Number.isNaN(effectiveTo.getTime()))) {
    throw new BadRequestError('La vigencia de la excepción no es una fecha válida.')
  }
  if (effectiveTo && effectiveTo < effectiveFrom) {
    throw new BadRequestError('En una excepción, «Vigente hasta» no puede ser antes que «Vigente desde».')
  }
  return { effectiveFrom, effectiveTo }
}

/**
 * Las excepciones de una regla que se CREA: nacen con ella, en la misma transacción. Aparte, un cobro en ese hueco pagaba la tasa general a
 * quien se dejó en 0 % o fuera (hz:15ec4b14:D15). Devuelve cómo escribirlas, o `undefined` si no vienen.
 */
export async function excepcionesAlCrear(
  excepciones: unknown,
  venueId: string,
  createdById: string,
): Promise<((tx: Prisma.TransactionClient, config: { id: string; effectiveFrom: Date }) => Promise<unknown>) | undefined> {
  if (excepciones === undefined || excepciones === null) return undefined
  if (!Array.isArray(excepciones) || excepciones.some(e => !e || typeof e !== 'object' || typeof e.staffId !== 'string' || !e.staffId)) {
    throw new BadRequestError('Cada excepción debe decir de qué persona es.')
  }
  const lista = excepciones as CreateCommissionOverrideInput[]
  const staffIds = lista.map(e => e.staffId)
  if (new Set(staffIds).size !== staffIds.length) throw new BadRequestError('Hay una persona repetida en las excepciones.')
  lista.forEach(e => {
    validarExcepcion(e)
    vigencia(e.effectiveFrom ?? new Date(0), e.effectiveTo)
  })
  await asegurarIdsDelNegocio({ venueId }, { staffIds })
  return (tx, config) =>
    tx.commissionOverride.createMany({
      data: lista.map(e => ({
        configId: config.id,
        venueId,
        staffId: e.staffId,
        customRate: e.customRate ?? 0,
        excludeFromCommissions: e.excludeFromCommissions ?? false,
        notes: e.notes,
        ...vigencia(e.effectiveFrom ?? config.effectiveFrom, e.effectiveTo),
        createdById,
      })),
    })
}

/**
 * Create a new commission override for a staff member
 */
export async function createCommissionOverride(
  configId: string,
  venueId: string,
  data: CreateCommissionOverrideInput,
  createdById: string,
): Promise<any> {
  // Verify config belongs to venue
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, venueId, deletedAt: null },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }

  // La persona tiene que ser del equipo ACTIVO de esta sede; 400 en español (FT-GRAVES T1-hermanos, `idsDelNegocio.ts`).
  await asegurarIdsDelNegocio({ venueId }, { staffIds: [data.staffId] })

  validarExcepcion(data)

  const { effectiveFrom, effectiveTo } = vigencia(data.effectiveFrom ?? new Date(), data.effectiveTo)

  // customRate is required - use 0 when excluding from commissions
  const customRate = data.customRate ?? 0

  const override = await conLaRegla(configId, async tx => {
    await sinOtraIgual(tx, configId, data.staffId, effectiveFrom, effectiveTo)
    return tx.commissionOverride.create({
      data: {
        configId,
        venueId,
        staffId: data.staffId,
        customRate,
        excludeFromCommissions: data.excludeFromCommissions ?? false,
        notes: data.notes,
        effectiveFrom,
        effectiveTo,
        createdById,
      },
      include: { staff: { select: { id: true, firstName: true, lastName: true } } },
    })
  })

  logger.info('Commission override created', {
    overrideId: override.id,
    configId,
    staffId: data.staffId,
    customRate: data.customRate,
    excludeFromCommissions: data.excludeFromCommissions,
    createdById,
  })

  logAction({
    staffId: createdById,
    venueId,
    action: 'COMMISSION_OVERRIDE_CREATED',
    entity: 'CommissionOverride',
    entityId: override.id,
    data: { targetStaffId: data.staffId, customRate: data.customRate, excludeFromCommissions: data.excludeFromCommissions },
  })

  return override
}

// ============================================
// Update Operations
// ============================================

/**
 * Update a commission override
 */
export async function updateCommissionOverride(overrideId: string, venueId: string, data: UpdateCommissionOverrideInput): Promise<any> {
  // Verify override exists and belongs to venue
  const existing = await prisma.commissionOverride.findFirst({
    where: {
      id: overrideId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission override ${overrideId} not found`)
  }

  const updateData: Prisma.CommissionOverrideUpdateInput = {}

  // customRate is required - only update if it's a number, not null
  if (data.customRate !== undefined && data.customRate !== null) {
    updateData.customRate = data.customRate
  }
  if (data.excludeFromCommissions !== undefined) updateData.excludeFromCommissions = data.excludeFromCommissions
  if (data.notes !== undefined) updateData.notes = data.notes
  if (data.effectiveFrom !== undefined) updateData.effectiveFrom = data.effectiveFrom
  if (data.effectiveTo !== undefined) updateData.effectiveTo = data.effectiveTo
  if (data.active !== undefined) updateData.active = data.active

  // Se revisa lo que QUEDA, ya con la regla tomada: dos personas que la editan a la vez no la dejan como ninguna la quiso.
  const override = await conLaRegla(existing.configId, async tx => {
    const hoy = await tx.commissionOverride.findUniqueOrThrow({ where: { id: overrideId } })
    exigirLoQueSeVio(hoy, data.expectedUpdatedAt)
    // Quitarle «Excluir» sin escribir un porcentaje la dejaba callada en el 0 de antes.
    const laDeAntes = hoy.excludeFromCommissions ? Number(hoy.customRate) || undefined : Number(hoy.customRate)
    validarExcepcion({
      customRate: data.customRate === undefined ? laDeAntes : (data.customRate ?? undefined),
      excludeFromCommissions: data.excludeFromCommissions ?? hoy.excludeFromCommissions,
    })
    if (data.effectiveFrom !== undefined || data.effectiveTo !== undefined || data.active) {
      const queda = vigencia(data.effectiveFrom ?? hoy.effectiveFrom, data.effectiveTo === undefined ? hoy.effectiveTo : data.effectiveTo)
      if (data.active ?? hoy.active) await sinOtraIgual(tx, hoy.configId, hoy.staffId, queda.effectiveFrom, queda.effectiveTo, overrideId)
    }
    return tx.commissionOverride.update({
      where: { id: overrideId },
      data: updateData,
      include: { staff: { select: { id: true, firstName: true, lastName: true } } },
    })
  })

  logger.info('Commission override updated', {
    overrideId,
    changes: Object.keys(data),
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_OVERRIDE_UPDATED',
    entity: 'CommissionOverride',
    entityId: overrideId,
    data: { changes: Object.keys(data) },
  })

  return override
}

// ============================================
// Delete Operations
// ============================================

/**
 * Deactivate a commission override
 */
export async function deactivateOverride(overrideId: string, venueId: string): Promise<void> {
  // Verify override exists and belongs to venue
  const existing = await prisma.commissionOverride.findFirst({
    where: {
      id: overrideId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission override ${overrideId} not found`)
  }

  await prisma.commissionOverride.update({
    where: { id: overrideId },
    data: { active: false },
  })

  logger.info('Commission override deactivated', {
    overrideId,
    venueId,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_OVERRIDE_DEACTIVATED',
    entity: 'CommissionOverride',
    entityId: overrideId,
  })
}

/**
 * Delete an override permanently (only if no calculations reference it)
 */
export async function deleteOverride(overrideId: string, venueId: string): Promise<void> {
  // Verify override exists and belongs to venue
  const existing = await prisma.commissionOverride.findFirst({
    where: {
      id: overrideId,
      config: {
        venueId,
        deletedAt: null,
      },
    },
  })

  if (!existing) {
    throw new NotFoundError(`Commission override ${overrideId} not found`)
  }

  await prisma.commissionOverride.delete({
    where: { id: overrideId },
  })

  logger.info('Commission override deleted', {
    overrideId,
    venueId,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'COMMISSION_OVERRIDE_DELETED',
    entity: 'CommissionOverride',
    entityId: overrideId,
  })
}

// ============================================
// Helper Functions
// ============================================

/** Una persona no tiene dos excepciones de la misma regla vigentes a la vez. */
async function sinOtraIgual(
  tx: Prisma.TransactionClient,
  configId: string,
  staffId: string,
  effectiveFrom: Date,
  effectiveTo: Date | null,
  excepto?: string,
): Promise<void> {
  const otra = await tx.commissionOverride.findFirst({
    where: {
      configId,
      staffId,
      active: true,
      id: { not: excepto },
      ...(effectiveTo && { effectiveFrom: { lte: effectiveTo } }),
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: effectiveFrom } }],
    },
    select: { id: true },
  })
  if (otra) throw new BadRequestError('Esta persona ya tiene una excepción en esas fechas. Edita la que ya tiene o cambia la vigencia.')
}

// ============================================
// Bulk Operations
// ============================================

/**
 * Exclude multiple staff members from commissions
 */
export async function bulkExcludeStaff(
  configId: string,
  venueId: string,
  staffIds: string[],
  createdById: string,
  notes?: string,
): Promise<number> {
  // Verify config belongs to venue
  const config = await prisma.commissionConfig.findFirst({
    where: { id: configId, venueId, deletedAt: null },
  })

  if (!config) {
    throw new NotFoundError(`Commission config ${configId} not found`)
  }
  // FT-GRAVES T1-hermanos: TODAS las personas tienen que ser de esta sede, o no se excluye a nadie (`idsDelNegocio.ts`).
  await asegurarIdsDelNegocio({ venueId }, { staffIds })

  let created = 0

  for (const staffId of staffIds) {
    try {
      await conLaRegla(configId, async tx => {
        const ahora = new Date()
        const vigentes = { configId, staffId, active: true, OR: [{ effectiveTo: null }, { effectiveTo: { gte: ahora } }] }
        // De hoy en adelante y sin huecos: la que corre se queda sin fin, y las que venían sobran.
        const deHoy = await tx.commissionOverride.findFirst({ where: { ...vigentes, effectiveFrom: { lte: ahora } }, select: { id: true } })
        await tx.commissionOverride.updateMany({ where: { ...vigentes, id: { not: deHoy?.id } }, data: { active: false } })
        if (deHoy) {
          await tx.commissionOverride.update({ where: { id: deHoy.id }, data: { excludeFromCommissions: true, effectiveTo: null } })
        } else {
          await tx.commissionOverride.create({
            data: {
              configId,
              venueId,
              staffId,
              customRate: 0, // Required field - 0 when excluding from commissions
              excludeFromCommissions: true,
              notes: notes ?? 'Bulk exclusion',
              effectiveFrom: ahora,
              createdById,
            },
          })
        }
      })
      created++
    } catch (error) {
      logger.warn('Failed to create exclusion override', {
        configId,
        staffId,
        error,
      })
    }
  }

  logger.info('Bulk staff exclusion completed', {
    configId,
    requested: staffIds.length,
    created,
    createdById,
  })

  logAction({
    staffId: createdById,
    venueId,
    action: 'COMMISSION_BULK_EXCLUSION',
    entity: 'CommissionOverride',
    data: { configId, requested: staffIds.length, created },
  })

  return created
}
