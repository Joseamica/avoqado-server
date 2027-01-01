// src/services/dashboard/activity-log.service.ts

/**
 * Activity Log Service
 *
 * Centralized utility for writing and querying audit trail entries.
 * - logAction(): Best-effort writer — NEVER throws
 * - queryActivityLogs(): Paginated query for the API
 * - getDistinctActions(): Unique action strings for filter dropdowns
 */

import prisma from '../../utils/prismaClient'
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { fromZonedTime } from 'date-fns-tz'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '../../utils/diaDeNegocio'
import { personSearchWhere } from '../../mcp/personSearch'
import { normalizeLegacyActivityActor, preserveUnknownStaffId } from '../../lib/activityAuditActor'
import { personasDeLaBitacora } from './activityLog.personas'

export interface LogActionParams {
  staffId?: string | null
  venueId?: string | null
  /**
   * S15 (spec 2026-09-17 § 9.1) — a qué ORGANIZACIÓN pertenece el asiento.
   *
   * 🔴 La columna existe desde hace tiempo en `ActivityLog` y NADIE la escribía. Importa para
   * los asientos de PLATAFORMA (una ficha de campaña de lanzamiento, por ejemplo), que tienen
   * `venueId` nulo por definición y sin esto quedan sin a quién atribuirlos.
   *
   * Aditivo: omitirlo guarda `null`, que es exactamente lo que guardaban los 200+ llamadores
   * anteriores. Hay prueba de las dos cosas, y también de que el reintento sin actor lo conserva.
   */
  organizationId?: string | null
  action: string
  entity?: string
  entityId?: string
  data?: Prisma.InputJsonValue
  ipAddress?: string
  userAgent?: string
}

/**
 * Best-effort audit log writer.
 * Wraps prisma.activityLog.create() in try/catch — NEVER throws.
 * Callers may await it when they need audit persistence attempted before
 * returning a response.
 */
