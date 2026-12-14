/**
 * Venue Feature Management Controller
 */

import { Request, Response, NextFunction } from 'express'
import * as venueFeatureService from '../../services/dashboard/venueFeature.dashboard.service'
import * as stripeService from '../../services/stripe.service'
import prisma from '../../utils/prismaClient'
import { cruzaPlanYSuelta } from '../../services/access/basePlan.service'
import logger from '../../config/logger'
import { ConflictError } from '../../errors/AppError'
import { logAction } from '../../services/dashboard/activity-log.service'
import { hayObligacionLocal, PLAN_LOCAL_VIGENTE } from '../../services/planesLibres/planQueManda'

const MENSAJE_FACTURA_CON_PLAN_LOCAL =
  'Este negocio tiene un plan vigente de Avoqado. Escríbenos para pagar esta factura sin que se cobre dos veces.'

/** Venta suelta cerrada (founder, 21-sep): el mensaje dice qué hacer, no sólo que no se puede. */
const MENSAJE_VENTA_SUELTA_CERRADA =
  'Por ahora las funciones sueltas se contratan con nuestro equipo: escríbenos a hola@avoqado.io y te la activamos.'

/**
 * 🔴 Cambio de plan directo CERRADO (founder, 22-sep, tras la 3ª ronda de Codex).
 *
 * Este botón era el único camino que todavía movía dinero desde el SERVIDOR: llamaba a `subscriptions.update` con
 * `always_invoice` y le cobraba el prorrateo al cliente en ese instante. Para que eso fuera seguro había que
 * inventarle una barrera económica durable, una llave de idempotencia estable, una fecha de prorrateo que no
 * cambiara entre reintentos y un 202 honesto — y cada una de esas piezas resultó ser una fuente de defectos
 * (8 de los 16 hallazgos abiertos de la ronda 3 vivían ahí). Contradecía además la decisión del v4: **el dinero
 * sólo se mueve en una confirmación de Stripe**.
 *
 * Se reabre cuando el cambio pase por Checkout o por el portal de Stripe, donde el cliente confirma y Stripe
 * responde. Mientras tanto el mensaje dice QUÉ HACER, no sólo que no se puede.
 */
const MENSAJE_CAMBIO_DE_PLAN_CERRADO =
  'Por ahora el cambio de plan lo hacemos nosotros: escríbenos a hola@avoqado.io y te lo cambiamos el mismo día.'

/**
 * Get venue feature status (active and available features)
 * GET /api/v1/dashboard/venues/:venueId/features
 */
export async function getVenueFeatures(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params

    const featureStatus = await venueFeatureService.getVenueFeatureStatus(venueId)

    res.status(200).json({
      success: true,
      data: featureStatus,
    })
  } catch (error) {
    logger.error('Error getting venue features', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Add features to venue with trial subscriptions
 * POST /api/v1/dashboard/venues/:venueId/features
 *
 * Body: {
 *   featureCodes: string[],
 *   trialPeriodDays?: number,
 *   paymentMethodId?: string
 * }
 */
export async function addVenueFeatures(
  req: Request<{ venueId: string }, any, { featureCodes: string[]; trialPeriodDays?: number; paymentMethodId?: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { featureCodes, trialPeriodDays = 5, paymentMethodId } = req.body

    logger.info('Adding features to venue', {
      venueId,
      featureCodes,
      trialPeriodDays,
      paymentMethodId: paymentMethodId || 'default',
    })

    // 🔴 Venta suelta CERRADA hasta el rediseño de la compra (founder, 21-sep). Antes de todo.
    if (!venueFeatureService.ventaSueltaAbierta()) {
      throw new ConflictError(MENSAJE_VENTA_SUELTA_CERRADA, 'ALA_CARTE_SALES_CLOSED')
    }

    // `trialPeriodDays` del body se ignora a propósito: la política de prueba es del servidor.
    const createdFeatures = await venueFeatureService.addFeaturesToVenue(venueId, featureCodes, paymentMethodId, req.authContext?.userId)

    // Separate features by status for better UI feedback
    const activeFeatures = createdFeatures.filter(f => f.active)
    const pendingFeatures = createdFeatures.filter(f => !f.active)

    // Get venue slug for billing URL
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { slug: true },
    })

    const response: any = {
      success: true,
      data: createdFeatures,
      summary: {
        total: createdFeatures.length,
        active: activeFeatures.length,
        pending: pendingFeatures.length,
      },
    }

    // Provide clear feedback based on payment status
    if (pendingFeatures.length > 0) {
      const pendingNames = pendingFeatures.map(f => f.feature.name).join(', ')
      response.message = `Payment required for ${pendingFeatures.length} feature(s): ${pendingNames}`
      response.paymentRequired = true
      response.billingUrl = venue?.slug ? `/dashboard/venues/${venue.slug}/billing` : `/dashboard/venues/${venueId}/billing`
    } else if (activeFeatures.length > 0) {
      response.message = `${activeFeatures.length} feature(s) activated successfully`
      response.paymentRequired = false
    } else {
      response.message = 'No features were added'
    }

    res.status(201).json(response)
  } catch (error) {
    logger.error('Error adding features to venue', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
      featureCodes: req.body?.featureCodes,
    })
    next(error)
  }
}

