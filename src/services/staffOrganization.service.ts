/**
 * StaffOrganization Service
 *
 * Helper functions for the StaffOrganization junction table.
 * Provides org resolution for token generation and membership checks.
 *
 * Pattern: Stripe/GitHub/Slack multi-org membership
 */

import prisma from '@/utils/prismaClient'
import { OrgRole, type Prisma } from '@prisma/client'

/**
 * Get the primary organization ID for a staff member.
 * Used when generating tokens without a specific venue context (e.g., onboarding, refresh).
 */
export async function getPrimaryOrganizationId(staffId: string, db: Prisma.TransactionClient = prisma): Promise<string> {
  const primaryOrg = await db.staffOrganization.findFirst({
    where: {
      staffId,
      isPrimary: true,
      isActive: true,
    },
    select: { organizationId: true },
  })

  if (primaryOrg) {
    return primaryOrg.organizationId
  }

  // If no primary, try any active membership
  const anyOrg = await db.staffOrganization.findFirst({
    where: {
      staffId,
      isActive: true,
    },
    select: { organizationId: true },
    orderBy: { joinedAt: 'asc' },
  })

  if (anyOrg) {
    return anyOrg.organizationId
  }

  throw new Error(`Staff has no organization membership: ${staffId}`)
}

/** ¿De verdad no tiene organización ni local, o fue otra falla (la base)? */
export const esSinOrganizacion = (e: unknown): boolean => e instanceof Error && e.message.startsWith('Staff has no organization')

/**
 * Resolve a staff member's active organization for MCP/token scoping. Tries their
 * org-level membership first (`StaffOrganization`), then falls back to the org of one
 * of their venues — for venue-level owners/staff who have `StaffVenue` access but NO
 * `StaffOrganization` row (e.g. an owner added straight to a venue, like the Mindform
 * owner). Mirrors how dashboard login scopes by the selected venue's org. Still ONE org
 * per call — downstream scope/permission checks are unchanged. Throws only if the staff
 * has neither an org membership nor any venue.
 */
export async function resolveActiveOrganizationId(staffId: string): Promise<string> {
  try {
    return await getPrimaryOrganizationId(staffId)
  } catch (e) {
    if (!esSinOrganizacion(e)) throw e // la base falló: no elegir la organización de una sucursal a ciegas
    const sv = await prisma.staffVenue.findFirst({
      where: { staffId },
      select: { venueId: true },
      orderBy: { startDate: 'asc' }, // deterministic; earliest venue assignment
    })
    if (!sv) throw new Error(`Staff has no organization membership or venue access: ${staffId}`)
    return getOrganizationIdFromVenue(sv.venueId)
  }
}

/**
 * Get organization ID from a venue.
 * Used when generating tokens with a specific venue context (login, switch).
 */
export async function getOrganizationIdFromVenue(venueId: string, db: Prisma.TransactionClient = prisma): Promise<string> {
  const venue = await db.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true },
  })

  if (!venue) {
    throw new Error(`Venue not found: ${venueId}`)
  }

  return venue.organizationId
}

/**
 * Check if a staff member has real access to a specific venue.
 *
 * Mirrors the authorization logic of `switchVenueForStaff` (auth.service) so
 * endpoints that take a `venueId` from query/params (instead of relying on the
 * token's active venue) can authorize correctly:
 *   1. Direct StaffVenue membership (active) on this venue → access.
 *   2. SUPERADMIN (in any venue) → access to ANY venue.
 *   3. OWNER (in any venue) → access to any venue of an org they belong to.
 *
 * Use this instead of comparing `authContext.venueId === venueId`, which gives
 * false negatives for multi-venue OWNERs whose token reflects a different
 * active venue.
 */
export async function userHasVenueAccess(staffId: string, venueId: string): Promise<boolean> {
  // 1. Direct active membership on this exact venue.
  const directMembership = await prisma.staffVenue.findFirst({
    where: { staffId, venueId, active: true },
    select: { id: true },
  })
  if (directMembership) return true

  // 2 & 3. SUPERADMIN → any venue; OWNER → any venue of an org they belong to.
  const memberships = await prisma.staffVenue.findMany({
    where: { staffId, active: true },
    select: { role: true },
  })
  const isSuperAdmin = memberships.some(m => m.role === 'SUPERADMIN')
  if (isSuperAdmin) return true

  // 🔴 Dueño de ESA organización, no «dueño en algún lado»: ver `esDuenoDeLaOrganizacion`.
  if (memberships.some(m => m.role === 'OWNER')) {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    })
    if (venue && (await esDuenoDeLaOrganizacion(staffId, venue.organizationId))) {
      return true
    }
  }

  return false
}

/**
 * ¿Es esta persona DUEÑA de ESTA organización? La única regla para heredar el rol OWNER en una
 * sucursal donde no tiene fila propia.
 *
 * 🔴 Antes se calculaba «dueño» sobre TODAS sus sucursales y luego bastaba una membresía activa
 * en la organización destino, con cualquier rol: dueña en A + mesera en B ⇒ token de DUEÑA en B
 * (Codex gpt-6-astra, 24-sep; reproducido contra Postgres). Es la misma regla que ya usa la lista
 * de negocios del dashboard (`auth.dashboard.controller`):
 *   - `StaffOrganization.role = OWNER` ACTIVA en esa organización, o
 *   - cuentas viejas: una sucursal PROPIA y activa con rol OWNER dentro de esa organización.
 * En las dos, quien ya se fue (`leftAt`) no es dueño aunque su membresía siga activa, como en `/auth/status` y en el MCP.
 */
export async function esDuenoDeLaOrganizacion(staffId: string, organizationId: string): Promise<boolean> {
  const membresia = await prisma.staffOrganization.findUnique({
    where: { staffId_organizationId: { staffId, organizationId } },
    select: { isActive: true, role: true, leftAt: true },
  })
  if (!membresia?.isActive || membresia.leftAt) return false
  if (membresia.role === 'OWNER') return true

  const sucursalPropia = await prisma.staffVenue.findFirst({
    where: { staffId, active: true, role: 'OWNER', venue: { organizationId } },
    select: { id: true },
  })
  return sucursalPropia !== null
}

/**
 * Check if a staff member has access to an organization.
 */
export async function hasOrganizationAccess(staffId: string, organizationId: string): Promise<boolean> {
  const membership = await prisma.staffOrganization.findUnique({
    where: {
      staffId_organizationId: {
        staffId,
        organizationId,
      },
    },
    select: { isActive: true },
  })

  return membership?.isActive ?? false
}

/**
 * Create a StaffOrganization membership.
 * Safe to call if membership already exists (upsert behavior).
 */
export async function createStaffOrganizationMembership(
  params: {
    staffId: string
    organizationId: string
    role: OrgRole
    isPrimary: boolean
    joinedById?: string
  },
  // The accept flow passes its transaction: an aborted accept must not leave the membership behind (Codex, 28-sep).
  db: Pick<Prisma.TransactionClient, 'staffOrganization'> = prisma,
): Promise<void> {
  await db.staffOrganization.upsert({
    where: {
      staffId_organizationId: {
        staffId: params.staffId,
        organizationId: params.organizationId,
      },
    },
    update: {
      isActive: true,
      role: params.role,
      isPrimary: params.isPrimary,
      leftAt: null,
    },
    create: {
      staffId: params.staffId,
      organizationId: params.organizationId,
      role: params.role,
      isPrimary: params.isPrimary,
      isActive: true,
      joinedById: params.joinedById,
    },
  })
}
