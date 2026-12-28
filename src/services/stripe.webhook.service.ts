import { handleHybridStripeEvent } from './launchCampaigns/hybridLifecycle.service'
import { cicloDeLaFactura } from './launchCampaigns/cicloDeLaFactura'
import { daAcceso, type FilaConVentana } from './access/ventanaDeAcceso'
import { programarCierreDelAltaPorAviso } from './onboarding/altaPorAvisoDeStripe'
/**
 * Stripe Webhook Event Handlers
 *
 * Handles Stripe webhook events to keep database in sync with subscription status
 */

import Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import logger from '@/config/logger'
import { billingPageUrl } from '@/utils/dashboardLinks'
import { zonaValida } from '@/utils/datetime'
import emailService, { marcaLegible } from './email.service'
import { resolvePlanNotificationTarget } from './access/planNotification.service'
import { createNotification } from './dashboard/notification.dashboard.service'
import { logAction } from './dashboard/activity-log.service'
import { NotificationType, NotificationChannel, NotificationPriority, StaffRole, Prisma } from '@prisma/client'
import {
  handlePaymentFailure,
  fulfillPlanCheckout,
  estadoDeLaSuscripcion,
  suscripcionVigente,
  suscripcionVendeElPlan,
  entregarSuscripcionDePlan,
  retirarPerfilDeStripe,
  stripe,
  type FulfillPlanCheckoutResult,
} from './stripe.service'
import { montoDelSiguienteCobro, noHabraCobro } from './billing/siguienteCobro'
import { avisoDeLaPruebaSinTarjeta, LECTURA_ACOTADA, sinConQueCobrarla, type TarjetaVisible } from './billing/tarjetaQueCobraria'
import { modalidadDePrueba } from './billing/modalidadDePrueba'
import { nombreDeLaFeatureParaAvisos, nombresDeLosPlanes } from './billing/nombresDeLosPlanes'
import { avisarPlanTerminado, ofertaDelBasico } from './billing/avisosDelBasico'
import { PAID_PLAN_TIER_CODES } from './access/basePlan.service'
import { cobroEnCursoSiVencio, TIMEOUT_CON_ESPERA_DEL_CANDADO_MS, tomarCandadosDelPlan } from './planesLibres/planQueManda'
import { cambioDeEntradaSinTraslado } from './access/versionDeEntrada'
import socketManager from '../communication/sockets'
import { tokenBudgetService } from './dashboard/token-budget.service'
import { OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { fulfillPurchase as fulfillCreditPackPurchase } from './dashboard/creditPack.public.service'
import { executeSeatReconciliation } from './dashboard/seatReconciliation.service'
import { abrirCasos } from './moneyCases/abrirCasos'
import { CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO } from '@/jobs/subscription-cancellation.job'

// A purchase in one of these will never deliver (nor settle the team). REQUIRES_REVIEW is not one: the sweep keeps retrying
// it, so it can still deliver and settle with the checkout choice.
const HYBRID_DELIVERY_STOPPED = ['CANCELLED', 'EXPIRED']

/**
 * Enforce the Free seat cap for a venue AFTER its paid base plan has ended (VenueFeature
 * deactivated): honours the owner's "who stays" selection and deactivates whoever else doesn't
 * fit (see executeSeatReconciliation). A no-op when the venue is still unlimited or the team
 * fits, and idempotent. A failure PROPAGATES: the event stays FAILED and the
 * stripe-webhook-reconciliation cron replays it (the handler is idempotent). Swallowing it left
 * the venue over the cap with nobody retrying (Codex, 28-sep).
 * The 2:00 cancellation job also calls it (hz:e0fc2249:D2): it clears the row's subscription link, so the deletion webhook that arrives
 * seconds later no longer finds the row and would skip this.
 */
export async function runSeatReconciliation(venueId: string, subscriptionId: string): Promise<void> {
  // A hybrid purchase replacing this subscription settles the team after its own delivery commits, with the real outcome
  // (another paid plan, or Free with the choice made at checkout). Reconciling here could land in the gap before the new
  // plan is saved, or apply Shopify's order instead of that choice (spec §4.3). A purchase that will not deliver lets the
  // cap run now; that stays reversible, since a delivery that later lands on a paid plan reactivates those seats.
  // ponytail: looked up by step without an index on it; the table holds a handful of rows per purchase.
  const replacement = await prisma.hybridBillingOperation.findFirst({
    where: { step: `REPLACE:${subscriptionId}`, purchase: { venueId } },
    orderBy: { createdAt: 'desc' },
    select: { purchaseId: true, purchase: { select: { status: true } } },
  })
  if (replacement) {
    const context = { venueId, subscriptionId, purchaseId: replacement.purchaseId, purchaseStatus: replacement.purchase.status }
    if (!HYBRID_DELIVERY_STOPPED.includes(replacement.purchase.status)) {
      logger.warn('🪑 Webhook: seat cap left to the hybrid delivery replacing this subscription', context)
      return
    }
    logger.warn('🪑 Webhook: the hybrid purchase replacing this subscription will not deliver; enforcing the seat cap now', context)
  }
  try {
    const deactivated = await executeSeatReconciliation(venueId)
    if (deactivated > 0) {
      logger.info('🪑 Webhook: enforced the Free seat cap on the paid→Free transition', {
        venueId,
        deactivated,
      })
    }
  } catch (error) {
    logger.error('🪑 Webhook: seat cap enforcement failed; the event stays FAILED for the cron to replay', {
      venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    throw error
  }
}

/**
 * Handle subscription updated event
 * Triggered when subscription status changes (trial → active, active → canceled, etc.)
 *
 * @param subscription - Stripe Subscription object
 */
/**
 * ¿Procede activar (o reactivar) este registro, según el estado VIGENTE en Stripe?
 *
 * Tres casos, y cada uno exige algo distinto:
 *
 * | Estado del registro            | Qué hace falta                                          |
 * |--------------------------------|---------------------------------------------------------|
 * | activo y sano                  | nada que decidir: no se consulta                        |
 * | suspendido por impago          | **`active`**: `trialing` es acceso sin pago y no salda  |
 * |                                | una deuda; aceptarlo además borraba el fin de la prueba |
 * | inactivo (alta, o CANCELADO)   | `active` o `trialing`                                   |
 *
 * 🔴 El atajo NO puede ser `if (!suspendedAt) return true`: una cancelación deja `active:false` con
 * `suspendedAt: null`, y una factura antigua reactivaba el registro sin consultar nada.
 * (6ª auditoría de Codex, reproducido.)
 *
 * Si Stripe no contesta, se PROPAGA: la fila queda `FAILED` y el cron
 * `stripe-webhook-reconciliation` la reprocesa (Stripe NO reintenta: el controlador devuelve 200 a
 * propósito). Nadie decide a ciegas.
 *
 * Nota: la suspensión ADMINISTRATIVA (`Venue.status = ADMIN_SUSPENDED`) se resuelve antes, en el
 * guard de `OPERATIONAL_VENUE_STATUSES`.
 */
function veredictoDeActivacion(venueFeature: { active: boolean; suspendedAt: Date | null }, estado: Stripe.Subscription.Status): boolean {
  // Con una suspensión puesta, levantarla exige `active`: un trial no salda una deuda.
  if (venueFeature.suspendedAt) return estado === 'active'
  return estado === 'active' || estado === 'trialing'
}

/**
 * 🔴 Quien YA consultó el estado vigente NO debe llamar a esta función: debe llamar a
 * `veredictoDeActivacion` con ESA respuesta. Dos `retrieve` en el mismo manejador son dos fotos
 * distintas de Stripe, y entre ellas el estado puede cambiar: el guard autorizaría con una y la
 * rama escribiría con la otra. Reproducido por Codex en la 9ª auditoría (19-sep): primera consulta
 * `trialing`, segunda `active`, registro suspendido ⇒ el guard deja pasar, corre la rama de trial y
 * el registro queda `active:true` CON `suspendedAt` — pagando sin acceso, que es el defecto que la
 * 4ª auditoría ya había cerrado. Y al revés: primera `active`, segunda `trialing`, registro
 * inactivo ⇒ le borra el vencimiento.
 */
async function procedeActivar(
  venueFeature: { active: boolean; suspendedAt: Date | null },
  subscriptionId: string,
): Promise<{ procede: boolean; estado?: Stripe.Subscription.Status }> {
  // 🔴 Codex D6 r2 #3: sin atajo para la fila activa. Desde D4 + D6 también se repara una fila activa con gracia de
  // cobranza o con la prueba vencida, y una factura VIEJA pagada fuera de orden con la suscripción todavía `past_due`
  // borraba la deuda sin preguntar. Se pregunta siempre.
  const estado = await estadoDeLaSuscripcion(subscriptionId)
  return { procede: veredictoDeActivacion(venueFeature, estado), estado }
}

/**
 * ¿Hay que reparar este registro?
 *
 * 🔴 NO es `!active`. Un registro `active: true` CON `suspendedAt` puesto está bloqueado igual
 * (`basePlan.service.ts:91`) y ningún job lo rescata: winback y cancelación buscan `active: false`.
 * Preguntar sólo por `active` dejaba al negocio pagando sin acceso, para siempre.
 * (Cuarta auditoría de Codex, 19-sep.)
 */
function necesitaReactivacion(venueFeature: FilaConVentana): boolean {
  // 🔴 D4 + D6 (5-nov-2026): también una fila ACTIVA que la regla única niega (la prueba venció y el aviso de la
  // renovación no llegó) o que trae una gracia de cobranza: un pago la deja al corriente. Sin esto quedaban la gracia y
  // la prueba vencida, y el negocio perdía el plan aunque ya hubiera pagado.
  return !venueFeature.active || venueFeature.suspendedAt != null || venueFeature.gracePeriodEndsAt != null || !daAcceso(venueFeature)
}

/**
 * Escritura CAS del registro del plan dentro de `subscription.updated`.
 *
 * 🔴 Entre leer el registro, consultar Stripe y escribir cabe OTRO webhook — una suspensión de
 * cobranza, una cancelación ya procesada — y una escritura condicionada sólo por `id` la pisaba
 * (Codex, 19-sep: reproducido en las dos direcciones). Condicionando por `active` y `suspendedAt`,
 * si alguien los cambió no se pisa nada: se lanza, el evento queda `FAILED` y el cron
 * `stripe-webhook-reconciliation` lo reprocesa leyendo el estado fresco.
 */
async function escribirPlanConCas(
  venueFeature: FilaDelClasico & { id: string; updatedAt: Date },
  data: Record<string, unknown>,
  contexto: { subscriptionId: string; venueId: string },
): Promise<void> {
  await escribirElClasico(venueConMarca(venueFeature), async db => {
    const { count } = await db.venueFeature.updateMany({
      where: { id: venueFeature.id, updatedAt: venueFeature.updatedAt },
      data,
    })
    if (count === 0) {
      logger.warn('🚨 Webhook: el registro del plan cambió mientras consultábamos Stripe — se reintentará', contexto)
      throw new Error(`subscription.updated: el registro del plan de ${contexto.venueId} cambió bajo nosotros; se reintentará`)
    }
  })
}

const esFilaDePlan = (venueFeature: { feature: { code: string } }) =>
  (PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)

/** La fila de un plan clásico, con lo que hace falta para saber si su negocio tiene contratos nuevos. */
type FilaDelClasico = { venueId: string; feature: { code: string }; venue?: { conContratosNuevos?: boolean } | null }

/** Ola 8b: el negocio si tiene contratos nuevos y la fila es de un plan (su escritura mueve `planTier`); si no, `null`. */
const venueConMarca = (fila: FilaDelClasico): string | null =>
  fila.venue?.conContratosNuevos === true && esFilaDePlan(fila) ? fila.venueId : null

/**
 * Ola 8b: escribe la fila del plan clásico; con la marca, bajo los candados del plan y con el tier recalculado (`escribirElClasico`).
 * Sin la marca, la misma escritura de hoy, sin cargar nada más.
 */
async function escribirElClasico<T>(
  venueId: string | null,
  escribir: (db: Pick<Prisma.TransactionClient, 'venueFeature'>) => Promise<T>,
): Promise<T> {
  if (!venueId) return escribir(prisma)
  // Import perezoso: sólo el camino con la marca carga la transacción de los candados.
  return (await import('./superadmin/subscription.service')).escribirElClasico(venueId, escribir)
}

/**
 * Un plan que se acaba de conceder avisa a la pantalla. 🔴 SÓLO con un plan concedido de verdad (11ª auditoría). Ya no prende
 * a quien el tope Gratis apagó: eso lo decide la dueña con «Volver a activarlas» en Equipo (hz:4f44541a:D13, rumbo B).
 */
async function avisarPlanConcedido(result: FulfillPlanCheckoutResult | null): Promise<boolean> {
  if (!result) return false
  if (socketManager.getServer()) {
    socketManager.broadcastToVenue(result.venueId, 'subscription.activated' as any, {
      featureId: result.featureId,
      featureCode: result.featureCode,
      subscriptionId: result.subscriptionId,
      status: 'active',
      endDate: result.endDate,
      timestamp: new Date(),
    })
    logger.info('📡 Socket event emitted: subscription.activated', { venueId: result.venueId, featureCode: result.featureCode })
  }
  return true
}

/**
 * 🔴 V5-A paso 6 (Codex, pasos 2-5, P1-3): la fila de un PLAN la encontramos por el vínculo, pero si la suscripción ya
 * vende OTRO plan (o algo que no reconocemos), esa fila no la respalda. Reactivarla aquí deshacía lo que la entrega había
 * decidido — p. ej. retirar PREMIUM porque PRO ya lo ocupa otra obligación viva —. Ese caso lo decide la entrega, que ve
 * las dos filas bajo el candado del negocio.
 */
async function entregaDecidePorElPlan(venueId: string, subscriptionId: string, detectedBy: string, fechaDelAviso?: Date): Promise<boolean> {
  logger.warn('⚠️ Webhook: la suscripción ya no vende el plan de su fila — decide la entrega', { venueId, subscriptionId, detectedBy })
  return avisarPlanConcedido(
    await entregarSuscripcionDePlan({ venueId, subscriptionId, detectedBy, ...(fechaDelAviso ? { fechaDelAviso } : {}) }),
  )
}

/** Task 9: el `created` del aviso de Stripe (segundos), o nada si no lo trae. */
const fechaDelEvento = (event: Stripe.Event): Date | undefined =>
  typeof event.created === 'number' && Number.isFinite(event.created) ? new Date(event.created * 1000) : undefined

/** Task 9: el tier de una fila de plan (`undefined` = función suelta). */
const TIER_DE_LA_FILA: Record<string, 'PRO' | 'PREMIUM' | undefined> = { PLAN_PRO: 'PRO', PLAN_PREMIUM: 'PREMIUM' }

/**
 * @returns `true` si dejó el plan/función CONCEDIDO (el barrido de acceso sólo cuenta —y audita— una recuperación real).
 */
export async function handleSubscriptionUpdated(subscription: Stripe.Subscription, fechaDelAviso?: Date): Promise<boolean> {
  const subscriptionId = subscription.id
  const status = subscription.status
  const trialEnd = subscription.trial_end ? new Date(subscription.trial_end * 1000) : null
  const currentPeriodEnd = subscriptionPeriod(subscription).end

  logger.info('📥 Webhook: Subscription updated', {
    subscriptionId,
    status,
    trialEnd,
    currentPeriodEnd,
  })

  // Find VenueFeature by subscription ID
  const venueFeature = await prisma.venueFeature.findFirst({
    where: { stripeSubscriptionId: subscriptionId },
    include: { feature: true, venue: true },
  })

  if (!venueFeature) {
    // 🔴 Codex C11: una suscripción en CONFLICTO no quedó ligada a ninguna fila. Cuando operaciones la corrige en Stripe,
    // este aviso es lo único que llega: sin esto el negocio seguiría sin el acceso que paga. Decide la entrega.
    const conflicto = await prisma.billingObligationConflict.findUnique({
      where: { subscriptionId },
      select: { venueId: true, status: true },
    })
    if (conflicto?.status === 'PENDING') {
      // El mismo candado que el camino de siempre (abajo): un negocio suspendido o cerrado no recibe activaciones.
      const venue = await prisma.venue.findUnique({ where: { id: conflicto.venueId }, select: { status: true } })
      if (venue && OPERATIONAL_VENUE_STATUSES.includes(venue.status))
        return entregaDecidePorElPlan(conflicto.venueId, subscriptionId, 'customer.subscription.updated', fechaDelAviso)
      logger.warn('⚠️ Webhook: conflicto pendiente de un negocio no operativo — no se entrega', {
        subscriptionId,
        venueStatus: venue?.status,
      })
      return false
    }
    logger.warn('⚠️ Webhook: Subscription not found in database', { subscriptionId })
    return false
  }

  // Security Enhancement: Skip activation for non-operational venues
  // Venues that are SUSPENDED, ADMIN_SUSPENDED, or CLOSED should not receive feature activations
  if (!OPERATIONAL_VENUE_STATUSES.includes(venueFeature.venue.status)) {
    logger.warn('⚠️ Webhook: Ignoring subscription update for non-operational venue', {
      subscriptionId,
      venueId: venueFeature.venueId,
      venueStatus: venueFeature.venue.status,
      status,
    })
    return false
  }

  // 🔴 TODO lo que sigue —qué rama se toma Y qué se escribe— sale del estado VIGENTE, no del
  // evento. El `status` y el `trial_end` que trae el aviso son una foto que puede estar vencida, y
  // Stripe no ordena las entregas. Cubrir sólo algunas ramas dejaba huecos reproducidos en las
  // auditorías 7ª y 8ª (Codex, 19-sep):
  //   · cancelado + aviso atrasado `trialing` ⇒ REACTIVABA sin consultar;
  //   · Stripe `active` + aviso atrasado `unpaid` o `incomplete` ⇒ DESACTIVABA a quien paga;
  //   · suspendido + `trialing` ⇒ `active:true` con `suspendedAt` puesto (bloqueado y fuera del cron);
  //   · aviso atrasado `trialing` sobre un plan ya pagado ⇒ le reponía un vencimiento YA PASADO;
  //   · aviso `active` con la suscripción hoy en `trialing` ⇒ le borraba el vencimiento.
  const vigente = await suscripcionVigente(subscriptionId)
  const statusVigente = vigente.status
  if (statusVigente !== status) {
    logger.warn('⚠️ Webhook: subscription.updated llega con un status vencido; manda el vigente', {
      subscriptionId,
      statusDelEvento: status,
      statusVigente,
      venueId: venueFeature.venueId,
    })
  }

  // Una fila de PLAN sólo se reactiva aquí si la suscripción vende HOY ese mismo plan (misma foto: `vigente`).
  if (
    (statusVigente === 'active' || statusVigente === 'trialing') &&
    esFilaDePlan(venueFeature) &&
    !(await suscripcionVendeElPlan(vigente, venueFeature.feature.code))
  ) {
    return entregaDecidePorElPlan(venueFeature.venueId, subscriptionId, 'customer.subscription.updated', fechaDelAviso)
  }

  // 🔴 Planes editables F2 (Task 9, Codex r4 A): «mismo vínculo» también decide la versión de entrada en CADA aviso. La fila sigue
  // ligada y la suscripción vende su mismo plan: si la metadata (misma foto) es de ese plan y trae otra versión, hubo una reentrada
  // cuyos avisos llegaron fuera de orden. Renovar, recuperar un impago o reactivar no la tocan.
  const tierDeLaFila = TIER_DE_LA_FILA[venueFeature.feature.code]
  const cambioDeEntrada = tierDeLaFila
    ? cambioDeEntradaSinTraslado(tierDeLaFila, venueFeature.planOfferVersionNumber ?? null, vigente.metadata)
    : {}
  const ctx = { subscriptionId, venueId: venueFeature.venueId }
  const escribirSoloLaEntrada = async () => {
    if ('planOfferVersionNumber' in cambioDeEntrada) await escribirPlanConCas(venueFeature, cambioDeEntrada, ctx)
  }

  // 🔴 El guard decide con la MISMA respuesta que usa el switch de abajo (`vigente`), nunca con una
  // segunda consulta: ver el comentario de `procedeActivar`.
  if ((statusVigente === 'active' || statusVigente === 'trialing') && !veredictoDeActivacion(venueFeature, statusVigente)) {
    logger.warn('⚠️ Webhook: subscription.updated sin estar al corriente; la suspensión se mantiene', {
      subscriptionId,
      venueId: venueFeature.venueId,
      suspendedAt: venueFeature.suspendedAt,
    })
    await escribirSoloLaEntrada()
    return false
  }

  // Update VenueFeature based on subscription status
  switch (statusVigente) {
    case 'active':
      // Trial ended, subscription is now active (paid)
      await escribirPlanConCas(
        venueFeature,
        {
          active: true,
          endDate: null, // null = paid subscription (no expiration)
          // 🔴 `status: 'active'` de Stripe afirma que el dinero está al corriente, así que suelta
          // también el candado de suspensión. Sin esto, una recuperación que sólo emite este evento
          // (y no `invoice.payment_succeeded`) deja al negocio pagando sin acceso, porque el
          // resolver trata `suspendedAt` como candado duro — `basePlan.service.ts:91`.
          // (Segunda auditoría de Codex, 18-sep.)
          suspendedAt: null,
          paymentFailureCount: 0,
          gracePeriodEndsAt: null,
          ...cambioDeEntrada,
        },
        ctx,
      )
      logger.info('✅ Webhook: Feature activated (trial → paid)', {
        venueId: venueFeature.venueId,
        featureCode: venueFeature.feature.code,
        subscriptionId,
      })

      // 🔔 Emit socket event for real-time UI update
      if (socketManager.getServer()) {
        socketManager.broadcastToVenue(venueFeature.venueId, 'subscription.activated' as any, {
          featureId: venueFeature.featureId,
          featureCode: venueFeature.feature.code,
          subscriptionId,
          status: 'active',
          endDate: null,
          timestamp: new Date(),
        })
        logger.info('📡 Socket event emitted: subscription.activated', {
          venueId: venueFeature.venueId,
          featureCode: venueFeature.feature.code,
        })
      }

      // 🪑 Free→Paid RE-UPGRADE brings nobody back by itself: the owner does, with «Volver a activarlas» in Equipo
      // (hz:4f44541a:D13, rumbo B).
      return true

    case 'trialing':
      // Still in trial period
      await escribirPlanConCas(
        venueFeature,
        {
          active: true,
          endDate: vigente.trialEnd,
          ...cambioDeEntrada,
        },
        ctx,
      )
      logger.info('✅ Webhook: Feature in trial', {
        venueId: venueFeature.venueId,
        featureCode: venueFeature.feature.code,
        trialEnd: vigente.trialEnd,
      })
      return true

    case 'past_due':
      // Payment failed, but subscription still active
      logger.warn('⚠️ Webhook: Payment past due', {
        venueId: venueFeature.venueId,
        featureCode: venueFeature.feature.code,
        subscriptionId,
      })
      // Don't deactivate yet - Stripe will retry payment
      await escribirSoloLaEntrada()
      break

    case 'canceled':
    case 'unpaid':
      // Subscription canceled or payment failed multiple times
      await escribirPlanConCas(
        venueFeature,
        {
          active: false,
        },
        { subscriptionId, venueId: venueFeature.venueId },
      )
      logger.info('❌ Webhook: Feature deactivated (subscription canceled/unpaid)', {
        venueId: venueFeature.venueId,
        featureCode: venueFeature.feature.code,
        subscriptionId,
        status: statusVigente,
      })

      // 🔔 Emit socket event for real-time UI update
      if (socketManager.getServer()) {
        socketManager.broadcastToVenue(venueFeature.venueId, 'subscription.deactivated' as any, {
          featureId: venueFeature.featureId,
          featureCode: venueFeature.feature.code,
          subscriptionId,
          status: statusVigente,
          timestamp: new Date(),
        })
        logger.info('📡 Socket event emitted: subscription.deactivated', {
          venueId: venueFeature.venueId,
          featureCode: venueFeature.feature.code,
        })
      }

      // 🪑 Paid→Free transition: the base plan just ended (cancel-at-period-end reached, or
      // unpaid). Enforce the Free seat cap now (the owner's selection first, then Shopify's order).
      if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)) {
        await runSeatReconciliation(venueFeature.venueId, subscriptionId)
      }
      break

    case 'incomplete':
    case 'incomplete_expired':
      // Subscription creation failed
      await escribirPlanConCas(
        venueFeature,
        {
          active: false,
        },
        { subscriptionId, venueId: venueFeature.venueId },
      )
      logger.warn('⚠️ Webhook: Subscription incomplete/expired', {
        venueId: venueFeature.venueId,
        featureCode: venueFeature.feature.code,
        subscriptionId,
        status: statusVigente,
      })
      break

    default:
      logger.info('ℹ️ Webhook: Unhandled subscription status', { status: statusVigente, statusDelEvento: status, subscriptionId })
      await escribirSoloLaEntrada()
  }
  return false
}

/**
 * Handle subscription deleted event
 * Triggered when subscription is permanently deleted
 *
 * @param subscription - Stripe Subscription object
 */
export async function handleSubscriptionDeleted(subscription: Stripe.Subscription) {
  const subscriptionId = subscription.id

  logger.info('📥 Webhook: Subscription deleted', { subscriptionId })

  // Resolve the affected VenueFeature(s) up front so we know which venue dropped to Free and
  // whether it was a base-plan tier (so we only run seat reconciliation for the base plan).
  const affected = await prisma.venueFeature.findMany({
    where: { stripeSubscriptionId: subscriptionId },
    select: { id: true, venueId: true, feature: { select: { code: true } }, venue: { select: { conContratosNuevos: true } } },
  })

  // Deactivate VenueFeature. Ola 8b: el vínculo es único (a lo sumo una fila); si es el plan de un negocio con contratos nuevos, bajo
  // los candados y con su tier recalculado.
  const conMarca = affected.map(venueConMarca).find(v => v !== null) ?? null
  const result = await escribirElClasico(conMarca, db =>
    db.venueFeature.updateMany({
      where: { stripeSubscriptionId: subscriptionId },
      data: { active: false },
    }),
  )

  logger.info('❌ Webhook: Feature deactivated (subscription deleted)', {
    subscriptionId,
    affectedRecords: result.count,
  })

  // 🪑 Paid→Free transition: a deleted base-plan subscription may leave the venue on Free —
  // enforce the seat cap (a no-op when another paid plan still covers the venue).
  const baseplanVenueIds = new Set(
    affected.filter(a => (PAID_PLAN_TIER_CODES as readonly string[]).includes(a.feature.code)).map(a => a.venueId),
  )
  for (const venueId of baseplanVenueIds) {
    await runSeatReconciliation(venueId, subscriptionId)
  }

  // Plan Básico (17-nov): «Tu prueba terminó» / «Tu Pro terminó» si terminó SIN cobro. Después de lo de arriba (si la
  // reconciliación lanza, el evento se repite y entonces avisa); una sola vez por el sello; nunca lanza.
  if (baseplanVenueIds.size > 0) await avisarPlanTerminado(subscription)

  // hz:e0fc2249:D1 (Codex r1 #2 y r2 #1): el otro orden. La DUEÑA pagó una factura de la suscripción ya terminada y ese aviso se procesó
  // ANTES que este borrado, con la fila todavía «sana» (no tenía por qué consultar a Stripe). Se revisan aquí sus facturas pagadas; cada
  // una pagada después de terminar abre su caso (mismas llaves: no duplica). Sin ninguna factura no hay nada pagado. Va al final: si Stripe
  // o la base fallan, el aviso se repite entero (lo de arriba es repetible).
  if (subscription.latest_invoice && subscription.ended_at) {
    const terminada = subscription.ended_at
    const fila = affected[0] ? { id: affected[0].id, venueId: affected[0].venueId, featureCode: affected[0].feature.code } : null
    // Todas las páginas (Codex r3 #1): una factura vieja pendiente puede quedar detrás de 100 pagadas. Son las de UNA suscripción
    // (una por mes), y sólo al borrarla.
    for await (const factura of stripe.invoices.list({ subscription: subscriptionId, status: 'paid', limit: 100 })) {
      const pagadaEn = factura.status_transitions?.paid_at
      if (dineroQueSigueCobrado(factura) > 0 && !(pagadaEn && pagadaEn < terminada))
        await casoSiPagoTrasTerminar(factura, subscriptionId, fila)
    }
  }
}

/**
 * The subscription id of an invoice, in BOTH shapes Stripe sends.
 *
 * Since API 2025-03-31.basil the Invoice no longer carries `subscription`: it lives in
 * `parent.subscription_details.subscription`. A webhook payload follows its ENDPOINT's version, and the
 * plans endpoint has `api_version: null` (it follows the account default, 2020-03-02 on 19-oct-2026), so
 * one «Upgrade API version» click in Stripe would drop the old field and both invoice handlers would skip
 * every plan invoice in silence. The old field is read first, the new one second.
 */
function invoiceSubscriptionId(invoice: Stripe.Invoice): string | null {
  const sub = (invoice as any).subscription ?? invoice.parent?.subscription_details?.subscription
  return (typeof sub === 'string' ? sub : sub?.id) || null
}

/**
 * Planes editables B2, Task 5: la metadata de la suscripción que trae la factura (la foto que Stripe sacó al finalizarla), en
 * las DOS formas y sin otra llamada. Desde basil vive en `parent.subscription_details.metadata`; en 2020-03-02 —la versión
 * que sigue el endpoint de planes, igual que `invoiceSubscriptionId`— en `subscription_details.metadata`. Sin ninguna, `null`.
 */
function invoiceSubscriptionMetadata(invoice: Stripe.Invoice): Record<string, string> | null {
  const vieja = (invoice as unknown as { subscription_details?: { metadata?: Record<string, string> | null } | null }).subscription_details
  return invoice.parent?.subscription_details?.metadata ?? vieja?.metadata ?? null
}

/**
 * hz:e0fc2249:D1: la cancelación automática (2:00) cancela en Stripe la suscripción con su factura ABIERTA y limpia el vínculo de la fila,
 * y Stripe deja pagar esa factura después de cancelar (https://docs.stripe.com/billing/subscriptions/cancel). Lo mismo si la canceló
 * otro camino. Si la dueña la paga, ningún aviso le devuelve el plan: queda un caso en la bandeja (regla de dinero: registrado, no un log).
 * El estado se lee fresco en Stripe. Sólo si terminó ANTES del pago: un aviso viejo, repetido o fuera de orden de una factura pagada
 * mientras seguía viva no es este caso. Las compras híbridas llevan sus propios casos. Llave: la de la suscripción para su ÚLTIMA factura,
 * la misma que usa la cancelación automática (que sólo registra esa): no se duplica; una factura anterior lleva `suscripción:factura`, así
 * no le gana la llave al caso del job (Codex r1 #3 y r2 #2). Un error de Stripe o de la base se propaga: el aviso queda FAILED y lo
 * repite el cron.
 */
async function casoSiPagoTrasTerminar(
  invoice: Stripe.Invoice,
  subscriptionId: string,
  fila: { id: string; venueId: string; featureCode: string } | null,
) {
  if (!(dineroQueSigueCobrado(invoice) > 0)) return false
  const vigente = await suscripcionVigente(subscriptionId)
  const pagadaEn = invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000) : null
  if (vigente.status !== 'canceled' || vigente.metadata?.hybridPurchaseId) return false
  // Sin alguna de las dos fechas (Stripe siempre las da en este estado) se registra: un caso de más se cierra «Explicado»; uno de menos se pierde.
  if (pagadaEn && vigente.terminadaEn && pagadaEn < vigente.terminadaEn) return false

  const cliente = typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer?.id ?? null)
  const venueId = fila?.venueId ?? (await negocioDeLaSuscripcion(vigente.metadata?.venueId, cliente))
  logger.error('🚨 Pagaron la factura de una suscripción ya terminada: el negocio no recupera el plan, caso en la bandeja', {
    subscriptionId,
    invoiceId: invoice.id,
    venueId,
    amountPaid: dineroQueSigueCobrado(invoice) / 100,
  })
  const caso = (key: string) => ({
    category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO,
    key,
    venueId,
    amount: new Prisma.Decimal(dineroQueSigueCobrado(invoice)).div(100), // centavos de Stripe → pesos
    expectedState: {
      subscriptionId,
      venueFeatureId: fila?.id ?? null,
      featureCode: fila?.featureCode ?? vigente.metadata?.featureCode ?? null,
      esperado: 'suscripción activa tras pagar',
    },
    observedState: {
      estadoEnStripe: vigente.status,
      facturaId: invoice.id,
      facturaPagadaEn: pagadaEn?.toISOString() ?? null,
      terminadaEn: vigente.terminadaEn?.toISOString() ?? null,
      moneda: invoice.currency,
      clienteStripe: cliente,
      origen: 'aviso de factura pagada',
    },
  })
  const anterior = vigente.ultimaFactura && invoice.id !== vigente.ultimaFactura
  await abrirCasos(prisma, [caso(anterior ? `${subscriptionId}:${invoice.id}` : subscriptionId)])
  return true
}

