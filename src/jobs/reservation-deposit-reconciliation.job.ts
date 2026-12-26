import { CronJob } from 'cron'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import { getProvider } from '../services/payments/provider-registry'
import { calculateApplicationFeeWithVAT, toStripeAmount } from '../services/payments/providers/money'
import { getVatRateBps } from '../services/superadmin/platformSettings.service'
import { processStripeConnectWebhookEvent } from '../services/payments/reservation-deposit-webhook.service'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { conPlazo } from '../utils/conPlazo'
import { scheduleJob } from '../observability/jobContext'
import { MOTIVO_PLAZO_VENCIDO, vencerDepositoSinPagar } from '@/services/payments/cobroDelDeposito'
import { soltarClasesSinLiga } from '@/services/reservation/claseSinLiga'
import { bookingPublicUrl, buildReservationCheckoutReturnUrls } from '@/services/reservation/reservationReturnUrl'
import { reintentarDevolucionesPedidas } from '@/services/payments/devolucionDelDeposito'
import { registrarDevolucionesPorFuera } from '@/services/payments/devolucionesPorFuera'
import { revisarDevolucionesDeVentas } from '@/services/payments/devolucionDeVenta'
import { revisarReclamos } from '@/services/payments/reclamosAlBanco'

export class ReservationDepositReconciliationJob {
  private job: CronJob | null = null
  private readonly CRON_PATTERN = '0 * * * *'
  private readonly ORPHAN_THRESHOLD_MINUTES = 5
  /** Lo más que una liga sin respuesta de Stripe detiene el vencimiento de su reserva. */
  private readonly SIN_RESPUESTA_MAX_MS = 24 * 3_600_000

  constructor() {
    this.job = scheduleJob(
      'reservation-deposit-reconciliation',
      this.CRON_PATTERN,
      this.reconcile.bind(this),
      null,
      false,
      'America/Mexico_City',
    )
  }

  start(): void {
    this.job?.start()
    logger.info('💳 Reservation Deposit Reconciliation Job started - running hourly')
  }

  stop(): void {
    this.job?.stop()
    logger.info('💳 Reservation Deposit Reconciliation Job stopped')
  }

  async reconcileNow(): Promise<void> {
    await this.reconcile()
  }