/**
 * Remove feature from venue and cancel subscription
 * DELETE /api/v1/dashboard/venues/:venueId/features/:featureId
 */
export async function removeVenueFeature(
  req: Request<{ venueId: string; featureId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, featureId } = req.params

    logger.info('Removing feature from venue', {
      venueId,
      featureId,
    })

    const removedFeature = await venueFeatureService.removeFeatureFromVenue(venueId, featureId, req.authContext?.userId)

    res.status(200).json({
      success: true,
      data: removedFeature,
      message: 'Feature removed and subscription canceled successfully',
    })
  } catch (error) {
    logger.error('Error removing feature from venue', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
      featureId: req.params?.featureId,
    })
    next(error)
  }
}

/**
 * Get Stripe invoices for a venue with pagination
 * GET /api/v1/dashboard/venues/:venueId/invoices?limit=10&starting_after=in_xxxxx
 */
export async function getVenueInvoices(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 10
    const starting_after = req.query.starting_after as string | undefined

    logger.info('Getting invoices for venue', { venueId, limit, starting_after })

    // Get venue to find Stripe customer ID
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        stripeCustomerId: true,
      },
    })

    if (!venue) {
      res.status(404).json({
        success: false,
        error: 'Venue not found',
      })
      return
    }

    if (!venue.stripeCustomerId) {
      // No Stripe customer = no invoices
      res.status(200).json({
        success: true,
        data: {
          invoices: [],
          hasMore: false,
        },
      })
      return
    }

    // Fetch invoices from Stripe with pagination
    const result = await stripeService.getCustomerInvoices(venue.stripeCustomerId, {
      limit,
      starting_after,
    })

    res.status(200).json({
      success: true,
      data: {
        invoices: result.invoices,
        hasMore: result.hasMore,
        lastInvoiceId: result.lastInvoiceId,
      },
    })
  } catch (error) {
    logger.error('Error getting venue invoices', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Download invoice PDF
 * GET /api/v1/dashboard/venues/:venueId/invoices/:invoiceId/download
 */
export async function downloadInvoice(
  req: Request<{ venueId: string; invoiceId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, invoiceId } = req.params

    logger.info('Downloading invoice', { venueId, invoiceId })

    // 🔴 Sólo facturas del cliente de Stripe de ESTE negocio (aislamiento entre negocios, 21-sep).
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true } })
    if (!venue?.stripeCustomerId) {
      res.status(404).json({ success: false, error: 'Factura no encontrada' })
      return
    }

    // Get invoice PDF URL from Stripe
    const pdfUrl = await stripeService.getInvoicePdfUrl(invoiceId, venue.stripeCustomerId)

    // Redirect to Stripe's hosted PDF
    res.redirect(pdfUrl)
  } catch (error) {
    logger.error('Error downloading invoice', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
      invoiceId: req.params?.invoiceId,
    })
    next(error)
  }
}

