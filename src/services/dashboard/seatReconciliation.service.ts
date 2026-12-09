/**
 * Seat Reconciliation Service — Pro→Free DOWNGRADE "choose who stays".
 *
 * Product rules (decided):
 *   - "Downgrade to Free" = cancel the paid base plan at PERIOD END (reusing the existing
 *     cancel-at-period-end mechanism in planState.service). The venue keeps Pro — all users
 *     active — until the paid period ends, THEN drops to Free.
 *   - The Free tier allows at most {@link FREE_TIER_SEAT_CAP} ACTIVE non-SUPERADMIN users per
 *     venue, and the OWNER is ALWAYS kept. If the venue has more than the cap at downgrade
 *     time, the owner picks which ≤ cap stay. That selection is captured NOW (persisted on
 *     Venue.pendingSeatReconciliation) but EXECUTED at period end: when the subscription
 *     actually ends, every non-selected StaffVenue is DEACTIVATED (active=false, endDate=now),
 *     never deleted — so it stays reactivatable.
 *   - Whoever still doesn't fit when the plan ends (people added after choosing, a plain cancel
 *     with no selection, an ownership change) is deactivated automatically — Shopify's model
 *     (founder, 2026-09-27): pending invitations first, then the users inactive the longest.
 *   - If the owner REACTIVATES the plan before period end, the pending reconciliation is
 *     cleared (nobody gets deactivated).
 *   - SUPERADMIN seats never count toward the cap and are never deactivated.
 *
 * This module owns the selection (preview / schedule / execute / clear). Hooking execution to
 * the actual paid→Free transition lives in the Stripe webhook (handleSubscriptionUpdated
 * 'canceled'/'unpaid' and handleSubscriptionDeleted); clearing on undo lives in
 * planState.reactivatePlan.
 */

import { InvitationStatus, StaffRole, type Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { BadRequestError } from '../../errors/AppError'
import {
  FREE_TIER_SEAT_CAP,
  getVenueSeatCap,
  getActiveSeatCount,
  getPendingInvitationCount,
  lockSeatCap,
  topeDeUsuarios,
} from '@/services/access/seatCap.service'
import { contratosNuevosQueMandan } from '@/services/planesLibres/planQueManda'
import { GRANDFATHER_SELECT, resolveGrandfathered } from '@/services/access/grandfather'
import { cancelPlan, type CancelPlanInput, type PlanState } from './planState.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { logAction } from './activity-log.service'
import { getContext, runOutsideContext, runWithContext, type ExecutionContext } from '@/observability/executionContext'
import { retrievePlanSubscription } from '../stripe.service'
import { activeBasicSeatCaps } from '@/services/launchCampaigns/basicPlanAccess'

/** Persisted shape of Venue.pendingSeatReconciliation. */
export interface PendingSeatReconciliation {
  /** StaffVenue ids the owner chose to keep ACTIVE on Free (OWNER always included). */
  keepStaffVenueIds: string[]
  /** ISO period end the cancellation lands on — when execution is expected to run. */
  scheduledFor: string
  /** ISO timestamp the selection was captured. */
  createdAt: string
}

/** One row in the downgrade preview: a member the owner may keep or drop. */
export interface DowngradePreviewStaff {
  staffVenueId: string
  staffId: string
  name: string
  email: string
  role: StaffRole
  isOwner: boolean
  /** Staff.lastLoginAt (proxy for "last active") — ISO, or null if never logged in. */
  lastActiveAt: string | null
}

export interface DowngradePreview {
  /** True when the venue has MORE active (cap-counting) seats than the Free cap allows. */
  required: boolean
  /** The Free-tier cap that will apply ({@link FREE_TIER_SEAT_CAP}). */
  cap: number
  /** How many cap-counting (active, non-SUPERADMIN) seats the venue has right now. */
  currentActive: number
  /** Max seats the owner may keep = the cap. */
  keepMax: number
  /** The cap-counting roster the owner picks from (OWNER row marked isOwner). */
  staff: DowngradePreviewStaff[]
}

/** The Free-tier cap a downgrade reconciles against (always {@link FREE_TIER_SEAT_CAP}). */
const DOWNGRADE_CAP = FREE_TIER_SEAT_CAP

/**
 * Find the venue's OWNER StaffVenue (active, non-SUPERADMIN). The OWNER is always kept on a
 * downgrade. Returns null if the venue has no OWNER StaffVenue (defensive — shouldn't happen).
 */
async function findOwnerStaffVenue(venueId: string): Promise<{ id: string; staffId: string } | null> {
  const owner = await prisma.staffVenue.findFirst({
    where: { venueId, active: true, role: StaffRole.OWNER },
    select: { id: true, staffId: true },
    orderBy: { startDate: 'asc' }, // deterministic if (improbably) more than one OWNER row
  })
  return owner ? { id: owner.id, staffId: owner.staffId } : null
}

/** All ACTIVE, non-SUPERADMIN StaffVenue rows for the venue — the seats that count against the cap. */
async function getCapCountingStaffVenues(venueId: string, db: Pick<Prisma.TransactionClient, 'staffVenue'> = prisma) {
  return db.staffVenue.findMany({
    where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } },
    select: {
      id: true,
      staffId: true,
      role: true,
      staff: { select: { firstName: true, lastName: true, email: true, lastLoginAt: true } },
    },
    orderBy: [{ role: 'asc' }, { startDate: 'asc' }],
  })
}

