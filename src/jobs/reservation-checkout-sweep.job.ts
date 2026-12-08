/**
 * hz:ea4f509b:D7 — Barrido de las citas por pagar (`ReservationCheckout` ESPERANDO_PAGO), cada 5 min. La cita con anticipo en línea
 * nace cuando Stripe confirma el pago; si el aviso de Stripe se perdió y la clienta no volvió a su liga, aquí se rescata. Y se cierran
 * las abandonadas para soltar su horario:
 *  (a) con liga y creadas hace ≥ 2 min, sin importar si la liga sigue vigente, la menos consultada primero (se sella la consulta
 *      aunque Stripe falle): pagada → la cita nace; vencida → VENCIDA con ESA liga; abierta con la liga ya vencida → se vence en
 *      Stripe (la cierra la siguiente vuelta o su aviso); sin respuesta → la siguiente vuelta.
 *  (b) sin liga y con más de 5 min (la clienta nunca recibió una): VENCIDA sólo si sigue sin liga (A1), sin llamar a Stripe.
 * Una vuelta a la vez: con 50 lecturas de hasta 10 s, una vuelta puede durar más que el intervalo.
 * El barrido de cada hora (`reservation-deposit-reconciliation`) sigue con las reservas PENDING del flujo de antes.
 */
import { CronJob } from 'cron'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { scheduleJob } from '@/observability/jobContext'
import { conNegocio } from '@/services/demo/candadoDemo'
import { crearCitaPagada, leerPagoDeLaCita } from '@/services/reservation/citaPagada.service'
import { vencerCitaPorPagar, vencerLaLiga } from '@/services/reservation/citaPorPagar.service'

const MIN = 60_000
const POR_VUELTA = 50
const PLAZO_DE_STRIPE_MS = 10_000
const reintento = (context: string) => ({ retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context })

export class ReservationCheckoutSweepJob {
  private job: CronJob | null = null
  private corriendo = false

  constructor() {
    this.job = scheduleJob('reservation-checkout-sweep', '*/5 * * * *', this.vuelta.bind(this), null, false, 'America/Mexico_City')
  }

  start(): void {
    this.job?.start()
    logger.info('🕒 Barrido de citas por pagar iniciado - cada 5 min')
  }

  stop(): void {
    this.job?.stop()
    logger.info('🕒 Barrido de citas por pagar detenido')
  }

  private async vuelta(): Promise<void> {
    try {
      const { creadas, vencidas } = await this.barrer()
      if (creadas || vencidas) logger.info(`🕒 [CITAS POR PAGAR] Barrido: ${creadas} creada(s), ${vencidas} vencida(s)`)
    } catch (error) {
      logger.error('❌ [CITAS POR PAGAR] Falló el barrido', error)
    }
  }

  async barrer(ahora: Date = new Date()): Promise<{ creadas: number; vencidas: number }> {
    if (this.corriendo) return { creadas: 0, vencidas: 0 }
    this.corriendo = true
    try {
      const a = await this.conLiga(ahora)
      const vencidasSinLiga = await this.sinLiga(ahora)
      return { creadas: a.creadas, vencidas: a.vencidas + vencidasSinLiga }
    } finally {
      this.corriendo = false
    }
  }

  /** (a) Las que tienen liga: una lectura de Stripe cada una, la misma que usan el aviso y el GET (A3). */
  private async conLiga(ahora: Date): Promise<{ creadas: number; vencidas: number }> {
    const filas = await retry(
      () =>
        prisma.reservationCheckout.findMany({
          where: { status: 'ESPERANDO_PAGO', checkoutSessionId: { not: null }, createdAt: { lte: new Date(ahora.getTime() - 2 * MIN) } },
          orderBy: [{ lastStripeCheckAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
          take: POR_VUELTA,
          select: { id: true, venueId: true, checkoutSessionId: true, ecommerceMerchantId: true, expiresAt: true },
        }),
      reintento('reservation-checkout-sweep.conLiga'),
    )
    let creadas = 0
    let vencidas = 0
    for (const fila of filas) {
      try {
        // Con el negocio de la fila en el contexto: el log lo nombra y el candado demo frena sus avisos (capa 2).
        const desenlace = await conNegocio(fila.venueId, () => this.resolverConLiga(fila, ahora))
        if (desenlace === 'CREADA') creadas++
        if (desenlace === 'VENCIDA') vencidas++
      } catch (error) {
        logger.error('❌ [CITAS POR PAGAR] No se pudo resolver una cita por pagar en el barrido', {
          venueId: fila.venueId,
          checkoutId: fila.id,
          err: (error as Error)?.message,
        })
      }
    }
    return { creadas, vencidas }
  }

  /** Una cita por pagar con liga: sella la consulta, lee Stripe una vez y decide. Devuelve qué cambió (o nada). */
  private async resolverConLiga(
    fila: { id: string; venueId: string; checkoutSessionId: string | null; ecommerceMerchantId: string; expiresAt: Date },
    ahora: Date,
  ): Promise<'CREADA' | 'VENCIDA' | null> {
    const sesion = fila.checkoutSessionId!
    // Se sella antes de preguntar: si Stripe falla, la siguiente vuelta empieza por otra.
    await prisma.reservationCheckout.updateMany({
      where: { id: fila.id, venueId: fila.venueId, status: 'ESPERANDO_PAGO' },
      data: { lastStripeCheckAt: new Date() },
    })
    const lectura = await leerPagoDeLaCita(fila.id, PLAZO_DE_STRIPE_MS)
    if (lectura === 'SIN_RESPUESTA') return null
    if (lectura === 'VENCIDA') return (await vencerCitaPorPagar(fila.id, { checkoutSessionId: sesion })) ? 'VENCIDA' : null
    if (lectura === 'ABIERTA') {
      // Stripe tarda en vencer una liga que ya pasó su hora: se le pide; la cierra su aviso o la siguiente vuelta.
      if (fila.expiresAt.getTime() <= ahora.getTime()) await vencerLaLiga(fila, sesion)
      return null
    }
    const { desenlace } = await crearCitaPagada(fila.id, lectura)
    return desenlace === 'YA_RESUELTA' ? null : 'CREADA'
  }

  /** (b) Las que nunca tuvieron liga: nadie tiene a dónde pagar. Nunca se llama a Stripe aquí. */
  private async sinLiga(ahora: Date): Promise<number> {
    const filas = await retry(
      () =>
        prisma.reservationCheckout.findMany({
          where: { status: 'ESPERANDO_PAGO', checkoutSessionId: null, createdAt: { lte: new Date(ahora.getTime() - 5 * MIN) } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: POR_VUELTA,
          select: { id: true, venueId: true },
        }),
      reintento('reservation-checkout-sweep.sinLiga'),
    )
    let vencidas = 0
    for (const fila of filas) {
      try {
        // A1: si la liga se instaló entre la selección y esta escritura, no se vence.
        if (await vencerCitaPorPagar(fila.id, { checkoutSessionId: null })) vencidas++
      } catch (error) {
        logger.error('❌ [CITAS POR PAGAR] No se pudo vencer una cita por pagar sin liga', {
          venueId: fila.venueId,
          checkoutId: fila.id,
          err: (error as Error)?.message,
        })
      }
    }
    return vencidas
  }
}

export const reservationCheckoutSweepJob = new ReservationCheckoutSweepJob()
