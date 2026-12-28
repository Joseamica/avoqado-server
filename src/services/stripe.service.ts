/**
 * Stripe Service
 *
 * Handles all Stripe-related operations:
 * - Customer management
 * - Product/Price synchronization
 * - Subscription management with trials
 * - Payment method updates
 */

import { randomUUID } from 'crypto'
import Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { Feature, Prisma } from '@prisma/client'
import { retry, shouldRetryStripeError } from '@/utils/retry'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import { noHabraCobro, pausaDe } from '@/services/billing/siguienteCobro'
import { tarjetaDeLaPrueba } from '@/services/billing/faltaTarjeta'
import type { TarjetaVisible } from '@/services/billing/tarjetaQueCobraria'
import { billingPageUrl } from '@/utils/dashboardLinks'
import { addDays } from 'date-fns'
import emailService from './email.service'
import { logAction } from './dashboard/activity-log.service'
import { daAcceso, fechaDeCancelacion, type FilaConVentana } from './access/ventanaDeAcceso'
import { resolvePlanNotificationTarget } from './access/planNotification.service'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { ventaSueltaAbierta } from './access/ventaSuelta'
import { CODIGOS_DE_PILOTO, PAID_PLAN_TIER_CODES, PREMIUM_ONLY_SIN_CATALOGO } from './access/basePlan.service'
import {
  avisarConflictoCreado,
  cerrarConflictoEntregado,
  cerrarConflictoTerminado,
  registrarConflictoDeObligacion,
} from './access/conflictosDeObligacion.service'
import { descuentoDelPlan, type DescuentoDelPlan } from './billing/descuentoDelPlan'
import { repartosPublicados } from './access/repartosDeLaOferta'
import { entradaDeLaFila, metadataDeFunciones, type Llegada } from './access/versionDeEntrada'
import { diasDeLaPrueba } from './billing/nombresDeLosPlanes'
import { detectarPagadaAparteDespues } from './billing/pagadaAparteQueElPlanDa'
import { tomarCandadosDelPlan } from './planesLibres/planQueManda'
import {
  clasificarEstado,
  clasificarSuscripcion,
  decidirEntregaDePlan,
  type CatalogoDeCobro,
  type Cobrable,
  type ItemDeSuscripcion,
  type OperacionDeFila,
  type Tier,
} from './access/obligacionesDeCobro'

// Initialize Stripe
// Using default API version from SDK (automatically uses the latest compatible version)
export const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '')

/**
 * Get or create Stripe customer for an organization
 *
 * @param organizationId - Organization ID
 * @param email - Customer email
 * @param name - Customer name
 * @param venueName - Optional venue name for customer description
 * @param venueSlug - Optional venue slug for identification
 * @returns Stripe customer ID
 */
export async function getOrCreateStripeCustomer(
  venueId: string,
  email: string,
  name: string,
  venueName?: string,
  venueSlug?: string,
): Promise<string> {
  // Check if venue already has a Stripe customer
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { stripeCustomerId: true },
  })

  // Venue must exist
  if (!venue) {
    throw new Error(`Venue ${venueId} not found`)
  }

  if (venue.stripeCustomerId) {
    logger.info(`✅ Venue ${venueId} already has Stripe customer: ${venue.stripeCustomerId}`)

    // Update customer description with venue info if provided
    if (venueName || venueSlug) {
      try {
        await retry(
          () =>
            stripe.customers.update(venue.stripeCustomerId!, {
              description: venueName ? `Venue: ${venueName}${venueSlug ? ` (${venueSlug})` : ''}` : undefined,
              metadata: {
                venueId,
                ...(venueSlug && { venueSlug }),
              },
            }),
          {
            retries: 3,
            shouldRetry: shouldRetryStripeError,
            context: 'stripe.updateCustomer',
          },
        )
        logger.info(`✅ Updated Stripe customer description with venue info: ${venueName}`)
      } catch (error) {
        logger.warn('⚠️ Failed to update Stripe customer description after retries', { error })
      }
    }

    return venue.stripeCustomerId
  }

  // Create new Stripe customer with venue info (with retry)
  // Include venue slug in name for easy identification in Stripe dashboard
  const customerName = venueSlug ? `${name} (${venueSlug})` : name

  const customer = await retry(
    () =>
      stripe.customers.create({
        email,
        name: customerName,
        description: venueName ? `Venue: ${venueName}${venueSlug ? ` (${venueSlug})` : ''}` : undefined,
        metadata: {
          venueId,
          ...(venueSlug && { venueSlug }),
        },
      }),
    {
      retries: 3,
      shouldRetry: shouldRetryStripeError,
      context: 'stripe.createCustomer',
    },
  )

  // Save customer ID to venue database — RACE-SAFE. Concurrent callers (e.g. React
  // StrictMode double-invoking the plan SetupIntent effect, or two onboarding requests)
  // can each reach here having just created a distinct Stripe customer. Only the FIRST to
  // claim the (still-null) column wins; losers discard their duplicate and reuse the winner,
  // so every caller ends up on the SAME customer. Without this, a payment method attached via
  // one customer's SetupIntent won't match the customer createPlanSubscription reads back →
  // "The payment method must be attached to the customer" and the subscription silently fails.
  const claim = await prisma.venue.updateMany({
    where: { id: venueId, stripeCustomerId: null },
    data: { stripeCustomerId: customer.id },
  })

  if (claim.count === 0) {
    const fresh = await prisma.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true } })
    const winner = fresh?.stripeCustomerId
    logger.warn(
      `getOrCreateStripeCustomer: lost create race for venue ${venueId}, reusing existing ${winner} and discarding duplicate ${customer.id}`,
    )
    try {
      await stripe.customers.del(customer.id)
    } catch (delErr) {
      logger.warn(`getOrCreateStripeCustomer: could not delete duplicate customer ${customer.id}`, delErr)
    }
    if (winner) return winner
    // Sin ganador: el negocio se borró mientras se creaba el cliente (el borrado bloquea la fila). Quien
    // llamó NO debe seguir: crearía un SetupIntent o una suscripción para un negocio que ya no existe.
    throw new AppError(`El negocio ${venueId} ya no existe.`, 404, true, 'VENUE_NOT_FOUND')
  }

  logger.info(`✅ Created Stripe customer ${customer.id} for venue ${venueId}`)
  return customer.id
}

/**
 * Planes libres C6b (r19 #4, r20 #4): retira el perfil de Stripe de hoy si sigue siendo `customerId` (la misma escritura condicionada de
 * siempre) y, en esa misma escritura, lo archiva en `stripeCustomerIdsAnteriores`: sólo quien logra retirarlo lo archiva, una vez. Lo
 * usan el alta (`soltarClienteBorrado`) y el aviso (`handleCustomerDeleted`); la conciliación de prepagos sigue leyendo sus facturas.
 */
export async function retirarPerfilDeStripe(
  db: Pick<Prisma.TransactionClient, 'venue'>,
  venueId: string,
  customerId: string,
): Promise<boolean> {
  const { count } = await db.venue.updateMany({
    where: { id: venueId, stripeCustomerId: customerId },
    data: { stripeCustomerId: null, stripeCustomerIdsAnteriores: { push: customerId } },
  })
  return count === 1
}

/**
 * Las funciones que viven en Stripe: las activas, menos los códigos de piloto (D5 · bloque P), que no se venden y nunca llevan
 * producto ni precio. El arranque (`stripe-sync.startup.ts`) cuenta con el mismo filtro.
 */
const funcionesPorSincronizar = () => ({ active: true, code: { notIn: [...CODIGOS_DE_PILOTO] } })

/** Las funciones que SON un plan: su nombre en Stripe lo escribe `escribirNombreDelPlan` (planes editables, B1). */
const TIER_DEL_PLAN: Record<string, 'PRO' | 'PREMIUM' | undefined> = { PLAN_PRO: 'PRO', PLAN_PREMIUM: 'PREMIUM' }

/** Planes editables F2 (Task 9): la versión de las funciones que se vende hoy, leída sin caché (compra sin cotización o cambio de plan). */
export async function versionDeFuncionesVigente(): Promise<number> {
  return (await repartosPublicados({ sinCache: true })).vigente
}

/**
 * Task 9: lo que la fila de `tier` escribe de su versión de entrada al ligarse a una suscripción (vacío = no la toca) y, si el plan
 * se cambió fuera de Avoqado, con qué versión entró: la vigente al DETECTARLO. Nunca la de la fecha del aviso (Codex b23 #5): un aviso
 * viejo de la misma suscripción que llega primero lee de Stripe el plan nuevo y fijaría una entrada anterior al cambio (funciones
 * que nunca se compraron). Detectarlo tarde sólo puede dar de menos. En una suscripción NUEVA o TRASLADADA siempre se escribe: la de
 * una suscripción anterior no se hereda.
 */
async function escrituraDeEntrada(
  fila: { tier: 'PRO' | 'PREMIUM'; llegada: Llegada; guardada: number | null },
  metadata: Stripe.Metadata | null | undefined,
): Promise<{ data: { planOfferVersionNumber?: number | null }; fueraDeAvoqado: number | null }> {
  const e = entradaDeLaFila(fila.tier, fila.llegada, metadata)
  if (e.tipo === 'CONSERVAR') return { data: {}, fueraDeAvoqado: null }
  let version = e.tipo === 'ESCRIBIR' ? e.version : null
  if (e.tipo === 'FUERA_DE_AVOQADO') {
    // ponytail: lectura de la oferta dentro de la transacción del ligado; sólo en el camino raro (plan cambiado a mano en Stripe).
    version = (await repartosPublicados({ sinCache: true })).vigente
  }
  const escribe = fila.llegada !== 'MISMA' || version !== fila.guardada
  return { data: escribe ? { planOfferVersionNumber: version } : {}, fueraDeAvoqado: e.tipo === 'FUERA_DE_AVOQADO' ? version : null }
}

/**
 * Sync features to Stripe products and prices
 * Creates or updates Stripe products/prices for each feature
 *
 * @returns Array of synced features with Stripe IDs
 */
export async function syncFeaturesToStripe(): Promise<Feature[]> {
  const features = await prisma.feature.findMany({
    where: funcionesPorSincronizar(),
  })

  logger.info(`🔄 Syncing ${features.length} features to Stripe...`)

  for (const feature of features) {
    try {
      let productId = feature.stripeProductId
      let priceId = feature.stripePriceId
      const tierDelPlan = TIER_DEL_PLAN[feature.code]

      // Create or update Stripe product (with retry)
      if (!productId) {
        const product = await retry(
          () =>
            stripe.products.create({
              name: feature.name,
              description: feature.description || undefined,
              metadata: {
                featureId: feature.id,
                featureCode: feature.code,
              },
            }),
          {
            retries: 3,
            shouldRetry: shouldRetryStripeError,
            context: 'stripe.createProduct',
          },
        )
        productId = product.id
        logger.info(`  ✅ Created Stripe product ${productId} for feature ${feature.code}`)
      } else if (tierDelPlan) {
        // 🔴 Planes editables (B1): el nombre del producto de Pro y Premium. Sin versión del editor (o si no se pudo leer la vigente)
        // es el `products.update` de B0, tal cual: nombre y descripción del catálogo, el mismo `retry` y sin opciones de petición;
        // después, una revisión bajo `plan-offer-nombre` escribe el nombre de la vigente si en medio se publicó uno. Con una vigente
        // dueña del nombre, se escribe el suyo bajo ese candado (así esta sincronización no deshace un renombre publicado). Si Stripe
        // rechaza el update, el error llega al `catch` de abajo como en B0 (se salta el precio de este plan). Import perezoso: el
        // escritor importa este módulo.
        const { escribirNombreDelPlan } = await import('./billing/nombreDelPlanEnStripe')
        const estado = await escribirNombreDelPlan(tierDelPlan, 'SYNC', {
          nombre: feature.name,
          descripcion: feature.description,
          productId,
        })
        if (estado === 'FALLO')
          logger.warn(
            `  ⚠️ Stripe product ${productId} for feature ${feature.code}: name NOT written (the plan offer owns it; the rename job writes it)`,
          )
        else logger.info(`  ✅ Updated Stripe product ${productId} for feature ${feature.code}`)
      } else {
        await retry(
          () =>
            stripe.products.update(productId!, {
              name: feature.name,
              description: feature.description || undefined,
            }),
          {
            retries: 3,
            shouldRetry: shouldRetryStripeError,
            context: 'stripe.updateProduct',
          },
        )
        logger.info(`  ✅ Updated Stripe product ${productId} for feature ${feature.code}`)
      }

      // Create or update Stripe price (with retry)
      if (!priceId) {
        const price = await retry(
          () =>
            stripe.prices.create({
              product: productId!,
              unit_amount: Math.round(feature.monthlyPrice.toNumber() * 100), // Convert to cents
              currency: 'mxn',
              recurring: {
                interval: 'month',
              },
              metadata: {
                featureId: feature.id,
                featureCode: feature.code,
              },
            }),
          {
            retries: 3,
            shouldRetry: shouldRetryStripeError,
            context: 'stripe.createPrice',
          },
        )
        priceId = price.id
        logger.info(`  ✅ Created Stripe price ${priceId} for feature ${feature.code}`)
      }

      // Update feature with Stripe IDs
      await prisma.feature.update({
        where: { id: feature.id },
        data: {
          stripeProductId: productId,
          stripePriceId: priceId,
        },
      })
    } catch (error) {
      logger.error(`❌ Error syncing feature ${feature.code} to Stripe:`, error)
    }
  }

  // Return updated features
  return prisma.feature.findMany({
    where: funcionesPorSincronizar(),
  })
}

/**
 * Create trial subscriptions for selected features
 *
 * @param customerId - Stripe customer ID
 * @param venueId - Venue ID
 * @param featureCodes - Array of feature codes to subscribe to
 * @param trialPeriodDays - Number of trial days (default: 5)
 * @param venueName - Optional venue name for identification
 * @param venueSlug - Optional venue slug for identification
 * @param paymentMethodId - Optional Stripe payment method ID to use for subscription
 * @returns Created subscription IDs
 */
/**
 * ¿Este error de Stripe AFIRMA que el objeto no existe?
 *
 * 🔴 11ª auditoría de Codex (19-sep). Sólo `resource_missing` (404) lo afirma. Un
 * `StripeConnectionError`, un 500 o un timeout dicen «no pude consultarlo», que es una cosa
 * MUY distinta: tratarlos como «no existe» llevaba a crear una suscripción NUEVA teniendo una
 * viva, y a sustituir el vínculo local por el de la nueva — dos suscripciones cobrándole al
 * mismo negocio y la vieja sin que nada local la apuntara.
 */
export function stripeAfirmaQueNoExiste(error: unknown): boolean {
  const e = error as { code?: string; statusCode?: number; type?: string } | null
  if (!e) return false
  return e.code === 'resource_missing' || (e.type === 'StripeInvalidRequestError' && e.statusCode === 404)
}

/**
 * Opciones de cada llamada a Stripe hecha CON el candado de compra tomado: tiempo máximo propio y sin
 * los reintentos internos del SDK (80 s × 2 por defecto), para que el peor caso quepa en la
 * transacción. Los reintentos los decide `retry`, con la llave de idempotencia de la invocación.
 */
export const STRIPE_DENTRO_DEL_CANDADO = { timeout: 15_000, maxNetworkRetries: 0 } as const

