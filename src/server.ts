import { documentRequestsJob } from './jobs/documentRequests.job'
// src/server.ts - Main entry point for the application

// Ensure environment variables are loaded and checked first.
// This import will also handle dotenv.config() and exit if critical vars are missing.
import './config/env'

import http from 'http'
import app, { getAppCpuPercent, getAppActiveConnections, getAppEventLoopHistogram, detenerMonitorDeEventLoop } from './app' // The configured Express application
import logger from './config/logger'
import { PORT, NODE_ENV, DATABASE_URL } from './config/env'
import pgPool from './config/database' // Import pgPool for graceful shutdown
import prisma from './utils/prismaClient' // Import Prisma client for graceful shutdown
import { fijarModoAlArrancar } from './services/inventory/cargaDelEncendido'
import { isTransientDbConnectionError } from './utils/retry'
import { connectToRabbitMQ, closeRabbitMQConnection } from './communication/rabbitmq/connection'
import { CommandListener } from './communication/rabbitmq/commandListener'
import { CommandRetryService } from './communication/rabbitmq/commandRetryService'
import { startEventConsumer } from './communication/rabbitmq/consumer'
import { startGcalPullConsumer } from './communication/rabbitmq/gcal-pull-consumer'
import { startGcalPushConsumer } from './communication/rabbitmq/gcal-push-consumer'
import { startPosConnectionMonitor } from './jobs/monitorPosConnections'
import { startStalePendingAlertJob } from './jobs/stalePendingAlert.job'
import { startVenueChatInactivityCleanupJob } from './jobs/venueChatInactivityCleanup.job'
import { startAreaTicketExternalReconciliationJob } from './jobs/areaTicketExternalReconciliation.job'
import { startPlaytelecomEventSimReassignmentJob } from './jobs/playtelecomEventSimReassignment.job'
import { tpvHealthMonitorJob } from './jobs/tpv-health-monitor.job'
import { subscriptionCancellationJob } from './jobs/subscription-cancellation.job'
import { cobroDeSuspendidasJob } from './jobs/cobro-de-suspendidas.job'
import { planRenewalReminderJob } from './jobs/plan-renewal-reminder.job'
import { planWinbackJob } from './jobs/plan-winback.job'
import { settlementDetectionJob } from './jobs/settlement-detection.job'
import { abandonedOrdersCleanupJob } from './jobs/abandoned-orders-cleanup.job'
import { ventasCobrarAbandonadasJob } from './jobs/ventas-cobrar-abandonadas.job'
import { batchExpirationJob } from './jobs/batch-expiration.job'
import { tpvOrderExpiryJob } from './jobs/tpv-order-expiry.job'
import { blumonWebhookReconciliationJob } from './jobs/blumon-webhook-reconciliation.job'
import { blumonPaymentAuditJob } from './jobs/blumon-payment-audit.job'
import { deliveryMenuSyncJob } from './jobs/delivery-menu-sync.job'
import { deliverySnoozeResumeJob } from './jobs/delivery-snooze-resume.job'
import { deliveryLineActionReconcilerJob } from './jobs/delivery-line-action-reconciler.job'
import { deliveryConnectIntentCleanupJob } from './jobs/delivery-connect-intent-cleanup.job'
import { deliveryWebhookReconciliationJob } from './jobs/delivery-webhook-reconciliation.job'
import { rappiOrderPollJob } from './jobs/rappi-order-poll.job'
import { stripeWebhookReconciliationJob } from './jobs/stripe-webhook-reconciliation.job'
import { moneyIntegrityWatchdogJob } from './jobs/money-integrity-watchdog.job'
import { displayModeRequestExpiryJob } from './jobs/display-mode-request-expiry.job'
import { exportRunnerJob } from './jobs/export-runner.job'
import { onlineOrderAcceptanceExpiryJob } from './jobs/online-order-acceptance-expiry.job'
import { onlineOrderCardReconcilerJob } from './jobs/online-order-card-reconciler.job'
import { terminalPaymentWatchdogJob } from './jobs/terminal-payment-watchdog.job'
import { exchangeCardSettlementJob } from './jobs/exchange-card-settlement.job'
import { reservationDepositReconciliationJob } from './jobs/reservation-deposit-reconciliation.job'
import { reservationCheckoutSweepJob } from './jobs/reservation-checkout-sweep.job'
import { reservationReminderJob } from './jobs/reservation-reminder.job'
import { reservationAutoNoShowJob } from './jobs/reservation-auto-no-show.job'
import { commissionAggregationJob } from './jobs/commission-aggregation.job'
import { cashOutSettlementJob } from './jobs/cash-out-settlement.job'
import { autoClockOutJob } from './jobs/auto-clockout.job'
import { attendanceLateAlertJob } from './jobs/attendance-late-alert.job'
import { monthlyOverageBillingJob } from './jobs/monthly-overage-billing.job'
import { nightlySalesSummaryJob } from './jobs/nightly-sales-summary.job'
import { purchaseOrderDispatchJob } from './jobs/purchase-order-dispatch.job'
import { nightlyLowStockJob } from './jobs/nightly-low-stock.job'
import { nightlyUpsellRulesJob } from './jobs/nightly-upsell-rules.job'
import { mcpConversationAuditJob } from './jobs/mcp-conversation-audit.job'
import { mcpRetentionJob } from './jobs/mcp-retention.job'
import { marketingCampaignJob } from './jobs/marketing-campaign.job'
import { venueCommissionSettlementJob } from './jobs/venue-commission-settlement.job'
import { gcalInboxSweeperJob } from './jobs/gcal-inbox-sweeper.job'
import { gcalOutboxSweeperJob } from './jobs/gcal-outbox-sweeper.job'
import { customerApprovalOutboxJob } from './jobs/customer-approval-outbox.job'
import { publishScheduledAnnouncementsJob } from './jobs/publishScheduledAnnouncements.job'
import { announcementOutboxJob } from './jobs/announcementOutbox.job'
import { announcementEmailJob } from './jobs/announcementEmail.job'
import { crmCampaignSenderJob } from './jobs/crm-campaign-sender.job'
import { crmDailyDigestJob } from './jobs/crm-daily-digest.job'
import { crmGmailRepliesJob } from './jobs/crm-gmail-replies.job'
import { crmSweepJob } from './jobs/crm-sweep.job'
import { metaConversionesJob } from './jobs/meta-conversiones.job'
import { correosDeLaPruebaJob } from './jobs/correos-de-la-prueba.job'
import { platformChargeDigestJob } from './jobs/platform-charge-digest.job'
import { altasAMediasJob } from './jobs/altas-a-medias.job'
import { kioskOutreachJob } from './jobs/kiosk-outreach.job'
import { campaignSenderJob } from './jobs/campaign-sender.job'
import { birthdaySweepJob } from './jobs/birthday-sweep.job'
import { negociosDemoReinicioJob } from './jobs/negocios-demo-reinicio.job'
import { encendidoDeLotesJob } from './jobs/encendido-de-lotes.job'
import { gcalChannelRenewalJob } from './jobs/gcal-channel-renewal.job'
import { gcalHorizonRefreshJob } from './jobs/gcal-horizon-refresh.job'
import { gcalPruningJob } from './jobs/gcal-pruning.job'
import { gcalHealthCheckJob } from './jobs/gcal-health-check.job'
import { mercadoPagoTokenRefreshJob } from './jobs/mercadopago-token-refresh.job'
import { cfdiGlobalJob } from './jobs/cfdiGlobal.job'
import { cfdiReconcileJob } from './jobs/cfdiReconcile.job'
import { catalogPublicationOutboxSweeperJob } from './jobs/catalog-publication-outbox-sweeper.job'
import { catalogPublicationWatchdogJob } from './jobs/catalog-publication-watchdog.job'
import { shiftCloseWatchdogJob } from './jobs/shift-close-watchdog.job'
import { cashDrawerAutoCloseJob } from './jobs/cash-drawer-auto-close.job'
import { inventoryPostingSweeperJob } from './jobs/inventory-posting-sweeper.job'
import { paymentLinkHoldSweeperJob } from './jobs/payment-link-hold-sweeper.job'
import { mercadoPagoCierrePerdidoJob } from './jobs/mercadopago-cierre-perdido.job'
import { loyaltyReconciliationJob } from './jobs/loyalty-reconciliation.job'
import { loyaltyPointsExpiryJob } from './jobs/loyalty-points-expiry.job'
import { kitchenTicketsReconciliationJob } from './jobs/kitchen-tickets-reconciliation.job'
import { paymentEffectsJob } from './jobs/payment-effects.job'
import { cancelOrderEffectsJob } from './jobs/cancel-order-effects.job'
import { angelpayEventWorkerJob } from './jobs/angelpay-event-worker.job'
import { aggregatorPassWorkerJob } from './jobs/aggregator-pass-worker.job'
import { shopifyWorkerJob } from './jobs/shopify-worker.job'
import { shopifyReconcileJob } from './jobs/shopify-reconcile.job'
import { giftCardReconciliationJob } from './jobs/giftCardReconciliation.job'
import { giftCardDeliveryJob } from './jobs/giftCardDelivery.job'
import { supportWhatsappJob } from './jobs/support-whatsapp.job'
import { supportNoticesJob } from './jobs/support-notices.job'
import { cashDrawerReconcilerJob } from './jobs/cash-drawer-reconciler.job'
import { planAccessReconciliationJob } from './jobs/plan-access-reconciliation.job'
import { planesLibresVigilanteJob } from './jobs/planes-libres-vigilante.job'
import { altasAMedioPagoJob } from './jobs/altas-a-medio-pago.job'
import { planOfferRenameJob } from './jobs/plan-offer-rename.job'
import { pagadaAparteJob } from './jobs/pagada-aparte.job'
import { conciliarPrepagosJob } from './jobs/conciliar-prepagos.job'
import { paidOrderReconcilerJob } from './jobs/paid-order-reconciler.job'
import { kdsArchiveClosedDayJob } from './jobs/kds-archive-closed-day.job'
import { cashClosePairReconcilerJob } from './jobs/cash-close-pair-reconciler.job'
// Import the new Socket.io system
import { initializeSocketServer, shutdownSocketServer } from './communication/sockets'
import { vigilarRelevo } from './communication/sockets/relevoDeServidor'
// Import Firebase Admin initialization
import { getStorageBucket, initializeFirebase } from './config/firebase'
import { iniciarCajaNegra } from './observability/cajaNegra'
import { primeVenueNames } from './observability/venueNames'
import { instalarMedidorDeCupoResend } from './services/email/resendQuota'
import { precalentarSellos } from './services/wallet/precalentarSellos'
import { primeVenuesEstrictos } from './services/terminal-payment-strictness'
// Import Stripe feature sync startup
import { ensureFeaturesAreSyncedToStripe } from './startup/stripe-sync.startup'
// Import live demo cleanup service (DEMO MODE only)
import { CronJob } from 'cron'
import { cleanupExpiredLiveDemos } from './services/cleanup/liveDemoCleanup.service'
// Import server metrics collection
import { startMetricsCollection, stopMetricsCollection } from './services/superadmin/serverMetrics.service'

