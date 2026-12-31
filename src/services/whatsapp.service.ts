/**
 * WhatsApp Business API Service
 *
 * Sends messages via Meta Cloud API (WhatsApp Business).
 * Uses pre-approved message templates for transactional messages.
 *
 * Prerequisites:
 * 1. Meta Business Manager account
 * 2. WhatsApp Business API configured
 * 3. Approved message templates in es_MX
 * 4. Environment variables: WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_ACCESS_TOKEN (the support assistant sends from its own number:
 *    SUPPORT_WHATSAPP_PHONE_NUMBER_ID and, optionally, SUPPORT_WHATSAPP_ACCESS_TOKEN; see src/config/supportWhatsapp.ts)
 *
 * Templates:
 * - receipt_link: Receipt link (3 params: venueName, totalAmount, receiptUrl)
 * - purchase_confirmation: Purchase confirmation (3 params: name, venue, amount)
 * - reservation_confirmation: Reservation confirmation (4 params: name, venue, date, time)
 * - reservation_reminder: Reservation reminder (4 params: name, venue, date, time)
 * - reservation_reschedule: Reservation reschedule (5 params: name, venue, date, time, message)
 * - reservation_cancelled: El negocio canceló la reservación o la clase (4 params: name, venue, date, time + botón con el slug)
 * - order_status_update: Order status update (3 params: name, venue, status)
 * - gift_card_delivery: Gift card delivery (4 params: venue, amount, from, folio + URL button with the pageToken)
 */

import logger from '@/config/logger'
import { telefonoTapado } from '@/observability/contactosTapados'
import { sanitizeServiceMessage, sanitizeTemplateVar, stripWhatsappControls, isWhatsappWamid } from '@/utils/whatsappSanitize'
import { omitirPorDemo } from './demo/candadoDemo'
import { supportTextCap } from './support/texts'
import { supportPhoneNumberId, supportWhatsappAccessToken } from '@/config/supportWhatsapp'

const WHATSAPP_API_URL = 'https://graph.facebook.com/v21.0'

// ===== TYPES =====

interface WhatsAppReceiptData {
  venueName: string
  totalAmount: string
  receiptUrl: string
}

interface WhatsAppPaymentLinkShareData {
  /** Restaurant/venue name — fills {{1}} in the approved template. */
  venueName: string
  /** Free-form description of what's being charged — fills {{2}}. Typical
   *  format: "Hamburguesa BBQ — $164.50 MXN". Caller formats. */
  concepto: string
  /** Full payment-link URL the customer taps to pay — fills {{3}}. */
  paymentLinkUrl: string
}

interface WhatsAppPurchaseConfirmationData {
  customerName: string
  venueName: string
  amount: string
}

interface WhatsAppReservationData {
  customerName: string
  venueName: string
  date: string
  time: string
}

interface WhatsAppOrderStatusData {
  customerName: string
  venueName: string
  status: string
}

type WhatsAppTemplateParam = { type: 'text'; text: string }

// ===== CORE SENDER =====

/**
 * Normalize phone number to E.164 format without +
 * Cleans spaces/dashes, defaults to Mexico +52 for 10-digit numbers
 */
function normalizePhone(phone: string): string {
  const clean = phone.replace(/[\s\-()]/g, '')
  if (clean.startsWith('+')) return clean.replace('+', '')
  if (clean.length === 10) return `52${clean}`
  return clean
}

