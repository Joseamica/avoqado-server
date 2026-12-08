import { OnlineOrderChargeStatus, OnlineOrderRejectReason, Prisma, ReservationStatus } from '@prisma/client'
import { enLaCitaAceptado } from '../reservation/saldoEnLaCita'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ServiceUnavailableError } from '@/errors/AppError'
import { VerifiedWebhookEvent } from './providers/provider.interface'
import { finalizePaymentLinkCheckout } from '@/services/dashboard/paymentLink.service'
import { finalizeVenueCheckout } from '@/services/dashboard/venueCheckout.service'
import { fulfillPurchase as fulfillCreditPackPurchase } from '@/services/dashboard/creditPack.public.service'
import { confirmCardAuthorization } from '@/services/online-ordering/card/confirm.service'
import { handleStripeRefundEvent } from '@/services/online-ordering/card/refund.service'
import { chargeMerchant, isForeignStripeEvent } from '@/services/online-ordering/card/merchant'
import { getProvider } from '@/services/payments/provider-registry'
import {
  devolverCobroDeReservaCancelada,
  MOTIVO_SESION_VENCIDA,
  registrarCobroDelDeposito,
  resolverAlertaSiYaSeDevolvio,
} from '@/services/payments/cobroDelDeposito'
import { logAction } from '@/services/dashboard/activity-log.service'
import emailService from '@/services/email.service'
import { sendReservationConfirmationWhatsApp, formatModifiersForWhatsApp } from '@/services/whatsapp.service'
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'

type CheckoutSessionLike = {
  id: string
  payment_status?: string | null
  payment_intent?: string | { id?: string } | null
  amount_total?: number | null
  payment_method_types?: string[] | null
  metadata?: Record<string, string> | null
}

function getPaymentIntentId(session: CheckoutSessionLike): string | null {
  if (!session.payment_intent) return null
  return typeof session.payment_intent === 'string' ? session.payment_intent : (session.payment_intent.id ?? null)
}

async function recordMoneyAnomaly(args: {
  tx: Prisma.TransactionClient
  category: string
  reservationId?: string | null
  stripeEventId: string
  expectedState: Prisma.InputJsonValue
  observedState: Prisma.InputJsonValue
}) {
  await args.tx.moneyAnomaly.create({
    data: {
      category: args.category,
      reservationId: args.reservationId ?? null,
      stripeEventId: args.stripeEventId,
      expectedState: args.expectedState,
      observedState: args.observedState,
    },
  })

  logger.error('🚨 [STRIPE CONNECT] Money anomaly detected', {
    category: args.category,
    reservationId: args.reservationId,
    stripeEventId: args.stripeEventId,
  })
}

/**
 * A claim older than this without a materialized outcome belongs to a dead process. The work
 * here is one Stripe retrieve + one DB transaction; 5 minutes is far beyond any legitimate
 * run (Stripe's own request timeout is 80 s) while still letting a dead claim self-heal.
 */
export const STRIPE_CLAIM_LEASE_MS = 5 * 60_000
export const STRIPE_EVENT_IN_PROGRESS = 'STRIPE_EVENT_IN_PROGRESS' as const
export const STRIPE_WORK_NOT_MATERIALIZED = 'STRIPE_WORK_NOT_MATERIALIZED' as const

/**
 * Claim-then-work, RETRY-SAFE — with a LEASE.
 *
 * The claim (`ProcessedStripeEvent`, unique on [endpoint, stripeEventId]) goes FIRST so two
 * concurrent deliveries of the same event can't both run the work. But a claim is not a
 * receipt (auditoría 3/4): before, the claim stayed and the retry hit P2002 → "duplicate,
 * ignored" — money charged, purchase never granted, no retry possible.
 *
 * Rules:
 *   - Work throws → claim RELEASED, error propagates (non-2xx) → Stripe retries → re-runs.
 *   - P2002 on the CLAIM = another delivery owns it. It is acknowledged (2xx) ONLY if the
 *     outcome is already materialized (`isDone`). Otherwise:
 *       · claim younger than the lease → the owner is still working: answer non-2xx
 *         (STRIPE_EVENT_IN_PROGRESS) so Stripe retries later — never "done" on trust;
 *       · claim older than the lease → the owner died mid-work (or its release failed):
 *         drop the stale claim and run the work ourselves.
 *   - Only a P2002 on the claim means "duplicate"; one born inside the work is a real failure.
 *   - POSTCONDITION (auditoría 5): after `work()` returns, `isDone()` must be true. A
 *     finalizer that returns normally without materializing (payment-link with no local
 *     session) would otherwise leave claim + nothing + 2xx = a lost event. Instead: release
 *     and throw STRIPE_WORK_NOT_MATERIALIZED so Stripe retries.
 *   - FENCING (auditoría 5): every release is conditioned on the `processedAt` of the claim
 *     THIS process knows (its own `create`, or the stale row it read). `processedAt` is the
 *     claim's identity (one per insert); a slow owner can never delete a newer claim someone
 *     else created after declaring it dead, so a third delivery can't slip in.
 *
 * Why no state column: `ProcessedStripeEvent.processedAt` is both the lease clock and the
 * fencing token, and every piece of work here is idempotent on a unique key (purchase by
 * checkout session, checkout session COMPLETED), so re-running after a dead claim is safe.
 */