/** Centavos que Stripe cobró y no ha devuelto con notas de crédito (igual que el caso de la cancelación automática, hz:e5b93316:D1). */
const dineroQueSigueCobrado = (f: Stripe.Invoice) => f.amount_paid - (f.post_payment_credit_notes_amount ?? 0)

/**
 * El negocio de una suscripción sin fila: su metadata `venueId` (la ponemos al crearla; misma regla que `entregarSuscripcionDePlan`) si ese
 * negocio existe; si no, el cliente de Stripe, vigente o ya retirado. Sin ninguno, `null`: el caso se abre sin negocio.
 */
async function negocioDeLaSuscripcion(venueDeLaMetadata: string | undefined, cliente: string | null): Promise<string | null> {
  if (venueDeLaMetadata && (await prisma.venue.findUnique({ where: { id: venueDeLaMetadata }, select: { id: true } })))
    return venueDeLaMetadata
  if (!cliente) return null
  const vigente = await prisma.venue.findUnique({ where: { stripeCustomerId: cliente }, select: { id: true } })
  if (vigente) return vigente.id
  const retirado = await prisma.venue.findFirst({ where: { stripeCustomerIdsAnteriores: { has: cliente } }, select: { id: true } })
  return retirado?.id ?? null
}

/**
 * Handle invoice payment succeeded event
 * Triggered when subscription payment OR token purchase payment is successful
 *
 * @param invoice - Stripe Invoice object
 */