// Send a WhatsApp template message via Meta Cloud API. Throws on failure.
// Returns the Cloud API messageId (wamid) so callers that need to track the
// outbound message in their own state machine (e.g. the venue-chat relay) can
// store it. Exported wrappers below translate this back to Promise<boolean> for
// backward compatibility.
async function sendTemplateMessage(
  phone: string,
  templateName: string,
  parameters: WhatsAppTemplateParam[],
  /**
   * Optional dynamic-URL button parameter. When set, appends a `button`
   * component (sub_type `url`, index `0`) so the template's URL button gets its
   * variable filled. Meta dynamic URL buttons append exactly ONE variable to a
   * static prefix baked into the template (e.g. base `https://book.avoqado.io/`
   * + this suffix). Only pass this for templates that actually declare a URL
   * button — sending it to a button-less template makes Meta reject the call.
   */
  buttonUrlParam?: string,
  /**
   * Template translation language code. Defaults to 'es_MX' (matches every
   * existing transactional template). Override only when a template was
   * approved under a different locale — e.g. the Authentication template
   * `otp_verify` exists in 'es', and sending it as 'es_MX' fails with Meta
   * error #132001 ("does not exist in the translation").
   */
  languageCode: string = 'es_MX',
  /**
   * Tope propio de la petición (ms). Sólo lo pasan la entrega de tarjetas de regalo (1b S3, I1): su reclamo en la fila dura
   * 5 min y sin tope undici espera hasta 300 s; y la liga del anticipo de una cita (hz:0e9fdf20:D1), que espera RECEPCIÓN. Los
   * demás llamadores no lo pasan y siguen exactamente igual.
   */
  timeoutMs?: number,
  /** Códigos de un solo uso (kiosco): los logs tampoco llevan el mensaje de Meta ni el resultado. */
  opciones: { logSeguro?: boolean } = {},
): Promise<{ messageId: string }> {
  const seguro = opciones.logSeguro === true
  // Negocios demo (capa 2): ningún WhatsApp sale de un negocio demo. Se contesta como enviado para no romper a quien llama.
  const motivoDemo = await omitirPorDemo(`WhatsApp «${templateName}»`)
  if (motivoDemo === 'sin confirmar') throw new Error('No se pudo confirmar el negocio: el WhatsApp no se envió')
  if (motivoDemo) return { messageId: 'negocio-demo' }
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN

  if (!phoneNumberId || !accessToken) {
    logger.warn('WhatsApp Business API not configured. Set WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_ACCESS_TOKEN.')
    throw new Error('WhatsApp Business API no está configurado')
  }

  const fullPhone = normalizePhone(phone)
  const telefonoEnLog = telefonoTapado(fullPhone)
  const url = `${WHATSAPP_API_URL}/${phoneNumberId}/messages`

  const components: Array<Record<string, unknown>> = [
    {
      type: 'body',
      parameters,
    },
  ]
  if (buttonUrlParam) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: buttonUrlParam }],
    })
  }

  const body = {
    messaging_product: 'whatsapp',
    to: fullPhone,
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode },
      components,
    },
  }

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(body),
      // El aborto cae en el `catch` de abajo como cualquier fallo de red («No se pudo enviar…»).
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    })

    const result = (await response.json()) as Record<string, any>

    if (!response.ok) {
      const errorMsg = result?.error?.message || `HTTP ${response.status}`
      if (seguro) logger.error('WhatsApp API error', { phone: telefonoEnLog, template: templateName, status: response.status })
      else logger.error(`WhatsApp API error: ${errorMsg}`, { phone: telefonoEnLog, template: templateName, status: response.status })
      // Con el código de Meta, quien llama distingue «la plantilla no existe / no está aprobada» de un fallo pasajero
      // (tarjetas de regalo, S3). El mensaje no cambia: los demás llamadores siguen leyendo «Error al enviar WhatsApp».
      throw new WhatsappCloudApiError(
        `Error al enviar WhatsApp: ${errorMsg}`,
        typeof result?.error?.code === 'number' ? result.error.code : undefined,
      )
    }

    const messageId = result?.messages?.[0]?.id
    if (!messageId) {
      if (seguro) logger.error('WhatsApp API returned 200 but no messages[0].id', { phone: telefonoEnLog, template: templateName })
      else
        logger.error('WhatsApp API returned 200 but no messages[0].id', {
          phone: telefonoEnLog,
          template: templateName,
          result: { ...result, contacts: undefined },
        })
      throw new Error('Error al enviar WhatsApp: no message id in response')
    }

    logger.info(`WhatsApp template "${templateName}" sent to ${telefonoEnLog}`, { messageId })
    return { messageId }
  } catch (error) {
    if ((error as Error).message.startsWith('Error al enviar') || (error as Error).message.startsWith('WhatsApp Business API')) {
      throw error
    }
    if (seguro) logger.error('WhatsApp send failed', { phone: telefonoEnLog, template: templateName, error: (error as Error).name })
    else logger.error(`WhatsApp send failed: ${(error as Error).message}`, { phone: telefonoEnLog, template: templateName })
    throw new Error(`No se pudo enviar el mensaje de WhatsApp: ${(error as Error).message}`)
  }
}

