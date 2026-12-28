import { InvitationStatus, StaffRole, type Prisma } from '@prisma/client'
import { ventanaDeAccesoWhere } from './ventanaDeAcceso'
import prisma from '@/utils/prismaClient'
import { ForbiddenError } from '@/errors/AppError'
import { getVenueBaseTier, PAID_PLAN_TIER_CODES } from './basePlan.service'
// Imported from the dependency-free module, NOT from basePlan.service: several suites mock
// basePlan wholesale, and going through it would leave the resolver undefined inside the gate.
import { GRANDFATHER_SELECT, resolveGrandfathered } from './grandfather'
import { activeBasicSeatCaps } from '@/services/launchCampaigns/basicPlanAccess'
import { contratosNuevosQueMandan, type ComoLeer, type PlanQueManda } from '@/services/planesLibres/planQueManda'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { nombreDeGratis, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { primerPlanQueLeSirve } from '@/services/planesLibres/planQueLeSirve'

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
 *
 * Planes libres, ola 12: con una lectura incompleta del contrato nuevo lanza `LecturaIncompletaError` en vez de caer al tope de Gratis
 * (recortar, invitar, reactivar, dar sucursales deciden con él). Sólo lo que muestra el tope pasa `o.degradar` (`getVenueSeatStatus`).
 */
export async function getVenueSeatCap(
  venueId: string,
  db: Prisma.TransactionClient = prisma,
  ahora?: Date,
  o: ComoLeer = {},
): Promise<number | null> {
  return (await topeYContrato(venueId, db, ahora, o)).cap
}

/**
 * Planes libres C1 (r9 #6): lo mismo que {@link getVenueSeatCap}, más el contrato nuevo que dio ese tope, si lo hubo. Sale de la MISMA
 * lectura (ninguna consulta de más): así el recorte aplica la selección del contrato cuyo tope aplica, nunca la de otro.
 */
export async function topeYContrato(
  venueId: string,
  db: Prisma.TransactionClient,
  ahora?: Date,
  o: ComoLeer = {},
): Promise<{ cap: number | null; nuevo?: PlanQueManda }> {
  const { cap, nuevo } = await leerTope(venueId, db, ahora, o)
  return nuevo ? { cap, nuevo } : { cap }
}

/**
 * {@link getVenueSeatCap} y, si el tope sale de un contrato nuevo, el nombre de su plan (para el mensaje de «llegaste al límite»).
 * Sin `ahora`, cada lectura toma la hora al hacerse, como hoy (Astra #1: un Básico que vence entre lecturas no cuenta).
 */
async function leerTope(
  venueId: string,
  db: Prisma.TransactionClient,
  ahora?: Date,
  o: ComoLeer = {},
): Promise<{ cap: number | null; plan?: string; nuevo?: PlanQueManda }> {
  const venue = await db.venue.findUnique({
    where: { id: venueId },
    select: { ...GRANDFATHER_SELECT, conContratosNuevos: true },
  })

  // Unknown venue: don't manufacture a cap. Fail open.
  if (!venue) return { cap: null }

  // Grandfathered — by the venue's own flag OR its organization's: exempt forever.
  if (resolveGrandfathered(venue)) return { cap: null }

  // Planes libres (B4): si manda un contrato nuevo (local o híbrido v2), SU tope (null = sin límite) y lo clásico no se consulta.
  // D8 parada 10 (a): sólo si la marca del negocio (leída arriba, en la misma consulta) dice que alguna vez tuvo uno. Con «no»,
  // exactamente las consultas de develop: una de más antes de leer la hora cambia el resultado de un plan que vence en ese instante.
  const nuevo = venue.conContratosNuevos ? (await contratosNuevosQueMandan([venueId], ahora ?? new Date(), db, o)).get(venueId) : undefined
  if (nuevo) return { cap: nuevo.seatCap, plan: nuevo.planName, nuevo }

  // Otherwise the entitled base tier decides. A paid tier → unlimited; no paid tier → Free.
  // Every read goes through `db` (planes libres B3, I-2): inside a transaction, no second connection and no stale answer.
  const tier = await getVenueBaseTier(venueId, { db })
  if (tier === 'PRO' || tier === 'PREMIUM') return { cap: null }
  const basic = (await activeBasicSeatCaps([venueId], ahora ?? new Date(), db)).get(venueId)
  return { cap: basic === undefined ? FREE_TIER_SEAT_CAP : basic }
}

/**
 * Planes libres (B3): el tope que leen restaurar, recortar e invitar. Desde B4 es {@link getVenueSeatCap}, que ya lee el contrato
 * nuevo después de las exenciones: un solo lugar, el paso no se aplica dos veces. Con el `db` de quien llama.
 */
export function topeDeUsuarios(venueId: string, ahora: Date, db: Prisma.TransactionClient = prisma): Promise<number | null> {
  return getVenueSeatCap(venueId, db, ahora)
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
 * User-facing Spanish message when the cap is reached. Sin `plan` (lo clásico), a finite cap other than Free's can only come
 * from a Plan Básico. Con `plan` (B4: el tope de un contrato nuevo), el nombre de ese plan. Con `sucursal`, dice cuál se llenó: la que
 * rechaza no es la que esa persona tiene abierta (Codex P5 r2 #4).
 * ponytail: a Básico whose seatCap is exactly 2 reads «plan Gratis»; pass the source if that ever matters.
 */
async function seatCapReachedMessage(venueId: string, cap: number | null, plan?: string, sucursal?: string): Promise<string> {
  const subir = cap === null ? null : await comoSubirElTope(cap, venueId)
  const [llego, suyo] = sucursal ? [`«${sucursal}» llegó`, 'de su'] : ['Llegaste', 'de tu']
  if (plan) {
    return `${llego} al límite de ${cap} usuarios ${suyo} plan ${plan} (incluye invitaciones pendientes). ${subir ?? 'Mejora tu plan para agregar más usuarios.'}`
  }
  // Ola r6 (K): Gratis con el nombre que publicó la vigente (interruptor y v2); apagado, el de hoy sin leer la oferta.
  const deDonde =
    cap === FREE_TIER_SEAT_CAP
      ? `del plan ${nombreDeGratis(PLANES_LIBRES_LISTOS ? await vigenteV2ParaMostrar() : null)}`
      : `${suyo} Plan Básico`
  return `${llego} al límite de ${cap} usuarios ${deDonde} (incluye invitaciones pendientes). ${subir ?? 'Mejora a Pro para agregar usuarios ilimitados.'}`
}

/**
 * Coherencia B1 r1 #10: a qué plan subir desde un tope de `cap` usuarios del negocio `venueId`. Con el interruptor prendido y una v2
 * vigente (la misma lectura que `src/mcp/planGate.ts`), el primer plan que le da más usuarios tal como la compra se lo vendería
 * (`primerPlanQueLeSirve`, ola r3 #10: nunca Gratis, ni su mismo plan si su versión no cambia); `null` si no hay ninguno. Apagado,
 * con la v1 o si la oferta no se lee, `undefined`: no se sabe. Nunca lanza.
 */
export async function planQueSubeElTope(
  cap: number,
  venueId: string,
): Promise<{ plan: string; usuarios: number | null } | null | undefined> {
  if (!PLANES_LIBRES_LISTOS) return undefined
  const v2 = await vigenteV2ParaMostrar()
  if (!v2) return undefined
  const plan = await primerPlanQueLeSirve(v2, venueId, p => p.usuarios === null || p.usuarios > cap)
  return plan && { plan: plan.displayName, usuarios: plan.usuarios }
}

/** La frase de {@link planQueSubeElTope}; sin ninguno, «Escríbenos». `null` si no se sabe: quien llama dice el texto de hoy. */
export async function comoSubirElTope(cap: number, venueId: string): Promise<string | null> {
  const sube = await planQueSubeElTope(cap, venueId)
  if (sube === undefined) return null
  if (sube === null) return 'Escríbenos para agregar más usuarios.'
  return sube.usuarios === null
    ? `Mejora a ${sube.plan} para agregar usuarios ilimitados.`
    : `Mejora a ${sube.plan} para tener hasta ${sube.usuarios} usuarios.`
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
  return (opts.db ?? prisma).invitation.count({
    where: {
      venueId,
      status: InvitationStatus.PENDING,
      expiresAt: { gt: new Date() }, // expired-but-pending reserves nothing — never counts
      role: { not: StaffRole.SUPERADMIN },
      ...(opts.excludeInvitationId ? { id: { not: opts.excludeInvitationId } } : {}),
    },
  })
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
): Promise<{ allowed: boolean; cap: number | null; current: number; active: number; pending: number; plan?: string }> {
  const { cap, plan } = await leerTope(venueId, opts.db ?? prisma)
  const [active, pending] = await Promise.all([getActiveSeatCount(venueId, opts.db), getPendingInvitationCount(venueId, opts)])
  const current = active + pending
  if (cap === null) {
    // Unlimited: always allowed (but still report the breakdown for callers that want it).
    return { allowed: true, cap: null, current, active, pending }
  }
  return { allowed: current < cap, cap, current, active, pending, ...(plan ? { plan } : {}) }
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
 * The message is user-facing Spanish (it surfaces raw to the dashboard). `sucursal`: the venue's name, ONLY when it is not the
 * one the caller has open, so the message says which one is full.
 */
export async function assertCanAddSeat(
  venueId: string,
  opts: SeatCheckOptions & { db: Prisma.TransactionClient; sucursal?: string },
): Promise<void> {
  const { allowed, cap, plan } = await canAddSeat(venueId, opts)
  if (allowed) return
  throw new ForbiddenError(await seatCapReachedMessage(venueId, cap, plan, opts.sucursal), SEAT_CAP_REACHED_CODE)
}

/**
 * BATCH counterpart to {@link assertCanAddSeat}: throws a 403 {@link ForbiddenError}
 * (code {@link SEAT_CAP_REACHED_CODE}) if ANY venue in `venueIds` is at/over its Free-tier
 * seat cap (active seats + outstanding pending invitations). No-op for exempt (grandfathered)
 * and paid (PLAN_PRO / PLAN_PREMIUM) venues, and for Free venues still under the cap.
 *
 * Mirrors {@link getVenueSeatCap} + {@link canAddSeat} semantics EXACTLY, but resolves the whole
 * set in a CONSTANT number of queries regardless of N, instead of ~4 per venue: the exemption read, then — only for venues marked
 * `conContratosNuevos` — `contratosNuevosQueMandan` (one per table, the vigente and one per distinct version they name), then the paid rows, the Básico read, two grouped counts and, at most, the primary venue's count. This is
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
 *
 * Planes libres (B4, r4 #3 y r5 #2): después de las exenciones, el MISMO paso que {@link getVenueSeatCap} y por lote
 * (`contratosNuevosQueMandan`): si en una sucursal manda un contrato nuevo, cuenta SU tope y la lógica clásica no se consulta.
 * `reactivaciones`: las sucursales donde aceptar vuelve activa una asignación inactiva; cuentan como un lugar nuevo SÓLO donde el
 * tope sale de un contrato nuevo. En lo clásico, reactivar sigue sin contarse, como hoy (deuda anotada).
 * `db`: la transacción de quien acepta (I-2): todas las lecturas van por ella, bajo su `lockSeatCap`.
 */
export async function assertCanAddSeatsBulk(
  venueIds: string[],
  opts: { primaryVenueId?: string; excludeInvitationId?: string; reactivaciones?: string[]; db: Prisma.TransactionClient },
): Promise<void> {
  const { db } = opts
  const ids = [...new Set(venueIds)]
  const reactivadas = [...new Set(opts.reactivaciones ?? [])].filter(id => !ids.includes(id))
  if (ids.length === 0 && reactivadas.length === 0) return
  const now = new Date()
  const activeWindow = ventanaDeAccesoWhere(now) // la regla única (D4 + D6): la gracia de cobranza cuenta

  // 1. Exempt (grandfathered by their own flag OR their org's) → unlimited (cap null).
  //    Unknown venues → fail open (no cap),
  //    same as getVenueSeatCap. Candidates that could still be capped: known AND not exempt.
  const venues = await db.venue.findMany({
    where: { id: { in: [...ids, ...reactivadas] } },
    select: { id: true, conContratosNuevos: true, ...GRANDFATHER_SELECT },
  })
  const known = new Map(venues.map(v => [v.id, v]))
  const noExentas = (xs: string[]) => xs.filter(id => known.has(id) && !resolveGrandfathered(known.get(id)))
  let capped = noExentas(ids)
  const reactivables = noExentas(reactivadas)
  if (capped.length === 0 && reactivables.length === 0) return // all exempt/unknown → nothing to enforce (the PlayTelecom short-circuit)

  // 1b. Planes libres (B4): donde manda un contrato nuevo, su tope (null = sin límite) y nada clásico. Sólo se pregunta por las
  //     sucursales marcadas (D8 parada 10 (a), como getVenueSeatCap); sin ninguna, ni una consulta más. Una reactivación sólo cuenta aquí.
  const conTope = new Map<string, { cap: number; plan?: string }>()
  const marcadas = [...capped, ...reactivables].filter(id => known.get(id)?.conContratosNuevos)
  const nuevos = await contratosNuevosQueMandan(marcadas, now, db)
  for (const [id, p] of nuevos) if (p.seatCap !== null) conTope.set(id, { cap: p.seatCap, plan: p.planName })
  capped = capped.filter(id => !nuevos.has(id))

  if (capped.length > 0) {
    // 2. Paid base plan (PLAN_PRO / PLAN_PREMIUM in the active window) → unlimited. Drop from candidates.
    const paidRows = await db.venueFeature.findMany({
      where: { venueId: { in: capped }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } }, ...activeWindow },
      select: { venueId: true },
    })
    const paid = new Set(paidRows.map(r => r.venueId))
    capped = capped.filter(id => !paid.has(id))
  }
  if (capped.length > 0) {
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
  }
  if (capped.length > 0) {
    // 3. Plan Básico vigente → its own cap (null = unlimited, dropped here). Same precedence as getVenueSeatCap.
    const basicCaps = await activeBasicSeatCaps(capped, now, db)
    for (const id of capped) {
      const basic = basicCaps.get(id)
      if (basic !== null) conTope.set(id, { cap: basic ?? FREE_TIER_SEAT_CAP })
    }
  }
  if (conTope.size === 0) return

  // 4. Remaining candidates have a finite cap (a new contract's, the Básico's, or FREE_TIER_SEAT_CAP). Count active seats +
  //    pending invites per venue in two grouped queries (same predicates as getActiveSeatCount /
  //    getPendingInvitationCount), then enforce.
  const contar = [...ids, ...reactivables].filter(id => conTope.has(id))
  const [activeRows, pendingRows] = await Promise.all([
    db.staffVenue.groupBy({
      by: ['venueId'],
      where: { venueId: { in: contar }, active: true, role: { not: StaffRole.SUPERADMIN } },
      _count: { _all: true },
    }),
    db.invitation.groupBy({
      by: ['venueId'],
      where: { venueId: { in: contar }, status: InvitationStatus.PENDING, expiresAt: { gt: now }, role: { not: StaffRole.SUPERADMIN } },
      _count: { _all: true },
    }),
  ])
  const activeByVenue = new Map(activeRows.map(r => [r.venueId, r._count._all]))
  const pendingByVenue = new Map(pendingRows.map(r => [r.venueId, r._count._all]))

  // Off-by-one: exclude the invite being accepted from its primary venue's pending count (only
  // that venue carries this invite's pending row). One extra count, ONLY when the primary venue
  // is itself a capped candidate (rare — owner fan-outs are usually paid/exempt orgs).
  if (opts.primaryVenueId && opts.excludeInvitationId && conTope.has(opts.primaryVenueId)) {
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

  for (const id of contar) {
    const { cap, plan } = conTope.get(id)!
    const current = (activeByVenue.get(id) ?? 0) + (pendingByVenue.get(id) ?? 0)
    if (current >= cap) {
      throw new ForbiddenError(await seatCapReachedMessage(id, cap, plan), SEAT_CAP_REACHED_CODE)
    }
  }
}