export async function createTrialSubscriptions(
  customerId: string,
  venueId: string,
  featureCodes: string[],
  trialPeriodDays: number = 5,
  venueName?: string,
  venueSlug?: string,
  paymentMethodId?: string,
): Promise<string[]> {
  // 🔴 Lo Premium por regla sin catálogo (hoy el conector Shopify) no se contrata suelto NUNCA, con la venta suelta abierta o
  // cerrada: aquí pasan también la conversión de demos y el onboarding. Antes de cualquier llamada a Stripe.
  const sinCatalogo = featureCodes.filter(code => (PREMIUM_ONLY_SIN_CATALOGO as readonly string[]).includes(code))
  if (sinCatalogo.length > 0) {
    throw new BadRequestError(`Esta función no se contrata como función suelta (${sinCatalogo.join(', ')}).`, 'FEATURE_NO_SE_VENDE_SUELTA')
  }

  // 🔴 Venta suelta CERRADA (founder, 21-sep): el candado vive AQUÍ, en el único punto que crea
  // suscripciones sueltas, para que ningún camino —de hoy o futuro— se lo salte.
  if (!ventaSueltaAbierta()) {
    throw new Error('La venta de funciones sueltas está cerrada por ahora; se contratan con nuestro equipo.')
  }

  logger.info(`🎯 Creating trial subscriptions for venue ${venueId}, features: ${featureCodes.join(', ')}`, {
    paymentMethodId: paymentMethodId || 'default',
  })

  // Get venue info if not provided
  let venueNameToUse = venueName
  let venueSlugToUse = venueSlug
  if (!venueName || !venueSlug) {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { name: true, slug: true },
    })
    if (venue) {
      venueNameToUse = venueNameToUse || venue.name
      venueSlugToUse = venueSlugToUse || venue.slug
    }
  }

  const features = await prisma.feature.findMany({
    where: {
      code: { in: featureCodes },
      active: true,
      stripePriceId: { not: null },
    },
  })

  if (features.length === 0) {
    throw new Error('No valid features found to subscribe')
  }

  const subscriptionIds: string[] = []
  const errors: { featureCode: string; error: Error }[] = []
  // Planes editables F2 (Task 9): si por aquí llega un PLAN (compra sin cotización), entra con la vigente leída antes de crear.
  const versionDeFunciones = features.some(f => TIER_DEL_PLAN[f.code]) ? await versionDeFuncionesVigente() : null

  // Create individual subscription for each feature
  for (const feature of features) {
    const tierDelPlan = TIER_DEL_PLAN[feature.code]
    // 🔴 Lo que ESTA llamada crea en Stripe es suyo y de nadie más (Codex, 21-sep, ronda 4): si algo
    // falla antes de quedar ligado, se cancela aquí. La llave de idempotencia es de esta invocación
    // —nunca se deriva del vínculo leído— así que ninguna otra compra puede recibir esta misma
    // suscripción, y compensarla no toca la de nadie.
    let creadaAqui: string | null = null
    try {
      const claveDelCandado = `venue-feature-sub:${venueId}:${feature.id}`
      const llaveDeEstaCompra = `${claveDelCandado}:${randomUUID()}`
      const crearSuscripcion = async (): Promise<Stripe.Subscription> => {
        const creada = await retry(
          () =>
            stripe.subscriptions.create(
              {
                customer: customerId,
                items: [{ price: feature.stripePriceId! }],
                trial_period_days: trialPeriodDays,
                description: venueNameToUse ? `${feature.name} - ${venueNameToUse}` : undefined,
                ...(paymentMethodId && { default_payment_method: paymentMethodId }),
                metadata: {
                  venueId,
                  featureId: feature.id,
                  featureCode: feature.code,
                  ...(venueNameToUse && { venueName: venueNameToUse }),
                  ...(venueSlugToUse && { venueSlug: venueSlugToUse }),
                  ...(tierDelPlan && metadataDeFunciones(versionDeFunciones!, tierDelPlan)),
                },
                // Stripe debe REINTENTAR la misma invoice en lugar de crear nuevas.
                collection_method: 'charge_automatically',
                // Sin cobro automático al crear: si hubiera que compensar, no hay cargo que devolver.
                payment_behavior: 'default_incomplete',
                payment_settings: {
                  save_default_payment_method: 'on_subscription',
                  payment_method_types: ['card'],
                },
              },
              // Sólo deduplica los REINTENTOS de red de esta misma llamada. Tiempo máximo propio y sin
              // reintentos internos del SDK (80 s × 2 por defecto): todo tiene que caber en la transacción.
              { idempotencyKey: llaveDeEstaCompra, ...STRIPE_DENTRO_DEL_CANDADO },
            ),
          { retries: 2, shouldRetry: shouldRetryStripeError, context: 'stripe.createSubscription' },
        )
        creadaAqui = creada.id
        return creada
      }

      // 🔴 Dos compras de la MISMA función se SERIALIZAN (Codex, 21-sep, #2 y ronda 4). El candado
      // cubre leer → crear o reusar → ligar: la segunda compra espera y lee lo que dejó la primera.
      // Deduplicar con una llave compartida entre compras reabría tres huecos (cuerpo guardado de una
      // suscripción ya cancelada, `idempotency_error` al cambiar de tarjeta, y compensar la ajena).
      const { subscription, isActive } = await prisma.$transaction(
        async tx => {
          // 🔴 SIN espera (Codex, ronda 5, P2-7): esperar el candado retenía una conexión del pool por
          // cada compra encolada detrás de una llamada a Stripe. La segunda compra falla YA y reintenta.
          const [{ tomado }] = await tx.$queryRaw<
            { tomado: boolean }[]
          >`SELECT pg_try_advisory_xact_lock(hashtextextended(${claveDelCandado}, 0)) AS tomado`
          if (!tomado) {
            throw new Error(`Ya hay una compra de ${feature.name} en curso para este negocio. Espera unos segundos y vuelve a intentarlo.`)
          }

          const existingVenueFeature = await tx.venueFeature.findUnique({
            where: {
              venueId_featureId: {
                venueId,
                featureId: feature.id,
              },
            },
            select: {
              id: true,
              stripeSubscriptionId: true,
              planOfferVersionNumber: true,
            },
          })
          const previa = existingVenueFeature?.stripeSubscriptionId ?? null

          let subscription: Stripe.Subscription

          if (previa) {
            // VenueFeature exists with a subscription - check if it's still valid
            logger.info(`  🔍 Found existing subscription ${previa} for feature ${feature.code}`)

            try {
              // Retrieve the existing subscription from Stripe
              const existingSubscription = await stripe.subscriptions.retrieve(previa, {}, STRIPE_DENTRO_DEL_CANDADO)

              // If subscription is incomplete or past_due, reuse it and attempt payment
              if (existingSubscription.status === 'incomplete' || existingSubscription.status === 'past_due') {
                logger.info(`  ♻️ Reusing existing ${existingSubscription.status} subscription ${existingSubscription.id}`)
                subscription = existingSubscription

                // ✅ FIX: Attempt to charge the latest invoice immediately
                // This triggers webhooks and provides immediate feedback
                try {
                  const latestInvoice = existingSubscription.latest_invoice
                  if (latestInvoice) {
                    const invoiceId = typeof latestInvoice === 'string' ? latestInvoice : latestInvoice.id
                    logger.info(`  💳 Attempting to charge invoice ${invoiceId}...`)

                    // Attempt payment - this will trigger webhooks (success or failure)
                    const paidInvoice = await stripe.invoices.pay(invoiceId, {}, STRIPE_DENTRO_DEL_CANDADO)

                    if (paidInvoice.status === 'paid') {
                      logger.info(`  ✅ Payment successful! Invoice ${invoiceId} paid`)
                    } else {
                      logger.warn(`  ⚠️ Payment incomplete. Invoice ${invoiceId} status: ${paidInvoice.status}`)
                    }
                  }
                } catch (paymentError: any) {
                  // Payment failed - this is expected, webhook will handle it
                  logger.warn(`  ❌ Payment failed: ${paymentError.message}`)
                  logger.warn(`  📧 User will receive email notification to update payment method`)
                  // Don't throw - feature should show as inactive, but record should be created
                }

                // 🔴 «¿Quedó activa?» se decide con el estado VIGENTE, no con la foto de antes de pagar
                // (Codex, 21-sep, #7). Con la vieja (`past_due`) se escribía `active:false` y se pisaba
                // lo que el webhook acababa de activar al cobrarse la factura: pagaba y perdía el acceso.
                //
                // 🔴 Y si la relectura FALLA no se escribe nada (Codex, ronda 5, P1-6): la foto de antes de
                // pagar dice `past_due` y pisaría con `active:false` la fila que el webhook del cobro ya
                // activó. Sin estado vigente no hay veredicto: se aborta y manda el webhook.
                try {
                  subscription = await stripe.subscriptions.retrieve(existingSubscription.id, {}, STRIPE_DENTRO_DEL_CANDADO)
                } catch (lecturaError: any) {
                  logger.warn(`  ⚠️ No se pudo releer la suscripción tras el pago; no se toca el vínculo`, {
                    subscriptionId: existingSubscription.id,
                    error: lecturaError?.message,
                  })
                  throw new Error(
                    `Se intentó cobrar la factura pendiente de ${feature.name} pero no pudimos confirmar el resultado; se reflejará en unos minutos.`,
                  )
                }
              } else if (existingSubscription.status === 'canceled') {
                // If canceled, create a new one
                logger.info(`  🆕 Existing subscription canceled, creating new one`)
                subscription = await crearSuscripcion()
              } else {
                // Active subscription - reuse it
                logger.info(`  ✅ Reusing existing active subscription ${existingSubscription.id}`)
                subscription = existingSubscription
              }
            } catch (error: any) {
              // 🔴 Sólo se crea otra si Stripe AFIRMA que la anterior no existe. Cualquier otro error
              // («no pude consultarla») se propaga: el feature queda sin suscripción y alguien lo
              // reintenta, que es infinitamente mejor que dejar DOS cobrando.
              if (!stripeAfirmaQueNoExiste(error)) {
                logger.error(`  🚨 No se pudo consultar la suscripción ${previa}: NO se crea otra`, {
                  venueId,
                  featureCode: feature.code,
                  subscriptionId: previa,
                  errorType: error?.type,
                  errorCode: error?.code,
                  statusCode: error?.statusCode,
                })
                throw error
              }
              // Subscription not found in Stripe - create new one
              logger.warn(`  ⚠️ Subscription ${previa} not found in Stripe, creating new one`)
              subscription = await crearSuscripcion()
            }
          } else {
            // No existing VenueFeature or no subscription - create new subscription
            logger.info(`  🆕 Creating new subscription for feature ${feature.code}`)
            subscription = await crearSuscripcion()
          }

          // Create or update VenueFeature record
          // endDate logic:
          // - If trialPeriodDays > 0: set endDate to trial end (trial subscription)
          // - If trialPeriodDays = 0: set endDate to null (paid subscription, no trial)
          const endDate =
            trialPeriodDays > 0
              ? (() => {
                  const date = new Date()
                  date.setDate(date.getDate() + trialPeriodDays)
                  return date
                })()
              : null

          // Active logic:
          // - If trialPeriodDays > 0: active=true (trial, no payment required yet)
          // - If subscription.status is 'active' or 'trialing': active=true (already paid/valid in Stripe)
          // - Otherwise: active=false (wait for payment confirmation via webhook)
          const isActive = trialPeriodDays > 0 || subscription.status === 'active' || subscription.status === 'trialing'

          // 🔴 Una suscripción NUEVA, o una que Stripe ya da por cobrada, no arrastra la cobranza del
          // ciclo anterior (Codex, 21-sep, R4-7). La suspensión que dejó el job de impago seguía en la
          // fila y el resolver negaba el acceso que el cliente acababa de pagar. Si la reusada SIGUE
          // atrasada, las banderas se quedan: la cobranza está viva.
          const cobranzaAlDia = subscription.id === creadaAqui || subscription.status === 'active' || subscription.status === 'trialing'

          // 🔴 El vínculo sólo se escribe si sigue apuntando a la suscripción que se LEYÓ (Codex,
          // 21-sep, #2). El candado serializa las compras; el CAS cubre a los escritores que no lo
          // toman (webhooks, superadmin, jobs).
          // Task 9: la fila de un PLAN recuerda con qué versión entró (la reusada es la misma suscripción: no la toca).
          const entrada = tierDelPlan
            ? await escrituraDeEntrada(
                {
                  tier: tierDelPlan,
                  llegada: subscription.id === creadaAqui ? 'NUEVA' : 'MISMA',
                  guardada: existingVenueFeature?.planOfferVersionNumber ?? null,
                },
                subscription.metadata,
              )
            : null
          const datosDelVinculo = {
            active: isActive,
            monthlyPrice: feature.monthlyPrice,
            startDate: new Date(),
            endDate,
            stripeSubscriptionId: subscription.id,
            stripePriceId: feature.stripePriceId,
            ...(cobranzaAlDia && { suspendedAt: null, gracePeriodEndsAt: null, paymentFailureCount: 0 }),
            ...entrada?.data,
          }
          if (existingVenueFeature) {
            const { count } = await tx.venueFeature.updateMany({
              where: { id: existingVenueFeature.id, stripeSubscriptionId: previa },
              data: datosDelVinculo,
            })
            if (count === 0) throw new Error(`Otro proceso cambió el vínculo de ${feature.code} mientras se contrataba`)
          } else {
            // Un P2002 aquí sólo puede venir de un escritor sin candado; aborta la transacción y se
            // reporta como fallo (la compensación de abajo decide si cancelar lo creado).
            await tx.venueFeature.create({ data: { venueId, featureId: feature.id, ...datosDelVinculo } })
          }

          return { subscription, isActive }
        },
        // El candado se sostiene durante las llamadas a Stripe. Peor caso: releer (15 s) + crear con 3
        // intentos de 15 s y 3 s de espera ≈ 63 s; o releer + pagar + releer = 45 s. 90 s deja margen.
        { maxWait: 10_000, timeout: 90_000 },
      )

      subscriptionIds.push(subscription.id)
      if (isActive) {
        const reason = trialPeriodDays > 0 ? 'trial' : subscription.status === 'active' ? 'already paid' : subscription.status
        logger.info(`  ✅ Subscription ${subscription.id} for feature ${feature.code} is ACTIVE (reason: ${reason})`)
      } else {
        logger.info(
          `  ⏳ Created subscription ${subscription.id} for feature ${feature.code} (active=false, waiting for payment confirmation)`,
        )

        // ✅ FIX: For non-trial subscriptions (trialPeriodDays=0), immediately attempt to charge the invoice
        // This prevents the "two-click" issue where users had to subscribe twice to complete payment
        if (trialPeriodDays === 0 && subscription.status === 'incomplete') {
          try {
            const latestInvoice = subscription.latest_invoice
            if (latestInvoice) {
              const invoiceId = typeof latestInvoice === 'string' ? latestInvoice : latestInvoice.id
              logger.info(`  💳 Attempting to charge invoice ${invoiceId} immediately...`)

              // Attempt payment - this triggers webhooks and provides immediate feedback
              const paidInvoice = await stripe.invoices.pay(invoiceId)

              if (paidInvoice.status === 'paid') {
                // ✅ FIX BUG #2: Immediately activate feature instead of waiting for webhook
                // Webhook can have 1-10 second latency, causing "pending" state after successful payment
                await prisma.venueFeature.update({
                  where: {
                    venueId_featureId: {
                      venueId,
                      featureId: feature.id,
                    },
                  },
                  data: {
                    active: true,
                    endDate: null,
                    startDate: new Date(),
                  },
                })
                logger.info(`  ✅ Payment successful! Invoice ${invoiceId} paid, feature IMMEDIATELY activated`)
              } else {
                logger.warn(`  ⚠️ Payment incomplete. Invoice ${invoiceId} status: ${paidInvoice.status}`)
              }
            }
          } catch (paymentError: any) {
            // Payment failed - this is expected for card errors
            // Webhook will handle the failure notification, don't block subscription creation
            logger.warn(`  ❌ Payment failed: ${paymentError.message}`)
            logger.warn(`  📧 User will receive email notification about payment failure`)
            // Don't throw - subscription record should exist even if payment fails
          }
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      logger.error(`  ❌ Error creating subscription for feature ${feature.code}: ${errorMessage}`)
      // 🔴 Lo creado aquí y NO ligado se cancela (Codex, 21-sep, R4-1). Se relee FUERA de la
      // transacción: si la escritura sí llegó a la base (el fallo vino después), la suscripción es
      // la del cliente y no se toca. Como se creó con `default_incomplete` y la primera factura aún
      // no se intentó cobrar, cancelarla no deja ningún cargo que devolver.
      const huerfana: string | null = creadaAqui
      if (huerfana) {
        let ligada: string | null | undefined
        try {
          // 🔴 Antes de releer se vuelve a tomar el MISMO candado, esperando (Codex, ronda 5, P1-5): si el
          // COMMIT de la transacción anterior sigue en vuelo, un SELECT suelto vería el vínculo viejo y
          // cancelaríamos una suscripción que sí quedó ligada. Postgres suelta el candado al terminar
          // esa transacción, así que tomarlo prueba que ya terminó. Espera acotada a 15 s.
          const vigente = await prisma.$transaction(async tx => {
            await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`venue-feature-sub:${venueId}:${feature.id}`}, 0))::text`
            return tx.venueFeature.findUnique({
              where: { venueId_featureId: { venueId, featureId: feature.id } },
              select: { stripeSubscriptionId: true },
            })
          })
          ligada = vigente?.stripeSubscriptionId ?? null
        } catch {
          ligada = undefined // no se sabe: no se cancela algo que quizá sí quedó ligado
        }
        if (ligada === undefined) {
          logger.error(`  🚨 No se pudo verificar si la suscripción ${huerfana} quedó ligada: revisar en Stripe`, {
            venueId,
            featureCode: feature.code,
            subscriptionId: huerfana,
          })
        } else if (ligada !== huerfana) {
          try {
            await stripe.subscriptions.cancel(huerfana)
            logger.warn(`  ↩️ Se canceló la suscripción ${huerfana}: se creó pero no quedó ligada`, { venueId, featureCode: feature.code })
          } catch (cancelError: any) {
            logger.error(`  🚨 Suscripción huérfana SIN cancelar: revisar en Stripe`, {
              venueId,
              featureCode: feature.code,
              subscriptionId: huerfana,
              error: cancelError?.message,
            })
          }
        }
      }
      errors.push({
        featureCode: feature.code,
        error: error instanceof Error ? error : new Error(errorMessage),
      })
    }
  }

  // If any subscriptions failed, throw error with details
  if (errors.length > 0) {
    const errorDetails = errors.map(e => `${e.featureCode}: ${e.error.message}`).join('; ')
    throw new Error(
      `Failed to create ${errors.length} subscription(s): ${errorDetails}. Please ensure you have a valid payment method attached.`,
    )
  }

  return subscriptionIds
}

export interface CreatePlanSubscriptionInput {
  venueId: string
  customerId: string
  /** La tarjeta del cobro. Obligatoria salvo con `sinTarjeta` (la prueba que se abre sin método de pago). */
  paymentMethodId?: string
  /**
   * Planes editables (B2, Task 6, §16, §18): la prueba SIN tarjeta. Exige `trialEnd` (si no, `Error` de programación, antes de
   * «pudo cobrarse»). No manda `default_payment_method`: al terminar, Stripe cobra la tarjeta que diga su jerarquía (la del
   * cliente, si la tiene) o, sin ninguna, la CANCELA (`trial_settings.end_behavior.missing_payment_method: 'cancel'`). Lleva la
   * metadata `sinTarjeta: 'true'`, la única marca que la reconoce (Ruling P6). El resto del cuerpo, el de hoy.
   */
  sinTarjeta?: boolean
  /**
   * B4 Task 2: el nombre del plan en la versión que cita esta compra (`displayName`). Sólo texto de la descripción de la suscripción
   * («Plan Avoqado <nombre>»); ningún consumidor la compara. Sin él, «Pro» / «Premium» como hoy.
   */
  planDisplayName?: string
  tierCode: PlanTierCode
  /**
   * Planes editables F2 (Task 9): la versión de las funciones con la que entra (metadata `planFeaturesVersion`). Con cotización o
   * aceptación, la que el dueño cotizó; sin ella (campaña, alta sin versión del editor), la vigente leída directo al crear. Nunca la
   * relee esta función.
   */
  planFeaturesVersion: number
  /** Precio de Stripe ya resuelto (`resolverPrecioDelPlan`): se cobra con éste, sin volver a listar la llave. */
  priceId: string
  interval: 'monthly' | 'annual'
  trialPeriodDays: number // 0 = pay-now (no trial), 30 = trial
  /**
   * Planes editables (B2): el fin de la prueba que firmó el comprobante. Con él se manda `trial_end` (en segundos) y **no**
   * `trial_period_days` (nunca días contados desde ahora), y cuenta como prueba para `paymentBehavior`,
   * `autenticarEnElNavegador` y `cancelAtTrialEnd`. Sin él, el cuerpo de hoy.
   */
  trialEnd?: Date
  coupon?: string // e.g. 'INTRO_PRO_3M' (PRO monthly pay-now only)
  /**
   * Planes editables (B2, b2-r9 #1): los `discounts` van SIEMPRE explícitos en los dos `create` — `[{ coupon }]` con el cupón,
   * o `''` sin él (la forma de `hybridProvision.service.ts`). Sin esta opción, el `discounts` de hoy (sólo con cupón).
   * 🔴 Ojo: según el SDK instalado (stripe 19, `SubscriptionsResource.d.ts`), un `discounts` vacío SÍ hereda el descuento del
   * cliente, así que `''` no lo impide. La protección real es el cierre del reto del banco (`primerCobroPagado.ts`): sólo acepta
   * un total menor por los descuentos que la propia factura declara (un descuento sólo baja el precio).
   */
  descuentosExplicitos?: true
  venueName?: string
  venueSlug?: string
  /**
   * Llave de idempotencia de Stripe (spec 2026-09-17 § 3.6). Sin ella, el `retry(3)` de abajo
   * puede crear DOS suscripciones cuando el primer intento se pierde en la red — hoy reintentar
   * NO es seguro. Con la llave, el reintento devuelve la misma.
   */
  idempotencyKey?: string
  /**
   * 🔴 `error_if_incomplete` hace que Stripe responda 402 y **no cree** la suscripción cuando el
   * primer cobro falla, en vez de crearla `incomplete`. Sin esto el `upsert` de abajo deja
   * `VenueFeature.active = true` con una tarjeta rechazada: el plan de pago regalado.
   * Sólo tiene sentido con `trialPeriodDays === 0`; con prueba no hay primer cobro.
   */
  paymentBehavior?: 'error_if_incomplete'
  /** Metadatos extra (campaña, intento) para poder RECUPERAR un resultado desconocido. */
  extraMetadata?: Record<string, string>
  /**
   * 🔴 Se invoca en el INSTANTE siguiente a crear la suscripción en Stripe, antes de cualquier
   * otra escritura. Existe porque entre el cargo y el retorno de esta función (y la entrega que el
   * llamador corre después) hay trabajo que puede fallar: si falla, el llamador nunca ve el id y pierde el
   * rastro del cobro que YA ocurrió — y su reintento acaba creando un segundo cargo (Codex,
   * 21-sep). Lo que este gancho haga NO puede tumbar el cobro: se invoca protegido.
   */
  alCrearEnStripe?: (subscriptionId: string) => Promise<void>
  /**
   * Se invoca JUSTO antes del POST a Stripe (Codex C15): la frontera entre «preparar» (catálogo, precio, reuso — un fallo
   * aquí es seguro: nada pudo cobrarse) y «pudo cobrarse». El llamador la usa para decidir qué suelta ante un error.
   */
  antesDeCobrar?: () => void
  /**
   * 🔴 D2 (18-oct): opt-in del alta corta. Si el banco pide autenticar el primer cobro (402 de `pideAutenticacion`), se
   * crea otra vez con `default_incomplete` y se devuelve el secreto para que el navegador muestre el reto. Sólo actúa
   * con `paymentBehavior: 'error_if_incomplete'` y `trialPeriodDays === 0`. `primerCobroEsperadoCents` viaja en la
   * metadata (el monto contra el que `activatePlan` exige la factura pagada); `terminarAntesDe` es un INSTANTE (ms de
   * `Date.now()`): el fin del candado de la regla común, no una duración.
   */
  autenticarEnElNavegador?: { primerCobroEsperadoCents: number; terminarAntesDe: number }
  /**
   * 🔴 Plan Básico (17-nov): la prueba de Pro TERMINA SOLA SIN COBRAR. Va en el MISMO create (`cancel_at_period_end: true`,
   * que en prueba corta al terminar la prueba) con `metadata.basicPlanChosen`. Sólo con `trialPeriodDays > 0`: sin prueba
   * cancelaría un plan pagado. Nunca se escribe sobre una suscripción que ya existe (el reuso de abajo la devuelve tal cual).
   */
  cancelAtTrialEnd?: boolean
}

/** Los códigos con que Stripe dice «el banco pide autenticar el primer cobro». El primero es el que devuelve la API
 * (medido el 18-oct con 3155 y 3184); el segundo, el de la tabla oficial de códigos. */
export const CODIGOS_PIDE_AUTENTICACION = ['subscription_payment_intent_requires_action', 'invoice_payment_intent_requires_action'] as const

/** ¿Es el 402 de «el banco pide autenticar» (y no un rechazo)? Sólo un error de tarjeta con uno de esos códigos. */
export function pideAutenticacion(error: unknown): boolean {
  const e = error as { type?: unknown; code?: unknown } | null | undefined
  return (e?.type === 'StripeCardError' || e?.type === 'card_error') && (CODIGOS_PIDE_AUTENTICACION as readonly unknown[]).includes(e.code)
}

/**
 * Lo que devuelve `createPlanSubscription`.
 *
 * 🔴 `reused` NO es cosmético, y por eso el tipo de retorno dejó de ser un `string`: cuando el
 * venue ya tenía suscripción, esta función devuelve la VIEJA e ignora `coupon`, `interval`,
 * `trialPeriodDays` y la llave de idempotencia. Quien cobra una oferta tiene que poder
 * distinguir «cobré» de «te devolví una suscripción que ya existía»: sin esa distinción,
 * `activate-plan` marcaría la redención APPLIED, consumiría un lugar del cupo y mandaría
 * «recibimos tu pago de $22» con **cero pesos cobrados**.
 */
export interface CreatePlanSubscriptionResult {
  subscriptionId: string
  reused: boolean
  /** La suscripción salió del 2.º intento (`default_incomplete`, D2): quien la entrega tiene que exigir el pago. */
  conAutenticacion?: true
  /** Quedó `incomplete`: el navegador confirma el primer pago con este secreto. 🔴 Nunca a un log. */
  requiereAutenticacion?: { clientSecret: string }
}

/**
 * Creates the venue's base-plan subscription (PLAN_PRO or PLAN_PREMIUM). Sibling of
 * createTrialSubscriptions but supports interval (monthly/annual price),
 * pay-now (trialPeriodDays:0), an intro coupon, and Stripe Tax (16% IVA).
 * Idempotent: reuses an existing subscription for the venue+tier if one already exists.
 */
/**
 * Escribe el ACCESO del plan (`VenueFeature`) y lo liga a su suscripción de Stripe.
 *
 * 🔴 Existe separada porque el cobro y el acceso son DOS escrituras, y entre ellas cabe un fallo.
 * `createPlanSubscription` la llama en el camino normal; el camino de RECUPERACIÓN de
 * `activate-plan` la llama también — si Stripe cobró y esta fila no llegó a escribirse, el reintento
 * encuentra la suscripción, se salta la creación, y sin esto el negocio queda **pagando sin acceso**
 * (auditoría de Codex, 18-sep). Los webhooks no lo reparan: buscan la fila y si no está, abandonan.
 *
 * Es idempotente por diseño (`upsert` sobre la llave única venue+feature): llamarla de más no hace
 * daño, y es justo lo que la vuelve segura de invocar en un camino de recuperación.
 */
/**
 * El estado VIGENTE de la suscripción en Stripe.
 *
 * 🔴 Es la única forma honesta de decidir si se activa o se levanta una suspensión. Deducirlo del
 * orden de los webhooks NO funciona, y costó cinco rondas de auditoría descubrir por qué:
 * `VenueFeature.suspendedAt` guarda la hora en que NOSOTROS procesamos el fallo, mientras que
 * `event.created` es la hora de Stripe. Son magnitudes distintas y ninguna precisión lo arregla.
 *
 * ⚠️ Devuelve el estado CRUDO a propósito, sin interpretarlo: quien llama decide qué estado
 * autoriza qué. `active` no significa «no debe nada» (puede haber una factura abierta); significa
 * que la suscripción está corriente. Y `trialing` es acceso legítimo sin pago, que sirve para una
 * primera activación pero no para levantar una suspensión por impago. (6ª auditoría de Codex.)
 *
 * Si Stripe no contesta, LANZA. ⚠️ El reintento NO lo hace Stripe: el controlador del webhook
 * devuelve 200 a propósito (`webhook.controller.ts:92`, «prevent retries»). Quien lo reintenta es
 * el cron `stripe-webhook-reconciliation`, que reprocesa las filas `FAILED` hasta
 * `STRIPE_WEBHOOK_MAX_RETRIES`.
 */
export async function estadoDeLaSuscripcion(subscriptionId: string, opciones?: Stripe.RequestOptions): Promise<Stripe.Subscription.Status> {
  return (await suscripcionVigente(subscriptionId, opciones)).status
}

/**
 * ¿Esta suscripción puede cobrar (o recuperarse y cobrar)? TRES respuestas, no dos (R0, Codex 21-sep):
 * `SI` para todo estado no terminal —también `past_due`, `unpaid`, `incomplete` y `paused`, que pueden
 * volver—; `NO` sólo si Stripe la da por terminada o AFIRMA que no existe; `INCIERTO` si no contestó.
 * Un `INCIERTO` nunca se trata como `NO`.
 */
export async function suscripcionPuedeCobrar(
  subscriptionId: string | null | undefined,
  opciones?: Stripe.RequestOptions,
): Promise<'SI' | 'NO' | 'INCIERTO'> {
  if (!subscriptionId) return 'NO'
  try {
    const estado = await estadoDeLaSuscripcion(subscriptionId, opciones)
    return estado === 'canceled' || estado === 'incomplete_expired' ? 'NO' : 'SI'
  } catch (error) {
    return stripeAfirmaQueNoExiste(error) ? 'NO' : 'INCIERTO'
  }
}

/**
 * 🔴 R0 (Codex, 21-sep): una escritura LOCAL que borra o apaga el vínculo de una suscripción que sigue
 * cobrando deja al negocio pagando sin acceso, o a la suscripción sin representación local. Se RECHAZA
 * —nunca se cancela por debajo: cancelar es otra operación, con su propio resultado—.
 */
export async function exigirSinObligacionViva(subscriptionId: string | null | undefined, accion: string): Promise<void> {
  const puede = await suscripcionPuedeCobrar(subscriptionId)
  if (puede === 'SI') {
    throw new AppError(
      `No se puede ${accion}: el negocio tiene una suscripción en Stripe que sigue cobrando (${subscriptionId}). Cancélala primero en Stripe, o haz el cambio desde el flujo de planes.`,
      409,
      true,
      'LIVE_SUBSCRIPTION_LINKED',
    )
  }
  if (puede === 'INCIERTO') {
    throw new AppError(
      'No pudimos confirmar el estado de la suscripción en Stripe. Inténtalo de nuevo en unos minutos.',
      503,
      true,
      'SUBSCRIPTION_STATE_UNVERIFIED',
    )
  }
}

/**
 * La suscripción VIGENTE, con los datos que hacen falta para escribir el acceso.
 *
 * 🔴 No basta el `status`: el `trial_end` del EVENTO también puede estar vencido. Un aviso atrasado
 * de `trialing` sobre un plan que hoy está pagado volvía a escribir el vencimiento viejo y, si ya
 * había pasado, le quitaba el acceso a quien paga. (8ª auditoría de Codex, 19-sep.)
 */
export async function suscripcionVigente(subscriptionId: string, opciones?: Stripe.RequestOptions): Promise<SuscripcionVigente> {
  const suscripcion = opciones
    ? await stripe.subscriptions.retrieve(subscriptionId, {}, opciones)
    : await stripe.subscriptions.retrieve(subscriptionId)
  return {
    status: suscripcion.status,
    trialEnd: suscripcion.trial_end ? new Date(suscripcion.trial_end * 1000) : null,
    terminadaEn: suscripcion.ended_at ? new Date(suscripcion.ended_at * 1000) : null,
    yaCancelo: !!(suscripcion.cancel_at_period_end || suscripcion.cancel_at),
    ultimaFactura: typeof suscripcion.latest_invoice === 'string' ? suscripcion.latest_invoice : (suscripcion.latest_invoice?.id ?? null),
    metadata: suscripcion.metadata ?? {},
    ...itemsDeSuscripcion(suscripcion),
  }
}

/** Estado, vencimiento e ítems de UNA misma consulta a Stripe: quien decide con uno no puede escribir con otra foto. */
export interface SuscripcionVigente {
  status: Stripe.Subscription.Status
  trialEnd: Date | null
  /** hz:e0fc2249:D1: cuándo terminó de verdad (`ended_at`), no cuándo se pidió cancelar (`canceled_at`). Nulo si sigue viva. */
  terminadaEn?: Date | null
  /** hz:126035cb:D25: la dueña ya la canceló y termina sola: no se le escribe para que pague y no pierda su plan. */
  yaCancelo?: boolean
  /** hz:e0fc2249:D1: su última factura (la única que la cancelación automática puede registrar como caso). */
  ultimaFactura?: string | null
  /** Task 9: la de la MISMA foto (lleva la versión de entrada de un cambio de plan que todavía no se ligó). */
  metadata?: Stripe.Metadata
  items: ItemDeSuscripcion[]
  /** `false` si Stripe dejó ítems fuera de la página: lo que vende no se conoce entero. */
  itemsCompletos: boolean
}

/** Los ítems de una suscripción, como los clasifica el núcleo de obligaciones (por precio, producto y lookup_key). */
function itemsDeSuscripcion(subscription: Stripe.Subscription): { items: ItemDeSuscripcion[]; itemsCompletos: boolean } {
  return {
    items: (subscription.items?.data ?? []).map(it => ({
      priceId: it.price?.id ?? '',
      productId: (typeof it.price?.product === 'string' ? it.price.product : (it.price?.product as { id?: string } | undefined)?.id) ?? '',
      lookupKey: it.price?.lookup_key ?? null,
    })),
    itemsCompletos: subscription.items?.has_more !== true,
  }
}

/** Tope de lectura del catálogo en la entrega: si no cabe entero, no se clasifica nada (mismo criterio del inventario). */
const TOPE_CATALOGO_DE_ENTREGA = 200

/**
 * El catálogo COMPLETO de cobro (Codex R11): todo `Feature` con producto de Stripe, no sólo los planes. Lo que el
 * catálogo reconoce deja de ser «desconocido», y por tanto la retirada demostrable puede correr.
 */
function catalogoCompleto(funciones: { code: string; stripeProductId: string | null }[]): CatalogoDeCobro {
  return {
    productoAFuncion: Object.fromEntries(funciones.filter(f => f.stripeProductId).map(f => [f.stripeProductId as string, f.code])),
    productosAjenos: new Set(),
  }
}

/** El catálogo de cobro de los PLANES (la clasificación por lookup_key cubre también los precios históricos). */
function catalogoDePlanes(planes: { code: string; stripeProductId: string | null }[]): CatalogoDeCobro {
  return {
    productoAFuncion: Object.fromEntries(planes.filter(p => p.stripeProductId).map(p => [p.stripeProductId as string, p.code])),
    productosAjenos: new Set(),
  }
}

/**
 * 🔴 Codex R13: ¿qué TIER vende hoy esta suscripción? Es la única fuente honesta de «qué se cobró» cuando el alta
 * recupera un cobro anterior: el formulario del reintento puede pedir otro plan, y contestarle con lo que pidió
 * anunciaba PREMIUM sobre un cobro PRO. `null` = no se pudo determinar (no se adivina).
 */
export async function tierQueVendeLaSuscripcion(subscription: Stripe.Subscription): Promise<Tier | null> {
  const { items, itemsCompletos } = itemsDeSuscripcion(subscription)
  if (!itemsCompletos) return null
  const planes = await prisma.feature.findMany({
    where: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } },
    select: { code: true, stripeProductId: true },
    take: 2,
  })
  const { proyecciones } = clasificarSuscripcion(items, catalogoDePlanes(planes))
  const tiers = proyecciones.flatMap(p => (p.tipo === 'PLAN' ? [p.tier] : []))
  return tiers.length === 1 ? tiers[0] : null
}

/**
 * 🔴 V5-A paso 6 (Codex, P1-3): ¿vende HOY esta suscripción exactamente ese plan, y nada más?
 *
 * Los manejadores viejos (`subscription.updated`, `invoice.payment_succeeded` y el barrido que los reusa) encuentran la
 * fila POR EL VÍNCULO. Si la suscripción cambió de plan, esa fila ya no la respalda: sólo cuando esto contesta que sí
 * pueden seguir escribiéndola. Si no, decide la entrega, que ve las dos filas bajo el candado del negocio.
 */
export async function suscripcionVendeElPlan(
  vigente: Pick<SuscripcionVigente, 'items' | 'itemsCompletos'>,
  planCode: string,
): Promise<boolean> {
  if (!vigente.itemsCompletos) return false
  const planes = await prisma.feature.findMany({
    where: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } },
    select: { code: true, stripeProductId: true },
    take: 2,
  })
  const { proyecciones } = clasificarSuscripcion(vigente.items, catalogoDePlanes(planes))
  return proyecciones.length === 1 && proyecciones[0].tipo === 'PLAN' && CODIGO_DEL_TIER[proyecciones[0].tier] === planCode
}

/** Lo mínimo que debe faltar para el fin de prueba al mandar el create (Codex b2-mac r4 #1). */
const MARGEN_DEL_FIN_DE_PRUEBA_AL_ENVIAR_MS = 60_000

export async function createPlanSubscription(input: CreatePlanSubscriptionInput): Promise<CreatePlanSubscriptionResult> {
  // Planes editables (B2): un fin de prueba del comprobante también es prueba. Sin él, las comprobaciones de hoy, literales.
  const conPrueba = !!input.trialEnd || input.trialPeriodDays > 0
  if (input.cancelAtTrialEnd && !conPrueba) {
    throw new Error('cancelAtTrialEnd sólo aplica a una prueba gratis (trialPeriodDays > 0)')
  }
  // B2 Task 6: errores de programación, antes de tocar nada (nada pudo cobrarse).
  if (input.sinTarjeta && !input.trialEnd) throw new Error('una prueba sin tarjeta necesita el fin de su prueba (trialEnd)')
  if (!input.sinTarjeta && !input.paymentMethodId) throw new Error('createPlanSubscription: falta el método de pago')
  const feature = await prisma.feature.findFirst({ where: { code: input.tierCode, active: true } })
  if (!feature) throw new Error(`Feature ${input.tierCode} not found or inactive`)

  // Idempotency: reuse existing subscription for this venue+feature.
  const existing = await prisma.venueFeature.findUnique({
    where: { venueId_featureId: { venueId: input.venueId, featureId: feature.id } },
    select: { stripeSubscriptionId: true },
  })
  // 🔴 Sólo se reusa lo que todavía puede cobrar: reusar una suscripción que Stripe ya dio por terminada cerraba el alta
  // con un plan muerto. Sin respuesta de Stripe no se decide a ciegas (ni reusar ni cobrar otra vez).
  const reusable = existing?.stripeSubscriptionId
    ? await suscripcionPuedeCobrar(existing.stripeSubscriptionId, STRIPE_DENTRO_DEL_CANDADO)
    : 'NO'
  if (reusable === 'INCIERTO') {
    throw new AppError(
      'No pudimos confirmar el estado de la suscripción en Stripe. Inténtalo de nuevo en unos minutos.',
      503,
      true,
      'SUBSCRIPTION_STATE_UNVERIFIED',
    )
  }
  if (existing?.stripeSubscriptionId && reusable === 'SI') {
    logger.info(`createPlanSubscription: reusing existing sub ${existing.stripeSubscriptionId} for venue ${input.venueId}`)
    // 🔴 Se DICE que se reusó. El llamador decide si eso es legítimo (un reintento idempotente
    // del mismo cobro) o si tiene que negarse a cerrar (una oferta que nunca se cobró).
    return { subscriptionId: existing.stripeSubscriptionId, reused: true }
  }

  const metadata: Record<string, string> = {
    venueId: input.venueId,
    featureId: feature.id,
    featureCode: feature.code,
    interval: input.interval,
    ...(input.venueName ? { venueName: input.venueName } : {}),
    ...(input.venueSlug ? { venueSlug: input.venueSlug } : {}),
    ...(input.extraMetadata ?? {}),
    ...(input.cancelAtTrialEnd ? { basicPlanChosen: 'true' } : {}),
    ...(input.sinTarjeta ? { sinTarjeta: 'true' } : {}),
    // Task 9: después de la extraMetadata, que no la pisa.
    ...metadataDeFunciones(input.planFeaturesVersion, input.tierCode === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO'),
  }
  const params: Stripe.SubscriptionCreateParams = {
    customer: input.customerId,
    items: [{ price: input.priceId }],
    ...(input.trialEnd ? { trial_end: Math.floor(input.trialEnd.getTime() / 1000) } : { trial_period_days: input.trialPeriodDays }),
    ...(input.sinTarjeta
      ? { trial_settings: { end_behavior: { missing_payment_method: 'cancel' as const } } }
      : { default_payment_method: input.paymentMethodId }),
    // No Stripe Tax: IVA is baked into the price (tax_behavior 'inclusive'), so we charge the
    // price as-is and the merchant remits/itemizes the IVA on their own CFDI factura.
    ...(input.descuentosExplicitos
      ? { discounts: input.coupon ? [{ coupon: input.coupon }] : '' }
      : input.coupon
        ? { discounts: [{ coupon: input.coupon }] }
        : {}),
    description: input.venueName
      ? `Plan Avoqado ${input.planDisplayName ?? planLabel(input.tierCode)} - ${input.venueName}`
      : `Plan Avoqado ${input.planDisplayName ?? planLabel(input.tierCode)}`,
    metadata,
    // 🔴 Sólo se manda con trial 0: con prueba gratis no hay primer cobro que pueda fallar.
    ...(input.paymentBehavior && !input.trialEnd && input.trialPeriodDays === 0 ? { payment_behavior: input.paymentBehavior } : {}),
    collection_method: 'charge_automatically',
    payment_settings: { save_default_payment_method: 'on_subscription', payment_method_types: ['card'] },
    ...(input.cancelAtTrialEnd ? { cancel_at_period_end: true } : {}),
  }

  // 🔴 Codex b2-mac r4 #1: el fin de prueba del comprobante se revisó al entrar, pero lo de arriba (y la autorización) puede tardar
  // minutos con Stripe lento. Justo antes del envío se vuelve a revisar: con menos de un minuto, Stripe lo rechazaría y el alta quedaría
  // «confirmando con el banco». Antes de `antesDeCobrar`: nada se mandó y quien llama suelta el lease.
  if (input.trialEnd && input.trialEnd.getTime() - Date.now() < MARGEN_DEL_FIN_DE_PRUEBA_AL_ENVIAR_MS) {
    throw new ConflictError('La cotización ya venció. Vuelve a cotizar.', 'QUOTE_EXPIRED')
  }
  input.antesDeCobrar?.()
  let subscription: Stripe.Subscription
  let conAutenticacion = false
  try {
    subscription = await retry(
      () =>
        stripe.subscriptions.create(
          params,
          // La llave hace que el `retry(3)` de arriba sea seguro: sin ella, un intento perdido en
          // la red y reintentado crea DOS suscripciones y DOS cobros.
          input.idempotencyKey ? { idempotencyKey: input.idempotencyKey, ...STRIPE_DENTRO_DEL_CANDADO } : STRIPE_DENTRO_DEL_CANDADO,
        ),
      { retries: 3, shouldRetry: shouldRetryStripeError, context: 'stripe.createPlanSubscription' },
    )
  } catch (error) {
    const autenticar = input.autenticarEnElNavegador
    // 🔴 Sin llave de idempotencia no hay #2 (Ruling 5): su `retry` podría mandar el mismo create dos veces sin nada que
    // lo deduplique. El 402 sale intacto, como sin la opción.
    if (
      !autenticar ||
      !input.idempotencyKey ||
      input.paymentBehavior !== 'error_if_incomplete' ||
      !!input.trialEnd ||
      input.trialPeriodDays !== 0 ||
      !pideAutenticacion(error)
    ) {
      throw error
    }
    const llaveDelReto = `${input.idempotencyKey}:autenticar`
    // 🔴 D2: el banco pide autenticar el primer cobro. Crear OTRA VEZ es seguro: ese 402 no deja nada vivo (ni
    // suscripción ni factura; sólo un PaymentIntent `canceled`, medido el 18-oct con 3155 y 3184), así que no hay
    // segundo cobro. Mismo cuerpo que el #1 (misma `planActivationKey`) salvo `default_incomplete`, el secreto expandido
    // y el monto prometido; llave propia, porque la del #1 ya quedó ligada a su 402.
    // 🔴 Tiempo (Codex r1 #4 y r2 #2): esto corre dentro del candado de la regla común, que ya gastó la consulta de
    // reuso, `prices.list` y el #1 con sus reintentos. Por eso no hay presupuesto fijo: CADA POST (el primero y su único
    // reintento) se mide contra `terminarAntesDe` justo antes de salir, dentro del callback y después de la espera del
    // `retry`. Medir en `shouldRetry` no basta: corre antes de esa espera. Este `Error` no es reintentable (sin `type`,
    // `code` ni `statusCode`): sale tal cual y el llamador lo trata como resultado desconocido.
    subscription = await retry(
      () => {
        // Escrito como «¿alcanza?» negado para que un plazo que no es número (NaN) falle cerrado (Ruling 5).
        if (!(autenticar.terminarAntesDe - Date.now() >= STRIPE_DENTRO_DEL_CANDADO.timeout)) {
          throw new Error('no quedó tiempo en el candado para el segundo intento')
        }
        return stripe.subscriptions.create(
          {
            ...params,
            metadata: { ...metadata, primerCobroEsperadoCents: String(autenticar.primerCobroEsperadoCents) },
            payment_behavior: 'default_incomplete',
            expand: ['latest_invoice.confirmation_secret'],
          },
          { idempotencyKey: llaveDelReto, ...STRIPE_DENTRO_DEL_CANDADO },
        )
      },
      { retries: 1, shouldRetry: shouldRetryStripeError, context: 'stripe.createPlanSubscription.autenticar' },
    )
    conAutenticacion = true
  }

  // 🔴 ANTES que cualquier otra escritura: el cargo ya ocurrió y el llamador necesita su rastro
  // aunque lo de abajo falle.
  if (input.alCrearEnStripe) {
    await input.alCrearEnStripe(subscription.id).catch(error => {
      logger.error('🚨 createPlanSubscription: el gancho posterior al cargo falló', {
        subscriptionId: subscription.id,
        venueId: input.venueId,
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  // Plan Básico: la tarjeta del alta queda como la del cliente, para que el clic del día 30 compre sin pedirla otra vez.
  // Es comodidad, no garantía: si falla, se registra y el alta sigue. (Sin tarjeta no hay qué fijar.)
  if (input.cancelAtTrialEnd && input.paymentMethodId) {
    await stripe.customers
      .update(input.customerId, { invoice_settings: { default_payment_method: input.paymentMethodId } }, STRIPE_DENTRO_DEL_CANDADO)
      .catch(error =>
        logger.warn('createPlanSubscription: no se pudo fijar la tarjeta predeterminada del cliente (Plan Básico)', {
          subscriptionId: subscription.id,
          venueId: input.venueId,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
  }

  // 🔴 V5-A paso 6: aquí sólo se COBRA. El acceso lo escribe `entregarSuscripcionDePlan`, que el llamador corre después
  // (fuera del candado de la regla común, que la entrega también toma).

  if (conAutenticacion && subscription.status === 'incomplete') {
    const factura = subscription.latest_invoice
    const clientSecret = typeof factura === 'object' ? factura?.confirmation_secret?.client_secret : undefined
    if (!clientSecret) throw new Error('la suscripción quedó incompleta sin secreto de confirmación')
    logger.info(`🔐 createPlanSubscription: ${subscription.id} espera que el banco autorice el primer cobro (venue ${input.venueId})`)
    return { subscriptionId: subscription.id, reused: false, conAutenticacion: true, requiereAutenticacion: { clientSecret } }
  }

  logger.info(
    `✅ createPlanSubscription: ${subscription.id} (${input.interval}, trial=${input.trialPeriodDays}d) for venue ${input.venueId}`,
  )
  // Del #2 sin reto (p. ej. factura de $0, `active`): aquí no se juzga el monto; lo exige `activatePlan` antes de entregar.
  return conAutenticacion
    ? { subscriptionId: subscription.id, reused: false, conAutenticacion: true }
    : { subscriptionId: subscription.id, reused: false }
}

/**
 * ¿Este método de pago pertenece al cliente de Stripe de ESTE local? (spec § 3.6, paso 4).
 *
 * 🔴 Sin esta comprobación, un `pm_` de otro cliente se manda como `default_payment_method` y
 * Stripe lo rechaza con un error que no dice nada útil — o peor, si el `pm_` fuera de un cliente
 * que sí controla el atacante, se le cobraría a la tarjeta equivocada.
 */
export async function assertPaymentMethodBelongsToCustomer(
  paymentMethodId: string,
  customerId: string,
): Promise<{ fingerprint: string | null }> {
  const pm = await stripe.paymentMethods.retrieve(paymentMethodId)
  if (pm.customer !== customerId) {
    throw new AppError('Ese método de pago no pertenece a este negocio', 400, true, 'PAYMENT_METHOD_MISMATCH')
  }
  return { fingerprint: pm.card?.fingerprint ?? null }
}

/** Base-plan tier code accepted by the plan checkout/subscription flows. */
export type PlanTierCode = 'PLAN_PRO' | 'PLAN_PREMIUM'

/**
 * Resolve the Stripe price lookup_key for a base-plan tier + interval, e.g.
 * (PLAN_PRO, 'annual') → 'plan_pro_annual', (PLAN_PREMIUM, 'monthly') → 'plan_premium_monthly'.
 * Single source of truth so checkout (and any future flow) stay in lockstep.
 */
export function planLookupKey(tierCode: PlanTierCode, interval: 'monthly' | 'annual'): string {
  const prefix = tierCode === 'PLAN_PREMIUM' ? 'plan_premium' : 'plan_pro'
  const suffix = interval === 'annual' ? 'annual' : 'monthly'
  return `${prefix}_${suffix}`
}

/** Human-friendly plan label for Stripe subscription descriptions. */
function planLabel(tierCode: PlanTierCode): string {
  return tierCode === 'PLAN_PREMIUM' ? 'Premium' : 'Pro'
}

export interface CreatePlanCheckoutSessionInput {
  venueId: string
  customerId: string
  /** Precio de Stripe ya resuelto y verificado (`resolverPrecioDelPlan`). */
  priceId: string
  interval: 'monthly' | 'annual'
  successUrl: string
  cancelUrl: string
  /** Base-plan tier to subscribe to. Defaults to PLAN_PRO for back-compat. */
  tierCode?: PlanTierCode
  /** B4 Task 2: el nombre del plan de la versión que cita la compra (sólo la descripción). Sin él, «Pro» / «Premium». */
  planDisplayName?: string
  venueName?: string
  venueSlug?: string
  /**
   * D3: fin de la prueba REGALADA del mismo plan. La prueba de Stripe termina ahí (primer cobro ese día) y no se aceptan
   * códigos promocionales: un cupón de N meses empezaría a contar hoy y se gastaría antes del primer cobro.
   */
  trialEnd?: Date
  /**
   * Planes editables F2 (Task 9): la versión de las funciones con la que entra la suscripción (metadata `planFeaturesVersion`, sólo
   * en la suscripción): la que la compra cita o, sin cotización, la vigente leída al abrir la sesión.
   */
  planFeaturesVersion: number
  /**
   * Planes editables (B2, Task 7): lo que la compra cita de su versión (`planOfferVersion`, `planOfferPrecioDe`). Va en la sesión y
   * en la suscripción, y nunca pisa lo nuestro (`kind`, `venueId`, `tierCode`, `interval`…). Sin ella, el cuerpo de siempre.
   */
  extraMetadata?: Record<string, string>
}

/**
 * Creates a Stripe Checkout Session (mode: 'subscription') for the venue's
 * base plan (PLAN_PRO or PLAN_PREMIUM) so the merchant can self-serve subscribe
 * via Stripe's hosted checkout. Resolves the price the same way createPlanSubscription
 * does, via lookup_key (plan_pro_* / plan_premium_*, monthly|annual). IVA is baked into
 * the price (tax_behavior 'inclusive'), so Stripe Tax is intentionally NOT enabled.
 * Returns the hosted-checkout URL the frontend redirects the browser to.
 */
export async function createPlanCheckoutSession(input: CreatePlanCheckoutSessionInput): Promise<string> {
  const tierCode: PlanTierCode = input.tierCode ?? 'PLAN_PRO'

  const feature = await prisma.feature.findFirst({ where: { code: tierCode, active: true } })
  if (!feature) throw new Error(`Feature ${tierCode} not found or inactive`)

  const nombreDelPlan = input.planDisplayName ?? planLabel(tierCode)
  const description = input.venueName ? `Plan Avoqado ${nombreDelPlan} - ${input.venueName}` : `Plan Avoqado ${nombreDelPlan}`

  const session = await retry(
    () =>
      stripe.checkout.sessions.create(
        {
          mode: 'subscription',
          customer: input.customerId,
          line_items: [{ price: input.priceId, quantity: 1 }],
          allow_promotion_codes: !input.trialEnd,
          // V5-A: sólo tarjeta (un pago diferido dejaría `active` sin haber cobrado) y caducidad de 30 min, el mínimo que
          // Stripe permite: una sesión que nadie abrió no queda viva para siempre.
          payment_method_types: ['card'],
          expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
          subscription_data: {
            description,
            ...(input.trialEnd ? { trial_end: Math.floor(input.trialEnd.getTime() / 1000) } : {}),
            metadata: {
              ...(input.extraMetadata ?? {}),
              kind: 'PLAN_CHECKOUT',
              venueId: input.venueId,
              tierCode,
              featureId: feature.id,
              featureCode: feature.code,
              interval: input.interval,
              ...(input.venueName ? { venueName: input.venueName } : {}),
              ...(input.venueSlug ? { venueSlug: input.venueSlug } : {}),
              ...metadataDeFunciones(input.planFeaturesVersion, tierCode === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO'),
            },
          },
          // `kind` la marca como NUESTRA para la regla común de compra, que expira las abiertas antes de abrir otra.
          metadata: {
            ...(input.extraMetadata ?? {}),
            kind: 'PLAN_CHECKOUT',
            venueId: input.venueId,
            tierCode,
            interval: input.interval,
          },
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
        },
        STRIPE_DENTRO_DEL_CANDADO,
      ),
    { retries: 3, shouldRetry: shouldRetryStripeError, context: 'stripe.createPlanCheckoutSession' },
  )

  if (!session.url) throw new Error('Stripe Checkout Session created without a URL')

  logger.info(`✅ createPlanCheckoutSession: ${session.id} (${tierCode}, ${input.interval}) for venue ${input.venueId}`)
  return session.url
}

export interface FulfillPlanCheckoutResult {
  venueId: string
  featureId: string
  featureCode: string
  subscriptionId: string
  endDate: Date | null
}

/**
 * Fulfills a completed base-plan Stripe Checkout Session (mode: 'subscription'),
 * for either tier (PLAN_PRO or PLAN_PREMIUM).
 *
 * The plan checkout (createPlanCheckoutSession) hands Stripe the subscription to create,
 * but nothing creates the local VenueFeature tier row — `handleSubscriptionUpdated`
 * keys off an EXISTING VenueFeature by stripeSubscriptionId and returns early when none
 * exists. This bridges that gap: on `checkout.session.completed` we look up the subscription
 * that Stripe just created and upsert the VenueFeature for the tier carried in the session
 * metadata, mirroring the exact upsert shape of `createPlanSubscription` so both code paths
 * converge on the same row.
 *
 * Idempotent: uses `prisma.venueFeature.upsert` on the (venueId, featureId) unique key, so a
 * re-delivered webhook (Stripe retries) is a no-op update, never a duplicate.
 *
 * Returns the resulting row identifiers so the webhook layer can broadcast `subscription.activated`,
 * or `null` when it can't be fulfilled (e.g. missing subscription id) — caller logs + skips.
 */
export async function fulfillPlanCheckout(
  session: Stripe.Checkout.Session,
  fechaDelAviso?: Date,
): Promise<FulfillPlanCheckoutResult | null> {
  const venueId = session.metadata?.venueId
  if (!venueId) {
    logger.warn('⚠️ fulfillPlanCheckout: session has no metadata.venueId — skipping', { sessionId: session.id })
    return null
  }

  // On a completed subscription-mode session, `subscription` is the created subscription id (string).
  let subscriptionId = typeof session.subscription === 'string' ? session.subscription : (session.subscription?.id ?? null)
  if (!subscriptionId) {
    // Defensive: re-fetch the session expanding the subscription in case it wasn't inlined.
    const full = await retry(() => stripe.checkout.sessions.retrieve(session.id, { expand: ['subscription'] }), {
      retries: 3,
      shouldRetry: shouldRetryStripeError,
      context: 'stripe.fulfillPlanCheckout.retrieveSession',
    })
    subscriptionId = typeof full.subscription === 'string' ? full.subscription : (full.subscription?.id ?? null)
  }
  if (!subscriptionId) {
    logger.warn('⚠️ fulfillPlanCheckout: completed session has no subscription id — skipping', {
      sessionId: session.id,
      venueId,
    })
    return null
  }

  return entregarSuscripcionDePlan({
    venueId,
    subscriptionId,
    detectedBy: 'checkout.session.completed',
    ...(fechaDelAviso ? { fechaDelAviso } : {}),
  })
}

const CODIGO_DEL_TIER: Record<Tier, PlanTierCode> = { PRO: 'PLAN_PRO', PREMIUM: 'PLAN_PREMIUM' }

/**
 * 🔴 V5-A (diseño v5.2): entrega una suscripción de PLAN sin pisar nunca otra obligación viva.
 *
 * Sustituye la lógica de `fulfillPlanCheckout`, que miraba sólo la fila del tier de la METADATA: con dos pestañas
 * pagadas, la segunda REAPUNTABA la fila a su suscripción y la primera quedaba cobrando sin representación. Ahora:
 *   - el tier sale del PRECIO vigente (la metadata queda vieja tras un cambio de plan);
 *   - se leen las filas de LOS DOS tiers ANTES de consultar Stripe (el CAS sobre `updatedAt` vigila la ventana buena);
 *   - `decidirEntregaDePlan` (núcleo puro, auditado) dice qué operación va en cada fila;
 *   - todo se aplica en UNA transacción con CAS; una obligación que no se puede representar queda en
 *     `BillingObligationConflict` (durable), y se audita después de confirmar;
 *   - si faltó una respuesta de Stripe, lo que sí se sabe se aplica y el evento se reprocesa (se lanza).
 */
export async function entregarSuscripcionDePlan(entrada: {
  venueId: string
  subscriptionId: string
  detectedBy: string
  /** `event.created` del aviso de Stripe, sólo para el rastro: la entrada de un cambio hecho fuera de Avoqado es la vigente al detectarlo. */
  fechaDelAviso?: Date
}): Promise<FulfillPlanCheckoutResult | null> {
  const { venueId, subscriptionId, detectedBy, fechaDelAviso } = entrada
  const reintentar = (motivo: string) => new Error(`entregarSuscripcionDePlan: ${motivo} de ${venueId}; se reintentará`)
  const LECTURA_EN_CANDADO = STRIPE_DENTRO_DEL_CANDADO

  type Salida =
    | { tipo: 'NADA' }
    /** 🔴 Codex R6: la suscripción no es de este negocio. No concede nada y no se registra como conflicto suyo. */
    | { tipo: 'AJENA'; venueDeLaMetadata: string | null; customerId: string | null }
    | { tipo: 'DESCONOCIDA'; conflictoCreado: boolean; proyecciones: unknown }
    | {
        tipo: 'DECIDIDA'
        decision: ReturnType<typeof decidirEntregaDePlan>
        concedido: FulfillPlanCheckoutResult | null
        conflictoCreado: boolean
        /** Task 9: el plan se cambió fuera de Avoqado; la fila entró con esta versión. */
        fueraDeAvoqado: { tier: Tier; entrada: number; metadata: Stripe.Metadata } | null
      }

  // 🔴 Todo bajo el candado del NEGOCIO (el mismo de la regla común), tomado ANTES de leer las filas y de consultar
  // Stripe (Codex, pasos 2-5, P1-1): dos entregas simultáneas de PRO y PREMIUM leían «no hay filas» y cada una creaba
  // la suya. El CAS sobre `updatedAt` se conserva frente a los escritores que todavía no comparten el candado.
  const salida: Salida = await prisma.$transaction(
    async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '15s'`
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`}))::text`

      // 1. Las filas de los DOS tiers, ANTES de Stripe.
      const planes = await tx.feature.findMany({
        where: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } },
        select: { id: true, code: true, monthlyPrice: true, stripeProductId: true },
        take: 2,
      })
      // 🔴 Codex R11: la entrega clasificaba con un catálogo de SÓLO los dos planes, así que una función normal
      // (Inventario) salía `DESCONOCIDO` y la retirada demostrable se saltaba: una fila PREMIUM ligada a una
      // suscripción que hoy vende PRO + Inventario conservaba PREMIUM. Se clasifica con el catálogo COMPLETO y
      // acotado —el mismo criterio del inventario de obligaciones—; la forma mixta se sigue bloqueando igual.
      const funcionesDelCatalogo = await tx.feature.findMany({
        where: { stripeProductId: { not: null } },
        select: { code: true, stripeProductId: true },
        orderBy: { id: 'asc' },
        take: TOPE_CATALOGO_DE_ENTREGA + 1,
      })
      if (funcionesDelCatalogo.length > TOPE_CATALOGO_DE_ENTREGA) throw reintentar('el catálogo es más grande de lo que se lee')
      const filas = await tx.venueFeature.findMany({
        where: { venueId, featureId: { in: planes.map(p => p.id) } },
        select: {
          id: true,
          featureId: true,
          active: true,
          stripeSubscriptionId: true,
          suspendedAt: true,
          gracePeriodEndsAt: true,
          paymentFailureCount: true,
          endDate: true,
          planOfferVersionNumber: true,
          updatedAt: true,
        },
        take: 2,
      })
      const planDeTier = (t: Tier) => planes.find(p => p.code === CODIGO_DEL_TIER[t])
      const filaDeTier = (t: Tier) => filas.find(f => f.featureId === planDeTier(t)?.id)
      // Ola 8 (Codex b1d r8 #1): en un negocio con contratos nuevos (la marca se lee abajo, bajo el candado de obligaciones), los
      // candados del plan se toman justo antes de la PRIMERA fila que se escribe —ya consultado Stripe: nunca se sostienen
      // mientras se espera la red— y, al final, `alTerminar` recalcula el tier de las apps viejas y el aviso del día. Sin la
      // marca, como hoy.
      let conContratosNuevos = false
      let candadosTomados = false
      const antesDeEscribir = async () => {
        if (!conContratosNuevos || candadosTomados) return
        candadosTomados = true
        await tomarCandadosDelPlan(tx, venueId, { esperar: true })
      }
      const alTerminar = async () => {
        if (!candadosTomados) return
        // Import perezoso: subscription.service ya importa este archivo.
        const { recalcularTrasElClasico } = await import('./superadmin/subscription.service')
        await recalcularTrasElClasico(tx, venueId)
      }
      const cas = async (fila: { id: string; updatedAt: Date }, data: Prisma.VenueFeatureUpdateManyMutationInput) => {
        await antesDeEscribir()
        const { count } = await tx.venueFeature.updateMany({ where: { id: fila.id, updatedAt: fila.updatedAt }, data })
        if (count === 0) throw reintentar('un registro de plan cambió mientras consultábamos Stripe')
      }

      // 2. El estado VIGENTE en Stripe y qué vende (por el precio, no por la metadata).
      const subscription = await retry(() => stripe.subscriptions.retrieve(subscriptionId, {}, LECTURA_EN_CANDADO), {
        retries: 2,
        shouldRetry: shouldRetryStripeError,
        context: 'stripe.entregarSuscripcionDePlan.retrieveSubscription',
      })
      const estado = clasificarEstado(subscription.status)
      const { items, itemsCompletos } = itemsDeSuscripcion(subscription)
      const { proyecciones } = clasificarSuscripcion(items, catalogoCompleto(funcionesDelCatalogo))
      const planesVendidos = proyecciones.flatMap(p => (p.tipo === 'PLAN' ? [p.tier] : []))
      const customerId = typeof subscription.customer === 'string' ? subscription.customer : (subscription.customer?.id ?? null)

      // 🔴 Codex R6: sólo se entrega lo que ES del negocio. Nuestras suscripciones llevan su `venueId` en la metadata
      // (la ponemos al crearlas); una vieja sin él se reconoce por el cliente de Stripe del negocio. Una ajena no concede
      // nada aquí ni se registra como conflicto de ESTE negocio: el 🚨 del log la señala.
      const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true, conContratosNuevos: true } })
      conContratosNuevos = venue?.conContratosNuevos === true
      const venueDeLaMetadata = subscription.metadata?.venueId
      const esDelNegocio = venueDeLaMetadata ? venueDeLaMetadata === venueId : !!customerId && customerId === venue?.stripeCustomerId
      if (!esDelNegocio) return { tipo: 'AJENA' as const, venueDeLaMetadata: venueDeLaMetadata ?? null, customerId }

      // Un ítem fuera de la página puede ser justo el incompatible: lo que no se vio entero no se entiende (Codex P2-7).
      if (!itemsCompletos || proyecciones.length !== 1 || planesVendidos.length !== 1) {
        // Una TERMINADA pierde el acceso de las filas que la ligan aunque no se sepa qué vendía (Codex, P2-5).
        if (estado === 'TERMINAL') {
          for (const f of filas) if (f.stripeSubscriptionId === subscriptionId && f.active) await cas(f, { active: false })
          // 🔴 Codex R12: y su conflicto pendiente se cierra — ya no cobra, así que no puede seguir bloqueando compras.
          await cerrarConflictoTerminado(tx, subscriptionId)
          await alTerminar()
          return { tipo: 'NADA' }
        }
        // Lo DEMOSTRABLE se retira aunque la suscripción quede en conflicto (Codex C10): con todos sus ítems leídos y
        // reconocidos, una fila ligada a ella cuyo tier ya no vende no está respaldada. Con un ítem desconocido no se sabe.
        if (itemsCompletos && !proyecciones.some(p => p.tipo === 'DESCONOCIDO')) {
          for (const t of ['PRO', 'PREMIUM'] as Tier[]) {
            const f = filaDeTier(t)
            if (f?.stripeSubscriptionId === subscriptionId && f.active && !planesVendidos.includes(t)) await cas(f, { active: false })
          }
        }
        await alTerminar()
        // Si no vende ningún plan, no es de este camino; si lo vende junto con otra cosa (o no se sabe qué vende), no se
        // representa y queda como conflicto: nunca se concede lo que no se entiende.
        if (itemsCompletos && planesVendidos.length === 0 && !proyecciones.some(p => p.tipo === 'DESCONOCIDO')) return { tipo: 'NADA' }
        const r = await registrarConflictoDeObligacion(tx, {
          venueId,
          subscriptionId,
          customerId,
          kind: 'UNKNOWN_PRODUCT',
          conflictsWith: [],
          detectedBy,
        })
        return { tipo: 'DESCONOCIDA', conflictoCreado: r === 'CREADO', proyecciones }
      }
      const tier = planesVendidos[0]
      const plan = planDeTier(tier)
      if (!plan) throw new Error(`Feature ${CODIGO_DEL_TIER[tier]} not found`)

      // 3. ¿Pueden cobrar los vínculos AJENOS que aparecen en las filas? (sin respuesta ⇒ INCIERTO, nunca terminado)
      const puedeCobrar: Record<string, Cobrable> = {}
      for (const f of filas) {
        if (f.stripeSubscriptionId && f.stripeSubscriptionId !== subscriptionId)
          puedeCobrar[f.stripeSubscriptionId] = await suscripcionPuedeCobrar(f.stripeSubscriptionId, LECTURA_EN_CANDADO)
      }

      // 4. Decidir con el núcleo auditado.
      const aFila = (t: Tier) => {
        const f = filaDeTier(t)
        return f ? { vinculo: f.stripeSubscriptionId, active: f.active } : undefined
      }
      const decision = decidirEntregaDePlan({
        subscriptionId,
        tier,
        estado,
        filas: { PRO: aFila('PRO'), PREMIUM: aFila('PREMIUM') },
        puedeCobrar,
      })

      // 5. Aplicar TODO con CAS. SOLTAR y RETIRAR van primero (el vínculo es único).
      const trialEnd = subscription.status === 'trialing' && subscription.trial_end ? new Date(subscription.trial_end * 1000) : null
      const stripePriceId = subscription.items?.data?.[0]?.price?.id ?? null
      const concesion = {
        active: true,
        stripeSubscriptionId: subscriptionId,
        stripePriceId,
        monthlyPrice: plan.monthlyPrice,
        endDate: trialEnd,
        trialEndDate: trialEnd,
        suspendedAt: null,
        gracePeriodEndsAt: null,
        paymentFailureCount: 0,
      }
      // Una obligación NUEVA en la fila (LIGAR/SUSTITUIR) arranca con su propia cobranza y vigencia: heredar el
      // `suspendedAt` o la gracia de la anterior haría que el job de cancelación cancelara la NUEVA (Codex, P1-2).
      const obligacionNueva = (activar: boolean) =>
        activar
          ? { ...concesion, stripeSubscriptionItemId: null }
          : {
              stripeSubscriptionId: subscriptionId,
              stripeSubscriptionItemId: null,
              stripePriceId,
              monthlyPrice: plan.monthlyPrice,
              active: false,
              endDate: null,
              trialEndDate: trialEnd,
              suspendedAt: null,
              gracePeriodEndsAt: null,
              paymentFailureCount: 0,
            }
      // 🔴 Codex C9: si ESTA suscripción ya estaba en la fila del otro tier, cambiar de precio la TRASLADA — no nace una
      // obligación nueva. Su cobranza viaja con ella, y una suspensión por impago sólo la levanta `active` (una prueba no
      // salda una deuda); limpiar sus marcas aquí le perdonaba el impago al cambiar de plan.
      const trasladada = filas.find(f => f.stripeSubscriptionId === subscriptionId && f.featureId !== plan.id)
      // Task 9: con qué versión entra la fila de `tier`, en CADA aviso (también en «mismo vínculo», Codex r4 A).
      const opDelTier = decision.filas[tier]?.op
      const llegada: Llegada | null =
        opDelTier === 'APLICAR_ESTADO'
          ? 'MISMA'
          : opDelTier === 'SUSTITUIR' || opDelTier === 'LIGAR'
            ? trasladada
              ? 'TRASLADO'
              : 'NUEVA'
            : null
      const entradaDelTier = llegada
        ? await escrituraDeEntrada({ tier, llegada, guardada: filaDeTier(tier)?.planOfferVersionNumber ?? null }, subscription.metadata)
        : { data: {}, fueraDeAvoqado: null }
      const datosDelDestino = (activar: boolean) => {
        if (!trasladada) return { data: { ...obligacionNueva(activar), ...entradaDelTier.data }, concede: activar }
        const levanta = activar && !(trasladada.suspendedAt && subscription.status !== 'active')
        if (levanta) return { data: { ...concesion, stripeSubscriptionItemId: null, ...entradaDelTier.data }, concede: true }
        return {
          data: {
            ...entradaDelTier.data,
            stripeSubscriptionId: subscriptionId,
            stripeSubscriptionItemId: null,
            stripePriceId,
            monthlyPrice: plan.monthlyPrice,
            // 🔴 codex r1 #5 (D4 + D6): la obligación viaja con su cobranza Y con su acceso. Escribir `active:false` aquí
            // le quitaba al negocio la gracia que le quedaba al cambiar de plan; una suspensión viaja igual (ya es `false`).
            active: trasladada.active,
            endDate: trasladada.endDate ?? null,
            trialEndDate: trialEnd,
            suspendedAt: trasladada.suspendedAt,
            gracePeriodEndsAt: trasladada.gracePeriodEndsAt,
            paymentFailureCount: trasladada.paymentFailureCount,
          },
          concede: false,
        }
      }
      const ordenDeOps = (['SOLTAR', 'RETIRAR_ACCESO', 'APLICAR_ESTADO', 'SUSTITUIR', 'LIGAR'] as const).flatMap(op =>
        (['PRO', 'PREMIUM'] as Tier[]).flatMap(t =>
          decision.filas[t]?.op === op ? [[t, decision.filas[t] as OperacionDeFila] as const] : [],
        ),
      )
      let concedido = false
      for (const [t, op] of ordenDeOps) {
        const fila = filaDeTier(t)
        if (op.op === 'SOLTAR') await cas(fila!, { stripeSubscriptionId: null, stripeSubscriptionItemId: null, active: false })
        else if (op.op === 'RETIRAR_ACCESO') await cas(fila!, { active: false })
        else if (op.op === 'APLICAR_ESTADO') {
          // Mismo vínculo: si habilita, se concede como siempre; si es recuperable, la cobranza (gracia, suspensión) la
          // gobierna su propio manejador y aquí no se toca. Y una suspensión por impago sólo la levanta `active`: una
          // prueba no salda una deuda (la misma regla de `veredictoDeActivacion` en los webhooks).
          const concede = estado === 'HABILITANTE' && !(fila!.suspendedAt && subscription.status !== 'active')
          const data = { ...(concede ? concesion : {}), ...entradaDelTier.data }
          if (Object.keys(data).length) await cas(fila!, data)
          if (concede) concedido = true
        } else {
          const { data, concede } = datosDelDestino(op.activar)
          if (fila) await cas(fila, data)
          else {
            await antesDeEscribir()
            // Otro escritor (sin este candado) creó la fila primero: la transacción ya quedó abortada, se reintenta entera.
            await tx.venueFeature.create({ data: { venueId, featureId: plan.id, ...data } }).catch(e => {
              throw (e as { code?: string })?.code === 'P2002' ? reintentar('otro evento creó el registro del plan') : e
            })
          }
          if (concede) concedido = true
        }
      }
      if (concedido) await cerrarConflictoEntregado(tx, subscriptionId)
      let conflictoCreado = false
      if (decision.conflictoCon?.length) {
        const r = await registrarConflictoDeObligacion(tx, {
          venueId,
          subscriptionId,
          customerId,
          kind: 'DUPLICATE_PLAN',
          conflictsWith: decision.conflictoCon,
          featureCode: CODIGO_DEL_TIER[tier],
          detectedBy,
        })
        conflictoCreado = r === 'CREADO'
      }
      await alTerminar()
      return {
        tipo: 'DECIDIDA',
        decision,
        conflictoCreado,
        concedido: concedido ? { venueId, featureId: plan.id, featureCode: plan.code, subscriptionId, endDate: trialEnd } : null,
        fueraDeAvoqado:
          entradaDelTier.fueraDeAvoqado === null
            ? null
            : { tier, entrada: entradaDelTier.fueraDeAvoqado, metadata: subscription.metadata ?? {} },
      }
    },
    // Peor caso (Codex C3): la consulta con `retry` (3 × 15 s) + dos vínculos ajenos (2 × 15 s) + la base: 120 s bastan.
    { maxWait: 10_000, timeout: 120_000 },
  )

  // Después de confirmar: auditoría, alertas y, si faltó una respuesta de Stripe, el reintento.
  if (salida.tipo === 'NADA') return null
  if (salida.tipo === 'AJENA') {
    logger.error('🚨 entregarSuscripcionDePlan: la suscripción NO es de este negocio — no se concede', {
      venueId,
      subscriptionId,
      venueDeLaMetadata: salida.venueDeLaMetadata,
      customerId: salida.customerId,
    })
    return null
  }
  if (salida.tipo === 'DESCONOCIDA') {
    if (salida.conflictoCreado) avisarConflictoCreado({ venueId, subscriptionId, kind: 'UNKNOWN_PRODUCT', detectedBy })
    logger.error('🚨 entregarSuscripcionDePlan: suscripción con una forma que no se puede representar — queda en conflicto', {
      venueId,
      subscriptionId,
      proyecciones: salida.proyecciones,
    })
    return null
  }
  if (salida.decision.conflictoCon?.length) {
    logger.error('🚨 entregarSuscripcionDePlan: dos planes vivos — la suscripción queda en conflicto, sin pisar la otra', {
      venueId,
      subscriptionId,
      conflictoCon: salida.decision.conflictoCon,
    })
    if (salida.conflictoCreado)
      avisarConflictoCreado({ venueId, subscriptionId, kind: 'DUPLICATE_PLAN', conflictsWith: salida.decision.conflictoCon, detectedBy })
  }
  if (salida.fueraDeAvoqado) {
    // Task 9 (límite aceptado, r5 A): un cambio de plan hecho a mano en Stripe cuenta su antigüedad desde la fecha del aviso.
    logger.warn('⚠️ entregarSuscripcionDePlan: cambio de plan hecho fuera de Avoqado — entra con la versión de la fecha del aviso', {
      venueId,
      subscriptionId,
      ...salida.fueraDeAvoqado,
    })
    void logAction({
      action: 'PLAN_CHANGED_OUTSIDE_AVOQADO',
      entity: 'VenueFeature',
      venueId,
      data: {
        subscriptionId,
        tier: salida.fueraDeAvoqado.tier,
        entrada: salida.fueraDeAvoqado.entrada,
        metadataTier: salida.fueraDeAvoqado.metadata.planFeaturesTier ?? null,
        metadataVersion: salida.fueraDeAvoqado.metadata.planFeaturesVersion ?? null,
        fechaDelAviso: fechaDelAviso?.toISOString() ?? null,
        detectedBy,
      },
    })
  }
  if (salida.decision.reintentar) throw reintentar('no se pudo verificar en Stripe un vínculo existente')
  if (salida.concedido) {
    logger.info(`✅ entregarSuscripcionDePlan: ${salida.concedido.featureCode} para ${venueId} (sub ${subscriptionId})`)
    // Task 23b, la red al final: ¿paga aparte algo que este plan ya le da? En segundo plano: nunca frena ni tumba la entrega.
    detectarPagadaAparteDespues(venueId, detectedBy)
  }
  return salida.concedido
}