/**
 * Preview the Pro→Free downgrade for a venue: whether a "choose who stays" selection is
 * required, the Free cap, the current active-seat count, and the roster the owner picks from
 * (OWNER row flagged). `required` is true only when currentActive > cap.
 */
export async function getDowngradePreview(venueId: string): Promise<DowngradePreview> {
  const [rows, owner, currentActive] = await Promise.all([
    getCapCountingStaffVenues(venueId),
    findOwnerStaffVenue(venueId),
    getActiveSeatCount(venueId),
  ])

  const ownerStaffVenueId = owner?.id ?? null
  const staff: DowngradePreviewStaff[] = rows.map(r => ({
    staffVenueId: r.id,
    staffId: r.staffId,
    name: `${r.staff.firstName} ${r.staff.lastName}`.trim(),
    email: r.staff.email,
    role: r.role,
    isOwner: r.id === ownerStaffVenueId,
    lastActiveAt: r.staff.lastLoginAt ? r.staff.lastLoginAt.toISOString() : null,
  }))

  return {
    required: currentActive > DOWNGRADE_CAP,
    cap: DOWNGRADE_CAP,
    currentActive,
    keepMax: DOWNGRADE_CAP,
    staff,
  }
}

/**
 * Why this "who stays" selection can't be used, or null when it can — against the DESTINATION's cap (planes libres B3: a
 * plan of 3 accepts 3 even though Free is 2). Messages surface raw to the owner.
 * ponytail: a non-Free destination whose cap is exactly 2 reads «plan Gratis»; pass the plan's name if that ever matters.
 */
export function errorDeSeleccion(keep: string[], cap: number, validIds: Set<string>, ownerId: string | null): string | null {
  if (keep.length > cap)
    return `Solo puedes conservar ${cap} usuarios en ${cap === FREE_TIER_SEAT_CAP ? 'el plan Gratis' : 'tu nuevo plan'}.`
  if (keep.some(id => !validIds.has(id))) return 'Uno de los usuarios seleccionados no pertenece a este venue o no está activo.'
  if (!ownerId) return 'Este venue no tiene un propietario activo. Contacta a soporte.'
  if (!keep.includes(ownerId)) return 'El propietario debe conservar su acceso. Inclúyelo en la selección.'
  return null
}

/** Checks a "who stays" choice against the venue's current team (the hybrid checkout carries one, spec §4.1). */
export async function assertKeepSelection(venueId: string, keepStaffVenueIds: string[]): Promise<void> {
  const keep = Array.from(new Set(keepStaffVenueIds))
  const [rows, owner] = await Promise.all([getCapCountingStaffVenues(venueId), findOwnerStaffVenue(venueId)])
  const error = errorDeSeleccion(keep, DOWNGRADE_CAP, new Set(rows.map(r => r.id)), owner?.id ?? null)
  if (error) throw new BadRequestError(error)
}

