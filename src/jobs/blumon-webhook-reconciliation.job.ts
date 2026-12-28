// jobs/blumon-webhook-reconciliation.job.ts

import { CronJob } from 'cron'
import { EventStatus, Prisma, ProviderType } from '@prisma/client'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import {
  AVISO_DEL_MOTOR_SQL,
  BLUMON_WEBHOOK_ERROR_REASONS,
  BLUMON_WEBHOOK_PENDING_TTL_MS,
  BlumonWebhookPayload,
  EVENTO_SIN_FOLIO,
  REVERSAL_OPERATION_TYPES,
  reconcileBlumonEvent,
} from '../services/tpv/blumon-webhook.service'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'
import { scheduleJob } from '../observability/jobContext'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { utcTs } from '../utils/sqlDates'
import { conciliarAvisosDelMotor } from '../services/tpv/avisoDelMotor'
import { esFolioDelMotor, folioReversadoSql } from '../services/tpv/avisoDelMotorSql'

/** Una venta del motor propio cuyo reverso ya consta: el banco regresó ese dinero, no es un cargo sin cobro. */
async function ventaDelMotorReversada(folio: unknown): Promise<boolean> {
  if (!esFolioDelMotor(folio)) return false
  const [fila] = await prisma.$queryRaw<{ reversada: boolean }[]>`SELECT ${folioReversadoSql(Prisma.sql`${folio}`)} AS reversada`
  return fila.reversada
}

/**
 * Blumon TPV webhook async reconciliation job
 *
 * Handles the residual cases that the inline 5s retry inside
 * `processBlumonPaymentWebhook` cannot cover:
 *
 *   • TPV recorded the Payment 30s+ after Blumon webhook arrived (slow 4G,
 *     offline queue replay, app killed mid-record).
 *   • TPV will eventually record it within 24h (offline queue is bounded by
 *     `PaymentSyncWorker` retries on the device).
 *
 * Strategy
 * --------
 * 1. Every 30s pull up to 100 PENDING events younger than 24h, oldest first
 *    (own-engine sales are left out before the cap: see 5).
 * 2. Try the same matching logic again — but with `skipRetries=true` since
 *    we're already on a periodic schedule.
 * 3. Update each event row inline (status=PROCESSED on match,
 *    status=ERROR + errorReason=AMOUNT_MISMATCH on discrepancy, stays PENDING
 *    if still no match).
 * 4. Once per pass, sweep events older than 24h still PENDING → ERROR with
 *    errorReason=ORPHANED. Ops dashboards filter on that.
 * 5. On its own, `conciliarAvisosDelMotor` handles the own-engine sales
 *    (hz:4583764e:D3): links each one by exact reference (the only writer of
 *    that link), opens a money case if nothing explains it after 30 min, and
 *    closes that case once a matching payment or the reversal shows up.
 *
 * Pattern matches the existing `AbandonedOrdersCleanupJob` / `tpvHealthMonitorJob`
 * structure used elsewhere in the codebase. Singleton, registered in
 * `src/server.ts`, gracefully stopped on SIGTERM.
 */
export class BlumonWebhookReconciliationJob {
  private job: CronJob | null = null

  /** Run every 30 seconds — sub-minute is fine, the work per pass is small. */
  private readonly CRON_PATTERN = DATABASE_JOB_SCHEDULES.blumonWebhookReconciliation
  private isRunning = false

  /** Cap per pass to avoid long transactions if a backlog builds up. */
  private readonly BATCH_SIZE = 100

  constructor() {
    this.job = scheduleJob('blumon-webhook-reconciliation', this.CRON_PATTERN, this.run.bind(this), null, false, 'America/Mexico_City')
  }

  start(): void {
    if (this.job) {
      this.job.start()
      logger.info(
        `🪝 Blumon webhook reconciliation job started — every 30s, batch ${this.BATCH_SIZE}, TTL ${BLUMON_WEBHOOK_PENDING_TTL_MS / 3600_000}h`,
      )
    }
  }

  stop(): void {
    if (this.job) {
      this.job.stop()
      logger.info('🪝 Blumon webhook reconciliation job stopped')
    }
  }

  private async run(): Promise<void> {
    if (this.isRunning) {
      logger.warn('[Blumon recon] tick skipped — previous run still in progress')
      return
    }
    this.isRunning = true
    const startedAt = Date.now()
    try {
      try {
        const reconciled = await this.reconcilePending()
        const orphaned = await this.markOrphaned()
        if (reconciled > 0 || orphaned > 0) {
          logger.info('🪝 [Blumon recon] Pass complete', {
            reconciled,
            orphaned,
            elapsedMs: Date.now() - startedAt,
          })
        }
      } catch (err) {
        logger.error('❌ [Blumon recon] Job pass failed', {
          error: err instanceof Error ? err.message : err,
          stack: err instanceof Error ? err.stack : undefined,
        })
      }
      // hz:4583764e:D3: aparte, para que una falla de la conciliación nunca detenga la vuelta del motor (ni al revés).
      try {
        const vuelta = await conciliarAvisosDelMotor()
        if (Object.values(vuelta).some(n => n > 0)) {
          logger.info('🧾 [Motor] avisos de la vuelta', { ...vuelta, elapsedMs: Date.now() - startedAt })
        }
      } catch (err) {
        logger.error('❌ [Motor] la vuelta de avisos falló', {
          error: err instanceof Error ? err.message : err,
          stack: err instanceof Error ? err.stack : undefined,
        })
      }
    } finally {
      this.isRunning = false
    }
  }