  private async reconcile(): Promise<void> {
    try {
      // hz:0f02ba7c:D5: primero se le pregunta a Stripe. Al revés, una reserva pagada cuyo aviso se perdió se vencía por reloj y ya no se
      // volvía a consultar. `ahora` es de antes de preguntar: lo que venza mientras tanto espera a la siguiente vuelta.
      const ahora = new Date()
      const sinRespuesta = await this.reconcileCheckoutSessions()
      await this.expirePastDueReservations(ahora, sinRespuesta)
      await this.recoverOrphanCheckoutSessions()
    } catch (error) {
      logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Job failed', error)
    }
    // hz:0e9fdf20:D3: aparte, para que un fallo de lo de arriba (o de esto) no frene lo demás.
    try {
      const sueltas = await soltarClasesSinLiga()
      if (sueltas > 0)
        logger.warn(`⏱️ [RESERVATION DEPOSIT RECONCILIATION] Soltó ${sueltas} lugar(es) de clase que nunca tuvieron liga de pago`)
    } catch (error) {
      logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Clases sin liga: falló', error)
    }
    // hz:0e9fdf20:D7: los reclamos al banco, aparte para que ni lo de arriba los frene ni ellos frenen las devoluciones. Repetirlo entero
    // es seguro: relee todo y sólo escribe lo que cambió.
    try {
      await retry(() => revisarReclamos(), {
        retries: 2,
        initialDelay: 1500,
        shouldRetry: shouldRetryDbConnectionError,
        context: 'deposit-reconciliation.disputes',
      })
    } catch (error) {
      logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Dispute check failed', error)
    }
    // hz:866db0a4:D1: paquetes y ligas que el negocio reembolsó desde su propio Stripe. Va DESPUÉS de los reclamos: si su aviso ya contó
    // ese reembolso, éste no lo repite.
    try {
      await retry(() => revisarDevolucionesDeVentas(), {
        retries: 2,
        initialDelay: 1500,
        shouldRetry: shouldRetryDbConnectionError,
        context: 'deposit-reconciliation.outsideRefunds',
      })
    } catch (error) {
      logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Outside refund check failed', error)
    }
    // hz:ea4f509b:D2 (dirección A): el reintento de las devoluciones de depósito pedidas, aparte para que un fallo de lo de arriba no
    // las frene. Repetirlo entero es seguro: cada fila se aparta con condición y respeta su espera.
    try {
      const tomadas = await retry(() => reintentarDevolucionesPedidas(), {
        retries: 2,
        initialDelay: 1500,
        shouldRetry: shouldRetryDbConnectionError,
        context: 'deposit-reconciliation.refundRetry',
      })
      if (tomadas > 0) logger.info(`💳 [RESERVATION DEPOSIT RECONCILIATION] Reintentó ${tomadas} devolución(es) de depósito`)
    } catch (error) {
      logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Refund retry failed', error)
    }
    // hz:0e9fdf20:D6: lo que el negocio devolvió desde su propio Stripe. Repetirla entera es seguro: cada cita se escribe con condición.
    try {
      const devueltas = await retry(() => registrarDevolucionesPorFuera(), {
        retries: 2,
        initialDelay: 1500,
        shouldRetry: shouldRetryDbConnectionError,
        context: 'deposit-reconciliation.externalRefunds',
      })
      if (devueltas > 0)
        logger.info(`💳 [RESERVATION DEPOSIT RECONCILIATION] ${devueltas} depósito(s) devueltos desde el Stripe del negocio`)
    } catch (error) {
      logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] External refunds check failed', error)
    }
  }

  // hz:0e9fdf20:D1: `depositRequestedAt: null` en todo lo que vence o recupera depósitos de esta tarea: un anticipo que pidió el
  // personal no cancela la cita, aunque alguien le ponga un plazo.
  private async expirePastDueReservations(ahora: Date, sinRespuesta: string[]): Promise<void> {
    // Idempotent (the WHERE excludes already-EXPIRED rows), so retrying a
    // transient DB connection blip (P1001 during the cron stampede) is safe. See .claude/rules/cron-jobs.md
    const { canceladas, soloSuDeposito } = await retry(
      () =>
        vencerDepositoSinPagar(
          prisma,
          {
            depositExpiresAt: { lt: ahora },
            // Sin saber si la pagó no se vence, hasta un día: después ya no se le aparta el lugar.
            NOT: { id: { in: sinRespuesta }, depositExpiresAt: { gt: new Date(ahora.getTime() - this.SIN_RESPUESTA_MAX_MS) } },
          },
          MOTIVO_PLAZO_VENCIDO,
        ),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'deposit-reconciliation.expirePastDue' },
    )

    if (canceladas + soloSuDeposito > 0) {
      logger.warn(
        `⏱️ [RESERVATION DEPOSIT RECONCILIATION] Expired ${canceladas} unpaid deposit reservation(s); only the deposit of ${soloSuDeposito} more`,
      )
    }
  }

  /** Regresa las reservas cuya liga no se pudo consultar. */
  private async reconcileCheckoutSessions(): Promise<string[]> {
    const sinRespuesta: string[] = []
    // Entry read only — the Stripe polling loop below is NOT retried. See .claude/rules/cron-jobs.md
    const pending = await retry(
      () =>
        prisma.reservation.findMany({
          where: {
            depositStatus: 'PENDING',
            checkoutSessionId: { not: null },
          },
          include: {
            venue: { select: { id: true, slug: true } },
          },
          // Primero las que ya vencen: son las que siguen en `expirePastDueReservations`.
          orderBy: [{ depositExpiresAt: 'asc' }, { id: 'asc' }],
          take: 100,
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'deposit-reconciliation.findPending' },
    )

    for (const reservation of pending) {
      // Poll Stripe through the SAME connected account that minted the
      // session — falling back to "latest active" here would query a
      // different account and return PENDING forever for venues that
      // swapped Stripe accounts.
      const merchant = await this.resolveMerchantForReservation(reservation.venueId, reservation.ecommerceMerchantId)
      if (!merchant || !reservation.checkoutSessionId) continue

      try {
        const provider = getProvider(merchant)
        const status = await conPlazo(provider.getPaymentStatus(merchant, reservation.checkoutSessionId), 10_000)

        if (status.status === 'PAID') {
          await processStripeConnectWebhookEvent({
            id: `reconciliation:${reservation.checkoutSessionId}:paid`,
            type: 'checkout.session.completed',
            account: merchant.providerMerchantId ?? undefined,
            livemode: false,
            data: {
              id: reservation.checkoutSessionId,
              payment_status: 'paid',
              payment_intent: status.paymentIntentId,
            },
          })
        } else if (status.status === 'EXPIRED') {
          await processStripeConnectWebhookEvent({
            id: `reconciliation:${reservation.checkoutSessionId}:expired`,
            type: 'checkout.session.expired',
            account: merchant.providerMerchantId ?? undefined,
            livemode: false,
            data: { id: reservation.checkoutSessionId },
          })
        }
      } catch (error) {
        sinRespuesta.push(reservation.id)
        logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Failed to reconcile session', {
          reservationId: reservation.id,
          checkoutSessionId: reservation.checkoutSessionId,
          error,
        })
      }
    }
    return sinRespuesta
  }

  private async recoverOrphanCheckoutSessions(): Promise<void> {
    const threshold = new Date(Date.now() - this.ORPHAN_THRESHOLD_MINUTES * 60_000)
    // Entry read only — the Stripe createCheckoutSession recovery loop below is NOT retried. See .claude/rules/cron-jobs.md
    const orphans = await retry(
      () =>
        prisma.reservation.findMany({
          where: {
            depositStatus: 'PENDING',
            checkoutSessionId: null,
            idempotencyKey: { not: null },
            createdAt: { lt: threshold },
            depositExpiresAt: { gt: new Date() },
            depositRequestedAt: null,
            depositAmount: { not: null },
          },
          include: {
            venue: { select: { id: true, name: true, slug: true } },
          },
          take: 50,
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'deposit-reconciliation.findOrphans' },
    )

    for (const reservation of orphans) {
      // Orphan recovery may not have a pinned merchant yet (the original
      // mint failed before stamping). Use the pinned one when present;
      // otherwise fall back to "latest active" — and the stamp below will
      // pin it going forward.
      // hz:cf6cbc51:D1 r4 #5: Stripe rechaza una liga que vence a menos de 30 min de crearla. Si ya no da tiempo, la clienta nunca
      // tendrá con qué pagar: se vence ahora, como el barrido, en vez de seguir apartando el horario hasta la siguiente hora.
      // Compatibilidad r3 #3: sólo las de la página (las de recepción siguen como antes: se intenta la liga y las vence el plazo), y
      // sólo con menos de 30 min, que es lo que Stripe pide; con 30 min 30 s todavía se intenta.
      const deLaPagina = reservation.channel === 'WEB' || reservation.cobroAceptado != null
      if (deLaPagina && reservation.depositExpiresAt && reservation.depositExpiresAt.getTime() < Date.now() + 30 * 60_000) {
        await this.vencerSinLiga(reservation.id)
        continue
      }
      const merchant = await this.resolveMerchantForReservation(reservation.venueId, reservation.ecommerceMerchantId)
      if (!merchant || !reservation.depositAmount || !reservation.depositExpiresAt || !reservation.idempotencyKey) continue

      try {
        const provider = getProvider(merchant)
        const stripeAmount = toStripeAmount(reservation.depositAmount)
        const vatRateBps = await getVatRateBps()
        // Land the customer back on the public booking site (book.avoqado.io/{slug}),
        // not the dashboard's legacy /book/{slug} route. Orphan recovery has no
        // access to the original widget's successUrl, so this is the best default.
        // hz:0f02ba7c:D8: la misma que arma el alta cuando no reconoce el sitio del negocio. Si lo reconoció, aquí no se sabe cuál mandó:
        // Stripe rechaza la misma llave con otra dirección y la reserva se vence sola (la clienta nunca recibió la liga).
        const { successUrl, cancelUrl } = buildReservationCheckoutReturnUrls({
          bookingPublicUrl: bookingPublicUrl(),
          venueSlug: reservation.venue.slug,
          reservationId: reservation.id,
          cancelSecret: reservation.cancelSecret,
        })
        const session = await provider.createCheckoutSession(merchant, {
          amount: stripeAmount,
          currency: 'mxn',
          applicationFeeAmount: calculateApplicationFeeWithVAT(stripeAmount, merchant.platformFeeBps, vatRateBps),
          successUrl,
          cancelUrl,
          expiresAt: reservation.depositExpiresAt,
          customerEmail: reservation.guestEmail ?? undefined,
          metadata: {
            type: 'reservation_deposit',
            reservationId: reservation.id,
            venueId: reservation.venueId,
            confirmationCode: reservation.confirmationCode,
          },
          description: `Reserva ${reservation.venue.name}`,
          statementDescriptorSuffix: 'RESERVA',
          idempotencyKey: reservation.idempotencyKey,
          paymentMethodTypes: ['card'],
        })

        const { count } = await prisma.reservation.updateMany({
          where: { id: reservation.id, checkoutSessionId: null, depositStatus: 'PENDING', depositRequestedAt: null },
          data: { checkoutSessionId: session.id, ecommerceMerchantId: merchant.id },
        })
        // hz:0f02ba7c:D5: la clienta volvió a tocar y ya tiene la suya, o la reserva murió: ésta no debe quedar abierta. Puede ser la MISMA
        // (misma llave): entonces es la suya y no se toca.
        if (count === 0) {
          const suya = await prisma.reservation.findUnique({ where: { id: reservation.id }, select: { checkoutSessionId: true } })
          if (suya?.checkoutSessionId !== session.id) await provider.expireAuthorizationCheckout(merchant, session.id)
        }
      } catch (error) {
        logger.error('❌ [RESERVATION DEPOSIT RECONCILIATION] Failed to recover orphan checkout session', {
          reservationId: reservation.id,
          error,
        })
      }
    }
  }

  /** Vence un depósito sin liga igual que `expirePastDueReservations` (una reserva que ya no espera a la clienta conserva su estado). */
  private async vencerSinLiga(reservationId: string): Promise<void> {
    await vencerDepositoSinPagar(prisma, { id: reservationId, checkoutSessionId: null }, MOTIVO_PLAZO_VENCIDO)
    logger.warn(`⏱️ [RESERVATION DEPOSIT RECONCILIATION] Reservation ${reservationId} expired: no checkout link and no time left for one`)
  }

  /**
   * Pick the EcommerceMerchant that should process this reservation's charge
   * operations. When the reservation has a pinned merchant from checkout-mint
   * time we use it — refunds and status polls MUST hit the same connected
   * account. Falls back to "newest active" only for legacy/orphan rows that
   * predate the pin.
   */
  private async resolveMerchantForReservation(venueId: string, pinnedMerchantId: string | null) {
    if (pinnedMerchantId) {
      const pinned = await prisma.ecommerceMerchant.findFirst({
        where: { id: pinnedMerchantId, provider: { code: 'STRIPE_CONNECT' } },
        include: { provider: true },
      })
      if (pinned) return pinned
      logger.warn(
        `⚠️ [RESERVATION DEPOSIT RECONCILIATION] Pinned merchant ${pinnedMerchantId} not found; falling back to latest active for venue ${venueId}`,
      )
    }
    return prisma.ecommerceMerchant.findFirst({
      where: {
        venueId,
        active: true,
        provider: { code: 'STRIPE_CONNECT', active: true },
      },
      include: { provider: true },
      orderBy: { createdAt: 'desc' },
    })
  }
}

export const reservationDepositReconciliationJob = new ReservationDepositReconciliationJob()
