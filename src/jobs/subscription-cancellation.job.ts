/**
 * Subscription Hard Cancellation Job
 *
 * Runs daily to:
 * 1. Hard-cancel Stripe subscriptions suspended for 14+ days (payment failure)
 * 2. Expire DB-only trials (superadmin-granted trials without Stripe)
 * 3. Return lapsed Plan Básico venues to the Free seat cap (sweepLapsedBasicSeats)
 * 4. Settle every team marked «falta revisar el equipo» (hz:e0fc2249:D3): repeats a trim that failed or waited
 *
 * Dunning Flow (Stripe):
 * - Day 0-7: Grace period (emails + warnings)
 * - Day 7: Soft suspension (access blocked, data kept) — `plan-access-reconciliation`, by date
 * - Day 14: HARD CANCEL (this job), never before 7 days suspended - Cancel subscription in Stripe
 *
 * DB-only Trial Flow:
 * - Superadmin grants trial with X days
 * - endDate set to current date + X days
 * - This job expires features where endDate < now and no Stripe subscription
 */

import { CronJob } from 'cron'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import Stripe from 'stripe'
import { anularLoQueQuedoSinPagar, estadoDeLaSuscripcion } from '../services/stripe.service'
import { subDays } from 'date-fns'
import { DIAS_PARA_CANCELAR } from '@/services/access/ventanaDeAcceso'
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { scheduleJob } from '../observability/jobContext'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { sweepLapsedBasicSeats } from '@/services/launchCampaigns/hybridSeats'
import { nombreDeLaFeatureParaAvisos } from '@/services/billing/nombresDeLosPlanes'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import { sincronizarTierDelNegocio } from '@/services/planesLibres/contratoLocal.service'
import { TIMEOUT_CON_ESPERA_DEL_CANDADO_MS, tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { marcarEquipoPorRevisar, recortarTrasPlanClasico, revisarEquiposPendientes } from '@/services/planesLibres/vigilante.service'

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '')

/** Caso de dinero: la cancelación automática canceló en Stripe una suscripción cuyo pago se recuperó mientras tanto. Llave: la suscripción. */
export const CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO = 'SUBSCRIPTION_CANCELED_AFTER_PAYMENT_RECOVERED'

/**
 * Cancela en Stripe con la última factura expandida. Si la cancelación truena, RELEE: medido en Stripe TEST (19-dic), cuando la
 * respuesta se pierde el SDK reintenta solo el DELETE y, si el primero sí canceló, el segundo contesta 404 «No such subscription».
 * Sin releer, la evidencia del pago recuperado (y su caso de dinero) se perdía. Sólo una relectura que dice «canceled» cuenta como
 * cancelada; si no, el error original sube y la fila queda intacta para la noche siguiente (hz:e5b93316:D1).
 */
async function cancelarOReleer(subscriptionId: string, yaEstabaCancelada: boolean): Promise<Stripe.Subscription> {
  const releer = () => stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] })
  if (yaEstabaCancelada) {
    const releida = await releer()
    if (releida.status !== 'canceled')
      throw new Error(`La suscripción ${subscriptionId} ya no está cancelada en Stripe (${releida.status})`)
    return releida
  }
  try {
    return await stripe.subscriptions.cancel(subscriptionId, {
      prorate: false, // Don't charge for partial period
      expand: ['latest_invoice'], // ola 10: la evidencia de un pago recuperado
    })
  } catch (error) {
    const releida = await releer().catch(relectura => {
      // Codex D1 código r1 #1: no se sabe si se canceló. La fila queda para la noche siguiente; si la dueña pagó en ese momento, este
      // renglón es la pista (huecos-extremadamente-raros.md, 18-dic).
      logger.error('🚨 La cancelación en Stripe dio error y no se pudo releer la suscripción: no se sabe si se canceló', {
        subscriptionId,
        error: error instanceof Error ? error.message : 'Unknown error',
        errorDeLaRelectura: relectura instanceof Error ? relectura.message : 'Unknown error',
      })
      return null
    })
    if (releida?.status === 'canceled') return releida
    throw error
  }
}

