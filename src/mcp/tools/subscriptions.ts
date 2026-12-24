import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { getVenueSubscriptions, type SuperadminVenueSubscription, type SubscriptionState } from '@/services/superadmin/subscription.service'
import { hasPermission } from '@/services/access/access.service'

/** Empty per-state tally — also the shape returned when no venue rows are in scope. */
const zeroCounts = (): Record<SubscriptionState, number> & { total: number } => ({
  active: 0,
  trial: 0,
  canceling: 0,
  past_due: 0,
  suspended: 0,
  canceled: 0,
  none: 0,
  total: 0,
})

/** Los campos del plan que toda fila trae, sin decir nada. */
const SIN_DATOS_DEL_PLAN = {
  planTier: null,
  state: null,
  trialEndsAt: null,
  currentPeriodEnd: null,
  mrr: null,
  stripeSubscriptionId: null,
}

export interface SubscriptionStatusSummary {
  counts: Record<SubscriptionState, number> & { total: number }
  mrrTotal: number
  currency: 'MXN'
  /** B4: sucursales cuyo estado no se pudo leer con certeza; no entran en `counts` ni en `mrrTotal`. */
  ilegibles: number
}

/**
 * Pure roll-up of per-venue PLAN_PRO subscription rows for the LLM: how many of
 * the caller's venues sit in each state, plus total monthly-normalized MRR
 * (pesos, rounded to cents). An empty list yields a fully zeroed overview.
 */
export function summarizeSubscriptions(rows: SuperadminVenueSubscription[]): SubscriptionStatusSummary {
  const counts = zeroCounts()
  let mrrTotal = 0
  let ilegibles = 0
  for (const r of rows) {
    if (r.ilegible) {
      ilegibles += 1
      continue
    }
    counts[r.state] += 1
    counts.total += 1
    mrrTotal += r.mrr
  }
  return { counts, mrrTotal: Math.round(mrrTotal * 100) / 100, currency: 'MXN', ilegibles }
}

