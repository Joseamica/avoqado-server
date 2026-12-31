/**
 * Commission Resolution Service
 *
 * Resolves the effective commission configs for a venue using inheritance:
 * 1. If venue has its own configs IN FORCE → use those (venue wins entirely)
 * 2. If venue has none in force → fall back to OrganizationCommissionConfigs (orgId set, venueId null)
 *
 * Same pattern as getEffectivePaymentConfig() — no merge, venue replaces org entirely.
 */

import { Prisma } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import { NotFoundError } from '../../../errors/AppError'
import { logAction } from '../activity-log.service'
import { writeLegacyActivityAuditTx } from '../../activityAudit.service'
import { validarTasasDelEsquema } from './tasasDelEsquema'
import { personasElegidasAGuardar } from './personasElegidas'
import { rechazarCambiosConComisiones, sinLoQueNoCambia, soloCamposDelEsquema } from './cambiosConComisiones'
import { validarVigencia, validateAttendanceRule } from './commission-config.service'
import { asegurarIdsDelNegocio, exigirCategorias } from './idsDelNegocio'
import { ORDEN_DE_ESQUEMAS } from './duenoDeCategorias'
import { nivelesAlCrear, nivelesAlPasarANiveles, nivelesParaGuardar, reemplazarNiveles } from './nivelesDelEsquema'
import { conReemplazadoPor } from './reemplazadoPor'
import { estadoDeVigencia } from './vigencia'

export type CommissionConfigSource = 'venue' | 'organization'

export interface ResolvedCommissionConfig {
  config: any // CommissionConfig with relations
  source: CommissionConfigSource
}

/**
 * Get organizationId from venueId
 */
async function getOrgIdFromVenue(venueId: string): Promise<string> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true },
  })
  if (!venue) throw new NotFoundError('Venue not found')
  return venue.organizationId
}

const configInclude = {
  tiers: { where: { active: true }, orderBy: { tierLevel: 'asc' as const } },
  milestones: { where: { active: true } },
  overrides: { where: { active: true } },
}

/**
 * Las comisiones que ve una sucursal: las suyas y, si NINGUNA suya está dentro de sus fechas, también las del negocio, que son las que
 * pagan. Las suyas vencidas o por empezar se siguen mandando: sin ellas desaparecerían del panel y no habría dónde cambiarles la fecha
 * (hz:523de63d:D2).
 */
export async function getEffectiveCommissionConfigs(venueId: string): Promise<ResolvedCommissionConfig[]> {
  // 1. Check venue-level configs
  const venueConfigs = await prisma.commissionConfig.findMany({
    where: { venueId, active: true, deletedAt: null },
    include: configInclude,
    orderBy: ORDEN_DE_ESQUEMAS,
  })

  const propias = venueConfigs.map(c => ({ config: c, source: 'venue' as const }))
  if (venueConfigs.some(c => estadoDeVigencia(c) === 'ACTIVE')) return propias

  // 2. Fallback: org-level configs
  const organizationId = await getOrgIdFromVenue(venueId)

  const orgConfigs = await prisma.commissionConfig.findMany({
    where: { orgId: organizationId, venueId: null, active: true, deletedAt: null },
    include: configInclude,
    orderBy: ORDEN_DE_ESQUEMAS,
  })

  return [...propias, ...orgConfigs.map(c => ({ config: c, source: 'organization' as const }))]
}

// ==========================================
// ORG-LEVEL CONFIG CRUD
// ==========================================

/**
 * Get all org-level commission configs
 */
export async function getOrgCommissionConfigs(venueId: string) {
  const organizationId = await getOrgIdFromVenue(venueId)

  const esquemas = await prisma.commissionConfig.findMany({
    where: { orgId: organizationId, venueId: null, deletedAt: null },
    include: configInclude,
    orderBy: ORDEN_DE_ESQUEMAS,
  })
  return conReemplazadoPor(esquemas) // el reemplazo es de la sede: aquí siempre `null`, mismo contrato que la lista de la sede
}

/**
 * Create an org-level commission config
 */