export async function handleInvoicePaymentSucceeded(invoice: Stripe.Invoice, fechaDelAviso?: Date) {
  const metadata = invoice.metadata
  const amountPaid = invoice.amount_paid / 100 // Convert cents to dollars
  const currency = invoice.currency.toUpperCase()

  logger.info('📥 Webhook: Invoice payment succeeded', {
    invoiceId: invoice.id,
    amountPaid,
    currency,
    metadataType: metadata?.type,
  })

  // Check if this is a token purchase invoice
  if (metadata?.type === 'chatbot_tokens_purchase') {
    logger.info('📥 Webhook: Token purchase invoice payment succeeded', {
      invoiceId: invoice.id,
      venueId: metadata.venueId,
      tokenAmount: metadata.tokenAmount,
    })

    try {
      await tokenBudgetService.completeInvoicePurchase(invoice.id, {
        invoicePdfUrl: invoice.invoice_pdf || undefined,
        hostedInvoiceUrl: invoice.hosted_invoice_url || undefined,
      })

      logger.info('✅ Webhook: Token purchase completed via invoice', {
        invoiceId: invoice.id,
        venueId: metadata.venueId,
        tokenAmount: metadata.tokenAmount,
        hasInvoicePdf: !!invoice.invoice_pdf,
      })

      // Emit socket event for real-time UI update
      if (metadata.venueId && socketManager.getServer()) {
        socketManager.broadcastToVenue(metadata.venueId, 'tokens.purchased' as any, {
          invoiceId: invoice.id,
          tokenAmount: parseInt(metadata.tokenAmount || '0'),
          invoicePdfUrl: invoice.invoice_pdf,
          timestamp: new Date(),
        })
      }
    } catch (error) {
      logger.error('❌ Webhook: Failed to complete token purchase via invoice', {
        invoiceId: invoice.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      throw error
    }
    return
  }

  // Handle subscription invoices (original logic)
  const subscriptionIdStr = invoiceSubscriptionId(invoice)

  if (!subscriptionIdStr) {
    logger.info('ℹ️ Webhook: Invoice has no subscription and is not a token purchase, skipping', { invoiceId: invoice.id })
    return
  }

  // 🔴 H0 (28-oct): la PRIMERA factura pagada del alta termina el alta si el navegador no lo hizo (autorizó con su banco y
  // cerró, o pagó y cerró antes de «Entrar»). Va ANTES de las salidas tempranas de abajo (plan sin fila de acceso o ya
  // activo): es justo el caso del alta. Sólo programa; la garantía es el barrido `altas-a-medio-pago`.
  // B2 Task 5 (b2-r1 #1): con la metadata de la suscripción que trae la factura (sin otra llamada, en sus dos formas), para el
  // alta cuyo id nunca se guardó.
  if (invoice.billing_reason === 'subscription_create')
    programarCierreDelAltaPorAviso(subscriptionIdStr, invoiceSubscriptionMetadata(invoice))

  // ✅ FIX BUG #7: Retry with backoff if VenueFeature not yet created
  // Race condition: Webhook can fire before sync code creates VenueFeature
  let venueFeature = await prisma.venueFeature.findFirst({
    where: { stripeSubscriptionId: subscriptionIdStr },
    include: { feature: true, venue: { select: { status: true, conContratosNuevos: true } } },
  })

  if (!venueFeature) {
    // Wait 2 seconds and retry once - VenueFeature might be being created
    logger.info('⏳ Webhook: VenueFeature not found, retrying in 2s...', { subscriptionId: subscriptionIdStr, invoiceId: invoice.id })
    await new Promise(resolve => setTimeout(resolve, 2000))

    venueFeature = await prisma.venueFeature.findFirst({
      where: { stripeSubscriptionId: subscriptionIdStr },
      include: { feature: true, venue: { select: { status: true, conContratosNuevos: true } } },
    })

    if (!venueFeature) {
      // hz:e0fc2249:D1: sin fila puede ser que la cancelación automática ya la limpió y la dueña pagó la factura abierta después.
      if (invoice.amount_paid > 0 && (await casoSiPagoTrasTerminar(invoice, subscriptionIdStr, null))) return
      // Still not found after retry - log warning and return
      // The sync code's immediate activation should handle this
      logger.warn('⚠️ Webhook: VenueFeature still not found after retry', { subscriptionId: subscriptionIdStr, invoiceId: invoice.id })
      return
    }

    logger.info('✅ Webhook: VenueFeature found on retry', { subscriptionId: subscriptionIdStr, venueId: venueFeature.venueId })
  }

  const filaDelCaso = { id: venueFeature.id, venueId: venueFeature.venueId, featureCode: venueFeature.feature.code }

  // Security Enhancement: Skip activation for non-operational venues
  if (!OPERATIONAL_VENUE_STATUSES.includes(venueFeature.venue.status)) {
    logger.warn('⚠️ Webhook: Ignoring invoice payment for non-operational venue', {
      invoiceId: invoice.id,
      venueId: venueFeature.venueId,
      venueStatus: venueFeature.venue.status,
    })
    // hz:e0fc2249:D1 (Codex r1 #1): un negocio que ya no opera tampoco pierde el registro si pagaron tras terminar la suscripción.
    if (invoice.amount_paid > 0) await casoSiPagoTrasTerminar(invoice, subscriptionIdStr, filaDelCaso)
    return
  }

  if (!necesitaReactivacion(venueFeature)) {
    // Feature already active - this is expected when immediate payment activation
    // happened in createTrialSubscriptions() before webhook arrived
    logger.info('ℹ️ Webhook: Invoice paid but feature already active (immediate activation worked)', {
      venueId: venueFeature.venueId,
      featureCode: venueFeature.feature.code,
      subscriptionId: subscriptionIdStr,
    })
    return
  }

  // 🔴 Con una suspensión puesta, la levanta el ESTADO VIGENTE en Stripe, no este evento. Y si no
  // procede, no se escribe NADA: dejar `active: true` con `suspendedAt` puesto crea un registro
  // contradictorio que el resolver niega y que ningún job rescata. (Auditorías 4ª y 5ª, 19-sep.)
  // Una fila de PLAN necesita además saber QUÉ vende la suscripción: estado y plan salen de la MISMA consulta.
  let veredicto: { procede: boolean; estado?: Stripe.Subscription.Status }
  let otroPlan = false
  // El vencimiento de la MISMA foto (sólo se conoce en las filas de plan, que consultan `suscripcionVigente`).
  let trialEndVigente: Date | null | undefined
  if (esFilaDePlan(venueFeature)) {
    const vigente = await suscripcionVigente(subscriptionIdStr)
    trialEndVigente = vigente.trialEnd
    veredicto = { procede: veredictoDeActivacion(venueFeature, vigente.status), estado: vigente.status }
    otroPlan = veredicto.procede && !(await suscripcionVendeElPlan(vigente, venueFeature.feature.code))
  } else {
    veredicto = await procedeActivar(venueFeature, subscriptionIdStr)
  }
  if (!veredicto.procede) {
    logger.warn('⚠️ Webhook: la suscripción NO está al corriente en Stripe; la suspensión se mantiene', {
      invoiceId: invoice.id,
      venueId: venueFeature.venueId,
      suspendedAt: venueFeature.suspendedAt,
    })
    // hz:e0fc2249:D1: la fila sigue ligada (el aviso llegó antes de la limpieza, o la canceló otro camino): no se reactiva, pero se registra.
    if (veredicto.estado === 'canceled' && invoice.amount_paid > 0) await casoSiPagoTrasTerminar(invoice, subscriptionIdStr, filaDelCaso)
    return
  }
  if (otroPlan) {
    await entregaDecidePorElPlan(venueFeature.venueId, subscriptionIdStr, 'invoice.payment_succeeded', fechaDelAviso)
    return
  }

  // Ensure feature is active
  // This handles three cases:
  // 1. First-time activation (trialPeriodDays=0, created with active=false)
  // 2. Reactivation after payment failure suspension
  // 3. Registro ACTIVO pero con `suspendedAt` puesto: bloqueado y sin rescate automático
  {
    // 🔴 CAS igual que en `subscription.updated`: entre leer el registro, consultar Stripe y
    // escribir cabe una cancelación, y escribir sólo por `id` la pisaba devolviendo el acceso
    // (Codex, 19-sep).
    await escribirPlanConCas(
      venueFeature,
      // 🔴 `active: true` NO basta para devolver el acceso. El resolver trata `suspendedAt` como
      // candado duro —`basePlan.service.ts:91`: `if (!vf.active || vf.suspendedAt) return false`—,
      // así que dejarlo puesto significa que el negocio paga, Stripe cobra, este webhook escribe
      // «Feature activated after successful payment»… y el producto le sigue negando el acceso,
      // sin que nada lo denuncie. (Auditoría de Codex, 18-sep, hallazgo #11.)
      //
      // `paymentFailureCount` vuelve a cero por lo mismo: si se queda en 3, el siguiente tropiezo
      // de cobro suspende de inmediato en vez de darle su periodo de gracia otra vez.
      // 🔴 `endDate: null` significa «pagado, sin vencimiento». Reservarlo para `active`: en
      // `trialing` borrarlo convertía una prueba gratuita en acceso permanente.
      // (7ª auditoría de Codex, 19-sep.)
      {
        active: true,
        // En `trialing`, el vencimiento es el que Stripe dice HOY: conservar el local dejaba una prueba extendida vencida
        // (y el barrido ya no la ve) o una sin fecha (Codex C14). Sin fecha de Stripe se conserva la local: un trial nunca
        // queda «sin vencimiento» (7ª auditoría).
        ...(veredicto.estado === 'trialing' ? (trialEndVigente ? { endDate: trialEndVigente } : {}) : { endDate: null }),
        suspendedAt: null,
        paymentFailureCount: 0,
        gracePeriodEndsAt: null,
      },
      { subscriptionId: subscriptionIdStr, venueId: venueFeature.venueId },
    )
    logger.info('✅ Webhook: Feature activated after successful payment', {
      venueId: venueFeature.venueId,
      featureCode: venueFeature.feature.code,
      amountPaid,
    })
  }
}

/**
 * Send payment failed in-app notifications to venue owners and admins
 * Called by handleInvoicePaymentFailed
 *
 * NOTE: Email notifications are sent by handlePaymentFailure() in stripe.service.ts
 * to avoid duplicate emails and ensure consistent Stripe billing portal URLs
 *
 * @param venueId - Venue ID
 * @param venueName - Venue name
 * @param featureName - Feature name
 * @param attemptCount - Payment attempt count (1-3)
 * @param amountDue - Amount due in cents
 * @param currency - Currency code (usd, mxn, etc.)
 * @param last4 - Last 4 digits of card (optional)
 */
async function sendPaymentFailedNotifications(
  venueId: string,
  venueName: string,
  featureName: string,
  attemptCount: number,
  amountDue: number,
  currency: string,
  last4?: string,
): Promise<void> {
  try {
    // 1. Query venue staff with OWNER and ADMIN roles
    const staffMembers = await prisma.staffVenue.findMany({
      where: {
        venueId,
        // Sólo quien sigue activo en la sucursal y con la cuenta activa: a quien se dio de baja no se le avisa (hz:e67a0fbc:D1).
        active: true,
        staff: { active: true },
        role: { in: [StaffRole.OWNER, StaffRole.ADMIN] },
      },
      include: {
        staff: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })

    if (staffMembers.length === 0) {
      logger.warn('⚠️ No OWNER/ADMIN staff found for venue', { venueId })
      return
    }

    logger.info(`🔔 Creating in-app notifications for ${staffMembers.length} staff members`, { venueId, attemptCount })

    // 2. Get venue slug for billing URL
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { slug: true },
    })

    // 3. Generate billing portal URL for in-app notification (using venue-slug)
    const billingPortalUrl = billingPageUrl(venue?.slug)

    // 3. Send in-app notifications to each staff member
    for (const staffVenue of staffMembers) {
      const { staff } = staffVenue

      try {
        // Determine notification priority based on attempt count
        const priority =
          attemptCount >= 3 ? NotificationPriority.URGENT : attemptCount >= 2 ? NotificationPriority.HIGH : NotificationPriority.NORMAL

        // Build message with card details if available
        const cardInfo = last4 ? ` terminada en ${last4}` : ''
        const urgencyMessage =
          attemptCount >= 3
            ? '\n\n⚠️ ÚLTIMO INTENTO: Tu suscripción será cancelada si no actualizas tu método de pago.'
            : attemptCount >= 2
              ? '\n\nSi no actualizas, perderás acceso a esta función.'
              : ''

        // Create in-app notification with actionUrl and actionLabel
        await createNotification({
          recipientId: staff.id,
          venueId,
          type: NotificationType.PAYMENT_FAILED,
          title: `🚨 Pago rechazado - ${featureName}`,
          message: `Tu tarjeta${cardInfo} fue rechazada.\n\nPor favor usa un método de pago diferente para mantener tu suscripción activa.\n\n(Intento ${attemptCount} de 3)${urgencyMessage}`,
          actionUrl: billingPortalUrl, // ✅ Frontend will redirect here on click
          actionLabel: 'Actualizar método de pago', // ✅ Button text
          metadata: {
            featureName,
            attemptCount,
            amountDue,
            currency,
            last4,
            billingPortalUrl,
          },
          channels: [NotificationChannel.IN_APP],
          priority,
        })

        logger.info('✅ In-app notification created', { userId: staff.id, venueId, attemptCount })
      } catch (notificationError) {
        // Log but don't throw - notifications should not block webhook success
        logger.error('❌ Failed to create in-app notification for staff member', {
          staffId: staff.id,
          email: staff.email,
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
        })
      }
    }

    logger.info('✅ In-app notifications created successfully', { venueId, staffCount: staffMembers.length, attemptCount })
  } catch (error) {
    // Log but don't throw - notifications should not block webhook success
    logger.error('❌ Failed to send in-app notifications', {
      venueId,
      attemptCount,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

/**
 * Handle invoice payment failed event
 * Triggered when subscription payment OR token purchase payment fails
 *
 * @param invoice - Stripe Invoice object
 */
export async function handleInvoicePaymentFailed(invoice: Stripe.Invoice) {
  const metadata = invoice.metadata
  const attemptCount = invoice.attempt_count || 1
  const amountDue = invoice.amount_due
  const currency = invoice.currency

  logger.warn('📥 Webhook: Invoice payment failed', {
    invoiceId: invoice.id,
    attemptCount,
    amountDue,
    currency,
    metadataType: metadata?.type,
  })

  // Check if this is a token purchase invoice
  if (metadata?.type === 'chatbot_tokens_purchase') {
    logger.warn('⚠️ Webhook: Token purchase invoice payment failed', {
      invoiceId: invoice.id,
      venueId: metadata.venueId,
      tokenAmount: metadata.tokenAmount,
    })

    try {
      await tokenBudgetService.failInvoicePurchase(invoice.id)

      // Notify venue about failed payment
      if (metadata.venueId && socketManager.getServer()) {
        socketManager.broadcastToVenue(metadata.venueId, 'tokens.purchase_failed' as any, {
          invoiceId: invoice.id,
          tokenAmount: parseInt(metadata.tokenAmount || '0'),
          failureMessage: 'Payment failed',
          timestamp: new Date(),
        })
      }
    } catch (error) {
      logger.error('❌ Webhook: Failed to mark token purchase invoice as failed', {
        invoiceId: invoice.id,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      throw error
    }
    return
  }

  // Handle subscription invoices (original logic)
  const subscriptionIdStr = invoiceSubscriptionId(invoice)

  if (!subscriptionIdStr) {
    logger.info('ℹ️ Webhook: Invoice has no subscription and is not a token purchase, skipping', { invoiceId: invoice.id })
    return
  }

  const venueFeature = await prisma.venueFeature.findFirst({
    where: { stripeSubscriptionId: subscriptionIdStr },
    include: { feature: true, venue: true },
  })

  if (!venueFeature) {
    logger.warn('⚠️ Webhook: Subscription not found for failed invoice', { subscriptionId: subscriptionIdStr })
    return
  }

  logger.warn('⚠️ Webhook: Payment failed for feature', {
    venueId: venueFeature.venueId,
    featureCode: venueFeature.feature.code,
    attemptCount,
    maxAttempts: 3,
  })

  // Get payment method details from Stripe (if available)
  let last4: string | undefined
  try {
    if (invoice.default_payment_method) {
      const paymentMethodId =
        typeof invoice.default_payment_method === 'string' ? invoice.default_payment_method : invoice.default_payment_method.id
      const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY)
      const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId)
      last4 = paymentMethod.card?.last4
    }
  } catch {
    logger.warn('⚠️ Could not retrieve payment method details', { invoiceId: invoice.id })
  }

  // Send notifications to venue owners and admins. Como el correo (`handlePaymentFailure`): después del primero, sólo si conserva el plan.
  if (attemptCount === 1 || daAcceso(venueFeature)) {
    await sendPaymentFailedNotifications(
      venueFeature.venueId,
      venueFeature.venue.name,
      await nombreDeLaFeatureParaAvisos(venueFeature.feature),
      attemptCount,
      amountDue,
      currency,
      last4,
    )
  }

  // Handle payment failure with dunning management
  // This will update failure tracking, set grace periods, and handle suspension
  await handlePaymentFailure(subscriptionIdStr, attemptCount, {
    invoiceId: invoice.id,
    amountDue,
    currency,
    last4,
  })
}

/**
 * Send trial ending notifications (email + in-app) to venue owners and admins
 * Called by handleSubscriptionTrialWillEnd
 *
 * @param venueId - Venue ID
 * @param venueName - Venue name
 * @param featureName - Feature name
 * @param trialEndDate - Trial end date
 */
async function sendTrialEndingNotifications(venueId: string, venueName: string, featureName: string, trialEndDate: Date): Promise<void> {
  try {
    // 1. Query venue staff with OWNER and ADMIN roles
    const staffMembers = await prisma.staffVenue.findMany({
      where: {
        venueId,
        // Sólo quien sigue activo en la sucursal y con la cuenta activa: a quien se dio de baja no se le avisa (hz:e67a0fbc:D1).
        active: true,
        staff: { active: true },
        role: { in: [StaffRole.OWNER, StaffRole.ADMIN] },
      },
      include: {
        staff: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })

    if (staffMembers.length === 0) {
      // Sin OWNER/ADMIN activos no hay campana que avisar, pero el negocio sí recibe su correo (Codex r3 #1): antes le llegaba
      // por la ficha de quien se dio de baja.
      logger.warn('⚠️ No OWNER/ADMIN staff found for venue', { venueId })
      const soloNegocio = await resolvePlanNotificationTarget(venueId)
      if (soloNegocio.email) {
        const venueSinEquipo = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } })
        await emailService.sendTrialEndingEmail(soloNegocio.email, {
          venueName,
          featureName,
          trialEndDate,
          billingPortalUrl: billingPageUrl(venueSinEquipo?.slug),
          locale: soloNegocio.locale,
        })
      }
      return
    }

    logger.info(`📧 Sending trial ending notifications to ${staffMembers.length} staff members`, { venueId })

    // 2. Venue slug for the billing page link
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { slug: true },
    })

    // 3. hz:025bca09:D1: el correo lleva a «Plan y facturación», que pide los permisos de facturación, y el aviso del panel ya no guarda
    // liga de Stripe. Antes era una sesión del portal: ponía la tarjeta sin pasar por ellos y caduca a los 5 minutos si no se abre.
    const billingPortalUrl = billingPageUrl(venue?.slug)

    // Resolve the preferred email recipient + locale once for this venue.
    // In-app notifications still go to each OWNER/ADMIN; the email itself prefers the
    // resolved recipient (venue.email → owner → org), falling back to the staff email.
    const target = await resolvePlanNotificationTarget(venueId)

    // Buzones que ya recibieron el correo: antes el del negocio lo recibía una vez por cada OWNER/ADMIN (hz:e67a0fbc:D1). Sólo se
    // anota tras un envío bueno, así que si uno falla la siguiente persona lo reintenta, como antes.
    const buzonesConCorreo = new Set<string>()

    // 4. Send notifications to each staff member
    for (const staffVenue of staffMembers) {
      const { staff } = staffVenue

      try {
        // 4a. Create in-app notification
        await createNotification({
          recipientId: staff.id,
          venueId,
          type: NotificationType.SUBSCRIPTION_TRIAL_ENDING,
          title: `⏰ Prueba gratuita terminando pronto`,
          message: `Tu prueba gratuita de ${featureName} termina el ${trialEndDate.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })}. Actualiza tu método de pago para continuar usando esta función.`,
          // Sin botón, como antes (Codex r3 #2): «Plan y facturación» pide ver suscripciones y este aviso le llega a cada ADMIN por su
          // puesto; un ADMIN que sólo administra tarjetas vería «Acceso denegado».
          metadata: {
            featureName,
            trialEndDate: trialEndDate.toISOString(),
            billingPortalUrl, // la llave se conserva; desde D1 lleva al panel, no a Stripe
          },
          channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
          priority: NotificationPriority.HIGH,
        })

        logger.info('✅ In-app notification created', { userId: staff.id, venueId })

        // 4b. Send email notification with Stripe billing portal URL.
        // Prefer the resolved recipient; fall back to this staff member's email.
        const recipient = target.email ?? staff.email
        if (buzonesConCorreo.has(recipient.toLowerCase())) continue
        const emailSent = await emailService.sendTrialEndingEmail(recipient, {
          venueName,
          featureName,
          trialEndDate,
          billingPortalUrl,
          locale: target.locale,
        })

        if (emailSent) {
          buzonesConCorreo.add(recipient.toLowerCase())
          logger.info('✅ Email sent successfully', { email: staff.email, venueId })
        } else {
          logger.warn('⚠️ Email failed to send', { email: staff.email, venueId })
        }
      } catch (notificationError) {
        // Log but don't throw - notifications should not block webhook success
        logger.error('❌ Failed to send notification to staff member', {
          staffId: staff.id,
          email: staff.email,
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
        })
      }
    }

    logger.info('✅ Trial ending notifications sent successfully', { venueId, staffCount: staffMembers.length })
  } catch (error) {
    // Log but don't throw - notifications should not block webhook success
    logger.error('❌ Failed to send trial ending notifications', {
      venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

/**
 * B2 Task 9: no se pudo leer qué tarjeta cobrará Stripe en una prueba sin tarjeta. Sale del `try` que se traga los errores de los
 * avisos, como un `retrieve` fallido: el evento queda FAILED y la conciliación lo repite (nunca se dice «sin tarjeta» por una
 * lectura fallida).
 */
class TarjetaDeLaPruebaIlegible extends Error {
  constructor(subscriptionId: string) {
    super(`No se pudo leer qué tarjeta cobrará Stripe al terminar la prueba ${subscriptionId}`)
    this.name = 'TarjetaDeLaPruebaIlegible'
  }
}

/**
 * B2 Task 9 (§18): el aviso en la app de una prueba SIN tarjeta, con el mismo texto que su correo (Task 6): qué tarjeta cobrará
 * Stripe (la marca como la lee una persona, `marcaLegible`) o, sin ninguna, que la ponga en «Tu plan» o se queda en Gratis; y
 * cuánto. Sin monto (`null`), la frase sin monto.
 */
function avisoEnLaAppDeLaPruebaSinTarjeta(args: {
  plan: string
  fecha: string
  monto: string | null
  tarjeta: TarjetaVisible | null
}): string {
  const { plan, fecha, monto, tarjeta } = args
  const inicio = `Tu prueba de ${plan} termina el ${fecha}.`
  if (tarjeta) {
    const cual = `${marcaLegible(tarjeta.brand) ?? ''} ••••${tarjeta.last4 ?? '····'}`.trim()
    return `${inicio} Ese día ${monto ? `se cobrarán ${monto}` : 'se cobrará tu plan'} en tu tarjeta ${cual}; puedes cambiarla o cancelar en «Tu plan».`
  }
  return `${inicio} Para seguir con ${plan}, pon tu tarjeta en «Tu plan»${monto ? `: ese día se cobrarán ${monto}` : ''}. Si no la pones, tu negocio sigue en Gratis.`
}

/**
 * `trial_will_end` of a PLAN_PRO / PLAN_PREMIUM subscription (≈3 days before the first charge): the plan trial-end reminder
 * with the amount Stripe will really charge, instead of the loose-feature "your feature will be deactivated" email.
 *
 * - 🔴 Decides with the CURRENT subscription, never the event's copy (Codex r1, 17-oct): that copy is the state when
 *   Stripe emitted it, and events arrive late and out of order, so a first delivery after the customer cancelled still
 *   said «se cobrará». It must still be `trialing`, and the date announced is its current `trial_end`.
 * - No charge that day (canceled, `cancel_at` before it, collection paused through it): NO email and NO in-app notice
 *   that speaks of a charge.
 * - A delayed or replayed event (`trial_end` already ≤ now): the charge already happened, so NO email and NO notice.
 * - Amount unknown (`null`): no email; the in-app notice goes without an amount (never the list price).
 * - The in-app notice is IN_APP only: the EMAIL channel of `createNotification` would mail this same text to every
 *   OWNER/ADMIN on top of the plan email (and would mail it when there is no amount).
 * - One plan email per subscription, to the recipient `resolvePlanNotificationTarget` resolves (skipped only when it has
 *   none), not one per OWNER/ADMIN: the staff list only decides who gets the in-app notice. Dates use the venue's zone.
 * - Planes editables (B2, Task 9, §18): a trial WITHOUT a card (subscription metadata `sinTarjeta: 'true'`, Ruling P6) does not
 *   say «cobraremos a tu tarjeta». After the same skips, it says what Stripe has NOW: which card it will charge
 *   (`tarjetaQueCobraria`) or that there is none and the venue stays on Gratis, and how much (the preview). The email is Task 6's
 *   (`sendPlanFreeTrialEndingEmail`) and the in-app notice carries the same text. Without an amount it still goes out (it
 *   promises no charge), without the amount sentence. 🔴 If the card cannot be read, nothing says «sin tarjeta»: nothing is sent
 *   and the event FAILS (like a failed retrieve) so stripe-webhook-reconciliation replays it; nothing was sent, so a replay
 *   cannot duplicate. Without `sinTarjeta`, everything as today, except that a deleted only card is not promised a charge.
 */
async function sendPlanTrialEndingNotifications(
  venueFeature: Prisma.VenueFeatureGetPayload<{ include: { feature: true; venue: true } }>,
  subscriptionId: string,
): Promise<void> {
  const { venueId, venue } = venueFeature
  // A failed retrieve THROWS (outside the try below, which swallows): the event is marked FAILED and
  // stripe-webhook-reconciliation replays it (the controller answers 200, so Stripe itself never redelivers). Nothing has
  // been sent yet, so a replay cannot duplicate a notice, and we never announce a charge we could not confirm.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId)
  try {
    const trialEnd = subscription.trial_end ? new Date(subscription.trial_end * 1000) : null
    if (subscription.status !== 'trialing' || !trialEnd) {
      logger.info('ℹ️ Webhook: plan subscription no longer in trial; no notice sent', {
        venueId,
        subscriptionId,
        status: subscription.status,
      })
      return
    }

    if (trialEnd.getTime() <= Date.now()) {
      logger.info('ℹ️ Webhook: plan trial already ended; late event, no notice sent', { venueId, subscriptionId: subscription.id })
      return
    }

    if (noHabraCobro(subscription, trialEnd.getTime())) {
      logger.info('ℹ️ Webhook: trial ending with no charge to follow; no notice sent', { venueId, subscriptionId: subscription.id })
      return
    }

    // B2 Task 9: la prueba sin tarjeta lee la vista previa con el tope de las lecturas que sólo informan; la de hoy, como hoy.
    const sinTarjeta = modalidadDePrueba(subscription).sinTarjeta === true
    const amountCents = sinTarjeta
      ? await montoDelSiguienteCobro(stripe, subscription.id, LECTURA_ACOTADA)
      : await montoDelSiguienteCobro(stripe, subscription.id)
    // La tarjeta que Stripe cobrará ahora (`null` = ninguna). `undefined` = no se pudo leer: entonces no se avisa.
    let tarjeta: TarjetaVisible | null = null
    if (sinTarjeta) {
      const leida = (await avisoDeLaPruebaSinTarjeta(subscription)).tarjetaQueCobrara
      if (leida === undefined) {
        logger.warn('⚠️ Plan trial ending (sin tarjeta): no se pudo leer qué tarjeta cobrará Stripe; sin aviso, el evento se repite', {
          venueId,
          subscriptionId: subscription.id,
        })
        throw new TarjetaDeLaPruebaIlegible(subscription.id)
      }
      tarjeta = leida
    }
    // hz:e5b93316:D6 · Empezó con tarjeta y la dueña borró la única: no se le promete un cobro «a tu tarjeta».
    const borroSuTarjeta = !sinTarjeta && (await sinConQueCobrarla(subscription))

    // OWNER/ADMIN of a venue are a handful; `take` is the cap the bounded-queries rule asks for.
    const staffMembers = await prisma.staffVenue.findMany({
      // `active: true`, como `resolvePlanNotificationTarget`: a un OWNER/ADMIN dado de baja no se le avisa.
      where: { venueId, active: true, role: { in: [StaffRole.OWNER, StaffRole.ADMIN] } },
      select: { staff: { select: { id: true, email: true } } },
      take: 25,
    })
    // Sin OWNER/ADMIN no hay a quién avisar en la app, pero el correo del plan no depende de esta lista.
    if (staffMembers.length === 0) logger.warn('⚠️ No OWNER/ADMIN staff found for venue', { venueId })

    // B4 Task 2: el nombre del plan sigue a la versión del editor; sin ella, «Premium» / «Pro» como hoy.
    // M7: UNA lectura de la versión por aviso (no una por cada persona del equipo).
    const nombreDeLaFeature = await nombreDeLaFeatureParaAvisos(venueFeature.feature)
    const nombres = await nombresDeLosPlanes()
    const planName = nombres[venueFeature.feature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO']
    // An empty or non-IANA zone makes toLocaleDateString throw, and `fecha` is computed before BOTH notices.
    const timeZone = zonaValida(venue.timezone)
    const billingPortalUrl = billingPageUrl(venue.slug)
    const fecha = trialEnd.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric', timeZone })
    const monto =
      amountCents === null ? null : new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(amountCents / 100)
    const cobro = monto === null ? 'se cobrará' : `cobraremos ${monto}`
    const message = sinTarjeta
      ? avisoEnLaAppDeLaPruebaSinTarjeta({ plan: `Avoqado ${planName}`, fecha, monto, tarjeta })
      : borroSuTarjeta
        ? `Tu prueba de Avoqado ${planName} termina el ${fecha} y no tienes una tarjeta guardada para seguir${monto === null ? '' : ` por ${monto}`}. Guarda una antes de ese día para no perder tu plan.`
        : `Tu prueba de Avoqado ${planName} termina el ${fecha}. Ese día ${cobro} a tu tarjeta; cancela antes desde Facturación si no quieres continuar.`

    for (const { staff } of staffMembers) {
      try {
        await createNotification({
          recipientId: staff.id,
          venueId,
          type: NotificationType.SUBSCRIPTION_TRIAL_ENDING,
          title: `⏰ Prueba gratuita terminando pronto`,
          message,
          metadata: {
            featureName: nombreDeLaFeature,
            trialEndDate: trialEnd.toISOString(),
            billingPortalUrl,
          },
          channels: [NotificationChannel.IN_APP],
          priority: NotificationPriority.HIGH,
        })
      } catch (notificationError) {
        logger.error('❌ Failed to create plan trial ending notification', {
          staffId: staff.id,
          error: notificationError instanceof Error ? notificationError.message : 'Unknown error',
        })
      }
    }

    if (sinTarjeta) {
      // B2 Task 9: el correo de Task 6, también sin monto (no promete un cobro). Sin llave de Resend, como el de hoy.
      const target = await resolvePlanNotificationTarget(venueId)
      if (!target.email) {
        logger.warn('⚠️ Plan trial ending: no email recipient resolved; email skipped', { venueId, subscriptionId: subscription.id })
        return
      }
      const emailSent = await emailService.sendPlanFreeTrialEndingEmail(target.email, {
        locale: target.locale,
        venueName: venue.name,
        endDate: trialEnd,
        planName,
        freeName: nombres.FREE,
        timeZone,
        billingUrl: billingPortalUrl,
        ...(amountCents !== null ? { montoAlTerminarCents: amountCents } : {}),
        tarjeta,
      })
      if (!emailSent) logger.warn('⚠️ Plan trial ending email failed to send', { venueId, subscriptionId: subscription.id })
      return
    }

    if (amountCents === null) {
      logger.warn('⚠️ Plan trial ending: charge amount unknown; email skipped', { venueId, subscriptionId: subscription.id })
      return
    }

    const target = await resolvePlanNotificationTarget(venueId)
    if (!target.email) {
      logger.warn('⚠️ Plan trial ending: no email recipient resolved; email skipped', { venueId, subscriptionId: subscription.id })
      return
    }
    // Plan Básico (Codex r3 #12): el fin de prueba de un Pro normal también ofrece el Básico (no con meses de descuento pendientes).
    const basicOffer = await ofertaDelBasico(stripe, subscription, venueFeature.feature.code, 'TRIAL_ENDS', new Date())
    const emailSent = await emailService.sendPlanRenewalReminderEmail(target.email, {
      locale: target.locale,
      venueName: venue.name,
      interval: subscription.items?.data?.[0]?.price?.recurring?.interval === 'year' ? 'annual' : 'monthly',
      renewalDate: trialEnd,
      amountCents,
      billingPortalUrl,
      planName,
      isTrialEnd: true,
      timeZone,
      ...(basicOffer ? { basicOffer } : {}),
      ...(borroSuTarjeta ? { sinTarjeta: true as const } : {}),
    })
    if (!emailSent) logger.warn('⚠️ Plan trial ending email failed to send', { venueId, subscriptionId: subscription.id })
  } catch (error) {
    // B2 Task 9: la tarjeta de la prueba sin tarjeta no se leyó y no salió nada: el evento queda FAILED para repetirse.
    if (error instanceof TarjetaDeLaPruebaIlegible) throw error
    // Log but don't throw - notifications should not block webhook success
    logger.error('❌ Failed to send plan trial ending notifications', {
      venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

/**
 * Handle subscription trial will end event
 * Triggered 3 days before trial ends (configurable in Stripe)
 *
 * @param subscription - Stripe Subscription object
 */
export async function handleSubscriptionTrialWillEnd(subscription: Stripe.Subscription) {
  const subscriptionId = subscription.id
  const trialEnd = subscription.trial_end ? new Date(subscription.trial_end * 1000) : null

  logger.info('📥 Webhook: Subscription trial will end', {
    subscriptionId,
    trialEnd,
  })

  const venueFeature = await prisma.venueFeature.findFirst({
    where: { stripeSubscriptionId: subscriptionId },
    include: { feature: true, venue: true },
  })

  if (!venueFeature) {
    logger.warn('⚠️ Webhook: Subscription not found', { subscriptionId })
    return
  }

  // Security Enhancement: Skip notifications for non-operational venues
  if (!OPERATIONAL_VENUE_STATUSES.includes(venueFeature.venue.status)) {
    logger.warn('⚠️ Webhook: Ignoring trial ending notification for non-operational venue', {
      subscriptionId,
      venueId: venueFeature.venueId,
      venueStatus: venueFeature.venue.status,
    })
    return
  }

  logger.info('ℹ️ Webhook: Trial ending soon', {
    venueId: venueFeature.venueId,
    venueName: venueFeature.venue.name,
    featureCode: venueFeature.feature.code,
    trialEnd,
  })

  // Send notifications to venue owners and admins
  if (trialEnd) {
    if ((PAID_PLAN_TIER_CODES as readonly string[]).includes(venueFeature.feature.code)) {
      await sendPlanTrialEndingNotifications(venueFeature, subscriptionId)
    } else {
      await sendTrialEndingNotifications(venueFeature.venueId, venueFeature.venue.name, venueFeature.feature.name, trialEnd)
    }
  }
}

/**
 * Handle customer deleted event
 * Triggered when a customer is permanently deleted from Stripe
 *
 * @param customer - Stripe Customer object
 */
export async function handleCustomerDeleted(customer: Stripe.Customer) {
  const customerId = customer.id

  logger.warn('📥 Webhook: Customer deleted from Stripe', {
    customerId,
    email: customer.email,
    name: customer.name,
  })

  // Find venue with this Stripe customer
  const venue = await prisma.venue.findFirst({
    where: { stripeCustomerId: customerId },
    select: {
      id: true,
      name: true,
      slug: true,
      conContratosNuevos: true,
    },
  })

  if (!venue) {
    logger.warn('⚠️ Webhook: No venue found for deleted customer', { customerId })
    return
  }

  logger.warn('⚠️ Webhook: Removing Stripe customer ID from venue', {
    venueId: venue.id,
    venueName: venue.name,
    customerId,
  })

  // 🔴 Codex R14 (ronda 2): esto apagaba TODAS las funciones activas del negocio. Entre que Stripe borra el cliente y
  // que llega este aviso, superadmin puede haber concedido una cortesía legítima —sin Stripe— y se apagaba también.
  // Ahora sólo se retira lo que ESE cliente respaldaba: filas con vínculo a alguna de SUS suscripciones. Lo que no
  // depende de él (cortesías, pruebas locales) no se toca. Todo bajo el candado del negocio, como el resto de V5-A.
  const suyas = await (async () => {
    try {
      const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY)
      const r = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })
      return (r.data as { id: string }[]).map(x => x.id)
    } catch (error) {
      // No poder preguntar NO es «no respaldaba nada»: sin la lista no se retira nada y el barrido lo concilia.
      logger.error('🚨 Webhook customer.deleted: no se pudo listar las suscripciones del cliente borrado', {
        customerId,
        venueId: venue.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  })()

  // Ola 8b: con contratos nuevos, apagar su plan clásico mueve `planTier`; los candados del plan (antes de tocar el negocio, en su
  // orden) y el tier recalculado van en esta misma transacción. Sin la marca, como hoy.
  const conMarca = venue.conContratosNuevos
  const candados = conMarca ? await import('./superadmin/subscription.service') : null
  const { soltado, ...deactivatedCount } = await prisma
    .$transaction(
      async tx => {
        await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venue.id}`}))::text`
        if (conMarca) await tomarCandadosDelPlan(tx, venue.id, { esperar: true })

        // El id del cliente se limpia CONDICIONADO a que siga siendo el borrado: si el negocio ya tiene otro, no se pisa. C6b (r19 #4):
        // en la misma escritura queda archivado, para que la conciliación de prepagos siga leyendo sus facturas.
        const soltado = await retirarPerfilDeStripe(tx, venue.id, customerId)

        if (!suyas || suyas.length === 0) return { soltado, count: 0 }
        const { count } = await tx.venueFeature.updateMany({
          where: {
            venueId: venue.id,
            active: true,
            stripeSubscriptionId: { in: suyas },
          },
          data: {
            active: false,
          },
        })
        if (candados && count > 0) await candados.recalcularTrasElClasico(tx, venue.id)
        return { soltado, count }
      },
      conMarca ? { timeout: TIMEOUT_CON_ESPERA_DEL_CANDADO_MS } : undefined,
    )
    .catch(e => {
      throw conMarca ? cobroEnCursoSiVencio(e) : e
    })

  // Codex C r2 #4: la misma acción que el alta cuando suelta un perfil borrado (sin persona: lo hizo el aviso de Stripe).
  // r3 #1: a nivel de plataforma (sin venueId), como MONEY_CASE_CLOSED: la «Bitácora» del DUEÑO lista por venueId y en develop
  // este aviso no le dejaba nada. El negocio va en `data`.
  if (soltado)
    void logAction({
      staffId: null,
      venueId: null,
      action: 'STRIPE_CUSTOMER_RELEASED_DELETED',
      entity: 'Venue',
      entityId: venue.id,
      data: { customerId, origen: 'webhook', venueId: venue.id },
    })

  logger.warn('⚠️ Webhook: Deactivated venue features due to customer deletion', {
    venueId: venue.id,
    deactivatedFeatures: deactivatedCount.count,
  })
}

/**
 * Handle payment method attached event
 * Triggered when a payment method is attached to a customer
 * Detects and removes duplicate cards based on fingerprint
 *
 * @param paymentMethod - Stripe PaymentMethod object
 */
export async function handlePaymentMethodAttached(paymentMethod: Stripe.PaymentMethod) {
  const paymentMethodId = paymentMethod.id
  const customerId = paymentMethod.customer as string
  const fingerprint = paymentMethod.card?.fingerprint

  logger.info('📥 Webhook: Payment method attached', {
    paymentMethodId,
    customerId,
    fingerprint,
    last4: paymentMethod.card?.last4,
    brand: paymentMethod.card?.brand,
  })

  if (!customerId) {
    logger.warn('⚠️ Webhook: Payment method has no customer', { paymentMethodId })
    return
  }

  if (!fingerprint) {
    logger.warn('⚠️ Webhook: Payment method has no fingerprint (not a card)', { paymentMethodId })
    return
  }

  try {
    // Get all payment methods for this customer
    const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY)
    const paymentMethods = await stripe.paymentMethods.list({
      customer: customerId,
      type: 'card',
    })

    // Find duplicates (same fingerprint, different ID)
    const duplicates = paymentMethods.data.filter(
      (pm: Stripe.PaymentMethod) => pm.card?.fingerprint === fingerprint && pm.id !== paymentMethodId,
    )

    if (duplicates.length > 0) {
      logger.warn('⚠️ Webhook: Duplicate payment method detected', {
        newPaymentMethodId: paymentMethodId,
        existingPaymentMethodIds: duplicates.map((pm: Stripe.PaymentMethod) => pm.id),
        fingerprint,
        last4: paymentMethod.card?.last4,
      })

      // Detach the newly added payment method (keep the older one)
      await stripe.paymentMethods.detach(paymentMethodId)

      logger.info('✅ Webhook: Duplicate payment method removed', {
        removedPaymentMethodId: paymentMethodId,
        keptPaymentMethodId: duplicates[0].id,
      })

      // Note: This won't send an error to the user immediately since the webhook
      // happens asynchronously. The frontend will simply not see the new payment method
      // appear in the list when it refreshes.
    } else {
      logger.info('✅ Webhook: Payment method is unique, no duplicates found', {
        paymentMethodId,
        fingerprint,
      })

      // Set this payment method as default for the customer
      try {
        await stripe.customers.update(customerId, {
          invoice_settings: {
            default_payment_method: paymentMethodId,
          },
        })

        logger.info('✅ Webhook: Payment method set as default in Stripe', {
          paymentMethodId,
          customerId,
          last4: paymentMethod.card?.last4,
          brand: paymentMethod.card?.brand,
        })

        // Update Venue record in database with payment method ID
        try {
          // Find venue by Stripe customer ID
          const venue = await prisma.venue.findUnique({
            where: { stripeCustomerId: customerId },
            select: { id: true },
          })

          if (venue) {
            // Update venue's payment method
            await prisma.venue.update({
              where: { id: venue.id },
              data: { stripePaymentMethodId: paymentMethodId },
            })

            logger.info('✅ Webhook: Payment method saved to venue database', {
              paymentMethodId,
              customerId,
              venueId: venue.id,
            })
          } else {
            logger.warn('⚠️ Webhook: No venue found with stripeCustomerId', {
              customerId,
              paymentMethodId,
            })
          }
        } catch (dbUpdateError) {
          logger.error('❌ Webhook: Failed to update venue payment method in database', {
            paymentMethodId,
            customerId,
            error: dbUpdateError instanceof Error ? dbUpdateError.message : 'Unknown error',
          })
          // Don't throw - Stripe is already updated, database sync can be retried
        }
      } catch (setDefaultError) {
        logger.error('❌ Webhook: Failed to set payment method as default', {
          paymentMethodId,
          customerId,
          error: setDefaultError instanceof Error ? setDefaultError.message : 'Unknown error',
        })
        // Don't throw - setting as default is important but not critical for the webhook
      }
    }
  } catch (error) {
    // Don't throw - this is informational and shouldn't block the webhook
    logger.error('❌ Webhook: Failed to check for duplicate payment methods', {
      paymentMethodId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }
}

/**
 * Handle successful payment intent for token purchases
 *
 * @param paymentIntent - Stripe PaymentIntent object
 */
export async function handlePaymentIntentSucceeded(paymentIntent: Stripe.PaymentIntent) {
  const paymentIntentId = paymentIntent.id
  const metadata = paymentIntent.metadata

  // Only process chatbot token purchases
  if (metadata?.type !== 'chatbot_tokens') {
    logger.info('ℹ️ Webhook: PaymentIntent not for chatbot tokens, skipping', {
      paymentIntentId,
      type: metadata?.type,
    })
    return
  }

  logger.info('📥 Webhook: Token purchase payment succeeded', {
    paymentIntentId,
    amount: paymentIntent.amount,
    venueId: metadata?.venueId,
    tokenAmount: metadata?.tokenAmount,
  })

  try {
    await tokenBudgetService.completePurchase(paymentIntentId)

    logger.info('✅ Webhook: Token purchase completed', {
      paymentIntentId,
      venueId: metadata?.venueId,
      tokenAmount: metadata?.tokenAmount,
    })

    // Emit socket event for real-time UI update
    if (metadata?.venueId && socketManager.getServer()) {
      socketManager.broadcastToVenue(metadata.venueId, 'tokens.purchased' as any, {
        paymentIntentId,
        tokenAmount: parseInt(metadata?.tokenAmount || '0'),
        timestamp: new Date(),
      })
    }
  } catch (error) {
    logger.error('❌ Webhook: Failed to complete token purchase', {
      paymentIntentId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    throw error
  }
}

/**
 * Handle failed payment intent for token purchases
 *
 * @param paymentIntent - Stripe PaymentIntent object
 */
export async function handlePaymentIntentFailed(paymentIntent: Stripe.PaymentIntent) {
  const paymentIntentId = paymentIntent.id
  const metadata = paymentIntent.metadata

  // Only process chatbot token purchases
  if (metadata?.type !== 'chatbot_tokens') {
    logger.info('ℹ️ Webhook: PaymentIntent not for chatbot tokens, skipping', {
      paymentIntentId,
      type: metadata?.type,
    })
    return
  }

  logger.warn('⚠️ Webhook: Token purchase payment failed', {
    paymentIntentId,
    venueId: metadata?.venueId,
    tokenAmount: metadata?.tokenAmount,
    failureCode: paymentIntent.last_payment_error?.code,
    failureMessage: paymentIntent.last_payment_error?.message,
  })

  try {
    await tokenBudgetService.failPurchase(paymentIntentId)

    logger.info('✅ Webhook: Token purchase marked as failed', {
      paymentIntentId,
    })

    // Notify venue about failed payment
    if (metadata?.venueId && socketManager.getServer()) {
      socketManager.broadcastToVenue(metadata.venueId, 'tokens.purchase_failed' as any, {
        paymentIntentId,
        tokenAmount: parseInt(metadata?.tokenAmount || '0'),
        failureMessage: paymentIntent.last_payment_error?.message || 'Payment failed',
        timestamp: new Date(),
      })
    }
  } catch (error) {
    logger.error('❌ Webhook: Failed to mark token purchase as failed', {
      paymentIntentId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    throw error
  }
}

/**
 * Maximum number of reprocessing attempts for a FAILED event before it is left
 * alone for manual investigation. Enforced by
 * `StripeWebhookReconciliationJob` (which only picks up rows below this count),
 * NOT here — this constant is the single place both sides agree on.
 */
export const STRIPE_WEBHOOK_MAX_RETRIES = 5

/**
 * hz:e5b93316:D4: how long an event stays «taken» while someone processes it (`WebhookEvent.leaseUntil`). Processing takes
 * milliseconds or seconds; past this, whoever had it died or hung and the sweeper may take it again.
 */
export const STRIPE_WEBHOOK_LEASE_MS = 10 * 60 * 1000

/** Errors thrown after the event's own row was written: the sweeper replays that row, so Stripe can get a 200. */
const fallasConAvisoGuardado = new WeakSet<object>()

/**
 * hz:e5b93316:D4: did the event that just failed get its row saved? Stripe, Shopify and GitHub all ask to acknowledge an event as
 * soon as it is durably stored (mercado-webhooks.md): if it was, the controller answers 200 and `StripeWebhookReconciliationJob`
 * replays it; if not, 500 so Stripe redelivers it.
 */
export function avisoQuedoGuardado(error: unknown): boolean {
  return typeof error === 'object' && error !== null && fallasConAvisoGuardado.has(error)
}

/** In flight (first delivery PENDING or a replay RETRYING) and its lease has not run out. Rows without a lease (written before
 * the column existed, or by the old process during a deploy) count from `createdAt`. */
function estaTomado(row: { status: string; leaseUntil: Date | null; createdAt: Date }, now: Date): boolean {
  if (row.status !== 'PENDING' && row.status !== 'RETRYING') return false
  if (row.leaseUntil) return row.leaseUntil > now
  return row.createdAt.getTime() > now.getTime() - STRIPE_WEBHOOK_LEASE_MS
}

/**
 * Main webhook event dispatcher
 * Routes events to appropriate handlers
 *
 * Implements idempotency to prevent duplicate event processing
 * by tracking events in the StripeWebhookEvent table
 *
 * @param event - Stripe Event object
 * @param opts.claimedEventId - `WebhookEvent.id` of a row the CALLER already
 *   owns. Pass this ONLY from a replay path (`replayStripeWebhookEvent`).
 *
 *   Why it exists: the claim below is a `create` on a UNIQUE column, so a
 *   second call for the same `event.id` hits P2002 and returns early. That is
 *   exactly right for a duplicate delivery from Stripe — but it also meant a
 *   replay of an already-claimed FAILED row silently did NOTHING while
 *   reporting success. Skipping the claim (instead of deleting and re-creating
 *   the row) keeps the idempotency guarantee intact for real duplicates.
 */
export async function handleStripeWebhookEvent(event: Stripe.Event, opts?: { claimedEventId?: string }) {
  logger.info('📥 Webhook received', { type: event.type, id: event.id, replay: !!opts?.claimedEventId })

  const startTime = Date.now()
  let webhookEventId: string | null = opts?.claimedEventId ?? null

  try {
    // 🔒 ATOMIC IDEMPOTENCY: Create event record to claim this event
    // If another process already claimed it, Prisma will throw unique constraint error
    // (skipped on replay — the caller already holds the claim)
    if (!webhookEventId) {
      try {
        const webhookEvent = await prisma.webhookEvent.create({
          data: {
            stripeEventId: event.id,
            eventType: event.type,
            payload: event as any,
            status: 'PENDING',
            leaseUntil: new Date(Date.now() + STRIPE_WEBHOOK_LEASE_MS),
          },
        })
        webhookEventId = webhookEvent.id
      } catch (error: any) {
        // P2002 = Unique constraint violation (stripeEventId already exists)
        if (error.code === 'P2002') {
          logger.info('⏭️ Webhook event already being processed by another instance, skipping', {
            eventId: event.id,
            type: event.type,
          })
          return
        }
        // Re-throw other errors
        throw error
      }
    }

    // 📊 Update webhook event with venue info if available
    // Extract venueId from event data
    let venueId: string | null = null
    const eventData = event.data.object as any

    // Try to find venueId from subscription metadata
    if (eventData.metadata?.venueId) {
      venueId = eventData.metadata.venueId
    } else if (invoiceSubscriptionId(eventData)) {
      // For invoice events, fetch subscription to get venueId (both invoice shapes, see invoiceSubscriptionId)
      const subscriptionId = invoiceSubscriptionId(eventData)
      const venueFeature = await prisma.venueFeature.findFirst({
        where: { stripeSubscriptionId: subscriptionId },
        select: { venueId: true },
      })
      venueId = venueFeature?.venueId || null
    }

    // Update the webhook event with venueId if found.
    // ⚠️ metadata.venueId is UNTRUSTED input from Stripe — a venue that was deleted (or an
    // id from another environment) violates WebhookEvent_venueId_fkey. Because this runs
    // BEFORE the switch below, an unvalidated id would crash the whole webhook before the
    // event is ever processed, and the controller returns 200 to Stripe (no retry) → the
    // event would be silently lost. This enrichment is monitoring-only, so it must NEVER be
    // able to block event processing: validate the venue exists, and keep it non-fatal.
    if (venueId && webhookEventId) {
      try {
        const venueExists = await prisma.venue.findUnique({
          where: { id: venueId },
          select: { id: true },
        })

        if (venueExists) {
          await prisma.webhookEvent.update({
            where: { id: webhookEventId },
            data: { venueId },
          })
        } else {
          logger.warn('⚠️ Webhook: venueId from event metadata does not exist, skipping enrichment', {
            eventId: event.id,
            type: event.type,
            venueId,
          })
        }
      } catch (enrichError) {
        // Monitoring metadata must never block event processing
        logger.warn('⚠️ Webhook: failed to enrich event with venueId (non-fatal)', {
          eventId: event.id,
          type: event.type,
          venueId,
          error: enrichError instanceof Error ? enrichError.message : 'Unknown error',
        })
      }
    }

    logger.info('🎯 Processing webhook event', { type: event.type, id: event.id, webhookEventId })

    // Process event based on type
    const hibrido = await handleHybridStripeEvent(event)
    if (!hibrido)
      switch (event.type) {
        case 'customer.subscription.created':
          // Handle new subscription created (immediate payment, no trial)
          await handleSubscriptionUpdated(event.data.object as Stripe.Subscription, fechaDelEvento(event))
          break

        case 'customer.subscription.updated':
          await handleSubscriptionUpdated(event.data.object as Stripe.Subscription, fechaDelEvento(event))
          break

        case 'customer.subscription.deleted':
          await handleSubscriptionDeleted(event.data.object as Stripe.Subscription)
          break

        case 'invoice.payment_succeeded':
          await handleInvoicePaymentSucceeded(event.data.object as Stripe.Invoice, fechaDelEvento(event))
          break

        case 'invoice.payment_failed':
          await handleInvoicePaymentFailed(event.data.object as Stripe.Invoice)
          break

        case 'customer.subscription.trial_will_end':
          await handleSubscriptionTrialWillEnd(event.data.object as Stripe.Subscription)
          break

        case 'customer.deleted':
          await handleCustomerDeleted(event.data.object as Stripe.Customer)
          break

        case 'payment_method.attached':
          await handlePaymentMethodAttached(event.data.object as Stripe.PaymentMethod)
          break

        case 'setup_intent.succeeded': {
          // Planes libres E4 (R34): la tarjeta que la dueña guardó para el día que vence su plan, si cerró la pestaña antes de que la
          // ruta de confirmar corriera. Repetida con la ruta, deja un solo apunte. Los demás SetupIntents (el alta) no se tocan.
          const setupIntent = event.data.object as Stripe.SetupIntent
          if (setupIntent.metadata?.kind === 'COBRO_AL_VENCER') {
            const { aplicarTarjeta } = await import('./planesLibres/cobroAlVencer/tarjeta.service')
            await aplicarTarjeta(setupIntent.id)
          }
          break
        }

        case 'payment_intent.succeeded':
          await handlePaymentIntentSucceeded(event.data.object as Stripe.PaymentIntent)
          break

        case 'payment_intent.payment_failed':
          await handlePaymentIntentFailed(event.data.object as Stripe.PaymentIntent)
          break

        case 'checkout.session.completed': {
          const session = event.data.object as Stripe.Checkout.Session
          if (session.metadata?.type === 'credit_pack_purchase') {
            // LEGACY FALLBACK ONLY. New credit-pack sessions are created on the
            // venue's connected account and fulfilled by the Stripe CONNECT
            // webhook (reservation-deposit-webhook.service). This platform-account
            // branch remains solely to fulfill any in-flight legacy sessions that
            // were created on the platform account before the routing fix — hence
            // no connectAccountId (retrieve happens on the platform account).
            logger.info('📥 Webhook (platform, LEGACY): Credit pack checkout completed', {
              sessionId: session.id,
              venueId: session.metadata.venueId,
              packId: session.metadata.packId,
            })
            await fulfillCreditPackPurchase(session.id)
          }
          // Only our TPV-Shop terminal orders carry this metadata flag
          if (session.metadata?.terminalOrderId) {
            const { handleTerminalOrderCheckoutCompleted } = await import('./stripe-webhooks/terminalOrderCheckoutCompleted.handler')
            await handleTerminalOrderCheckoutCompleted(session)
          }
          // Base-plan self-serve checkout (createPlanCheckoutSession), PLAN_PRO or PLAN_PREMIUM.
          // Stripe creates the subscription, but nothing creates the local VenueFeature tier row —
          // fulfill it here.
          if (
            session.metadata?.tierCode &&
            (PAID_PLAN_TIER_CODES as readonly string[]).includes(session.metadata.tierCode) &&
            session.metadata.venueId
          ) {
            logger.info('📥 Webhook: base-plan checkout completed', {
              sessionId: session.id,
              venueId: session.metadata.venueId,
              tierCode: session.metadata.tierCode,
              interval: session.metadata.interval,
            })
            // 🪑 + 🔔 Sólo si el plan se concedió de verdad (11ª auditoría): ver `avisarPlanConcedido`.
            await avisarPlanConcedido(await fulfillPlanCheckout(session, fechaDelEvento(event)))
          }
          break
        }

        default:
          logger.info('ℹ️ Webhook: Unhandled event type', { type: event.type })
      }

    // Planes libres E9: la renovación de un plan v2 no se pudo cobrar → COBRO_FALLIDO, una vez por renovación (hz:126035cb:D20: la de
    // una función comprada aparte, COBRO_FALLIDO_SUELTA). Va
    // después de que la compra híbrida procesó la factura. Estricto: si no se puede decidir, el evento queda FAILED y lo vuelve a correr
    // `stripe-webhook-reconciliation` (Stripe no reintenta: el controlador le contesta 200), a lo más STRIPE_WEBHOOK_MAX_RETRIES (5) veces.
    // Ola r12 (A, Codex r10 #1): sólo una suscripción híbrida (un contrato v2 siempre lo es). Ola r13 (A): `hibrido` o, sin consultar
    // la base, su `hybridPurchaseId` en la metadata de la factura (las dos formas: el endpoint de planes sigue en 2020-03-02, sin
    // `parent`, y la compra híbrida sólo lee `parent`). Lo pone `hybridProvision` al crearla y ninguna fase de un calendario lo quita
    // (la metadata de una fase sólo agrega o reemplaza llaves). Una suscripción clásica de VenueFeature no lo trae: no consulta nada.
    const factura = event.data.object as Stripe.Invoice
    if (event.type === 'invoice.payment_failed' && (hibrido || invoiceSubscriptionMetadata(factura)?.hybridPurchaseId)) {
      const suscripcion = invoiceSubscriptionId(factura)
      // Ola r7 (ronda 1, B): con la MISMA evidencia del ciclo que la entrega y el conciliador (`cicloDeLaFactura`); el aviso sólo sale
      // si es la renovación que la obligación espera. Sin esa evidencia, no hay aviso (y nunca otro cargo).
      const ciclo = cicloDeLaFactura(factura)
      if (factura.billing_reason === 'subscription_cycle' && suscripcion && ciclo) {
        const { avisarRenovacionFallida } = await import('./planesLibres/avisosDelPlan.service')
        await avisarRenovacionFallida(suscripcion, new Date(), new Date(ciclo.inicio * 1000))
      }
    }

    // 📊 UPDATE MONITORING LOG: Mark as success with processing time
    const processingTime = Date.now() - startTime
    if (webhookEventId) {
      await prisma.webhookEvent.update({
        where: { id: webhookEventId },
        data: {
          status: 'SUCCESS',
          processingTime,
          processedAt: new Date(),
          leaseUntil: null,
        },
      })
    }

    logger.info('✅ Webhook processed successfully', { type: event.type, id: event.id, processingTime: `${processingTime}ms` })
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'

    logger.error('❌ Webhook processing failed', {
      type: event.type,
      id: event.id,
      error: errorMessage,
    })

    // 📊 UPDATE MONITORING LOG: Mark as failed with error details
    const processingTime = Date.now() - startTime
    if (webhookEventId) {
      try {
        await prisma.webhookEvent.update({
          where: { id: webhookEventId },
          data: {
            status: 'FAILED',
            errorMessage: errorMessage,
            processingTime,
            // On a REPLAY the attempt was already counted up-front by
            // `replayStripeWebhookEvent` (so a hard crash mid-replay still
            // consumes it and can't crash-loop). Incrementing here too would
            // burn two attempts per replay. `undefined` = leave the column
            // untouched in Prisma.
            retryCount: opts?.claimedEventId ? undefined : { increment: 1 },
            leaseUntil: null,
          },
        })
      } catch (updateError) {
        logger.error('Failed to update webhook event status', { updateError })
      }

      // If failed 3+ times, log critical alert (in production, send to PagerDuty/Slack)
      if (webhookEventId) {
        try {
          const failedEvent = await prisma.webhookEvent.findUnique({
            where: { id: webhookEventId },
            select: { retryCount: true },
          })

          if (failedEvent && failedEvent.retryCount >= 3) {
            logger.error('🚨 CRITICAL: Webhook failed 3+ times', {
              eventId: event.id,
              type: event.type,
              retryCount: failedEvent.retryCount,
              error: errorMessage,
            })
            // TODO: Send alert to ops team (Slack/PagerDuty)
            // await alertOps(`Webhook ${event.id} failed ${failedEvent.retryCount} times`)
          }
        } catch (dbError) {
          // Don't throw if DB query fails - webhook failure is more important
          logger.warn('⚠️ Failed to check webhook retry count', {
            eventId: event.id,
            error: dbError instanceof Error ? dbError.message : 'Unknown error',
          })
        }
      }
    }

    // Its row exists (FAILED, or PENDING until its lease runs out): the sweeper replays it.
    if (webhookEventId && typeof error === 'object' && error !== null) fallasConAvisoGuardado.add(error)
    throw error
  }
}

/**
 * Reprocess a stored `WebhookEvent` row that did not reach SUCCESS.
 *
 * This is the ONLY correct way to retry a Stripe platform webhook, and it is
 * shared by both retry paths (the `StripeWebhookReconciliationJob` sweeper and
 * the superadmin "retry" action). Calling `handleStripeWebhookEvent` directly
 * for an already-stored event does nothing: the claim `create` hits P2002 and
 * returns early.
 *
 * The attempt is counted BEFORE processing so that a hard crash (OOM, process
 * kill) still consumes it — otherwise a poison-pill event could crash-loop the
 * sweeper forever.
 *
 * Replays the STORED payload rather than re-fetching from Stripe: that is what
 * Stripe itself does on a redelivery, it keeps the retry usable when the Stripe
 * API is the thing that's down, and it avoids burning API quota per pass.
 *
 * @returns `{ replayed: false }` when the row is not eligible (already SUCCESS,
 *   or out of attempts) — callers should treat that as "nothing to do", not an
 *   error.
 */
export async function replayStripeWebhookEvent(
  webhookEventId: string,
  opts?: {
    /**
     * 🔴 Una PERSONA reintentando a mano puede saltarse el tope de intentos.
     *
     * El tope existe para que el cron no entre en bucle, no para impedirle a alguien recuperar un
     * evento cuando la causa de fondo ya se resolvió. Importa desde la 6ª auditoría: una
     * recuperación de pago que no pudo consultar a Stripe deja el registro suspendido, y sin
     * salida manual el cliente se queda esperando un evento que ya no va a llegar.
     *
     * El intento se sigue contando: forzar no borra el historial.
     */
    forzadoPorPersona?: boolean
  },
): Promise<{ replayed: boolean; reason?: string }> {
  const row = await prisma.webhookEvent.findUnique({
    where: { id: webhookEventId },
    select: {
      id: true,
      stripeEventId: true,
      eventType: true,
      status: true,
      retryCount: true,
      payload: true,
      leaseUntil: true,
      createdAt: true,
    },
  })

  if (!row) throw new Error('Webhook event not found')
  if (row.status === 'SUCCESS') return { replayed: false, reason: 'ALREADY_SUCCEEDED' }
  // hz:e5b93316:D4: someone is processing it right now (Stripe's delivery, another sweeper pass, another process during a deploy,
  // or the superadmin button). Not even a person forcing it takes it before its lease runs out.
  if (estaTomado(row, new Date())) return { replayed: false, reason: 'CLAIMED_ELSEWHERE' }
  if (row.retryCount >= STRIPE_WEBHOOK_MAX_RETRIES && !opts?.forzadoPorPersona) {
    return { replayed: false, reason: 'MAX_RETRIES_EXHAUSTED' }
  }

  // Count the attempt up-front (crash-safe) and mark it in flight. Only if the row is still exactly as read (hz:e5b93316:D4):
  // two sweeper passes, or the sweeper and the superadmin retry, can read the same row; the second one finds it changed (P2025)
  // and leaves it alone, so the event is not processed twice.
  try {
    await prisma.webhookEvent.update({
      where: { id: row.id, status: row.status, retryCount: row.retryCount },
      data: { status: 'RETRYING', retryCount: { increment: 1 }, leaseUntil: new Date(Date.now() + STRIPE_WEBHOOK_LEASE_MS) },
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return { replayed: false, reason: 'CLAIMED_ELSEWHERE' }
    }
    throw error
  }

  logger.info('🔄 Replaying Stripe webhook event', {
    webhookEventId: row.id,
    stripeEventId: row.stripeEventId,
    eventType: row.eventType,
    attempt: row.retryCount + 1,
  })

  // `payload` is the full Stripe.Event as delivered — signature was already
  // verified at ingest, so no re-verification is needed (or possible) here.
  const event = row.payload as unknown as Stripe.Event

  // handleStripeWebhookEvent owns the SUCCESS/FAILED bookkeeping and rethrows
  // on failure; let it propagate so the caller can log/alert per its own rules.
  await handleStripeWebhookEvent(event, { claimedEventId: row.id })

  return { replayed: true }
}

export default {
  handleStripeWebhookEvent,
  replayStripeWebhookEvent,
  handleSubscriptionUpdated,
  handleSubscriptionDeleted,
  handleInvoicePaymentSucceeded,
  handleInvoicePaymentFailed,
  handleSubscriptionTrialWillEnd,
  handleCustomerDeleted,
  handlePaymentMethodAttached,
}