  /**
   * Pull PENDING events and retry matching once each.
   * Returns the count of events that newly transitioned out of PENDING.
   */
  private async reconcilePending(): Promise<number> {
    const cutoff = new Date(Date.now() - BLUMON_WEBHOOK_PENDING_TTL_MS)
    // Only Blumon TPV events have eventId starting with 'blumon-tpv-' (other
    // providers share the table).
    // Reversals are informational — they must never enter the sale
    // reconciliation path. Written as an explicit exclusion (rather than
    // `type = 'VENTA'`) so rows typed 'UNKNOWN' or null — which ARE sales —
    // keep being reconciled.
    // Own-engine sales are never matched here (hz:4583764e:D3): excluded in the
    // query, before the cap, so they don't use up the SDK sales' places.
    // Without folio nor operation number only the bank's authorization is left,
    // and another card's sale can carry the same one: never matched later, it
    // waits for the 24 h alert and a person (hz:f90179f7:D1).
    const pending =
      (await retry(
        () => prisma.$queryRaw<{ id: string; payload: Prisma.JsonValue }[]>`
          SELECT e."id", e."payload" FROM "ProviderEventLog" e
          WHERE e."provider" = 'PAYMENT_PROCESSOR' AND e."status" = 'PENDING' AND e."createdAt" >= ${utcTs(cutoff)}
            AND e."eventId" LIKE 'blumon-tpv-%'
            AND e."eventId" NOT LIKE ${`${EVENTO_SIN_FOLIO}%`}
            AND (e."type" IS NULL OR e."type" NOT IN (${Prisma.join([...REVERSAL_OPERATION_TYPES])}))
            AND ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} IS NOT TRUE
          ORDER BY e."createdAt"
          LIMIT ${this.BATCH_SIZE}`,
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'blumon-webhook-reconciliation.findPending' },
      )) ?? []

    if (pending.length === 0) return 0

    let resolved = 0
    for (const row of pending) {
      try {
        const payload = row.payload as unknown as BlumonWebhookPayload
        // No explicit scope — `reconcileBlumonEvent` re-resolves the venue
        // scope from `payload.serialNumber` on every pass so a shared Blumon
        // MerchantAccount (one merchant → N venues) doesn't get pinned to the
        // single terminal's venue that was cached at insert time.
        const result = await reconcileBlumonEvent(row.id, payload)
        if (result.action !== 'NOT_FOUND') resolved++
      } catch (err) {
        logger.error('❌ [Blumon recon] Failed to retry event', {
          eventLogId: row.id,
          error: err instanceof Error ? err.message : err,
        })
      }
    }

    return resolved
  }

  /**
   * Promote stale PENDING events (> TTL) to ERROR with errorReason=ORPHANED.
   * Bulk update is fine — these are not eligible for further retries.
   */
  private async markOrphaned(): Promise<number> {
    const cutoff = new Date(Date.now() - BLUMON_WEBHOOK_PENDING_TTL_MS)
    const orphanWhere = {
      provider: ProviderType.PAYMENT_PROCESSOR,
      status: EventStatus.PENDING,
      createdAt: { lt: cutoff },
      eventId: { startsWith: 'blumon-tpv-' },
      // Never orphan-alert a reversal: it is money LEAVING, so "charge with no
      // Avoqado payment" would be a false alarm. Same NULL-tolerant exclusion
      // as the pending sweep above.
      OR: [{ type: null }, { type: { notIn: [...REVERSAL_OPERATION_TYPES] } }],
    } satisfies Prisma.ProviderEventLogWhereInput

    // Fetch the rows BEFORE flipping them so we can emit a per-event alert with
    // enough detail for manual reconciliation. An ORPHANED event means Blumon
    // confirmed a charge but no Avoqado Payment ever recorded it (e.g. the TPV
    // never synced its offline queue). Ops must reconcile these by hand.
    // BetterStack alerts on the '🚨 [Blumon recon] ORPHANED' message.
    const toOrphan = await prisma.providerEventLog.findMany({
      where: orphanWhere,
      select: { id: true, venueId: true, terminalId: true, payload: true, createdAt: true },
    })

    if (toOrphan.length === 0) return 0

    for (const row of toOrphan) {
      const p = row.payload as unknown as BlumonWebhookPayload
      // Si no se puede saber, la alarma suena: una falsa se revisa; un cargo callado, no.
      if (await ventaDelMotorReversada(p?.reference).catch(() => false)) continue
      logger.error('🚨 [Blumon recon] ORPHANED webhook — Blumon charge with NO Avoqado payment', {
        eventLogId: row.id,
        venueId: row.venueId,
        terminalId: row.terminalId,
        amount: p?.amount,
        authorizationCode: p?.authorizationCode,
        lastFour: p?.lastFour,
        reference: p?.reference,
        operationNumber: p?.operationNumber,
        serialNumber: p?.serialNumber,
        ageHours: Math.round((Date.now() - new Date(row.createdAt).getTime()) / 3_600_000),
      })
    }

    const result = await prisma.providerEventLog.updateMany({
      where: orphanWhere,
      data: {
        status: EventStatus.ERROR,
        errorReason: BLUMON_WEBHOOK_ERROR_REASONS.ORPHANED,
        processedAt: new Date(),
      },
    })

    logger.warn('🚨 [Blumon recon] Marked orphaned events (no Payment match within 24h)', {
      count: result.count,
    })

    return result.count
  }
}

export const blumonWebhookReconciliationJob = new BlumonWebhookReconciliationJob()
