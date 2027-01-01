/**
 * Qué sucursales son del dueño y a dónde entra. Es una frontera de permisos: la lista que sale de aquí es la que el panel de varios
 * negocios suma, así que ante la duda devuelve MENOS sucursales. Lee la base en cada llamada: quien deja de ser dueño deja de ver.
 */
import type { Prisma, VenueStatus } from '@prisma/client'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { REAL_VENUE_SQL, VENUE_HAS_MONEY_SQL } from '@/services/crm/realVenueSql'
import { SIN_ALMACENES } from '@/services/venueSalesGuard'
import prisma from '@/utils/prismaClient'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'

export interface SucursalDelPanel {
  id: string
  name: string
  slug: string
  organizationId: string
  organizationName: string
  timezone: string
  currency: string
  status: VenueStatus
}

export interface BusinessPanel {
  /** A dónde entra; `null` = a donde entra hoy. */
  entry: { kind: 'ALL' } | { kind: 'ORGANIZATION'; organizationId: string } | null
  organizations: { id: string; name: string }[]
}

/**
 * La regla del login, en un solo lugar: organizaciones con OWNER; si no hay ninguna, las de sus fichas OWNER donde su membresía sigue
 * activa (las que `esDuenoDeLaOrganizacion` acepta). `organizations` son sus membresías ACTIVAS y `venues` sus fichas ACTIVAS.
 */
export function organizacionesDelDueno(
  organizations: { organizationId: string; role: string }[],
  venues: { role: string; venue: { organizationId: string } }[],
): string[] {
  const conOwner = organizations.filter(o => o.role === 'OWNER').map(o => o.organizationId)
  if (conOwner.length > 0) return conOwner

  const activas = new Set(organizations.map(o => o.organizationId))
  const deSusFichas = new Set(venues.filter(v => v.role === 'OWNER').map(v => v.venue.organizationId))
  return [...deSusFichas].filter(id => activas.has(id))
}

export async function leerSucursales(where: Prisma.VenueWhereInput): Promise<SucursalDelPanel[]> {
  const venues = await prisma.venue.findMany({
    // Suspender y cerrar apagan `active`; lo apagado por otra razón no se enseña.
    where: { AND: [where, SIN_ALMACENES, { OR: [{ active: true }, { status: { in: NON_OPERATIONAL_VENUE_STATUSES } }] }] },
    select: {
      id: true,
      name: true,
      slug: true,
      organizationId: true,
      organization: { select: { name: true } },
      timezone: true,
      currency: true,
      status: true,
    },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  })
  return venues.map(({ organization, timezone, ...venue }) => ({
    ...venue,
    organizationName: organization.name,
    timezone: zonaDelCalculo(timezone),
  }))
}

/** Sólo donde es dueño; sin almacenes; activas, suspendidas y cerradas. Vacío si su sesión no es de dueño. */
export async function sucursalesDelDueno(staffId: string): Promise<SucursalDelPanel[]> {
  // Las mismas filas con las que `/auth/status` decide el rol de la sesión.
  const staff = await prisma.staff.findUnique({
    where: { id: staffId, active: true },
    select: {
      organizations: { where: { isActive: true, leftAt: null }, select: { organizationId: true, role: true } },
      venues: { where: { active: true }, select: { role: true, venueId: true, venue: { select: { organizationId: true } } } },
    },
  })
  if (!staff || staff.venues.some(v => v.role === 'SUPERADMIN')) return []
  const propias = staff.venues.filter(v => v.role === 'OWNER').map(v => v.venueId)
  if (propias.length === 0) return []

  // Una ficha OWNER fuera de esas organizaciones suma sólo esa sucursal.
  return leerSucursales({
    OR: [{ organizationId: { in: organizacionesDelDueno(staff.organizations, staff.venues) } }, { id: { in: propias } }],
  })
}

/** Todas las de una organización, sin almacenes: para el SUPERADMIN. Quien llama ya comprobó que lo es. */
export function sucursalesDeLaOrganizacion(orgId: string): Promise<SucursalDelPanel[]> {
  return leerSucursales({ organizationId: orgId })
}

/** El negocio de cada una que ya vendió. `REAL_VENUE_SQL` deja pasar las cerradas: se ven en el panel, pero no deciden a dónde se entra. */
export function lasQueYaVendieron(sucursales: SucursalDelPanel[]): Promise<{ organizationId: string }[]> {
  const noCerradas = sucursales.filter(s => s.status !== 'CLOSED').map(s => s.id)
  return prisma.$queryRaw<{ organizationId: string }[]>`
    SELECT v."organizationId" FROM "Venue" v
    WHERE v."id" = ANY(${noCerradas}::text[]) AND ${REAL_VENUE_SQL} AND ${VENUE_HAS_MONEY_SQL}`
}

/**
 * Entra a la pantalla de varios negocios quien tiene 2 o más sucursales sin cerrar (la suspendida cuenta) que ya vendieron, y ningún negocio
 * con marca blanca.
 */
export async function panelDeLaSesion(staffId: string, organizacionesConMarcaBlanca: Set<string>): Promise<BusinessPanel> {
  const sucursales = await sucursalesDelDueno(staffId)
  const organizations = [...new Map(sucursales.map(s => [s.organizationId, s.organizationName]))]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'))
  if (organizations.some(o => organizacionesConMarcaBlanca.has(o.id))) return { entry: null, organizations }

  const yaVendieron = await lasQueYaVendieron(sucursales)
  if (yaVendieron.length < 2) return { entry: null, organizations }

  const [organizationId, ...otras] = new Set(yaVendieron.map(v => v.organizationId))
  return { entry: otras.length > 0 ? { kind: 'ALL' } : { kind: 'ORGANIZATION', organizationId }, organizations }
}
