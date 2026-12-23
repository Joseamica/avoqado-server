/**
 * Rango de una persona en una sucursal, para decidir si otra la puede tocar (hz:4f44541a:D3).
 *
 * Nadie le cambia el PIN, la apaga, la quita del equipo, le quita la huella ni le asigna un conjunto de permisos a alguien de
 * rango MAYOR al suyo. Mismo rango sí: la regla de siempre del cambio de rol (`canAssignRole`). Antes sólo se revisaba al cambiar
 * el ROL, y un GERENTE (`teams:update` de fábrica) le ponía PIN nuevo al DUEÑO y autorizaba en la caja a su nombre.
 *
 * El dueño activo de la organización cuenta como DUEÑO aunque su fila aquí sea menor, igual que `checkPermission` resuelve a
 * quien pide (`resolveUserRoleForVenue`).
 */
import { OrgRole, Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { canAssignRole } from '@/lib/permissions'
import { ForbiddenError } from '@/errors/AppError'
import { getContext } from '@/observability/executionContext'
import { logAction } from '@/services/dashboard/activity-log.service'
import { runWithoutCancellation } from '@/utils/requestCancellation'

/**
 * El rango con que cuenta una persona, a partir de su ficha local y de sus cargos: quien es SUPERADMIN en cualquier sucursal (fila
 * activa, persona activa) cuenta como SUPERADMIN, igual que `checkPermission` resuelve a quien pide (Codex r3 #1); ser dueña de la
 * organización SUBE a DUEÑO y nunca baja a quien ya está arriba (Codex r2 #1).
 */
export function rangoSegunSusCargos(rolLocal: StaffRole, cargos: { esDuenaDeLaOrganizacion: boolean; esSuperadmin: boolean }): StaffRole {
  if (cargos.esSuperadmin) return StaffRole.SUPERADMIN
  return cargos.esDuenaDeLaOrganizacion && canAssignRole(StaffRole.OWNER, rolLocal) ? StaffRole.OWNER : rolLocal
}

/** Superadmin en cualquier sucursal: misma condición que `esSuperadminReal` (rolVigente.ts) y `checkPermission`. */
/**
 * Lo que el PANEL recibe como rango de una persona: el cargo de plataforma no se le revela a quien no es superadmin (Codex r4 #4).
 * Para un ADMIN o un GERENTE sigue fuera de su alcance (sale como DUEÑO); el candado del SERVIDOR usa el rango completo.
 */
export function rangoParaMostrar(rango: StaffRole, quienMiraEsSuperadmin: boolean): StaffRole {
  return rango === StaffRole.SUPERADMIN && !quienMiraEsSuperadmin ? StaffRole.OWNER : rango
}

export const FILA_DE_SUPERADMIN = { role: StaffRole.SUPERADMIN, active: true } as const

/** El rol con que cuenta una persona cuya ficha local dice `rolLocal` (ver `rangoSegunSusCargos`). */
export async function rolEfectivo(staffId: string, organizationId: string | null | undefined, rolLocal: StaffRole): Promise<StaffRole> {
  const [enLaOrg, superadmin] = await Promise.all([
    organizationId
      ? prisma.staffOrganization.findUnique({
          where: { staffId_organizationId: { staffId, organizationId } },
          select: { role: true, isActive: true },
        })
      : null,
    prisma.staff.findFirst({ where: { id: staffId, active: true, venues: { some: FILA_DE_SUPERADMIN } }, select: { id: true } }),
  ])
  return rangoSegunSusCargos(rolLocal, {
    esDuenaDeLaOrganizacion: enLaOrg?.role === OrgRole.OWNER && !!enLaOrg.isActive,
    esSuperadmin: !!superadmin,
  })
}

/**
 * El rol con que cuenta una ficha de ESTA sucursal. `null` si la ficha no es de la sucursal; con `soloActiva`, también si la ficha
 * o la persona están dadas de baja (quien AUTORIZA con su PIN tiene que seguir activo; Codex r2 #2).
 */
export async function rolEfectivoDeFicha(
  venueId: string,
  staffVenueId: string,
  { soloActiva = false }: { soloActiva?: boolean } = {},
): Promise<StaffRole | null> {
  const ficha = await prisma.staffVenue.findFirst({
    where: { id: staffVenueId, venueId, ...(soloActiva && { active: true, staff: { active: true } }) },
    select: { staffId: true, role: true },
  })
  if (!ficha) return null
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
  return rolEfectivo(ficha.staffId, venue?.organizationId, ficha.role)
}

const RANGO_MAYOR = 'No puedes cambiar a alguien con un rol mayor al tuyo.'
const CONJUNTO_DE_RANGO_MAYOR = 'Este conjunto lo usa alguien con un rol mayor al tuyo: no lo puedes cambiar.'

/**
 * El 403 del candado de rango deja su `PERMISSION_DENIED` en la bitácora del dueño (hz:4f44541a:D6), a nombre de quien lo intentó:
 * el explícito si quien llama lo sabe, si no el de la petición en curso. Sin el rango del miembro (un superadmin no se le revela al
 * dueño que lee la bitácora; Codex r4 #4 de D3) ni nada de lo que se quiso guardar (un PIN). Sí el nombre de la persona o del
 * conjunto: sin él, el dueño leía «Permiso denegado · cmtwfpb9…» y no sabía con quién fue. Con `sinFila` (el rechazo sólo se
 * explica por un cargo de plataforma que el panel no enseña: «rol mayor» a un DUEÑO lo delataría; Codex r1 #4 de D6) sale el 403 sin
 * fila. El 403 sale YA: leer el nombre y escribir la fila corren aparte, fuera del freno de la petición del MCP (es bitácora, no
 * trabajo de la herramienta: ni la retrasa ni la cancela; Codex r1 #5 y r2 #4 de D6), y nunca lanzan.
 */
function negarPorRango(
  venueId: string,
  entity: 'StaffVenue' | 'permission-set',
  entityId: string,
  motivo: string,
  callerRole: StaffRole,
  quienPide?: string | null,
  sinFila = false,
): never {
  if (!sinFila) {
    const staffId = quienPide ?? getContext()?.userId ?? null
    void runWithoutCancellation(async () => {
      const nombre = await (
        entity === 'StaffVenue'
          ? prisma.staffVenue
              .findFirst({ where: { id: entityId, venueId }, select: { staff: { select: { firstName: true, lastName: true } } } })
              .then(f => (f ? `${f.staff.firstName} ${f.staff.lastName}`.trim() : null))
          : prisma.permissionSet.findFirst({ where: { id: entityId, venueId }, select: { name: true } }).then(c => c?.name ?? null)
      ).catch(() => null)
      await logAction({
        staffId,
        venueId,
        action: 'PERMISSION_DENIED',
        entity,
        entityId,
        data: { ...(nombre && { nombre }), motivo, userRole: callerRole },
      })
    })
  }
  throw new ForbiddenError(motivo)
}

/**
 * Rechaza (403, sin cambiar nada; sólo su `PERMISSION_DENIED`) si el miembro es de rango mayor al de quien pide. `callerRole` es el
 * rol de quien pide EN ESTA sucursal; sin él es una llamada interna y no aplica. Si el miembro no es de la sucursal no decide nada:
 * quien llama contesta su 404 de siempre.
 */
export async function exigirRangoSobreMiembro(
  venueId: string,
  teamMemberId: string,
  callerRole?: StaffRole | null,
  quienPide?: string | null,
): Promise<void> {
  if (!callerRole) return
  const rolDelMiembro = await rolEfectivoDeFicha(venueId, teamMemberId)
  if (rolDelMiembro && !canAssignRole(callerRole, rolDelMiembro)) {
    // Con el rango que enseña el panel, ¿también se le negaría? Si no, el rechazo sólo se explica por el cargo oculto.
    const sinFila = canAssignRole(callerRole, rangoParaMostrar(rolDelMiembro, false))
    negarPorRango(venueId, 'StaffVenue', teamMemberId, RANGO_MAYOR, callerRole, quienPide, sinFila)
  }
}

/**
 * Rechaza (403) cambiar o borrar un conjunto de permisos que usa alguien de rango mayor al de quien pide: sería cambiarle sus
 * permisos (con un conjunto, la persona tiene EXACTAMENTE lo del conjunto, también el dueño). Dos lecturas acotadas, sin recorrer
 * a todos los que usan el conjunto.
 */
export async function exigirRangoSobreConjunto(
  venueId: string,
  permissionSetId: string,
  callerRole?: StaffRole | null,
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  if (!callerRole) return
  const arriba = Object.values(StaffRole).filter(r => !canAssignRole(callerRole, r))
  if (!arriba.length) return
  const venue = arriba.includes(StaffRole.OWNER)
    ? await db.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
    : null
  const alguien = await db.staffVenue.findFirst({
    where: {
      venueId,
      permissionSetId,
      OR: [
        { role: { in: arriba } },
        // Quien es SUPERADMIN en otra sucursal está arriba de todos los demás (Codex r3 #1); `arriba` siempre lo trae aquí.
        { staff: { active: true, venues: { some: FILA_DE_SUPERADMIN } } },
        ...(venue
          ? [{ staff: { organizations: { some: { organizationId: venue.organizationId, role: OrgRole.OWNER, isActive: true } } } }]
          : []),
      ],
    },
    select: { id: true },
  })
  // Quien puede con un DUEÑO sólo choca con un superadmin, que el panel no enseña: 403 sin fila (Codex r1 #4 de D6).
  if (alguien)
    negarPorRango(
      venueId,
      'permission-set',
      permissionSetId,
      CONJUNTO_DE_RANGO_MAYOR,
      callerRole,
      undefined,
      canAssignRole(callerRole, StaffRole.OWNER),
    )
}