// ===== TEMPLATE-SPECIFIC SENDERS =====

/**
 * Send receipt link via WhatsApp
 * Template: receipt_link — params: {{1}}=venueName, {{2}}=totalAmount, {{3}}=receiptUrl
 */
export async function sendReceiptWhatsApp(phone: string, data: WhatsAppReceiptData): Promise<boolean> {
  await sendTemplateMessage(phone, 'receipt_link', [
    { type: 'text', text: data.venueName },
    { type: 'text', text: data.totalAmount },
    { type: 'text', text: data.receiptUrl },
  ])
  return true
}

/**
 * Send a stamped CFDI (factura) to a customer via WhatsApp.
 *
 * Uses an approved UTILITY template (params: {{1}}=venue, {{2}}=folio,
 * {{3}}=invoiceUrl) — mirror of `receipt_link`. The template name is
 * configurable via WHATSAPP_TEMPLATE_INVOICE_LINK so we can point it at whatever
 * name Meta approves without a code change (default `invoice_link`).
 *
 * Suggested template body (submit to Meta as UTILITY, es_MX):
 *   Hola, tu factura de {{1}} está lista.
 *   Folio: {{2}}
 *   Descárgala aquí: {{3}}
 *   ¡Gracias por tu preferencia!
 */
export async function sendCfdiWhatsApp(phone: string, data: { venueName: string; folio: string; invoiceUrl: string }): Promise<boolean> {
  const template = process.env.WHATSAPP_TEMPLATE_INVOICE_LINK || 'invoice_link'
  await sendTemplateMessage(phone, template, [
    { type: 'text', text: data.venueName },
    { type: 'text', text: data.folio },
    { type: 'text', text: data.invoiceUrl },
  ])
  return true
}

/**
 * Share a payment link with a customer via WhatsApp.
 *
 * Uses the approved Utility template `payment_link_share` — body copy:
 *
 *   Hola, {{1}} te envió una liga de pago.
 *   Concepto: {{2}}
 *   Paga de forma segura aquí: {{3}}
 *   ¡Gracias por tu preferencia!
 *
 * Template name is configurable via WHATSAPP_TEMPLATE_PAYMENT_LINK_SHARE so
 * we can swap to a renamed/v2 template without a code change if Meta ever
 * asks us to.
 */
export async function sendPaymentLinkShareWhatsApp(
  phone: string,
  data: WhatsAppPaymentLinkShareData,
  timeoutMs?: number,
): Promise<boolean> {
  const template = process.env.WHATSAPP_TEMPLATE_PAYMENT_LINK_SHARE || 'payment_link_share'
  await sendTemplateMessage(
    phone,
    template,
    [
      { type: 'text', text: data.venueName },
      { type: 'text', text: data.concepto },
      { type: 'text', text: data.paymentLinkUrl },
    ],
    undefined,
    'es_MX',
    timeoutMs,
  )
  return true
}

