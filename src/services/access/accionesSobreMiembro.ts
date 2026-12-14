/**
 * Qué puede hacer quien mira con una persona del equipo en una sucursal: cambiarle el puesto, desactivarla o activarla
 * (hz:720bed89:D4). Lo usan el guardado (`updateTeamMember`, PATCH /venues/:venueId/team/:teamMemberId) y la lista del equipo de
 * la organización (GET /organizations/:orgId/team), que así enseña sólo los botones que el guardado va a aceptar. Antes el panel lo
 * adivinaba con el puesto de la sucursal activa y se equivocaba (dueño de otra sucursal, dueño de la org con ficha menor, permiso
 * quitado, propietario de la org protegido).
 */
import { OrgRole, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ROLE_HIERARCHY, canAssignRole } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL } from '@/lib/permisosDelRol'
import { esSuperadminReal } from './rolVigente'
import { roleFromMemberships, rolConcede } from '@/middlewares/checkPermission.middleware'

/** El permiso que pide la ruta del guardado. */
export const PERMISO_PARA_CAMBIAR_AL_EQUIPO = 'teams:update'

/** Puestos que cuentan para «no se desactiva al último administrador de la sucursal». */
export const PUESTOS_DE_ADMINISTRADOR: StaffRole[] = [StaffRole.OWNER, StaffRole.ADMIN]

/** Nadie asigna SUPERADMIN por sucursal, y nadie asigna un puesto mayor al suyo. */
export function puedeAsignarPuesto(quienPide: StaffRole, puesto: StaffRole): boolean {
  return puesto !== StaffRole.SUPERADMIN && canAssignRole(quienPide, puesto)
}

/** El propietario ACTIVO de la organización: su puesto y su estado por sucursal no se cambian («a nivel organización»). */
export function esDuenoProtegido(membresia: { role: OrgRole; isActive: boolean } | null | undefined): boolean {
  return membresia?.role === OrgRole.OWNER && !!membresia.isActive
}

/** Apagar esta ficha dejaría la sucursal sin ningún DUEÑO ni ADMIN activo. */
export function dejariaSinAdministrador(rolLocal: StaffRole, otrosAdministradoresActivos: number): boolean {
  return PUESTOS_DE_ADMINISTRADOR.includes(rolLocal) && otrosAdministradoresActivos === 0
}

export interface AccionesSobreMiembro {
  puedeCambiarPuesto: boolean
  puedeDesactivar: boolean
  puedeActivar: boolean
  /** De mayor a menor, como el selector del panel; incluye el puesto actual. Vacío si no puede cambiar el puesto. */
  puestosAsignables: StaffRole[]
}

const PUESTOS_DE_MAYOR_A_MENOR = (Object.keys(ROLE_HIERARCHY) as StaffRole[]).sort((a, b) => ROLE_HIERARCHY[b] - ROLE_HIERARCHY[a])

/**
 * @param quienPide el puesto con que cuenta quien mira EN ESA sucursal y con el permiso del guardado (lo que la ruta pone en
 *   `resolvedRole`); null si ahí no tiene acceso, no tiene el permiso o está en «Ver como» (sólo lectura).
 * @param rolDelMiembro el rango de la persona con sus cargos (`rangoSegunSusCargos`), el mismo que revisa `exigirRangoSobreMiembro`.
 */
export function accionesSobreMiembro(p: {
  quienPide: StaffRole | null
  rolDelMiembro: StaffRole
  rolLocal: StaffRole
  activo: boolean
  duenoDeLaOrg: boolean
  otrosAdministradoresActivos: number
}): AccionesSobreMiembro {
  if (!p.quienPide || !canAssignRole(p.quienPide, p.rolDelMiembro)) {
    return { puedeCambiarPuesto: false, puedeDesactivar: false, puedeActivar: false, puestosAsignables: [] }
  }
  const quienPide = p.quienPide
  // Al propietario de la organización sólo se le puede poner DUEÑO (el guardado rechaza cualquier otro puesto).
  const puestosAsignables = PUESTOS_DE_MAYOR_A_MENOR.filter(
    r => puedeAsignarPuesto(quienPide, r) && (!p.duenoDeLaOrg || r === StaffRole.OWNER),
  )
  const puedeCambiarPuesto = puestosAsignables.some(r => r !== p.rolLocal)
  return {
    puedeCambiarPuesto,
    puedeDesactivar: p.activo && !p.duenoDeLaOrg && !dejariaSinAdministrador(p.rolLocal, p.otrosAdministradoresActivos),
    puedeActivar: !p.activo,
    puestosAsignables: puedeCambiarPuesto ? puestosAsignables : [],
  }
}