export async function createOrgCommissionConfig(venueId: string, cuerpo: unknown, createdById: string) {
  // FT-GRAVES T1: sólo la lista blanca de la sede. Antes el cuerpo iba tal cual: elegía el id, nacía borrado o creaba filas
  // anidadas en otro negocio.
  const data = soloCamposDelEsquema(cuerpo)
  // Final-fijo-niveles (fase 3): esta ruta no validaba ninguna tasa — un fijo de $5 con niveles quedaba como 500 %.
  validarTasasDelEsquema(data)
  validateAttendanceRule(data)
  validarVigencia(data)
  // S-NIVELES-ATÓMICO: un TIERED nace con sus niveles (formato de `/tiers/batch`), o no nace.
  const niveles = nivelesAlCrear(data.calcType, (cuerpo as { tiers?: unknown } | null)?.tiers, data.useGoalAsTier)
  const organizationId = await getOrgIdFromVenue(venueId)
  // D-ELEGIDOS: sólo personas del equipo de la ORGANIZACIÓN (alguna de sus sedes), sin repetidos.
  exigirCategorias(data)
  const elegidos = await personasElegidasAGuardar(data, { organizationId })
  await asegurarIdsDelNegocio({ organizationId }, { categoryIds: data.categoryIds }) // de alguna de SUS sedes (T1-hermanos)

  // El esquema y sus niveles en UNA transacción: si un nivel falla, no queda un esquema plano que pague.
  const result = await prisma.$transaction(async tx => {
    const creado = await tx.commissionConfig.create({
      data: {
        ...data,
        roleRates: data.roleRates ?? Prisma.JsonNull,
        ...elegidos,
        orgId: organizationId,
        venueId: null, // Org-level: no venue
        createdById,
      } as Prisma.CommissionConfigUncheckedCreateInput,
    })
    if (niveles) await tx.commissionTier.createMany({ data: nivelesParaGuardar(creado.id, niveles) })
    return tx.commissionConfig.findUniqueOrThrow({ where: { id: creado.id }, include: configInclude })
  })

  logAction({
    staffId: createdById,
    venueId,
    action: 'ORG_COMMISSION_CONFIG_CREATED',
    entity: 'CommissionConfig',
    entityId: result.id,
    data: { name: data.name, ...(niveles ? { niveles: niveles.length } : {}) },
  })

  return result
}

/**
 * Update an org-level commission config
 */
export async function updateOrgCommissionConfig(venueId: string, configId: string, cuerpo: unknown, actorId?: string) {
  const organizationId = await getOrgIdFromVenue(venueId)

  // Verify config belongs to this org and is org-level
  const existing = await prisma.commissionConfig.findFirst({
    where: { id: configId, orgId: organizationId, venueId: null, deletedAt: null },
    include: { _count: { select: { calculations: true } } },
  })
  if (!existing) throw new NotFoundError('Org commission config not found')
  // FT-GRAVES T1: la lista blanca de la sede (antes el cuerpo iba tal cual y movía el esquema de organización o de negocio) y el
  // mismo candado: con comisiones calculadas no cambia la tasa, el tipo, a quién ni cuándo (`cambiosConComisiones.ts`).
  const data = sinLoQueNoCambia(soloCamposDelEsquema(cuerpo, { conActive: true }), existing)
  rechazarCambiosConComisiones(data, existing, existing._count.calculations)
  validateAttendanceRule(data)
  validarVigencia(data, existing)
  validarTasasDelEsquema(data, existing) // lo que QUEDA (final-fijo-niveles, fase 3)
  exigirCategorias(data, existing)
  const elegidos = await personasElegidasAGuardar(data, { organizationId }, existing)
  await asegurarIdsDelNegocio({ organizationId }, { categoryIds: data.categoryIds }) // de alguna de SUS sedes (T1-hermanos)
  const nivelesNuevos = nivelesAlPasarANiveles(
    data.calcType,
    existing.calcType,
    (cuerpo as { tiers?: unknown } | null)?.tiers,
    data.useGoalAsTier ?? existing.useGoalAsTier,
  )

  // El cambio y su ActivityLog (con quién lo hizo) en la MISMA transacción.
  return prisma.$transaction(async tx => {
    await tx.commissionConfig.update({
      where: { id: configId },
      data: {
        ...data,
        ...(data.roleRates === null ? { roleRates: Prisma.JsonNull } : {}),
        ...elegidos,
      } as Prisma.CommissionConfigUncheckedUpdateInput,
    })
    // Con la regla ya tomada: dos personas a la vez no dejan revueltos los niveles de las dos.
    if (nivelesNuevos?.length) await reemplazarNiveles(tx, configId, nivelesNuevos)
    await writeLegacyActivityAuditTx(tx, {
      staffId: actorId ?? null,
      venueId,
      action: 'ORG_COMMISSION_CONFIG_UPDATED',
      entity: 'CommissionConfig',
      entityId: configId,
      data: { changes: Object.keys(data), ...(data.active !== undefined ? { active: data.active } : {}) },
    })
    return tx.commissionConfig.findUniqueOrThrow({ where: { id: configId }, include: configInclude })
  })
}

/**
 * Soft-delete an org-level commission config
 */
export async function deleteOrgCommissionConfig(venueId: string, configId: string, deletedBy: string) {
  const organizationId = await getOrgIdFromVenue(venueId)

  const existing = await prisma.commissionConfig.findFirst({
    where: { id: configId, orgId: organizationId, venueId: null },
  })
  if (!existing) throw new NotFoundError('Org commission config not found')

  const result = await prisma.commissionConfig.update({
    where: { id: configId },
    data: { active: false, deletedAt: new Date(), deletedBy },
  })

  logAction({
    staffId: deletedBy,
    venueId,
    action: 'ORG_COMMISSION_CONFIG_DELETED',
    entity: 'CommissionConfig',
    entityId: configId,
  })

  return result
}