/**
 * Ola 10 (Codex b1d r10 #1): la última factura de la suscripción que Stripe acaba de cancelar, si está PAGADA después de la suspensión
 * que el job leyó. La consulta fresca (que tuvo que contestar «no al corriente» para llegar a cancelar) descarta un pago anterior a ella:
 * es un pago que llegó entre la consulta y la cancelación. Se mide contra la suspensión y no contra la hora de la selección para no
 * depender de que el reloj de Stripe y el nuestro coincidan. Es evidencia de Stripe: no depende de la fila local ni del orden de sus avisos.
 */
/** Centavos que Stripe cobró y no ha devuelto con notas de crédito. */
const dineroQueSigueCobrado = (f: Stripe.Invoice) => f.amount_paid - (f.post_payment_credit_notes_amount ?? 0)

function facturaPagadaTrasLaSuspension(cancelada: Stripe.Subscription | undefined, suspendidaDesde: Date | null): Stripe.Invoice | null {
  const factura = cancelada?.latest_invoice
  // Codex D1 r1 #3 y código r1 #3: «paid» sin dinero (una nota de crédito o el saldo la saldaron) o ya devuelto con notas de crédito no
  // es un pago recuperado.
  if (!factura || typeof factura === 'string' || factura.status !== 'paid' || !(dineroQueSigueCobrado(factura) > 0)) return null
  const pagadaEn = factura.status_transitions?.paid_at
  return !pagadaEn || !suspendidaDesde || pagadaEn * 1000 > suspendidaDesde.getTime() ? factura : null
}

export class SubscriptionCancellationJob {
  private job: CronJob | null = null

  constructor() {
    // Run daily at 2:00 AM (low-traffic time)
    this.job = scheduleJob(
      'subscription-cancellation',
      '0 2 * * *', // Every day at 2:00 AM
      this.runAllTasks.bind(this),
      null, // onComplete callback
      false, // Start job immediately
      'America/Mexico_City', // Timezone
    )
  }

  /**
   * Start the subscription cancellation job
   */
  start(): void {
    if (this.job) {
      this.job.start()
      logger.info('🗓️ Subscription Cancellation Job started - runs daily at 2:00 AM')
    }
  }

  /**
   * Stop the job
   */
  stop(): void {
    if (this.job) {
      this.job.stop()
      logger.info('Subscription Cancellation Job stopped')
    }
  }

  /**
   * Manually trigger cancellation check (for testing)
   */
  async runNow(): Promise<void> {
    await this.runAllTasks()
  }

  /**
   * Main orchestrator: Runs all subscription-related cleanup tasks
   */
  private async runAllTasks(): Promise<void> {
    logger.info('🔍 Starting daily subscription tasks...')

    // Task 1: Cancel Stripe subscriptions that exceeded grace period (14+ days)
    await this.cancelExpiredStripeSubscriptions()

    // Task 2: Expire DB-only trials that have passed their end date
    await this.expireDbOnlyTrials()

    // Task 3: a Plan Básico whose paid period ended without renewal goes back to the Free seat cap
    // (its entry read is wrapped in retry inside the sweep, per cron-jobs.md).
    try {
      await sweepLapsedBasicSeats()
    } catch (error) {
      logger.error('❌ Lapsed Plan Básico seat sweep failed', { error })
    }

    // Task 4 (hz:e0fc2249:D3): after Task 2, so a trial expired tonight already reads as Free. Every venue marked «falta revisar el
    // equipo» (the trial expiry and «Desactivar plan» mark it with the plan off) until its team is settled. Never throws per venue.
    try {
      await revisarEquiposPendientes()
    } catch (error) {
      logger.error('❌ Revisión de los equipos pendientes falló', { error })
    }

    logger.info('✅ Daily subscription tasks complete')
  }