const httpServer = http.createServer(app)

// Initialize services
const commandListener = new CommandListener(DATABASE_URL)
const commandRetryService = new CommandRetryService()

// Live demo cleanup job (initialized only in DEMO_MODE)
let liveDemoCleanupJob: CronJob | null = null

const gracefulShutdown = async (signal: string) => {
  logger.info(`Received ${signal}. Starting graceful shutdown...`)

  // Use the Zod-validated NODE_ENV (imported from ./config/env) instead of
  // process.env.NODE_ENV directly. Zod's default() populates the parsed value
  // but does NOT write back to process.env, so process.env.NODE_ENV can be
  // undefined even when NODE_ENV === 'development' from the config module.
  const isDev = NODE_ENV === 'development'

  // 🔴 Va en el camino COMÚN y antes de cualquier salida: el monitor arranca
  // incondicionalmente en `app.ts`, así que su cierre no puede colgar de un modo. Vivía dentro
  // del bloque que se salta en DEMO_MODE y después de la salida rápida de desarrollo (que hace
  // `process.exit` de inmediato): medido, en esos dos caminos no se llamaba NUNCA, y un tramo
  // detectado que esperaba sus pausas de GC se perdía sin decir nada. Es síncrono y no toca red.
  detenerMonitorDeEventLoop()

  // Stop accepting new connections AND force-close active ones. Without
  // closeAllConnections(), httpServer.close()'s callback never fires while
  // Socket.io keep-alive clients (TPVs) remain connected — the port would
  // stay bound until the force-exit timeout, racing against tsx watch's
  // respawn on file save and producing EADDRINUSE.
  httpServer.close(() => logger.info('Http server closed.'))
  httpServer.closeAllConnections?.()

  // Dev fast-path: tsx watch spawns the replacement process within ~100ms
  // of killing the old one. Running the full Rabbit/Socket/DB cleanup would
  // hold the port past that deadline. Local dev doesn't need graceful
  // draining — Rabbit and Postgres tolerate abrupt client disconnects fine.
  if (isDev) {
    logger.info(`[Shutdown] Dev fast-exit on ${signal} — skipping graceful cleanup (NODE_ENV=${NODE_ENV})`)
    return process.exit(0)
  }

  // Prod / staging path: full graceful cleanup. Runs regardless of whether
  // httpServer.close()'s callback fired, since we no longer wait for it.
  // Hard 30s deadline armed BEFORE the cleanup awaits — if Rabbit/Socket/DB
  // hangs, we still exit. .unref() so a clean exit before 30s isn't blocked.
  setTimeout(() => {
    logger.error('Forced shutdown after 30s timeout')
    process.exit(1)
  }, 30000).unref()

  try {
    // Only stop services that were started (skip in demo mode)
    if (process.env.DEMO_MODE !== 'true') {
      // Stop command processing services
      logger.info('Stopping command services...')
      await commandListener.stop()
      commandRetryService.stop()

      // Stop TPV health monitor
      logger.info('Stopping TPV health monitor...')
      tpvHealthMonitorJob.stop()

      // Stop terminal-payment watchdog
      displayModeRequestExpiryJob.stop()
      exportRunnerJob.stop()
      onlineOrderAcceptanceExpiryJob.stop()
      onlineOrderCardReconcilerJob.stop()
      terminalPaymentWatchdogJob.stop()
      exchangeCardSettlementJob.stop()

      // WHY: Publication delivery and expired attempts have independent
      // durable recovery loops and both must stop before Prisma disconnects.
      catalogPublicationOutboxSweeperJob.stop()
      catalogPublicationWatchdogJob.stop()
      shiftCloseWatchdogJob.stop()
      cashDrawerAutoCloseJob.stop()
      inventoryPostingSweeperJob.stop()
      paymentLinkHoldSweeperJob.stop()
      mercadoPagoCierrePerdidoJob.stop()
      loyaltyReconciliationJob.stop()
      loyaltyPointsExpiryJob.stop()
      kitchenTicketsReconciliationJob.stop()
      paymentEffectsJob.stop()
      cancelOrderEffectsJob.stop()
      angelpayEventWorkerJob.stop()
      aggregatorPassWorkerJob.stop()
      shopifyWorkerJob.stop()
      shopifyReconcileJob.stop()
      giftCardReconciliationJob.stop()
      giftCardDeliveryJob.stop()
      supportWhatsappJob.stop()
      supportNoticesJob.stop()
      cashDrawerReconcilerJob.stop()
      planAccessReconciliationJob.stop()
      planesLibresVigilanteJob.stop()
      documentRequestsJob.stop()
      altasAMedioPagoJob.stop()
      planOfferRenameJob.stop()
      pagadaAparteJob.stop()
      conciliarPrepagosJob.stop()
      paidOrderReconcilerJob.stop()
      kdsArchiveClosedDayJob.stop()
      cashClosePairReconcilerJob.stop()

      // Stop subscription cancellation job
      logger.info('Stopping subscription cancellation job...')
      subscriptionCancellationJob.stop()
      cobroDeSuspendidasJob.stop()

      // Stop plan renewal reminder + win-back jobs
      logger.info('Stopping plan renewal reminder job...')
      planRenewalReminderJob.stop()
      logger.info('Stopping plan win-back job...')
      planWinbackJob.stop()

      // Stop settlement detection job
      logger.info('Stopping settlement detection job...')
      settlementDetectionJob.stop()

      // Stop abandoned orders cleanup job
      logger.info('Stopping abandoned orders cleanup job...')
      abandonedOrdersCleanupJob.stop()
      // hz:e82938e1:D36: limpieza de ventas de Cobrar abandonadas (ENSAYO por omisión)
      ventasCobrarAbandonadasJob.stop()

      // Stop FIFO batch expiration job
      logger.info('Stopping batch expiration job...')
      batchExpirationJob.stop()

      // Stop TPV order expiry/reminder job
      logger.info('Stopping TPV order expiry job...')
      tpvOrderExpiryJob.stop()

      // Stop Blumon webhook reconciliation job
      logger.info('Stopping Blumon webhook reconciliation job...')
      blumonWebhookReconciliationJob.stop()

      logger.info('Stopping Blumon payment audit job...')
      blumonPaymentAuditJob.stop()

      logger.info('Stopping delivery webhook reconciliation job...')
      deliveryWebhookReconciliationJob.stop()
      rappiOrderPollJob.stop()
      deliveryMenuSyncJob.stop()
      deliverySnoozeResumeJob.stop()
      deliveryLineActionReconcilerJob.stop()
      deliveryConnectIntentCleanupJob.stop()

      logger.info('Stopping Stripe webhook reconciliation job...')
      stripeWebhookReconciliationJob.stop()

      logger.info('Stopping money integrity watchdog...')
      moneyIntegrityWatchdogJob.stop()

      logger.info('Stopping reservation deposit reconciliation job...')
      reservationDepositReconciliationJob.stop()

      logger.info('Stopping reservation checkout sweep job...')
      reservationCheckoutSweepJob.stop()

      logger.info('Stopping reservation reminder job...')
      reservationReminderJob.stop()

      logger.info('Stopping reservation auto no-show job...')
      reservationAutoNoShowJob.stop()

      // Stop commission aggregation job
      logger.info('Stopping commission aggregation job...')
      commissionAggregationJob.stop()

      // Stop cash-out settlement job
      cashOutSettlementJob.stop()

      // Stop auto clock-out job
      logger.info('Stopping auto clock-out job...')
      autoClockOutJob.stop()
      attendanceLateAlertJob.stop()

      // Stop nightly sales summary job
      logger.info('Stopping nightly sales summary job...')
      nightlySalesSummaryJob.stop()

      // Stop nightly low stock digest job
      logger.info('Stopping nightly low stock digest job...')
      nightlyLowStockJob.stop()
      purchaseOrderDispatchJob.stop()

      logger.info('Stopping nightly upsell rules job...')
      nightlyUpsellRulesJob.stop()

      // Stop MCP bad-experience audit job
      mcpConversationAuditJob.stop()
      mcpRetentionJob.stop()

      // Stop settlement jobs
      venueCommissionSettlementJob.stop()

      // Stop Google Calendar sync jobs (Phase 1 + Phase 2)
      gcalInboxSweeperJob.stop()
      gcalOutboxSweeperJob.stop()
      gcalChannelRenewalJob.stop()
      gcalHorizonRefreshJob.stop()
      gcalPruningJob.stop()
      gcalHealthCheckJob.stop()

      // Fase 1: avisos de aprobación de clientes
      customerApprovalOutboxJob.stop()
      kioskOutreachJob.stop()
      // Fase 1A: carril de envío de campañas de correo a clientes
      campaignSenderJob.stop()
      birthdaySweepJob.stop()
      negociosDemoReinicioJob.stop()
      encendidoDeLotesJob.stop()
      // Anuncios de plataforma programados
      publishScheduledAnnouncementsJob.stop()
      announcementOutboxJob.stop()
      announcementEmailJob.stop()
      // CRM propio: barrido de reparación y primer dinero, y el aviso diario de pendientes
      crmSweepJob.stop()
      metaConversionesJob.stop()
      correosDeLaPruebaJob.stop()
      crmDailyDigestJob.stop()
      crmCampaignSenderJob.stop()
      crmGmailRepliesJob.stop()
      // «Por cobrar»: el correo diario al founder y la generación de fechas por cobrar
      platformChargeDigestJob.stop()
      // Planes editables B3: el aviso de cada mañana con las altas a medias
      altasAMediasJob.stop()

      // Stop Mercado Pago marketplace jobs
      mercadoPagoTokenRefreshJob.stop()

      // Stop CFDI Global job
      cfdiGlobalJob.stop()

      // Stop CFDI Reconcile job
      cfdiReconcileJob.stop()

      // Stop live demo cleanup job
      if (liveDemoCleanupJob) {
        logger.info('Stopping live demo cleanup job...')
        liveDemoCleanupJob.stop()
      }

      // Shutdown Socket.io server
      logger.info('Shutting down Socket.io server...')
      await shutdownSocketServer()

      // Close RabbitMQ connections
      logger.info('Closing RabbitMQ connections...')
      await closeRabbitMQConnection()
    } else {
      // In DEMO_MODE, stop the live demo cleanup job
      if (liveDemoCleanupJob) {
        logger.info('Stopping live demo cleanup job...')
        liveDemoCleanupJob.stop()
      }
    }

    // Stop server metrics collection
    stopMetricsCollection()

    // Close database connections
    logger.info('Closing database connections...')
    await pgPool.end()
    logger.info('PostgreSQL pool has been closed.')

    await prisma.$disconnect()
    logger.info('Prisma client has been disconnected.')

    process.exit(0)
  } catch (error) {
    logger.error('Error during graceful shutdown:', error)
    process.exit(1)
  }
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))
process.on('uncaughtException', error => {
  try {
    logger.error('Uncaught Exception, initiating shutdown...', error)
    gracefulShutdown('uncaughtException')
  } catch (shutdownError) {
    logger.error('Error during graceful shutdown:', shutdownError)
    process.exit(1)
  }
})
process.on('unhandledRejection', (reason, promise) => {
  // Classify transient DB / connection-pool rejections (P1017 closed connection,
  // P2024 pool timeout, etc.) and log them with a marker so they're visible and
  // alertable in monitoring — these are the self-healing blips behind the
  // PlayTelecom pool-exhaustion crashes. We STILL gracefulShutdown afterwards: an
  // unhandledRejection means an UNGUARDED async site leaked, so process state is
  // unknown — suppressing the exit here could hang the originating request or leak
  // a half-finished side effect, and would mask sustained pool exhaustion. The real
  // fix is at the source (guarded middlewares); this only upgrades observability.
  if (isTransientDbConnectionError(reason)) {
    const r = reason as { code?: string; meta?: { modelName?: string }; message?: string }
    logger.error('Unhandled Rejection (TRANSIENT_DB_REJECTION)', {
      marker: 'TRANSIENT_DB_REJECTION',
      code: r?.code,
      modelName: r?.meta?.modelName,
      message: r?.message,
    })
  } else {
    logger.error('Unhandled Rejection', { reason, promise })
  }
  // Dev: log loudly but keep the process alive. A single unhandled rejection
  // (e.g. from a logger crash or a stray third-party promise) shouldn't kill
  // the dev server — the developer needs to see the rejection and fix it,
  // not respawn tsx watch.
  if (NODE_ENV === 'development') {
    return
  }
  // Prod/staging: standard Node practice — gracefulShutdown and let the
  // orchestrator respawn. State could be corrupted after an unhandled rejection.
  gracefulShutdown('unhandledRejection')
})