async function withClaimedEvent(
  event: VerifiedWebhookEvent,
  label: string,
  work: () => Promise<unknown>,
  isDone: () => Promise<boolean>,
): Promise<void> {
  const where = { endpoint: 'connect', stripeEventId: event.id }
  const claim = () =>
    prisma.processedStripeEvent.create({
      data: { ...where, eventType: event.type, account: event.account, payload: event.data as Prisma.InputJsonValue },
    })
  // Fenced release: only the claim with THIS processedAt (ours) is deleted.
  const release = (processedAt: Date) => prisma.processedStripeEvent.deleteMany({ where: { ...where, processedAt } })

  let mine: { processedAt: Date }
  try {
    mine = await claim()
  } catch (error: any) {
    if (error?.code !== 'P2002') throw error

    if (await isDone()) {
      logger.info(`ℹ️ [STRIPE CONNECT] Duplicate ${label} webhook ignored — outcome already materialized`, { eventId: event.id })
      return
    }
    const existing = await prisma.processedStripeEvent.findUnique({ where: { endpoint_stripeEventId: where } })
    const ageMs = existing ? Date.now() - existing.processedAt.getTime() : Number.POSITIVE_INFINITY
    if (existing && ageMs < STRIPE_CLAIM_LEASE_MS) {
      // Someone is (very likely) still working on it. Don't acknowledge; let Stripe retry.
      throw new ServiceUnavailableError(`${label} webhook ${event.id} is being processed by another delivery`, STRIPE_EVENT_IN_PROGRESS)
    }
    logger.warn(`⚠️ [STRIPE CONNECT] Stale ${label} claim without outcome (${Math.round(ageMs / 1000)}s) — dropping it and re-running`, {
      eventId: event.id,
    })
    if (existing) await release(existing.processedAt) // fenced: only that stale row, never a newer one
    mine = await claim() // a concurrent re-claimer would P2002 here and propagate — fine, Stripe retries
  }

  const releaseMineAndFail = async (error: unknown, why: string) => {
    try {
      await release(mine.processedAt)
      logger.error(`❌ [STRIPE CONNECT] ${label} ${why} — claim released so Stripe's retry re-runs it`, {
        eventId: event.id,
        err: (error as Error)?.message,
      })
    } catch (releaseErr) {
      // The original failure is the one that matters; a stuck claim self-heals via the lease.
      logger.error(`❌ [STRIPE CONNECT] ${label} ${why} AND the claim could not be released — lease will expire`, {
        eventId: event.id,
        err: (error as Error)?.message,
        releaseErr: (releaseErr as Error)?.message,
      })
    }
    throw error
  }

  try {
    await work()
  } catch (error) {
    await releaseMineAndFail(error, 'work failed')
  }

  if (!(await isDone())) {
    await releaseMineAndFail(
      new ServiceUnavailableError(`${label} webhook ${event.id} finished without a materialized outcome`, STRIPE_WORK_NOT_MATERIALIZED),
      'work returned without materializing',
    )
  }
}