/**
 * El puesto con que quien mira pasaría el `checkPermission('teams:update')` del guardado en cada sucursal (null = 403), con la
 * misma cadena: superadmin real (nunca en «Ver como», que además es sólo lectura) → `roleFromMemberships` (fila OWNER, dueño de la
 * org, fila activa; persona activa) → `rolConcede` (conjunto propio o fila del rol en la sucursal). Consultas fijas, sin importar
 * cuántas sucursales: todas son de la MISMA organización, así que «¿es dueña de la org?» es una sola pregunta.
 */
export async function rolesParaCambiarAlEquipo(
  sesion: { userId: string; isImpersonating?: boolean },
  organizationId: string,
  venueIds: string[],
): Promise<Map<string, StaffRole | null>> {
  if (sesion.isImpersonating) return new Map(venueIds.map(id => [id, null]))
  return rolesConPermisoEnSucursales(sesion, organizationId, venueIds, PERMISO_PARA_CAMBIAR_AL_EQUIPO)
}

/**
 * La misma cadena, para cualquier permiso (hz:025bca09:D2: la lista de sucursales pide `venues:read` en CADA una). Sin «Ver como»:
 * quien la llama decide qué hacer con él.
 */
export async function rolesConPermisoEnSucursales(
  sesion: { userId: string },
  organizationId: string,
  venueIds: string[],
  permiso: string,
): Promise<Map<string, StaffRole | null>> {
  const roles = new Map<string, StaffRole | null>(venueIds.map(id => [id, null]))
  if (!venueIds.length) return roles
  if (await esSuperadminReal(sesion.userId)) {
    for (const id of venueIds) roles.set(id, StaffRole.SUPERADMIN)
    return roles
  }
  const persona = await prisma.staff.findUnique({ where: { id: sesion.userId }, select: { active: true } })
  if (!persona?.active) return roles

  const [fichas, membresia] = await Promise.all([
    prisma.staffVenue.findMany({
      where: { staffId: sesion.userId, venueId: { in: venueIds } },
      take: venueIds.length, // una ficha por persona y sucursal (llave única)
      select: { venueId: true, role: true, active: true, permissionSetId: true, permissionSet: true },
    }),
    prisma.staffOrganization.findUnique({
      where: { staffId_organizationId: { staffId: sesion.userId, organizationId } },
      select: { role: true, isActive: true },
    }),
  ])
  const fichaPorSucursal = new Map(fichas.map(f => [f.venueId, f]))
  const duena = esDuenoProtegido(membresia)
  const resueltos = venueIds.map(venueId => ({ venueId, ...roleFromMemberships(fichaPorSucursal.get(venueId) ?? null, duena) }))

  const sinConjunto = resueltos.filter(r => r.role && !r.permissionSet)
  const puestos = [...new Set(sinConjunto.map(r => r.role!))]
  const filas = sinConjunto.length
    ? await prisma.venueRolePermission.findMany({
        where: { venueId: { in: sinConjunto.map(r => r.venueId) }, role: { in: puestos } },
        take: sinConjunto.length * puestos.length, // una fila por sucursal y puesto (llave única)
        select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
      })
    : []
  const filaDe = new Map(filas.map(f => [`${f.venueId}:${f.role}`, f]))

  for (const r of resueltos) {
    if (!r.role) continue
    const fila = r.permissionSet ? null : (filaDe.get(`${r.venueId}:${r.role}`) ?? null)
    if (rolConcede({ role: r.role, permissionSet: r.permissionSet, fila, permission: permiso })) roles.set(r.venueId, r.role)
  }
  return roles
}