/**
 * Schedule a Pro→Free downgrade for a venue, capturing the "choose who stays" selection.
 *
 *   1. Validates the selection: every id is an ACTIVE non-SUPERADMIN StaffVenue of THIS venue;
 *      the OWNER's StaffVenue MUST be included; at most {@link FREE_TIER_SEAT_CAP} ids. If the
 *      venue is already at/under the cap (currentActive <= cap) no selection is needed — an
 *      empty list is allowed (skip).
 *   2. Schedules the drop to Free at period end via {@link cancelPlan} (cancel-at-period-end).
 *   3. Persists the selection on Venue.pendingSeatReconciliation with the Stripe period end.
 *
 * Returns the fresh PlanState (same envelope as cancel/reactivate).
 *
 * input carries the owner's cancellation reason and the actor; both reach Stripe and ActivityLog through cancelPlan.
 *
 * All validation messages are user-facing Spanish (they surface raw to the dashboard).
 */
export async function scheduleDowngradeToFree(
  venueId: string,
  keepStaffVenueIds: string[],
  input: CancelPlanInput = {},
): Promise<PlanState> {
  const keep = Array.from(new Set(keepStaffVenueIds ?? [])) // de-dupe defensively

  const [rows, owner, currentActive] = await Promise.all([
    getCapCountingStaffVenues(venueId),
    findOwnerStaffVenue(venueId),
    getActiveSeatCount(venueId),
  ])
  const validIds = new Set(rows.map(r => r.id))
  const selectionNeeded = currentActive > DOWNGRADE_CAP

  if (selectionNeeded) {
    // A real selection is required when over the cap (clearest message first).
    if (keep.length === 0) {
      throw new BadRequestError(`Debes elegir hasta ${DOWNGRADE_CAP} usuarios que conservarán su acceso.`)
    }
    const error = errorDeSeleccion(keep, DOWNGRADE_CAP, validIds, owner?.id ?? null)
    if (error) throw new BadRequestError(error)
  }

  // Schedule the drop to Free at period end (cancel-at-period-end). This also validates the
  // base plan + Stripe subscription exist and throws a Spanish BadRequestError if not.
  const planState = await cancelPlan(venueId, input)

  // Resolve the period end the reconciliation will execute on. Prefer the just-refreshed
  // PlanState.currentPeriodEnd; fall back to a direct Stripe read; never let this block the
  // schedule (the webhook executes on the real transition regardless of this stored date).
  let scheduledFor = planState.currentPeriodEnd
  if (!scheduledFor && planState.stripeSubscriptionId) {
    try {
      const sub = await retrievePlanSubscription(planState.stripeSubscriptionId)
      scheduledFor = sub.currentPeriodEnd ? sub.currentPeriodEnd.toISOString() : null
    } catch (error) {
      logger.warn('scheduleDowngradeToFree: could not resolve period end from Stripe; persisting without it', {
        venueId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }

  const pending: PendingSeatReconciliation = {
    keepStaffVenueIds: selectionNeeded ? keep : [],
    scheduledFor: scheduledFor ?? '',
    createdAt: new Date().toISOString(),
  }

  await prisma.venue.update({
    where: { id: venueId },
    data: { pendingSeatReconciliation: pending as unknown as object },
  })

  logger.info('🪑 Downgrade scheduled: pending seat reconciliation captured', {
    venueId,
    selectionNeeded,
    keepCount: pending.keepStaffVenueIds.length,
    currentActive,
    cap: DOWNGRADE_CAP,
    scheduledFor: pending.scheduledFor || null,
  })

  return planState
}

/**
 * Enforce the Free seat cap when the paid plan ACTUALLY ends (Stripe canceled/unpaid/deleted), whichever way it ended:
 * a downgrade with a "who stays" selection, a downgrade with nothing to choose, or a plain cancel.
 *
 * Rule (founder, 2026-09-27 — Shopify's model): whoever doesn't fit is deactivated automatically, in a fixed order.
 *   1. The owner's explicit selection goes first: anyone outside it is deactivated.
 *   2. The OWNER always stays (ownership can move after choosing; a locked-out owner can't even re-upgrade).
 *      SUPERADMIN never counts.
 *   3. Pending invitations lose their seat first (most recent first), then the users inactive the longest
 *      (never logged in first).
 * Deactivated = active:false + deactivatedBySeatCap, so a re-upgrade brings exactly them back. Nothing is deleted.
 * A venue that is still unlimited (another paid plan, or grandfathered) is left alone, pending selection included.
 * All writes and the audit row go in one transaction; a failure propagates (the webhook event stays FAILED and the
 * cron replays it). Idempotent: a second run finds the team within the cap and changes nothing.
 *
 * options.keepStaffVenueIds — an explicit "who stays" choice (a hybrid purchase carries one) that wins over the pending selection.
 *
 * @returns the number of seats deactivated.
 */
export async function executeSeatReconciliation(venueId: string, options: { keepStaffVenueIds?: string[] } = {}): Promise<number> {
  // Ola 3 (Codex b1b r3 #3): like develop, the cap is read first WITHOUT locks. Unlimited (exempt, another paid plan) → nothing to
  // trim and the pending selection stays, without opening the transaction: an accept holding its invitation can't make the end of a
  // plan wait or fail. A number goes in and is re-read under the locks below (still unlimited there → leaves, B3 / r5 #4).
  // ponytail: an unlimited plan that ends at this very instant is missed here, same as develop; its own change trims the team.
  if ((await topeDeUsuarios(venueId, new Date())) === null) return 0
  // All or nothing, audit row included: separate writes used to leave people deactivated with no audit row, and the
  // retry then had nothing left to record. A failure propagates, so the webhook event stays FAILED and the cron replays it.
  const outcome = await prisma.$transaction(async tx => {
    // Lock the venue's pending invitations FIRST, before reading the team: a concurrent accept either committed before
    // this point (its new seat shows up in the read below) or waits for this transaction and then finds its invitation
    // no longer PENDING. Reading the team first let an accept slip in between, uncounted (Codex, 28-sep).
    await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
    // Then the seat-cap lock, and only then the cap (planes libres B3, r5 #4): a plan change that commits while this waits
    // (an unlimited courtesy, say) is read here, never a cap read before it.
    await lockSeatCap(tx, [venueId])
    // C12 (Codex b1b r1 #12): the clock is read AFTER the locks (like restaurarLugares): a courtesy saved while this waited
    // starts after a clock read before the wait and would be left out by `startsAt <= now`.
    const now = new Date()
    // Still unlimited (another paid plan covers it, or grandfathered): nothing to enforce. The pending selection is left
    // alone: a late webhook of an OLDER subscription must not wipe the owner's choice for a later downgrade.
    const cap = await topeDeUsuarios(venueId, now, tx)
    if (cap === null) return null

    const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { pendingSeatReconciliation: true } })
    const pending = venue?.pendingSeatReconciliation as PendingSeatReconciliation | null | undefined
    // The pending choice belongs to the Pro→Free downgrade: with a paid Plan Básico (final review #4) or a new contract
    // governing, a late Pro→Free webhook trims to THAT cap and the owner's selection (fewer people) no longer applies. It
    // is still cleared below. Read in the same transaction, after the cap: an unlimited venue never gets here.
    const anotherPlanGoverns =
      (await activeBasicSeatCaps([venueId], now, tx)).has(venueId) || (await contratosNuevosQueMandan([venueId], now, tx)).has(venueId)
    // An explicit choice (the one a hybrid checkout carried) wins over the pending one; empty means "none given".
    const keep = options.keepStaffVenueIds?.length
      ? options.keepStaffVenueIds
      : !anotherPlanGoverns && Array.isArray(pending?.keepStaffVenueIds)
        ? pending.keepStaffVenueIds
        : []
    const result = await ajustar(tx, venueId, cap, keep)

    // Cleared once handled, so a re-delivered webhook (or a manual re-run) is a safe no-op.
    if (pending) await tx.venue.update({ where: { id: venueId }, data: { pendingSeatReconciliation: null as unknown as object } })
    return { cap, ...result }
  })

  if (outcome && (outcome.deactivated > 0 || outcome.revokedInvitations > 0)) {
    logger.info('🪑 Free seat cap enforced on the paid→Free transition', { venueId, ...outcome })
  }

  return outcome?.deactivated ?? 0
}

/**
 * «Who stays» inside the caller's transaction (planes libres B3, r6): the caller already holds the pending invitations
 * FOR UPDATE and `lockSeatCap`, and passes the cap it just re-read. Uses ONLY the selection it receives (this change's),
 * never another change's `pendingSeatReconciliation`; without one, today's automatic rule (owner, then the most recent).
 * `cap` null = unlimited: nobody is touched. Audits inside the transaction. Returns how many were deactivated.
 */
export async function ajustarEquipoEn(
  tx: Prisma.TransactionClient,
  venueId: string,
  o: { cap: number | null; keepStaffVenueIds?: string[] },
): Promise<number> {
  if (o.cap === null) return 0
  return (await ajustar(tx, venueId, o.cap, o.keepStaffVenueIds ?? [])).deactivated
}

/**
 * The rule (founder, 2026-09-27 — Shopify's model): whoever doesn't fit is deactivated automatically, in a fixed order.
 *   1. An explicit selection goes first: anyone outside it is deactivated.
 *   2. The OWNER always stays (ownership can move after choosing; a locked-out owner can't even re-upgrade).
 *      SUPERADMIN never counts.
 *   3. Pending invitations lose their seat first (most recent first), then the users inactive the longest
 *      (never logged in first).
 * Deactivated = active:false + deactivatedBySeatCap, so a re-upgrade brings exactly them back. Nothing is deleted.
 */
async function ajustar(tx: Prisma.TransactionClient, venueId: string, cap: number, keep: string[]) {
  const rows = await getCapCountingStaffVenues(venueId, tx)
  const owners = rows.filter(r => r.role === StaffRole.OWNER)
  const others = rows.filter(r => r.role !== StaffRole.OWNER)
  const outsideSelection = keep.length > 0 ? others.filter(r => !keep.includes(r.id)) : []
  const candidates = keep.length > 0 ? others.filter(r => keep.includes(r.id)) : others
  // Most recently active first, never-logged-in last; the id breaks ties so the outcome never depends on row order.
  const lastSeen = (r: (typeof rows)[number]) => r.staff.lastLoginAt?.getTime() ?? -Infinity
  const ranked = [...candidates].sort((a, b) => lastSeen(b) - lastSeen(a) || a.id.localeCompare(b.id))
  const room = Math.max(0, cap - owners.length)
  const toDeactivate = [...outsideSelection, ...ranked.slice(room)].map(r => r.id)

  let deactivated = 0
  if (toDeactivate.length > 0) {
    const result = await tx.staffVenue.updateMany({
      where: { venueId, active: true, id: { in: toDeactivate }, role: { notIn: [StaffRole.SUPERADMIN, StaffRole.OWNER] } },
      // Mark these rows as "the seat cap turned this off" so a later RE-UPGRADE to Pro/Premium
      // can auto-reactivate EXACTLY them (restaurarLugares) — never people who were
      // fired/quit (those rows keep deactivatedBySeatCap=false).
      // DELIBERATE: pin is KEPT here (every baja path clears it instead) — these people
      // didn't leave; on re-upgrade they come back and must keep their TPV PIN. If the
      // venue reassigns the PIN meanwhile, the grant path frees it from this inactive row.
      // (Allowlisted in tests/unit/services/staffvenue-baja-libera-pin.test.ts.)
      data: { active: false, endDate: new Date(), deactivatedBySeatCap: true },
    })
    deactivated = result.count
  }

  // Pending invitations lose their seat first: the oldest keep whatever room the active team left, the rest are revoked.
  const seatsLeft = room - Math.min(room, ranked.length)
  const pendingInvites = {
    venueId,
    status: InvitationStatus.PENDING,
    expiresAt: { gt: new Date() },
    role: { not: StaffRole.SUPERADMIN },
  }
  const stillFit =
    seatsLeft > 0
      ? await tx.invitation.findMany({
          where: pendingInvites,
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: seatsLeft,
          select: { id: true },
        })
      : []
  const revoked = await tx.invitation.updateMany({
    where: stillFit.length > 0 ? { ...pendingInvites, id: { notIn: stillFit.map(i => i.id) } } : pendingInvites,
    data: { status: InvitationStatus.REVOKED },
  })

  if (deactivated > 0 || revoked.count > 0) {
    await writeLegacyActivityAuditTx(tx, {
      venueId,
      action: 'SEAT_CAP_ENFORCED',
      entity: 'Venue',
      entityId: venueId,
      data: { cap, deactivatedStaffVenueIds: toDeactivate, revokedInvitations: revoked.count, explicitSelection: keep.length > 0 },
    })
  }
  return { deactivated, revokedInvitations: revoked.count, explicitSelection: keep.length > 0 }
}

/**
 * Planes libres B3 (r4 #4, r5 #4): THE restorer. Unlimited read without locks → develop's single statement (ola 3). A number → in
 * its own transaction: pending invitations FOR UPDATE → `lockSeatCap` →
 * re-reads the cap with `topeDeUsuarios` (never receives it: the one its caller saved may be stale if another plan change
 * landed in between). Unlimited → everyone the cap turned off comes back; a number → up to it, counting active seats plus
 * outstanding invitations. Without new contracts it answers as before (paid Pro → all; old Básico → up to
 * its cap). Audited after the commit, best-effort (`SEAT_CAP_RESTORED`, with `reason` when the caller gives one).
 *
 * @returns the number of seats reactivated.
 */
export async function restaurarLugares(
  venueId: string,
  o: { motivo?: 'BASIC_PLAN'; paciente?: boolean; enLinea?: boolean } = {},
): Promise<number> {
  // Ola 3 (Codex b1b r3 #2): primero el tope SIN candados. Ilimitado (Pro pagado, exento, cortesía sin tope) → lo de develop: UNA
  // sentencia, sin transacción, sin `lock_timeout` ni candados, así una aceptación de invitación en curso no retiene ni tumba al
  // webhook de Stripe. Con tope (Básico, contrato nuevo), el camino con candados de abajo, que lo vuelve a leer bajo ellos.
  // ponytail: un cambio contrario guardado en ese mismo instante (bajar a un tope) puede quedar con gente de más, igual que en
  // develop, hasta el siguiente recorte; releer también bajo candados aquí si alguna vez pasa.
  if ((await topeDeUsuarios(venueId, new Date())) === null)
    return terminarRestaurar(venueId, await reactivarEn(prisma, venueId, null), null, o.motivo)
  const restaurar = async (tx: Prisma.TransactionClient) => {
    // R2: un reintento en segundo plano espera los candados hasta 20 s. Ola 2b: el primer intento EN LÍNEA (el que corre dentro
    // del webhook de Stripe o de quien cambió el plan) se rinde a los ~4 s por candado: no retiene a quien llama detrás de una
    // aceptación de invitación; lo sigue el reintento suelto.
    if (o.paciente) await tx.$executeRaw`SET LOCAL lock_timeout = '20s'`
    else if (o.enLinea) await tx.$executeRaw`SET LOCAL lock_timeout = '4s'`
    await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
    await lockSeatCap(tx, [venueId])
    const cap = await topeDeUsuarios(venueId, new Date(), tx)
    return { cap, restored: await reactivarEn(tx, venueId, cap) }
  }
  const { cap, restored } = o.paciente
    ? await prisma.$transaction(restaurar, { timeout: 30_000, maxWait: 10_000 })
    : await prisma.$transaction(restaurar)
  return terminarRestaurar(venueId, restored, cap, o.motivo)
}

async function terminarRestaurar(venueId: string, restored: string[], cap: number | null, motivo?: 'BASIC_PLAN'): Promise<number> {
  await auditSeatsRestored(venueId, restored, cap, motivo)
  if (restored.length > 0) logger.info('🪑 Seat-cap-deactivated seats restored', { venueId, cap, reactivated: restored.length })
  return restored.length
}

/**
 * C13 (Codex b1b r1 #13): how the callers that bring people back after a payment retry {@link restaurarLugares} (with `retry` of
 * `@/utils/retry`). It now waits for the invitations and the seat-cap lock (before planes libres it updated the rows directly), so
 * one busy wait could time out and leave people suspended after paying. Three attempts, ~200 ms then ~400 ms apart; after the third
 * the error propagates and the CALLER decides (the webhook logs it and keeps its SUCCESS, the hybrid delivery lets its sweep retry).
 */
export const REINTENTOS_DE_RESTAURAR = { retries: 2, initialDelay: 200, context: 'restaurarLugares' } as const

/** R2: las esperas de los reintentos en segundo plano de {@link restaurarLugaresSinTumbar} (4 más tras el primer intento). */
const ESPERAS_DE_RESTAURAR_MS = [5_000, 10_000, 20_000, 30_000]

/**
 * R2 (Codex b1b r2 #2): restaurar los lugares DESPUÉS de un cambio de plan ya guardado (webhook de Stripe, prueba, conversión,
 * cortesía) sin tumbar ni demorar a quien llama. El primer intento corre aquí, una vez, con los plazos de Prisma por defecto y
 * `lock_timeout` de ~4 s por candado (ola 2b; con tope finito: ilimitado es la sentencia de develop, sin candados, ola 3); si falla se devuelve `null` y siguen hasta 4 intentos SUELTOS, pacientes, a los 5, 10, 20 y 30 s, con una
 * copia del contexto de esta operación (regla 8 de `contexto-de-ejecucion.md`). Al rendirse: 🚨 y una fila `SEAT_CAP_RESTORE_FAILED`.
 * Nunca lanza.
 * ponytail: los reintentos viven en memoria; un reinicio del proceso los pierde (queda la persona apagada hasta el siguiente
 * cambio de plan o de equipo). Una fila «por restaurar» con barrido si alguna vez pasa.
 */
export async function restaurarLugaresSinTumbar(venueId: string): Promise<number | null> {
  try {
    return await restaurarLugares(venueId, { enLinea: true })
  } catch (error) {
    logger.warn('🪑 No se pudieron restaurar los lugares; se reintenta en segundo plano', { venueId, error: mensajeDe(error) })
    const ctx = getContext()
    let copia: ExecutionContext | undefined
    if (ctx) {
      // Sin la cancelación ni la marca de lote de la petición: el trabajo suelto no debe heredarlas para siempre.
      const { cancellation: _c, prismaBatch: _b, ...resto } = ctx
      copia = resto
    }
    reintentarRestaurar(venueId, copia, 0)
    return null
  }
}

const mensajeDe = (e: unknown) => (e instanceof Error ? e.message : String(e))

function reintentarRestaurar(venueId: string, contexto: ExecutionContext | undefined, i: number): void {
  const vuelta = () =>
    restaurarLugares(venueId, { paciente: true }).then(
      () => undefined,
      async (error: unknown) => {
        if (i + 1 < ESPERAS_DE_RESTAURAR_MS.length) return reintentarRestaurar(venueId, contexto, i + 1)
        const intentos = ESPERAS_DE_RESTAURAR_MS.length + 1
        logger.error(
          '🚨 🪑 Los lugares NO se restauraron tras todos los intentos (el plan sí quedó); se reponen a mano o con el siguiente cambio',
          {
            venueId,
            intentos,
            error: mensajeDe(error),
          },
        )
        await logAction({
          venueId,
          action: 'SEAT_CAP_RESTORE_FAILED',
          entity: 'Venue',
          entityId: venueId,
          data: { intentos, error: mensajeDe(error) },
        })
      },
    )
  const t = setTimeout(
    () => void (contexto ? runWithContext({ ...contexto }, vuelta) : runOutsideContext(vuelta)),
    ESPERAS_DE_RESTAURAR_MS[i],
  )
  t.unref()
}

/**
 * Inside a transaction that already holds the invitations and `lockSeatCap`: brings back ONLY people the seat cap turned
 * off, most recently deactivated first, until active non-SUPERADMIN seats PLUS outstanding invitations reach `cap` (the count
 * every seat gate uses: bringing someone back must never strand an invite the owner already sent). `cap` null = all of them.
 */
async function reactivarEn(tx: Prisma.TransactionClient, venueId: string, cap: number | null): Promise<string[]> {
  const data = { active: true, endDate: null, deactivatedBySeatCap: false }
  if (cap === null)
    return (await tx.staffVenue.updateManyAndReturn({ where: { venueId, deactivatedBySeatCap: true }, data, select: { id: true } })).map(
      r => r.id,
    )
  const [active, pending] = await Promise.all([
    tx.staffVenue.count({ where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } } }),
    tx.invitation.count({
      where: { venueId, status: InvitationStatus.PENDING, expiresAt: { gt: new Date() }, role: { not: StaffRole.SUPERADMIN } },
    }),
  ])
  const room = cap - active - pending
  if (room <= 0) return []
  const back = await tx.staffVenue.findMany({
    where: { venueId, deactivatedBySeatCap: true },
    orderBy: [{ endDate: 'desc' }, { id: 'asc' }],
    take: room,
    select: { id: true },
  })
  if (back.length === 0) return []
  const restored = await tx.staffVenue.updateManyAndReturn({
    where: { venueId, deactivatedBySeatCap: true, id: { in: back.map(r => r.id) } },
    data,
    select: { id: true },
  })
  return restored.map(row => row.id)
}

