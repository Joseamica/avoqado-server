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
 *   3. Owner of the venue's organization (`esDuenoDeLaOrganizacion`) → access to any of its venues.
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

  // 2. SUPERADMIN → any venue.
  const memberships = await prisma.staffVenue.findMany({
    where: { staffId, active: true },
    select: { role: true },
  })
  const isSuperAdmin = memberships.some(m => m.role === 'SUPERADMIN')
  if (isSuperAdmin) return true

  // 3. 🔴 Dueño de ESA organización, no «dueño en algún lado».
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { organizationId: true },
  })
  return !!venue && (await esDuenoDeLaOrganizacion(staffId, venue.organizationId))
}

/**
 * ¿Es esta persona DUEÑA de ESTA organización? La única regla: su membresía OWNER vigente, de una persona activa. Quien la tiene entra
 * como OWNER a todas sus sucursales, tenga ahí el puesto que tenga, y abre las pantallas del negocio.
 *
 * Una ficha OWNER (`StaffVenue`) manda sólo en SU sucursal (founder, 2-ene-2027, hz:0817eb11:D2: cada quien ve y opera lo suyo, como en
 * Square y Toast). Hasta ese día también contaba la ficha de quien era miembro, y unas puertas decían que sí y otras que no. Las fija todas
 * juntas `tests/integration/security/una-sola-regla-de-dueno.integration.test.ts`: una puerta nueva se agrega ahí.
 */
export async function esDuenoDeLaOrganizacion(staffId: string, organizationId: string): Promise<boolean> {
  const fila = await prisma.staffOrganization.findFirst({
    where: { staffId, organizationId, role: 'OWNER', isActive: true, leftAt: null, staff: { active: true } },
    select: { id: true },
  })
  return !!fila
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
 * Quien ya se había ido de la organización regresa como miembro, igual que quien llega por primera vez: su rol de antes le abriría todas las
 * sucursales. Va justo antes de volver a prender su membresía.
 */
export async function regresaComoMiembro(
  organizationId: string,
  staffIds: string[],
  db: Pick<Prisma.TransactionClient, 'staffOrganization'> = prisma,
): Promise<void> {
  await db.staffOrganization.updateMany({
    where: { staffId: { in: staffIds }, organizationId, OR: [{ isActive: false }, { leftAt: { not: null } }] },
    data: { role: OrgRole.MEMBER },
  })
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
