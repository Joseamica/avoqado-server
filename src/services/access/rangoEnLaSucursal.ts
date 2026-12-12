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
import { OrgRole, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { canAssignRole } from '@/lib/permissions'
import { ForbiddenError } from '@/errors/AppError'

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

/**
 * Rechaza (403, sin escribir nada) si el miembro es de rango mayor al de quien pide. `callerRole` es el rol de quien pide EN ESTA
 * sucursal; sin él es una llamada interna y no aplica. Si el miembro no es de la sucursal no decide nada: quien llama contesta su
 * 404 de siempre.
 */
export async function exigirRangoSobreMiembro(venueId: string, teamMemberId: string, callerRole?: StaffRole | null): Promise<void> {
  if (!callerRole) return
  const rolDelMiembro = await rolEfectivoDeFicha(venueId, teamMemberId)
  if (rolDelMiembro && !canAssignRole(callerRole, rolDelMiembro)) {
    throw new ForbiddenError('No puedes cambiar a alguien con un rol mayor al tuyo.')
  }
}

/**
 * Rechaza (403) cambiar o borrar un conjunto de permisos que usa alguien de rango mayor al de quien pide: sería cambiarle sus
 * permisos (con un conjunto, la persona tiene EXACTAMENTE lo del conjunto, también el dueño). Dos lecturas acotadas, sin recorrer
 * a todos los que usan el conjunto.
 */
export async function exigirRangoSobreConjunto(venueId: string, permissionSetId: string, callerRole?: StaffRole | null): Promise<void> {
  if (!callerRole) return
  const arriba = Object.values(StaffRole).filter(r => !canAssignRole(callerRole, r))
  if (!arriba.length) return
  const venue = arriba.includes(StaffRole.OWNER)
    ? await prisma.venue.findUnique({ where: { id: venueId }, select: { organizationId: true } })
    : null
  const alguien = await prisma.staffVenue.findFirst({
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
  if (alguien) throw new ForbiddenError('Este conjunto lo usa alguien con un rol mayor al tuyo: no lo puedes cambiar.')
}