async function processCheckoutCompleted(event: VerifiedWebhookEvent) {
  const session = event.data as CheckoutSessionLike
  if (!session.id) {
    logger.warn('⚠️ [STRIPE CONNECT] checkout.session.completed without session id', { eventId: event.id })
    return
  }

  if (session.payment_status !== 'paid') {
    logger.warn('⚠️ [STRIPE CONNECT] Checkout completed but payment_status is not paid', {
      eventId: event.id,
      sessionId: session.id,
      paymentStatus: session.payment_status,
    })
    return
  }

  const paymentIntentId = getPaymentIntentId(session)

  // Branch on session.metadata.type — set by whichever upstream created the
  // Checkout Session. 'payment_link' came from our public payment-link flow,
  // anything else (or missing) falls through to reservation-deposit handling.
  if (session.metadata?.type === 'payment_link') {
    await withClaimedEvent(
      event,
      'payment-link',
      () =>
        finalizePaymentLinkCheckout({
          stripeSessionId: session.id,
          paymentIntentId,
          amountPaidCents: session.amount_total ?? null,
          // Codex r2 del P1: sin tipo, el finalizador lanza si Stripe no contesta (cierre de OXXO). Esta página sólo acepta
          // tarjeta: con un solo método permitido, ése es el tipo y el guardado no depende de consultar el cargo.
          stripePaymentMethodType: session.payment_method_types?.length === 1 ? session.payment_method_types[0] : null,
        }),
      // Materialized = our CheckoutSession for this Stripe session is COMPLETED.
      async () => {
        const cs = await prisma.checkoutSession.findUnique({ where: { sessionId: session.id }, select: { status: true } })
        return cs?.status === 'COMPLETED'
      },
    )
    return
  }

  // Credit-pack purchases now settle on the venue's connected account (money
  // routing fix), so their checkout.session.completed lands HERE, not on the
  // platform webhook. Dispatch to the same fulfillment used before. Pass
  // event.account so fulfillPurchase retrieves the session with the correct
  // connected-account (stripeAccount) scope.
  if (session.metadata?.type === 'credit_pack_purchase') {
    await withClaimedEvent(
      event,
      'credit-pack',
      () => fulfillCreditPackPurchase(session.id, event.account),
      // Materialized = the purchase row for this checkout session exists (unique key).
      async () => !!(await prisma.creditPackPurchase.findUnique({ where: { stripeCheckoutSessionId: session.id }, select: { id: true } })),
    )
    return
  }

  let justConfirmedReservationId: string | null = null
  // D20 0b: una reserva cancelada por una persona no se re-confirma; su cobro se registra y se devuelve después del commit.
  let cobradaEnCancelada: { id: string; venueId: string } | null = null
  try {
    await prisma.$transaction(async tx => {
      await tx.processedStripeEvent.create({
        data: {
          stripeEventId: event.id,
          endpoint: 'connect',
          eventType: event.type,
          account: event.account,
          payload: event.data as Prisma.InputJsonValue,
        },
      })

      // Capture the row id BEFORE updating so we can fire the confirmation email after the tx commits. The write itself lives in
      // `registrarCobroDelDeposito` (bajo el candado de la fila, de ESTA sesión; no-op si ya avanzó).
      // Codex r8 A#3: también desde VENCIDO, igual que la app (D20): un pago real que llega tarde se registra con su dueño. Si la
      // reserva sigue viva (venció sólo el plazo) se confirma; si una persona la canceló, queda pedida su devolución.
      const target = await tx.reservation.findFirst({
        where: {
          checkoutSessionId: session.id,
          depositStatus: { in: ['PENDING', 'EXPIRED'] },
        },
        select: { id: true, venueId: true },
      })

      const desenlace = target
        ? await registrarCobroDelDeposito(tx, {
            reservationId: target.id,
            checkoutSessionId: session.id,
            paymentIntentId,
            paidAt: new Date(),
            desde: ['PENDING', 'EXPIRED'],
          })
        : 'SIN_CAMBIO'

      if (desenlace === 'CONFIRMADA') {
        justConfirmedReservationId = target!.id
        return
      }
      if (desenlace === 'COBRADA_EN_CANCELADA') {
        cobradaEnCancelada = target!
        return
      }
      if (desenlace === 'COBRADA') return

      const current = await tx.reservation.findFirst({
        where: { checkoutSessionId: session.id },
        select: { id: true, venueId: true, status: true, depositStatus: true, depositProcessorRef: true },
      })

      if (!current) {
        logger.warn('⚠️ [STRIPE CONNECT] Checkout completed for unknown reservation session', {
          eventId: event.id,
          sessionId: session.id,
        })
        return
      }

      if (current.depositStatus === 'PAID') return
      // D20 0b (Codex 0-r2 #3): la app ya registró ESTE mismo cobro (y quizá ya se devolvió): no es una divergencia. Si ya se
      // devolvió y el proceso cayó antes de resolver su alerta, se resuelve aquí (Codex 0-r3 #4).
      if (paymentIntentId && current.depositProcessorRef === paymentIntentId) {
        await resolverAlertaSiYaSeDevolvio(tx, { reservationId: current.id, venueId: current.venueId, checkoutSessionId: session.id })
        return
      }

      await recordMoneyAnomaly({
        tx,
        category: 'PAID_AFTER_DIVERGENT_STATE',
        reservationId: current.id,
        stripeEventId: event.id,
        expectedState: { depositStatus: 'PENDING' },
        observedState: { status: current.status, depositStatus: current.depositStatus },
      })
    })
  } catch (error: any) {
    if (error?.code === 'P2002') {
      logger.info('ℹ️ [STRIPE CONNECT] Duplicate webhook event ignored', { eventId: event.id, type: event.type })
      // D20 0b (Codex 0-r4 #2): si la primera entrega devolvió el depósito y cayó antes de cerrar su alerta, la reentrega la cierra.
      // Es limpieza: un fallo aquí no convierte el duplicado en un 500 (Codex 0-r5 #2).
      if (paymentIntentId) {
        try {
          const reserva = await prisma.reservation.findFirst({
            where: { checkoutSessionId: session.id, depositProcessorRef: paymentIntentId },
            select: { id: true, venueId: true },
          })
          if (reserva) {
            await resolverAlertaSiYaSeDevolvio(prisma, {
              reservationId: reserva.id,
              venueId: reserva.venueId,
              checkoutSessionId: session.id,
            })
          }
        } catch (limpieza) {
          logger.warn('[STRIPE CONNECT] No se pudo cerrar la alerta del depósito en un aviso duplicado', {
            eventId: event.id,
            err: (limpieza as Error)?.message,
          })
        }
      }
      return
    }
    throw error
  }

  if (cobradaEnCancelada) {
    const { id, venueId } = cobradaEnCancelada as { id: string; venueId: string }
    await devolverCobroDeReservaCancelada({ reservationId: id, venueId, checkoutSessionId: session.id })
    return
  }

  // After the status flip commits, fire the booking confirmation email. We
  // do this OUTSIDE the transaction so a slow Resend round-trip doesn't hold
  // the row lock, and email failures NEVER roll back a paid booking.
  if (justConfirmedReservationId) {
    try {
      const leida = await prisma.reservation.findUnique({
        where: { id: justConfirmedReservationId },
        select: {
          id: true,
          status: true,
          depositStatus: true,
          confirmationCode: true,
          cancelSecret: true,
          guestName: true,
          guestEmail: true,
          guestPhone: true,
          startsAt: true,
          productId: true,
          productIds: true,
          depositAmount: true,
          cobroAceptado: true,
          venue: { select: { name: true, slug: true, timezone: true } },
        },
      })
      // hz:cf6cbc51:D1 r5 #3: el aviso sale fuera de la transacción. Si en medio la cancelaron (y se devolvió el anticipo), no se le
      // dice «Reservación confirmada» ni lo que pagaría en la cita. r6 #6: si RECEPCIÓN ya registró su llegada, la cita sigue pagada
      // y el aviso sale. r7 #4 + r8 #3: confirmada, con llegada o ya completada (el correo es también el recibo de lo pagado); se
      // calla si murió (cancelada, no-show) o volvió a «Pendiente» porque deshicieron la llegada.
      const sigueVigente = leida != null && (leida.status === 'CONFIRMED' || leida.status === 'CHECKED_IN' || leida.status === 'COMPLETED')
      const reservation = sigueVigente && leida.depositStatus === 'PAID' ? leida : null
      if (leida && !reservation)
        logger.info(`[STRIPE CONNECT] confirmation skipped for reservation ${leida.id}: now ${leida.status}/${leida.depositStatus}`)
      if (reservation?.guestEmail) {
        const productIds =
          reservation.productIds && reservation.productIds.length > 0
            ? reservation.productIds
            : reservation.productId
              ? [reservation.productId]
              : []
        const products =
          productIds.length > 0
            ? await prisma.product.findMany({
                where: { id: { in: productIds } },
                select: { id: true, name: true },
                take: productIds.length,
              })
            : []
        const nameById = new Map(products.map(p => [p.id, p.name]))
        // Fetch picked modifiers so the email shows the full breakdown.
        const modifierRows = await prisma.reservationModifier.findMany({
          where: { reservationId: reservation.id },
          select: { productId: true, name: true, quantity: true, price: true },
          orderBy: { createdAt: 'asc' },
        })
        const modifiersByProduct = new Map<string, Array<{ name: string; quantity: number; price: number }>>()
        for (const m of modifierRows) {
          if (!m.name) continue
          if (!modifiersByProduct.has(m.productId)) modifiersByProduct.set(m.productId, [])
          modifiersByProduct.get(m.productId)!.push({ name: m.name, quantity: m.quantity, price: Number(m.price) })
        }
        const services = productIds
          .map(id => {
            const name = nameById.get(id)
            if (!name) return null
            return { name, modifiers: modifiersByProduct.get(id) ?? [] }
          })
          .filter((s): s is { name: string; modifiers: Array<{ name: string; quantity: number; price: number }> } => !!s)
        const tz = reservation.venue.timezone || 'America/Mexico_City'
        const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
        await emailService.sendReservationConfirmedEmail(reservation.guestEmail, {
          customerName: reservation.guestName ?? 'Cliente',
          venueName: reservation.venue.name,
          venueSlug: reservation.venue.slug,
          confirmationCode: reservation.confirmationCode,
          cancelSecret: reservation.cancelSecret,
          dateLong: dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1),
          time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
          services,
          // Deposit path: payment cleared this very webhook tick.
          depositPaidMxn: reservation.depositAmount ? Number(reservation.depositAmount) : null,
          // hz:cf6cbc51:D1: lo que la clienta aceptó pagar en la cita, tal cual se guardó al reservar (antes `null`).
          owedAtVenueMxn: enLaCitaAceptado(reservation.cobroAceptado, reservation.status),
        })
      }
      // WhatsApp confirmation (parallel to email, fire-and-forget). Routes to
      // `reservation_confirmation_with_extras` when modifiers are present.
      if (reservation?.guestPhone) {
        try {
          const productIdsForWa =
            reservation.productIds && reservation.productIds.length > 0
              ? reservation.productIds
              : reservation.productId
                ? [reservation.productId]
                : []
          const waModifierRows = await prisma.reservationModifier.findMany({
            where: { reservationId: reservation.id },
            select: { name: true, quantity: true, price: true },
            orderBy: { createdAt: 'asc' },
          })
          const tz = reservation.venue.timezone || 'America/Mexico_City'
          const waDateRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
          await sendReservationConfirmationWhatsApp(reservation.guestPhone, {
            customerName: reservation.guestName ?? 'Cliente',
            venueName: reservation.venue.name,
            date: waDateRaw.charAt(0).toUpperCase() + waDateRaw.slice(1),
            time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
            extras:
              productIdsForWa.length > 0
                ? formatModifiersForWhatsApp(waModifierRows.map(m => ({ name: m.name, quantity: m.quantity, price: Number(m.price) })))
                : '',
            // Feeds the optional "Gestionar mi cita" WhatsApp button.
            venueSlug: reservation.venue.slug,
            cancelSecret: reservation.cancelSecret,
          })
        } catch (waError) {
          logger.warn(
            `[STRIPE CONNECT] confirmation whatsapp failed for reservation ${justConfirmedReservationId}: ${(waError as Error).message}`,
          )
        }
      }
    } catch (mailError) {
      logger.warn(
        `[STRIPE CONNECT] confirmation email failed for reservation ${justConfirmedReservationId}: ${(mailError as Error).message}`,
      )
    }
  }
}