/**
 * Convert trial to paid subscription
 * Called when trial period ends successfully
 *
 * @param venueFeatureId - VenueFeature ID
 */
export async function convertTrialToPaid(venueFeatureId: string): Promise<void> {
  const venueFeature = await prisma.venueFeature.findUnique({
    where: { id: venueFeatureId },
    include: { feature: true },
  })

  if (!venueFeature) {
    throw new Error(`VenueFeature ${venueFeatureId} not found`)
  }

  // Set endDate to null (paid subscription)
  await prisma.venueFeature.update({
    where: { id: venueFeatureId },
    data: {
      endDate: null, // null = paid subscription
      active: true,
    },
  })

  logger.info(`✅ Converted trial to paid subscription for VenueFeature ${venueFeatureId}`)
}

/**
 * Cancel subscription (with retry)
 *
 * @param subscriptionId - Stripe subscription ID
 */
export async function cancelSubscription(subscriptionId: string): Promise<void> {
  await retry(() => stripe.subscriptions.cancel(subscriptionId), {
    retries: 3,
    shouldRetry: shouldRetryStripeError,
    context: 'stripe.cancelSubscription',
  })

  // Deactivate VenueFeature
  await prisma.venueFeature.updateMany({
    where: { stripeSubscriptionId: subscriptionId },
    data: { active: false },
  })

  logger.info(`✅ Canceled subscription ${subscriptionId}`)
}

