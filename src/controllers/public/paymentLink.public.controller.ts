/**
 * Payment Link Public Controller
 *
 * Handles public (unauthenticated) checkout flow for payment links.
 * Used by the avoqado-checkout frontend (pay.avoqado.io).
 *
 * @module controllers/public/paymentLink
 */

import { Request, Response } from 'express'
import * as paymentLinkService from '@/services/dashboard/paymentLink.service'
import logger from '@/config/logger'

/** 409 «El precio de esta liga cambió»: el código y el desglose nuevo, para que la página muestre el total nuevo. */
const precioCambiado = (error: any) => (error?.code === 'PAYMENT_LINK_PRICE_CHANGED' ? { code: error.code, details: error.details } : {})

/** Liga por prenda: talla agotada, ya no disponible o pago en curso; con el código la página recarga o espera. */
const CODIGOS_DE_TALLA = new Set(['PAYMENT_LINK_VARIANT_SOLD_OUT', 'PAYMENT_LINK_VARIANT_UNAVAILABLE', 'PAYMENT_LINK_PAYMENT_IN_PROGRESS'])
const deLaTalla = (error: any) => (CODIGOS_DE_TALLA.has(error?.code) ? { code: error.code } : {})

/** 400 de una liga de un solo uso ya cobrada: el código y el resumen del pago, para que la página muestre «Pagada». */
const yaPagada = (error: any) => (error?.code === 'PAYMENT_LINK_ALREADY_PAID' ? { code: error.code, details: error.details } : {})

/**
 * GET /api/v1/public/payment-links/:shortCode
 * Resolves a payment link by short code — returns venue branding + link data
 */