async function processCheckoutExpired(event: VerifiedWebhookEvent) {
  const session = event.data as CheckoutSessionLike
  if (!session.id) {
    logger.warn('⚠️ [STRIPE CONNECT] checkout.session.expired without session id', { eventId: event.id })
    return
  }

  try {
    await prisma.$transaction(async tx => {
      await tx.processedStripeEvent.create({
        data: {
          stripeEventId: event.id,
          endpoint: 'connect',
          eventType: event.type,
          account: event.account,
          payload: event.data as Prisma.InputJsonValue,
        },
      })

      const updated = await tx.reservation.updateMany({
        where: {
          checkoutSessionId: session.id,
          depositStatus: 'PENDING',
          // D20 0b (Codex 0-r2 #1): una reserva que una persona ya canceló conserva quién la canceló; sólo vence su depósito.
          status: { not: ReservationStatus.CANCELLED },
        },
        data: {
          status: ReservationStatus.CANCELLED,
          cancelledAt: new Date(),
          cancelledBy: 'SYSTEM',
          cancellationReason: MOTIVO_SESION_VENCIDA,
          depositStatus: 'EXPIRED',
        },
      })

      if (updated.count === 1) return

      const yaCancelada = await tx.reservation.updateMany({
        where: { checkoutSessionId: session.id, depositStatus: 'PENDING', status: ReservationStatus.CANCELLED },
        data: { depositStatus: 'EXPIRED' },
      })
      if (yaCancelada.count === 1) return

      const current = await tx.reservation.findFirst({
        where: { checkoutSessionId: session.id },
        select: { id: true, status: true, depositStatus: true },
      })

      if (!current || current.depositStatus === 'EXPIRED' || current.depositStatus === 'PAID') return

      await recordMoneyAnomaly({
        tx,
        category: 'EXPIRED_AFTER_DIVERGENT_STATE',
        reservationId: current.id,
        stripeEventId: event.id,
        expectedState: { depositStatus: 'PENDING' },
        observedState: { status: current.status, depositStatus: current.depositStatus },
      })
    })
  } catch (error: any) {
    if (error?.code === 'P2002') {
      logger.info('ℹ️ [STRIPE CONNECT] Duplicate webhook event ignored', { eventId: event.id, type: event.type })
      return
    }
    throw error
  }
}