// CAPABILITY NOTE (MCP sync): the backend exposes a self-serve base-plan checkout
// endpoint — POST /api/v1/dashboard/venues/:venueId/plan/checkout (controller
// venueDashboardService.createVenuePlanCheckoutSession). It accepts { interval,
// tier } where tier is 'PRO' | 'PREMIUM' (PLAN_PRO / PLAN_PREMIUM), creates a Stripe
// Checkout Session in mode 'subscription' for that tier, and returns { success, url }
// for the browser to redirect to. It is intentionally NOT exposed as an MCP tool yet:
// every tool here is read-only, whereas this is a payment/write action that mints a
// live Stripe redirect URL. Exposing it to agents needs a deliberate decision
// (confirmation UX, idempotency, scope, tier selection). TODO: add a
// `start_plan_checkout` action tool once the MCP gains a vetted action/write surface.
// Read state via `subscription_status` below in the meantime.
//
// CAPABILITY NOTE (MCP sync, planes editables B2 Task 7): once the SUPERADMIN publishes an editor version of the plan offer
// (v2+), GET /api/v1/dashboard/venues/:venueId/plan adds `cotizacion` — per plan and interval, the price of that version and a
// signed `quoteToken` (scope `venue:<venueId>`, 24 h; amounts are integer CENTS there, the Stripe-mirror exception) — and, for a
// trial WITHOUT a card, `estadoDeLaPrueba` (SIN_TARJETA / CON_TARJETA / TERMINADA, the card Stripe would charge and the amount of
// Stripe's preview). plan/checkout then REQUIRES that `quoteToken` (409 OFFER_CHANGED otherwise), and POST
// …/billing-portal with { flujo: 'PONER_TARJETA' } opens Stripe's portal straight on the card flow. None of it is an MCP tool: the
// checkout and the portal mint live Stripe URLs (same reasons as above), and `subscription_status` keeps reporting the
// subscription state. A future read tool for the quote must convert those cents to PESOS at its boundary.
//
// CAPABILITY NOTE (MCP sync): the backend also exposes a cancellation-retention action —
// POST /api/v1/dashboard/venues/:venueId/plan/retention-offer (controller
// venueDashboardService → planStateService.applyRetentionOffer). It applies the
// RETENTION_30_3M coupon (30% off, 3 months) to the live base-plan subscription. Like
// plan/checkout it is intentionally NOT exposed as an MCP tool yet: it is a billing WRITE
// that mutates a live Stripe subscription's price/collection and is gated by anti-abuse
// eligibility (the DISCOUNT offer requires a live MONTHLY Stripe sub, ≥30-day subscription tenure, and
// no discount already active — so a brand-new subscriber can't buy → cancel → farm the
// discount) — exposing it to agents needs a vetted action/write surface (confirmation UX,
// idempotency, scope). TODO: add an `apply_retention_offer` action tool alongside
// `start_plan_checkout` once that surface lands. Read state (incl. retentionOfferEligible) via
// the plan endpoint / `subscription_status` below in the meantime.
//
// CAPABILITY NOTE (MCP sync): the backend also exposes the Pro→Free DOWNGRADE seat-reconciliation
// flow — GET /api/v1/dashboard/venues/:venueId/plan/downgrade-preview (read) and
// POST /api/v1/dashboard/venues/:venueId/plan/downgrade (write, body { keepStaffVenueIds }),
// backed by seatReconciliation.service (scheduleDowngradeToFree → planStateService.cancelPlan +
// pendingSeatReconciliation; executeSeatReconciliation runs on the paid→Free Stripe webhook).
// The downgrade POST is a billing WRITE that schedules a cancel-at-period-end AND captures which
// seats get deactivated at period end — intentionally NOT an MCP tool yet for the same reason as
// plan/checkout and retention-offer (needs a vetted action/write surface: confirmation UX,
// idempotency, scope). The READ side IS exposed: `get_venue_seat_status` (tools/seats.ts) returns
// the venue's seat cap / current count / allowed / exempt, read-only.
export function registerSubscriptionTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'subscription_status',
    "PLAN_PRO base-subscription status for your venues (or one venue). Returns each venue's plan state (trial/active/canceling/past_due/suspended/canceled/none), trial-end or renewal date, mrr (what Stripe charges per month today for the classic plan, discount included and a yearly one divided by 12: 0 when Stripe charges nothing today, for example in a trial, a plan turned on by hand, a paused or failed charge or a canceled plan. A plan turned on by hand can be a courtesy or be paid to Avoqado by bank transfer, which is not shown here, so 0 does not mean that it is free; get_venue_plan_status has the price of a Stripe subscription or a contract), and a roll-up of how many of your venues are in each state plus total MRR. Pass venueId to focus one venue (must be in your scope); omit for all your venues. When a venue is on one of the newer plans (e.g. Básico), planV2 is the plan it USES today: its name, where it comes from (SUSCRIPCION = card subscription, maybe already cancelled and only using up its paid days; PRUEBA = trial; PREPAGO = paid by transfer; CORTESIA = courtesy; PRORROGA = extension; SIN_ACCESO = no newer plan gives access right now, whatever state says) and endsAt, the end of that period: if nothing renews it, the first instant without that plan, so when it falls at midnight in the venue's time zone (it comes in UTC; list_my_venues and venue_profile give the time zone) the last day with it is the day before (a few days of grace or another plan may follow). `obligacion` is what the owner authorized to charge to a card, separate from the plan in use (a courtesy can sit on top of a card-paid plan): its plan, the amount in pesos, `tipo` (SUSCRIPCION = through a card subscription; APUNTE = a saved card for when the days already paid or granted run out), `seCobraEl` (the date it is due, which can already be in the past), `hasta` (the deadline for that payment) and `estado` (AL_DIA = none of the others; COBRANDO = as far as Avoqado knows neither paid nor failed, which does not mean that a charge is under way; FALLO and REVISAR = not charged, send the owner to «Tu plan»). The amount and the dates are null when unknown. Say only what these fields say: they do not tell why a charge did not go through, do not guarantee a future one and do not tell the day access ends. If `obligacion` is null, no charge is scheduled for a newer plan (features bought separately are billed on their own and are not shown here). currentPeriodEnd is the date of that charge or, without one, the end of the uninterrupted time already paid or granted; it is null when only an extension gives access (see planV2.endsAt). Of the newer plans, monthly revenue counts only a SUSCRIPCION in AL_DIA or COBRANDO (a yearly one divided by 12). A venue without planV2 uses the classic plan in planTier, or none. Without planV2 and obligacion, its charge is the classic one: state, currentPeriodEnd and mrr. Venues whose state could not be read with certainty come with ilegible:true and no plan data, and are counted apart (ilegibles), never in a state or in the revenue.",
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
    },
    async ({ venueId }) => {
      // WHY: this returns MRR, stripeSubscriptionId and owner PII — the dashboard gates GET /plan
      // with billing:subscriptions:read (ADMIN/OWNER). The MCP was venue-scoped only, so a CASHIER
      // could read billing across the org. Mirror daily_sales: single venue → hard-deny; all-venues
      // → restrict to the venues where the caller actually holds billing:subscriptions:read.
      const venueIds = venueId
        ? (guard.venueFilter(venueId), guard.requirePermission('billing:subscriptions:read', venueId), [venueId])
        : scope.allowedVenueIds.filter(v => {
            const access = scope.perVenueAccess.get(v)
            return !!access && hasPermission(access, 'billing:subscriptions:read')
          })

      // Codex b2-s1 r3 #4: una lectura de filas y el estado común en lote, como la lista del SUPERADMIN.
      const rows = await getVenueSubscriptions(venueIds)

      const overview = summarizeSubscriptions(rows)
      return text({
        venuesInScope: venueIds.length,
        overview: { counts: overview.counts, mrrTotal: overview.mrrTotal, currency: overview.currency, ilegibles: overview.ilegibles },
        // B4: los contratos (con su revisión) son para «Corregir fin» del SUPERADMIN: aquí nada los corrige. Una fila ilegible trae sus
        // datos clásicos, que no dicen qué plan tiene (Codex código r3 H7): sale quién es y lo demás en null, sin quitar ningún campo.
        venues: rows.map(({ contratosLocales: _contratos, ...fila }) =>
          fila.ilegible
            ? { venueId: fila.venueId, name: fila.name, slug: fila.slug, owner: fila.owner, ...SIN_DATOS_DEL_PLAN, ilegible: true }
            : fila,
        ),
      })
    },
  )
}