/**
 * Final review #9: bringing people back changes who can enter the venue, so it leaves its ActivityLog. Outside the
 * transaction and best-effort (`logAction` never throws): a failed audit never undoes nor fails the restore.
 */
async function auditSeatsRestored(venueId: string, restored: string[], cap: number | null, reason?: 'BASIC_PLAN') {
  if (restored.length === 0) return
  try {
    const data = reason ? { restored, cap, reason } : { restored, cap }
    await logAction({ venueId, action: 'SEAT_CAP_RESTORED', entity: 'Venue', entityId: venueId, data })
  } catch (error) {
    logger.warn('🪑 SEAT_CAP_RESTORED audit failed; the restore stands', { venueId, error })
  }
}

/**
 * Cancel a pending seat reconciliation (used when the owner REACTIVATES the plan before period
 * end — nobody should be deactivated). Idempotent: a no-pending venue is a no-op.
 *
 * @returns true if a pending reconciliation was cleared, false if there was none.
 */
export async function clearPendingReconciliation(venueId: string): Promise<boolean> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { pendingSeatReconciliation: true },
  })
  if (!venue?.pendingSeatReconciliation) return false

  await prisma.venue.update({
    where: { id: venueId },
    data: { pendingSeatReconciliation: null as unknown as object },
  })

  logger.info('🪑 Pending seat reconciliation cleared (downgrade undone)', { venueId })
  return true
}