async function processAccountUpdated(event: VerifiedWebhookEvent) {
  const account = event.data as any
  const connectAccountId = event.account || account?.id
  if (!connectAccountId) return

  const requirementsDue = [...(account?.requirements?.currently_due ?? []), ...(account?.requirements?.past_due ?? [])]
  const chargesEnabled = Boolean(
    account?.charges_enabled ?? account?.configuration?.merchant?.capabilities?.card_payments?.status === 'active',
  )
  const payoutsEnabled = Boolean(account?.payouts_enabled ?? (chargesEnabled && requirementsDue.length === 0))
  const onboardingStatus = chargesEnabled && payoutsEnabled ? 'COMPLETED' : requirementsDue.length > 0 ? 'RESTRICTED' : 'IN_PROGRESS'

  await prisma.ecommerceMerchant.updateMany({
    where: { providerMerchantId: connectAccountId },
    data: {
      chargesEnabled,
      payoutsEnabled,
      requirementsDue,
      onboardingStatus,
    },
  })
}

/**
 * Handles `payment_intent.succeeded` events from connected accounts.
 *
 * Today these arrive from the Stripe Elements (inline) flow for payment
 * links — the customer paid inside `pay.avoqado.io` via embedded Stripe
 * Elements (no Checkout Session was created). Routes to the payment-link
 * finalizer based on `metadata.type === 'payment_link'`; other types (e.g.
 * direct ad-hoc PaymentIntents) just log so we can extend later.
 */