export async function resolvePaymentLink(req: Request, res: Response) {
  try {
    const { shortCode } = req.params

    // `t` (opcional, validado por el esquema): el token de la pestaña; la talla que tiene apartada sale como suya.
    const data = await paymentLinkService.getPaymentLinkByShortCode(shortCode, req.query?.t as string | undefined)

    res.json({
      success: true,
      data,
    })
  } catch (error: any) {
    // Una liga pagada, vencida o inexistente es una respuesta normal: aviso sin el detalle (lleva la liga del recibo).
    if (error?.statusCode && error.statusCode < 500) {
      logger.warn('Payment link not available', {
        shortCode: req.params.shortCode,
        statusCode: error.statusCode,
        code: error.code,
        message: error.message,
      })
    } else {
      logger.error('Error resolving payment link:', error)
    }
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Liga de pago no encontrada',
      ...yaPagada(error),
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/checkout
 * Creates a checkout session: tokenizes card, prepares for charge
 */
export async function createCheckout(req: Request, res: Response) {
  try {
    const { shortCode } = req.params

    const result = await paymentLinkService.createCheckoutSession(shortCode, req.body)

    res.status(201).json({
      success: true,
      data: result,
    })
  } catch (error: any) {
    logger.error('Error creating checkout session:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Error al procesar el pago',
      ...precioCambiado(error),
      // El código sí; el identificador del cobro en vuelo NO (es de otro pagador; va al registro del servidor).
      ...(error.code === 'PAYMENT_IN_FLIGHT' ? { code: error.code } : {}),
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/stripe-checkout
 *
 * Stripe Connect hosted-checkout entry point. The customer never enters card
 * details on Avoqado's domain — we create a Stripe Checkout Session with
 * `application_fee_amount` (Avoqado's margin) and return the redirect URL.
 * The public checkout site (pay.avoqado.io) `window.location.assign`s to it.
 *
 * Body: { amount?, quantity?, tipAmount?, customerEmail?, customFieldResponses? }
 */
export async function createStripeCheckout(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const result = await paymentLinkService.createStripeCheckoutForPaymentLink(shortCode, req.body)
    res.status(201).json({ success: true, data: result })
  } catch (error: any) {
    logger.error('Error creating Stripe checkout for payment link:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Error al iniciar pago con Stripe',
      ...precioCambiado(error),
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/payment-intent
 *
 * Stripe Connect Elements (inline) entry point. Creates a PaymentIntent on
 * the connected account with Avoqado's `application_fee_amount` and returns
 * the `client_secret` for the public checkout site to render Stripe Elements
 * inline. Customer never leaves `pay.avoqado.io`.
 *
 * Body: { amount?, quantity?, tipAmount?, customerEmail?, customFieldResponses?, productId?, browserToken? }
 */
export async function createStripePaymentIntent(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const result = await paymentLinkService.createStripePaymentIntentForPaymentLink(shortCode, req.body)
    res.status(201).json({ success: true, data: result })
  } catch (error: any) {
    logger.error('Error creating Stripe PaymentIntent for payment link:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Error al iniciar pago con Stripe',
      ...precioCambiado(error),
      ...deLaTalla(error),
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/mp-payment-intent
 *
 * Mercado Pago Bricks (inline) entry point. Returns the seller's publicKey
 * + sessionId so the frontend Brick can initialize and tokenize the card
 * in-iframe. Customer stays on `pay.avoqado.io`.
 *
 * Body: { amount?, tipAmount?, customerEmail?, customFieldResponses? }
 */
export async function createMercadoPagoPaymentIntent(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const result = await paymentLinkService.createMercadoPagoPaymentIntentForPaymentLink(shortCode, req.body)
    res.status(201).json({ success: true, data: result })
  } catch (error: any) {
    logger.error('Error creating MP payment intent for payment link:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Error al iniciar pago con Mercado Pago',
      ...precioCambiado(error),
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/mp-pay
 *
 * Called by the frontend Brick's onSubmit. Receives the card token + payer
 * info, creates the MP payment on the connected seller's account with
 * `application_fee`, and returns the immediate result (approved/pending/3DS).
 *
 * Final status arrives later via webhook (handleIpn).
 *
 * Body: { sessionId, token, paymentMethodId, installments, issuerId?, payer: {...} }
 */
export async function executeMercadoPagoPayment(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const { sessionId, ...payInput } = req.body
    if (!sessionId) {
      return res.status(400).json({ success: false, error: 'sessionId es requerido' })
    }
    const result = await paymentLinkService.executeMercadoPagoPaymentForPaymentLink(shortCode, sessionId, payInput)
    // Lo mismo que contesta la consulta, en el mismo viaje: la página no vuelve a preguntar algo que ya se le puede decir (hz:3e3883b6:D5).
    const session = await paymentLinkService.getSessionStatus(shortCode, sessionId).catch(() => undefined)
    // Para `tarjetasSinCobrarLimit`: el 201 no dice que no se cobró. A veces sólo lo sabe la sesión (el aviso del rechazo llegó antes que esta respuesta).
    res.locals.sinCobrar = !!session?.errorCode || ['rejected', 'cancelled'].includes(result.status)
    res.status(201).json({ success: true, data: { ...result, session } })
  } catch (error: any) {
    logger.error('Error executing MP payment for payment link:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Error al procesar pago con Mercado Pago',
      ...codigoDeMpPay(error),
    })
  }
}

/** Lo que la página de pago entiende de un `mp-pay` que falló, sea de una liga o del cobro directo del negocio. Uno interno nunca se publica. */
export function codigoDeMpPay(error: { code?: string }): { code?: string; details?: { notCharged: true } } {
  // En camino: ya se está revisando y la página deja de ofrecer que se repita. Datos no aceptados: no se cobró, y deja corregirlos.
  if (['PAYMENT_IN_FLIGHT', 'PAYMENT_DATA_REJECTED'].includes(error.code ?? '')) return { code: error.code }
  // hz:77a30fe8:D1: con éste la página sabe que ESTE envío no cobró. Un pago que ya no se puede cobrar (hz:57ef22f9:D4) sale con el mismo,
  // que es el que entienden las páginas que ya están abiertas, y `notCharged`: tampoco cobró un envío anterior, porque el intento se cerró.
  if (error.code === 'PAYMENT_NOT_CHARGED') return { code: 'VENUE_NOT_OPERATIONAL', details: { notCharged: true } }
  return error.code === 'VENUE_NOT_OPERATIONAL' ? { code: error.code } : {}
}

/**
 * POST /api/v1/public/payment-links/:shortCode/charge
 * Completes the charge after 3DS (if applicable)
 */
export async function completeCharge(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const { sessionId, threeDSTransactionId } = req.body

    const result = await paymentLinkService.completeCharge(shortCode, sessionId, threeDSTransactionId)

    res.json({
      success: true,
      data: result,
    })
  } catch (error: any) {
    logger.error('Error completing charge:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Error al completar el cobro',
      // Auditoría 2026-09-30: un resultado desconocido devuelve la sesión que quedó retenida (la que mandó este mismo pagador).
      ...(error.code === 'PAYMENT_OUTCOME_UNKNOWN' && typeof req.body?.sessionId === 'string'
        ? { code: error.code, sessionId: req.body.sessionId }
        : {}),
      // hz:77a30fe8:D4: con estos dos consta que NO se cobró (el banco dijo que no, o el negocio está suspendido). Ningún otro 400 lo asegura.
      ...(['PAYMENT_NOT_CHARGED', 'VENUE_NOT_OPERATIONAL'].includes(error.code) ? { code: error.code } : {}),
    })
  }
}

/**
 * GET /api/v1/public/payment-links/:shortCode/session/:sessionId
 * Gets session status (for polling after 3DS redirect)
 */
export async function getSessionStatus(req: Request, res: Response) {
  try {
    const { shortCode, sessionId } = req.params

    const result = await paymentLinkService.getSessionStatus(shortCode, sessionId)

    res.json({
      success: true,
      data: result,
    })
  } catch (error: any) {
    logger.error('Error getting session status:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'Sesión no encontrada',
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/send-receipt-whatsapp
 * Sends the Stripe-hosted receipt for a completed payment to a customer-
 * provided phone number via the venue's WhatsApp Business template.
 */
export async function sendReceiptWhatsapp(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const { sessionId, phone } = req.body as { sessionId: string; phone: string }

    const result = await paymentLinkService.sendPaymentLinkReceiptWhatsapp(shortCode, sessionId, phone)

    res.json({ success: true, data: result })
  } catch (error: any) {
    logger.error('Error sending receipt via WhatsApp:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'No se pudo enviar el recibo por WhatsApp',
    })
  }
}

/**
 * POST /api/v1/public/payment-links/:shortCode/send-receipt-email
 * Emails the Stripe-hosted receipt for a completed payment to a customer-
 * supplied address using the existing transactional template.
 */
export async function sendReceiptEmail(req: Request, res: Response) {
  try {
    const { shortCode } = req.params
    const { sessionId, email } = req.body as { sessionId: string; email: string }

    const result = await paymentLinkService.sendPaymentLinkReceiptEmail(shortCode, sessionId, email)

    res.json({ success: true, data: result })
  } catch (error: any) {
    logger.error('Error sending receipt via email:', error)
    res.status(error.statusCode || 500).json({
      success: false,
      error: error.message || 'No se pudo enviar el recibo por correo',
    })
  }
}