/**
 * Q3 (tarjetas de regalo 1b): los códigos de Meta que significan «esta plantilla no se puede usar» — la entrega pasa a
 * «No se entregó» sin reintentos. 132001 (no existe en ese idioma) está medido en este repo (`otp_verify` en es_MX, ver
 * `sendTemplateMessage`); 132015 (pausada) y 132016 (deshabilitada) salen de la documentación de Meta y NO se midieron aquí.
 */
export const CODIGOS_DE_PLANTILLA_NO_DISPONIBLE: ReadonlySet<number> = new Set([132001, 132015, 132016])

/** ¿Hay con qué mandar? Sin estas dos variables `sendTemplateMessage` truena antes de llamar a Meta. */
export function whatsappConfigurado(): boolean {
  return Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN)
}

/**
 * Entrega una tarjeta de regalo (1b S3, Q3) con la plantilla UTILITY `gift_card_delivery` (es_MX), cuerpo:
 *
 *   Recibiste una tarjeta de regalo de {{1}} por {{2}}. Te la regaló {{3}}. Folio: {{4}}. …
 *
 * y el botón «Ver mi tarjeta» a `https://pay.avoqado.io/tarjeta/{{1}}` con el `pageToken`. Nunca lleva el código: sólo la
 * página lo enseña (`docs/audit/2026-10-19-tarjetas-1b/plantilla-whatsapp.md`). Nombre configurable con
 * WHATSAPP_TEMPLATE_GIFT_CARD_DELIVERY (molde `payment_link_share`). Lanza `WhatsappCloudApiError` con el código de Meta.
 *
 * I1: tope de 20 s, holgado para una respuesta normal de Meta, para que un envío colgado no venza el reclamo de la entrega. El
 * aborto llega como fallo de red y la entrega lo reprograma.
 */
export async function sendGiftCardDeliveryWhatsApp(
  phone: string,
  d: { negocio: string; monto: string; deParteDe: string; folio: string; pageToken: string },
): Promise<{ messageId: string }> {
  const template = process.env.WHATSAPP_TEMPLATE_GIFT_CARD_DELIVERY || 'gift_card_delivery'
  return sendTemplateMessage(
    phone,
    template,
    [
      { type: 'text', text: sanitizeTemplateVar(d.negocio, 60) },
      { type: 'text', text: d.monto },
      { type: 'text', text: sanitizeTemplateVar(d.deParteDe, 60) },
      { type: 'text', text: d.folio },
    ],
    d.pageToken,
    'es_MX',
    20_000,
  )
}

/**
 * Send purchase confirmation via WhatsApp
 * Template: purchase_confirmation (aprobada por Meta, UTILITY, es_MX) — params: {{1}}=nombre de pila, {{2}}=negocio,
 * {{3}}=monto con su moneda («$1,250.00»). La usa la compra de paquetes del kiosco (`fulfillPurchase`).
 */
export async function sendPurchaseConfirmationWhatsApp(phone: string, data: WhatsAppPurchaseConfirmationData): Promise<boolean> {
  await sendTemplateMessage(
    phone,
    'purchase_confirmation',
    [
      { type: 'text', text: sanitizeTemplateVar(data.customerName, 60) },
      { type: 'text', text: sanitizeTemplateVar(data.venueName, 60) },
      { type: 'text', text: data.amount },
    ],
    undefined,
    'es_MX',
    // Con tope propio: sin él undici espera hasta 300 s.
    20_000,
  )
  return true
}

/**
 * Build the dynamic suffix for the WhatsApp "Gestionar mi cita" URL button.
 *
 * Meta dynamic URL buttons append exactly ONE variable to a static prefix that
 * lives in the approved template (base `https://book.avoqado.io/`). We fill that
 * variable with `<venueSlug>?manage=<cancelSecret>` so the customer lands on the
 * same self-service manage page the confirmation email links to.
 *
 * Returns `null` when we don't have enough to build a working link (missing slug
 * or cancelSecret) — callers fall back to the plain, button-less templates.
 */