async function processPaymentIntentSucceeded(event: VerifiedWebhookEvent) {
  const pi = event.data as {
    id?: string
    metadata?: Record<string, string> | null
    amount_received?: number | null
    // Stripe expands the PaymentMethod inline. Different shapes depending on
    // the method used — we only care about `.type` for mapping to our enum.
    payment_method?: { type?: string } | string | null
    // `charges` is a legacy shape; `latest_charge` is current. Both can
    // include `payment_method_details.type`.
    charges?: { data?: Array<{ payment_method_details?: { type?: string } }> } | null
    latest_charge?: { payment_method_details?: { type?: string } } | string | null
  }
  if (!pi.id) {
    logger.warn('⚠️ [STRIPE CONNECT] payment_intent.succeeded without id', { eventId: event.id })
    return
  }

  // Both the payment-link Elements flow and the venue-checkout widget store
  // the PaymentIntent id in CheckoutSession.sessionId and tag the intent with
  // metadata.type. Route to the matching finalizer; anything else is ignored.
  const piType = pi.metadata?.type
  if (piType !== 'payment_link' && piType !== 'venue_checkout') {
    logger.info('ℹ️ [STRIPE CONNECT] payment_intent.succeeded for unrecognized source — ignored', {
      eventId: event.id,
      paymentIntentId: pi.id,
      type: piType ?? 'unknown',
    })
    return
  }

  // Extract the Stripe payment_method.type from whichever shape Stripe sent.
  // Order of preference matches Stripe's own docs: latest_charge ▶
  // payment_method ▶ charges[0] (legacy).
  const stripePaymentMethodType =
    (typeof pi.latest_charge === 'object' && pi.latest_charge?.payment_method_details?.type) ||
    (typeof pi.payment_method === 'object' && pi.payment_method?.type) ||
    pi.charges?.data?.[0]?.payment_method_details?.type ||
    null

  // Codex r1 del P1 (19-oct): el Checkout alojado guarda su sesión con `cs_…` y copia `type` al PaymentIntent, así que su
  // `payment_intent.succeeded` también llega aquí; ese pago lo registra `checkout.session.completed`. Sin sesión `pi_…` no es
  // nuestro: se reconoce, o la postcondición de abajo lo haría reintentar 3 días aunque el pago ya exista.
  const sesionDelIntento = () => prisma.checkoutSession.findUnique({ where: { sessionId: pi.id! }, select: { status: true } })
  if (!(await sesionDelIntento())) {
    logger.info('ℹ️ [STRIPE CONNECT] payment_intent.succeeded without a local Elements session (hosted Checkout) — ignored', {
      eventId: event.id,
      paymentIntentId: pi.id,
    })
    return
  }

  // P1 (19-oct): antes se reclamaba y LUEGO se finalizaba, fuera de transacción. Si el finalizador tronaba, el reclamo se quedaba
  // y el reintento de Stripe se ignoraba como «duplicado»: cobrado en Stripe, sin registro local. Mismo contrato que la liga por
  // Checkout: si truena se libera el reclamo y Stripe reintenta.
  await withClaimedEvent(
    event,
    piType,
    () =>
      piType === 'venue_checkout'
        ? finalizeVenueCheckout({
            stripeSessionId: pi.id!,
            paymentIntentId: pi.id,
            amountPaidCents: pi.amount_received ?? null,
            stripePaymentMethodType,
          })
        : finalizePaymentLinkCheckout({
            stripeSessionId: pi.id!, // sessionId column stores the pi_XXX for Elements flow
            paymentIntentId: pi.id,
            amountPaidCents: pi.amount_received ?? null,
            stripePaymentMethodType,
          }),
    // Materialized = our CheckoutSession for this PaymentIntent is COMPLETED (same transaction as the Payment).
    async () => (await sesionDelIntento())?.status === 'COMPLETED',
  )
}