/**
 * Preview proration for subscription change
 * POST /api/v1/dashboard/venues/:venueId/features/:featureId/proration-preview
 * Body: { newFeatureCode: string }
 */
export async function previewSubscriptionChange(
  req: Request<{ venueId: string; featureId: string }, any, { newFeatureCode: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, featureId } = req.params
    const { newFeatureCode } = req.body

    logger.info('Previewing subscription change', { venueId, featureId, newFeatureCode })

    // Get current VenueFeature with subscription ID
    const venueFeature = await prisma.venueFeature.findFirst({
      where: {
        id: featureId,
        venueId,
      },
      include: { feature: true },
    })

    if (!venueFeature) {
      res.status(404).json({
        success: false,
        error: 'Feature subscription not found',
      })
      return
    }

    if (!venueFeature.stripeSubscriptionId) {
      res.status(400).json({
        success: false,
        error: 'No active subscription found for this feature',
      })
      return
    }

    // Get new feature to get its Stripe price ID
    const newFeature = await prisma.feature.findUnique({
      where: { code: newFeatureCode },
    })

    if (!newFeature || !newFeature.stripePriceId) {
      res.status(404).json({
        success: false,
        error: 'Target feature not found or has no price',
      })
      return
    }

    // 🔴 Un plan no se convierte en función suelta ni al revés por esta ruta: eso contrataría o
    // desharía un plan saltándose el checkout de planes (Codex, 21-sep). Se corta ANTES de Stripe.
    if (cruzaPlanYSuelta(venueFeature.feature.code, newFeature.code)) {
      res.status(400).json({
        success: false,
        error: 'Un plan no se cambia por una función suelta ni al revés. Usa el flujo de planes.',
        code: 'PLAN_CROSSING_NOT_ALLOWED',
      })
      return
    }

    // 🔴 Subir de plan con una suelta que el plan incluye y que sigue cobrando = pagar dos veces
    // (hallazgo #1). Parche inicial hasta que el cobro de la diferencia esté medido y auditado.
    if (newFeature.code === 'PLAN_PRO' || newFeature.code === 'PLAN_PREMIUM') {
      await venueFeatureService.assertSinCobroDobleAlSubir(venueId, newFeature.code === 'PLAN_PREMIUM' ? 'PREMIUM' : 'PRO')
    } else {
      // Cambiar a otra suelta ES comprar una suelta: cerrado hasta el rediseño (founder, 21-sep).
      if (!venueFeatureService.ventaSueltaAbierta()) {
        throw new ConflictError(MENSAJE_VENTA_SUELTA_CERRADA, 'ALA_CARTE_SALES_CLOSED')
      }
      // Cambiar una suelta por otra que el plan ya incluye = pagar aparte lo incluido (ronda 5, P1-3).
      await venueFeatureService.assertNoIncluidaEnElPlan(venueId, [newFeature.code])
    }

    // Get proration preview from Stripe
    const prorationDetails = await stripeService.previewSubscriptionProration(venueFeature.stripeSubscriptionId, newFeature.stripePriceId)

    res.status(200).json({
      success: true,
      data: {
        currentFeature: {
          id: venueFeature.feature.id,
          code: venueFeature.feature.code,
          name: venueFeature.feature.name,
          price: venueFeature.monthlyPrice,
        },
        newFeature: {
          id: newFeature.id,
          code: newFeature.code,
          name: newFeature.name,
          price: newFeature.monthlyPrice,
        },
        proration: prorationDetails,
      },
    })
  } catch (error) {
    logger.error('Error previewing subscription change', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
      featureId: req.params?.featureId,
    })
    next(error)
  }
}

/**
 * Update subscription to new feature/price
 * PUT /api/v1/dashboard/venues/:venueId/features/:featureId/subscription
 * Body: { newFeatureCode: string }
 */