/**
 * Flip cancel_at_period_end on a subscription WITHOUT canceling immediately.
 * This is the ONLY supported way to cancel/reactivate the PLAN_PRO base plan:
 * `cancel=true` schedules cancellation at period end (venue stays entitled until
 * current_period_end); `cancel=false` undoes a scheduled cancellation.
 * Unlike cancelSubscription(), this does NOT touch the VenueFeature row.
 *
 * @param subscriptionId - Stripe subscription ID
 * @param cancel - true to schedule cancel at period end, false to reactivate
 * @returns the updated Stripe subscription
 */
export async function setSubscriptionCancelAtPeriodEnd(
  subscriptionId: string,
  cancel: boolean,
  cancellationDetails?: Stripe.SubscriptionUpdateParams.CancellationDetails,
): Promise<Stripe.Subscription> {
  // The owner's reason rides in the SAME update that schedules the end (Stripe's documented way); never on a reactivation.
  const params: Stripe.SubscriptionUpdateParams = {
    cancel_at_period_end: cancel,
    ...(cancel && cancellationDetails ? { cancellation_details: cancellationDetails } : {}),
  }
  const updated = await retry(() => stripe.subscriptions.update(subscriptionId, params), {
    retries: 3,
    shouldRetry: shouldRetryStripeError,
    context: 'stripe.setSubscriptionCancelAtPeriodEnd',
  })
  logger.info(`✅ Set cancel_at_period_end=${cancel} on subscription ${subscriptionId}`)
  return updated
}