function buildManageUrlSuffix(venueSlug?: string | null, cancelSecret?: string | null): string | null {
  if (!venueSlug || !cancelSecret) return null
  return `${venueSlug}?manage=${encodeURIComponent(cancelSecret)}`
}

/**
 * Format picked modifiers as a single line for the WhatsApp template.
 * Example: "Esmalte de color +$150, Por uña × 3 +$30"
 * Returns empty string when no modifiers — caller decides which template to use.
 */
export function formatModifiersForWhatsApp(modifiers: Array<{ name: string | null; quantity: number; price: number }>): string {
  return modifiers
    .filter(m => m.name)
    .map(m => {
      const qtyLabel = m.quantity > 1 ? ` × ${m.quantity}` : ''
      const total = m.price * m.quantity
      const priceLabel = total > 0 ? ` +$${total.toLocaleString('es-MX', { maximumFractionDigits: 0 })}` : ''
      return `${m.name}${qtyLabel}${priceLabel}`
    })
    .join(', ')
}

/**
 * Send reservation confirmation via WhatsApp
 * Template: reservation_confirmation — params: {{1}}=name, {{2}}=venue, {{3}}=date, {{4}}=time
 *
 * When `data.extras` is set (modifier breakdown), routes to the extended template
 * `reservation_confirmation_with_extras` which adds {{5}}=extras line.
 *
 * AWAITING META TEMPLATE APPROVAL — register a new template named
 * `reservation_confirmation_with_extras` (es_MX) with 5 body params:
 *   "Hola {{1}}, confirmamos tu cita en {{2}} el {{3}} a las {{4}}. Extras: {{5}}"
 * Until approved, callers should leave `extras` undefined so the legacy 4-param
 * template fires — modifier info will still reach the customer via the email.
 */
export async function sendReservationConfirmationWhatsApp(
  phone: string,
  data: WhatsAppReservationData & { extras?: string; venueSlug?: string | null; cancelSecret?: string | null },
): Promise<boolean> {
  // Preferred path: manage-enabled template with a "Gestionar mi cita" URL
  // button so the customer can self-cancel/reschedule straight from WhatsApp
  // (the #1 channel in MX). Gated on BOTH the env var (set only once ops has
  // registered + Meta-approved the template) AND a buildable manage link, so
  // until those exist we fall through to today's exact behavior — zero risk of
  // breaking live confirmations. Always sends 5 body params (extras → "—" when
  // none) so a single template covers the with/without-extras cases.
  const manageTemplate = process.env.WHATSAPP_TEMPLATE_RESERVATION_CONFIRMATION_MANAGE
  const manageSuffix = buildManageUrlSuffix(data.venueSlug, data.cancelSecret)
  if (manageTemplate && manageSuffix) {
    await sendTemplateMessage(
      phone,
      manageTemplate,
      [
        { type: 'text', text: data.customerName },
        { type: 'text', text: data.venueName },
        { type: 'text', text: data.date },
        { type: 'text', text: data.time },
        { type: 'text', text: data.extras && data.extras.trim().length > 0 ? data.extras : '—' },
      ],
      manageSuffix,
    )
    return true
  }

  if (data.extras && data.extras.trim().length > 0) {
    await sendTemplateMessage(phone, 'reservation_confirmation_with_extras', [
      { type: 'text', text: data.customerName },
      { type: 'text', text: data.venueName },
      { type: 'text', text: data.date },
      { type: 'text', text: data.time },
      { type: 'text', text: data.extras },
    ])
    return true
  }
  await sendTemplateMessage(phone, 'reservation_confirmation', [
    { type: 'text', text: data.customerName },
    { type: 'text', text: data.venueName },
    { type: 'text', text: data.date },
    { type: 'text', text: data.time },
  ])
  return true
}

/**
 * Send reservation reminder via WhatsApp
 * Template: reservation_reminder — params: {{1}}=name, {{2}}=venue, {{3}}=date, {{4}}=time
 */
