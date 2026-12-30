/**
 * ¿Esta persona entra al panel de esta sucursal? (hz:e255fb63:D1). UNA decisión para el freno de cada petición, el estado de sesión, la
 * entrada, el cambio de sucursal, los avisos en vivo y el MCP. Diseño: `docs/audit/2026-12-29-acceso-al-panel/plan.md` del workspace.
 */
import type { Request } from 'express'
import { OrgRole, StaffRole, type Prisma } from '@prisma/client'
import { ForbiddenError } from '@/errors/AppError'
import { entraAlPanel, panelSePuedeQuitar } from '@/lib/panelDelNegocio'
import { SELECT_FILA_DE_ROL } from '@/lib/permisosDelRol'
import { resolveUserRoleForVenue, roleFromMemberships } from '@/middlewares/checkPermission.middleware'
import prisma from '@/utils/prismaClient'
import { esSuperadminReal } from './rolVigente'

export const PANEL_SIN_ACCESO = 'PANEL_SIN_ACCESO'
export const MENSAJE_SIN_PANEL =
  'Tu cuenta está activa, pero no entra al panel de esta sucursal. Pídele a tu administrador que te lo active en Roles y permisos.'

/** Por sucursal: `true`/`false` si tiene puesto ahí; sin llave si no lo tiene (eso lo contesta quien ya lo contestaba). */
export async function panelEnSucursales(
  staffId: string,
  venueIds: readonly string[],
  db: Prisma.TransactionClient = prisma,
): Promise<Map<string, boolean>> {
  const ids = [...new Set(venueIds)]
  if (ids.length === 0) return new Map()
  if (!panelSePuedeQuitar() || (await esSuperadminReal(staffId))) return new Map(ids.map(id => [id, true]))

  const [fichas, deSuOrg, filas] = await Promise.all([
    db.staffVenue.findMany({
      where: { staffId, venueId: { in: ids }, staff: { active: true } },
      select: { venueId: true, role: true, active: true, permissionSetId: true, permissionSet: true },
    }),
    db.venue.findMany({
      where: {
        id: { in: ids },
        organization: { staffOrganizations: { some: { staffId, role: OrgRole.OWNER, isActive: true, staff: { active: true } } } },
      },
      select: { id: true },
    }),
    db.venueRolePermission.findMany({ where: { venueId: { in: ids } }, select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL } }),
  ])

  const suyas = new Set(deSuOrg.map(v => v.id))
  const resultado = new Map<string, boolean>()
  for (const id of ids) {
    const { role, permissionSet } = roleFromMemberships(fichas.find(f => f.venueId === id) ?? null, suyas.has(id))
    if (!role) continue
    resultado.set(id, entraAlPanel({ role, permissionSet, fila: filas.find(f => f.venueId === id && f.role === role) }))
  }
  return resultado
}

/** Para el correo de invitación: quien llega con este puesto, ¿se queda sin panel? Es sólo el texto: si no se puede leer, sale el de siempre. */
export async function puestoSinPanel(venueId: string, role: StaffRole): Promise<boolean> {
  if (!panelSePuedeQuitar()) return false
  try {
    const fila = await prisma.venueRolePermission.findUnique({ where: { venueId_role: { venueId, role } }, select: SELECT_FILA_DE_ROL })
    return !entraAlPanel({ role, fila })
  } catch {
    return false
  }
}

/**
 * La misma decisión para la sucursal de UNA petición, con su memoria (`req`): `checkPermission` y los demás ya no vuelven a preguntar el puesto,
 * así que a un dueño no le cuesta ninguna consulta de más. `undefined` = no tiene puesto ahí.
 */
async function panelDeLaPeticion(req: Request, staffId: string, venueId: string): Promise<boolean | undefined> {
  const { role, permissionSet } = await resolveUserRoleForVenue({ userId: staffId, targetVenueId: venueId, req })
  if (!role) return undefined
  const lista = permissionSet ? { role, permissionSet } : { role }
  if (entraAlPanel({ ...lista, fila: { exactPermissions: [] } })) return true
  const fila = permissionSet
    ? null
    : await prisma.venueRolePermission.findUnique({ where: { venueId_role: { venueId, role } }, select: SELECT_FILA_DE_ROL })
  return entraAlPanel({ ...lista, fila }) || (await esSuperadminReal(staffId))
}