// --- Application Startup Logic ---
const startApplication = async (retries = 3) => {
  try {
    // Lotes con importe (hz:77bc0e80:D41): ANTES de todo (barridos, colas, sockets, puerto) se lee de la base si los lotes guardan su
    // importe. Sólo lee; la carga es de `encendidoDeLotesJob`. Si lanza (base caída, un interruptor cargado que este binario no
    // conoce), el arranque falla por el camino de siempre (reintentos y salida).
    await fijarModoAlArrancar(prisma)

    // El medidor del cupo de Resend (`services/email/resendQuota.ts`): lee cuántos correos lleva la cuenta en cada respuesta,
    // avisa al 80 % y pausa sólo las campañas del CRM. Es pasivo (nunca frena ni cambia un correo), por eso va también en
    // DEMO_MODE, y antes que cualquier cosa que pueda mandar correo.
    instalarMedidorDeCupoResend()

    // Initialize Firebase Admin SDK (for storage file deletion)
    try {
      initializeFirebase()
      // D7 (5-nov): `admin.storage()` carga `@google-cloud/storage` con un require síncrono de 300–440 ms. Si se deja para el
      // primer uso, ese uso (el primer exporte, una foto, una liga firmada) atora el hilo con cobros en vuelo; aquí lo paga
      // el arranque, antes de abrir el puerto.
      getStorageBucket()
      logger.info('✅ Firebase Admin SDK initialized')
    } catch (error) {
      logger.warn('⚠️  Firebase Admin SDK not initialized. File deletion from storage will be skipped.', error)
      // Continue startup even if Firebase is not configured
    }

    // Load venue names into memory (non-blocking) so every log line can say WHICH venue an
    // error belongs to, instead of a cuid nobody can read. Never throws: a failure here just
    // means logs fall back to the raw venueId until the lazy refresh picks it up.
    primeVenueNames().then(count => {
      if (count > 0) logger.info(`✅ Venue names cached for logging (${count})`)
    })

    // Qué venues ya se rigen por la lista blanca estricta del cobro remoto (§8 C.1 / I.6). No bloquea el arranque:
    // hasta que carga rige el predicado HEREDADO, que es exactamente el de producción — el lado seguro aquí es el
    // permisivo, porque caer al estricto bloquearía las filas históricas y dejaría terminales muertas.
    primeVenuesEstrictos().then(count => {
      if (count === null) {
        // 🚨 token estable para la regla de Better Stack — NO renombrar.
        logger.error('🚨 Cobro remoto: NO se pudo leer qué venues están en modo estricto al arrancar — rige el predicado heredado')
        return
      }
      logger.info(`✅ Cobro remoto: ${count} venue(s) en modo estricto de desenlaces`)
    })

    // Sync features to Stripe (non-blocking)
    // Ensures all features have Stripe product/price IDs for subscriptions
    ensureFeaturesAreSyncedToStripe().catch(err => {
      logger.warn('⚠️  Stripe feature sync failed during startup:', err)
    })

    // Connect to RabbitMQ in background (non-blocking)
    // If RabbitMQ is unavailable, the app will continue without it
    // DEMO MODE or DISABLE_RABBITMQ: Skip RabbitMQ to save bandwidth/memory
    if (process.env.DEMO_MODE === 'true' || process.env.DISABLE_RABBITMQ === 'true') {
      logger.info('⏭️  RabbitMQ disabled (DEMO_MODE or DISABLE_RABBITMQ)')
    } else {
      connectToRabbitMQ()
        .then(() => {
          // Start event consumer only if RabbitMQ connected successfully
          try {
            startEventConsumer()
            logger.info('✅ Event consumer started')
          } catch (err) {
            logger.warn('⚠️  Event consumer could not start:', err)
          }

          // Start Google Calendar pull consumer (Phase 1) — drains gcal.pull
          // messages produced by the webhook handler. Best-effort; the inbox
          // sweeper drives pulls if this fails to start.
          startGcalPullConsumer().catch(err => {
            logger.warn('⚠️  gcal pull consumer could not start:', err)
          })

          // Start Google Calendar push consumer (Phase 2) — drains gcal.push
          // messages produced by the outbox enqueue hooks. Best-effort; the
          // outbox sweeper drives pushes if this fails to start.
          startGcalPushConsumer().catch(err => {
            logger.warn('⚠️  gcal push consumer could not start:', err)
          })

          // Start command listener
          commandListener.start().catch(err => {
            logger.warn('⚠️  Command listener could not start:', err)
          })
        })
        .catch(err => {
          logger.warn('⚠️  RabbitMQ initialization failed, continuing without it:', err)
        })
    }

    // DEMO MODE: Skip background jobs to save memory on free tier deployments
    if (process.env.DEMO_MODE === 'true') {
      logger.info('⏭️  Background jobs disabled (DEMO_MODE=true)')

      // Start live demo cleanup job (ONLY in DEMO_MODE)
      // Runs every hour to clean up expired/inactive demo sessions
      liveDemoCleanupJob = new CronJob(
        '0 * * * *', // Every hour at :00 minutes
        async () => {
          try {
            const cleanedCount = await cleanupExpiredLiveDemos()
            if (cleanedCount > 0) {
              logger.info(`🧹 Live Demo Cleanup: Deleted ${cleanedCount} expired/inactive sessions`)
            }
          } catch (error) {
            logger.error('❌ Error in Live Demo Cleanup:', error)
          }
        },
        null,
        true, // Start immediately
        'America/Mexico_City',
      )

      logger.info('🧹 Live Demo Cleanup Job started - running every hour (DEMO_MODE=true)')
    } else {
      // Start retry service for failed commands
      commandRetryService.start()

      // Start POS connection monitor
      startPosConnectionMonitor()

      // Start venue-chat relay supervisors (stale-PENDING alert + inactivity cleanup)
      startStalePendingAlertJob()
      startVenueChatInactivityCleanupJob()

      // Start area-ticket external-charge reconciliation (opens UNCONFIRMED_CHARGE incidents)
      startAreaTicketExternalReconciliationJob()

      // Start PlayTelecom Event-SIM venue reassignment (Asana 1217556190300772)
      startPlaytelecomEventSimReassignmentJob()

      // Start TPV health monitor
      tpvHealthMonitorJob.start()

      // Start terminal-payment arbitration watchdog (reconciles stale charge rows)
      displayModeRequestExpiryJob.start()
      exportRunnerJob.start()
      onlineOrderAcceptanceExpiryJob.start()
      onlineOrderCardReconcilerJob.start()
      terminalPaymentWatchdogJob.start()
      exchangeCardSettlementJob.start()

      // WHY: APPLIED delivery and abandoned APPLYING reservations recover only
      // through these no-overlap durable workers after a process restart.
      catalogPublicationOutboxSweeperJob.start()
      catalogPublicationWatchdogJob.start()
      shiftCloseWatchdogJob.start()
      // Cierra las cajas que nadie cerró, en el corte del día de negocio (04:00
      // hora del venue, como Toast). Sin esto se acumulan zombis —en producción
      // había una abierta desde el 2026-04-28— y el arqueo deja de significar
      // algo. NUNCA inventa un conteo: cierra sin `actualAmount` ni `overShort`.
      cashDrawerAutoCloseJob.start()
      // El outbox de deducciones de inventario recupera lo que un crash dejó
      // PENDING/APPLYING — sin este job el posting durable es solo un registro.
      inventoryPostingSweeperJob.start()
      // Liga por prenda: suelta los apartados de talla vencidos y cierra su intento en Stripe.
      paymentLinkHoldSweeperJob.start()
      // Cobros de Mercado Pago aprobados sin venta (el aviso responde 200 aunque falle): los retoma y cierra una sola vez.
      mercadoPagoCierrePerdidoJob.start()
      loyaltyReconciliationJob.start()
      // D27: vence los puntos de quien pasó N días sin moverlos (negocios con la expiración prendida), una vez por día local.
      loyaltyPointsExpiryJob.start()
      // Etapa 3 del KDS: arma las comandas de pantalla que un proceso caído dejó con su marca.
      kitchenTicketsReconciliationJob.start()
      paymentEffectsJob.start()
      cancelOrderEffectsJob.start()
      // S4: los eventos PENDING de AngelPay (webhook antes que el registro, vínculo tardío, caídas) los retoma un
      // worker propio con claim atómico y lease — nunca el vigía de 30 s.
      angelpayEventWorkerJob.start()
      // Conector de pases (TotalPass/Wellhub): reintentos de webhooks, visitas, horizonte y bandeja de salida.
      aggregatorPassWorkerJob.start()
      // Conector Shopify: buzón, eventos y una unidad por sucursal con su lease (sin candado global).
      shopifyWorkerJob.start()
      shopifyReconcileJob.start()
      // Tarjetas de regalo: revisión nocturna (saldo contra libreta; activa cuentas pagadas con sobres PENDING; avisa lo demás).
      giftCardReconciliationJob.start()
      // Tarjetas de regalo 1b: la entrega por WhatsApp y correo (reclamo en la fila, reintentos a +1, +5 y +30 min).
      giftCardDeliveryJob.start()
      supportWhatsappJob.start()
      // Soporte: el correo del aviso al equipo, en su propio job (el de WhatsApp nunca lo espera).
      supportNoticesJob.start()
      cashDrawerReconcilerJob.start()
      planAccessReconciliationJob.start()
      // Planes libres: cada 5 min barre los planes vencidos (D2), recorta al equipo que no cabe en su tope (D8, 25 negocios por vuelta) y
      // reintenta los correos pendientes; cada hora de 9 a 20, los avisos del día (D4).
      planesLibresVigilanteJob.start()
      documentRequestsJob.start()
      altasAMedioPagoJob.start()
      // Planes editables: el nombre del producto de Stripe de cada plan converge con la oferta vigente (cada minuto).
      planOfferRenameJob.start()
      // Planes editables F2 (Task 23b): la red diaria de «paga aparte lo que su plan ya da» (conflicto + alerta, nada se cancela).
      pagadaAparteJob.start()
      // Planes libres C6b: cada hora, cada PREPAGO contra lo que Stripe ya cobró (casos de dinero; nunca escribe en Stripe).
      conciliarPrepagosJob.start()
      paidOrderReconcilerJob.start()
      // D17: lo viejo de la pantalla de cocina se archiva al cerrar el día (cuenta ya cerrada).
      kdsArchiveClosedDayJob.start()
      // Completa el cierre unificado que murió entre sus dos commits: sin él, un turno sin su
      // gaveta acaba firmando dos arqueos, y una gaveta sin su turno sigue tragando efectivo.
      cashClosePairReconcilerJob.start()

      // Start subscription cancellation job
      subscriptionCancellationJob.start()
      // hz:627e2d60:D8: una sucursal suspendida no se renueva (cada hora, minuto 41)
      cobroDeSuspendidasJob.start()

      // Start plan renewal reminder job (daily 09:00)
      planRenewalReminderJob.start()

      // Start plan win-back job (daily 10:00)
      planWinbackJob.start()

      // Start settlement detection job
      settlementDetectionJob.start()

      // Start abandoned orders cleanup job
      abandonedOrdersCleanupJob.start()

      // hz:e82938e1:D36: ventas de Cobrar abandonadas por las TPV viejas (sin cliente ni cobro, 24 h). Anula por omisión sólo en el
      // servicio de Render de producción (founder, 22-nov); en cualquier otro servidor sólo registra qué anularía.
      // LIMPIEZA_VENTAS_COBRAR=ENSAYO o APAGADO la frena.
      ventasCobrarAbandonadasJob.start()

      // Start FIFO batch expiration job (daily — expires batches past
      // expirationDate, deducts remaining stock, logs SPOILAGE movements)
      batchExpirationJob.start()

      // Start TPV order expiry/reminder job (every 6h — expires Stripe AWAITING_PAYMENT > 7d,
      // SPEI AWAITING_PROOF > 14d, and sends SPEI reminders on day 3 + day 7)
      tpvOrderExpiryJob.start()

      // Start Stripe reservation deposit reconciliation job
      reservationDepositReconciliationJob.start()

      // hz:ea4f509b:D7: citas por pagar (cada 5 min): rescata las pagadas sin aviso y suelta el horario de las abandonadas
      reservationCheckoutSweepJob.start()

      // Start reservation reminder + auto-no-show workers
      reservationReminderJob.start()
      reservationAutoNoShowJob.start()

      // Start commission aggregation job (daily at 3:00 AM Mexico City)
      commissionAggregationJob.start()

      // Start cash-out settlement corte (daily at 18:15 Mexico City)
      cashOutSettlementJob.start()

      // Disabled:  / Externo settlement jobs
      // .start()
      // venueCommissionSettlementJob.start()

      // Start auto clock-out job (every 15 minutes for HR automation)
      autoClockOutJob.start()
      attendanceLateAlertJob.start()

      // Bill chatbot token overage at period rollover (daily at 3:17 AM Mexico City)
      monthlyOverageBillingJob.start()

      // Start Blumon webhook reconciliation job (every 30s — picks up PENDING
      // ProviderEventLog rows when TPV records the Payment after the webhook arrived)
      blumonWebhookReconciliationJob.start()

      // Start Blumon payment audit job (every 10min — the INVERSE sweep: card
      // Payments whose Blumon webhook never arrived, the Mindform $1,400 class)
      blumonPaymentAuditJob.start()

      // Start delivery webhook reconciliation job (every 2min at :45s — retries
      // FAILED/stuck-RECEIVED DeliveryOrderEvent rows; sweeps >24h to ORPHANED).
      // It also starts its own Rappi lane (every 30s at :15/:45) with an in-memory lock (`rappiEnCurso`):
      // single instance only — see .claude/rules/una-sola-instancia.md, #5.
      deliveryWebhookReconciliationJob.start()
      // Sondeo de pedidos de Rappi por tienda (cada 45 s): la red por si se pierde un aviso NEW_ORDER. APAGADO salvo
      // RAPPI_ORDER_POLL_ENABLED=true (start() no programa nada si no). 🔴 Prendido en UN solo servidor por integración: el GET
      // pasa los pedidos a SENT y dos servidores se los roban — .claude/rules/una-sola-instancia.md, #7.
      rappiOrderPollJob.start()
      deliveryMenuSyncJob.start()
      deliverySnoozeResumeJob.start()
      // KDS de Uber (spec §3.4): retiros a medias, reservas huérfanas y «listos» sin avisar — cada minuto en :52
      deliveryLineActionReconcilerJob.start()
      // KDS de Uber (spec §4.1): intents de conexión vencidos y reclamaciones de tienda huérfanas — diario 04:17:31
      deliveryConnectIntentCleanupJob.start()

      // Start Stripe PLATFORM webhook reconciliation job (every 5min at :03 —
      // replays FAILED WebhookEvent rows. The controller answers 200 even on
      // failure, so Stripe never redelivers: without this, one transient blip
      // during invoice.payment_succeeded / plan-checkout fulfillment meant the
      // venue paid and never got its plan, silently.)
      stripeWebhookReconciliationJob.start()

      // Vigilante de dinero — PRUEBA DE 4 DÍAS, se auto-apaga el 2026-08-07.
      // Revisa cada 6h: totales negativos, descuentos que exceden el consumo, propinas que no cuadran.
      moneyIntegrityWatchdogJob.start()

      // Start Google Calendar sync jobs (Phase 1 + Phase 2)
      // Inbox sweeper: drives pulls for inbox rows the RMQ consumer missed (every 30s)
      gcalInboxSweeperJob.start()
      // Outbox sweeper: drives pushes for outbox rows the RMQ consumer missed (every 30s)
      gcalOutboxSweeperJob.start()
      // Fase 1: entrega los avisos de aprobación de clientes (cada 30s)
      customerApprovalOutboxJob.start()
      kioskOutreachJob.start()
      // Fase 1A: carril de envío de campañas de correo a clientes (cada 5 min, segundo 7)
      campaignSenderJob.start()
      birthdaySweepJob.start()
      // Negocios demo (LIVE_DEMO, una organización «Avoqado Demo · <giro>» por giro): cada noche a las 3:00 vuelven a nacer.
      negociosDemoReinicioJob.start()
      // Lotes con importe: carga el importe de los lotes a la hora que se autorizó; ya prendido, se detiene sola.
      encendidoDeLotesJob.start()
      // Publica los anuncios de plataforma cuya hora programada ya llegó (cada 5 min)
      publishScheduledAnnouncementsJob.start()
      // Entrega los anuncios encolados (cada 30 s)
      announcementOutboxJob.start()
      // Correo de los anuncios (cada 30 s): encola y manda en tandas con el tope del día
      announcementEmailJob.start()
      // CRM propio: aplica las entradas de la landing pendientes, liga, carga las altas viejas y llena el primer dinero (cada 5 min)
      crmSweepJob.start()
      // Meta Conversions API: cuenta creada, primera venta y primer pago de las altas que llegaron por Meta (cada 15 min; sin token, nada)
      metaConversionesJob.start()
      correosDeLaPruebaJob.start()
      // CRM propio: «Tus pendientes de hoy» a cada vendedor (lunes a viernes, 8:30; hasta las 11:00 retoma lo que quedó a medias)
      crmDailyDigestJob.start()
      // CRM propio: el remitente de las campañas masivas (cada minuto, con el tope diario; MARKETING_KILL_SWITCH lo apaga)
      crmCampaignSenderJob.start()
      // CRM propio: el Gmail del vendedor — busca lo que no sabemos si salió y trae las respuestas a la ficha (cada 5 min)
      crmGmailRepliesJob.start()
      // «Por cobrar»: el correo diario al founder (desde las 9:00; cada 15 min retoma lo que quedó a medias) y, una vez al día por
      // proceso, la generación de las fechas por cobrar. Va en el mismo bloque que el resto: con DEMO_MODE=true no corre. Fuera de
      // producción sólo trabaja con PLATFORM_CHARGES_SANDBOX=true (si no, la vuelta no hace nada).
      platformChargeDigestJob.start()
      // Planes editables B3: el aviso interno de cada mañana con las altas a medias de ayer (de 8:00 a 11:59; cada 15 min retoma lo
      // que quedó a medias). Mismo bloque: con DEMO_MODE=true no corre. Fuera del servicio de producción sólo trabaja con
      // ALTAS_A_MEDIAS_SANDBOX=true y su buzón de prueba (si no, la vuelta no hace nada).
      altasAMediasJob.start()
      // Channel renewal: refresh events.watch before 7-day expiry (every 12h)
      gcalChannelRenewalJob.start()
      // Horizon refresh: re-sync events newly inside the booking window (daily 04:00)
      gcalHorizonRefreshJob.start()
      // Pruning: drop ExternalBusyBlock past 7 days (daily 04:30)
      gcalPruningJob.start()
      // Health check: detect quiet revocations (daily 05:00)
      gcalHealthCheckJob.start()

      // Mercado Pago — refresh access_tokens expiring within 30 days (daily 03:00)
      mercadoPagoTokenRefreshJob.start()

      // CFDI Global (Flow C) — daily 04:00 AM; issues factura global per active emisor
      cfdiGlobalJob.start()

      // CFDI Reconcile — every 5 min; recovers/resets rows stuck in STAMPING (crash-after-stamp guard)
      cfdiReconcileJob.start()

      // MCP bad-experience audit — every 12h; flags MCP tool calls that failed / denied / retried (all envs, log-only)
      mcpConversationAuditJob.start()
      mcpRetentionJob.start()

      // Start nightly email jobs only in production (avoid sending emails from dev/staging)
      if (NODE_ENV === 'production') {
        nightlySalesSummaryJob.start()
        nightlyLowStockJob.start()
        purchaseOrderDispatchJob.start()
        logger.info('📧 Nightly email jobs started (production)')
      } else {
        logger.info('⏭️  Nightly email jobs disabled (non-production environment)')
      }

      // Upsell "¿Algo más?" — propone sugerencias desde los tickets del propio local.
      // NO va detrás del candado de producción como los jobs de correo: éste no manda
      // nada, sólo escribe propuestas en PROPOSED que el dueño aprueba. Apagarlo en
      // dev significaría que nadie lo ve funcionar hasta que ya está en vivo.
      nightlyUpsellRulesJob.start()

      // Start marketing campaign job (every 5 minutes - processes email queue)
      marketingCampaignJob.start()

      // Start live demo cleanup job (runs every hour to delete expired sessions)
      liveDemoCleanupJob = new CronJob(
        '0 * * * *', // Every hour at :00 minutes
        async () => {
          try {
            const cleanedCount = await cleanupExpiredLiveDemos()
            if (cleanedCount > 0) {
              logger.info(`🧹 Live Demo Cleanup: Deleted ${cleanedCount} expired/inactive sessions`)
            }
          } catch (error) {
            logger.error('❌ Error in Live Demo Cleanup:', error)
          }
        },
        null,
        true, // Start immediately
        'America/Mexico_City',
      )

      logger.info('✅ All communication and monitoring services started successfully.')
      logger.info('🧹 Live Demo Cleanup Job started - running every hour')
    }

    // Start HTTP server
    if (require.main === module || NODE_ENV !== 'test') {
      // Listen with EADDRINUSE retry — protects against tsx watch's "Rerunning..."
      // mode where a new process is spawned WITHOUT sending SIGTERM to the old
      // one, leaving a brief window (~100-500ms) where the port is still bound.
      // Without this retry, hot-reloads cascade into fatal EADDRINUSE crashes.
      // Only active in dev; prod listens once and fails fast so the platform
      // (Render/systemd) can restart cleanly.
      //
      // Bump maxListeners a bit: each failed listen() attempt adds internal
      // handlers on the Server emitter. Default is 10; we allow enough headroom
      // for our retry count without triggering a noisy MaxListenersExceeded
      // warning during a recovery sequence.
      httpServer.setMaxListeners(25)

      const isDevEnv = NODE_ENV === 'development'
      const maxAttempts = isDevEnv ? 10 : 1
      const retryDelayMs = 500

      // Los sellos de las tarjetas de Wallet se abren AQUÍ, antes de abrir el puerto: sin esto la primera
      // descarga tras cada despliegue congelaba el hilo 1-3 s con un cliente esperando (21-oct-2026).
      // Nunca lanza y tiene tope de tiempo. En desarrollo no: cada recarga de tsx bajaría las imágenes.
      if (!isDevEnv) await precalentarSellos()

      const listenWithRetry = (attempt = 1) => {
        // Success + error handlers are scoped to THIS attempt only — we remove
        // both before scheduling the next retry so listeners don't accumulate.
        const onListening = () => {
          httpServer.removeListener('error', onError)
          if (attempt > 1) logger.info(`Port ${PORT} freed on attempt ${attempt}`)
          logger.info(`🚀 Server running at http://localhost:${PORT} in ${NODE_ENV} mode`)
          logger.info(`📚 API documentation available at http://localhost:${PORT}/api-docs`)
          if (isDevEnv) {
            logger.warn('⚠️  Application is running in Development mode.')
          }
        }
        const onError = (err: NodeJS.ErrnoException) => {
          httpServer.removeListener('listening', onListening)
          if (err.code === 'EADDRINUSE' && attempt < maxAttempts) {
            logger.warn(`Port ${PORT} busy (attempt ${attempt}/${maxAttempts}). Retrying in ${retryDelayMs}ms…`)
            setTimeout(() => listenWithRetry(attempt + 1), retryDelayMs)
            return
          }
          if (err.code === 'EADDRINUSE') {
            // Final attempt failed — likely an orphan process is holding the
            // port (not a restart race). Tell the dev how to recover.
            // -sTCP:LISTEN filters to the binding process only, so we don't
            // accidentally kill Chrome tabs or ngrok clients connected to it.
            logger.error(
              `Port ${PORT} still busy after ${maxAttempts} attempts. ` +
                `An orphan process is likely holding it. Run:\n` +
                `   lsof -ti:${PORT} -sTCP:LISTEN | xargs kill -9\n` +
                `Then restart 'npm run dev'.`,
            )
          } else {
            logger.error('HTTP server failed to bind', { code: err.code, port: PORT, attempt })
          }
          process.exit(1)
        }
        httpServer.once('listening', onListening)
        httpServer.once('error', onError)
        httpServer.listen(PORT)
      }
      listenWithRetry()

      // Start server metrics collection (health monitoring)
      // Wire app.ts live monitors → metrics service
      startMetricsCollection({
        cpuPercentFn: getAppCpuPercent,
        activeConnectionsFn: getAppActiveConnections,
        eventLoopHistogramFn: getAppEventLoopHistogram,
      })

      // Initialize Socket.io server after HTTP server starts
      // DEMO MODE: Skip Socket.IO to save memory on free tier deployments
      if (process.env.DEMO_MODE === 'true') {
        logger.info('⏭️  Socket.IO disabled (DEMO_MODE=true)')
      } else {
        initializeSocketServer(httpServer)
        logger.info('✅ Socket.IO server initialized')
        vigilarRelevo()
      }
    }
  } catch (error) {
    if (retries > 0) {
      logger.warn(`Startup failed, retrying... (${retries} attempts left)`)
      setTimeout(() => startApplication(retries - 1), 5000)
    } else {
      logger.error('💥 Critical failure after all retries:', error)
      process.exit(1)
    }
  }
}

// Caja negra: si el proceso muere sin avisar (27 y 28-sep-2026), que quede en el log cómo estaba.
// Va después de registrar los manejadores de señales: sólo observa las que alguien ya atiende.
const cajaNegra = iniciarCajaNegra({ latidos: NODE_ENV !== 'development' })
if (!cajaNegra.prismaParche && NODE_ENV === 'production') {
  // 🚨 Sin el parche, cada findUnique/create/update vuelve a pagar el mapa O(n²) de campos de Prisma.
  logger.warn('[parche-prisma] inactivo: el build no aplicó scripts/parchar-prisma-runtime.cjs')
}

// Start the application
startApplication()

// Export for testing
export { httpServer as server, pgPool }