/**
 * Whether a Stripe subscription currently carries an active discount (coupon/promotion
 * code). Used as the anti-abuse gate for the retention offer: a venue that already has a
 * discount on its base-plan subscription cannot stack another retention offer. Reads the
 * single-discount `discount` field AND the newer `discounts` array (Stripe SDK v19 exposes
 * both depending on how the discount was applied), so either representation counts.
 *
 * Tolerant: a Stripe read failure throws (caller decides), but a subscription with no
 * discount returns false.
 *
 * @param subscriptionId - Stripe subscription ID
 */
export async function subscriptionHasActiveDiscount(subscriptionId: string): Promise<boolean> {
  const sub = await retry(() => stripe.subscriptions.retrieve(subscriptionId), {
    retries: 3,
    shouldRetry: shouldRetryStripeError,
    context: 'stripe.subscriptionHasActiveDiscount',
  })
  // SDK v19 may surface a single `discount` object and/or a `discounts` array.
  const single = (sub as any).discount
  const list = (sub as any).discounts as unknown[] | undefined
  return Boolean(single) || (Array.isArray(list) && list.length > 0)
}

/**
 * Apply a coupon to an existing subscription (the retention "stay" offer). Uses the
 * `discounts` API the codebase already uses for createPlanSubscription's intro coupon, so
 * the discount applies on top of the IVA-inclusive price. Does NOT touch the VenueFeature
 * row — the venue keeps the same plan, just at a reduced price for the coupon's duration.
 *
 * Callers MUST gate with {@link subscriptionHasActiveDiscount} first (anti-abuse): Stripe
 * would otherwise silently replace any existing discount.
 *
 * @param subscriptionId - Stripe subscription ID
 * @param coupon - Stripe coupon id (e.g. 'RETENTION_30_3M')
 * @returns the updated Stripe subscription
 */
export async function applySubscriptionCoupon(subscriptionId: string, coupon: string): Promise<Stripe.Subscription> {
  const updated = await retry(() => stripe.subscriptions.update(subscriptionId, { discounts: [{ coupon }] }), {
    retries: 3,
    shouldRetry: shouldRetryStripeError,
    context: 'stripe.applySubscriptionCoupon',
  })
  logger.info(`✅ Applied coupon ${coupon} to subscription ${subscriptionId}`)
  return updated
}

/**
 * Retrieve a subscription and return the typed summary the plan endpoint needs.
 * The period end comes from `subscriptionPeriod`: the pinned API (2025-09-30.clover) carries it
 * only on the item, never on the subscription.
 *
 * @param subscriptionId - Stripe subscription ID
 * @param opciones.timeoutMs - La B (soporte por WhatsApp, C5): UNA llamada con este tiempo máximo y sin reintentos (ni los de `retry`
 *   ni los del SDK, que por omisión espera 80 s y reintenta 2 veces). Sin él, como siempre: `retry` con 3 reintentos.
 * @param opciones.conTarjeta - Planes editables (B2, Task 7, fix round 1): con una prueba SIN tarjeta, leer también qué tarjeta
 *   cobraría Stripe (el cliente, con tope). Sólo lo pide «Tu plan» (`GET /plan`), fuera de toda transacción; sin él no se lee nada
 *   más y `faltaTarjeta`/`tarjetaQueCobrara` no vienen. 🔴 Codex b2-code #7: se lee también con `timeoutMs` (así la pide «Tu plan»
 *   con versión del editor); la B (`timeoutMs` sin `conTarjeta`) sigue con UNA llamada.
 */