/** ¿Entra al panel de ALGUNA? Para lo que no es de una sucursal (avisos, informes de la organización). Sin ningún puesto, no opina. */
async function entraEnAlguna(staffId: string): Promise<boolean> {
  const [duena, fichas] = await Promise.all([
    prisma.staffOrganization.findFirst({ where: { staffId, role: OrgRole.OWNER, isActive: true }, select: { id: true } }),
    prisma.staffVenue.findMany({ where: { staffId, active: true }, select: { venueId: true } }),
  ])
  if (duena || fichas.length === 0) return true
  return [
    ...(
      await panelEnSucursales(
        staffId,
        fichas.map(f => f.venueId),
      )
    ).values(),
  ].some(Boolean)
}

/**
 * Lo que es de la PERSONA y no de un negocio, o tiene sus propias llaves. Sin esto, quien no entra al panel tampoco podría salir, aceptar otra
 * invitación o pedir ayuda. Lo demás nace protegido: una ruta nueva no necesita acordarse.
 */
const NO_SON_DEL_NEGOCIO =
  /^\/api\/v1\/(?:dashboard\/(?:auth|superadmin|impersonation)|superadmin|crm|onboarding|invitations|google-calendar|live-demo|me\/support-whatsapp)(?:\/|$)/i

/** La sucursal que la petición DICE: la dirección, la consulta o el encabezado. Nunca la de la sesión, que puede ser otra. */
function sucursalPedida(req: Request, ruta: string): string | undefined {
  const deLaRuta = ruta.match(/\/venues\/([^/]+)/i)?.[1]
  if (deLaRuta) return deLaRuta
  const { venueId } = req.query ?? {}
  if (typeof venueId === 'string' && venueId) return venueId
  const encabezado = req.headers?.['x-venue-id']
  return typeof encabezado === 'string' && encabezado ? encabezado : undefined
}

/**
 * El freno: una sesión del panel que TIENE puesto en la sucursal y no entra a su panel. Caja, terminal, promotores y «Ver como» nunca llegan
 * aquí. Lanza si la base no contesta: quien llama responde 503 y no cierra la sesión.
 */
export async function sinAccesoAlPanel(req: Request): Promise<{ code: string; venueId: string | null; message: string } | null> {
  const sesion = req.authContext
  if (!panelSePuedeQuitar() || !sesion?.esDelPanel || sesion.role === StaffRole.SUPERADMIN) return null
  const ruta = (req.originalUrl ?? req.url ?? '').split('?')[0]
  if (NO_SON_DEL_NEGOCIO.test(ruta)) return null

  const venueId = sucursalPedida(req, ruta) ?? null
  const entra = venueId ? ((await panelDeLaPeticion(req, sesion.userId, venueId)) ?? true) : await entraEnAlguna(sesion.userId)
  return entra ? null : { code: PANEL_SIN_ACCESO, venueId, message: MENSAJE_SIN_PANEL }
}

/** Cambiar de sucursal desde el panel: a una sin panel no se entra y la sesión se queda donde estaba. */
export async function exigirPanelEn(sesion: { userId: string; esDelPanel?: true } | undefined, venueId: string): Promise<void> {
  if (!sesion?.esDelPanel || (await panelEnSucursales(sesion.userId, [venueId])).get(venueId) !== false) return
  throw new ForbiddenError(MENSAJE_SIN_PANEL, PANEL_SIN_ACCESO)
}

/** Con cuál nace la sesión del panel: la primera en la que entra; si no entra en ninguna, la de siempre. */
export async function primeraConPanel<T extends { venueId: string }>(staffId: string, fichas: T[]): Promise<T | undefined> {
  if (!panelSePuedeQuitar() || fichas.length < 2) return fichas[0]
  const panel = await panelEnSucursales(
    staffId,
    fichas.map(f => f.venueId),
  )
  return fichas.find(f => panel.get(f.venueId)) ?? fichas[0]
}
