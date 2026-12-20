// jobs/stripe-webhook-reconciliation.job.ts

import { CronJob } from 'cron'
import { Prisma, WebhookEventStatus } from '@prisma/client'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { STRIPE_WEBHOOK_LEASE_MS, STRIPE_WEBHOOK_MAX_RETRIES, replayStripeWebhookEvent } from '../services/stripe.webhook.service'
import { scheduleJob } from '../observability/jobContext'
import { reconcileHybridBatch } from '../services/launchCampaigns/hybridLifecycle.service'
import { cobrarApuntesVencidos } from '../services/planesLibres/cobroAlVencer/cobrar.service'

/**
 * Stripe PLATFORM webhook reconciliation job
 *
 * Why this exists
 * ---------------
 * The Stripe platform webhook had no recovery path at all, unlike its three
 * siblings (`BlumonWebhookReconciliationJob`,
 * `DeliveryWebhookReconciliationJob`, `ReservationDepositReconciliationJob`).
 * Three facts combined to lose events silently:
 *
 *   1. `webhook.controller.ts` returned **200 to Stripe even when processing
 *      failed** → Stripe never redelivered. Since hz:e5b93316:D4 it returns 500,
 *      but a redelivery of an already-claimed event still hits the claim (fact 2)
 *      and is skipped, so a claimed row is only recovered here.
 *   2. `handleStripeWebhookEvent` claims the event with a `create` on a UNIQUE
 *      column, so any second call for the same event id hits P2002 and returns
 *      early → an already-claimed FAILED row could never be reprocessed.
 *   3. Nothing swept FAILED rows.
 *
 * Net effect: one transient blip (DB hiccup, timeout) during
 * `invoice.payment_succeeded` or the base-plan checkout fulfillment — the event
 * that creates the venue's `VenueFeature` tier row — meant **the venue paid and
 * never got its plan**, with no alert. This job closes that hole.
 *
 * Strategy
 * --------
 * 1. Every 5 minutes (offset off the top of the hour, see CRON_PATTERN) pull up
 *    to BATCH_SIZE rows that are FAILED, or PENDING/RETRYING whose `leaseUntil` ran out, with
 *    `retryCount < STRIPE_WEBHOOK_MAX_RETRIES`, oldest first.
 * 2. Replay each via `replayStripeWebhookEvent`, which counts the attempt
 *    up-front and reuses the stored payload. That function owns the
 *    SUCCESS/FAILED bookkeeping.
 * 3. Rows that exhaust their attempts are alerted ONCE with a 🚨 line and then
 *    fall out of the query naturally (the `retryCount` guard excludes them), so
 *    they wait for manual investigation instead of looping forever.
 *
 * Stale RETRYING rows are included because a hard crash mid-replay leaves the
 * row in RETRYING; the attempt was already counted, so re-picking it up is safe
 * and bounded.
 */
export class StripeWebhookReconciliationJob {
  private job: CronJob | null = null

  /**
   * Every 5 minutes, offset to minute 3 (3, 8, 13, … 58). The offset matters:
   * `cron-jobs.md` documents a real P1001 stampede when many schedules align on
   * minute :00.
   */
  private readonly CRON_PATTERN = '3-58/5 * * * *'

  /** Cap per pass — each row does real work (Stripe/DB writes). */
  private readonly BATCH_SIZE = 25

  /** Don't chase events older than this — beyond it, it's a manual job. */
  private readonly MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

  constructor() {
    this.job = scheduleJob('stripe-webhook-reconciliation', this.CRON_PATTERN, this.run.bind(this), null, false, 'America/Mexico_City')
  }

  start(): void {
    if (this.job) {
      this.job.start()
      logger.info(
        `🪝 Stripe webhook reconciliation job started — ${this.CRON_PATTERN}, batch ${this.BATCH_SIZE}, max ${STRIPE_WEBHOOK_MAX_RETRIES} attempts`,
      )
    }
  }

  stop(): void {
    if (this.job) {
      this.job.stop()
      logger.info('🪝 Stripe webhook reconciliation job stopped')
    }
  }

