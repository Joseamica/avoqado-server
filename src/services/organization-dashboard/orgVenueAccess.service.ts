import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { canAssignRole } from '@/lib/permissions'
import { grantVenueAccessBatch, listVenueAccessCandidates, type VenueAccessGrant } from '@/services/dashboard/venue-access.service'
import type { TerminalActor } from '@/services/dashboard/terminals.superadmin.service'
import { ForbiddenError } from '@/errors/AppError'

/**
 * Org-scoped wrappers around the venue-access service. Every venue touched by an
 * org-owner MUST belong to that owner's organization — this is the cross-tenant
 * guard (defense in depth: grantVenueAccessBatch → upsertVenueAssignment also
 * re-checks that each staff ∈ the venue's org).
 */

async function assertVenueInOrg(venueId: string, orgId: string) {
  const venue = await prisma.venue.findFirst({ where: { id: venueId, organizationId: orgId }, select: { id: true } })
  if (!venue) {
    throw new ForbiddenError('La sucursal no pertenece a esta organización')
  }
}

/**
 * `callerRole`: el de quien pide, leído de la BASE (la ruta lo saca como el cambio de rol de la organización). Sin él cuenta como
 * DUEÑO. Nadie da un puesto mayor al suyo: una fila SUPERADMIN activa da acceso a TODA la plataforma (checkPermission), y esta
 * ruta aceptaba cualquier puesto, así que un dueño se lo podía dar a sí mismo (hz:4f44541a:D1, Codex r1 #1).
 */
export async function grantVenueAccessForOrg(
  orgId: string,
  venueId: string,
  grants: VenueAccessGrant[],
  actor: TerminalActor,
  callerRole: StaffRole = StaffRole.OWNER,
) {
  if (grants.some(g => !canAssignRole(callerRole, g.role))) {
    throw new ForbiddenError('No puedes dar un puesto mayor al tuyo.')
  }
  // Ni acceso ni PIN a alguien que ya es SUPERADMIN de verdad (en cualquier sucursal): ese PIN lo identificaría en una terminal
  // con permisos de toda la plataforma (Codex r2 #1). Sólo otro superadmin lo hace.
  if (callerRole !== StaffRole.SUPERADMIN) {
    const superadmin = await prisma.staff.findFirst({
      // Sólo entre miembros de esta organización: de alguien de fuera no se revela su puesto (lo rechaza la pertenencia; Codex r3 #5).
      where: {
        id: { in: grants.map(g => g.staffId) },
        active: true,
        venues: { some: { role: StaffRole.SUPERADMIN, active: true } },
        organizations: { some: { organizationId: orgId, isActive: true } },
      },
      select: { id: true },
    })
    if (superadmin) throw new ForbiddenError('No puedes cambiar el acceso de alguien con un rol mayor al tuyo.')
  }
  await assertVenueInOrg(venueId, orgId)
  return grantVenueAccessBatch(venueId, grants, actor)
}

export async function listVenueAccessCandidatesForOrg(orgId: string, venueId: string, sourceVenueId?: string) {
  await assertVenueInOrg(venueId, orgId)
  if (sourceVenueId) await assertVenueInOrg(sourceVenueId, orgId)
  // Anclada a ESTA organización: si un superadmin traslada una sucursal a media consulta, no se cuela nada de otro negocio (Codex r2 #4).
  return listVenueAccessCandidates(venueId, sourceVenueId, { organizationId: orgId })
}
