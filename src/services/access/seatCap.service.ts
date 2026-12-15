import { InvitationStatus, Prisma, StaffRole } from '@prisma/client'
import { ventanaDeAccesoWhere } from './ventanaDeAcceso'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { ForbiddenError } from '@/errors/AppError'
import { getVenueBaseTier, PAID_PLAN_TIER_CODES } from './basePlan.service'
// Imported from the dependency-free module, NOT from basePlan.service: several suites mock
// basePlan wholesale, and going through it would leave the resolver undefined inside the gate.
import { GRANDFATHER_SELECT, resolveGrandfathered } from './grandfather'
import { activeBasicSeatCaps } from '@/services/launchCampaigns/basicPlanAccess'

/**
 * Free-plan seat cap.
 *
 * Product rule: the Free tier allows at most {@link FREE_TIER_SEAT_CAP} users per VENUE,
 * where "users" = ACTIVE non-support StaffVenue rows PLUS OUTSTANDING (pending, not-yet-
 * expired) invitations — because an outstanding invite is a seat that's about to be filled.
 * Counting pending invites toward the cap stops a Free venue at 1 active user from blasting
 * out 5 invites that all pass the send-time check only to be 403'd one-by-one at accept time.
 * Paid tiers (PLAN_PRO / PLAN_PREMIUM) are unlimited. The OWNER counts as one of the seats.
 * Platform support (StaffRole.SUPERADMIN) never counts and is never blocked.
 *
 * Grandfathering: a venue is exempt forever when its OWN `seatCapExempt = true` OR its
 * `Organization.seatCapExempt = true` (see `./grandfather`). Every venue that existed at
 * rollout is backfilled to true by the venue_seat_cap_exempt migration, so the legacy venues
 * already over the cap don't break. New venues default to false — which is why the ORG-level
 * flag matters: a grandfathered client's later stores would otherwise each be born capped,
 * and the cap surfaces only when someone tries to invite the third employee.
 *
 * This module only computes the cap and enforces it at invite / staff-creation time.
 * Reconciling an existing over-cap venue on DOWNGRADE is a separate, later task — not here.
 */

/** Max active (non-SUPERADMIN) StaffVenue rows allowed on the Free tier, per venue. */
export const FREE_TIER_SEAT_CAP = 2

/** Stable error code surfaced to clients when the Free-tier seat cap is reached. */
export const SEAT_CAP_REACHED_CODE = 'SEAT_CAP_REACHED'

/**
 * The venue's active-user cap, or `null` for unlimited.
 *   - `seatCapExempt` venue (grandfathered) → null (never enforced).
 *   - Paid tier (PLAN_PRO / PLAN_PREMIUM)    → null (unlimited).
 *   - Plan Básico vigente (a grant covers now) → its publication's `seatCap` (null = unlimited).
 *   - Free / no active paid plan             → {@link FREE_TIER_SEAT_CAP}.
 * {@link assertCanAddSeatsBulk} applies the SAME precedence; keep both in step.
 *
 * Returns null (fail-open) when the venue can't be found — enforcement should never
 * block on a missing/ambiguous venue; the upstream flow will surface its own not-found.
 *
 * `db`: whoever asks while holding {@link lockSeatCap} passes its own `tx`. On the global client every waiter of the lock
 * would need a SECOND connection to let go of the first, and enough of them drain the pool (hz:fcd47470:D2).
 */
export async function getVenueSeatCap(venueId: string, db: Prisma.TransactionClient = prisma): Promise<number | null> {
  const venue = await db.venue.findUnique({
    where: { id: venueId },
    select: { ...GRANDFATHER_SELECT },
  })

  // Unknown venue: don't manufacture a cap. Fail open.
  if (!venue) return null

  // Grandfathered — by the venue's own flag OR its organization's: exempt forever.
  if (resolveGrandfathered(venue)) return null

  // Otherwise the entitled base tier decides. A paid tier → unlimited; no paid tier → Free.
  const tier = await getVenueBaseTier(venueId, { db })
  if (tier === 'PRO' || tier === 'PREMIUM') return null
  const basic = (await activeBasicSeatCaps([venueId], new Date(), db)).get(venueId)
  return basic === undefined ? FREE_TIER_SEAT_CAP : basic
}

/**
 * The ONE per-venue lock of the seat cap (final review #8): restoring seats, creating an invitation and accepting one
 * take it before counting, so two of them never both see the last free seat. Transaction-scoped (released at commit);
 * one round trip for any number of venues, in a fixed (sorted) order so two holders never wait on each other.
 */
