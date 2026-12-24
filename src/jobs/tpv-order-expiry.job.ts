// jobs/tpv-order-expiry.job.ts
import { CronJob } from 'cron'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import emailService from '../services/email.service'
import { scheduleJob } from '../observability/jobContext'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { revisarPagadosSinEnviar } from '../services/dashboard/terminalOrder/puedeSalir'

/**
 * Job que maneja el ciclo de vida de órdenes TPV pendientes:
 *
 * 1. Marca como EXPIRED:
 *    - AWAITING_PAYMENT > 7 días (cliente abandonó Stripe Checkout)
 *    - AWAITING_PROOF > 14 días (cliente no subió comprobante SPEI)
 * 2. Manda recordatorios SPEI:
 *    - Día 3: primer recordatorio
 *    - Día 7: último recordatorio (faltan 7 para expirar)
 *
 * 3. Revisa los pagados que no han salido (hz:7ec64f51:D2): registra lo devuelto y abre un caso de dinero por lo que lleva 14 días.
 *
 * Corre cada 6 horas.
 */
export class TpvOrderExpiryJob {
  private job: CronJob | null = null
  private readonly CRON_PATTERN = '0 */6 * * *' // every 6 hours
  private readonly STRIPE_EXPIRY_DAYS = 7
  private readonly SPEI_EXPIRY_DAYS = 14
  private readonly REMINDER_DAYS = [3, 7]
  /** Terminales pagadas por enviar en TODA la plataforma: hoy son decenas. Una pregunta a Stripe por cada una. */
  private readonly PAID_ORDERS_PER_RUN = 200

  constructor() {
    this.job = scheduleJob('tpv-order-expiry', this.CRON_PATTERN, this.runOnce.bind(this), null, false, 'America/Mexico_City')
  }

  start(): void {
    if (this.job) {
      this.job.start()
      logger.info(`📅 TPV Order Expiry Job started — runs every 6h`)
    }
  }

  stop(): void {
    if (this.job) {
      this.job.stop()
      logger.info('📅 TPV Order Expiry Job stopped')
    }
  }

  async runOnce(): Promise<void> {
    try {
      await this.expireStripeOrders()
      await this.expireSpeiOrders()
      await this.sendSpeiReminders()
      await this.reviewPaidOrdersNotShipped()
    } catch (err) {
      logger.error('TpvOrderExpiryJob failed', {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async expireStripeOrders(): Promise<number> {
    const cutoff = new Date(Date.now() - this.STRIPE_EXPIRY_DAYS * 24 * 60 * 60 * 1000)
    // Idempotent updateMany: the WHERE only matches still-AWAITING orders, so a
    // retry after a connection blip re-expires nothing already expired.
    const result = await retry(
      () =>
        prisma.terminalOrder.updateMany({
          where: {
            paymentMethod: 'CARD_STRIPE',
            paymentStatus: 'AWAITING_PAYMENT',
            createdAt: { lt: cutoff },
          },
          data: { paymentStatus: 'EXPIRED' },
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'tpv-order-expiry.expireStripe' },
    )
    if (result.count > 0) {
      logger.info(`📅 Expired ${result.count} stale Stripe AWAITING_PAYMENT orders`)
    }
    return result.count
  }

  private async expireSpeiOrders(): Promise<number> {
    const cutoff = new Date(Date.now() - this.SPEI_EXPIRY_DAYS * 24 * 60 * 60 * 1000)
    const result = await prisma.terminalOrder.updateMany({
      where: {
        paymentMethod: 'SPEI',
        paymentStatus: 'AWAITING_PROOF',
        createdAt: { lt: cutoff },
      },
      data: { paymentStatus: 'EXPIRED' },
    })
    if (result.count > 0) {
      logger.info(`📅 Expired ${result.count} stale SPEI AWAITING_PROOF orders`)
    }
    return result.count
  }

  private async reviewPaidOrdersNotShipped(): Promise<void> {
    const pedidos = await retry(
      () =>
        prisma.terminalOrder.findMany({
          where: { paymentStatus: 'PAID', fulfillmentStatus: { in: ['AWAITING_SERIALS', 'SERIALS_ASSIGNED'] } },
          orderBy: { createdAt: 'asc' },
          take: this.PAID_ORDERS_PER_RUN,
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'tpv-order-expiry.paidNotShipped' },
    )
    await revisarPagadosSinEnviar(pedidos)
  }

  private async sendSpeiReminders(): Promise<number> {
    const baseUrl = process.env.DASHBOARD_URL ?? process.env.FRONTEND_URL ?? process.env.APP_URL ?? 'https://dashboard.avoqado.io'

    const speiRecipient = {
      beneficiary: process.env.SPEI_RECIPIENT_BENEFICIARY ?? '',
      clabe: process.env.SPEI_RECIPIENT_CLABE ?? '',
      rfc: process.env.SPEI_RECIPIENT_RFC ?? '',
      bank: process.env.SPEI_RECIPIENT_BANK ?? '',
    }

    let sent = 0
    for (const days of this.REMINDER_DAYS) {
      // Ventana de 12 h con la tarea cada 6 h: cada pedido cae en DOS corridas, por si una falla. Llega un solo correo porque las dos
      // llevan la misma llave y Resend descarta la repetida por 24 h; el contenido debe ser idéntico (hz:7ec64f51:D11).
      const windowStart = new Date(Date.now() - (days + 0.25) * 24 * 60 * 60 * 1000)
      const windowEnd = new Date(Date.now() - (days - 0.25) * 24 * 60 * 60 * 1000)

      const orders = await prisma.terminalOrder.findMany({
        where: {
          paymentMethod: 'SPEI',
          paymentStatus: 'AWAITING_PROOF',
          createdAt: { gte: windowStart, lt: windowEnd },
        },
        include: { items: true, venue: { select: { slug: true } } },
      })

      for (const order of orders) {
        try {
          const orderDetailUrl = `${baseUrl}/venues/${order.venue.slug}/tpv/orders/${order.id}`
          const daysRemaining = this.SPEI_EXPIRY_DAYS - days
          const salio = await emailService.sendTerminalOrderSpeiReminder({
            order: order as any,
            items: order.items as any,
            daysSinceCreation: days,
            daysRemaining,
            orderDetailUrl,
            speiRecipient,
            idempotencyKey: `recordatorio-spei:${order.id}:${days}`,
          })
          if (salio) sent++
        } catch (err) {
          logger.error('SPEI reminder failed for order', {
            orderId: order.id,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }

    if (sent > 0) logger.info(`📅 Sent ${sent} SPEI reminders`)
    return sent
  }
}

export const tpvOrderExpiryJob = new TpvOrderExpiryJob()
