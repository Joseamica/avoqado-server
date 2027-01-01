/**
 * Las sucursales que una persona ve juntas sin ser su dueño: donde trabaja y ya ve reportes. Es una frontera de permisos: ante la duda son
 * MENOS sucursales, y si algo no se puede leer truena (nunca contesta con las que sí). Lee la base en cada llamada, nunca el token.
 */
import logger from '@/config/logger'
import { evaluatePermissionList } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL } from '@/lib/permisosDelRol'
import { resolveStaffVenuePermissions } from '@/lib/resolveEffectivePermissions'
import { OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { panelEnSucursales } from '@/services/access/accesoAlPanel'
import { venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import { leerMarcaBlancaDeSucursales } from '@/services/access/marcaBlanca'
import {
  lasQueYaVendieron,
  leerSucursales,
  organizacionesDelDueno,
  sucursalesDelDueno,
  type SucursalDelPanel,
} from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'

interface DelGerente {
  sucursales: SucursalDelPanel[]
  /** Cuántas más tendría si su sucursal estuviera en Pro. */
  sinPlan: number
}

/** Lo que se le pide a la sucursal y no a la persona: que opere, que venda, sin marca blanca y en Pro. La ruta y la sesión preguntan aquí. */
async function lasQueSeVenJuntas(venueIds: string[]): Promise<DelGerente> {
  if (venueIds.length === 0) return { sucursales: [], sinPlan: 0 }
  const [operan, marcaBlanca] = await Promise.all([
    leerSucursales({ id: { in: venueIds }, status: { in: OPERATIONAL_VENUE_STATUSES } }),
    leerMarcaBlancaDeSucursales(prisma, venueIds),
  ])
  const candidatas = operan.filter(s => marcaBlanca.get(s.id) === null)
  const enPro = await venuesWithFeatureAccess(
    candidatas.map(s => s.id),
    'ADVANCED_REPORTS',
  )
  const sucursales = candidatas.filter(s => enPro.has(s.id))
  return { sucursales, sinPlan: candidatas.length - sucursales.length }
}

async function leerDelGerente(staffId: string): Promise<DelGerente & { permisos: Map<string, string[]> }> {
  // Las mismas filas que `sucursalesDelDueno` y `/auth/status`.
  const staff = await prisma.staff.findUnique({
    where: { id: staffId, active: true },
    select: {
      organizations: { where: { isActive: true, leftAt: null }, select: { organizationId: true, role: true } },
      venues: {
        where: { active: true },
        select: { role: true, venueId: true, permissionSetId: true, permissionSet: true, venue: { select: { organizationId: true } } },
      },
    },
  })
  const permisos = new Map<string, string[]>()
  const ninguna = { sucursales: [], sinPlan: 0, permisos }
  if (!staff || staff.venues.some(v => v.role === 'SUPERADMIN')) return ninguna

  // Lo suyo no es «de gerente», aunque su ficha ahí diga ADMINISTRADOR.
  const negociosSuyos = new Set(organizacionesDelDueno(staff.organizations, staff.venues))
  const fichas = staff.venues.filter(f => f.role !== 'OWNER' && !negociosSuyos.has(f.venue.organizationId))
  if (fichas.length === 0) return ninguna

  const puestos = await prisma.venueRolePermission.findMany({
    where: { OR: fichas.map(({ venueId, role }) => ({ venueId, role })) },
    select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
    take: fichas.length,
  })
  for (const ficha of fichas) {
    const suyos = resolveStaffVenuePermissions(
      ficha,
      puestos.find(p => p.venueId === ficha.venueId),
    )
    if (evaluatePermissionList(suyos, 'reports:read')) permisos.set(ficha.venueId, suyos)
  }
  const entra = await panelEnSucursales(staffId, [...permisos.keys()])
  for (const id of permisos.keys()) if (entra.get(id) !== true) permisos.delete(id)
  return { ...(await lasQueSeVenJuntas([...permisos.keys()])), permisos }
}

export async function sucursalesDelGerente(staffId: string): Promise<DelGerente> {
  const { sucursales, sinPlan } = await leerDelGerente(staffId)
  return { sucursales, sinPlan }
}

/**
 * Las propias y las de gerente, por nombre. Vacío si juntas no llegan a dos y no es dueño de ninguna. `puede`: sí a todo en las propias; en
 * las demás, lo que diga su lista de permisos ahí.
 */
export async function sucursalesDelPanel(staffId: string): Promise<
  DelGerente & {
    propias: Set<string>
    puede: (permiso: string, venueId: string) => boolean
  }
> {
  const [suyas, { sucursales: deGerente, sinPlan, permisos }] = await Promise.all([sucursalesDelDueno(staffId), leerDelGerente(staffId)])
  const propias = new Set(suyas.map(s => s.id))
  const otras = deGerente.filter(s => !propias.has(s.id))
  const juntas =
    otras.length === 0 ? suyas : [...suyas, ...otras].sort((a, b) => a.name.localeCompare(b.name, 'es') || a.id.localeCompare(b.id))
  return {
    sucursales: propias.size === 0 && juntas.length < 2 ? [] : juntas,
    propias,
    sinPlan,
    puede: (permiso, venueId) => propias.has(venueId) || evaluatePermissionList(permisos.get(venueId) ?? [], permiso),
  }
}

/**
 * Para la sesión, con lo que `/auth/status` ya leyó. `candidatas`: sus fichas que no son de dueño ni de un negocio suyo, sin marca blanca, con
 * `reports:read` y que entran al panel; `propias`: las que son suyas. `undefined` = no le toca; `null` = no se pudo leer.
 * `venues` no cuenta las propias cerradas: la pantalla sólo las enseña si vendieron en ese periodo.
 */
export async function zonaDeLaSesion(
  candidatas: string[],
  propias: string[],
  userId: string,
): Promise<{ venues: number } | null | undefined> {
  try {
    const { sucursales: deGerente } = await lasQueSeVenJuntas(candidatas)
    if (deGerente.length === 0) return undefined
    const suyas = propias.length > 0 ? await leerSucursales({ id: { in: propias }, status: { not: 'CLOSED' } }) : []
    const juntas = [...suyas, ...deGerente]
    return (await lasQueYaVendieron(juntas)).length < 2 ? undefined : { venues: juntas.length }
  } catch (error) {
    logger.warn('[AUTH] 📊 No se pudieron leer las sucursales que ve juntas un gerente', { userId, error })
    return null
  }
}