export async function lockSeatCap(tx: Prisma.TransactionClient, venueIds: string[]): Promise<void> {
  const keys = [...new Set(venueIds)].sort().map(id => `seat-cap:${id}`)
  if (keys.length) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(k))::text FROM unnest(${keys}::text[]) AS k`
}

/**
 * User-facing Spanish message when the cap is reached. A finite cap other than Free's can only come from a Plan Básico.
 * ponytail: a Básico whose seatCap is exactly 2 reads «plan Gratis»; pass the source if that ever matters.
 */
function seatCapReachedMessage(cap: number | null): string {
  const plan = cap === FREE_TIER_SEAT_CAP ? 'del plan Gratis' : 'de tu Plan Básico'
  return `Llegaste al límite de ${cap} usuarios ${plan} (incluye invitaciones pendientes). Mejora a Pro para agregar usuarios ilimitados.`
}

/**
 * Count of seats that count against the cap: ACTIVE StaffVenue rows for the venue,
 * EXCLUDING StaffRole.SUPERADMIN (support is exempt and never counted).
 */
export async function getActiveSeatCount(venueId: string, db: Prisma.TransactionClient = prisma): Promise<number> {
  return db.staffVenue.count({
    where: {
      venueId,
      active: true,
      role: { not: StaffRole.SUPERADMIN },
    },
  })
}

/**
 * Count of OUTSTANDING invitations that each reserve a seat at this venue: status PENDING
 * (so NOT accepted / declined / revoked) AND not yet expired (`expiresAt > now`), targeting
 * THIS venueId, EXCLUDING StaffRole.SUPERADMIN invites (support is never counted — same as
 * active seats). Each such invite is a seat about to be filled, so it counts against the cap
 * at SEND time — that's what stops a Free venue from over-inviting.
 *
 * An EXPIRED-but-still-PENDING row (status PENDING, expiresAt in the past) does NOT count:
 * it can never be accepted (accept rejects expired invites) so it reserves nothing. The
 * dashboard already renders those as "EXPIRED".
 *
 * `excludeInvitationId` drops one specific invitation from the count. The accept flow uses it
 * to avoid double-counting the very invite being accepted: at accept time that invite is still
 * PENDING (it's marked ACCEPTED later in the same transaction), so without excluding it the
 * defense-in-depth accept-time check would count it once as a pending seat AND once as the
 * active seat it's about to become — an off-by-one that wrongly blocks a legitimate accept.
 */
export async function getPendingInvitationCount(venueId: string, opts: SeatCheckOptions = {}): Promise<number> {
  const db = opts.db ?? prisma
  const now = new Date()
  const pending = await db.invitation.count({
    where: {
      venueId,
      status: InvitationStatus.PENDING,
      expiresAt: { gt: now }, // expired-but-pending reserves nothing — never counts
      role: { not: StaffRole.SUPERADMIN },
      ...(opts.excludeInvitationId ? { id: { not: opts.excludeInvitationId } } : {}),
    },
  })
  if (pending === 0) return 0
  return pending - (await invitationsOfActiveMembers(db, [venueId], now, opts.excludeInvitationId)).length
}

/**
 * Outstanding invitations whose invitee ALREADY holds an active seat at that same venue, per venue: an «a todas las
 * sucursales» invitation to someone who works here reserves nothing here, and counting both charged the same person twice
 * («2 active + 1 pending» of 2, hz:fcd47470:D2). Turn that person off and their invitation counts again, so the total never
 * drops below the people who can end up active.
 *
 * Read AFTER the pending count: what can change in between without the seat-cap lock (a revocation, someone turned off) only
 * makes the total higher. New invitations are written under the lock (inviteTeamMember), so none is subtracted uncounted.
 */
export async function invitationsOfActiveMembers(
  db: Prisma.TransactionClient,
  venueIds: string[],
  now: Date,
  excludeInvitationId?: string,
): Promise<Array<{ id: string; venueId: string }>> {
  return db.$queryRaw<Array<{ id: string; venueId: string }>>`
    SELECT i."id", i."venueId" FROM "Invitation" i
    WHERE i."venueId" = ANY(${venueIds}::text[]) AND i."status" = 'PENDING' AND i."role" <> 'SUPERADMIN'
      AND i."expiresAt" > ${utcTs(now)}
      ${excludeInvitationId ? Prisma.sql`AND i."id" <> ${excludeInvitationId}` : Prisma.empty}
      AND EXISTS (
        SELECT 1 FROM "StaffVenue" sv JOIN "Staff" s ON s."id" = sv."staffId"
        WHERE sv."venueId" = i."venueId" AND sv."active" AND sv."role" <> 'SUPERADMIN' AND LOWER(s."email") = LOWER(i."email"))`
}

/** Options shared by {@link canAddSeat} / {@link assertCanAddSeat}. */
export interface SeatCheckOptions {
  /** The caller's transaction: see {@link getVenueSeatCap}. The two asserts REQUIRE it, their callers all hold the lock. */
  db?: Prisma.TransactionClient
  /**
   * Invitation id to EXCLUDE from the pending count — used by the accept flow so the invite
   * being accepted isn't counted as both a pending seat and the active seat it becomes
   * (off-by-one). See {@link getPendingInvitationCount}.
   */
  excludeInvitationId?: string
}

/**
 * Whether another seat can be added to the venue right now. Cap usage =
 * active seats + outstanding (pending) invitations.
 *   - `cap === null` → unlimited → always allowed.
 *   - otherwise allowed only while `current < cap` (current = active + pending).
 *
 * Returns the breakdown so callers can surface it.
 */
export async function canAddSeat(
  venueId: string,
  opts: SeatCheckOptions = {},
): Promise<{ allowed: boolean; cap: number | null; current: number; active: number; pending: number }> {
  const cap = await getVenueSeatCap(venueId, opts.db)
  // In this order: someone turned off in between (no lock) is still counted, as active or through their invitation.
  const active = await getActiveSeatCount(venueId, opts.db)
  const pending = await getPendingInvitationCount(venueId, opts)
  const current = active + pending
  if (cap === null) {
    // Unlimited: always allowed (but still report the breakdown for callers that want it).
    return { allowed: true, cap: null, current, active, pending }
  }
  return { allowed: current < cap, cap, current, active, pending }
}

/**
 * Throws a 403 {@link ForbiddenError} (code {@link SEAT_CAP_REACHED_CODE}) when the venue
 * is at/over its Free-tier seat cap, counting active seats AND outstanding (pending)
 * invitations. No-op for exempt / paid (unlimited) venues, and for Free venues still under
 * the cap. Call this BEFORE creating a new StaffVenue OR a new Invitation for the venue.
 *
 * Pass `excludeInvitationId` from the accept flow so the invite being accepted is not counted
 * as both a pending seat and the active seat it becomes (off-by-one guard).
 *
 * The message is user-facing Spanish (it surfaces raw to the dashboard).
 */
export async function assertCanAddSeat(venueId: string, opts: SeatCheckOptions & { db: Prisma.TransactionClient }): Promise<void> {
  const { allowed, cap } = await canAddSeat(venueId, opts)
  if (allowed) return
  throw new ForbiddenError(seatCapReachedMessage(cap), SEAT_CAP_REACHED_CODE)
}

/**
 * BATCH counterpart to {@link assertCanAddSeat}: throws a 403 {@link ForbiddenError}
 * (code {@link SEAT_CAP_REACHED_CODE}) if ANY venue in `venueIds` is at/over its Free-tier
 * seat cap (active seats + outstanding pending invitations). No-op for exempt (grandfathered)
 * and paid (PLAN_PRO / PLAN_PREMIUM) venues, and for Free venues still under the cap.
 *
 * Mirrors {@link getVenueSeatCap} + {@link canAddSeat} semantics EXACTLY, but resolves the whole
 * set in a small CONSTANT number of queries (≤5 regardless of N) instead of ~4 per venue. This is
 * what lets an OWNER `inviteToAllVenues` fan-out across a large org (PlayTelecom, 40 venues) run
 * its accept transaction in O(1) round-trips instead of ~4N — the per-venue sequential reads blew
 * Prisma's interactive-transaction timeout and threw P2028 (prod incident 2026-06-30).
 *
 * Short-circuits: an org whose venues are all exempt (grandfathered) returns after ONE query.
 *
 * `primaryVenueId` + `excludeInvitationId` reproduce the single-venue off-by-one guard: the invite
 * being accepted is still PENDING and reserves a seat ONLY on its own (primary) venue, so for THAT
 * venue its own pending row is excluded from the count (it's about to BECOME the active seat).
 * The other fan-out venues carry no pending row for this invite, so no exclusion applies there.
 */
export async function assertCanAddSeatsBulk(
  venueIds: string[],
  opts: { primaryVenueId?: string; excludeInvitationId?: string; db: Prisma.TransactionClient },
): Promise<void> {
  if (venueIds.length === 0) return
  const { db } = opts
  const ids = [...new Set(venueIds)]
  const now = new Date()
  const activeWindow = ventanaDeAccesoWhere(now) // la regla única (D4 + D6): la gracia de cobranza cuenta

  // 1. Exempt (grandfathered by their own flag OR their org's) → unlimited (cap null).
  //    Unknown venues → fail open (no cap),
  //    same as getVenueSeatCap. Candidates that could still be capped: known AND not exempt.
  const venues = await db.venue.findMany({ where: { id: { in: ids } }, select: { id: true, ...GRANDFATHER_SELECT } })
  const known = new Map(venues.map(v => [v.id, v]))
  let capped = ids.filter(id => known.has(id) && !resolveGrandfathered(known.get(id)))
  if (capped.length === 0) return // all exempt/unknown → nothing to enforce (the PlayTelecom short-circuit)

  // 2. Paid base plan (PLAN_PRO / PLAN_PREMIUM in the active window) → unlimited. Drop from candidates.
  const paidRows = await db.venueFeature.findMany({
    where: { venueId: { in: capped }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } }, ...activeWindow },
    select: { venueId: true },
  })
  const paid = new Set(paidRows.map(r => r.venueId))
  capped = capped.filter(id => !paid.has(id))
  if (capped.length === 0) return // every remaining candidate has a paid plan → unlimited

  // 2b. Pro / Premium by commercial contract with a live grant → unlimited. The SAME condition as getContractBaseTier
  //     (basePlan.service), which getVenueSeatCap reads through getVenueBaseTier; without it a contract Pro got the Free cap
  //     here and «Llegaste al límite… del plan Gratis» (hz:6aeee04e:D1, Codex r1 #1). Keep both in step.
  const contractRows = await db.capabilityGrant.findMany({
    where: {
      venueId: { in: capped },
      revokedAt: null,
      startsAt: { lte: now },
      endsAt: { gt: now },
      contract: { endedAt: null, planTier: { in: ['PRO', 'PREMIUM'] } },
    },
    select: { venueId: true },
    distinct: ['venueId'],
    take: capped.length, // one row per venue at most
  })
  const byContract = new Set(contractRows.map(r => r.venueId))
  capped = capped.filter(id => !byContract.has(id))
  if (capped.length === 0) return

  // 3. Plan Básico vigente → its own cap (null = unlimited, dropped here). Same precedence as getVenueSeatCap.
  const basicCaps = await activeBasicSeatCaps(capped, now, db)
  capped = capped.filter(id => basicCaps.get(id) !== null)
  if (capped.length === 0) return
  const capOf = (id: string) => basicCaps.get(id) ?? FREE_TIER_SEAT_CAP

  // 4. Remaining candidates have a finite cap (the Básico's, or FREE_TIER_SEAT_CAP). Count active seats + pending
  //    invites per venue in two grouped queries (same predicates as getActiveSeatCount /
  //    getPendingInvitationCount), then enforce.
  //    Active first, like canAddSeat.
  const activeRows = await db.staffVenue.groupBy({
    by: ['venueId'],
    where: { venueId: { in: capped }, active: true, role: { not: StaffRole.SUPERADMIN } },
    _count: { _all: true },
  })
  const pendingRows = await db.invitation.groupBy({
    by: ['venueId'],
    where: { venueId: { in: capped }, status: InvitationStatus.PENDING, expiresAt: { gt: now }, role: { not: StaffRole.SUPERADMIN } },
    _count: { _all: true },
  })
  const activeByVenue = new Map(activeRows.map(r => [r.venueId, r._count._all]))
  const pendingByVenue = new Map(pendingRows.map(r => [r.venueId, r._count._all]))

  // Off-by-one: exclude the invite being accepted from its primary venue's pending count (only
  // that venue carries this invite's pending row). One extra count, ONLY when the primary venue
  // is itself a capped candidate (rare — owner fan-outs are usually paid/exempt orgs).
  if (opts.primaryVenueId && opts.excludeInvitationId && capped.includes(opts.primaryVenueId)) {
    pendingByVenue.set(
      opts.primaryVenueId,
      await db.invitation.count({
        where: {
          venueId: opts.primaryVenueId,
          status: InvitationStatus.PENDING,
          expiresAt: { gt: now },
          role: { not: StaffRole.SUPERADMIN },
          id: { not: opts.excludeInvitationId },
        },
      }),
    )
  }

  // Same rule as getPendingInvitationCount: an invitation to someone already active at that venue reserves nothing there.
  const withPending = capped.filter(id => pendingByVenue.get(id))
  if (withPending.length) {
    for (const { venueId } of await invitationsOfActiveMembers(db, withPending, now, opts.excludeInvitationId)) {
      pendingByVenue.set(venueId, pendingByVenue.get(venueId)! - 1)
    }
  }

  for (const id of capped) {
    const current = (activeByVenue.get(id) ?? 0) + (pendingByVenue.get(id) ?? 0)
    if (current >= capOf(id)) {
      throw new ForbiddenError(seatCapReachedMessage(capOf(id)), SEAT_CAP_REACHED_CODE)
    }
  }
}