export async function sendReservationReminderWhatsApp(
  phone: string,
  data: WhatsAppReservationData & { venueSlug?: string | null; cancelSecret?: string | null },
): Promise<boolean> {
  // Same gated manage-button strategy as the confirmation: when ops has
  // registered the manage-enabled reminder template (env set) and we can build
  // a manage link, send the variant with a "Gestionar mi cita" button.
  // Otherwise fall back to today's plain reminder template.
  const manageTemplate = process.env.WHATSAPP_TEMPLATE_RESERVATION_REMINDER_MANAGE
  const manageSuffix = buildManageUrlSuffix(data.venueSlug, data.cancelSecret)
  if (manageTemplate && manageSuffix) {
    await sendTemplateMessage(
      phone,
      manageTemplate,
      [
        { type: 'text', text: data.customerName },
        { type: 'text', text: data.venueName },
        { type: 'text', text: data.date },
        { type: 'text', text: data.time },
      ],
      manageSuffix,
    )
    return true
  }

  await sendTemplateMessage(phone, 'reservation_reminder', [
    { type: 'text', text: data.customerName },
    { type: 'text', text: data.venueName },
    { type: 'text', text: data.date },
    { type: 'text', text: data.time },
  ])
  return true
}

/**
 * Send reservation reschedule via WhatsApp
 * Template: reservation_reschedule — params:
 *   {{1}}=name, {{2}}=venue, {{3}}=date, {{4}}=time, {{5}}=staff message (or default)
 *
 * If `data.message` is empty/undefined, sends a sensible default in {{5}} so the
 * Meta template (which requires non-empty variables) does not reject the send.
 */
export async function sendReservationRescheduleWhatsApp(
  phone: string,
  data: WhatsAppReservationData & { message?: string },
): Promise<boolean> {
  const fifth = data.message?.trim() || 'Te esperamos.'
  await sendTemplateMessage(phone, 'reservation_reschedule', [
    { type: 'text', text: data.customerName },
    { type: 'text', text: data.venueName },
    { type: 'text', text: data.date },
    { type: 'text', text: data.time },
    { type: 'text', text: fifth },
  ])
  return true
}

/**
 * Avisa por WhatsApp que el NEGOCIO canceló la reservación o la clase (hz:cc60a312:D2).
 * Template: reservation_cancelled (UTILITY, es_MX; dada de alta en Meta el 8-dic-2026) — params:
 *   {{1}}=nombre de pila, {{2}}=negocio, {{3}}=fecha, {{4}}=hora, y el botón «Reservar otro horario» a
 *   `https://book.avoqado.io/{{1}}` con el slug del negocio. Nombre configurable con WHATSAPP_TEMPLATE_RESERVATION_CANCELLED.
 * Lanza `WhatsappCloudApiError` si Meta la rechaza (p. ej. 132001 mientras la plantilla siga PENDING): quien llama decide;
 * un aviso nunca debe tumbar la cancelación.
 */
export async function sendReservationCancelledWhatsApp(
  phone: string,
  data: WhatsAppReservationData & { venueSlug: string },
): Promise<boolean> {
  const template = process.env.WHATSAPP_TEMPLATE_RESERVATION_CANCELLED || 'reservation_cancelled'
  await sendTemplateMessage(
    phone,
    template,
    [
      { type: 'text', text: sanitizeTemplateVar(data.customerName, 60) },
      { type: 'text', text: sanitizeTemplateVar(data.venueName, 60) },
      { type: 'text', text: data.date },
      { type: 'text', text: data.time },
    ],
    data.venueSlug,
  )
  return true
}

/**
 * Send order status update via WhatsApp
 * Template: order_status_update — params: {{1}}=name, {{2}}=venue, {{3}}=status
 */
export async function sendOrderStatusUpdateWhatsApp(phone: string, data: WhatsAppOrderStatusData): Promise<boolean> {
  await sendTemplateMessage(phone, 'order_status_update', [
    { type: 'text', text: data.customerName },
    { type: 'text', text: data.venueName },
    { type: 'text', text: data.status },
  ])
  return true
}