export async function retrievePlanSubscription(
  subscriptionId: string,
  opciones: { timeoutMs?: number; conTarjeta?: boolean } = {},
): Promise<{
  status: string
  cancelAtPeriodEnd: boolean
  currentPeriodEnd: Date | null
  /** Subscription creation timestamp (Stripe `created`, unix seconds → Date) — used for tenure/anti-abuse checks. */
  createdAt: Date | null
  /** Whether the subscription currently carries an active discount (single `discount` or `discounts[]`). */
  hasActiveDiscount: boolean
  /**
   * 🔴 Codex N3: hasta cuándo está PAUSADA la cobranza (`pause_collection.resumes_at`), o `null` si no lo está.
   * Nadie lo leía, y por eso una pausa se podía extender indefinidamente pidiéndola otra vez antes de que venciera.
   */
  pausedUntil: Date | null
  interval: 'month' | 'year' | null
  grossAmountCents: number | null
  /** D5: el cupón vigente (uno, entendible) para mostrar lo que de verdad paga; `null` = se muestra el precio de lista. */
  descuento: DescuentoDelPlan | null
  /** Planes editables (B2, Task 7): es una prueba SIN tarjeta del alta (`metadata.sinTarjeta: 'true'`, ruling P6). */
  sinTarjeta: boolean
  /**
   * Sólo viene si se pidió `conTarjeta`, con una prueba `sinTarjeta` todavía `trialing` y si Stripe dejó leer su
   * tarjeta: la prueba terminará cancelándose sin método y Stripe no tiene una tarjeta con qué cobrarla. Ausente = no se leyó, no
   * aplica o no se sabe (no se anuncia lo que no se sabe).
   */
  faltaTarjeta?: boolean
  /** Con `faltaTarjeta` (las mismas condiciones): la tarjeta que cobraría Stripe al terminar la prueba (§18), o `null` (sin tarjeta). */
  tarjetaQueCobrara?: TarjetaVisible | null
  /** El fin de la prueba de Stripe (`trial_end`), o `null`. */
  trialEnd: Date | null
  /** B4 Task 2: los días de ESTA prueba, `round((trial_end − trial_start) / 86400)`; ausente sin prueba o sin las dos fechas. */
  trialDays?: number
  /**
   * Al terminar la prueba (sin prueba, desde ahora) Stripe NO cobrará: cancelación programada o cobranza en pausa. La misma regla de
   * los recordatorios (`noHabraCobro`).
   */
  noHabraCobro: boolean
  /** Su renovación se está cobrando: Stripe deja la factura del mes en borrador cerca de una hora, con el periodo ya corrido al siguiente. */
  cobrando?: true
}> {
  // D5: el detalle del cupón viene en la MISMA llamada (expand): sin él, `discounts` sólo trae ids. Igual la última factura.
  const params = { expand: ['discounts.source.coupon.applies_to', 'latest_invoice'] }
  const acotada = opciones.timeoutMs !== undefined
  const sub = acotada
    ? await stripe.subscriptions.retrieve(subscriptionId, params, { timeout: opciones.timeoutMs, maxNetworkRetries: 0 })
    : await retry(() => stripe.subscriptions.retrieve(subscriptionId, params), {
        retries: 3,
        shouldRetry: shouldRetryStripeError,
        context: 'stripe.retrievePlanSubscription',
      })
  // Planes editables (B2, Task 7): una prueba SIN tarjeta se reconoce por su metadata (ruling P6). Qué tarjeta cobraría (el cliente,
  // con tope y sin lanzar) sólo se lee si quien llama lo pide (`conTarjeta`, «Tu plan»): los demás (la cancelación dentro de su
  // transacción, el CRM, los recordatorios) hacen las mismas llamadas de siempre. La B (`timeoutMs` sin `conTarjeta`) promete UNA
  // llamada: ahí no. Codex b2-code #7: un `conTarjeta` explícito se respeta también con `timeoutMs` («Tu plan» con versión del editor).
  const sinTarjeta = (sub.metadata as Record<string, string> | null | undefined)?.sinTarjeta === 'true'
  const tarjeta = sinTarjeta && opciones.conTarjeta ? await tarjetaDeLaPrueba(sub) : null
  const trialEnd = typeof sub.trial_end === 'number' ? new Date(sub.trial_end * 1000) : null
  const createdRaw = (sub as any).created as number | undefined
  const rawInterval = sub.items.data[0]?.price.recurring?.interval
  // SDK v19 may surface a single `discount` object and/or a `discounts` array (see subscriptionHasActiveDiscount).
  const singleDiscount = (sub as any).discount
  const discountList = (sub as any).discounts as unknown[] | undefined
  return {
    status: sub.status,
    cancelAtPeriodEnd: Boolean((sub as any).cancel_at_period_end),
    currentPeriodEnd: subscriptionPeriod(sub).end,
    createdAt: createdRaw ? new Date(createdRaw * 1000) : null,
    hasActiveDiscount: Boolean(singleDiscount) || (Array.isArray(discountList) && discountList.length > 0),
    pausedUntil: pausaDe(sub),
    interval: rawInterval === 'year' ? 'year' : rawInterval === 'month' ? 'month' : null,
    grossAmountCents: sub.items.data[0]?.price.unit_amount ?? null,
    descuento: descuentoDelPlan(sub as never, productoDe(sub.items.data[0]?.price.product)),
    sinTarjeta,
    ...(tarjeta ?? {}),
    trialEnd,
    ...(diasDeLaPrueba(sub.trial_start, sub.trial_end) !== undefined ? { trialDays: diasDeLaPrueba(sub.trial_start, sub.trial_end) } : {}),
    noHabraCobro: noHabraCobro(sub, trialEnd ? trialEnd.getTime() : Date.now()),
    ...(typeof sub.latest_invoice === 'object' && sub.latest_invoice?.status === 'draft' ? { cobrando: true as const } : {}),
  }
}

/** Lo que `retrievePlanSubscription` lee de la suscripción del plan («Tu plan», B2 Task 7). */
export type ResumenDeLaSuscripcionDelPlan = Awaited<ReturnType<typeof retrievePlanSubscription>>

/**
 * Plan Básico: UNA suscripción leída de Stripe ahora para decir la modalidad de su prueba (`modalidadDePrueba`). Acotada: un
 * intento de 5 s sin reintentos, porque la usan respuestas del alta y `GET /progress`. Si Stripe no contesta, LANZA: quien
 * llama omite el campo, nunca inventa una modalidad. Planes editables (B2, Task 6): de la MISMA lectura salen la modalidad y, con
 * una prueba sin tarjeta, qué tarjeta cobraría (antes era `modalidadDeLaSuscripcion`, que leía sólo la modalidad).
 */
export async function suscripcionConTopeCorto(
  subscriptionId: string,
  params: Stripe.SubscriptionRetrieveParams = {},
): Promise<Stripe.Subscription> {
  return stripe.subscriptions.retrieve(subscriptionId, params, { timeout: 5_000, maxNetworkRetries: 0 })
}

/** El id del producto de un precio de Stripe, venga como id o expandido. */
function productoDe(product: unknown): string | null {
  if (typeof product === 'string') return product
  return product && typeof product === 'object' && 'id' in product ? String((product as { id: string }).id) : null
}

/**
 * Update payment method for customer (with retry)
 *
 * @param customerId - Stripe customer ID
 * @param paymentMethodId - New payment method ID
 */
export async function updatePaymentMethod(customerId: string, paymentMethodId: string): Promise<void> {
  // Attach payment method to customer
  await retry(() => stripe.paymentMethods.attach(paymentMethodId, { customer: customerId }), {
    retries: 3,
    shouldRetry: shouldRetryStripeError,
    context: 'stripe.attachPaymentMethod',
  })

  // Set as default payment method
  await retry(
    () =>
      stripe.customers.update(customerId, {
        invoice_settings: {
          default_payment_method: paymentMethodId,
        },
      }),
    {
      retries: 3,
      shouldRetry: shouldRetryStripeError,
      context: 'stripe.setDefaultPaymentMethod',
    },
  )

  logger.info(`✅ Updated payment method for customer ${customerId}`)
}

/**
 * Create Stripe Customer Portal session
 * Generates a secure URL to Stripe's hosted billing portal where customers can:
 * - View subscription details
 * - Update payment methods
 * - View invoice history
 * - Cancel subscriptions
 *
 * @param customerId - Stripe customer ID
 * @param returnUrl - URL to redirect user after they're done
 * @returns Session URL for the customer portal
 */
/**
 * 🔴 R0 (Codex, 21-sep): la configuración del Billing Portal que usan LAS DOS puertas que lo abren. Sin
 * fijarla, Stripe usa la de la cuenta — y si ésa deja cambiar de plan o de precio, el cliente se salta la
 * coordinación de la compra. Se crea UNA vez en la cuenta (sin «cambiar suscripción») y su id va en
 * `STRIPE_BILLING_PORTAL_CONFIGURATION_ID`. Sin la variable, todo sigue como antes.
 */
function configuracionDelPortal(): { configuration: string } | Record<string, never> {
  const id = process.env.STRIPE_BILLING_PORTAL_CONFIGURATION_ID
  return id ? { configuration: id } : {}
}

/** Planes editables (B2, Task 7): el 503 del flujo de la tarjeta. Nunca se abre el portal genérico en su lugar. */
const MENSAJE_PORTAL_NO_CONFIGURADO = 'No pudimos abrir la página para poner tu tarjeta. Intenta en unos minutos.'

export async function createCustomerPortalSession(
  customerId: string,
  returnUrl: string,
  /**
   * Planes editables (B2, Task 7, §17): `PONER_TARJETA` abre el portal directo en el flujo de la tarjeta (`payment_method_update`) y
   * regresa a `returnUrl` al terminar. El flujo deja la tarjeta como predeterminada del cliente, que es la que cobra una prueba sin
   * método propio. El portal no promete enseñar el monto: «Tu plan» lo enseña antes de mandar. Sin opciones, el cuerpo de siempre.
   */
  opciones: { flujo?: 'PONER_TARJETA' } = {},
): Promise<string> {
  if (opciones.flujo !== 'PONER_TARJETA') {
    await guardarLaTarjetaConQuePague({ customer: customerId })
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
      ...configuracionDelPortal(),
    })

    logger.info(`✅ Created customer portal session for customer ${customerId}`)
    return session.url
  }

  let session: Stripe.BillingPortal.Session
  try {
    session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: returnUrl,
      ...configuracionDelPortal(),
      flow_data: { type: 'payment_method_update', after_completion: { type: 'redirect', redirect: { return_url: returnUrl } } },
    })
  } catch (error) {
    // 🚨 a propósito: la configuración del portal no deja poner la tarjeta (o Stripe no contestó). El portal genérico no lo sustituye.
    logger.error('🚨 createCustomerPortalSession: Stripe rechazó el flujo de la tarjeta — NO se abre el portal', {
      customerId,
      type: (error as { type?: unknown })?.type,
      error: error instanceof Error ? error.message : String(error),
    })
    throw new AppError(MENSAJE_PORTAL_NO_CONFIGURADO, 503, true, 'PORTAL_NOT_CONFIGURED')
  }

  logger.info(`✅ Created customer portal session (payment_method_update) for customer ${customerId}`)
  return session.url
}

/**
 * Create payment intent for trial setup
 * Used to collect payment method upfront before trial
 *
 * @param customerId - Stripe customer ID
 * @param amount - Amount in cents (usually $0 or $1 for verification)
 * @returns Payment intent client secret
 */
export async function createTrialSetupIntent(customerId: string): Promise<string> {
  const setupIntent = await stripe.setupIntents.create({
    customer: customerId,
    payment_method_types: ['card'],
  })

  logger.info(`✅ Created setup intent ${setupIntent.id} for customer ${customerId}`)
  return setupIntent.client_secret!
}

/**
 * Get Stripe invoices for a customer
 * Fetches all invoices (paid, open, draft, etc.) for billing history
 *
 * @param customerId - Stripe customer ID
 * @param limit - Maximum number of invoices to return (default: 100)
 * @returns Array of Stripe invoices
 */
export async function getCustomerInvoices(
  customerId: string,
  options?: {
    limit?: number
    starting_after?: string
    /** Planes libres C6b: sólo las de ese estado (la conciliación pide `paid`, como `historialDePago`). */
    status?: Stripe.InvoiceListParams.Status
    /** Planes libres C6b: sólo las creadas desde ese instante (segundos de Unix). */
    createdGte?: number
  },
): Promise<{ invoices: Stripe.Invoice[]; hasMore: boolean; lastInvoiceId?: string }> {
  const limit = options?.limit || 10 // Default to 10 for better UX
  const invoices = await stripe.invoices.list({
    customer: customerId,
    limit: limit + 1, // Fetch one extra to check if there are more
    ...(options?.starting_after && { starting_after: options.starting_after }),
    ...(options?.status && { status: options.status }),
    ...(options?.createdGte !== undefined && { created: { gte: options.createdGte } }),
  })

  // Check if there are more invoices
  const hasMore = invoices.data.length > limit
  const resultInvoices = hasMore ? invoices.data.slice(0, limit) : invoices.data
  const lastInvoiceId = resultInvoices.length > 0 ? resultInvoices[resultInvoices.length - 1].id : undefined

  logger.info(`✅ Retrieved ${resultInvoices.length} invoices for customer ${customerId}`, {
    hasMore,
    requestedLimit: limit,
  })

  return {
    invoices: resultInvoices,
    hasMore,
    lastInvoiceId,
  }
}

/**
 * Get invoice PDF download URL
 * Retrieves the invoice_pdf URL from Stripe for downloading
 *
 * @param invoiceId - Stripe invoice ID
 * @returns Invoice PDF URL
 */
/**
 * 🔴 ¿Es esta factura del cliente de Stripe de ESTE negocio? El id llega en la URL: sin esto, con el id
 * de una factura ajena se entregaba su PDF o se cobraba a la tarjeta de otro negocio (21-sep-2026).
 * Se responde 404, no 403: no se confirma que la factura exista.
 */
function exigirFacturaDelCliente(invoice: Stripe.Invoice, customerId: string): void {
  const dueño = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id
  if (!dueño || dueño !== customerId) {
    logger.warn('🚨 Se pidió una factura de OTRO cliente de Stripe; se niega', { invoiceId: invoice.id, customerId })
    throw new AppError('Factura no encontrada', 404, true, 'INVOICE_NOT_FOUND')
  }
}

export async function getInvoicePdfUrl(invoiceId: string, customerId: string): Promise<string> {
  const invoice = await stripe.invoices.retrieve(invoiceId)
  exigirFacturaDelCliente(invoice, customerId)

  if (!invoice.invoice_pdf) {
    throw new Error(`Invoice ${invoiceId} does not have a PDF available`)
  }

  logger.info(`✅ Retrieved PDF URL for invoice ${invoiceId}`)
  return invoice.invoice_pdf
}

/**
 * Preview proration for subscription change
 * Shows how much the customer will be charged/credited when changing subscription
 *
 * @param subscriptionId - Stripe subscription ID
 * @param newPriceId - New Stripe price ID to change to
 * @returns Proration details with amount and description
 */
export async function previewSubscriptionProration(
  subscriptionId: string,
  newPriceId: string,
): Promise<{
  prorationAmount: number
  currency: string
  nextInvoiceAmount: number
  immediateCharge: boolean
  description: string
}> {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId)
  const currentItem = subscription.items.data[0]
  if (!currentItem) throw new Error('Subscription has no items')

  const newPrice = await stripe.prices.retrieve(newPriceId)
  const currency = newPrice.currency

  // 🔴 El importe lo dice STRIPE, no una resta local (auditoría de Codex, 18-sep, hallazgo #10).
  //
  // El cálculo anterior era `(precioNuevo − precioViejo) × fracción de periodo restante`, y por
  // tanto ignoraba el CUPÓN de la campaña, el saldo del cliente, las facturas impagadas, los
  // cambios de intervalo y los impuestos. Medido por el auditor: pasar de PRO con POS22 a un
  // producto de $500 a mitad de mes estimaba ~$329.42 de crédito sobre un mes en que el cliente
  // pagó $22. Y la ejecución real (`updateSubscriptionPrice`, con `always_invoice`) usa además
  // otro instante y la aritmética completa de Stripe: dos números distintos por construcción.
  try {
    const preview = await stripe.invoices.createPreview({
      customer: typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id,
      subscription: subscriptionId,
      subscription_details: {
        items: [{ id: currentItem.id, price: newPriceId }],
        proration_behavior: 'always_invoice',
      },
    } as never)

    // 🔴 `amount_due` NUNCA es negativo: cuando el cambio genera saldo a favor Stripe lo clampa a 0
    // y el crédito viaja en `total` (acaba en el balance del cliente). Leer sólo `amount_due` dejaba
    // la rama del crédito como código muerto y le decía «sin cargo hoy» a quien baja de plan.
    // (Segunda auditoría de Codex, 18-sep.)
    // Lo que se COBRA hoy es `amount_due`, y punto. `total` sólo manda cuando es un CRÉDITO
    // (negativo): ahí Stripe clampa `amount_due` a 0 y el saldo a favor viaja en `total`.
    //
    // 🔴 Los dos errores que ya se cometieron aquí, uno en cada dirección:
    //   · leer SÓLO `amount_due` dejaba la rama del crédito muerta y decía «sin cargo» a quien
    //     baja de plan y tiene saldo a favor (2ª auditoría, 18-sep);
    //   · preferir `total` cuando `amount_due` es 0 anunciaba «Hoy pagas $42.00» a quien NO se le
    //     va a cobrar nada porque su saldo cubre el ajuste (4ª auditoría, 19-sep).
    const p = preview as { amount_due?: number; total?: number }
    const aCobrarHoy = p.amount_due ?? 0
    const total = p.total ?? 0
    const debido = aCobrarHoy > 0 ? aCobrarHoy : total < 0 ? total : 0
    const immediateCharge = debido > 0
    // ⚠️ `amount_due: 0` con `total` positivo NO siempre es saldo a favor: Stripe también difiere
    // al siguiente ciclo un importe que queda debajo de su mínimo facturable. Desde aquí no se
    // distinguen, así que el texto es NEUTRO en vez de afirmar un saldo que puede no existir.
    // (Quinta auditoría de Codex, 19-sep.)
    const sinCobroHoy = aCobrarHoy === 0 && total > 0
    const description = immediateCharge
      ? `Hoy pagas ${(debido / 100).toFixed(2)} ${currency.toUpperCase()} por el cambio`
      : debido < 0
        ? `Se te acredita ${(Math.abs(debido) / 100).toFixed(2)} ${currency.toUpperCase()}`
        : sinCobroHoy
          ? 'Sin cargo hoy: el ajuste se aplica a tu próxima factura'
          : 'Sin cargo hoy: el cambio entra en tu próximo ciclo'

    logger.info('💰 Vista previa de prorrateo pedida a Stripe', { subscriptionId, newPriceId, debido })

    return {
      prorationAmount: debido,
      currency,
      nextInvoiceAmount: newPrice.unit_amount || 0,
      immediateCharge,
      description,
    }
  } catch (error) {
    // 🔴 Si Stripe no puede contestar, se DICE. Un número inventado en la pantalla que decide un
    // cambio de plan es peor que admitir que no se pudo calcular: el cliente aceptaría un cargo
    // que nadie le va a hacer, o rechazaría un cambio por un crédito que no existe.
    logger.warn('No se pudo obtener la vista previa de prorrateo de Stripe', {
      subscriptionId,
      newPriceId,
      error: error instanceof Error ? error.message : String(error),
    })
    // 🔴 Y se dice LANZANDO, no devolviendo ceros. Un objeto con `prorationAmount: 0` e
    // `immediateCharge: false` es una cotización VÁLIDA para quien lee los números —el dashboard,
    // una app, un script—: dice «este cambio no te cuesta nada». Y no es cierto: confirmar ejecuta
    // igual `updateSubscriptionPrice` con `always_invoice`, que sí puede cobrar. El aviso en
    // `description` es texto y no protege a nadie que no lo lea.
    // (Auditoría de riesgo de despliegue de Codex, 19-sep, hallazgo P2.)
    throw new AppError(
      'No pudimos calcular el ajuste ahora. Inténtalo de nuevo en unos minutos.',
      503,
      true,
      'PRORATION_PREVIEW_UNAVAILABLE',
    )
  }
}

/**
 * Update subscription to a new price with proration
 *
 * @param subscriptionId - Stripe subscription ID
 * @param newPriceId - New Stripe price ID
 * @returns Updated subscription
 */