/**
 * Marks a CheckoutSession as FAILED when Stripe reports a PaymentIntent
 * failure for the Elements (inline) flow. Records the failure reason from
 * Stripe so the UI can surface it. Only acts when metadata identifies the
 * intent as a payment-link flow — other failures are out of scope.
 */
async function processPaymentIntentFailed(event: VerifiedWebhookEvent) {
  const pi = event.data as {
    id?: string
    metadata?: Record<string, string> | null
    last_payment_error?: { message?: string; code?: string; type?: string } | null
  }
  if (!pi.id || (pi.metadata?.type !== 'payment_link' && pi.metadata?.type !== 'venue_checkout')) return

  try {
    // P1 (19-oct): reclamo y marca en UNA transacción, como `expired`: si la marca truena, el reclamo no se queda.
    await prisma.$transaction(async tx => {
      await tx.processedStripeEvent.create({
        data: {
          stripeEventId: event.id,
          endpoint: 'connect',
          eventType: event.type,
          account: event.account,
          payload: event.data as Prisma.InputJsonValue,
        },
      })

      await tx.checkoutSession.updateMany({
        where: { sessionId: pi.id, status: { in: ['PENDING', 'PROCESSING'] } },
        data: {
          status: 'FAILED',
          failedAt: new Date(),
          errorMessage: pi.last_payment_error?.message ?? 'PaymentIntent failed',
        },
      })
    })

    logger.warn('⚠️ [STRIPE CONNECT] PaymentIntent failed', {
      paymentIntentId: pi.id,
      code: pi.last_payment_error?.code,
      type: pi.last_payment_error?.type,
    })
  } catch (error: any) {
    if (error?.code === 'P2002') return
    throw error
  }
}

/**
 * Fase 2 — pedido en línea con tarjeta (`metadata.type === 'online_order'` en la sesión y en el PaymentIntent). Va antes de todo:
 * con captura manual la sesión llega `unpaid`, y un tipo desconocido caería en la rama de depósitos. Codex r1 C2: el aviso sólo
 * ENCUENTRA el cargo (su `metadata` la puede editar el negocio en su Stripe): de otra cuenta o de otro modo no escribe nada, y lo
 * que se escribe sale de releer Stripe con los ids PROPIOS del cargo (`confirmCardAuthorization` relee su sesión; la cancelación
 * relee su PaymentIntent). ponytail: sin reclamo en `ProcessedStripeEvent` (el servicio es idempotente por CAS); agrégalo si un
 * aviso corre dos veces en paralelo con efecto duplicado. Si lanza, Stripe reintenta.
 */