export async function updateSubscription(
  req: Request<{ venueId: string; featureId: string }, any, { newFeatureCode: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, featureId } = req.params
    const { newFeatureCode } = req.body

    logger.info('Updating subscription', { venueId, featureId, newFeatureCode })

    // Get current VenueFeature
    const venueFeature = await prisma.venueFeature.findFirst({
      where: {
        id: featureId,
        venueId,
      },
      include: { feature: true },
    })

    if (!venueFeature) {
      res.status(404).json({
        success: false,
        error: 'Feature subscription not found',
      })
      return
    }

    if (!venueFeature.stripeSubscriptionId) {
      res.status(400).json({
        success: false,
        error: 'No active subscription found',
      })
      return
    }

    // Get new feature
    const newFeature = await prisma.feature.findUnique({
      where: { code: newFeatureCode },
    })

    if (!newFeature || !newFeature.stripePriceId) {
      res.status(404).json({
        success: false,
        error: 'Target feature not found or has no price',
      })
      return
    }

    // 🔴 Un plan no se convierte en función suelta ni al revés por esta ruta: eso contrataría o
    // desharía un plan saltándose el checkout de planes (Codex, 21-sep). Se corta ANTES de Stripe.
    if (cruzaPlanYSuelta(venueFeature.feature.code, newFeature.code)) {
      res.status(400).json({
        success: false,
        error: 'Un plan no se cambia por una función suelta ni al revés. Usa el flujo de planes.',
        code: 'PLAN_CROSSING_NOT_ALLOWED',
      })
      return
    }

    // 🔴 Plan → plan: CERRADO (founder, 22-sep, tras la 3ª ronda de Codex).
    if (newFeature.code === 'PLAN_PRO' || newFeature.code === 'PLAN_PREMIUM') {
      throw new ConflictError(MENSAJE_CAMBIO_DE_PLAN_CERRADO, 'CAMBIO_DE_PLAN_CERRADO')
    }
    // Cambiar a otra suelta ES comprar una suelta: cerrado hasta el rediseño (founder, 21-sep).
    if (!venueFeatureService.ventaSueltaAbierta()) {
      throw new ConflictError(MENSAJE_VENTA_SUELTA_CERRADA, 'ALA_CARTE_SALES_CLOSED')
    }
    // Cambiar una suelta por otra que el plan ya incluye = pagar aparte lo incluido (ronda 5, P1-3).
    await venueFeatureService.assertNoIncluidaEnElPlan(venueId, [newFeature.code])

    // 🔴 La colisión se comprueba ANTES de tocar Stripe (auditoría de Codex, 18-sep, hallazgo #8).
    // `VenueFeature` es única por `(venueId, featureId)`: si este negocio YA tiene una fila de la
    // feature destino, el `update` de abajo revienta con P2002 — pero para entonces Stripe ya
    // cambió el precio de la suscripción, y el cliente queda pagando el plan nuevo con la base
    // diciendo el viejo. Descubrirlo aquí cuesta una consulta; descubrirlo allá cuesta dinero.
    const filaDestino = await prisma.venueFeature.findUnique({
      where: { venueId_featureId: { venueId, featureId: newFeature.id } },
      select: { id: true },
    })
    if (filaDestino && filaDestino.id !== featureId) {
      res.status(409).json({
        success: false,
        error: 'Este negocio ya tiene ese plan contratado',
        code: 'FEATURE_ALREADY_SUBSCRIBED',
      })
      return
    }

    // Update subscription in Stripe
    const updatedSubscription = await stripeService.updateSubscriptionPrice(venueFeature.stripeSubscriptionId, newFeature.stripePriceId)

    // Update VenueFeature record
    let updatedVenueFeature
    try {
      updatedVenueFeature = await prisma.venueFeature.update({
        where: { id: featureId },
        data: {
          featureId: newFeature.id,
          monthlyPrice: newFeature.monthlyPrice,
          // Sin esto la fila conserva el precio VIEJO y miente a cualquiera que la lea.
          stripePriceId: newFeature.stripePriceId,
        },
        include: { feature: true },
      })
    } catch (error) {
      // 🚨 Stripe YA cambió y la base no: el negocio paga una cosa y aquí dice otra. Esto no se
      // puede tragar en un log genérico — alguien tiene que conciliarlo a mano.
      logger.error('🚨 Suscripción cambiada en Stripe pero NO en la base: conciliar a mano', {
        venueId,
        venueFeatureId: featureId,
        subscriptionId: venueFeature.stripeSubscriptionId,
        deFeature: venueFeature.feature.code,
        aFeature: newFeature.code,
        stripePriceId: newFeature.stripePriceId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }

    logger.info('✅ Subscription updated successfully', {
      venueId,
      oldFeature: venueFeature.feature.code,
      newFeature: newFeature.code,
      subscriptionId: updatedSubscription.id,
    })

    res.status(200).json({
      success: true,
      data: updatedVenueFeature,
      message: 'Subscription updated successfully',
    })
  } catch (error) {
    logger.error('Error updating subscription', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
      featureId: req.params?.featureId,
    })
    next(error)
  }
}