  /**
   * Expire DB-only trials (superadmin-granted trials without Stripe)
   * These trials have an endDate but no stripeSubscriptionId
   */
  private async expireDbOnlyTrials(): Promise<void> {
    try {
      logger.info('🔍 Checking for expired DB-only trials...')

      const now = new Date()

      // Find active features where:
      // - endDate has passed
      // - No Stripe subscription (DB-only trial)
      // - Feature is still active
      const expiredTrials = await retry(
        () =>
          prisma.venueFeature.findMany({
            where: {
              active: true,
              endDate: {
                lt: now, // End date has passed
              },
              stripeSubscriptionId: null, // No Stripe subscription = DB-only trial
            },
            include: {
              venue: {
                include: {
                  organization: true,
                },
              },
              feature: true,
            },
          }),
        {
          retries: 2,
          initialDelay: 1500,
          shouldRetry: shouldRetryDbConnectionError,
          context: 'subscription-cancellation.findExpiredTrials',
        },
      )

      if (expiredTrials.length === 0) {
        logger.info('✅ No expired DB-only trials found')
        return
      }

      logger.info(`📋 Found ${expiredTrials.length} expired DB-only trial(s) to deactivate`)

      let successCount = 0
      let errorCount = 0

      for (const venueFeature of expiredTrials) {
        try {
          logger.info(`⏰ Expiring DB-only trial for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`, {
            venueFeatureId: venueFeature.id,
            endDate: venueFeature.endDate,
            daysPastExpiration: Math.floor((now.getTime() - (venueFeature.endDate?.getTime() || 0)) / (1000 * 60 * 60 * 24)),
          })

          // 🔴 Se apaga SÓLO si sigue siendo el trial local vencido que se leyó (R0, Codex 21-sep): si entre
          // la lectura y aquí una compra lo convirtió en pagado, apagarlo por `id` le quitaba el acceso
          // recién comprado y le avisaba «tu prueba terminó».
          const vencida = (reloj: Date) => ({ id: venueFeature.id, stripeSubscriptionId: null, active: true, endDate: { lt: reloj } })
          const cambio = () => {
            logger.warn('Trial local vencido que cambió desde la lectura (¿se compró?): no se toca', {
              venueFeatureId: venueFeature.id,
              venueId: venueFeature.venueId,
            })
          }

          // Codex b1d r5 #1 y r6 #1, #2: en un negocio con contratos nuevos, apagar la prueba clásica cambia el plan que manda. En UNA
          // transacción: los candados del plan (mismo orden que el barrido), un reloj leído DESPUÉS de tomarlos (el job pudo empezar
          // minutos antes y una cortesía empezar mientras tanto), el CAS que la apaga y `Venue.planTier` con ese reloj. Si falla, no se
          // apaga nada y la siguiente pasada lo repite (y el correo sale entonces). Si era un PLAN y sigue mandando un plan local o
          // híbrido, no sale «Tu prueba terminó»: el acceso sigue. Un negocio sólo clásico no cambia en nada.
          if (venueFeature.venue.conContratosNuevos) {
            const esPlan = (PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)
            const apagada = await prisma.$transaction(
              async tx => {
                await tomarCandadosDelPlan(tx, venueFeature.venueId, { esperar: true })
                const reloj = new Date()
                if (!(await tx.venueFeature.updateMany({ where: vencida(reloj), data: { active: false } })).count) return null
                // hz:e0fc2249:D3: con el plan apagado, la marca «falta revisar el equipo», en esta misma transacción.
                if (esPlan) await marcarEquipoPorRevisar(tx, venueFeature.venueId, reloj)
                const manda = await sincronizarTierDelNegocio(tx, venueFeature.venueId, reloj)
                // Ola 15 (Codex b1d r15 #1): si el barrido ya cortó un plan local después del fin de esta prueba, su «Tu negocio pasó a
                // Gratis» ya anunció la misma pérdida (la prueba terminó dentro de la gracia del plan local). Se lee aquí, bajo los mismos
                // candados que el barrido: tras el corte el contrato tiene `endedAt` y el lector ya no lo ve.
                const yaPasoAGratis =
                  esPlan &&
                  !!(await tx.avisoDelPlan.findFirst({
                    // Sólo uno que salió o va a salir (r16 #2): uno FALLIDO o DESCARTADO no anunció nada.
                    where: {
                      venueId: venueFeature.venueId,
                      tipo: 'PASO_A_GRATIS',
                      estado: { in: ['PENDIENTE', 'ENVIADO'] },
                      createdAt: { gte: venueFeature.endDate ?? reloj },
                    },
                    select: { id: true },
                  }))
                return { manda, yaPasoAGratis }
              },
              { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS },
            )
            if (!apagada) {
              cambio()
              continue
            }
            const { manda, yaPasoAGratis } = apagada
            if (esPlan && (manda.fuente === 'LOCAL' || manda.fuente === 'HIBRIDO')) {
              logger.info('Prueba clásica vencida con un plan local o híbrido vivo: sin «Tu prueba terminó»', {
                venueFeatureId: venueFeature.id,
                venueId: venueFeature.venueId,
                manda: manda.fuente,
              })
              successCount++
              continue
            }
            if (yaPasoAGratis) {
              logger.info('Prueba clásica vencida tras un «Tu negocio pasó a Gratis» que ya anunció la pérdida: sin «Tu prueba terminó»', {
                venueFeatureId: venueFeature.id,
                venueId: venueFeature.venueId,
              })
              successCount++
              continue
            }
          } else {
            const esPlan = (PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)
            // hz:e0fc2249:D3: la de un plan, con la marca «falta revisar el equipo» en la misma transacción; las demás, como siempre.
            const apagada = esPlan
              ? await prisma.$transaction(async tx => {
                  if (!(await tx.venueFeature.updateMany({ where: vencida(now), data: { active: false } })).count) return false
                  await marcarEquipoPorRevisar(tx, venueFeature.venueId, now)
                  return true
                })
              : (await prisma.venueFeature.updateMany({ where: vencida(now), data: { active: false } })).count > 0
            if (!apagada) {
              cambio()
              continue
            }
          }

          // hz:e0fc2249:D3: una prueba de PLAN que vence deja al negocio en Gratis: el equipo vuelve a su tope al momento (el recorte de
          // siempre, ya apagada y marcada la fila, fuera de toda transacción). Si falla o espera, el correo sale igual y la marca lo deja
          // a la revisión de abajo (Task 4).
          if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)) {
            await recortarTrasPlanClasico(venueFeature.venueId).catch(error =>
              logger.error('❌ Prueba vencida: no se pudo aplicar el tope de usuarios de Gratis; lo repite la revisión de las 2:00', {
                venueId: venueFeature.venueId,
                error: error instanceof Error ? error.message : 'Unknown error',
              }),
            )
          }

          // Send trial expired email
          try {
            // Resolve recipient (venue.email → owner → org), keeping org email as last-resort fallback.
            const target = await resolvePlanNotificationTarget(venueFeature.venueId)
            const recipient = target.email ?? venueFeature.venue.organization.email

            if (recipient) {
              const emailSent = await emailService.sendTrialExpiredEmail(recipient, {
                venueName: venueFeature.venue.name,
                // B4 Task 2: un plan lleva el nombre del editor; cualquier otra función, su nombre de siempre.
                featureName: await nombreDeLaFeatureParaAvisos(venueFeature.feature),
                expiredAt: venueFeature.endDate || now,
                locale: target.locale,
              })

              if (emailSent) {
                logger.info('✅ Trial expired email sent', {
                  email: recipient,
                  venueId: venueFeature.venueId,
                  featureName: venueFeature.feature.name,
                })
              } else {
                logger.warn('⚠️ Trial expired email failed to send', {
                  email: recipient,
                  venueId: venueFeature.venueId,
                })
              }
            } else {
              logger.warn(`⚠️ No notification recipient for venue ${venueFeature.venueId}; skipping trial expired email`)
            }
          } catch (emailError) {
            // Non-blocking: Log error but continue
            logger.error('❌ Error sending trial expired email', {
              venueFeatureId: venueFeature.id,
              error: emailError instanceof Error ? emailError.message : 'Unknown error',
            })
          }

          successCount++
          logger.info(`✅ Expired DB-only trial for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`)
        } catch (error) {
          errorCount++
          logger.error(`❌ Failed to expire trial for VenueFeature ${venueFeature.id}`, {
            error: error instanceof Error ? error.message : 'Unknown error',
            venueFeatureId: venueFeature.id,
          })
        }
      }