export async function updateSubscriptionPrice(
  subscriptionId: string,
  newPriceId: string,
  opciones?: {
    /**
     * 🔴 Codex R7: se llama JUSTO antes del POST que puede cobrar. Quien llama lo usa para saber si un error posterior
     * ya no demuestra que el cambio no ocurrió; marcarlo antes convertía un fallo de la CONSULTA —que no manda nada— en
     * un desenlace dudoso, y el negocio recibía un 202 por algo que nunca salió.
     */
    antesDeEnviar?: () => void | Promise<void>
    /** El plan que quien llama cree que vende hoy esta suscripción. Si ya no es ése, no se cambia nada. */
    planOrigen?: string
    /**
     * 🔴 Codex R5: llave ESTABLE del cambio. Un desenlace incierto se responde 202 y el cambio puede repetirse; sin
     * llave, repetirlo factura OTRO prorrateo con `always_invoice`. Con ella, Stripe devuelve el mismo resultado.
     */
    idempotencyKey?: string
  },
): Promise<Stripe.Subscription> {
  // 🔴 Corre bajo el candado de la regla común (Codex C3): cada llamada con tiempo propio y sin reintentos del SDK — un
  // reintento automático del cambio mientras el candado ya se soltó es justo lo que no puede pasar.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {}, STRIPE_DENTRO_DEL_CANDADO)

  if (!subscription.items.data[0]) {
    throw new Error('Subscription has no items')
  }

  // 🔴 Codex R9: se cambiaba el PRIMER ítem sin mirar la forma. Con dos conceptos —o con la página incompleta— «el
  // primero» es el que Stripe devolvió de primeras: se podía sustituir el precio de una función suelta creyendo cambiar
  // el plan, y cobrarlo con `always_invoice`. Lo que no se puede identificar ENTERO no se toca.
  const { items, itemsCompletos } = itemsDeSuscripcion(subscription)
  if (!itemsCompletos || items.length !== 1) {
    throw new ConflictError('Tu suscripción tiene más de un concepto; escríbenos para cambiar de plan.', 'CAMBIO_AMBIGUO')
  }
  if (opciones?.planOrigen && !(await suscripcionVendeElPlan({ items, itemsCompletos }, opciones.planOrigen))) {
    throw new ConflictError('Tu suscripción ya no vende el plan que se quiere cambiar; escríbenos.', 'CAMBIO_AMBIGUO')
  }

  const currentItem = subscription.items.data[0]

  // 🔴 Planes editables F2 (Task 9, Codex r3 #2): cambiar a un PLAN es entrar de nuevo. La vigente se lee directo AHORA (cuando se
  // pide el cambio) y va en la metadata de esta misma llamada: el aviso de Stripe, aunque llegue tarde o repetido, usa ésta.
  const nuevo = await stripe.prices.retrieve(newPriceId, {}, STRIPE_DENTRO_DEL_CANDADO)
  const planes = await prisma.feature.findMany({
    where: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } },
    select: { code: true, stripeProductId: true },
    take: 2,
  })
  const [destino] = clasificarSuscripcion(
    [{ priceId: nuevo.id, productId: productoDe(nuevo.product) ?? '', lookupKey: nuevo.lookup_key ?? null }],
    catalogoDePlanes(planes),
  ).proyecciones
  const metadata = destino?.tipo === 'PLAN' ? metadataDeFunciones(await versionDeFuncionesVigente(), destino.tier) : null

  logger.info(`🔄 Updating subscription ${subscriptionId} to new price ${newPriceId}`)

  await opciones?.antesDeEnviar?.()
  const updatedSubscription = await stripe.subscriptions.update(
    subscriptionId,
    {
      items: [
        {
          id: currentItem.id,
          price: newPriceId,
        },
      ],
      ...(metadata ? { metadata } : {}),
      proration_behavior: 'always_invoice',
      // 🔴 Codex R5: NO se manda `proration_date`. La llave de idempotencia exige que el cuerpo sea idéntico en un
      // reintento, y un `Date.now()` cambia entre intentos: Stripe rechazaría la repetición por «parámetros
      // distintos». Omitirlo deja que Stripe use la hora de la petición, que es EXACTAMENTE lo que hacía antes —
      // se cobran los días que faltan del periodo. 🔴 Anclarlo al inicio del periodo también estabilizaría el
      // cuerpo, pero cambia el DINERO: cobraría el periodo completo en vez del remanente.
    },
    { ...STRIPE_DENTRO_DEL_CANDADO, ...(opciones?.idempotencyKey ? { idempotencyKey: opciones.idempotencyKey } : {}) },
  )

  logger.info(`✅ Subscription updated successfully`, {
    subscriptionId,
    newPriceId,
    status: updatedSubscription.status,
  })

  return updatedSubscription
}

/**
 * Retry payment for a failed invoice
 * Uses Stripe's invoice.pay() API to manually retry payment with the customer's default payment method
 *
 * @param invoiceId - Stripe invoice ID
 * @returns Paid invoice object
 * @throws Error if invoice is already paid or cannot be paid
 */
export async function retryInvoicePayment(invoiceId: string, customerId: string): Promise<Stripe.Invoice> {
  // First retrieve the invoice to check its status
  const invoice = await stripe.invoices.retrieve(invoiceId)
  exigirFacturaDelCliente(invoice, customerId)

  // Validate invoice can be paid
  if (invoice.status === 'paid') {
    throw new Error(`Invoice ${invoiceId} is already paid`)
  }

  if (invoice.status !== 'open' && invoice.status !== 'uncollectible') {
    throw new Error(`Invoice ${invoiceId} cannot be paid (status: ${invoice.status})`)
  }

  logger.info(`🔄 Retrying payment for invoice ${invoiceId}`, {
    amount: invoice.amount_due,
    currency: invoice.currency,
    attemptCount: invoice.attempt_count,
  })

  // Attempt to pay the invoice
  const paidInvoice = await stripe.invoices.pay(invoiceId)

  logger.info(`✅ Invoice payment successful`, {
    invoiceId,
    status: paidInvoice.status,
    amountPaid: paidInvoice.amount_paid,
  })

  return paidInvoice
}

/**
 * List all payment methods for a Stripe customer
 * Returns formatted payment method data with default indicator
 *
 * @param customerId - Stripe customer ID
 * @returns Array of payment method objects with isDefault flag
 */
export async function listPaymentMethods(customerId: string): Promise<
  Array<{
    id: string
    card: {
      brand: string
      last4: string
      exp_month: number
      exp_year: number
    }
    isDefault: boolean
  }>
> {
  // Retrieve customer to get default payment method
  const customer = await stripe.customers.retrieve(customerId)

  // Get default payment method ID from customer
  // Stripe.Customer | Stripe.DeletedCustomer - check if customer is not deleted
  const defaultPaymentMethodId =
    !customer.deleted && customer.invoice_settings?.default_payment_method
      ? typeof customer.invoice_settings.default_payment_method === 'string'
        ? customer.invoice_settings.default_payment_method
        : customer.invoice_settings.default_payment_method.id
      : null

  // List all card payment methods
  const paymentMethods = await stripe.paymentMethods.list({
    customer: customerId,
    type: 'card',
  })

  logger.info(`✅ Listed ${paymentMethods.data.length} payment methods for customer ${customerId}`, {
    defaultPaymentMethodId,
  })

  // Format and return payment methods with default indicator
  return paymentMethods.data.map(pm => ({
    id: pm.id,
    card: {
      brand: pm.card?.brand || 'unknown',
      last4: pm.card?.last4 || '0000',
      exp_month: pm.card?.exp_month || 0,
      exp_year: pm.card?.exp_year || 0,
    },
    isDefault: pm.id === defaultPaymentMethodId,
  }))
}

/**
 * Detach (delete) a payment method from a customer
 *
 * hz:54570a1c:D3: sólo si la tarjeta es de ESE cliente. El id llega en la liga: sin esta revisión, quien tuviera el `pm_…` de la
 * tarjeta de otro negocio se la quitaba. Ajena, suelta o desconocida ⇒ 404, sin tocar nada en Stripe.
 *
 * @param customerId - Stripe customer ID of the venue
 * @param paymentMethodId - Stripe payment method ID
 * @returns cuál era («visa ••4242»), o null si no es una tarjeta
 */
export async function detachPaymentMethod(customerId: string, paymentMethodId: string): Promise<string | null> {
  const tarjeta = await stripe.paymentMethods.retrieve(paymentMethodId).catch((error: any) => {
    if (stripeAfirmaQueNoExiste(error)) return null
    throw error
  })
  const cliente = typeof tarjeta?.customer === 'string' ? tarjeta.customer : tarjeta?.customer?.id
  if (cliente !== customerId) throw new NotFoundError('Método de pago no encontrado')
  await stripe.paymentMethods.detach(paymentMethodId)
  logger.info(`✅ Payment method ${paymentMethodId} detached`)
  return tarjeta?.card ? `${tarjeta.card.brand} ••${tarjeta.card.last4}` : null
}

/**
 * Set a payment method as the default for a customer
 *
 * @param customerId - Stripe customer ID
 * @param paymentMethodId - Stripe payment method ID
 */
export async function setDefaultPaymentMethod(customerId: string, paymentMethodId: string) {
  await stripe.customers.update(customerId, {
    invoice_settings: {
      default_payment_method: paymentMethodId,
    },
  })
  logger.info(`✅ Set default payment method ${paymentMethodId} for customer ${customerId}`)
}

/**
 * La dueña marcó «Predeterminado» en el panel: el plan pasa a cobrarse con esa tarjeta, como hace el portal de Stripe (medido
 * 21-dic-2026). Sin esto «Reintentar Pago» y la renovación seguían cobrando la anterior, que la suscripción trae como propia.
 * Contesta si la movió, para el renglón de bitácora.
 */
export async function cobrarConLaPredeterminada(subscriptionId: string): Promise<boolean> {
  // La fila conserva el id de una suscripción ya terminada, y a ésa Stripe no le deja cambiar la tarjeta.
  if ((await suscripcionPuedeCobrar(subscriptionId)) === 'NO') return false
  await stripe.subscriptions.update(subscriptionId, { default_payment_method: '' })
  return true
}

/**
 * La dueña canceló debiendo un cobro (o se arrepintió): Stripe deja de intentarlo solo, o vuelve a hacerlo. La factura sigue abierta y se
 * puede pagar a mano. Sin esto, a quien ya había cancelado se le cobraba el siguiente reintento.
 */
export async function reintentarLaDeudaSola(subscriptionId: string, reintentar: boolean): Promise<void> {
  for await (const factura of stripe.invoices.list({ subscription: subscriptionId, status: 'open', limit: 100 })) {
    await stripe.invoices.update(factura.id, { auto_advance: reintentar })
  }
}

/**
 * La dueña cancela debiendo y Stripe deja de reintentar: ya no habrá un 4.º intento que le corte el plan. Si la fila no trae vencimiento (el
 * cobro falló antes del 21-dic-2026, o su primer aviso no ha llegado), se le pone el fin de su gracia, el mismo día que pondría ese aviso: así
 * no se contradicen, y al pagar se quita. Devuelve hasta cuándo conserva el plan; `null` si ya está suspendido.
 */
export async function asegurarElCorteDeLaDeuda(venueFeatureId: string): Promise<Date | null> {
  const fila = await prisma.venueFeature.findUnique({
    where: { id: venueFeatureId },
    select: {
      venueId: true,
      stripeSubscriptionId: true,
      paymentFailureCount: true,
      active: true,
      suspendedAt: true,
      endDate: true,
      gracePeriodEndsAt: true,
      feature: { select: { code: true } },
      venue: { select: { conContratosNuevos: true } },
    },
  })
  if (!fila?.active || fila.suspendedAt) return null
  // Vencida y sin gracia: es el fin de su prueba, no el de la deuda; el aviso del primer cobro sigue en camino.
  if (fila.endDate && (fila.gracePeriodEndsAt || fila.endDate > new Date())) return fila.endDate
  let fin = fila.gracePeriodEndsAt
  if (!fin) {
    const [factura] = (await stripe.invoices.list({ subscription: fila.stripeSubscriptionId!, status: 'open', limit: 1 })).data
    if (!factura) return null // ya no debe
    const historial = await historialDePago(fila.stripeSubscriptionId!)
    fin = addDays(anclaDeLaFactura(factura), DIAS_DE_GRACIA[historial === 'TRAS_PRUEBA' ? 'TRAS_PRUEBA' : 'RECURRENTE'])
  }
  await escribirLaCobranza(venueConMarca(fila), db =>
    db.venueFeature.updateMany({
      where: { id: venueFeatureId, active: true, suspendedAt: null, endDate: fila.endDate },
      // El intento cuenta: si su aviso llega después, ya no promete «intentaremos cobrar nuevamente».
      data: { endDate: fin, gracePeriodEndsAt: fin, paymentFailureCount: fila.paymentFailureCount || 1 },
    }),
  )
  return fin
}

/**
 * Suscripción ya cancelada en Stripe: se anula lo que quedó sin pagar. Si no, la dueña la encuentra en «Facturas», la paga y no recupera
 * el plan. Repetible: lo ya pagado o anulado no sale en estas listas.
 */
export async function anularLoQueQuedoSinPagar(subscriptionId: string): Promise<void> {
  for (const status of ['open', 'uncollectible'] as const) {
    for await (const factura of stripe.invoices.list({ subscription: subscriptionId, status, limit: 100 })) {
      await stripe.invoices.voidInvoice(factura.id)
    }
  }
}

/**
 * 🔴 D6 (5-nov-2026): de dónde viene un negocio cuyo cobro falló.
 * - `RECURRENTE`: ya pagó con dinero alguna vez (una factura pagada con `amount_paid > 0`) → 7 días de gracia.
 * - `TRAS_PRUEBA`: sólo tiene la factura de $0 con la que Stripe abre una prueba (o un primer mes 100 % gratis) → 4 días
 *   (founder). Antes esa factura de $0 contaba como «ya pagó» y recibía los 7.
 * - `NUEVO`: ninguna factura pagada → suspensión al instante, como siempre.
 * 100 facturas = años de mensualidades: si hay más y ninguna trae dinero, no se puede probar que nunca pagó → RECURRENTE.
 * Si Stripe no contesta, lanza: quien llama deja el aviso FAILED y se reprocesa.
 */
export type HistorialDePago = 'RECURRENTE' | 'TRAS_PRUEBA' | 'NUEVO'
export const DIAS_DE_GRACIA = { RECURRENTE: 7, TRAS_PRUEBA: 4 } as const

export async function historialDePago(subscriptionId: string): Promise<HistorialDePago> {
  // 🔴 codex r4 #3: si Stripe no contesta, LANZA (el aviso queda FAILED y el reproceso clasifica bien). Antes caía a
  // RECURRENTE y quien venía de una prueba recibía 7 días en vez de sus 4.
  const invoices = await stripe.invoices.list({ subscription: subscriptionId, status: 'paid', limit: 100 })
  const historial: HistorialDePago =
    invoices.data.some(i => (i.amount_paid ?? 0) > 0) || invoices.has_more
      ? 'RECURRENTE'
      : invoices.data.length > 0
        ? 'TRAS_PRUEBA'
        : 'NUEVO'
  logger.info(`🔍 Checked payment history for subscription ${subscriptionId}`, { historial, paidInvoiceCount: invoices.data.length })
  return historial
}

/** Momento desde el que corre la gracia: cuando Stripe finalizó la factura (y cobró por primera vez), o su creación. */
const anclaDeLaFactura = (f: Stripe.Invoice) => new Date((f.status_transitions?.finalized_at ?? f.created) * 1000)

/**
 * 🔴 codex r5 (D4 + D6): una factura ya PAGADA quita las marcas que ELLA puso — la gracia (ancla + 4 o + 7 días) y, tras
 * una prueba, el corte de 4 días en `endDate` (pagado ⇒ sin vencimiento). CAS por esos mismos valores: nunca toca una
 * gracia de otra factura ni lo que otro escritor puso después. Es CONVERGENTE: cualquier reproceso del aviso llega al
 * mismo resultado, sin depender de un «deshacer» que podía fallar o pisar a otro reproceso.
 */
async function quitarMarcasDeFacturaPagada(
  fila: { id: string; gracePeriodEndsAt: Date | null; endDate: Date | null },
  factura: Stripe.Invoice,
  conMarca: string | null,
): Promise<void> {
  const ancla = anclaDeLaFactura(factura)
  await escribirLaCobranza(conMarca, async db => {
    for (const dias of Object.values(DIAS_DE_GRACIA)) {
      const fin = addDays(ancla, dias)
      if (fila.gracePeriodEndsAt?.getTime() !== fin.getTime()) continue
      const corte = fila.endDate?.getTime() === fin.getTime()
      await db.venueFeature.updateMany({
        where: { id: fila.id, gracePeriodEndsAt: fin, ...(corte ? { endDate: fin } : {}) },
        data: { gracePeriodEndsAt: null, paymentFailureCount: 0, ...(corte ? { endDate: null } : {}) },
      })
    }
  })
}

/** Ola 8b: el negocio si tiene contratos nuevos y la fila es de un plan (la cobranza de esa fila mueve `planTier`); si no, `null`. */
const venueConMarca = (fila: { venueId: string; feature: { code: string }; venue?: { conContratosNuevos?: boolean } | null }) =>
  fila.venue?.conContratosNuevos === true && (PAID_PLAN_TIER_CODES as readonly string[]).includes(fila.feature.code) ? fila.venueId : null

/**
 * Ola 8b: una escritura de la cobranza sobre la fila de un plan clásico. Con la marca, bajo los candados del plan y con el tier
 * recalculado (`escribirElClasico`); sin ella, la misma escritura de hoy.
 */
async function escribirLaCobranza<T>(
  venueId: string | null,
  escribir: (db: Pick<Prisma.TransactionClient, 'venueFeature'>) => Promise<T>,
): Promise<T> {
  if (!venueId) return escribir(prisma)
  // Import perezoso: subscription.service ya importa este archivo.
  return (await import('./superadmin/subscription.service')).escribirElClasico(venueId, escribir)
}

/**
 * Handle payment failure with dunning management
 * Implements grace period logic and progressive warnings
 *
 * Dunning Strategy (Returning Customers):
 * - Day 0 (attempt 1): Email "Payment failed, please update" + 7-day grace period (4 after a trial)
 * - Day 7 (4 after a trial): access ends by date; `plan-access-reconciliation` suspends and emails
 * - ~3 days suspended: reminder (`plan-winback.job.ts`)
 * - 7 days suspended: HARD CANCEL (`subscription-cancellation.job.ts`)
 * - Attempts 2 and 3 only email. Stripe spaces its retries days apart (measured 21-dic-2026: the 4th lands ~3 weeks in), so they
 *   never decide access; the 4th still suspends whatever the date didn't.
 *
 * First-Time Customers:
 * - Day 0 (attempt 1): Immediate suspension, no grace period
 * - Must update payment method to activate feature
 *
 * @param subscriptionId - Stripe subscription ID
 * @param attemptCount - Number of payment attempts (from invoice.attempt_count)
 * @param invoiceData - Invoice details for email (invoiceId, amountDue, currency, last4)
 */
/**
 * Escritura CAS del registro del plan en el camino de COBRANZA.
 *
 * 🔴 Mismo motivo que en `subscription.updated`: entre leer el registro, consultar el estado
 * vigente y escribir cabe otro webhook. Escribir sólo por `id` permitía que una suspensión pisara
 * una recuperación que acababa de ocurrir (Codex, 19-sep). `updatedAt` lo mueve Prisma en CADA
 * escritura, así que detecta incluso a quien reescribe el mismo valor.
 */
async function escribirPlanDeCobranzaConCas(
  venueFeature: {
    id: string
    updatedAt: Date
    venueId: string
    feature: { code: string }
    venue?: { conContratosNuevos?: boolean } | null
  },
  data: Record<string, unknown>,
  contexto: { subscriptionId: string },
): Promise<void> {
  await escribirLaCobranza(venueConMarca(venueFeature), async db => {
    const { count } = await db.venueFeature.updateMany({
      where: { id: venueFeature.id, updatedAt: venueFeature.updatedAt },
      data,
    })
    if (count === 0) {
      logger.warn('🚨 Cobranza: el registro del plan cambió mientras consultábamos Stripe — se reintentará', {
        venueId: venueFeature.venueId,
        ...contexto,
      })
      throw new Error(`handlePaymentFailure: el registro del plan de ${venueFeature.venueId} cambió bajo nosotros; se reintentará`)
    }
  })
}

/**
 * Con un cobro fallido, la tarjeta con la que la dueña pague (la página de la factura de Stripe) queda como la del plan. Sin esto la
 * suscripción guardaba la vieja y el mes siguiente volvía a fallar (medido en Stripe de prueba, 21 y 23-dic-2026). Se pide en dos lados:
 * - en la suscripción (`on_subscription`): las que creamos nosotros ya nacen así; las de Checkout, no;
 * - en el cobro de su factura abierta (`setup_future_usage`): si su cuenta ya tiene una predeterminada, sin esto Stripe no la guarda.
 * Se pide al fallar el cobro, al abrir la página de pagos y en «Pagar ahora», por si antes no alcanzó a guardarse. Nunca detiene la
 * cobranza ni la página: una suscripción que falle tampoco deja a las demás sin pedirlo. `opciones` son las de cada llamada a Stripe.
 */