export async function logAction(params: LogActionParams): Promise<void> {
  // Normalize sentinel actor strings (SYSTEM, CUSTOMER, etc.) to null so we
  // don't trip the ActivityLog_staffId_fkey constraint. The action itself
  // (e.g. RESERVATION_NO_SHOW) records what happened; the absence of staffId
  // already signals "no human did this".
  //
  // Fuera del try a propósito: el catch lo necesita para los reintentos.
  const { staffId, data } = normalizeLegacyActivityActor(params.staffId, params.data)
  // 🔴 La organización viaja en TODOS los intentos: el asiento que más falta hace —un token de alguien ya borrado— es justo
  // el que no puede quedarse sin a quién atribuirlo.
  const escribir = (actor: string | null, datos: Prisma.InputJsonValue | undefined) =>
    prisma.activityLog.create({
      data: {
        staffId: actor,
        venueId: params.venueId ?? null,
        organizationId: params.organizationId ?? null,
        action: params.action,
        entity: params.entity ?? null,
        entityId: params.entityId ?? null,
        data: datos,
        ipAddress: params.ipAddress ?? null,
        userAgent: params.userAgent ?? null,
      },
    })

  try {
    await escribir(staffId, data)
  } catch (error) {
    // 🔴 Un actor que ya no existe NO puede costarnos la entrada de auditoría.
    //
    // El caso real: un empleado dado de baja cuyo token sigue vigente intenta
    // algo y recibe 403. El middleware manda su PERMISSION_DENIED a auditar, el
    // FK `ActivityLog_staffId_fkey` revienta, y el intento queda SOLO en el log
    // de texto — justo el registro que se necesita para investigar un acceso
    // indebido. Se reintenta UNA vez sin actor: mejor "alguien sin identificar
    // intentó esto" que ningún rastro. Medido en full-testingv2 2026-08-09.
    // Se compara contra el NOMBRE de la constraint, que es estable, en vez de
    // depender de la forma de `error.meta` (cambia entre versiones de Prisma:
    // unas traen `field_name`, otras `constraint`, y el wrapper puede perderlo).
    const fkMessage = error instanceof Error ? error.message : ''
    const isMissingActorFk = staffId !== null && fkMessage.includes('ActivityLog_staffId_fkey')

    if (isMissingActorFk) {
      // 🔴 D33: varios escritores mandan el id de la ficha persona-sucursal (`StaffVenue.id`) porque su propia tabla
      // (`LoyaltyTransaction`, `Discount`, `CreditTransaction`…) apunta ahí. Antes de rendirse se firma con la persona de esa
      // ficha: así «Ajustar puntos» y los demás dicen quién fue, sin tocar a cada llamador. Sólo cuesta en el camino que ya
      // falló. Si la consulta falla o la ficha ya no existe, se sigue al reintento sin actor de siempre.
      let personaDeLaFicha: string | null = null
      try {
        personaDeLaFicha = (await prisma.staffVenue.findUnique({ where: { id: staffId }, select: { staffId: true } }))?.staffId ?? null
      } catch {
        // `logAction` nunca lanza: sin la consulta, se sigue al reintento sin actor
      }
      if (personaDeLaFicha) {
        try {
          await escribir(personaDeLaFicha, data)
          return
        } catch (errorConPersona) {
          // Sólo un rechazo de la MISMA llave prueba que no se escribió. Con cualquier otro error (p. ej. se perdió la
          // respuesta) el asiento firmado pudo quedar: escribir otro sin actor lo duplicaría (Codex r2 #1).
          const otraVezLaLlave = errorConPersona instanceof Error && errorConPersona.message.includes('ActivityLog_staffId_fkey')
          if (!otraVezLaLlave) {
            logger.error('[ActivityLog] Failed to write audit log', {
              action: params.action,
              entity: params.entity,
              error: errorConPersona instanceof Error ? errorConPersona.message : 'Unknown error',
            })
            return
          }
        }
      }

      try {
        // El actor desconocido se conserva en `data`: es lo único que queda para rastrear de quién era ese token.
        await escribir(null, preserveUnknownStaffId(params.data, staffId))
        logger.warn('[ActivityLog] Actor desconocido — auditado sin staffId', {
          action: params.action,
          unknownStaffId: staffId,
        })
        return
      } catch {
        // cae al log de error de abajo
      }
    }

    logger.error('[ActivityLog] Failed to write audit log', {
      action: params.action,
      entity: params.entity,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

export interface QueryActivityLogsParams {
  organizationId: string
  venueId?: string
  staffId?: string
  action?: string
  entity?: string
  search?: string
  /** Claves de acción, separadas por coma, cuyo nombre EN PANTALLA contiene `search`: los nombres viven en el panel (hz:a9657299:D5). */
  searchActions?: string
  startDate?: string
  endDate?: string
  page?: number
  pageSize?: number
  /**
   * Sólo acciones que empiezan así. La bitácora del catálogo maestro pasa `CATALOG_` para no enseñar la de TODA la
   * organización (cobros, accesos, caja) a quien sólo puede leer el catálogo (hz:b18b3ed3:D3).
   */
  actionPrefix?: string
}

export interface ActivityLogEntry {
  id: string
  action: string
  entity: string | null
  entityId: string | null
  data: unknown
  ipAddress: string | null
  createdAt: Date
  staff: { id: string; firstName: string; lastName: string } | null
  venueName: string
}

export interface PaginatedActivityLogs {
  logs: ActivityLogEntry[]
  /** Permisos 4e-3 (hz:1c2e2347:D7): membresía de cada persona que viene en `data` → «Nombre Apellido». `data` conserva el id. */
  personas: Record<string, string>
  pagination: {
    page: number
    pageSize: number
    total: number
    totalPages: number
  }
}

/** Build the authoritative tenant predicate shared by organization list/dropdown queries. */
export function buildOrganizationActivityLogTenantScope(organizationId: string, venueIds: string[]): Prisma.ActivityLogWhereInput {
  // Classified rows use organizationId; only legacy null-attribution rows may
  // fall back to the organization's current venue set.
  return {
    OR: [{ organizationId }, { organizationId: null, venueId: { in: venueIds } }],
  }
}

/** Lo que busca la caja «Buscar por acción, persona o dato…»: la clave, la entidad o su id, quién lo hizo y las acciones que el panel reconoció por su nombre. */
function busquedaEnLaBitacora(search: string, searchActions?: string): Prisma.ActivityLogWhereInput[] {
  // La ruta del exporte no valida su query: un parámetro repetido llega como arreglo y se ignora.
  const acciones = typeof searchActions === 'string' ? searchActions.split(',').filter(Boolean) : []
  return [
    { action: { contains: search, mode: 'insensitive' } },
    { entity: { contains: search, mode: 'insensitive' } },
    { entityId: { contains: search, mode: 'insensitive' } },
    { staff: personSearchWhere(search) },
    ...(acciones.length > 0 ? [{ action: { in: acciones } }] : []),
  ]
}

/** Build organization scope and user filters without allowing either OR to replace the other. */
export function buildOrganizationActivityLogWhere(params: QueryActivityLogsParams, venueIds: string[]): Prisma.ActivityLogWhereInput {
  const and: Prisma.ActivityLogWhereInput[] = [buildOrganizationActivityLogTenantScope(params.organizationId, venueIds)]

  if (params.venueId) {
    and.push({ venueId: params.venueId })
    // An explicit venue filter must itself belong to the route organization;
    // this remains defense-in-depth even for newly classified rows.
    and.push({ venueId: { in: venueIds } })
  }
  if (params.actionPrefix) and.push({ action: { startsWith: params.actionPrefix } })
  if (params.staffId) and.push({ staffId: params.staffId })
  if (params.action) and.push({ action: params.action })
  if (params.entity) and.push({ entity: params.entity })
  if (params.search) {
    and.push({ OR: busquedaEnLaBitacora(params.search, params.searchActions) })
  }
  if (params.startDate || params.endDate) {
    const createdAt: Prisma.DateTimeFilter = {}
    if (params.startDate) createdAt.gte = new Date(params.startDate)
    if (params.endDate) createdAt.lte = new Date(params.endDate)
    and.push({ createdAt })
  }

  return { AND: and }
}

/** Query activity logs for one organization with classified + legacy compatibility. */
export async function queryActivityLogs(params: QueryActivityLogsParams): Promise<PaginatedActivityLogs> {
  const { organizationId, page = 1, pageSize = 25 } = params

  const orgVenues = await prisma.venue.findMany({
    where: { organizationId },
    select: { id: true, name: true },
  })
  const venueIds = orgVenues.map(v => v.id)
  const venueNameMap = new Map(orgVenues.map(v => [v.id, v.name]))
  // No zero-venue early return: H1 organization-level audit rows have no venue
  // and must remain visible to the corporate audit screen.
  const where = buildOrganizationActivityLogWhere(params, venueIds)

  // Count + fetch in parallel
  const [total, logs] = await Promise.all([
    prisma.activityLog.count({ where }),
    prisma.activityLog.findMany({
      where,
      include: {
        staff: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
      // `id` is the TIEBREAK — keep it. Audit rows are written in bursts (one request touching
      // several entities, a bulk import, a fan-out over a venue's staff), so many land on a
      // byte-identical `createdAt`: prod holds groups of up to 71 across 15,508 rows. Ordering on
      // `createdAt` alone lets Postgres arrange those ties freely, and this list is read
      // page-by-page — a tie group straddling a page boundary drops rows from the audit trail,
      // which is exactly what an auditor cannot afford to silently miss. (Asana 1217127206664238)
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ])

  // Enrich with venue names
  const enrichedLogs: ActivityLogEntry[] = logs.map(log => ({
    id: log.id,
    action: log.action,
    entity: log.entity,
    entityId: log.entityId,
    data: log.data,
    ipAddress: log.ipAddress,
    createdAt: log.createdAt,
    staff: log.staff,
    venueName: log.venueId ? venueNameMap.get(log.venueId) || 'Unknown' : 'Organization',
  }))

  return {
    logs: enrichedLogs,
    personas: await personasDeLaBitacora(logs, { venueId: { in: venueIds } }),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

/**
 * Get distinct action types for an organization's venues.
 * Used for filter dropdowns.
 */
export async function getDistinctActions(organizationId: string, actionPrefix?: string): Promise<string[]> {
  const orgVenues = await prisma.venue.findMany({
    where: { organizationId },
    select: { id: true },
  })

  const venueIds = orgVenues.map(v => v.id)

  const results = await prisma.activityLog.findMany({
    // Reusing the exact tenant predicate keeps dropdown values from disclosing
    // actions that the corresponding organization list can never display.
    where: actionPrefix
      ? { AND: [buildOrganizationActivityLogTenantScope(organizationId, venueIds), { action: { startsWith: actionPrefix } }] }
      : buildOrganizationActivityLogTenantScope(organizationId, venueIds),
    select: { action: true },
    distinct: ['action'],
    orderBy: { action: 'asc' },
  })

  return results.map(r => r.action)
}

// ==========================================
// VENUE-SCOPED — Owner audit log (single venue)
// ==========================================

export interface QueryVenueActivityLogsParams {
  venueId: string
  staffId?: string
  action?: string
  entity?: string
  search?: string
  /** Claves de acción, separadas por coma, cuyo nombre EN PANTALLA contiene `search`: los nombres viven en el panel (hz:a9657299:D5). */
  searchActions?: string
  startDate?: string
  endDate?: string
  /** Día de negocio `AAAA-MM-DD` (de 4:00 a 3:59 del día siguiente): así cuentan los avisos que enlazan aquí. Gana a `startDate`/`endDate`. */
  businessDay?: string
  page?: number
  pageSize?: number
}

/**
 * The filter set, in ONE place. The listing and the export must never diverge: an export
 * that quietly matches a different set of rows than the screen the user is looking at is a
 * bug nobody reports, because the file looks plausible.
 */
export function buildVenueActivityLogWhere(params: QueryVenueActivityLogsParams, venueTimezone?: string | null): Record<string, unknown> {
  const where: Record<string, unknown> = { venueId: params.venueId }
  if (params.staffId) where.staffId = params.staffId
  if (params.action) where.action = params.action
  if (params.entity) where.entity = params.entity
  if (params.search) {
    where.OR = busquedaEnLaBitacora(params.search, params.searchActions)
  }
  const venueTz = venueTimezone || 'America/Mexico_City'
  if (params.businessDay) {
    where.createdAt = { gte: inicioDelDiaDeNegocio(params.businessDay, venueTz), lte: finDelDiaDeNegocio(params.businessDay, venueTz) }
  } else if (params.startDate || params.endDate) {
    // Parse the bare YYYY-MM-DD in the VENUE timezone (pass a STRING, not new Date()) so a
    // venue-local day range is correct under any host TZ (prod runs UTC). See critical-warnings.md.
    const createdAt: Record<string, Date> = {}
    if (params.startDate) createdAt.gte = fromZonedTime(`${params.startDate}T00:00:00.000`, venueTz)
    if (params.endDate) createdAt.lte = fromZonedTime(`${params.endDate}T23:59:59.999`, venueTz)
    where.createdAt = createdAt
  }
  return where
}

/** Query activity logs for ONE venue with filters + pagination. */
export async function queryVenueActivityLogs(params: QueryVenueActivityLogsParams): Promise<PaginatedActivityLogs> {
  const { venueId, page = 1, pageSize = 25 } = params

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true, name: true, timezone: true } })
  if (!venue) {
    return { logs: [], personas: {}, pagination: { page, pageSize, total: 0, totalPages: 0 } }
  }

  const where = buildVenueActivityLogWhere(params, venue.timezone)

  const [total, logs] = await Promise.all([
    prisma.activityLog.count({ where: where as any }),
    prisma.activityLog.findMany({
      where: where as any,
      include: { staff: { select: { id: true, firstName: true, lastName: true } } },
      // `id` is the TIEBREAK — see `queryActivityLogs` above; this is the owner audit screen.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ])

  const enrichedLogs: ActivityLogEntry[] = logs.map(log => ({
    id: log.id,
    action: log.action,
    entity: log.entity,
    entityId: log.entityId,
    data: log.data,
    ipAddress: log.ipAddress,
    createdAt: log.createdAt,
    staff: log.staff,
    venueName: venue.name,
  }))

  return {
    logs: enrichedLogs,
    personas: await personasDeLaBitacora(logs, { venueId }),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  }
}

/**
 * Every matching row for an export, capped. Deliberately NOT paginated: an export that
 * silently returns page 1 is worse than one that refuses, so the caller counts first and
 * rejects over the cap rather than truncating.
 *
 * `orderBy` carries `id` as a tiebreaker — two rows written in the same millisecond would
 * otherwise come back in arbitrary order, and a file whose row order changes between
 * downloads is indefensible in front of an auditor.
 */
export async function fetchVenueActivityLogsForExport(
  params: QueryVenueActivityLogsParams & { cap: number },
): Promise<Pick<PaginatedActivityLogs, 'logs' | 'personas'>> {
  const venue = await prisma.venue.findUnique({ where: { id: params.venueId }, select: { name: true, timezone: true } })
  if (!venue) return { logs: [], personas: {} }

  const logs = await prisma.activityLog.findMany({
    where: buildVenueActivityLogWhere(params, venue.timezone),
    include: { staff: { select: { id: true, firstName: true, lastName: true } } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: params.cap,
  })

  const entries = logs.map(log => ({
    id: log.id,
    action: log.action,
    entity: log.entity,
    entityId: log.entityId,
    data: log.data,
    ipAddress: log.ipAddress,
    createdAt: log.createdAt,
    staff: log.staff,
    venueName: venue.name,
  }))
  return { logs: entries, personas: await personasDeLaBitacora(logs, { venueId: params.venueId }) }
}

/** Row count for the same filters, so the caller can refuse before building a huge file. */
export async function countVenueActivityLogsForExport(params: QueryVenueActivityLogsParams): Promise<number> {
  const venue = await prisma.venue.findUnique({ where: { id: params.venueId }, select: { timezone: true } })
  return prisma.activityLog.count({ where: buildVenueActivityLogWhere(params, venue?.timezone) as never })
}

/** Distinct action strings for ONE venue (filter dropdown). */
export async function getVenueDistinctActions(venueId: string): Promise<string[]> {
  const results = await prisma.activityLog.findMany({
    where: { venueId },
    select: { action: true },
    distinct: ['action'],
    orderBy: { action: 'asc' },
  })
  return results.map(r => r.action)
}

/** Distinct entity strings for ONE venue (filter dropdown). */
export async function getVenueDistinctEntities(venueId: string): Promise<string[]> {
  const results = await prisma.activityLog.findMany({
    where: { venueId, entity: { not: null } },
    select: { entity: true },
    distinct: ['entity'],
    orderBy: { entity: 'asc' },
  })
  return results.map(r => r.entity!).filter(Boolean)
}

// ==========================================
// SUPERADMIN — Global Activity Logs
// ==========================================

export interface SuperadminQueryActivityLogsParams {
  organizationId?: string
  venueId?: string
  staffId?: string
  action?: string
  entity?: string
  search?: string
  startDate?: string
  endDate?: string
  page?: number
  pageSize?: number
}

export interface SuperadminActivityLogEntry extends ActivityLogEntry {
  venueId: string | null
  organizationName: string | null
}

export interface PaginatedSuperadminActivityLogs {
  logs: SuperadminActivityLogEntry[]
  pagination: {
    page: number
    pageSize: number
    total: number
    totalPages: number
  }
}

/**
 * Query activity logs across ALL venues (superadmin only).
 * Optionally filter by organization or venue.
 */
export async function querySuperadminActivityLogs(params: SuperadminQueryActivityLogsParams): Promise<PaginatedSuperadminActivityLogs> {
  const { page = 1, pageSize = 50 } = params

  // Build where clause (no org scoping — all logs visible)
  const where: Record<string, unknown> = {}

  // If filtering by org, get that org's venue IDs
  if (params.organizationId) {
    const orgVenues = await prisma.venue.findMany({
      where: { organizationId: params.organizationId },
      select: { id: true },
    })
    where.venueId = { in: orgVenues.map(v => v.id) }
  }

  if (params.venueId) {
    where.venueId = params.venueId
  }

  if (params.staffId) {
    where.staffId = params.staffId
  }

  if (params.action) {
    where.action = params.action
  }

  if (params.entity) {
    where.entity = params.entity
  }

  if (params.search) {
    where.OR = [
      { action: { contains: params.search, mode: 'insensitive' } },
      { entity: { contains: params.search, mode: 'insensitive' } },
      { entityId: { contains: params.search, mode: 'insensitive' } },
    ]
  }

  if (params.startDate || params.endDate) {
    const createdAt: Record<string, Date> = {}
    if (params.startDate) createdAt.gte = new Date(params.startDate)
    if (params.endDate) createdAt.lte = new Date(params.endDate)
    where.createdAt = createdAt
  }

  // Count + fetch in parallel
  const [total, logs] = await Promise.all([
    prisma.activityLog.count({ where: where as any }),
    prisma.activityLog.findMany({
      where: where as any,
      include: {
        staff: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
      // `id` is the TIEBREAK — see `queryActivityLogs` above. Same bulk-write ties, no venue scoping.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
  ])

  // Collect unique venueIds to batch-fetch venue + org names
  const venueIds = [...new Set(logs.map(l => l.venueId).filter(Boolean))] as string[]
  const venues =
    venueIds.length > 0
      ? await prisma.venue.findMany({
          where: { id: { in: venueIds } },
          select: { id: true, name: true, organization: { select: { name: true } } },
        })
      : []

  const venueMap = new Map(venues.map(v => [v.id, { name: v.name, orgName: v.organization?.name ?? null }]))

  const enrichedLogs: SuperadminActivityLogEntry[] = logs.map(log => {
    const venueInfo = log.venueId ? venueMap.get(log.venueId) : null
    return {
      id: log.id,
      action: log.action,
      entity: log.entity,
      entityId: log.entityId,
      data: log.data,
      ipAddress: log.ipAddress,
      createdAt: log.createdAt,
      staff: log.staff,
      venueId: log.venueId,
      venueName: venueInfo?.name ?? (log.venueId ? 'Unknown' : 'Organization'),
      organizationName: venueInfo?.orgName ?? null,
    }
  })

  return {
    logs: enrichedLogs,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

/**
 * Get distinct action types across ALL venues (superadmin only).
 */
export async function getSuperadminDistinctActions(): Promise<string[]> {
  const results = await prisma.activityLog.findMany({
    select: { action: true },
    distinct: ['action'],
    orderBy: { action: 'asc' },
  })

  return results.map(r => r.action)
}

/**
 * Get distinct entities across ALL venues (superadmin only).
 */
export async function getSuperadminDistinctEntities(): Promise<string[]> {
  const results = await prisma.activityLog.findMany({
    where: { entity: { not: null } },
    select: { entity: true },
    distinct: ['entity'],
    orderBy: { entity: 'asc' },
  })

  return results.map(r => r.entity!).filter(Boolean)
}