async function handleOnlineOrderStripeEvent(event: VerifiedWebhookEvent, chargeId: string | undefined) {
  if (!chargeId) {
    logger.warn('⚠️ [STRIPE CONNECT] online_order event without chargeId', { eventId: event.id, type: event.type })
    return
  }
  const charge = await prisma.onlineOrderCharge.findUnique({
    where: { id: chargeId },
    select: {
      id: true,
      venueId: true,
      status: true,
      paymentIntentId: true,
      ecommerceMerchantId: true,
      merchantSnapshot: true,
      amount: true,
      onlineOrderId: true,
      onlineOrder: { select: { orderId: true } },
    },
  })
  if (!charge) {
    logger.warn('⚠️ [STRIPE CONNECT] online_order event for an unknown charge', { eventId: event.id, type: event.type, chargeId })
    return
  }
  if (await isForeignStripeEvent(event, charge)) return
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.expired':
    case 'payment_intent.amount_capturable_updated': {
      const outcome = await confirmCardAuthorization(chargeId)
      logger.info('ℹ️ [STRIPE CONNECT] online_order authorization', { eventId: event.id, type: event.type, chargeId, outcome })
      return
    }
    case 'payment_intent.canceled': {
      // Un borrador: su sesión propia dice si ya venció (sólo eso lo abandona; una cancelación sola no prueba que no se pagará).
      if (charge.status === OnlineOrderChargeStatus.PENDING_AUTH) {
        const outcome = await confirmCardAuthorization(chargeId)
        logger.info('ℹ️ [STRIPE CONNECT] online_order canceled on a draft', { eventId: event.id, chargeId, outcome })
        return
      }
      if (charge.status !== OnlineOrderChargeStatus.AUTHORIZED && charge.status !== OnlineOrderChargeStatus.RELEASING) return
      const eventPi = (event.data as { id?: string } | null)?.id
      if (!charge.paymentIntentId || eventPi !== charge.paymentIntentId) {
        logger.error('🚨 [OnlineOrderCard] cancelación de un PaymentIntent que no es el del cargo: se ignora', {
          eventId: event.id,
          chargeId,
          venueId: charge.venueId,
          eventPaymentIntentId: eventPi ?? null,
        })
        return
      }
      const merchant = chargeMerchant(charge)
      const state = await getProvider(merchant).getAuthorization(merchant, { paymentIntentId: charge.paymentIntentId })
      if (state.piStatus !== 'canceled') {
        logger.error('🚨 [OnlineOrderCard] aviso de cancelación, pero Stripe dice que la tarjeta sigue: se ignora', {
          eventId: event.id,
          chargeId,
          venueId: charge.venueId,
          piStatus: state.piStatus,
        })
        return
      }
      // Apartado (o liberándose) → liberado. Sólo por CAS: lo demás ya tiene su desenlace.
      // R65 b: `released` NUNCA se asigna desde el cuerpo reintentable; sale del retorno de `markReleased` en el intento que hizo commit
      // (`alConfirmar`) o del último intento fuera de la transacción. Un intento abortado por 40P01 no deja un `true` que duplique la bitácora.
      let released = false
      const markReleased = async (db: Prisma.TransactionClient): Promise<boolean> => {
        const r = await db.onlineOrderCharge.updateMany({
          where: { id: chargeId, status: { in: [OnlineOrderChargeStatus.AUTHORIZED, OnlineOrderChargeStatus.RELEASING] } },
          data: { status: OnlineOrderChargeStatus.RELEASED, releasedAt: new Date() },
        })
        // ponytail: si la transacción del rechazo se revierte después de ganar aquí, el CAS de afuera vuelve a ganar: una bitácora.
        return r.count === 1
      }
      // Ruling T6: un pedido por aceptar cuya tarjeta soltó Stripe ya no tiene con qué cobrarse: se rechaza con PAYMENT_FAILED en
      // la MISMA transacción que libera el cargo.
      if (charge.status === OnlineOrderChargeStatus.AUTHORIZED && charge.onlineOrder) {
        const { rejectOnlineOrder } = await import('@/services/online-ordering/transitions.service')
        await rejectOnlineOrder({
          venueId: charge.venueId,
          orderId: charge.onlineOrder.orderId,
          staffId: null,
          reason: OnlineOrderRejectReason.PAYMENT_FAILED,
          // D661 (R46): el escritor del cargo; así también se cierra un apartado de «Nadie» (sin aceptación), como en «Mi equipo».
          porFalloDeCobro: true,
          afterCas: markReleased,
          alConfirmar: valor => {
            if (valor === true) released = true
          },
        })
      }
      // Sin pedido, ya rechazado o si la transición se revirtió: el cargo igual queda liberado.
      if (await markReleased(prisma)) released = true
      if (released) {
        void logAction({
          venueId: charge.venueId,
          action: 'ONLINE_ORDER_CARD_RELEASED',
          entity: charge.onlineOrderId ? 'OnlineOrder' : 'OnlineOrderCharge',
          entityId: charge.onlineOrderId ?? charge.id,
          data: { chargeId: charge.id, amount: new Prisma.Decimal(charge.amount).toFixed(2), source: 'STRIPE_CANCELED' },
        })
      }
      return
    }
    default:
      logger.info('ℹ️ [STRIPE CONNECT] Unhandled online_order event', { eventId: event.id, type: event.type, chargeId })
  }
}

/**
 * Fase 2 (T10): `refund.created|updated|failed` de la cuenta conectada. El aviso sólo dispara una relectura de Stripe
 * (`handleStripeRefundEvent`); con el reclamo de siempre: si la relectura truena, se suelta y Stripe reintenta (y el recorrido
 * de cada minuto lo cubre si el aviso nunca vuelve). ponytail: `isDone` siempre verdadero — un aviso es sólo un disparador.
 */
const STRIPE_REFUND_EVENTS = new Set(['refund.created', 'refund.updated', 'refund.failed'])

export async function processStripeConnectWebhookEvent(event: VerifiedWebhookEvent) {
  if (STRIPE_REFUND_EVENTS.has(event.type)) {
    await withClaimedEvent(
      event,
      'refund',
      () => handleStripeRefundEvent(event),
      async () => true,
    )
    return
  }
  const metadata = (event.data as { metadata?: Record<string, string> | null } | null)?.metadata
  if (metadata?.type === 'online_order') {
    await handleOnlineOrderStripeEvent(event, metadata.chargeId)
    return
  }
  switch (event.type) {
    case 'checkout.session.completed':
      await processCheckoutCompleted(event)
      return
    case 'checkout.session.expired':
      await processCheckoutExpired(event)
      return
    case 'payment_intent.succeeded':
      await processPaymentIntentSucceeded(event)
      return
    case 'payment_intent.payment_failed':
      await processPaymentIntentFailed(event)
      return
    case 'account.updated':
    case 'v2.core.account.updated':
      await processAccountUpdated(event)
      return
    default:
      logger.info('ℹ️ [STRIPE CONNECT] Unhandled event type', { eventId: event.id, type: event.type, account: event.account })
  }
}