/**
 * Read-only helper for the MCP seat-status tool + the dashboard's plan/seat-status endpoint:
 * the venue's cap, its usage breakdown, whether one more seat can be added, and the exempt flag.
 *
 * Cap usage `current = active + pending`, where `pending` = outstanding (PENDING, not-yet-expired)
 * invitations that each reserve a seat. The legacy fields (`cap` / `current` / `allowed` / `exempt`)
 * are unchanged in meaning except that `current` now includes pending invites; `active` / `pending`
 * are additive so existing callers keep working.
 */
export async function getVenueSeatStatus(venueId: string): Promise<{
  cap: number | null
  active: number
  pending: number
  current: number
  allowed: boolean
  exempt: boolean
}> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { ...GRANDFATHER_SELECT } })
  // Exempt by the venue's own flag OR its organization's — same resolver the cap itself uses,
  // so this status can never disagree with the gate it is reporting on.
  const exempt = resolveGrandfathered(venue)
  const [cap, active, pending] = await Promise.all([
    getVenueSeatCap(venueId),
    getActiveSeatCount(venueId),
    getPendingInvitationCount(venueId),
  ])
  const current = active + pending
  // Unlimited (cap null) is always allowed; otherwise allowed only while current < cap.
  const allowed = cap === null ? true : current < cap
  return { cap, active, pending, current, allowed, exempt }
}

export default {
  getDowngradePreview,
  scheduleDowngradeToFree,
  executeSeatReconciliation,
  restaurarLugares,
  ajustarEquipoEn,
  clearPendingReconciliation,
  getVenueSeatStatus,
  assertKeepSelection,
}
