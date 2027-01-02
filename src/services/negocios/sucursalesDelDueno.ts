/**
 * Qué sucursales son del dueño y a dónde entra. Es una frontera de permisos: la lista que sale de aquí es la que el panel de varios
 * negocios suma, así que ante la duda devuelve MENOS sucursales. Lee la base en cada llamada: quien deja de ser dueño deja de ver.
 */
import type { Prisma, VenueStatus } from '@prisma/client'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { REAL_VENUE_SQL, VENUE_HAS_MONEY_SQL } from '@/services/crm/realVenueSql'
import { esDuenoDeLaOrganizacion } from '@/services/staffOrganization.service'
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

/** Los negocios de los que es dueña: la regla de `esDuenoDeLaOrganizacion` sobre sus membresías VIGENTES, ya leídas. */
export function organizacionesDelDueno(organizations: { organizationId: string; role: string }[]): string[] {
  return organizations.filter(o => o.role === 'OWNER').map(o => o.organizationId)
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

/** Todas las de sus negocios y, sueltas, las que tienen su ficha OWNER; sin almacenes; activas, suspendidas y cerradas. */
export async function sucursalesDelDueno(staffId: string): Promise<SucursalDelPanel[]> {
  // Las mismas filas con las que `/auth/status` decide el rol de la sesión.
  const staff = await prisma.staff.findUnique({
    where: { id: staffId, active: true },
    select: {
      organizations: { where: { isActive: true, leftAt: null }, select: { organizationId: true, role: true } },
      venues: { where: { active: true }, select: { role: true, venueId: true } },
    },
  })
  if (!staff || staff.venues.some(v => v.role === 'SUPERADMIN')) return []
  const negocios = organizacionesDelDueno(staff.organizations)
  const sueltas = staff.venues.filter(v => v.role === 'OWNER').map(v => v.venueId)
  if (negocios.length === 0 && sueltas.length === 0) return []
  return leerSucursales({ OR: [{ organizationId: { in: negocios } }, { id: { in: sueltas } }] })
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
  // Dueña de dos sucursales de un negocio ajeno: las ve juntas, pero la pantalla del negocio no es suya (hz:0817eb11:D2).
  const esSuNegocio = otras.length === 0 && (await esDuenoDeLaOrganizacion(staffId, organizationId))
  return { entry: esSuNegocio ? { kind: 'ORGANIZATION', organizationId } : { kind: 'ALL' }, organizations }
}
