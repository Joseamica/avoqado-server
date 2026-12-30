import { OrgRole, StaffRole, VenueStatus, type Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { panelEnSucursales } from '@/services/access/accesoAlPanel'
import { getUserAccess, createAccessCache } from '@/services/access/access.service'
import type { UserAccess } from '@/services/access/access.service'
import { isRequestCancelledError } from '@/utils/requestCancellation'

export interface McpScope {
  staffId: string
  activeOrg: string
  /** Revalidated organization bound to this connection (H1 authority). */
  organizationId?: string
  /** Revalidated active organization role; absent for legacy venue-only scopes. */
  orgRole?: OrgRole
  allowedVenueIds: string[]
  perVenueAccess: Map<string, UserAccess>
  /** Platform SUPERADMIN connection (global access — mirrors getUserAccess's bypass). */
  isSuperAdmin?: boolean
  /**
   * Granted OAuth scopes for THIS connection (e.g. ['mcp:read','mcp:write']). Undefined for
   * legacy tokens → read-only compatibility; writes always require an explicit grant.
   * When present, the guard requires mcp:write for write actions.
   */
  scopes?: string[]
  /** App OAuth detrás de esta conexión (el `cid` del token: ChatGPT, Claude…). La bitácora de cada escritura la guarda. */
  clientId?: string
  /**
   * Todos los negocios de la conexión son demo (`LIVE_DEMO`): el asistente sólo consulta (candado de negocios demo, capa 4).
   * Se calcula con los negocios que la conexión ya lee; ausente = no.
   */
  soloNegociosDemo?: boolean
  /** Cuántas de sus sucursales no salen aquí porque no entra a su panel (hz:e255fb63:D1); ausente = ninguna. */
  sinPanel?: number
}

/**
 * Whether `staffId` is a platform SUPERADMIN RIGHT NOW. The one definition, shared by `resolveScope` and the
 * lightweight MCP handshake (which answers `initialize` without building the scope).
 *
 * WHY active filters: a SUPERADMIN whose StaffVenue row was deactivated (role revoked) or whose Staff account was
 * disabled must LOSE the global bypass. Without them, a revoked superadmin still resolves to all-venues/all-orgs
 * access via the MCP. (Mirror of the getUserAccess fix.)
 */
export async function isActiveSuperAdmin(staffId: string, db: Pick<Prisma.TransactionClient, 'staffVenue'> = prisma): Promise<boolean> {
  const superAdminVenue = await db.staffVenue.findFirst({
    where: { staffId, role: StaffRole.SUPERADMIN, active: true, staff: { active: true } },
    select: { id: true },
  })
  return superAdminVenue != null
}

/**
 * What a connected Staff may touch in their active org.
 *   platform SUPERADMIN (any StaffVenue with role SUPERADMIN — same rule as getUserAccess)
 *                                          -> ALL venues, ALL orgs (founder: "solo si hago
 *                                             login con superadmin entonces sí podría")
 *   org-level OWNER (OrgRole.OWNER)        -> ALL venues in the org
 *   ADMIN / MEMBER / VIEWER (OrgRole)      -> only their StaffVenue assignments in this org
 *   no org membership, but has StaffVenue  -> only their assignments (venue-level owner/staff, e.g. Mindform)
 *   org membership deactivated             -> nothing (access revoked)
 * Permissions resolved per venue (getUserAccess is the final authority; roles can differ per venue).
 */
export async function resolveScope(staffId: string, activeOrg: string): Promise<McpScope> {
  // Platform SUPERADMIN → global scope. Synthesized wildcard access per venue (hasPermission
  // short-circuits on role SUPERADMIN) instead of 61× getUserAccess — resolveScope runs per request.
  if (await isActiveSuperAdmin(staffId)) {
    const venues = await prisma.venue.findMany({ select: { id: true, organizationId: true } })
    const perVenueAccess = new Map<string, UserAccess>()
    for (const v of venues) {
      perVenueAccess.set(v.id, {
        userId: staffId,
        venueId: v.id,
        organizationId: v.organizationId,
        role: StaffRole.SUPERADMIN,
        corePermissions: ['*:*'],
        whiteLabelEnabled: false,
        enabledFeatures: [],
        featureAccess: {},
        featureMetadata: {},
      })
    }
    return { staffId, activeOrg, allowedVenueIds: venues.map(v => v.id), perVenueAccess, isSuperAdmin: true }
  }

  // The OAuth token can outlive a Staff deactivation. Recheck the principal
  // before resolving either legacy venue scope or the H1 organization scope.
  const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { active: true } })
  if (!staff?.active) {
    return { staffId, activeOrg, allowedVenueIds: [], perVenueAccess: new Map() }
  }

  const membership = await prisma.staffOrganization.findUnique({
    where: { staffId_organizationId: { staffId, organizationId: activeOrg } },
    select: { role: true, isActive: true, leftAt: true },
  })
  // An org membership that exists but is deactivated = access revoked → nothing.
  if (membership && (!membership.isActive || membership.leftAt != null)) {
    return { staffId, activeOrg, allowedVenueIds: [], perVenueAccess: new Map() }
  }

  let venueIds: string[]
  let estados: Map<string, string | undefined>
  if (membership?.role === 'OWNER') {
    // Org-level OWNER → every venue in the org.
    const venues = await prisma.venue.findMany({ where: { organizationId: activeOrg }, select: { id: true, status: true } })
    venueIds = venues.map(v => v.id)
    estados = new Map(venues.map(v => [v.id, v.status]))
  } else {
    // Active ADMIN/MEMBER/VIEWER, OR no org membership at all (venue-level owner/staff with
    // StaffVenue access but no StaffOrganization row, e.g. the Mindform owner) → only their
    // assignments in this org. getUserAccess below is the final per-venue authority.
    const assignments = await prisma.staffVenue.findMany({
      where: { staffId, active: true, venue: { organizationId: activeOrg } },
      select: { venueId: true, venue: { select: { status: true } } },
    })
    venueIds = assignments.map(a => a.venueId)
    estados = new Map(assignments.map(a => [a.venueId, a.venue?.status]))
  }

  // hz:e255fb63:D1: el asistente es otra puerta del panel. Una sucursal cuyo panel no abre tampoco sale aquí.
  const panel = await panelEnSucursales(staffId, venueIds)
  const sinPanel = venueIds.filter(id => panel.get(id) === false).length
  venueIds = venueIds.filter(id => panel.get(id) !== false)

  // Resolve per-venue access CONCURRENTLY (bounded). This used to be a sequential
  // `for ... await getUserAccess()` loop — O(venues) and the heaviest part of the connect,
  // which runs on EVERY MCP request. An org OWNER with many venues (e.g. 40) took ~45s,
  // blowing the MCP client's connect timeout ("authorized but error connecting"). Cap the
  // fan-out so we never exhaust the Prisma pool. Same per-venue semantics as before.
  const cache = createAccessCache()
  const perVenueAccess = new Map<string, UserAccess>()
  const CONCURRENCY = 12
  for (let i = 0; i < venueIds.length; i += CONCURRENCY) {
    const batch = await Promise.all(
      venueIds.slice(i, i + CONCURRENCY).map(async venueId => {
        try {
          return [venueId, await getUserAccess(staffId, venueId, cache)] as const
        } catch (err) {
          // A cancelled request (deadline passed, client gone — the 2026-09-23 brake) is NOT "no access":
          // swallowing it would hand the tools a silently incomplete scope. Let it propagate.
          if (isRequestCancelledError(err)) throw err
          // Only the resolver's explicit access/not-found denials mean exclusion. A DB/service
          // failure must fail the request, otherwise an OWNER would receive a false global total.
          if (
            err instanceof Error &&
            [`User ${staffId} has no access to venue ${venueId}`, `Venue ${venueId} not found`].includes(err.message)
          )
            return null
          throw err
        }
      }),
    )
    for (const entry of batch) if (entry) perVenueAccess.set(entry[0], entry[1])
  }
  const allowedVenueIds = [...perVenueAccess.keys()]
  const soloNegociosDemo = allowedVenueIds.length > 0 && allowedVenueIds.every(id => estados.get(id) === VenueStatus.LIVE_DEMO)
  return {
    staffId,
    activeOrg,
    ...(membership ? { organizationId: activeOrg, orgRole: membership.role as OrgRole } : {}),
    allowedVenueIds,
    perVenueAccess,
    ...(soloNegociosDemo ? { soloNegociosDemo: true } : {}),
    ...(sinPanel ? { sinPanel } : {}),
  }
}
