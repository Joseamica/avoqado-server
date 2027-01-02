/**
 * La regla de `requireOrgManager`, en un solo lugar: «supervisor o más» en una organización.
 *
 * Pasa un superadmin de verdad, quien tenga una fila ACTIVA de sucursal de esa organización con
 * rol MANAGER, ADMIN, OWNER o SUPERADMIN (los supervisores de PlayTelecom son MANAGER de
 * sucursal y MEMBER de la org: un candado sólo por `OrgRole` los dejaría fuera), o quien sea
 * OWNER o ADMIN de la organización (fila activa; la ADMIN, además, con una sucursal activa). El piso (cajero, mesero/promotor, hostess,
 * cocina, viewer) nunca pasa.
 *
 * La comparten la puerta de la organización (`requireOrgManager`, que la recibe por `:orgId`) y
 * la de la sucursal (`storesAnalysis`, que saca la organización de su `:venueId`). Vive en su propio
 * módulo, sin efectos, como `duenoDeEstaOrganizacion.ts`.
 */
import prisma from '../../utils/prismaClient'
import { duenaOConSucursalActiva } from './duenaOConSucursalActiva'
import { esSuperadminDeLaSesion, esSuperadminReal } from './rolVigente'

export const ROLES_DE_SUPERVISOR_EN_SUCURSAL = ['SUPERADMIN', 'OWNER', 'ADMIN', 'MANAGER'] as const
export const ROLES_DE_SUPERVISOR_EN_LA_ORG = ['OWNER', 'ADMIN'] as const
export const MENSAJE_SE_REQUIERE_SUPERVISOR = 'Se requiere rol de supervisor o superior'

type SesionDeSupervisor = {
  userId?: string
  role?: string
  orgId?: string
  isImpersonating?: boolean
  realUserId?: string
  impersonation?: { mode?: string }
}

export async function esSupervisorOMasDeLaOrganizacion(
  sesion: SesionDeSupervisor | undefined | null,
  organizationId: string | null | undefined,
): Promise<boolean> {
  // «Ver como» un PUESTO: la cuenta sigue siendo la del superadmin, que no tiene ficha en este negocio. Cuenta el puesto que
  // simula, en la organización del token, y sólo si quien opera sigue siendo superadmin (igual que `checkOrgAccess`).
  if (sesion?.isImpersonating && sesion.impersonation?.mode === 'role') {
    const simulaUno = (ROLES_DE_SUPERVISOR_EN_SUCURSAL as readonly string[]).includes(sesion.role ?? '')
    return simulaUno && !!organizationId && sesion.orgId === organizationId && esSuperadminReal(sesion.realUserId ?? sesion.userId ?? '')
  }
  if (await esSuperadminDeLaSesion(sesion)) return true
  if (!sesion?.userId || !organizationId) return false

  const [filaDeSucursal, filaDeLaOrg] = await Promise.all([
    prisma.staffVenue.findFirst({
      where: {
        staffId: sesion.userId,
        active: true,
        staff: { active: true },
        venue: { organizationId },
        role: { in: [...ROLES_DE_SUPERVISOR_EN_SUCURSAL] },
      },
      select: { id: true },
    }),
    prisma.staffOrganization.findFirst({
      where: {
        staffId: sesion.userId,
        organizationId,
        isActive: true,
        staff: { active: true },
        role: { in: [...ROLES_DE_SUPERVISOR_EN_LA_ORG] },
        ...duenaOConSucursalActiva(organizationId),
      },
      select: { id: true },
    }),
  ])

  return !!filaDeSucursal || !!filaDeLaOrg
}