/**
 * Retry failed invoice payment
 * POST /api/v1/dashboard/venues/:venueId/invoices/:invoiceId/retry
 */
export async function retryInvoicePayment(
  req: Request<{ venueId: string; invoiceId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, invoiceId } = req.params

    logger.info('Retrying invoice payment', { venueId, invoiceId })

    // Get venue to verify customer
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        stripeCustomerId: true,
      },
    })

    if (!venue) {
      res.status(404).json({
        success: false,
        error: 'Venue not found',
      })
      return
    }

    if (!venue.stripeCustomerId) {
      res.status(400).json({
        success: false,
        error: 'No Stripe customer associated with this venue',
      })
      return
    }

    // Planes libres (D8, Codex b1b r12 #2): con un plan local vigente no se cobra una factura de un plan clásico (p. ej. la de un Pro
    // cancelado por impago que cubre parte de la cortesía): Avoqado no lo pudo cobrar encima. Sin planes libres no hay planes locales.
    if (await hayObligacionLocal(venueId, new Date())) throw new ConflictError(MENSAJE_FACTURA_CON_PLAN_LOCAL, PLAN_LOCAL_VIGENTE)

    // Retry payment using Stripe
    // 🔴 Sólo si la factura es del cliente de Stripe de ESTE negocio (aislamiento entre negocios, 21-sep).
    const paidInvoice = await stripeService.retryInvoicePayment(invoiceId, venue.stripeCustomerId)

    logger.info('✅ Invoice payment retry successful', {
      venueId,
      invoiceId,
      amount: paidInvoice.amount_due,
      status: paidInvoice.status,
    })

    res.status(200).json({
      success: true,
      data: {
        invoice: paidInvoice,
      },
      message: 'Payment retry successful',
    })
  } catch (error) {
    logger.error('Error retrying invoice payment', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
      invoiceId: req.params?.invoiceId,
    })
    next(error)
  }
}

/**
 * Get payment methods for venue
 * GET /api/v1/dashboard/venues/:venueId/payment-methods
 */
export async function getPaymentMethods(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params

    logger.info('Getting payment methods for venue', { venueId })

    // Get venue to find Stripe customer ID
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        stripeCustomerId: true,
      },
    })

    if (!venue) {
      res.status(404).json({
        success: false,
        error: 'Venue not found',
      })
      return
    }

    if (!venue.stripeCustomerId) {
      // No Stripe customer = no payment methods
      res.status(200).json({
        success: true,
        data: {
          paymentMethods: [],
        },
      })
      return
    }

    // Fetch payment methods from Stripe
    const paymentMethods = await stripeService.listPaymentMethods(venue.stripeCustomerId)

    res.status(200).json({
      success: true,
      data: {
        paymentMethods,
      },
    })
  } catch (error) {
    logger.error('Error getting payment methods', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}