  private async run(): Promise<void> {
    const startedAt = Date.now()
    try {
      const { recovered, stillFailing, exhausted } = await this.replayFailed()
      if (recovered > 0 || stillFailing > 0 || exhausted > 0) {
        logger.info('🪝 [Stripe recon] Pass complete', {
          recovered,
          stillFailing,
          exhausted,
          elapsedMs: Date.now() - startedAt,
        })
      }
      await reconcileHybridBatch()
    } catch (err) {
      logger.error('❌ [Stripe recon] Job pass failed', {
        error: err instanceof Error ? err.message : err,
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
    // Planes libres E5 (E12, R44): cobrar la tarjeta guardada en cuanto termina la cobertura, con este mismo reloj. Ola r6 (D, R36):
    // también con el interruptor apagado, porque apagarlo no retira una tarjeta que la dueña ya autorizó; sin apuntes es una lectura
    // acotada y sin log. Aparte del bloque de arriba: un fallo allá no lo salta, ni al revés.
    try {
      const r = await cobrarApuntesVencidos(new Date())
      if (r.cobrando || r.vencidos || r.pospuestos || r.fallidos) logger.info('🪝 [Stripe recon] Cobros al vencer', r)
    } catch (err) {
      logger.error('❌ [Stripe recon] Cobros al vencer failed', { error: err instanceof Error ? err.message : err })
    }
  }

  /**
   * hz:e5b93316:D4 (Codex r4 H3, r5 H1): a replay that died midway once this job no longer retries the row (5 attempts used, older
   * than 7 days, or a person forcing it from superadmin) would sit RETRYING forever, and the superadmin «Reintentar» button only
   * shows on FAILED. Once its «taken until» runs out nobody is processing it: back to FAILED, for a person. Never fails the pass.
   */
  private async soltarAgotadosQueMurieron(now: number, staleBefore: Date, minCreatedAt: Date): Promise<void> {
    try {
      const { count } = await prisma.webhookEvent.updateMany({
        where: {
          status: 'RETRYING',
          AND: [
            { OR: [{ leaseUntil: { lte: new Date(now) } }, { leaseUntil: null, createdAt: { lt: staleBefore } }] },
            { OR: [{ retryCount: { gte: STRIPE_WEBHOOK_MAX_RETRIES } }, { createdAt: { lt: minCreatedAt } }] },
          ],
        },
        data: { status: 'FAILED', leaseUntil: null },
      })
      if (count > 0) {
        // BetterStack should alert on '🚨 [Stripe recon] EXHAUSTED'.
        logger.error('🚨 [Stripe recon] EXHAUSTED — a replay died after its last attempt; back to FAILED for manual retry', { count })
      }
    } catch (err) {
      logger.error('❌ [Stripe recon] Could not release dead exhausted replays', { error: err instanceof Error ? err.message : err })
    }
  }

  private async replayFailed(): Promise<{ recovered: number; stillFailing: number; exhausted: number }> {
    const now = Date.now()
    const staleBefore = new Date(now - STRIPE_WEBHOOK_LEASE_MS)
    const minCreatedAt = new Date(now - this.MAX_AGE_MS)
    const enCurso = { in: ['PENDING', 'RETRYING'] as WebhookEventStatus[] }

    const where = {
      retryCount: { lt: STRIPE_WEBHOOK_MAX_RETRIES },
      createdAt: { gte: minCreatedAt },
      OR: [
        { status: 'FAILED' as const },
        // hz:e5b93316:D4: in flight (Stripe's first delivery PENDING, or a replay RETRYING) whose «taken until» ran out: whoever had it
        // died or hung. Stripe's redelivery hits the claim (P2002) and is skipped, so only this job recovers it. A row still taken is
        // left alone: another pass, another process during a deploy or the superadmin button is processing it.
        { status: enCurso, leaseUntil: { lte: new Date(now) } },
        // Same, for rows written without a lease (before the column existed, or by the old process during a deploy).
        { status: enCurso, leaseUntil: null, createdAt: { lt: staleBefore } },
      ],
    } satisfies Prisma.WebhookEventWhereInput

    await this.soltarAgotadosQueMurieron(now, staleBefore, minCreatedAt)

    // Entry read wrapped per `.claude/rules/cron-jobs.md` — a pure read, safe to
    // retry on a P1001 connection stampede.
    const candidates = await retry(
      () =>
        prisma.webhookEvent.findMany({
          where,
          take: this.BATCH_SIZE,
          orderBy: { createdAt: 'asc' },
          select: { id: true, stripeEventId: true, eventType: true, retryCount: true, venueId: true, errorMessage: true },
        }),
      {
        retries: 2,
        initialDelay: 1500,
        shouldRetry: shouldRetryDbConnectionError,
        context: 'stripe-webhook-reconciliation.findFailed',
      },
    )

    if (candidates.length === 0) return { recovered: 0, stillFailing: 0, exhausted: 0 }

    let recovered = 0
    let stillFailing = 0
    let exhausted = 0

    for (const row of candidates) {
      try {
        const result = await replayStripeWebhookEvent(row.id)
        if (result.replayed) {
          recovered++
          logger.info('✅ [Stripe recon] Recovered previously-failed webhook', {
            webhookEventId: row.id,
            stripeEventId: row.stripeEventId,
            eventType: row.eventType,
          })
        }
      } catch (err) {
        stillFailing++
        // `replayStripeWebhookEvent` already flipped the row back to FAILED and
        // the attempt is counted. Decide whether this was the last one.
        const attemptsUsed = row.retryCount + 1
        if (attemptsUsed >= STRIPE_WEBHOOK_MAX_RETRIES) {
          exhausted++
          // Alert ONCE, as the row crosses the threshold — afterwards the
          // `retryCount` guard keeps it out of this query entirely.
          // BetterStack should alert on '🚨 [Stripe recon] EXHAUSTED'.
          logger.error('🚨 [Stripe recon] EXHAUSTED — Stripe event never processed, needs manual reconciliation', {
            webhookEventId: row.id,
            stripeEventId: row.stripeEventId,
            eventType: row.eventType,
            venueId: row.venueId,
            attempts: attemptsUsed,
            lastError: err instanceof Error ? err.message : String(err),
          })
        } else {
          logger.warn('⚠️ [Stripe recon] Replay failed, will retry next pass', {
            webhookEventId: row.id,
            stripeEventId: row.stripeEventId,
            eventType: row.eventType,
            attemptsUsed,
            error: err instanceof Error ? err.message : err,
          })
        }
      }
    }

    return { recovered, stillFailing, exhausted }
  }
}

export const stripeWebhookReconciliationJob = new StripeWebhookReconciliationJob()
