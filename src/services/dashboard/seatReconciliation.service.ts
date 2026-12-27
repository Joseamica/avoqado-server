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

import { InvitationStatus, OrgRole, StaffRole, type Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import logger from '../../config/logger'
import { nombreDeGratis, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import AppError, { BadRequestError } from '../../errors/AppError'
import { loVistoCambio } from '../shared/loVistoCambio'
import { canAssignRole } from '@/lib/permissions'
import { FILA_DE_SUPERADMIN } from '@/services/access/rangoEnLaSucursal'
import {
  FREE_TIER_SEAT_CAP,
  getVenueSeatCap,
  getActiveSeatCount,
  getPendingInvitationCount,
  lockSeatCap,
  planQueSubeElTope,
  topeYContrato,
} from '@/services/access/seatCap.service'
import { contratosNuevosQueMandan } from '@/services/planesLibres/planQueManda'
import { marcarSeleccionUsada, pagosDelNegocio, seleccionPorAplicar } from '@/services/planesLibres/contratoLocal.service'
import { GRANDFATHER_SELECT, resolveGrandfathered } from '@/services/access/grandfather'
import { cancelPlan, type CancelPlanInput, type PlanState } from './planState.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { retrievePlanSubscription } from '../stripe.service'
import { activeBasicSeatCaps } from '@/services/launchCampaigns/basicPlanAccess'
import { utcTs } from '@/utils/sqlDates'

/** Persisted shape of Venue.pendingSeatReconciliation. */
export interface PendingSeatReconciliation {
  /** StaffVenue ids the owner chose to keep ACTIVE on Free (OWNER always included). */
  keepStaffVenueIds: string[]
  /** ISO period end the cancellation lands on — when execution is expected to run. */
  scheduledFor: string
  /** ISO timestamp the selection was captured. */
  createdAt: string
  /**
   * Planes libres (dirección b2-s2 r3): una elección de «Quitar tarjeta» guarda cuántos pagos llevaba el negocio al elegirla
   * (`pagosDelNegocio`). Ver {@link laEleccionSigueVigente}. Sin este campo, la bajada clásica de hoy.
   */
  ligadaA?: { pagos: number }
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
export async function getDowngradePreview(venueId: string, tope: number | null = DOWNGRADE_CAP): Promise<DowngradePreview> {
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

  // Planes libres B2-S2 (Codex d3 plan r2 H8): con un plan v2, su tope (el de la publicación que se compraría); `null` = sin tope: nadie
  // tiene que elegir y caben todos.
  const cap = tope ?? currentActive
  return {
    required: currentActive > cap,
    cap,
    currentActive,
    keepMax: cap,
    staff,
  }
}

/**
 * Planes libres B2-S2 (Codex d3 plan r3 H7, spec §3.3): «quién se queda» al pasar a Gratis desde un plan libre («Quitar tarjeta»). Se
 * valida como {@link scheduleDowngradeToFree} (tope de Gratis, la dueña siempre) y se guarda en `pendingSeatReconciliation` para el
 * recorte de `scheduledFor`, ligada al periodo que termina (`ligadaA`): el recorte la aplica sólo si después no se compró, renovó ni
 * regaló otro plan ({@link laEleccionSigueVigente}), así que no hay nada que deshacer si la cancelación falla, tarda o se pierde su
 * respuesta (dirección b2-s2 r3, `docs/audit/2026-12-04-planes-libres/direccion.md`). Con el equipo dentro del tope no hay qué elegir y
 * no guarda nada. Corre dentro de la transacción de quien llama: un error la deshace.
 */
export async function guardarQuienSeQueda(
  db: Prisma.TransactionClient,
  venueId: string,
  keepStaffVenueIds: string[],
  scheduledFor: Date | null,
  pagos: number,
): Promise<void> {
  const keep = Array.from(new Set(keepStaffVenueIds))
  const [rows, owner, currentActive] = await Promise.all([
    getCapCountingStaffVenues(venueId, db),
    findOwnerStaffVenue(venueId),
    getActiveSeatCount(venueId),
  ])
  if (currentActive <= DOWNGRADE_CAP) return
  const error = await errorDeSeleccion(keep, DOWNGRADE_CAP, new Set(rows.map(r => r.id)), owner?.id ?? null)
  if (error) throw new BadRequestError(error)
  const pending: PendingSeatReconciliation = {
    keepStaffVenueIds: keep,
    scheduledFor: scheduledFor?.toISOString() ?? '',
    createdAt: new Date().toISOString(),
    ligadaA: { pagos },
  }
  await db.venue.update({ where: { id: venueId }, data: { pendingSeatReconciliation: pending as unknown as object } })
}

/**
 * Dirección b2-s2 r3 («lo que elige queda ligado a ese cambio y vence con él», spec §3.3): una elección de «Quitar tarjeta» deja de valer
 * sólo si ella PAGÓ otra vez después de elegir: `pagosDelNegocio` es mayor que al elegir (Codex b2-s2 r4, r5 y r6: un contrato sin pagar,
 * una función suelta, una prórroga, una cortesía, una prueba extendida o un prepago acortado no lo mueven). Sin `ligadaA` (la bajada
 * clásica), como hoy, sin consultar nada.
 */
async function laEleccionSigueVigente(tx: Prisma.TransactionClient, venueId: string, pending: PendingSeatReconciliation): Promise<boolean> {
  if (!pending.ligadaA) return true
  if (typeof pending.ligadaA.pagos !== 'number') return false
  return (await pagosDelNegocio(tx, venueId)) <= pending.ligadaA.pagos
}

/**
 * Why this "who stays" selection can't be used, or null when it can — against the DESTINATION's cap (planes libres B3: a
 * plan of 3 accepts 3 even though Free is 2). Messages surface raw to the owner. `aGratis`: whether the destination IS Free
 * (by default, a cap of 2, as today); a paid v2 plan passes `false` so a cap of 2 reads «tu nuevo plan» (ola r7 ronda 1, M2).
 */
export async function errorDeSeleccion(
  keep: string[],
  cap: number,
  validIds: Set<string>,
  ownerId: string | null,
  aGratis: boolean = cap === FREE_TIER_SEAT_CAP,
): Promise<string | null> {
  // Ola r6 (K): Gratis con el nombre que publicó la vigente (interruptor y v2); apagado, el de hoy sin leer la oferta.
  if (keep.length > cap)
    return `Solo puedes conservar ${cap} usuarios en ${
      aGratis ? `el plan ${nombreDeGratis(PLANES_LIBRES_LISTOS ? await vigenteV2ParaMostrar() : null)}` : 'tu nuevo plan'
    }.`
  if (keep.some(id => !validIds.has(id))) return 'Uno de los usuarios seleccionados no pertenece a esta sucursal o no está activo.'
  if (!ownerId) return 'Esta sucursal no tiene un propietario activo. Contacta a soporte.'
  if (!keep.includes(ownerId)) return 'El propietario debe conservar su acceso. Inclúyelo en la selección.'
  return null
}

/**
 * Checks a "who stays" choice against the venue's current team (the hybrid checkout carries one, spec §4.1), against Free's cap
 * or, for a paid v2 plan (ola r7 D), its cap — the one its delivery applies — never named «Gratis» (ronda 1, M2).
 */
export async function assertKeepSelection(venueId: string, keepStaffVenueIds: string[], topeDelPlanDePago?: number): Promise<void> {
  const keep = Array.from(new Set(keepStaffVenueIds))
  const [rows, owner] = await Promise.all([getCapCountingStaffVenues(venueId), findOwnerStaffVenue(venueId)])
  const validIds = new Set(rows.map(r => r.id))
  const error =
    topeDelPlanDePago === undefined
      ? await errorDeSeleccion(keep, DOWNGRADE_CAP, validIds, owner?.id ?? null)
      : await errorDeSeleccion(keep, topeDelPlanDePago, validIds, owner?.id ?? null, false)
  if (error) throw new BadRequestError(error)
}

/**
 * Con quién se quedaría el negocio si su plan terminara con el equipo de HOY. Lanza lo mismo que la bajada si la selección no sirve; con el
 * equipo ya dentro del tope no hay qué elegir y la selección no se usa (`elegidos` vacío). `null`: con ese plan nadie elige ahora; vale la
 * que ya se había guardado, si sigue vigente (lo mismo que aplica {@link executeSeatReconciliation}), o decide el orden de siempre.
 */
export async function equipoAlPasarAGratis(venueId: string, keepStaffVenueIds: string[] | null) {
  const keep = Array.from(new Set(keepStaffVenueIds ?? [])) // de-dupe defensively
  const [rows, owner, currentActive, guardada] = await Promise.all([
    getCapCountingStaffVenues(venueId),
    findOwnerStaffVenue(venueId),
    getActiveSeatCount(venueId),
    keepStaffVenueIds === null ? laYaElegida(venueId) : [],
  ])
  const hayQueElegir = keepStaffVenueIds !== null && currentActive > DOWNGRADE_CAP
  if (hayQueElegir) {
    // A real selection is required when over the cap (clearest message first).
    if (keep.length === 0) throw new BadRequestError(`Debes elegir hasta ${DOWNGRADE_CAP} usuarios que conservarán su acceso.`)
    const error = await errorDeSeleccion(keep, DOWNGRADE_CAP, new Set(rows.map(r => r.id)), owner?.id ?? null)
    if (error) throw new BadRequestError(error)
  }
  const elegidos = hayQueElegir ? keep : guardada
  const { seVan, lugares } = repartir(rows, DOWNGRADE_CAP, elegidos)
  const fuera = new Set(seVan)
  return { elegidos, currentActive, tope: DOWNGRADE_CAP, seQuedan: rows.filter(r => !fuera.has(r)), seVan, lugares }
}

/** Quién se queda, según lo último que eligió la dueña y todavía vale (vacío: nadie eligió). */
async function laYaElegida(venueId: string): Promise<string[]> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { pendingSeatReconciliation: true } })
  const pending = venue?.pendingSeatReconciliation as PendingSeatReconciliation | null | undefined
  if (!pending || !Array.isArray(pending.keepStaffVenueIds)) return []
  return (await laEleccionSigueVigente(prisma, venueId, pending)) ? pending.keepStaffVenueIds : []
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
  // hz:39ee10e9:D9 · `elegidos`: la decisión que vio quien confirma (vacía: cabían todos y nadie eligió). Si en ese instante alguien entra o
  // sale y ya sería otra, no se cancela nada: guardar una selección que se dijo que no se usaba dejaba fuera a quien se iba a quedar.
  { elegidos: vistos, ...input }: CancelPlanInput & { elegidos?: string[] } = {},
): Promise<PlanState> {
  const { elegidos, currentActive } = await equipoAlPasarAGratis(venueId, keepStaffVenueIds)
  if (vistos && [...vistos].sort().join() !== [...elegidos].sort().join()) throw loVistoCambio()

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
    keepStaffVenueIds: elegidos,
    scheduledFor: scheduledFor ?? '',
    createdAt: new Date().toISOString(),
  }

  await prisma.venue.update({
    where: { id: venueId },
    data: { pendingSeatReconciliation: pending as unknown as object },
  })

  logger.info('🪑 Downgrade scheduled: pending seat reconciliation captured', {
    venueId,
    selectionNeeded: currentActive > DOWNGRADE_CAP,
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
 * Deactivated = active:false + deactivatedBySeatCap, so the owner can bring exactly them back once a plan has room
 * ({@link reactivateSeatCapSuspended}; nobody comes back alone, hz:4f44541a:D13). Nothing is deleted.
 * A venue that is still unlimited (another paid plan, or grandfathered) is left alone, pending selection included.
 * All writes and the audit row go in one transaction; a failure propagates (the webhook event stays FAILED and the
 * cron replays it). Idempotent: a second run finds the team within the cap and changes nothing.
 *
 * options.keepStaffVenueIds — an explicit "who stays" choice (a hybrid purchase carries one) that wins over the pending selection.
 *
 * @returns the number of seats deactivated.
 */
export async function executeSeatReconciliation(
  venueId: string,
  options: {
    keepStaffVenueIds?: string[]
    /**
     * D8: el vigilante de planes libres pregunta, ya con los candados, el reloj de después y la MISMA selección pendiente que se va a
     * aplicar (Codex b1b r10 #5), si todavía no toca recortar.
     */
    noTodavia?: (
      tx: Prisma.TransactionClient,
      ahora: Date,
      pendiente: PendingSeatReconciliation | null,
      /**
       * hz:e0fc2249:D3 (Codex r6 #2, r7 #2): el tope que se va a aplicar y el contrato nuevo que lo da (`null` = ninguno), para que
       * quien pregunta los coteje al final de su lectura.
       */
      aplica: { tope: number; contratoId: string | null },
    ) => Promise<boolean>
  } = {},
): Promise<number> {
  // Ola 3 (Codex b1b r3 #3): like develop, the cap is read first WITHOUT locks. Unlimited (exempt, another paid plan) → nothing to
  // trim and the pending selection stays, without opening the transaction: an accept holding its invitation can't make the end of a
  // plan wait or fail. A number goes in and is re-read under the locks below (still unlimited there → leaves, B3 / r5 #4).
  // ponytail: an unlimited plan that ends at this very instant is missed here, same as develop; its own change trims the team.
  if ((await getVenueSeatCap(venueId)) === null) return 0
  // All or nothing, audit row included: separate writes used to leave people deactivated with no audit row, and the
  // retry then had nothing left to record. A failure propagates, so the webhook event stays FAILED and the cron replays it.
  const outcome = await prisma.$transaction(async tx => {
    // Lock the venue's pending invitations FIRST, before reading the team: a concurrent accept either committed before
    // this point (its new seat shows up in the read below) or waits for this transaction and then finds its invitation
    // no longer PENDING. Reading the team first let an accept slip in between, uncounted (Codex, 28-sep).
    await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
    // And the seat-cap key: «Volver a activarlas» at the same moment either commits first (its people are trimmed below) or
    // waits and then reads the Free cap (hz:4f44541a:D13). Planes libres B3 (r5 #4): a plan change that commits while this waits
    // (an unlimited courtesy, say) is read here, never a cap read before it.
    await lockSeatCap(tx, [venueId])
    // C12 (Codex b1b r1 #12): the clock is read AFTER the locks: a courtesy saved while this waited
    // starts after a clock read before the wait and would be left out by `startsAt <= now`. Codex b1b r24 #1: and AT EACH read,
    // like develop: a Básico that ends between two reads is read as ended by the second one.
    // Still unlimited (another paid plan covers it, or grandfathered): nothing to enforce. The pending selection is left
    // alone: a late webhook of an OLDER subscription must not wipe the owner's choice for a later downgrade.
    // Codex b1b r25 #1: sin hora fijada, cada lectura del tope toma la suya al hacerse (como develop).
    // Planes libres (olas 11 y 12): el tope que recorta sale de una lectura completa del plan (el lector es estricto); si no lo es, lanza
    // y no se apaga a nadie (quien llama lo repite: el vigilante, el reintento del webhook).
    const cap = await getVenueSeatCap(venueId, tx)
    if (cap === null) return { deactivated: 0, revokedInvitations: 0, explicitSelection: false, cap }

    // The pending choice belongs to the Pro→Free downgrade: with a paid Plan Básico (final review #4) or a new contract
    // governing, a late Pro→Free webhook trims to THAT cap and the owner's selection (fewer people) no longer applies. It
    // is still cleared below. Read in the same transaction, after the cap: an unlimited venue never gets here.
    const hayBasico = (await activeBasicSeatCaps([venueId], new Date(), tx)).has(venueId)
    // Codex b1b r26: «Quién se queda» se lee DESPUÉS de esa consulta, como develop: una elección que se guarda mientras tanto cuenta.
    // D8 parada 10 (a): con la marca del negocio, en la misma lectura; sólo con «sí» se pregunta si manda un contrato nuevo.
    const venue = await tx.venue.findUnique({
      where: { id: venueId },
      select: { pendingSeatReconciliation: true, conContratosNuevos: true },
    })
    const elDeAhora = venue?.conContratosNuevos ? (await contratosNuevosQueMandan([venueId], new Date(), tx)).get(venueId) : undefined
    // Codex b1b r32: manda sólo si el tope que se aplica (leído arriba) es el SUYO. Un contrato que confirmó entre las dos lecturas no cuenta
    // todavía: mezclar el tope de Gratis con su «la elección ya no aplica» apagaba justo a quien la dueña eligió conservar.
    // C1 (r26 #1): si el cotejo falla (una publicación o una conversión entró entre las dos lecturas), esta pasada no suspende a nadie
    // y sale, sin consulta nueva; la siguiente recalcula con el plan que ya manda. Con la marca apagada no hay segunda lectura: como B.
    if (elDeAhora && elDeAhora.seatCap !== cap) return null
    const nuevo = elDeAhora
    const anotherPlanGoverns = hayBasico || !!nuevo
    const pending = venue?.pendingSeatReconciliation as PendingSeatReconciliation | null | undefined
    if (
      options.noTodavia &&
      (await options.noTodavia(tx, new Date(), pending ?? null, { tope: cap, contratoId: nuevo?.contratoId ?? null }))
    )
      return null
    // An explicit choice (the one a hybrid checkout carried) wins over the pending one; empty means "none given". Codex b1b r31 #5: not
    // under a LOCAL contract: it was made for what that purchase left (Free), and would turn off someone who fits in the prueba.
    // C1 (r7 #10, r9 #6): under a LOCAL contract, the choice that contract carries (once), read from the contract that gave this cap.
    // Ola r8 (C, Codex coherencia r6 #1): under a v2 card plan, after an explicit choice, the one its purchase carried (once): bought
    // under an unlimited courtesy, the delivery trimmed nobody and the choice waits for the courtesy to end. Ola r9 (Minor 2 of the r8
    // review): an explicit choice that wins over it also settles it (marked below), so a later pass without one won't apply it on top.
    const sel = nuevo?.fuente === 'LOCAL' || nuevo?.fuente === 'HIBRIDO' ? await seleccionPorAplicar(tx, venueId, nuevo) : null
    // Dirección b2-s2 r3: la de «Quitar tarjeta» sólo si sigue siendo la de este fin (sólo se pregunta cuando de verdad se usaría).
    const usaLaPendiente =
      nuevo?.fuente !== 'LOCAL' &&
      !options.keepStaffVenueIds?.length &&
      !sel &&
      !anotherPlanGoverns &&
      !!pending &&
      Array.isArray(pending.keepStaffVenueIds) &&
      (await laEleccionSigueVigente(tx, venueId, pending))
    const keep =
      nuevo?.fuente === 'LOCAL'
        ? (sel?.keep ?? [])
        : options.keepStaffVenueIds?.length
          ? options.keepStaffVenueIds
          : sel
            ? sel.keep
            : usaLaPendiente
              ? pending!.keepStaffVenueIds
              : []
    // D8 parada 7: las invitaciones que alguien esté aceptando se esperan, como develop.
    // Cleared once handled, so a re-delivered webhook (or a manual re-run) is a safe no-op. Before the audit row, as develop: a
    // selection the owner saves meanwhile waits for this row and is kept (Codex b1b r27 #1).
    const result = await ajustar(tx, venueId, cap, keep, 'esperar', async () => {
      if (pending) await tx.venue.update({ where: { id: venueId }, data: { pendingSeatReconciliation: null as unknown as object } })
    })
    if (sel) await marcarSeleccionUsada(tx, sel, new Date())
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
  return (await ajustar(tx, venueId, o.cap, o.keepStaffVenueIds ?? [], 'saltarYRepetir')).deactivated
}

/**
 * Qué hace el recorte con una invitación pendiente que otra transacción tiene tomada (alguien la está aceptando):
 * `esperar` = develop (la espera; quien la acepta no espera nada de este recorte); `saltarYRepetir` = la salta y, si ya no cabría,
 * 409 INVITACION_EN_CURSO (quien llama tiene el tope que esa aceptación espera: Astra #10).
 */
type InvitacionesTomadas = 'esperar' | 'saltarYRepetir'

/** A quién apaga el tope y cuántos lugares quedan para invitaciones. La misma cuenta para avisarlo y para hacerlo (hz:39ee10e9:D9). */
function repartir<R extends { id: string; role: StaffRole; staff: { lastLoginAt: Date | null } }>(rows: R[], cap: number, keep: string[]) {
  const owners = rows.filter(r => r.role === StaffRole.OWNER)
  const others = rows.filter(r => r.role !== StaffRole.OWNER)
  const outsideSelection = keep.length > 0 ? others.filter(r => !keep.includes(r.id)) : []
  const candidates = keep.length > 0 ? others.filter(r => keep.includes(r.id)) : others
  // Most recently active first, never-logged-in last; the id breaks ties so the outcome never depends on row order.
  const lastSeen = (r: R) => r.staff.lastLoginAt?.getTime() ?? -Infinity
  const ranked = [...candidates].sort((a, b) => lastSeen(b) - lastSeen(a) || a.id.localeCompare(b.id))
  const room = Math.max(0, cap - owners.length)
  return { seVan: [...outsideSelection, ...ranked.slice(room)], lugares: room - Math.min(room, ranked.length) }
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
async function ajustar(
  tx: Prisma.TransactionClient,
  venueId: string,
  cap: number,
  keep: string[],
  tomadas: InvitacionesTomadas,
  /** Codex b1b r27 #1: lo que develop escribe ANTES de la bitácora (limpiar «Quién se queda»). */
  antesDeLaBitacora?: () => Promise<void>,
) {
  const rows = await getCapCountingStaffVenues(venueId, tx)
  const { seVan, lugares } = repartir(rows, cap, keep)
  const toDeactivate = seVan.map(r => r.id)

  let deactivated = 0
  if (toDeactivate.length > 0) {
    const result = await tx.staffVenue.updateMany({
      where: { venueId, active: true, id: { in: toDeactivate }, role: { notIn: [StaffRole.SUPERADMIN, StaffRole.OWNER] } },
      // Mark these rows as "the seat cap turned this off" so the owner's «Volver a activarlas»
      // (reactivateSeatCapSuspended) offers EXACTLY them — never people who were fired/quit
      // (those rows keep deactivatedBySeatCap=false).
      // DELIBERATE: pin is KEPT here (every baja path clears it instead) — these people
      // didn't leave; when the owner brings them back they must keep their TPV PIN. If the
      // venue reassigns the PIN meanwhile, the grant path frees it from this inactive row.
      // (Allowlisted in tests/unit/services/staffvenue-baja-libera-pin.test.ts.)
      data: { active: false, endDate: new Date(), deactivatedBySeatCap: true },
    })
    deactivated = result.count
  }

  // Pending invitations lose their seat first: the oldest keep whatever room the active team left, the rest are revoked.
  const seatsLeft = lugares
  const revoked = tomadas === 'esperar' ? await revocarComoDevelop(tx, venueId, seatsLeft) : await revocarSinEsperar(tx, venueId, seatsLeft)

  await antesDeLaBitacora?.()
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

/** develop, tal cual: las que caben (las más viejas) se quedan; las demás se revocan, esperando la que alguien esté aceptando. */
async function revocarComoDevelop(tx: Prisma.TransactionClient, venueId: string, seatsLeft: number) {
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
  return tx.invitation.updateMany({
    where: stillFit.length > 0 ? { ...pendingInvites, id: { notIn: stillFit.map(i => i.id) } } : pendingInvites,
    data: { status: InvitationStatus.REVOKED },
  })
}

/**
 * D8 (Astra #10): only the ones this transaction can take. One another transaction holds (someone is accepting it) is skipped
 * instead of waited for, so no cycle forms with an accept that waits for the seat-cap lock the caller has: its accept re-checks
 * the cap under that lock once this commits. The rows this transaction already locked are never skipped.
 */
async function revocarSinEsperar(tx: Prisma.TransactionClient, venueId: string, seatsLeft: number) {
  // Codex b1b r13 #6: UNA hora para la lectura y el conteo (una invitación que vence entre los dos no compensa a la que se saltó).
  const vigentesDesde = new Date()
  const pendientes = (
    await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Invitation"
      WHERE "venueId" = ${venueId} AND "status" = 'PENDING' AND "expiresAt" > ${utcTs(vigentesDesde)} AND "role" <> 'SUPERADMIN'
      ORDER BY "createdAt" ASC, "id" ASC
      FOR UPDATE SKIP LOCKED`
  ).map(r => r.id)
  // Codex b1b r12 #6: si se saltó alguna que ya no cabría, no se deja «Pendiente» con el tope lleno: la transacción entera se repite
  // después (el SUPERADMIN vuelve a intentar).
  const todas = await tx.invitation.count({
    where: { venueId, status: InvitationStatus.PENDING, expiresAt: { gt: vigentesDesde }, role: { not: StaffRole.SUPERADMIN } },
  })
  if (todas > pendientes.length && todas > Math.max(0, seatsLeft))
    throw new AppError(
      'Alguien está aceptando una invitación de este negocio en este momento. Intenta de nuevo en un minuto.',
      409,
      true,
      'INVITACION_EN_CURSO',
    )
  const fuera = pendientes.slice(Math.max(0, seatsLeft))
  return fuera.length > 0
    ? tx.invitation.updateMany({
        where: { id: { in: fuera }, status: InvitationStatus.PENDING },
        data: { status: InvitationStatus.REVOKED },
      })
    : { count: 0 }
}

/**
 * hz:4f44541a:D13 (Codex c1 #5): nunca se ofrece volver a prender a quien SOPORTE sacó de la organización de la sucursal (su
 * membresía ahí está apagada). Las bajas de antes de D13 dejaron la marca en su ficha suspendida. Quien no tiene membresía en
 * esa organización no se toca.
 */
const NO_A_QUIEN_SALIO_DE_LA_ORGANIZACION = (venueId: string) =>
  ({
    NOT: { staff: { organizations: { some: { isActive: false, organization: { venues: { some: { id: venueId } } } } } } },
  }) satisfies Prisma.StaffVenueWhereInput

/** Quien el tope de usuarios apagó en esta sucursal y la dueña puede volver a prender (cuenta activa, sigue en la organización). */
const APAGADOS_POR_EL_TOPE = (venueId: string) =>
  ({
    venueId,
    active: false,
    deactivatedBySeatCap: true,
    staff: { active: true },
    ...NO_A_QUIEN_SALIO_DE_LA_ORGANIZACION(venueId),
  }) satisfies Prisma.StaffVenueWhereInput

/** Lo que el aviso de Equipo enseña: cuántos son y los nombres de los últimos en apagarse. */
const NOMBRES_EN_EL_AVISO = 20

export interface SeatCapSuspendedPerson {
  id: string
  firstName: string
  lastName: string
  role: StaffRole
  since: Date | null
}

const PERSONA_DEL_AVISO = {
  id: true,
  role: true,
  endDate: true,
  staff: { select: { firstName: true, lastName: true } },
} satisfies Prisma.StaffVenueSelect

function personaDelAviso(row: Prisma.StaffVenueGetPayload<{ select: typeof PERSONA_DEL_AVISO }>): SeatCapSuspendedPerson {
  return { id: row.id, firstName: row.staff.firstName, lastName: row.staff.lastName, role: row.role, since: row.endDate }
}

/**
 * Nunca a alguien de rango mayor que quien toca, con el rango COMPLETO (`rangoSegunSusCargos`): su ficha, ser dueña de la
 * organización o superadmin en cualquier sucursal (Codex p2 #2), como la edición de una ficha en Equipo.
 */
function alAlcanceDe(venueId: string, callerRole: StaffRole): Prisma.StaffVenueWhereInput {
  if (callerRole === StaffRole.SUPERADMIN) return {}
  return {
    role: { in: Object.values(StaffRole).filter(role => canAssignRole(callerRole, role)) },
    staff: {
      venues: { none: FILA_DE_SUPERADMIN },
      ...(!canAssignRole(callerRole, StaffRole.OWNER)
        ? { organizations: { none: { role: OrgRole.OWNER, isActive: true, organization: { venues: { some: { id: venueId } } } } } }
        : {}),
    },
  }
}

/**
 * A quiénes de la lista prendería «Volver a activarlas» AHORA: los apagados por el tope que estén en la lista y al alcance de
 * quien toca, los que se apagaron más recientemente primero, hasta el espacio del plan (activos + invitaciones pendientes, la
 * cuenta de `canAddSeat`). Lo usan la vista previa (sin candados) y la acción (bajo sus candados).
 */
async function quienesVolverian(
  db: Prisma.TransactionClient,
  venueId: string,
  opts: { callerRole: StaffRole; staffVenueIds?: string[] },
): Promise<{ cap: number | null; room: number | null; ids: string[]; people: SeatCapSuspendedPerson[] }> {
  const cap = await getVenueSeatCap(venueId, db)
  let room: number | null = null
  if (cap !== null) {
    const [active, pending] = await Promise.all([
      db.staffVenue.count({ where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } } }),
      db.invitation.count({
        where: { venueId, status: InvitationStatus.PENDING, expiresAt: { gt: new Date() }, role: { not: StaffRole.SUPERADMIN } },
      }),
    ])
    room = Math.max(0, cap - active - pending)
  }
  if (room === 0) return { cap, room, ids: [], people: [] }
  const rows = await db.staffVenue.findMany({
    where: {
      AND: [
        APAGADOS_POR_EL_TOPE(venueId),
        alAlcanceDe(venueId, opts.callerRole),
        ...(opts.staffVenueIds ? [{ id: { in: opts.staffVenueIds } }] : []),
      ],
    },
    orderBy: [{ endDate: 'desc' }, { id: 'asc' }],
    take: Math.min(room ?? Infinity, opts.staffVenueIds?.length ?? NOMBRES_EN_EL_AVISO),
    select: PERSONA_DEL_AVISO,
  })
  const people = rows.map(personaDelAviso)
  return { cap, room, ids: people.map(p => p.id), people }
}

/** Por qué alguien de la lista no volvió (hz:4f44541a:D13, parada 2: el aviso ya no adivina; lo dice el SERVIDOR al tocar). */
export type SeatCapNotRestoredReason = 'NO_ROOM' | 'OUT_OF_REACH' | 'NOT_SUSPENDED'

/**
 * Por qué no vuelve cada una de `ids`: sigue apagada y a su alcance = no cupo; apagada fuera de su alcance = puesto mayor; ya
 * no apagada por el tope = alguien la prendió o la dio de baja mientras tanto. La acción la llama con las fichas tomadas.
 */
async function porQueNoVuelven(
  db: Prisma.TransactionClient,
  venueId: string,
  ids: string[],
  callerRole: StaffRole,
): Promise<{ id: string; reason: SeatCapNotRestoredReason }[]> {
  if (ids.length === 0) return []
  const apagadas = await db.staffVenue.findMany({
    where: { AND: [APAGADOS_POR_EL_TOPE(venueId), { id: { in: ids } }] },
    select: { id: true },
    take: ids.length,
  })
  const siguenApagadas = new Set(apagadas.map(row => row.id))
  const aSuAlcance = new Set<string>()
  if (siguenApagadas.size > 0) {
    // Sólo el puesto, sin volver a exigir que siga apagada (Codex c6 #2).
    const rows = await db.staffVenue.findMany({
      where: { AND: [{ venueId }, alAlcanceDe(venueId, callerRole), { id: { in: [...siguenApagadas] } }] },
      select: { id: true },
      take: siguenApagadas.size,
    })
    rows.forEach(row => aSuAlcance.add(row.id))
  }
  return ids.map(id => ({
    id,
    reason: !siguenApagadas.has(id) ? 'NOT_SUSPENDED' : aSuAlcance.has(id) ? 'NO_ROOM' : 'OUT_OF_REACH',
  }))
}

/**
 * Vista previa de «Volver a activarlas» (el MCP la enseña antes de confirmar): quiénes volverían, sin escribir nada. Con
 * lista, también por qué no volvería cada una de las demás (Codex c7 #5): una selección vacía no se explica con la sucursal.
 */
export async function previewSeatCapReactivation(
  venueId: string,
  opts: { callerRole: StaffRole; staffVenueIds?: string[] },
): Promise<{
  cap: number | null
  room: number | null
  wouldRestore: string[]
  people: SeatCapSuspendedPerson[]
  wouldNotRestore: { id: string; reason: SeatCapNotRestoredReason; name?: string }[]
}> {
  const { cap, room, ids, people } = await quienesVolverian(prisma, venueId, opts)
  const faltan = [...new Set(opts.staffVenueIds ?? [])].filter(id => !ids.includes(id))
  if (faltan.length === 0) return { cap, room, wouldRestore: ids, people, wouldNotRestore: [] }
  // Con su nombre (Codex c8 #6): el MCP dice a quién le toca cada motivo.
  const [razones, fichas] = await Promise.all([
    porQueNoVuelven(prisma, venueId, faltan, opts.callerRole),
    prisma.staffVenue.findMany({
      where: { venueId, id: { in: faltan } },
      select: { id: true, staff: { select: { firstName: true, lastName: true } } },
      take: faltan.length,
    }),
  ])
  const nombres = new Map(fichas.map(f => [f.id, `${f.staff.firstName} ${f.staff.lastName}`.trim()]))
  return { cap, room, wouldRestore: ids, people, wouldNotRestore: razones.map(r => ({ ...r, name: nombres.get(r.id) })) }
}

/**
 * «Volver a activarlas» (hz:4f44541a:D13, rumbo B del founder, 13-dic): volver a un plan de pago ya no prende a nadie solo,
 * como Shopify, Atlassian y Slack. Quien edita el equipo prende a las personas que VIO en el aviso (la lista es obligatoria:
 * nunca a alguien distinto de lo que se enseñó, Codex p2 #7), las que caben y están a su alcance. Bajo el candado de las
 * invitaciones y el del tope (el orden de aceptar una invitación y del tope mismo), y con UNA entrada de bitácora en la misma
 * transacción (`auditData` lleva la procedencia del MCP, Codex p2 #8). Repetirlo no prende a nadie de más.
 */
export async function reactivateSeatCapSuspended(
  venueId: string,
  opts: { actorStaffId: string; callerRole: StaffRole; staffVenueIds: string[]; auditData?: Record<string, unknown> },
): Promise<{
  restored: string[]
  notRestored: { id: string; reason: SeatCapNotRestoredReason }[]
  cap: number | null
  remaining: number
}> {
  // Un bloqueo mutuo (40P01) la repite completa (hz:be88a847:D1): el cuerpo sólo toca la base, bitácora incluida.
  return withDeadlockRetry(
    async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${venueId} AND "status" = 'PENDING' FOR UPDATE`
      await lockSeatCap(tx, [venueId])
      // Las fichas de la lista NO se toman (Codex c8 #3): se cruzaban con la reasignación del PIN de soporte. Si una elegida ya
      // no puede volver al escribir (soporte la dio de baja o la ascendió), otra vuelta llena su lugar con la siguiente de la
      // lista, hasta agotarla (Codex c6 #2, c7 #4, c8 #4): nunca se dice «no cupo» con un lugar libre. Cada vuelta prueba al
      // menos una nueva, así que son a lo más tantas como la lista (≤ 100). El tope se lee ya con el candado.
      const lista = [...new Set(opts.staffVenueIds)]
      const probadas = new Set<string>()
      const restored: string[] = []
      let cap: number | null = null
      for (let vuelta = 0; ; vuelta++) {
        const resto = lista.filter(id => !probadas.has(id))
        if (resto.length === 0) break
        const elegidas = await quienesVolverian(tx, venueId, { ...opts, staffVenueIds: resto })
        if (vuelta === 0) cap = elegidas.cap
        if (elegidas.ids.length === 0) break
        elegidas.ids.forEach(id => probadas.add(id))
        const prendidas = (
          await tx.staffVenue.updateManyAndReturn({
            // El alcance se vuelve a exigir AL ESCRIBIR (Codex c3 #3), con las mismas condiciones de la lectura.
            where: { AND: [APAGADOS_POR_EL_TOPE(venueId), alAlcanceDe(venueId, opts.callerRole), { id: { in: elegidas.ids } }] },
            data: { active: true, endDate: null, deactivatedBySeatCap: false },
            select: { id: true },
          })
        ).map(row => row.id)
        restored.push(...prendidas)
        if (prendidas.length === elegidas.ids.length) break // nadie se cayó: ya se llenó el lugar o se acabó la lista
      }
      if (restored.length > 0) {
        // Bitácora clasificada (Codex c3 #7): con la organización y `actorStaffId`, quién lo hizo no se pierde si después se
        // borra su cuenta (la baja definitiva respeta esa referencia), como el check-in de una reserva.
        const { organizationId } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { organizationId: true } })
        await tx.activityLog.create({
          data: {
            actorType: 'HUMAN',
            organizationId,
            staffId: opts.actorStaffId,
            actorStaffId: opts.actorStaffId,
            venueId,
            action: 'SEAT_CAP_RESTORED',
            entity: 'Venue',
            entityId: venueId,
            data: { restored, cap, reason: 'OWNER', ...opts.auditData } as Prisma.InputJsonValue,
          },
        })
      }
      // Por qué no volvió cada una de las que faltan, leído bajo los mismos candados (parada 2, founder «b» del 14-dic): el
      // aviso de Equipo ya no adivina antes del toque.
      const notRestored = await porQueNoVuelven(
        tx,
        venueId,
        lista.filter(id => !restored.includes(id)),
        opts.callerRole,
      )
      const remaining = await tx.staffVenue.count({ where: APAGADOS_POR_EL_TOPE(venueId) })
      return { restored, notRestored, cap, remaining }
    },
    { etiqueta: 'reactivateSeatCapSuspended' },
  )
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
/**
 * Who the seat cap turned off, as the Equipo notice shows them (hz:4f44541a:D13). Who would come back is no longer guessed
 * here: «Volver a activarlas» answers it after the click, with the reason for each one left out (parada 2, 14-dic).
 */
export interface SeatCapSuspended {
  total: number
  /** The most recently turned off first, at most {@link NOMBRES_EN_EL_AVISO}; `total` always counts them all. */
  people: SeatCapSuspendedPerson[]
}

export async function getVenueSeatStatus(venueId: string): Promise<{
  cap: number | null
  active: number
  pending: number
  current: number
  allowed: boolean
  exempt: boolean
  suspendedByCap: SeatCapSuspended
  /**
   * B4: el nombre del plan de ese tope y el que da más lugares (null = ninguno, o no se pudo saber: «Escríbenos»). Con un plan nuevo, y en
   * Gratis si se sabe a cuál subir; si no, no viaja y el panel dice el texto de hoy.
   */
  limite?: { plan: string; sube: { plan: string; usuarios: number | null } | null }
  /**
   * Cuándo EMPEZÓ esta lectura (reloj del servidor, una sola instancia): toda consulta de abajo ve al menos lo guardado antes de
   * esa hora. El panel recibe el cupo por dos caminos (esta lectura y la respuesta de «Volver a activarlas») y se queda con el
   * más nuevo por esta hora, sin adivinar (Codex c12, hz:4f44541a:D13). Campo nuevo: un cliente anterior lo ignora.
   */
  readAt: string
}> {
  const readAt = new Date().toISOString()
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { ...GRANDFATHER_SELECT } })
  // Exempt by the venue's own flag OR its organization's — same resolver the cap itself uses,
  // so this status can never disagree with the gate it is reporting on.
  const exempt = resolveGrandfathered(venue)
  // Sólo se MUESTRA (panel, MCP): con una lectura incompleta del plan, el tope que se ve degrada como antes (planes libres, ola 12).
  const [{ cap, nuevo }, active, pending, suspendedTotal, suspended] = await Promise.all([
    topeYContrato(venueId, prisma, undefined, { degradar: true }),
    getActiveSeatCount(venueId),
    getPendingInvitationCount(venueId),
    prisma.staffVenue.count({ where: APAGADOS_POR_EL_TOPE(venueId) }),
    prisma.staffVenue.findMany({
      where: APAGADOS_POR_EL_TOPE(venueId),
      orderBy: [{ endDate: 'desc' }, { id: 'asc' }],
      take: NOMBRES_EN_EL_AVISO,
      select: PERSONA_DEL_AVISO,
    }),
  ])
  const current = active + pending
  // Unlimited (cap null) is always allowed; otherwise allowed only while current < cap.
  const allowed = cap === null ? true : current < cap
  const suspendedByCap: SeatCapSuspended = { total: suspendedTotal, people: suspended.map(personaDelAviso) }
  // También con lugares libres: así el panel ya lo tiene cuando alguien llega al límite. Es sólo lo que se muestra: nunca tumba la respuesta.
  const sube =
    cap !== null && (nuevo || cap === FREE_TIER_SEAT_CAP)
      ? await planQueSubeElTope(cap, venueId).catch(error => {
          logger.warn('getVenueSeatStatus: no se pudo saber a qué plan subir; el panel no nombra uno', {
            venueId,
            error: error instanceof Error ? error.message : String(error),
          })
          return undefined
        })
      : undefined
  const plan = nuevo ? nuevo.planName : sube !== undefined && nombreDeGratis(await vigenteV2ParaMostrar())
  const limite = plan && cap !== null ? { plan, sube: sube ?? null } : undefined
  return { cap, active, pending, current, allowed, exempt, suspendedByCap, ...(limite && { limite }), readAt }
}

export default {
  getDowngradePreview,
  scheduleDowngradeToFree,
  executeSeatReconciliation,
  reactivateSeatCapSuspended,
  previewSeatCapReactivation,
  ajustarEquipoEn,
  clearPendingReconciliation,
  getVenueSeatStatus,
  assertKeepSelection,
}