      logger.info(`✅ DB-only trial expiration check complete`, {
        total: expiredTrials.length,
        successful: successCount,
        failed: errorCount,
      })
    } catch (error) {
      logger.error('❌ Error during DB-only trial expiration check', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }

  /**
   * Cancel Stripe subscriptions that exceeded grace period (14+ days suspended)
   */
  private async cancelExpiredStripeSubscriptions(): Promise<void> {
    try {
      logger.info('🔍 Checking for expired Stripe subscriptions...')

      const now = new Date()

      // Find all suspended subscriptions where grace period ended 7+ days ago (14+ days total)
      // gracePeriodEndsAt is set to +7 days on first failure
      // So if gracePeriodEndsAt < now - 7 days, it's been 14+ days total
      const sevenDaysAgo = subDays(now, DIAS_PARA_CANCELAR)

      const expiredSubscriptions = await retry(
        () =>
          prisma.venueFeature.findMany({
            where: {
              suspendedAt: {
                lt: sevenDaysAgo, // Suspended for 7+ days: a late 4th attempt used to suspend and cancel on the same night
              },
              gracePeriodEndsAt: {
                lt: sevenDaysAgo, // Grace period ended more than 7 days ago (14+ days total)
              },
              stripeSubscriptionId: {
                not: null, // Must have Stripe subscription
              },
              active: false, // Must be inactive (suspended)
            },
            include: {
              venue: {
                include: {
                  organization: true,
                },
              },
              feature: true,
            },
          }),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'subscription-cancellation.findExpiredSubs' },
      )

      if (expiredSubscriptions.length === 0) {
        logger.info('✅ No expired subscriptions found')
        return
      }

      logger.info(`📋 Found ${expiredSubscriptions.length} subscription(s) to cancel`)

      let successCount = 0
      let errorCount = 0

      for (const venueFeature of expiredSubscriptions) {
        try {
          logger.info(`🚨 Canceling subscription for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`, {
            venueFeatureId: venueFeature.id,
            subscriptionId: venueFeature.stripeSubscriptionId,
            suspendedAt: venueFeature.suspendedAt,
            gracePeriodEndsAt: venueFeature.gracePeriodEndsAt,
            daysSinceGracePeriodEnd: Math.floor((now.getTime() - (venueFeature.gracePeriodEndsAt?.getTime() || 0)) / (1000 * 60 * 60 * 24)),
          })

          // 🔴 ÚLTIMA COMPROBACIÓN antes de cancelar, y es la que evita el peor escenario de todos:
          // cancelarle la suscripción a un cliente que SÍ está pagando.
          //
          // Llegar aquí sólo significa que nuestro registro dice «suspendido hace 14+ días». Eso
          // puede ser falso: si el webhook de recuperación no pudo consultar a Stripe y agotó sus
          // reintentos, el registro se queda `active:false` aunque el cliente esté al corriente, y
          // cae en esta consulta. Preguntar una vez más cuesta una llamada y evita un daño que no
          // se deshace solo. (6ª auditoría de Codex, 19-sep.)
          let yaEstabaCancelada = false
          let laCanceloElla = false
          if (venueFeature.stripeSubscriptionId) {
            const estadoVigente = await estadoDeLaSuscripcion(venueFeature.stripeSubscriptionId)
            if (estadoVigente === 'active' || estadoVigente === 'trialing') {
              logger.warn('⛔ NO se cancela: la suscripción está al corriente en Stripe pese a figurar suspendida', {
                venueFeatureId: venueFeature.id,
                venueId: venueFeature.venueId,
                subscriptionId: venueFeature.stripeSubscriptionId,
                estadoVigente,
              })
              continue
            }

            // D1 (hz:e5b93316:D1): si Stripe ya la tenía cancelada (una pasada anterior que perdió la respuesta, o Stripe por su
            // cuenta), no se cancela otra vez —contestaría 404 cada noche—: se relee para abrir el caso y limpiar la fila.
            yaEstabaCancelada = estadoVigente === 'canceled'
            const cancelada = await cancelarOReleer(venueFeature.stripeSubscriptionId, yaEstabaCancelada)
            // hz:126035cb:D25: `canceled_at` conserva la hora en que la dueña la canceló; si la cancela este job, es la misma que `ended_at`
            // (medido en Stripe de prueba). Un minuto de margen.
            laCanceloElla = (cancelada?.ended_at ?? 0) - (cancelada?.canceled_at ?? Infinity) > 60

            logger.info(`✅ Stripe subscription canceled: ${venueFeature.stripeSubscriptionId}`, { yaEstabaCancelada })

            // 🔴 El caso de dinero lo decide Stripe (Codex b1d r10 #1), no la fila: su aviso de borrado puede apagarla antes de que la
            // leamos. La fila sólo decide la limpieza (abajo). Un log no basta (regla de dinero): queda un caso en la bandeja, con
            // responsable y plazo, con la suscripción de llave (otra pasada no lo duplica). Si la base falla, se grita y el job sigue.
            const pagada = facturaPagadaTrasLaSuspension(cancelada, venueFeature.suspendedAt)
            if (pagada) {
              const estadoEnStripe = cancelada?.status ?? null
              const pagadaEn = pagada.status_transitions?.paid_at ? new Date(pagada.status_transitions.paid_at * 1000).toISOString() : null
              logger.error('🚨 Se canceló en Stripe una suscripción cuyo pago se recuperó mientras tanto: revisar el cobro', {
                venueFeatureId: venueFeature.id,
                venueId: venueFeature.venueId,
                subscriptionId: venueFeature.stripeSubscriptionId,
                estadoEnStripe,
                facturaId: pagada.id,
                pagadaEn,
              })
              const caso = {
                category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO,
                key: venueFeature.stripeSubscriptionId,
                venueId: venueFeature.venueId,
                amount: new Prisma.Decimal(dineroQueSigueCobrado(pagada)).div(100), // centavos de Stripe → pesos
                expectedState: {
                  subscriptionId: venueFeature.stripeSubscriptionId,
                  venueFeatureId: venueFeature.id,
                  featureCode: venueFeature.feature.code,
                  esperado: 'suscripción activa tras pagar',
                },
                observedState: { estadoEnStripe, facturaId: pagada.id, facturaPagadaEn: pagadaEn, moneda: pagada.currency },
              }
              try {
                // Codex D1 r1 #1: un corte de conexión al abrirlo (las 2:00, cuando arrancan todos los trabajos) se reintenta; la llave
                // del caso hace seguro repetirlo.
                await retry(() => abrirCasos(prisma, [caso]), {
                  retries: 2,
                  initialDelay: 1500,
                  shouldRetry: shouldRetryDbConnectionError,
                  context: 'subscription-cancellation.abrirCaso',
                })
              } catch (error) {
                logger.error('🚨 No se pudo abrir el caso de dinero de la suscripción cancelada con el pago recuperado', {
                  venueFeatureId: venueFeature.id,
                  venueId: venueFeature.venueId,
                  subscriptionId: venueFeature.stripeSubscriptionId,
                  error: error instanceof Error ? error.message : 'Unknown error',
                })
                // D1: la fila se queda suspendida y ligada, sin correo: la noche siguiente Stripe ya la da por cancelada, se relee y
                // el caso se vuelve a intentar (su llave no lo duplica). Limpiarla aquí perdía el caso para siempre.
                errorCount++
                continue
              }
            }

            // Lo que quedó sin pagar se anula: si no, la dueña lo paga después en «Facturas» y no recupera el plan (Codex cobranza r1 #1). Si
            // Stripe no contesta, la fila se queda ligada y la noche siguiente se repite.
            try {
              await anularLoQueQuedoSinPagar(venueFeature.stripeSubscriptionId)
            } catch (error) {
              logger.error(
                '🚨 No se pudo anular la factura pendiente de la suscripción cancelada: la fila se queda para la noche siguiente',
                {
                  venueFeatureId: venueFeature.id,
                  venueId: venueFeature.venueId,
                  subscriptionId: venueFeature.stripeSubscriptionId,
                  error: error instanceof Error ? error.message : 'Unknown error',
                },
              )
              errorCount++
              continue
            }

            // hz:e0fc2249:D2: el tope de usuarios de Gratis, con el mismo ajuste que el aviso de borrado de Stripe. Ese aviso llega
            // segundos después y ya no encuentra la fila (abajo se limpia su vínculo), así que lo aplica el job, ANTES de limpiar: si
            // falla, la fila se queda ligada y la noche siguiente se repite (Stripe ya la da por cancelada). No hace nada si otro plan
            // cubre al negocio o el equipo cabe, y es repetible. Import dinámico: el servicio de webhooks importa este job.
            if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)) {
              const subscriptionId = venueFeature.stripeSubscriptionId
              const { runSeatReconciliation } = await import('@/services/stripe.webhook.service')
              try {
                await retry(() => runSeatReconciliation(venueFeature.venueId, subscriptionId), {
                  retries: 2,
                  initialDelay: 1500,
                  shouldRetry: shouldRetryDbConnectionError,
                  context: 'subscription-cancellation.topeDeUsuarios',
                })
              } catch (error) {
                logger.error(
                  '🚨 No se pudo aplicar el tope de usuarios de Gratis tras cancelar el plan: la fila se queda para la noche siguiente',
                  {
                    venueFeatureId: venueFeature.id,
                    venueId: venueFeature.venueId,
                    subscriptionId,
                    error: error instanceof Error ? error.message : 'Unknown error',
                  },
                )
                errorCount++
                continue
              }
            }
          }

          // 🔴 El vínculo se limpia SÓLO si la fila sigue en la suspensión que se leyó: misma suscripción (R0, Codex 21-sep: por `id` a
          // secas borraba el de una recompra ligada entre la cancelación y esta escritura) y misma marca de suspensión (Codex b1d r9 #2:
          // si el pago se recuperó mientras tanto, la fila ya está activa y apagarla le quitaba el acceso a quien pagó). En un negocio con
          // contratos nuevos, la fila de su plan se limpia con los candados del plan y recalcula su tier (`escribirElClasico`).
          const sigueSuspendida = {
            id: venueFeature.id,
            stripeSubscriptionId: venueFeature.stripeSubscriptionId,
            active: false,
            suspendedAt: venueFeature.suspendedAt,
          }
          const conMarca =
            venueFeature.venue.conContratosNuevos && (PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)
              ? venueFeature.venueId
              : null
          const limpiar = (db: Pick<Prisma.TransactionClient, 'venueFeature'>) =>
            db.venueFeature.updateMany({
              where: sigueSuspendida,
              data: {
                active: false, // Keep inactive
                stripeSubscriptionId: null, // Clear subscription
                stripeSubscriptionItemId: null, // Clear subscription item
                // Keep suspendedAt and gracePeriodEndsAt for historical tracking
              },
            })
          const { count: limpiadas } = conMarca
            ? await (await import('@/services/superadmin/subscription.service')).escribirElClasico(conMarca, limpiar)
            : await limpiar(prisma)
          if (limpiadas === 0) {
            // La fila ya no es la suspensión que se leyó (una recompra, un pago recuperado o el aviso de borrado de Stripe): no se toca.
            // Si fue un pago recuperado, su caso ya lo abrió la evidencia de Stripe (arriba).
            logger.warn('🚨 La fila cambió desde la lectura (¿recompra o pago recuperado?): NO se toca la fila', {
              venueFeatureId: venueFeature.id,
              venueId: venueFeature.venueId,
              canceledSubscriptionId: venueFeature.stripeSubscriptionId,
            })
            // Ni el correo de «tu suscripción se canceló»: el negocio acaba de recomprar o de pagar (Codex, ronda 3; b1d r9 #2).
            continue
          }

          if (yaEstabaCancelada || laCanceloElla) {
            // Ya estaba cancelada antes de esta pasada: el correo no sale atrasado (pudo cancelarse hace semanas). Y a quien la canceló no se
            // le dice «cancelada… debido a problemas de pago»: su correo de cancelación ya le dio la fecha (hz:126035cb:D25).
            logger.info('✅ Fila limpiada de una suscripción que ya estaba cancelada, por Stripe o por la dueña; sin correo', {
              venueFeatureId: venueFeature.id,
              venueId: venueFeature.venueId,
            })
            successCount++
            continue
          }

          // Send cancellation email
          try {
            // Resolve recipient (venue.email → owner → org), keeping org email as last-resort fallback.
            const target = await resolvePlanNotificationTarget(venueFeature.venueId)
            const recipient = target.email ?? venueFeature.venue.organization.email

            if (recipient) {
              const emailSent = await emailService.sendSubscriptionCanceledEmail(recipient, {
                venueName: venueFeature.venue.name,
                // B4 Task 2: un plan lleva el nombre del editor; cualquier otra función, su nombre de siempre.
                featureName: await nombreDeLaFeatureParaAvisos(venueFeature.feature),
                canceledAt: now,
                suspendedAt: venueFeature.suspendedAt || now,
                locale: target.locale,
              })

              if (emailSent) {
                logger.info('✅ Subscription canceled email sent', {
                  email: recipient,
                  venueId: venueFeature.venueId,
                  featureName: venueFeature.feature.name,
                })
              } else {
                logger.warn('⚠️ Subscription canceled email failed to send', {
                  email: recipient,
                  venueId: venueFeature.venueId,
                })
              }
            } else {
              logger.warn(`⚠️ No notification recipient for venue ${venueFeature.venueId}; skipping subscription canceled email`)
            }
          } catch (emailError) {
            // Non-blocking: Log error but continue cancellation process
            logger.error('❌ Error sending subscription canceled email', {
              venueFeatureId: venueFeature.id,
              error: emailError instanceof Error ? emailError.message : 'Unknown error',
            })
          }

          successCount++

          logger.info(`✅ Hard canceled subscription for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`)
        } catch (error) {
          errorCount++
          logger.error(`❌ Failed to cancel subscription for VenueFeature ${venueFeature.id}`, {
            error: error instanceof Error ? error.message : 'Unknown error',
            venueFeatureId: venueFeature.id,
            subscriptionId: venueFeature.stripeSubscriptionId,
          })
        }
      }

      logger.info(`✅ Stripe subscription cancellation check complete`, {
        total: expiredSubscriptions.length,
        successful: successCount,
        failed: errorCount,
      })
    } catch (error) {
      logger.error('❌ Error during Stripe subscription cancellation check', {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }

  /**
   * Get job status info
   */
  getJobStatus(): {
    isRunning: boolean
    cronPattern: string
    description: string
  } {
    return {
      isRunning: !!this.job,
      cronPattern: '0 2 * * *',
      description: 'Runs daily at 2:00 AM to: 1) Cancel Stripe subscriptions suspended 14+ days, 2) Expire DB-only trials',
    }
  }
}

// Export singleton instance
export const subscriptionCancellationJob = new SubscriptionCancellationJob()