// ===== VENUE CHAT (relay) =====

export interface VenueChatTemplateParams {
  venueName: string // {{1}}
  customerName: string // {{2}}
  shortCode: string // {{3}}
  flowLabel: string // {{4}}
  messageBody: string // {{5}}
}

// Send the venue_new_customer_message_v2 utility template. Used by the relay
// to notify the venue (on WhatsApp) of a new customer message when the 24h
// service window is closed. Returns wamid so the relay can correlate the
// venue's WhatsApp reply back to the originating chat session.
export async function sendVenueChatTemplate(phone: string, params: VenueChatTemplateParams): Promise<{ messageId: string }> {
  const sanitized: WhatsAppTemplateParam[] = [
    { type: 'text', text: sanitizeTemplateVar(params.venueName, 60) },
    { type: 'text', text: sanitizeTemplateVar(params.customerName, 40) },
    { type: 'text', text: sanitizeTemplateVar(params.shortCode, 8) },
    { type: 'text', text: sanitizeTemplateVar(params.flowLabel, 30) },
    { type: 'text', text: sanitizeTemplateVar(params.messageBody, 250) },
  ]
  return sendTemplateMessage(phone, 'venue_new_customer_message_v2', sanitized)
}

// Error subclass that carries the Cloud API numeric error code so callers can
// branch on specific failures — e.g. 131047 ("Re-engagement message") means
// the 24h window closed and the relay must retry as a template.
export class WhatsappCloudApiError extends Error {
  cloudApiErrorCode?: number
  httpStatus?: number
  constructor(message: string, code?: number, httpStatus?: number) {
    super(message)
    this.name = 'WhatsappCloudApiError'
    this.cloudApiErrorCode = code
    this.httpStatus = httpStatus
  }
}