export async function guardarLaTarjetaConQuePague(
  de: { subscriptionId: string } | { customer: string },
  ...opciones: [Stripe.RequestOptions?]
): Promise<void> {
  const noSePudo = (error: unknown) =>
    logger.warn('⚠️ Cobranza: no se pudo pedir a Stripe que guarde la tarjeta con la que pague', {
      ...de,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  let deben: Stripe.Subscription[]
  try {
    deben =
      'subscriptionId' in de
        ? [await stripe.subscriptions.retrieve(de.subscriptionId, { expand: ['latest_invoice.confirmation_secret'] }, ...opciones)]
        : (
            await stripe.subscriptions.list(
              { customer: de.customer, status: 'past_due', limit: 100, expand: ['data.latest_invoice.confirmation_secret'] },
              ...opciones,
            )
          ).data
  } catch (error) {
    noSePudo(error)
    return
  }
  for (const sub of deben) {
    try {
      if (sub.payment_settings?.save_default_payment_method !== 'on_subscription')
        await stripe.subscriptions.update(sub.id, { payment_settings: { save_default_payment_method: 'on_subscription' } }, ...opciones)
      const factura = sub.latest_invoice
      const secreto =
        factura && typeof factura === 'object' && factura.status === 'open' ? factura.confirmation_secret?.client_secret : undefined
      // El id del cobro es lo que va antes de `_secret`.
      if (secreto) await stripe.paymentIntents.update(secreto.split('_secret')[0], { setup_future_usage: 'off_session' }, ...opciones)
    } catch (error) {
      noSePudo(error)
    }
  }
}

type FilaPorAvisar = FilaConVentana & {
  venueId: string
  feature: { name: string }
  venue: { name: string; slug: string; organization: { email: string } }
}

/**
 * El correo «Tu suscripción ha sido suspendida», al suspender por la fecha o en el 4.º intento. Nunca lanza. A quien ya la canceló no: su
 * correo de cancelación ya le dijo hasta cuándo la conserva y que no se le intentaría cobrar (hz:126035cb:D25).
 */
async function avisarSuspension(fila: FilaPorAvisar, subscriptionId: string, now: Date, yaCancelo: boolean | undefined): Promise<void> {
  if (yaCancelo) return
  try {
    // Resolve recipient (venue.email → owner → org), keeping org email as last-resort fallback.
    const target = await resolvePlanNotificationTarget(fila.venueId)
    const recipient = target.email ?? fila.venue.organization.email
    if (!recipient) {
      logger.warn(`⚠️ No notification recipient for venue ${fila.venueId}; skipping subscription suspended email`)
      return
    }
    const emailSent = await emailService.sendSubscriptionSuspendedEmail(recipient, {
      venueName: fila.venue.name,
      featureName: fila.feature.name,
      // 🔴 codex r4 #4: «bloqueado desde» es el corte REAL — el más tardío de vencimiento y gracia, si ya pasaron los dos; si la fila
      // todavía daba acceso (una gracia vigente), el bloqueo es hoy.
      suspendedAt:
        fila.endDate && !daAcceso({ ...fila, active: true, suspendedAt: null }, now)
          ? new Date(Math.max(fila.endDate.getTime(), fila.gracePeriodEndsAt?.getTime() ?? 0))
          : now,
      gracePeriodEndsAt: fechaDeCancelacion(fila.gracePeriodEndsAt, now),
      // hz:025bca09:D1: a «Plan y facturación», nunca a una sesión del portal de Stripe.
      billingPortalUrl: billingPageUrl(fila.venue.slug),
      locale: target.locale,
    })
    const datos = { email: recipient, venueId: fila.venueId, featureName: fila.feature.name }
    if (emailSent) logger.info('✅ Subscription suspended email sent', datos)
    else logger.warn('⚠️ Subscription suspended email failed to send', datos)
  } catch (emailError) {
    logger.error('❌ Error sending subscription suspended email', {
      subscriptionId,
      error: emailError instanceof Error ? emailError.message : 'Unknown error',
    })
  }
}

/**
 * Venció la gracia de un cobro fallido y Stripe sigue sin cobrarlo: se suspende y se avisa. La llama el barrido
 * (`plan-access-reconciliation.job.ts`); el acceso ya lo había cortado la fecha. Lee la fila ANTES de preguntarle a Stripe y escribe con
 * CAS: si el pago entra en medio, su aviso mueve la fila y esto no escribe nada. `true` = quedó suspendida.
 */
export async function suspenderPorGraciaVencida(venueFeatureId: string): Promise<boolean> {
  const fila = await prisma.venueFeature.findUnique({
    where: { id: venueFeatureId },
    include: { venue: { select: { name: true, slug: true, organization: true, conContratosNuevos: true } }, feature: true },
  })
  const now = new Date()
  if (!fila?.stripeSubscriptionId || !fila.active || fila.suspendedAt || !fila.gracePeriodEndsAt || daAcceso(fila, now)) return false
  const subscriptionId = fila.stripeSubscriptionId
  const { status, yaCancelo } = await suscripcionVigente(subscriptionId)
  if (status !== 'past_due' && status !== 'unpaid') return false

  await escribirPlanDeCobranzaConCas(fila, { suspendedAt: now, active: false }, { subscriptionId })
  void logAction({
    action: 'PLAN_SUSPENDED_FOR_NONPAYMENT',
    entity: 'VenueFeature',
    entityId: fila.id,
    venueId: fila.venueId,
    data: { featureCode: fila.feature.code, subscriptionId, motivo: 'GRACIA_VENCIDA' },
  })
  await avisarSuspension(fila, subscriptionId, now, yaCancelo)
  return true
}

export async function handlePaymentFailure(
  subscriptionId: string,
  attemptCount: number,
  invoiceData?: {
    invoiceId: string
    amountDue: number
    currency: string
    last4?: string
  },
): Promise<void> {
  logger.info(`🚨 Handling payment failure for subscription ${subscriptionId}, attempt ${attemptCount}`)

  // Find VenueFeature by subscription ID
  const venueFeature = await prisma.venueFeature.findFirst({
    where: { stripeSubscriptionId: subscriptionId },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
          stripeCustomerId: true,
          organization: true,
          conContratosNuevos: true,
        },
      },
      feature: true,
    },
  })

  if (!venueFeature) {
    logger.warn(`⚠️ VenueFeature not found for subscription ${subscriptionId}`)
    return
  }

  const now = new Date()

  // Update failure tracking
  const updateData: any = {
    lastPaymentAttempt: now,
    paymentFailureCount: attemptCount,
  }

  // 🔴 D4 + D6 v4 (5-nov-2026): la gracia se ancla a la FACTURA que falló, no al reloj del servidor. Reprocesar el aviso
  // escribe la misma fecha (codex D6 r2 #1) y un aviso ATRASADO de una factura ya pagada no reabre nada.
  let factura: Stripe.Invoice | null = null
  let historial: HistorialDePago | null = null
  // El 2.º o 3.er aviso repara a quien perdió el primero: la gracia sale de la factura, así que la fecha es la misma.
  const abreGracia =
    attemptCount === 1 || (attemptCount < 4 && venueFeature.active && !venueFeature.suspendedAt && !venueFeature.gracePeriodEndsAt)
  if (attemptCount < 4 && invoiceData?.invoiceId) {
    factura = await stripe.invoices.retrieve(invoiceData.invoiceId) // si Stripe no contesta, el aviso queda FAILED y se reintenta
    if (factura.status === 'paid' || factura.status === 'void') {
      logger.warn('⚠️ Aviso de fallo ATRASADO: la factura ya está pagada o anulada; no se abre gracia ni se avisa', {
        subscriptionId,
        invoiceId: factura.id,
        estadoDeLaFactura: factura.status,
        venueId: venueFeature.venueId,
      })
      // Si un procesamiento anterior de este aviso alcanzó a dejar sus marcas y la factura ya se PAGÓ, se quitan aquí.
      if (factura.status === 'paid') await quitarMarcasDeFacturaPagada(venueFeature, factura, venueConMarca(venueFeature))
      return
    }
  }
  if (abreGracia) historial = await historialDePago(subscriptionId)
  const isFirstPayment = historial === 'NUEVO'

  if (abreGracia && historial) {
    if (isFirstPayment) {
      // First-time customer: Immediate suspension, NO grace period
      updateData.gracePeriodEndsAt = null
      updateData.suspendedAt = now
      updateData.active = false
      logger.warn(`🚫 FIRST PAYMENT FAILED: Immediate suspension for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`, {
        subscriptionId,
        reason: 'First payment attempt failed - no grace period for new customers',
      })
    } else {
      const ancla = factura ? anclaDeLaFactura(factura) : now
      const dias = DIAS_DE_GRACIA[historial === 'TRAS_PRUEBA' ? 'TRAS_PRUEBA' : 'RECURRENTE']
      updateData.gracePeriodEndsAt = addDays(ancla, dias)
      // 🔴 Founder (5-nov): 4 días EXACTOS tras una prueba y 7 a quien ya pagaba. El vencimiento pasa al fin de la gracia, la regla
      // única (ventanaDeAcceso.ts) corta sola al vencer y `plan-access-reconciliation` la suspende. Hasta el 21-dic a quien ya pagaba
      // lo cortaba el 4.º intento, que Stripe hace a las ~3 semanas (medido): usaba el plan sin pagarlo.
      updateData.endDate = updateData.gracePeriodEndsAt
      logger.info(`⏰ Grace period granted for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`, {
        subscriptionId,
        historial,
        dias,
        gracePeriodEndsAt: updateData.gracePeriodEndsAt,
      })
    }
  }

  // 🔴 UNA SOLA ESCRITURA. Este flujo escribía dos veces (seguimiento y, en el intento 4, la
  // suspensión) y encadenar sus marcas no bastaba: releer `updatedAt` tras escribir puede devolver
  // la marca de OTRO escritor —un checkout que acaba de vincular una suscripción NUEVA y pagada—,
  // y entonces el segundo CAS pasa y suspende el plan nuevo por la deuda del anterior (Codex,
  // 20-sep). La salida no es gestionar esa relectura: es no necesitarla. La suspensión se decide
  // aquí y viaja en el MISMO `updateData`.
  let suspendePorImpago = false
  let yaCancelo: boolean | undefined
  // Ya suspendida (por la fecha): no se vuelve a sellar, que correría la cancelación, ni se avisa dos veces.
  if (attemptCount === 4 && !venueFeature.suspendedAt) {
    // Quitar el acceso también se decide con el ESTADO VIGENTE, no con este aviso: un aviso de
    // fallo ATRASADO llega después de que el cliente se puso al corriente. Si Stripe no contesta
    // se PROPAGA: suspender a ciegas le quita el producto a alguien que quizá ya pagó.
    // (6ª auditoría de Codex, 19-sep.)
    const vigente = await suscripcionVigente(subscriptionId)
    const estadoVigente = vigente.status
    yaCancelo = vigente.yaCancelo
    if (estadoVigente === 'active' || estadoVigente === 'trialing') {
      logger.warn('⚠️ Aviso de fallo ATRASADO: la suscripción está al corriente, NO se suspende', {
        subscriptionId,
        estadoVigente,
        venueId: venueFeature.venueId,
      })
    } else {
      suspendePorImpago = true
      updateData.suspendedAt = now
      updateData.active = false // Block access but keep data
    }
  }

  await escribirPlanDeCobranzaConCas(venueFeature, updateData, { subscriptionId })
  await guardarLaTarjetaConQuePague({ subscriptionId })

  // 🔴 codex r1 #1: un pago pudo entrar MIENTRAS escribíamos, y `invoice.payment_succeeded` no escribe sobre una fila que
  // todavía se veía sana. Se vuelve a preguntar por la factura: si ya se pagó, se quitan las marcas que acabamos de poner
  // (CAS por sus valores) y no se avisa. Si esta consulta falla, se LANZA sin deshacer nada (codex r5): el reproceso ve la
  // factura pagada y quita las marcas él mismo, o la ve abierta y escribe lo mismo. A un cliente nuevo no hace falta: su
  // fila estaba apagada, así que el pago siempre la escribe y nuestro CAS ya habría fallado.
  if (factura && !isFirstPayment && updateData.gracePeriodEndsAt) {
    const otraVez = await stripe.invoices.retrieve(factura.id)
    if (otraVez.status === 'paid') {
      await quitarMarcasDeFacturaPagada(
        { id: venueFeature.id, gracePeriodEndsAt: updateData.gracePeriodEndsAt, endDate: updateData.endDate ?? venueFeature.endDate },
        otraVez,
        venueConMarca(venueFeature),
      )
      logger.warn('⚠️ Cobranza: la factura se pagó mientras se registraba el fallo — se quitaron sus marcas', {
        subscriptionId,
        invoiceId: factura.id,
        venueId: venueFeature.venueId,
      })
      return
    }
    // Anulada en medio: no hubo pago, así que el corte se queda; pero tampoco se avisa de un cobro que ya no existe.
    if (otraVez.status === 'void') return
  }

  if (updateData.gracePeriodEndsAt) {
    void logAction({
      action: 'PLAN_PAYMENT_GRACE_STARTED',
      entity: 'VenueFeature',
      entityId: venueFeature.id,
      venueId: venueFeature.venueId,
      data: {
        featureCode: venueFeature.feature.code,
        historial,
        gracePeriodEndsAt: updateData.gracePeriodEndsAt.toISOString(),
        cortaElAcceso: !!updateData.endDate,
        invoiceId: factura?.id ?? invoiceData?.invoiceId ?? null,
        subscriptionId,
      },
    })
  }
  if (updateData.suspendedAt) {
    void logAction({
      action: 'PLAN_SUSPENDED_FOR_NONPAYMENT',
      entity: 'VenueFeature',
      entityId: venueFeature.id,
      venueId: venueFeature.venueId,
      data: { featureCode: venueFeature.feature.code, subscriptionId, motivo: isFirstPayment ? 'PRIMER_COBRO' : 'CUARTO_INTENTO' },
    })
  }

  logger.info(`📊 Updated failure tracking for ${venueFeature.feature.name} (Venue: ${venueFeature.venue.name})`, {
    attemptCount,
    isFirstPayment,
    gracePeriodEndsAt: updateData.gracePeriodEndsAt,
    suspended: updateData.suspendedAt !== undefined,
  })

  // hz:025bca09:D1: los correos llevan a «Plan y facturación» (pide los permisos de facturación), como los del plan. Antes era una
  // sesión del portal de Stripe: ponía la tarjeta sin pasar por ellos y caduca a los 5 minutos si no se abre.
  const billingPortalUrl = billingPageUrl(venueFeature.venue.slug)

  // Send appropriate notification based on attempt count
  switch (attemptCount) {
    case 1:
    case 2:
    case 3:
      // Payment failed emails, sólo mientras conserva el plan: Stripe vuelve a intentar el día 8 y a quien ya se le suspendió le decía
      // «si el próximo intento también falla, tu suscripción será cancelada».
      if (attemptCount > 1 && !daAcceso({ ...venueFeature, ...updateData }, now)) break
      // Canceló debiendo y le rechazaron un pago a mano (lo vio en la pantalla; Stripe no sube el contador): «intentaremos cobrar
      // nuevamente» ya no es cierto. El primer aviso de cada intento sí sale: sin tarjeta, `auto_advance` también viene apagado.
      if (factura?.auto_advance === false && venueFeature.paymentFailureCount >= attemptCount) break
      try {
        if (!invoiceData) {
          logger.warn('⚠️ Invoice data not provided, skipping payment failed email', {
            subscriptionId,
            attemptCount,
          })
          break
        }

        // Resolve recipient (venue.email → owner → org), keeping org email as last-resort fallback.
        const target = await resolvePlanNotificationTarget(venueFeature.venueId)
        const recipient = target.email ?? venueFeature.venue.organization.email

        if (!recipient) {
          logger.warn(`⚠️ No notification recipient for venue ${venueFeature.venueId}; skipping payment failed email`)
          break
        }

        const emailSent = await emailService.sendPaymentFailedEmail(recipient, {
          venueName: venueFeature.venue.name,
          featureName: venueFeature.feature.name,
          attemptCount,
          amountDue: invoiceData.amountDue,
          currency: invoiceData.currency,
          billingPortalUrl,
          last4: invoiceData.last4,
          locale: target.locale,
        })

        if (emailSent) {
          logger.info(`✅ Payment failed email sent (attempt ${attemptCount})`, {
            email: recipient,
            venueId: venueFeature.venueId,
            featureName: venueFeature.feature.name,
          })
        } else {
          logger.warn(`⚠️ Payment failed email failed to send (attempt ${attemptCount})`, {
            email: recipient,
            venueId: venueFeature.venueId,
          })
        }
      } catch (emailError) {
        // Non-blocking: Log error but continue dunning process
        logger.error('❌ Error sending payment failed email', {
          attemptCount,
          subscriptionId,
          error: emailError instanceof Error ? emailError.message : 'Unknown error',
        })
      }
      break

    case 4: {
      // Day 7: Soft suspension. La decisión y la escritura ocurrieron ARRIBA, en la escritura
      // única; aquí sólo queda avisar.
      if (!suspendePorImpago) break

      logger.warn(`⛔ SUSPENDED: Feature ${venueFeature.feature.name} for venue ${venueFeature.venue.name}`)

      await avisarSuspension(venueFeature, subscriptionId, now, yaCancelo)
      break
    }

    default:
      // Attempt 5+: Grace period expired, awaiting hard cancel by cron job
      logger.warn(`⚠️ Payment failure attempt ${attemptCount} for subscription ${subscriptionId}. Awaiting hard cancellation by cron job.`)
      break
  }

  logger.info(`✅ Payment failure handling complete for subscription ${subscriptionId}`)
}

/**
 * Create SetupIntent for onboarding (without customer)
 *
 * Used during onboarding when the customer/venue doesn't exist yet.
 * The PaymentMethod can be attached to a customer later when the venue is created.
 *
 * @returns SetupIntent client secret
 */
export async function createOnboardingSetupIntent(): Promise<string> {
  const setupIntent = await stripe.setupIntents.create({
    payment_method_types: ['card'],
    usage: 'off_session', // Allow future payments without customer present
  })

  logger.info(`✅ Created onboarding setup intent ${setupIntent.id} (no customer)`)
  return setupIntent.client_secret!
}

/**
 * Customer-scoped SetupIntent for the onboarding plan step. Unlike
 * createOnboardingSetupIntent (no customer), this attaches the resulting
 * payment method to the venue's Stripe customer so the plan subscription can
 * charge it. Returns the client_secret for Stripe Elements.
 *
 * Planes libres E4: con `metadata`, ésos son los metadatos (más `venueId`) en vez de los del alta: la tarjeta que se guarda para el día
 * que vence el plan (`kind: 'COBRO_AL_VENCER'`, `tarjeta.service.ts`).
 */
export async function createPlanSetupIntent(venueId: string, metadata?: Record<string, string>): Promise<string> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true, email: true, name: true, slug: true, stripeCustomerId: true },
  })
  if (!venue) throw new Error(`Venue ${venueId} not found`)

  const customerId = await getOrCreateStripeCustomer(
    venue.id,
    venue.email || `venue-${venue.slug}@avoqado.io`,
    venue.name,
    venue.name,
    venue.slug,
  )

  const setupIntent = await stripe.setupIntents.create({
    customer: customerId,
    payment_method_types: ['card'],
    usage: 'off_session',
    metadata: metadata ? { ...metadata, venueId } : { venueId, purpose: 'plan_pro_onboarding' },
  })

  logger.info(`✅ Created plan SetupIntent ${setupIntent.id} for venue ${venueId} (customer ${customerId})`)
  return setupIntent.client_secret!
}

export default {
  getOrCreateStripeCustomer,
  syncFeaturesToStripe,
  createTrialSubscriptions,
  createPlanSubscription,
  convertTrialToPaid,
  cancelSubscription,
  updatePaymentMethod,
  createTrialSetupIntent,
  createOnboardingSetupIntent,
  createPlanSetupIntent,
  getCustomerInvoices,
  getInvoicePdfUrl,
  listPaymentMethods,
  detachPaymentMethod,
  setDefaultPaymentMethod,
  handlePaymentFailure,
  setSubscriptionCancelAtPeriodEnd,
  retrievePlanSubscription,
  subscriptionHasActiveDiscount,
  applySubscriptionCoupon,
}