// Send a free-form service (non-template) text message. Valid only inside an
// open 24h customer-service window. Caller must check WhatsappContactWindow
// before invoking. On Cloud API failure, throws WhatsappCloudApiError so the
// caller can branch on cloudApiErrorCode (e.g. 131047 → fall back to template).
export async function sendServiceMessage(
  phone: string,
  body: string,
  options: { timeoutMs?: number; safeSupportLogs?: boolean; beforeSend?: () => Promise<void> } = {},
): Promise<{ messageId: string }> {
  const motivoDemo = await omitirPorDemo('WhatsApp de servicio')
  if (motivoDemo === 'sin confirmar') throw new Error('No se pudo confirmar el negocio: el WhatsApp no se envió')
  if (motivoDemo) {
    if (options.safeSupportLogs) throw new Error('La demostración no entrega mensajes de soporte.')
    return { messageId: 'negocio-demo' }
  }
  // T-F14: a support send (safeSupportLogs) leaves from the support's own number with its token; every other send, as before.
  const phoneNumberId = options.safeSupportLogs ? supportPhoneNumberId() : process.env.WHATSAPP_PHONE_NUMBER_ID
  const accessToken = options.safeSupportLogs ? supportWhatsappAccessToken() : process.env.WHATSAPP_ACCESS_TOKEN
  if (!phoneNumberId || !accessToken) {
    throw new Error('WhatsApp Business API no está configurado')
  }

  const fullPhone = normalizePhone(phone)
  const sanitized = options.safeSupportLogs ? stripWhatsappControls(body) : sanitizeServiceMessage(body)
  // T-F10c: a support text within the drafted cap (1,500) or, longer, the literal guide up to 3,500 (supportTextCap; WhatsApp
  // takes 4,096).
  if (options.safeSupportLogs && (!sanitized.trim() || sanitized.length > supportTextCap(sanitized)))
    throw new Error('El mensaje de soporte debe estar completo y caber en su tope de caracteres.')
  const timeoutMs = options.timeoutMs ?? (options.safeSupportLogs ? 20000 : undefined)
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 20000))
    throw new Error('El tiempo de envío no es válido.')
  if (options.beforeSend) await options.beforeSend()
  const controller = timeoutMs ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const recipient = `***${fullPhone.slice(-4)}`
  const telefonoEnLog = telefonoTapado(fullPhone)
  try {
    const response = await fetch(`${WHATSAPP_API_URL}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: fullPhone,
        type: 'text',
        text: { body: sanitized },
      }),
      ...(controller ? { signal: controller.signal } : {}),
    })

    const result = (await response.json()) as Record<string, any>
    if (!response.ok) {
      const code = result?.error?.code
      const msg = result?.error?.message || `HTTP ${response.status}`
      if (options.safeSupportLogs) {
        const safeCode = Number.isSafeInteger(code) && code >= 0 ? code : undefined
        logger.error('WhatsApp support delivery rejected', { recipient, status: response.status, code: safeCode })
        throw new WhatsappCloudApiError('WhatsApp rechazó el mensaje de soporte.', safeCode, response.status)
      }
      logger.error(`WhatsApp service msg error: ${msg}`, { phone: telefonoEnLog, status: response.status, code })
      throw new WhatsappCloudApiError(`Error al enviar WhatsApp: ${msg}`, typeof code === 'number' ? code : undefined)
    }

    const messageId = result?.messages?.[0]?.id
    if (options.safeSupportLogs && !isWhatsappWamid(messageId)) {
      logger.error('WhatsApp support delivery unconfirmed', { recipient, status: response.status })
      throw new WhatsappCloudApiError('No se pudo confirmar el envío de soporte.')
    }
    if (!messageId) {
      logger.error('WhatsApp service msg 200 but no messages[0].id', { phone: telefonoEnLog, result: { ...result, contacts: undefined } })
      throw new Error('Error al enviar WhatsApp: no message id in response')
    }

    if (options.safeSupportLogs) logger.info('WhatsApp support message sent', { messageId, recipient, status: response.status })
    else logger.info(`WhatsApp service message sent to ${telefonoEnLog}`, { messageId })
    return { messageId }
  } catch (err) {
    if (options.safeSupportLogs && !(err instanceof WhatsappCloudApiError))
      throw new WhatsappCloudApiError('No se pudo confirmar el envío de soporte.')
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Marks a support inbound as read and shows «escribiendo…» while the assistant prepares the answer (Meta removes it on
 * the reply or after 25 s). Best effort: it never throws, and its log carries no message text.
 */
export async function markSupportMessageReadTyping(inboundWamid: string): Promise<void> {
  try {
    if (await omitirPorDemo('WhatsApp de servicio')) return
    const phoneNumberId = supportPhoneNumberId()
    const accessToken = supportWhatsappAccessToken()
    if (!phoneNumberId || !accessToken) return
    const response = await fetch(`${WHATSAPP_API_URL}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', status: 'read', message_id: inboundWamid, typing_indicator: { type: 'text' } }),
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) logger.warn('WhatsApp support typing indicator rejected', { status: response.status })
  } catch (err) {
    logger.warn('WhatsApp support typing indicator failed', { error: err instanceof Error ? err.name : 'unknown' })
  }
}

/**
 * Send a login OTP via the approved Authentication template `otp_verify`.
 * Body {{1}} = code; the copy-code button also receives the code (reuses the
 * buttonUrlParam path — same sub_type:'url' component shape).
 */
export async function sendOtpWhatsApp(phone: string, code: string, opciones: { logSeguro?: boolean } = {}): Promise<boolean> {
  const { messageId } = await sendTemplateMessage(phone, 'otp_verify', [{ type: 'text', text: code }], code, 'es', undefined, opciones)
  // D17: un negocio demo no manda nada (el candado contesta `negocio-demo`); para el código eso es «no salió», no «enviado».
  return messageId !== 'negocio-demo'
}
