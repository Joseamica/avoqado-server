import { Resend } from 'resend'
import logger from '../config/logger'
import { correoParcial, isDeliverableRecipient } from '../utils/undeliverableEmail'
import { omitirPorDemo } from './demo/candadoDemo'
import { conMiles } from '../utils/conMiles'
import { zonaValida } from '../utils/datetime'
import { descargarAppHtml, descargarAppTexto } from './emailDescargarApp'
import { escapeHtml } from '../controllers/public/publicHtml'
import { isValidIANATimezone } from '../utils/sanitizeTimezone'
import type { PriceSelection } from './launchCampaigns/publicPriceList.service'
import { formatMoney } from './shared/receiptLayout/format'
import { correoInvitacionCrm } from './crm/correoInvitacionCrm'
import { mensajeDelNegocio } from './referrals/referralMessages'

// Initialize Resend client
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null
const FROM_EMAIL = process.env.EMAIL_FROM || 'Avoqado <noreply@avoqado.io>'
const PRICE_PAGE_URL = 'https://dashboard.avoqado.io/presentacion/precios'

export interface PriceSelectionEmailData {
  nombre: string | null
  telefono: string | null
  whatsappUrl: string | null
  pageUri: string | null
  selection: PriceSelection
}

interface EmailAttachment {
  filename: string
  content: Buffer | string
  contentType?: string
}

interface EmailOptions {
  to: string
  subject: string
  html?: string
  text?: string
  attachments?: EmailAttachment[]
  headers?: Record<string, string>
  /**
   * Clave de idempotencia del proveedor (Resend). Dos llamadas con la misma clave producen
   * UN correo. La usa el outbox de aprobación: es lo que hace seguro reintentar cuando el
   * proceso murió sin saber si el envío había salido.
   */
  idempotencyKey?: string
  /**
   * Correos con un código de un solo uso (kiosco): sus logs no llevan el destinatario completo (`an•••@dominio`), ni el asunto.
   * Sin esto, todo se registra igual que siempre.
   */
  logSeguro?: boolean
}

/**
 * Opciones exclusivas de `sendEmailWithResult` — `sendEmail` NO las conoce ni las acepta.
 *
 * - `from`: el carril de campañas manda por el subdominio de marketing
 *   (`buildMarketingFrom`), no por el `FROM_EMAIL` transaccional que usa todo lo demás. Si se
 *   omite, el comportamiento es idéntico al de antes de esta tarea: se manda con
 *   `FROM_EMAIL`.
 * - `tags`: pares que Resend adjunta al envío. El carril de campañas manda el `deliveryId`
 *   como tag de correlación, para ubicar la entrega exacta desde un webhook de Resend sin
 *   depender sólo del `resendId`.
 */
export interface EmailOptionsWithSender extends EmailOptions {
  from?: string
  /**
   * La última pregunta antes de llamar a Resend, sin nada asíncrono en medio: si devuelve un código, no se manda y vuelve
   * como fallo transitorio con ese código. Las campañas del CRM la usan para la pausa del cupo (`resendQuota.ts`): una
   * respuesta del login que cruce el 80 mientras este método esperaba ya no deja salir la campaña.
   */
  antesDeMandar?: () => string | null
  /**
   * A dónde responde quien contesta el correo. Las campañas de plataforma salen de `novedades@novedades.avoqado.io`, un
   * buzón que nadie lee, y piden las respuestas en `hola@avoqado.io`. Sin él no viaja nada: el payload queda como antes.
   */
  replyTo?: string
  tags?: Array<{ name: string; value: string }>
}

export type SealedEmailRequest = {
  sealedRequest: {
    from: string
    to: string
    subject: string
    html: string
    text: string
    tags: NonNullable<EmailOptionsWithSender['tags']>
    /** Copia y respuesta a quien mandó la orden de compra (hz:99a60f18:D1); el reorden no las lleva. */
    cc?: string
    replyTo?: string
  }
  idempotencyKey: string
}

/**
 * Resultado de `sendEmailWithResult` (hermano de `sendEmail` que devuelve detalle en vez de
 * un booleano). El carril de campañas de correo necesita `resendId` para conciliar los
 * webhooks de apertura/click y `transient` para decidir si vale la pena reintentar.
 */
export interface EmailSendResult {
  ok: boolean
  resendId?: string
  errorCode?: string
  transient: boolean
  statusCode?: number
  notSent?: true
  invalidRecipient?: true
}

/**
 * `408` (timeout) y `429` (límite de tasa) son errores de INFRAESTRUCTURA que se resuelven
 * solos con el tiempo; un `5xx` es un fallo del lado de Resend. Un `statusCode` ausente
 * (`null`/`undefined`) se trata igual que "no hubo respuesta HTTP": reintentable. Cualquier
 * otro 4xx (400 remitente mal formado, 403 API key inválida, 422 payload inválido…) es un
 * error de VALIDACIÓN que reintentar no arregla — el correo nunca va a salir sin que alguien
 * corrija el problema primero.
 */
function isTransientResendStatus(statusCode: number | null | undefined, code: string): boolean {
  if (statusCode == null) return true
  if (statusCode === 408 || statusCode === 429 || (statusCode === 409 && code === 'concurrent_idempotent_requests')) return true
  return statusCode >= 500
}

export interface ExportResultEmailData {
  estado: 'READY' | 'FAILED'
  venueName: string
  titulo: string // 'Ventas detalladas' | 'Pagos'
  filas: number
  formato: 'csv' | 'xlsx'
  expiresAt: Date
  url: string // <FRONTEND_URL>/venues/<slug>/exports/<runId>: abre el DASHBOARD, NO descarga en público
  idempotencyKey: string // export-<runId>-<status>
}

interface InvitationEmailData {
  inviterName: string
  organizationName: string
  venueName: string
  role: string
  roleDisplayName?: string // Custom role name from venue settings
  inviteLink: string
  /** Su puesto no entra al panel (`puestoSinPanel`): el correo no le promete reportes. */
  sinPanel?: boolean
}

const EN_LA_CAJA = 'Acepta la invitación para crear tu cuenta. Trabajarás desde los aparatos del negocio, como la caja o la terminal.'

/**
 * D3 (hz:abdd85a0:D3): la forma de pago como la lee el CLIENTE en su ticket. Cubre los 7 de `PaymentMethod` del schema
 * (más CARD/TRANSFER, que mandan clientes viejos); antes 4 llegaban en inglés crudo («DIGITAL_WALLET»).
 * Mismos nombres que «Métodos de pago» del panel (`salesSummaryExportLabels.ts`).
 */
export const METODOS_DE_PAGO_DEL_RECIBO: Record<string, string> = {
  CASH: 'Efectivo',
  CARD: 'Tarjeta',
  TRANSFER: 'Transferencia',
  CREDIT_CARD: 'Tarjeta de crédito',
  DEBIT_CARD: 'Tarjeta de débito',
  DIGITAL_WALLET: 'Cartera digital',
  BANK_TRANSFER: 'Transferencia',
  CRYPTOCURRENCY: 'Cripto',
  OTHER: 'Otro método',
}

/** `nombre`: el que congeló el recibo («Tarjeta de regalo»). Sólo manda en `OTHER`; es texto del negocio: escápalo en el HTML. */
export function metodoDePagoDelRecibo(method: string | undefined, nombre?: string): string {
  if (!method) return 'N/A'
  if (method === 'OTHER' && nombre?.trim()) return nombre.trim()
  // Un valor nuevo que nadie tradujo sale como «Otro método», nunca como el código en inglés.
  return METODOS_DE_PAGO_DEL_RECIBO[method] ?? 'Otro método'
}

interface ReceiptEmailData {
  venueName: string
  receiptUrl: string
  receiptNumber: string // Last 4 chars of accessKey
  orderNumber?: string
  venueLogoUrl?: string
  venueAddress?: string
  venueCity?: string
  venueState?: string
  venuePhone?: string
  venueEmail?: string
  currency?: string
  // Order items
  items?: Array<{
    name: string
    quantity: number
    price: number
    totalPrice: number
    modifiers?: Array<{ name: string; price?: number }>
    /** D1, de una copia del ticket: el resumen impreso del peso, la nota, el área del vale, «Cortesía» y la pieza de un combo. */
    peso?: string
    nota?: string
    area?: string
    cortesia?: boolean
    pieza?: boolean
  }>
  // Totals
  subtotal?: number
  /** Descuento en pesos (IVA por producto, plan 7, A7-R6). Sólo se pinta si es > 0, en negativo, entre Subtotal y Cargo. */
  discountAmount?: number
  /** hz:a029cb6b:D28: el nombre de cada descuento (ya suman `discountAmount`: `conNombresDelDescuento`). Ausente ⇒ un solo «Descuento». */
  discounts?: { name: string; amount: number }[]
  /** IVA agregado (el que la venta cobró aparte). Con IVA incluido va 0 y se pinta la leyenda si `leyendaIva`. */
  taxAmount?: number
  tipAmount?: number
  totalAmount?: number
  /** hz:fe3173c2:D2: cargos de un pedido de app (bolsa, envío propio), con el nombre de la factura. Sólo se pinta si es > 0. */
  deliveryFeeAmount?: number
  /** Cargo por servicio (IVA por producto, plan 7). Sólo se pinta si es > 0. */
  serviceChargeAmount?: number
  /** true ⇒ «IVA incluido cuando aplica» en lugar de un renglón de impuesto. Ausente ⇒ como antes (ligas de pago). */
  leyendaIva?: boolean
  /** Comprobante de una devolución: «Total reembolsado». */
  esDevolucion?: boolean
  /** Redondeo de efectivo (pesos con signo): renglón «Redondeo» después del total. Ausente o 0 ⇒ no sale. */
  cashRoundingAmount?: number
  // Payment info
  paymentMethod?: string
  /** Nombre de la forma de pago cuando `paymentMethod` es `OTHER`. */
  paymentMethodName?: string
  /** A cuántos meses sin intereses se cobró la tarjeta; ausente de contado. */
  installments?: number
  paymentDate?: string
  // People
  processedBy?: string
  customerName?: string
}

interface TrialEndingEmailData {
  venueName: string
  featureName: string
  trialEndDate: Date
  billingPortalUrl: string
  locale?: 'es' | 'en' // optional; defaults to 'es' so legacy à-la-carte Feature callers keep working
}

interface PaymentFailedEmailData {
  venueName: string
  featureName: string
  attemptCount: number
  amountDue: number
  currency: string
  billingPortalUrl: string
  last4?: string // Last 4 digits of card
  locale?: 'es' | 'en' // optional; defaults to 'es'
}

interface SubscriptionSuspendedEmailData {
  venueName: string
  featureName: string
  suspendedAt: Date
  gracePeriodEndsAt: Date
  billingPortalUrl: string
  locale?: 'es' | 'en' // optional; defaults to 'es'
}

interface SubscriptionCanceledEmailData {
  venueName: string
  featureName: string
  canceledAt: Date
  suspendedAt: Date
  locale?: 'es' | 'en' // optional; defaults to 'es'
}

interface TrialExpiredEmailData {
  venueName: string
  featureName: string
  expiredAt: Date
  locale?: 'es' | 'en' // optional; defaults to 'es'
}

export interface PlanConfirmationEmailData {
  locale: 'es' | 'en'
  venueName: string
  /** Display name of the base plan ('Pro' | 'Premium'). Defaults to 'Pro' for legacy callers. */
  planName?: string
  payNow: boolean // true = paid today, false = trial
  interval: 'monthly' | 'annual'
  firstChargeDate: Date // trial end (trial) OR next renewal (pay-now)
  /** Zona del negocio para escribir la fecha (IANA). Sin ella, Ciudad de México: nunca la del servidor (UTC en Render). */
  timeZone?: string
  firstChargeAmountCents: number // gross IVA-inclusive (115884 monthly / 1158840 annual)
  introAmountCents?: number // pay-now first charge (69484 = $694.84) when applicable
  /**
   * Cuántos ciclos dura el precio promocional (spec 2026-09-17 § 3.8). Con 3 por defecto para
   * los llamadores anteriores, que hablaban de «los primeros 3 meses» escrito a mano.
   * 🔴 Una campaña de lanzamiento puede tener 1, 6 o 12: el número sale de la redención.
   */
  introMonths?: number
  /**
   * Lo que se va a cobrar en la SIGUIENTE factura, en centavos con IVA.
   *
   * 🔴 Sin esto el correo decía «Próxima renovación $1,158.84» cuando el siguiente cobro real de
   * un `INTRO_PRO_3M` son **$694.84** — el precio de lista se mostraba como si fuera el próximo
   * cargo. Con una campaña de $22 la mentira sería de 50×.
   */
  nextChargeAmountCents?: number
  billingPortalUrl: string
  /**
   * 🔴 Plan Básico (17-nov): la prueba de Pro TERMINA SIN COBRAR (la suscripción real trae `cancel_at_period_end`). El
   * correo no anuncia el cobro de Pro: dice que no se cobra nada y que ese día podrá contratar el Básico con un clic.
   */
  trialEndsFree?: boolean
  /** Precio del Básico sin IVA, en centavos sólo para escribirlo («$499 + IVA»). Sin él, el texto va sin precio. */
  basicPlanPriceWithoutTaxCents?: number
  /**
   * Planes editables (B2, Task 9): con una versión del editor el Básico ya no se vende (`basicoDeLaBienvenida`). Con `trialEndsFree`,
   * el correo dice que la prueba termina sin cobro y lleva a «Tu plan», sin ofrecer el Básico. Sin él, el texto de hoy.
   */
  basicPlanNotOffered?: true
  /** B4 Task 2: días de la prueba de la suscripción (de Stripe: `trial_end − trial_start`). Sin él, 30, como hoy. */
  trialDays?: number
}

export interface PlanRenewalReminderEmailData {
  locale: 'es' | 'en'
  venueName: string
  interval: 'monthly' | 'annual'
  /** Fecha del cobro: la renovación, o con `isTrialEnd` el fin de la prueba (= primer cobro). */
  renewalDate: Date
  amountCents: number
  billingPortalUrl: string
  /** Nombre del plan que dice el correo en las DOS variantes. Por defecto `'Pro'`. */
  planName?: string
  /** `true` = «tu prueba termina y ese día se cobra» (job de recordatorio y Stripe `trial_will_end`). Sin él, la renovación de siempre. */
  isTrialEnd?: boolean
  /** Zona en la que se escribe `renewalDate` (la del negocio). Por defecto `'America/Mexico_City'`. */
  timeZone?: string
  /**
   * Plan Básico (17-nov): bloque «¿Prefieres el Básico a $499 + IVA?». `DISCOUNT_ENDS` = «Tu Pro sube» (el próximo cobro es
   * el primero sin descuento); `TRIAL_ENDS` = fin de la prueba de un Pro normal (`trial_will_end`). Sin él, el correo de hoy.
   */
  basicOffer?: { priceWithoutTaxCents: number; reason: 'DISCOUNT_ENDS' | 'TRIAL_ENDS' }
  /** La dueña borró la única tarjeta con que se cobra (`sinConQueCobrarla`): dice que falta una, no que «se cobra a tu tarjeta». */
  sinTarjeta?: true
}

/** Baja en un clic de un aviso del plan que se puede apagar (categoría `PLAN` de `unsubscribeToken`). */
export interface PlanNoticeUnsubscribe {
  url: string
  preferencesUrl: string
}

/** Plan Básico: «Tu prueba termina» — la prueba de Pro que termina SIN cobrar (`cancel_at_period_end`). */
export interface PlanTrialEndsFreeEmailData {
  locale: 'es' | 'en'
  venueName: string
  trialEndsAt: Date
  timeZone?: string
  /** B4 (final, S1): nombre del plan de la prueba (el del editor). Sin él, «Pro» como hoy. */
  planName?: string
  /** «Tu plan» del negocio: los dos botones llevan ahí. */
  billingUrl: string
  /** Precio del Básico vigente sin IVA, en centavos sólo para escribirlo. Sin él (no hay Básico publicado), sin el bloque. */
  basicPlanPriceWithoutTaxCents?: number
  unsubscribe?: PlanNoticeUnsubscribe
  idempotencyKey?: string
  /** Oferta de un anuncio (p. ej. «pro-599»): bloque con pregunta y botón de WhatsApp. Sin él, el correo de siempre. */
  ofertaAnuncio?: { pregunta: string; botonLabel: string; url: string }
}

/** Plan Básico: «Tu prueba terminó» (`TRIAL`) / «Tu Pro terminó» (`PRO`), sin cobro, con «Contratar Básico» y «Contratar Pro». */
export interface PlanEndedEmailData {
  locale: 'es' | 'en'
  venueName: string
  kind: 'TRIAL' | 'PRO'
  billingUrl: string
  /** B4 Task 2: nombre del plan (el del editor). Sin él, «Pro» como hoy. */
  planName?: string
  /** B4 (final, S2): nombre del plan Gratis (el del editor). Sin él, «Gratis» / «Free» como hoy. */
  freeName?: string
  basicPlanPriceWithoutTaxCents?: number
  unsubscribe?: PlanNoticeUnsubscribe
  idempotencyKey?: string
}

/** RFC 8058: encabezados de baja en un clic. */
export function encabezadosDeBaja(unsubscribe?: { url: string }): Record<string, string> | undefined {
  return unsubscribe ? { 'List-Unsubscribe': `<${unsubscribe.url}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : undefined
}

/**
 * El nombre del plan gratis en un aviso. «Gratis» es su nombre de hoy en español (`nombresDeLosPlanes()` lo da sin versión del
 * editor, y los llamadores lo pasan siempre): en inglés se dice «Free». Un nombre del editor distinto («Inicial») sale tal cual.
 */
function nombreDelGratis(freeName: string | undefined, en: boolean): string {
  if (!freeName || (en && freeName === 'Gratis')) return en ? 'Free' : 'Gratis'
  return freeName
}

/** «$499» / «$499.50»: el precio del Básico sin IVA para escribir «+ IVA». */
function precioSinIva(cents: number): string {
  return formatMoney(cents).replace(/\.00$/, '')
}

/** Las claves de marca que Stripe da (`card.brand`, o la marca de una fuente vieja), ya sin espacios ni guiones y en minúsculas. */
const MARCAS_DE_TARJETA: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  americanexpress: 'American Express',
  discover: 'Discover',
  diners: 'Diners Club',
  dinersclub: 'Diners Club',
  jcb: 'JCB',
  unionpay: 'UnionPay',
}

/**
 * B2 Task 6: la marca de una tarjeta como la lee una persona («Visa», «American Express»), no la clave de Stripe (`visa`,
 * `amex`). Una marca que no se conoce sale palabra por palabra con mayúscula inicial (`cartes_bancaires` → «Cartes Bancaires»).
 * Sin marca, o con la que Stripe da cuando no la sabe (`unknown`), `null`: el texto dice sólo «••••4242».
 */
export function marcaLegible(brand: string | null | undefined): string | null {
  const limpia = brand?.trim()
  if (!limpia || limpia.toLowerCase() === 'unknown') return null
  const conocida = MARCAS_DE_TARJETA[limpia.toLowerCase().replace(/[\s_-]/g, '')]
  if (conocida) return conocida
  return limpia
    .split(/[\s_]+/)
    .filter(Boolean)
    .map(palabra => palabra.charAt(0).toUpperCase() + palabra.slice(1))
    .join(' ')
}

/** Prueba REGALADA del plan (SUPERADMIN «Dar días de prueba», sin tarjeta): se acaba y no se cobra nada. */
export interface PlanFreeTrialEndingEmailData {
  locale: 'es' | 'en'
  venueName: string
  /** Último día de la prueba (`VenueFeature.endDate`). */
  endDate: Date
  /** Por defecto `'Pro'`. */
  planName?: string
  /** B4 (final, S2): nombre del plan Gratis (el del editor). Sin él, «Gratis» / «Free» como hoy. */
  freeName?: string
  /** Zona del negocio para escribir la fecha. Por defecto Ciudad de México. */
  timeZone?: string
  /** Clave de Resend: la misma prueba y fecha mandan UN correo aunque el job reintente. */
  idempotencyKey?: string
  /**
   * D3: Facturación del negocio, cuando todavía puede quedarse con su plan poniendo la tarjeta (primer cobro al terminar la
   * prueba). Sin ella (le quedan menos de 3 días, o ya se abrieron los planes nuevos), el botón escribe a hola@avoqado.io como antes.
   */
  billingUrl?: string
  /**
   * Planes editables (B2, Task 6, §18): la prueba SIN tarjeta. Lo que Stripe cobraría al terminar: en la bienvenida, el precio de
   * la versión (b2-r8); en los recordatorios (Task 9), la vista previa. Con él, el correo agrega la nota del saldo. Sin él, sin
   * frase de monto.
   */
  montoAlTerminarCents?: number
  /** B2 Task 6: la bienvenida de la prueba sin tarjeta (asunto «Empezó tu prueba de Avoqado {plan}: termina el {fecha}»). */
  empezo?: true
  /**
   * B2 Task 6: la tarjeta que Stripe cobraría al terminar (`tarjetaQueCobraria`). `null` = «sin tarjeta» (pon tu tarjeta en «Tu
   * plan»; si no, sigues en Gratis). Sin `montoAlTerminarCents`, `empezo` ni `tarjeta`, el correo de hoy, byte por byte.
   */
  tarjeta?: { brand: string | null; last4: string | null } | null
  /**
   * Codex b2-code #6: la prueba sin tarjeta ya tiene la cancelación programada (`noHabraCobro`): al terminar no se cobra nada, como un
   * `ENDS_FREE`. Con `true`, el correo lo dice y no menciona la tarjeta, el monto ni la nota del saldo. Sin él, como hoy.
   */
  noHabraCobro?: boolean
  /** Oferta de un anuncio (p. ej. «pro-599») en la prueba sin tarjeta: bloque con pregunta y botón de WhatsApp. Sin él, como hoy. */
  ofertaAnuncio?: { pregunta: string; botonLabel: string; url: string }
}

export interface PlanWinbackEmailData {
  locale: 'es' | 'en'
  venueName: string
  reactivateUrl: string
  /** Día en que se cancela si no paga (`fechaDeCancelacion`). */
  cancelsAt: Date
  /** B4 Task 2: nombre del plan (el del editor). Sin él, «Pro» como hoy. */
  planName?: string
}

export interface PlanCancellationEmailData {
  locale: 'es' | 'en'
  venueName: string
  /** When the plan actually ends (end of the paid period the venue already paid for). `null` = Stripe didn't say: the copy
   * then names the paid period instead of inventing a date. */
  accessUntil: Date | null
  /** Tiene un cobro sin pagar: ya no se intenta cobrar. Se queda si lo paga y después toca «Reanudar» (mientras debe, no le sale). */
  owes?: boolean
  /** CTA → «Plan y facturación», where «Reanudar» lives. */
  reactivateUrl: string
}

interface EmailVerificationData {
  firstName: string
  verificationCode: string
}

interface PasswordResetData {
  firstName: string
  resetLink: string
  expiresInMinutes: number
}

interface TerminalPurchaseEmailData {
  venueName: string
  contactName: string
  contactEmail: string
  quantity: number
  productName: string
  productPrice: number
  shippingAddress: string
  shippingCity: string
  shippingState: string
  shippingPostalCode: string
  shippingCountry: string
  shippingSpeed: string
  subtotal: number
  shippingCost: number
  tax: number
  totalAmount: number
  currency: string
  orderDate: string
}

export interface TerminalOrderEmailItem {
  productName: string
  brand: string
  model: string
  quantity: number
  unitPriceCents: number
  namePrefix: string
}

export interface TerminalOrderEmailData {
  order: {
    id: string
    orderNumber: string
    venueId: string
    contactName: string
    contactEmail: string
    contactPhone: string
    shippingAddress: string
    shippingAddress2: string | null
    shippingCity: string
    shippingState: string
    shippingZip: string
    shippingCountry: string
    paymentMethod: 'CARD_STRIPE' | 'SPEI'
    subtotalCents: number
    taxCents: number
    totalCents: number
    currency: string
    stripeReceiptUrl?: string | null
    createdAt: Date | string
  }
  items: TerminalOrderEmailItem[]
}

export interface TerminalOrderShippedEmailData extends TerminalOrderEmailData {
  terminals: Array<{
    id: string
    name: string
    serialNumber: string | null
    activationCode: string | null
    brand: string
    model: string
  }>
}

export interface TerminalOrderOnItsWayEmailData {
  order: Pick<TerminalOrderEmailData['order'], 'orderNumber' | 'contactEmail'> & { carrier: string | null; trackingNumber: string | null }
  orderDetailUrl: string
  /** Ya le habíamos mandado otra guía, que estaba mal (hz:7ec64f51:D15). */
  corrige?: true
}

export interface SpeiInstructionsEmailData extends TerminalOrderEmailData {
  speiRecipient: {
    beneficiary: string
    clabe: string
    rfc: string
    bank: string
  }
  orderDetailUrl: string
}

export interface SpeiProofForSalesEmailData extends TerminalOrderEmailData {
  proofUrl: string
  proofMimeType: string
  approveUrl: string
  rejectUrl: string
  adminUiUrl: string
  isResubmit?: boolean
}

export interface SpeiRejectedEmailData extends TerminalOrderEmailData {
  reason: string
  orderDetailUrl: string
}

export interface SpeiReminderEmailData extends TerminalOrderEmailData {
  daysSinceCreation: number // 3 or 7
  daysRemaining: number // 11 or 7 (14-day SPEI expiry minus daysSinceCreation)
  /** La misma para las dos corridas que alcanzan al pedido: Resend manda sólo una. */
  idempotencyKey?: string
  orderDetailUrl: string
  speiRecipient: {
    beneficiary: string
    clabe: string
    rfc: string
    bank: string
  }
}

export interface SerialAssignmentRequestEmailData extends TerminalOrderEmailData {
  serialAssignmentUrl: string
  adminUiUrl: string
  /** Pagó sin tener aprobados sus documentos: todavía no se envía. */
  esperaDocumentos?: boolean
  /** Ya estaba pagado y se acaban de aprobar sus documentos: ya se puede enviar. */
  documentosAprobados?: boolean
  /** Documentos aprobados, pero todavía no debe salir (negocio suspendido, cobro en disputa): por qué. */
  noEnviar?: string
  /** El negocio todavía no tiene cuenta de cobro: sus papeles van al procesador DESPUÉS de aprobarlos. */
  sinCuenta?: boolean
}

interface TpvFeedbackEmailData {
  feedbackType: 'bug' | 'feature'
  message: string
  venueSlug: string
  appVersion: string
  buildVersion: string
  androidVersion: string
  deviceModel: string
  deviceManufacturer: string
}

interface ReservationRescheduledEmailData {
  customerName: string
  venueName: string
  serviceName?: string
  oldDateTime: string // pre-formatted "16 de marzo de 2026, 11:00"
  newDateTime: string
  confirmationCode: string
  customMessage?: string
  /** Liga para ver o cambiar la reserva (un cambio de clase crea otra reserva con otra liga: hz:ea4f509b:D2). */
  manageUrl?: string
}

class EmailService {
  private isAvailable: boolean = false

  constructor() {
    this.initialize()
  }

  private initialize() {
    if (!resend) {
      logger.warn('📧 Resend not configured (missing RESEND_API_KEY). Email functionality will be disabled.')
      return
    }

    this.isAvailable = true
    logger.info('📧 Email service initialized with Resend (from: ' + FROM_EMAIL + ')')
  }

  async sendEmail(options: EmailOptions): Promise<boolean> {
    if (!resend || !this.isAvailable) {
      logger.warn('📧 Email service not available. Skipping email send.')
      return false
    }

    // Provably-undeliverable recipients (demo/seed staff, TPV service accounts,
    // reserved TLDs) never reach Resend: every attempt is another bounce against
    // the reputation shared with real transactional mail.
    // See src/utils/undeliverableEmail.ts.
    if (
      !isDeliverableRecipient(
        options.to,
        'emailService.sendEmail',
        options.logSeguro ? undefined : { subject: options.subject },
        options.logSeguro,
      )
    ) {
      return false
    }
    // Negocios demo (capa 2): ni el negocio demo ni sus usuarios @demo.avoqado.io reciben correo de verdad.
    if (await omitirPorDemo('correo', options.to)) return false

    try {
      // Build email payload - Resend requires at least html or text
      const emailPayload: Parameters<typeof resend.emails.send>[0] = {
        from: FROM_EMAIL,
        to: options.to,
        subject: options.subject,
        html: options.html || undefined,
        text: options.text || 'Please view this email in an HTML-compatible email client.',
        ...(options.headers && { headers: options.headers }),
        ...(options.attachments?.length && {
          attachments: options.attachments.map(a => ({
            filename: a.filename,
            content: a.content instanceof Buffer ? a.content : Buffer.from(a.content as string, 'utf-8'),
            ...(a.contentType && { content_type: a.contentType }),
          })),
        }),
      }

      // 🔴 `idempotencyKey` es de Resend, no un header: si el proceso muere entre "Resend
      // aceptó" y el registro del envío, el reintento NO genera un segundo correo. Sin
      // esto, el outbox de aprobación mandaría duplicados en cada crash a media entrega.
      const result = await resend.emails.send(emailPayload, options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined)

      if (result.error) {
        // El rechazo de Resend puede repetir el destinatario o el asunto en su mensaje: con `logSeguro` sólo queda su nombre.
        if (options.logSeguro) logger.error('📧 Failed to send email', { to: correoParcial(options.to), error: result.error.name })
        else logger.error('📧 Failed to send email:', result.error)
        return false
      }

      if (options.logSeguro) logger.info('📧 Email sent successfully', { id: result.data?.id, to: correoParcial(options.to) })
      else logger.info('📧 Email sent successfully:', { id: result.data?.id, to: options.to })
      return true
    } catch (error) {
      if (options.logSeguro) logger.error('📧 Failed to send email', { to: correoParcial(options.to), error: (error as Error)?.name })
      else logger.error('📧 Failed to send email:', error)
      return false
    }
  }

  /**
   * Hermano de `sendEmail` que devuelve el DETALLE del resultado en vez de un booleano.
   *
   * 🔴 `sendEmail` (arriba) NO se toca — tiene ~40 llamadores que dependen exactamente del
   * booleano que ya devuelve. Este método es NUEVO y vive a su lado, reusando el MISMO
   * camino de envío (el filtro de entregabilidad de `isDeliverableRecipient`, el payload de
   * Resend, la clave de idempotencia): un remitente venue-abusivo o un destinatario
   * no-entregable se comportan IGUAL en los dos caminos — sólo cambia lo que se devuelve.
   *
   * Existe porque el carril de campañas de correo necesita dos cosas que el booleano no da:
   * el `resendId` para conciliar los webhooks de apertura/click contra la entrega, y si un
   * fallo es TRANSITORIO (vale la pena reintentar con backoff) o TERMINAL (reintentarlo es
   * inútil — el correo nunca va a salir sin que alguien corrija el problema).
   */
  async sendEmailWithResult(
    options:
      | EmailOptionsWithSender
      | (SealedEmailRequest &
          Pick<EmailOptionsWithSender, 'logSeguro' | 'antesDeMandar'> & {
            validarPeticionVigente?: () => Promise<string | null>
          }),
  ): Promise<EmailSendResult> {
    if (!resend || !this.isAvailable) {
      logger.warn('📧 Email service not available. Skipping email send.')
      // 🔴 transient:true — el motor de campañas reintenta de forma DURABLE en Postgres con
      // backoff de hasta 24h, y sobrevive a un redeploy. "No se arregla sola con el tiempo"
      // es cierto DENTRO de este proceso, pero falso a la escala en la que este resultado se
      // usa: si falta RESEND_API_KEY (secreto rotado, .env incompleto) y alguien lo corrige
      // dos minutos después, marcar esto terminal mandaría esas entregas a DEAD para siempre
      // por una falla que ya no existe. El destinatario NO entregable de abajo SÍ es terminal
      // a propósito — ese problema es del destinatario, no del sistema, y no lo arregla nadie
      // con el tiempo.
      return { ok: false, transient: true, errorCode: 'EMAIL_SERVICE_UNAVAILABLE', notSent: true }
    }

    const message = 'sealedRequest' in options ? options.sealedRequest : options
    // Mismo filtro que `sendEmail`. Ver src/utils/undeliverableEmail.ts.
    if (
      !isDeliverableRecipient(
        message.to,
        'emailService.sendEmailWithResult',
        options.logSeguro ? undefined : { subject: message.subject },
        options.logSeguro,
      )
    ) {
      return { ok: false, transient: false, errorCode: 'UNDELIVERABLE_RECIPIENT', notSent: true }
    }
    const motivoDemo = await omitirPorDemo('correo', message.to)
    // `sin confirmar` (la base no contestó) se reintenta; un demo de verdad nunca se manda.
    if (motivoDemo) return { ok: false, transient: motivoDemo === 'sin confirmar', errorCode: 'NEGOCIO_DEMO', notSent: true }

    try {
      // Mismo payload que `sendEmail` — ver ahí el porqué de cada pieza. `from` y `tags` son
      // exclusivos de este método (ver `EmailOptionsWithSender`): sin ellos, el comportamiento
      // es idéntico a antes (FROM transaccional, sin tags).
      const emailPayload: Parameters<typeof resend.emails.send>[0] =
        'sealedRequest' in options
          ? options.sealedRequest
          : {
              from: options.from || FROM_EMAIL,
              to: message.to,
              subject: message.subject,
              html: options.html || undefined,
              text: options.text || 'Please view this email in an HTML-compatible email client.',
              ...(options.headers && { headers: options.headers }),
              ...(options.replyTo && { replyTo: options.replyTo }),
              ...(options.tags?.length && { tags: options.tags }),
              ...(options.attachments?.length && {
                attachments: options.attachments.map(a => ({
                  filename: a.filename,
                  content: a.content instanceof Buffer ? a.content : Buffer.from(a.content as string, 'utf-8'),
                  ...(a.contentType && { content_type: a.contentType }),
                })),
              }),
            }

      const peticionVencida = 'validarPeticionVigente' in options ? await options.validarPeticionVigente?.() : null
      const frenado = peticionVencida ?? options.antesDeMandar?.()
      if (frenado) return { ok: false, transient: true, errorCode: frenado, notSent: true }
      const result = await resend.emails.send(emailPayload, options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : undefined)

      if (result.error) {
        if (options.logSeguro) logger.error('📧 Failed to send email (sendEmailWithResult)', { error: result.error.name })
        else logger.error('📧 Failed to send email (sendEmailWithResult):', result.error)
        return {
          ok: false,
          errorCode: result.error.name,
          transient: isTransientResendStatus(result.error.statusCode, result.error.name),
          ...('sealedRequest' in options &&
            result.error.name === 'validation_error' &&
            /^Invalid `to` field\b/i.test(result.error.message) && { invalidRecipient: true }),
          ...(result.error.statusCode != null && { statusCode: result.error.statusCode }),
        }
      }

      logger.info('📧 Email sent successfully (sendEmailWithResult):', {
        id: result.data?.id,
        to: options.logSeguro ? correoParcial(message.to) : message.to,
      })
      return { ok: true, resendId: result.data?.id, transient: false }
    } catch (error) {
      // No hubo respuesta HTTP en absoluto (red caída, DNS, timeout de socket antes de que
      // Resend respondiera) — el carril de campañas SIEMPRE lo trata como reintentable.
      if (options.logSeguro) logger.error('📧 Failed to send email (sendEmailWithResult)', { error: (error as Error)?.name })
      else logger.error('📧 Failed to send email (sendEmailWithResult):', error)
      return { ok: false, transient: true }
    }
  }

  async sendReceiptEmail(email: string, data: ReceiptEmailData): Promise<boolean> {
    const subject = `Ticket #${data.receiptNumber} - ${data.venueName}`
    const currency = data.currency || 'MXN'
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    // Format currency
    const formatCurrency = (amount: number | undefined) => {
      if (amount === undefined) return ''
      return new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(amount)
    }

    const meses = data.installments ? ` · ${data.installments} meses sin intereses` : ''
    const formaDePago = metodoDePagoDelRecibo(data.paymentMethod, data.paymentMethodName) + meses

    // Redondeo de efectivo: «Redondeo +$0.08» / «Redondeo −$0.42», sólo cuando hubo. La venta (el total) sigue exacta.
    const redondeo =
      data.cashRoundingAmount && Math.abs(data.cashRoundingAmount) >= 0.005
        ? `${data.cashRoundingAmount > 0 ? '+' : '−'}${formatCurrency(Math.abs(data.cashRoundingAmount))}`
        : null

    // hz:a029cb6b:D28: cada descuento con su nombre, como el ticket; sin nombres, el «Descuento» de siempre.
    const descuentos =
      data.discountAmount !== undefined && data.discountAmount > 0
        ? (data.discounts ?? [{ name: 'Descuento', amount: data.discountAmount }])
        : []

    // Build items HTML
    const itemsHtml =
      data.items && data.items.length > 0
        ? data.items
            .map(
              item => `
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 12px 0; font-size: 15px; color: #000;">
            ${item.pieza ? `&nbsp;&nbsp;${item.quantity}x ` : ''}${escapeHtml(String(item.name ?? ''))}
            ${item.modifiers && item.modifiers.length > 0 ? `<br><span style="font-size: 13px; color: #666;">${item.modifiers.map(m => `+ ${escapeHtml(String(m.name ?? ''))}`).join(', ')}</span>` : ''}
            ${[item.peso, item.area, item.nota && `Nota: ${item.nota}`]
              .filter(Boolean)
              .map(x => `<br><span style="font-size: 13px; color: #666;">${escapeHtml(String(x))}</span>`)
              .join('')}
          </td>
          <td style="padding: 12px 0; font-size: 15px; color: #000; text-align: center;">${item.pieza ? '' : `x${item.quantity}`}</td>
          <td style="padding: 12px 0; font-size: 15px; color: #000; text-align: right;">${item.pieza ? '' : item.cortesia ? 'Cortesía' : formatCurrency(item.totalPrice)}</td>
        </tr>
        `,
            )
            .join('')
        : ''

    // Build items text for plain text version
    const itemsText =
      data.items && data.items.length > 0
        ? data.items
            .map(item => {
              // D1 (Codex código r1 #2): el texto plano dice lo mismo que el HTML (modificadores, peso, área y nota).
              const renglon = item.pieza
                ? `    ${item.quantity}x ${item.name}`
                : `  ${item.name} x${item.quantity} - ${item.cortesia ? 'Cortesía' : formatCurrency(item.totalPrice)}`
              const extras = [
                ...(item.modifiers ?? []).map(m => `+ ${m.name}`),
                item.peso,
                item.area,
                item.nota && `Nota: ${item.nota}`,
              ].filter(Boolean)
              return [renglon, ...extras.map(x => `      ${x}`)].join('\n')
            })
            .join('\n')
        : ''

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Ticket #${data.receiptNumber} - ${escapeHtml(data.venueName)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Avoqado Logo -->
    <div style="padding-bottom: 24px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Venue Header -->
    <div style="text-align: center; padding: 24px 0; border-bottom: 1px solid #e0e0e0;">
      ${
        data.venueLogoUrl
          ? `<img src="${escapeHtml(data.venueLogoUrl)}" alt="${escapeHtml(data.venueName)}" style="max-width: 80px; max-height: 80px; width: auto; height: auto; margin-bottom: 12px; border-radius: 8px;">`
          : ''
      }
      <h1 style="margin: 0 0 4px 0; font-size: 24px; font-weight: 400; color: #000;">${escapeHtml(data.venueName)}</h1>
      ${data.venueAddress || data.venueCity ? `<p style="color: #666; margin: 0; font-size: 14px;">${escapeHtml([data.venueAddress, data.venueCity, data.venueState].filter(Boolean).join(', '))}</p>` : ''}
    </div>

    <!-- Receipt Info -->
    <div style="padding: 24px 0; border-bottom: 1px solid #e0e0e0;">
      <h2 style="margin: 0 0 16px 0; font-size: 20px; font-weight: 400; color: #000;">Ticket #${data.receiptNumber}</h2>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        ${data.orderNumber ? `<tr><td style="padding: 4px 0; font-size: 14px; color: #666;">Folio</td><td style="padding: 4px 0; font-size: 14px; color: #000; text-align: right;">#${escapeHtml(data.orderNumber)}</td></tr>` : ''}
        ${data.paymentDate ? `<tr><td style="padding: 4px 0; font-size: 14px; color: #666;">Fecha</td><td style="padding: 4px 0; font-size: 14px; color: #000; text-align: right;">${data.paymentDate}</td></tr>` : ''}
        ${data.processedBy ? `<tr><td style="padding: 4px 0; font-size: 14px; color: #666;">Atendido por</td><td style="padding: 4px 0; font-size: 14px; color: #000; text-align: right;">${escapeHtml(data.processedBy)}</td></tr>` : ''}
        <tr><td style="padding: 4px 0; font-size: 14px; color: #666;">Forma de pago</td><td style="padding: 4px 0; font-size: 14px; color: #000; text-align: right;">${escapeHtml(formaDePago)}</td></tr>
      </table>
    </div>

    ${
      itemsHtml
        ? `
    <!-- Items -->
    <div style="padding: 24px 0; border-bottom: 1px solid #e0e0e0;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Productos</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
        <tr style="border-bottom: 1px solid #e0e0e0;">
          <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #000;">Producto</td>
          <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #000; text-align: center;">Cant.</td>
          <td style="padding: 8px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Precio</td>
        </tr>
        ${itemsHtml}
      </table>
    </div>
    `
        : ''
    }

    <!-- Totals -->
    <div style="padding: 24px 0; border-bottom: 1px solid #e0e0e0;">
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        ${data.subtotal !== undefined ? `<tr><td style="padding: 8px 0; font-size: 15px; color: #000;">Subtotal</td><td style="padding: 8px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.subtotal)}</td></tr>` : ''}
        ${descuentos.map(d => `<tr><td style="padding: 8px 0; font-size: 15px; color: #000;">${escapeHtml(d.name)}</td><td style="padding: 8px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(-d.amount)}</td></tr>`).join('')}
        ${data.deliveryFeeAmount !== undefined && data.deliveryFeeAmount > 0 ? `<tr><td style="padding: 8px 0; font-size: 15px; color: #000;">Cargos del pedido a domicilio</td><td style="padding: 8px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.deliveryFeeAmount)}</td></tr>` : ''}
        ${data.serviceChargeAmount !== undefined && data.serviceChargeAmount > 0 ? `<tr><td style="padding: 8px 0; font-size: 15px; color: #000;">Cargo por servicio</td><td style="padding: 8px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.serviceChargeAmount)}</td></tr>` : ''}
        ${data.taxAmount !== undefined && data.taxAmount > 0 ? `<tr><td style="padding: 8px 0; font-size: 15px; color: #000;">IVA agregado</td><td style="padding: 8px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.taxAmount)}</td></tr>` : data.leyendaIva ? `<tr><td colspan="2" style="padding: 8px 0; font-size: 13px; color: #666;">IVA incluido cuando aplica</td></tr>` : ''}
        ${data.tipAmount !== undefined && data.tipAmount > 0 ? `<tr><td style="padding: 8px 0; font-size: 15px; color: #000;">Propina</td><td style="padding: 8px 0; font-size: 15px; color: #1a73e8; text-align: right;">${formatCurrency(data.tipAmount)}</td></tr>` : ''}
        <tr style="border-top: 1px solid #e0e0e0;">
          <td style="padding: 16px 0 0 0; font-size: 18px; font-weight: 600; color: #000;">${data.esDevolucion ? 'Total reembolsado' : 'Total'}</td>
          <td style="padding: 16px 0 0 0; font-size: 18px; font-weight: 600; color: #000; text-align: right;">${formatCurrency(data.totalAmount)}</td>
        </tr>
        ${redondeo ? `<tr><td style="padding: 8px 0; font-size: 14px; color: #666;">Redondeo</td><td style="padding: 8px 0; font-size: 14px; color: #666; text-align: right;">${redondeo}</td></tr>` : ''}
      </table>
    </div>

    <!-- CTA Button -->
    <div style="padding: 32px 0; text-align: center;">
      <a href="${data.receiptUrl}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 4px; font-weight: 600; font-size: 14px; display: inline-block;">
        Ver ticket completo
      </a>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        Ticket enviado por ${escapeHtml(data.venueName)} vía Avoqado
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
TICKET DIGITAL #${data.receiptNumber}
${data.venueName}
${[data.venueAddress, data.venueCity, data.venueState].filter(Boolean).join(', ')}

${data.orderNumber ? `Folio: #${data.orderNumber}` : ''}
${data.paymentDate ? `Fecha: ${data.paymentDate}` : ''}
${data.processedBy ? `Atendido por: ${data.processedBy}` : ''}

${itemsText ? `PRODUCTOS:\n${itemsText}\n` : ''}
${data.subtotal !== undefined ? `Subtotal: ${formatCurrency(data.subtotal)}` : ''}
${descuentos.map(d => `${d.name}: ${formatCurrency(-d.amount)}`).join('\n')}
${data.deliveryFeeAmount !== undefined && data.deliveryFeeAmount > 0 ? `Cargos del pedido a domicilio: ${formatCurrency(data.deliveryFeeAmount)}` : ''}
${data.serviceChargeAmount !== undefined && data.serviceChargeAmount > 0 ? `Cargo por servicio: ${formatCurrency(data.serviceChargeAmount)}` : ''}
${data.taxAmount !== undefined && data.taxAmount > 0 ? `IVA agregado: ${formatCurrency(data.taxAmount)}` : data.leyendaIva ? 'IVA incluido cuando aplica' : ''}
${data.tipAmount !== undefined && data.tipAmount > 0 ? `Propina: ${formatCurrency(data.tipAmount)}` : ''}
${data.esDevolucion ? 'Total reembolsado' : 'TOTAL'}: ${formatCurrency(data.totalAmount)}
${redondeo ? `Redondeo ${redondeo}` : ''}

Forma de pago: ${formaDePago}

Ver ticket completo: ${data.receiptUrl}

Gracias por tu preferencia!
Ticket enviado por ${data.venueName} vía Avoqado
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  /** La invitación al CRM de ventas (negocio interno del equipo, `CrmTeam`): su propio texto y botón al SUPERADMIN (D3). */
  async sendCrmTeamInvitation(email: string, data: { inviterName: string; crmUrl: string; inviteLink: string }): Promise<boolean> {
    const { subject, html, text } = correoInvitacionCrm({ ...data, email })
    return this.sendEmail({ to: email, subject, html, text })
  }

  async sendTeamInvitation(email: string, data: InvitationEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:6034db65:D1); el texto plano usa `data`
    const subject = `Invitacion para unirte al equipo de ${data.venueName}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Invitacion al equipo</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Te han invitado a unirte al equipo</h1>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola,</p>

      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">
        <strong>${h.inviterName}</strong> te ha invitado a unirte al equipo de
        <strong>${h.venueName}</strong> como <strong>${h.roleDisplayName || data.role}</strong>.
      </p>

      ${
        data.sinPanel
          ? `<p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">${EN_LA_CAJA}</p>`
          : `<p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        Esto te dará acceso al panel de administración de ${h.organizationName} donde podrás:
      </p>

      <ul style="font-size: 15px; margin: 0 0 24px 0; padding-left: 24px; color: #000;">
        <li style="margin-bottom: 8px;">Gestionar órdenes y pagos</li>
        <li style="margin-bottom: 8px;">Ver reportes y estadísticas</li>
        <li style="margin-bottom: 8px;">Administrar el menú y productos</li>
        <li style="margin-bottom: 8px;">Supervisar las operaciones del negocio</li>
      </ul>`
      }
    </div>

    <!-- CTA Button -->
    <div style="padding: 32px 0; text-align: center;">
      <a href="${h.inviteLink}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 4px; font-weight: 600; font-size: 14px; display: inline-block;">
        Aceptar invitación
      </a>
    </div>

    <!-- Note -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 14px; color: #666; margin: 0;">
        Esta invitación expirará en 7 días. Si tienes alguna pregunta, contacta con ${h.inviterName}.
      </p>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0 24px 0;">
    <div>
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 14px; color: #000;">
        Servicios Tecnologicos Avo S.A. de C.V.<br>
        Ciudad de México, México
      </p>
      <p style="margin: 0; font-size: 12px; color: #666;">
        Este correo fue enviado por Avoqado. Si no esperabas recibir esta invitación, puedes ignorar este mensaje.
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
Hola,

${data.inviterName} te ha invitado a unirte al equipo de ${data.venueName} como ${data.roleDisplayName || data.role}.
${data.sinPanel ? `\n${EN_LA_CAJA}\n` : ''}
Para aceptar la invitación, visita: ${data.inviteLink}

Esta invitación expirará en 7 días.

Saludos,
Equipo de Avoqado
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendTrialEndingEmail(email: string, data: TrialEndingEmailData): Promise<boolean> {
    const locale = data.locale ?? 'es'
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const trialEndDateFormatted = data.trialEndDate.toLocaleDateString(locale === 'en' ? 'en-US' : 'es-MX', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })

    const t =
      locale === 'en'
        ? {
            subject: `Your free trial of ${data.featureName} is ending soon - ${data.venueName}`,
            htmlTitle: 'Your free trial is ending soon',
            title: 'Your free trial is ending soon',
            greeting: 'Hi,',
            intro: `We're writing to remind you that your <strong>free trial of ${data.featureName}</strong> is ending on <strong>${trialEndDateFormatted}</strong>.`,
            importantLabel: 'Important',
            importantBody: `After this date, the feature will be deactivated automatically if you don't update your payment method. To keep using ${data.featureName} without interruptions, update your payment method now.`,
            cta: 'Go to Billing',
            footerCompanyLine: 'Servicios Tecnologicos Avo S.A. de C.V.<br>Mexico City, Mexico',
            footerHelp: 'Need help? Contact us anytime.',
            privacy: 'Privacy Policy',
            textIntro: `Your free trial of ${data.featureName} is ending on ${trialEndDateFormatted}.`,
            textImportant:
              "IMPORTANT: After this date, the feature will be deactivated automatically if you don't update your payment method.",
            textCallToAction: `To keep using ${data.featureName} without interruptions, update your payment method now:`,
            textHelp: 'Need help? Contact us anytime.',
            textSignoff: 'The Avoqado Team',
          }
        : {
            subject: `Tu prueba gratuita de ${data.featureName} esta por terminar - ${data.venueName}`,
            htmlTitle: 'Tu prueba gratuita esta por terminar',
            title: 'Tu prueba gratuita esta por terminar',
            greeting: 'Hola,',
            intro: `Te escribimos para recordarte que tu <strong>prueba gratuita de ${data.featureName}</strong> esta por terminar el <strong>${trialEndDateFormatted}</strong>.`,
            importantLabel: 'Importante',
            importantBody: `Después de esta fecha, la función será desactivada automáticamente si no actualizas tu método de pago. Para continuar usando ${data.featureName} sin interrupciones, actualiza tu método de pago ahora.`,
            cta: 'Ir a Facturacion',
            footerCompanyLine: 'Servicios Tecnologicos Avo S.A. de C.V.<br>Ciudad de México, México',
            footerHelp: '¿Necesitas ayuda? Contáctanos en cualquier momento.',
            privacy: 'Política de Privacidad',
            textIntro: `Tu prueba gratuita de ${data.featureName} esta por terminar el ${trialEndDateFormatted}.`,
            textImportant:
              'IMPORTANTE: Después de esta fecha, la función será desactivada automáticamente si no actualizas tu método de pago.',
            textCallToAction: `Para continuar usando ${data.featureName} sin interrupciones, actualiza tu método de pago ahora:`,
            textHelp: '¿Necesitas ayuda? Contáctanos en cualquier momento.',
            textSignoff: 'Equipo de Avoqado',
          }

    const subject = t.subject

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t.htmlTitle}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${t.title}</h1>
      <p style="margin: 0; font-size: 14px; color: #666;">${escapeHtml(data.venueName)}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${t.greeting}</p>

      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        ${t.intro}
      </p>

      <!-- Warning Box -->
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 24px 0;">
        <p style="font-size: 15px; margin: 0 0 8px 0; color: #000; font-weight: 600;">${t.importantLabel}</p>
        <p style="font-size: 14px; margin: 0; color: #666;">
          ${t.importantBody}
        </p>
      </div>
    </div>

    <!-- CTA Button -->
    <div style="padding: 32px 0; text-align: center;">
      <a href="${data.billingPortalUrl}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 4px; font-weight: 600; font-size: 14px; display: inline-block;">
        ${t.cta}
      </a>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0 24px 0;">
    <div>
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 14px; color: #000;">
        ${t.footerCompanyLine}
      </p>
      <p style="margin: 0; font-size: 12px; color: #666;">
        ${t.footerHelp}
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">${t.privacy}</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
${t.greeting}

${t.textIntro}

${t.textImportant}

${t.textCallToAction}

${data.billingPortalUrl}

${t.textHelp}

${t.textSignoff}
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendPaymentFailedEmail(email: string, data: PaymentFailedEmailData): Promise<boolean> {
    const locale = data.locale ?? 'es'
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const amountFormatted = new Intl.NumberFormat(locale === 'en' ? 'en-US' : 'es-MX', {
      style: 'currency',
      currency: data.currency.toUpperCase(),
    }).format(data.amountDue / 100)

    const t =
      locale === 'en'
        ? {
            subject: `Payment problem with ${data.featureName} - ${data.venueName}`,
            htmlTitle: 'Payment problem',
            title: 'Payment problem',
            greeting: 'Hi,',
            intro: `We couldn't process the payment of <strong>${amountFormatted}</strong> for your <strong>${data.featureName}</strong> subscription.`,
            cardEndingIn: (last4: string) => `Card ending in <strong>${last4}</strong>`,
            reasonsLabel: 'Common reasons for decline',
            reasons: ['Insufficient funds on the card', 'Card expired or about to expire', 'Credit limit reached', 'Temporary bank block'],
            cta: 'Update Payment Method',
            footerCompanyLine: 'Servicios Tecnologicos Avo S.A. de C.V.<br>Mexico City, Mexico',
            footerHelp: 'Need help? Contact us anytime or check with your bank.',
            privacy: 'Privacy Policy',
            attempt1: {
              level: 'Attempt 1 of 3',
              steps: "We'll try to charge again over the next few days. Please update your payment method as soon as possible.",
            },
            attempt2: {
              level: 'Attempt 2 of 3 - Action Required',
              steps: 'This is the second failed attempt. If the next attempt also fails, your subscription will be canceled automatically.',
            },
            attempt3: {
              level: 'LAST ATTEMPT - Urgent Action',
              steps: "This is the last attempt. If you don't update your payment method immediately, your subscription will be canceled.",
            },
            textIntro: `We couldn't process the payment of ${amountFormatted} for your ${data.featureName} subscription.`,
            textCardEndingIn: (last4: string) => `Card ending in ${last4}`,
            textCallToAction: 'Update your payment method now:',
            textReasonsLabel: 'Common reasons for decline:',
            textHelp: 'Need help? Contact us anytime or check with your bank.',
            textSignoff: 'The Avoqado Team',
          }
        : {
            subject: `Problema con el pago de ${data.featureName} - ${data.venueName}`,
            htmlTitle: 'Problema con el pago',
            title: 'Problema con el pago',
            greeting: 'Hola,',
            intro: `No pudimos procesar el pago de <strong>${amountFormatted}</strong> para tu suscripción de <strong>${data.featureName}</strong>.`,
            cardEndingIn: (last4: string) => `Tarjeta terminada en <strong>${last4}</strong>`,
            reasonsLabel: 'Razones comunes de rechazo',
            reasons: [
              'Fondos insuficientes en la tarjeta',
              'Tarjeta vencida o cerca de vencer',
              'Límite de crédito alcanzado',
              'Bloqueo temporal del banco',
            ],
            cta: 'Actualizar método de pago',
            footerCompanyLine: 'Servicios Tecnologicos Avo S.A. de C.V.<br>Ciudad de México, México',
            footerHelp: '¿Necesitas ayuda? Contáctanos en cualquier momento o verifica con tu banco.',
            privacy: 'Política de Privacidad',
            attempt1: {
              level: 'Intento 1 de 3',
              steps: 'Intentaremos cobrar nuevamente en los próximos días. Por favor, actualiza tu método de pago lo antes posible.',
            },
            attempt2: {
              level: 'Intento 2 de 3 - Accion Requerida',
              steps:
                'Este es el segundo intento fallido. Si el próximo intento también falla, tu suscripción será cancelada automáticamente.',
            },
            attempt3: {
              level: 'ULTIMO INTENTO - Accion Urgente',
              steps: 'Este es el último intento. Si no actualizas tu método de pago inmediatamente, tu suscripción será cancelada.',
            },
            textIntro: `No pudimos procesar el pago de ${amountFormatted} para tu suscripción de ${data.featureName}.`,
            textCardEndingIn: (last4: string) => `Tarjeta terminada en ${last4}`,
            textCallToAction: 'Actualiza tu método de pago ahora:',
            textReasonsLabel: 'Razones comunes de rechazo:',
            textHelp: '¿Necesitas ayuda? Contáctanos en cualquier momento o verifica con tu banco.',
            textSignoff: 'Equipo de Avoqado',
          }

    const subject = t.subject

    let urgencyLevel = ''
    let nextSteps = ''

    if (data.attemptCount === 1) {
      urgencyLevel = t.attempt1.level
      nextSteps = t.attempt1.steps
    } else if (data.attemptCount === 2) {
      urgencyLevel = t.attempt2.level
      nextSteps = t.attempt2.steps
    } else {
      urgencyLevel = t.attempt3.level
      nextSteps = t.attempt3.steps
    }

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t.htmlTitle}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${t.title}</h1>
      <p style="margin: 0; font-size: 14px; color: #666;">${escapeHtml(data.venueName)}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${t.greeting}</p>

      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        ${t.intro}
      </p>

      <!-- Alert Box -->
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 24px 0;">
        <p style="font-size: 15px; margin: 0 0 8px 0; color: #000; font-weight: 600;">${urgencyLevel}</p>
        ${data.last4 ? `<p style="font-size: 14px; margin: 0 0 8px 0; color: #666;">${t.cardEndingIn(data.last4)}</p>` : ''}
        <p style="font-size: 14px; margin: 0; color: #666;">${nextSteps}</p>
      </div>

      <!-- Info Box -->
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 24px 0;">
        <p style="font-size: 15px; margin: 0 0 12px 0; color: #000; font-weight: 600;">${t.reasonsLabel}</p>
        <ul style="font-size: 14px; margin: 0; padding-left: 20px; color: #666;">
          ${t.reasons.map(r => `<li style="margin-bottom: 4px;">${r}</li>`).join('\n          ')}
        </ul>
      </div>
    </div>

    <!-- CTA Button -->
    <div style="padding: 32px 0; text-align: center;">
      <a href="${data.billingPortalUrl}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 4px; font-weight: 600; font-size: 14px; display: inline-block;">
        ${t.cta}
      </a>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0 24px 0;">
    <div>
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 14px; color: #000;">
        ${t.footerCompanyLine}
      </p>
      <p style="margin: 0; font-size: 12px; color: #666;">
        ${t.footerHelp}
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">${t.privacy}</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
${t.greeting}

${t.textIntro}

${urgencyLevel}
${data.last4 ? t.textCardEndingIn(data.last4) : ''}

${nextSteps}

${t.textCallToAction}
${data.billingPortalUrl}

${t.textReasonsLabel}
${t.reasons.map(r => `- ${r}`).join('\n')}

${t.textHelp}

${t.textSignoff}
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendSubscriptionSuspendedEmail(email: string, data: SubscriptionSuspendedEmailData): Promise<boolean> {
    const locale = data.locale ?? 'es'
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const dateLocale = locale === 'en' ? 'en-US' : 'es-MX'
    const suspendedDateFormatted = data.suspendedAt.toLocaleDateString(dateLocale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'America/Mexico_City',
    })
    const cancellationDateFormatted = data.gracePeriodEndsAt.toLocaleDateString(dateLocale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'America/Mexico_City',
    })

    const t =
      locale === 'en'
        ? {
            subject: `Your ${data.featureName} subscription has been suspended - ${data.venueName}`,
            htmlTitle: 'Subscription suspended',
            title: 'Subscription Suspended',
            greeting: 'Hi,',
            intro: `Your <strong>${data.featureName}</strong> subscription has been suspended because we couldn't charge it.`,
            currentStatusLabel: 'Current status',
            currentStatusValue: `Access blocked since ${suspendedDateFormatted}`,
            cancellationLabel: 'Final cancellation date',
            warning: `If you don't pay the outstanding invoice before ${cancellationDateFormatted}, your subscription will be canceled permanently.`,
            meaningLabel: 'What this means:',
            meaning: [
              `Your access to ${data.featureName} is currently blocked`,
              'Your data remains safe and saved',
              'To get it back, open your payments page and pay the outstanding invoice with any card',
              `After ${cancellationDateFormatted}, the subscription will be canceled`,
            ],
            cta: 'Update Payment Method',
            footerHelp: 'Need help? Contact us anytime.',
            privacy: 'Privacy Policy',
            textSuspendedHeadline: `Your ${data.featureName} subscription has been SUSPENDED because we couldn't charge it.`,
            textCurrentStatus: `Current status: Access blocked since ${suspendedDateFormatted}`,
            textCancellation: `Final cancellation date: ${cancellationDateFormatted}`,
            textMeaningLabel: 'What this means:',
            textCallToAction: 'Reactivate your subscription now:',
            textHelp: 'Need help? Contact us anytime.',
            textSignoff: 'The Avoqado Team',
          }
        : {
            subject: `Tu suscripción de ${data.featureName} ha sido suspendida - ${data.venueName}`,
            htmlTitle: 'Suscripción suspendida',
            title: 'Suscripción suspendida',
            greeting: 'Hola,',
            intro: `Tu suscripción de <strong>${data.featureName}</strong> ha sido suspendida porque no pudimos cobrarla.`,
            currentStatusLabel: 'Estado actual',
            currentStatusValue: `Acceso bloqueado desde ${suspendedDateFormatted}`,
            cancellationLabel: 'Fecha de cancelación definitiva',
            warning: `Si no pagas la factura pendiente antes del ${cancellationDateFormatted}, tu suscripción será cancelada permanentemente.`,
            meaningLabel: 'Qué significa esto:',
            meaning: [
              `Tu acceso a ${data.featureName} está bloqueado`,
              'Tus datos permanecen seguros y guardados',
              'Para recuperarla, abre tu página de pagos y paga la factura pendiente con la tarjeta que quieras',
              `Después del ${cancellationDateFormatted}, la suscripción será cancelada`,
            ],
            cta: 'Actualizar método de pago',
            footerHelp: '¿Necesitas ayuda? Contáctanos en cualquier momento.',
            privacy: 'Política de Privacidad',
            textSuspendedHeadline: `Tu suscripción de ${data.featureName} ha sido SUSPENDIDA porque no pudimos cobrarla.`,
            textCurrentStatus: `Estado actual: Acceso bloqueado desde ${suspendedDateFormatted}`,
            textCancellation: `Fecha de cancelación definitiva: ${cancellationDateFormatted}`,
            textMeaningLabel: 'Qué significa esto:',
            textCallToAction: 'Reactiva tu suscripción ahora:',
            textHelp: '¿Necesitas ayuda? Contáctanos en cualquier momento.',
            textSignoff: 'Equipo de Avoqado',
          }

    const subject = t.subject

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t.htmlTitle}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${t.title}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">${escapeHtml(data.venueName)}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; color: #000; margin: 0 0 16px 0;">${t.greeting}</p>
      <p style="font-size: 15px; color: #000; margin: 0 0 24px 0;">
        ${t.intro}
      </p>
    </div>

    <!-- Status Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">${t.currentStatusLabel}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${t.currentStatusValue}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">${t.cancellationLabel}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${cancellationDateFormatted}</td>
        </tr>
      </table>
    </div>

    <!-- Warning -->
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0;">
        ${t.warning}
      </p>
    </div>

    <!-- Info Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="font-size: 14px; font-weight: 600; color: #000; margin: 0 0 12px 0;">${t.meaningLabel}</p>
      <ul style="font-size: 14px; margin: 0; padding-left: 20px; color: #000;">
        ${t.meaning.map(m => `<li style="margin-bottom: 8px;">${m}</li>`).join('\n        ')}
      </ul>
    </div>

    <!-- CTA Button -->
    <div style="padding: 24px 0; text-align: center;">
      <a href="${data.billingPortalUrl}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 4px; font-weight: 600; font-size: 14px; display: inline-block;">
        ${t.cta}
      </a>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        ${t.footerHelp}
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">${t.privacy}</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
${t.greeting}

${t.textSuspendedHeadline}

${t.textCurrentStatus}
${t.textCancellation}

${t.textMeaningLabel}
${t.meaning.map(m => `- ${m}`).join('\n')}

${t.textCallToAction}
${data.billingPortalUrl}

${t.textHelp}

${t.textSignoff}
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendSubscriptionCanceledEmail(email: string, data: SubscriptionCanceledEmailData): Promise<boolean> {
    const locale = data.locale ?? 'es'
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const dateLocale = locale === 'en' ? 'en-US' : 'es-MX'
    const canceledDateFormatted = data.canceledAt.toLocaleDateString(dateLocale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })
    const suspendedDateFormatted = data.suspendedAt.toLocaleDateString(dateLocale, {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })

    const t =
      locale === 'en'
        ? {
            subject: `Your ${data.featureName} subscription has been canceled - ${data.venueName}`,
            htmlTitle: 'Subscription canceled',
            title: 'Subscription Canceled',
            greeting: 'Hi,',
            intro: `Your <strong>${data.featureName}</strong> subscription has been permanently canceled on ${canceledDateFormatted} due to unresolved payment issues.`,
            suspensionLabel: 'Suspension date',
            cancellationLabel: 'Cancellation date',
            accessDeactivated: `Your access to ${data.featureName} has been completely deactivated.`,
            reactivateLabel: `Want to reactivate ${data.featureName}?`,
            reactivateBody:
              'You can reactivate your subscription at any time. Your previous data remains safe and you can regain access immediately after setting up your payment method.',
            ctaPrompt: 'Ready to come back?',
            ctaLink: 'Contact us to reactivate your subscription',
            footerNote: "We're sorry to see you go. If you need help or have questions, we're here for you.",
            privacy: 'Privacy Policy',
            textCanceledHeadline: `Your ${data.featureName} subscription has been PERMANENTLY CANCELED on ${canceledDateFormatted} due to unresolved payment issues.`,
            textSuspension: `Suspension date: ${suspendedDateFormatted}`,
            textCancellation: `Cancellation date: ${canceledDateFormatted}`,
            textAccessDeactivated: `Your access to ${data.featureName} has been completely deactivated.`,
            textReactivateLabel: `Want to reactivate ${data.featureName}?`,
            textReactivateBody:
              'You can reactivate your subscription at any time. Your previous data remains safe and you can regain access immediately after setting up your payment method.',
            textContact: 'Contact us if you need help: hola@avoqado.io',
            textFooterNote: "We're sorry to see you go. If you need help or have questions, we're here for you.",
            textSignoff: 'The Avoqado Team',
          }
        : {
            subject: `Tu suscripción de ${data.featureName} ha sido cancelada - ${data.venueName}`,
            htmlTitle: 'Suscripción cancelada',
            title: 'Suscripción Cancelada',
            greeting: 'Hola,',
            intro: `Tu suscripción de <strong>${data.featureName}</strong> ha sido cancelada permanentemente el ${canceledDateFormatted} debido a problemas de pago no resueltos.`,
            suspensionLabel: 'Fecha de suspensión',
            cancellationLabel: 'Fecha de cancelación',
            accessDeactivated: `Tu acceso a ${data.featureName} ha sido completamente desactivado.`,
            reactivateLabel: `¿Quieres volver a activar ${data.featureName}?`,
            reactivateBody:
              'Puedes reactivar tu suscripción en cualquier momento. Tus datos previos permanecen seguros y podrás recuperar el acceso inmediatamente después de configurar tu método de pago.',
            ctaPrompt: '¿Listo para volver?',
            ctaLink: 'Contáctanos para reactivar tu suscripción',
            footerNote: 'Lamentamos verte partir. Si necesitas ayuda o tienes preguntas, estamos aquí para ti.',
            privacy: 'Política de Privacidad',
            textCanceledHeadline: `Tu suscripción de ${data.featureName} ha sido CANCELADA PERMANENTEMENTE el ${canceledDateFormatted} debido a problemas de pago no resueltos.`,
            textSuspension: `Fecha de suspension: ${suspendedDateFormatted}`,
            textCancellation: `Fecha de cancelacion: ${canceledDateFormatted}`,
            textAccessDeactivated: `Tu acceso a ${data.featureName} ha sido completamente desactivado.`,
            textReactivateLabel: `Quieres volver a activar ${data.featureName}?`,
            textReactivateBody:
              'Puedes reactivar tu suscripción en cualquier momento. Tus datos previos permanecen seguros y podrás recuperar el acceso inmediatamente después de configurar tu método de pago.',
            textContact: 'Contáctanos si necesitas ayuda: hola@avoqado.io',
            textFooterNote: 'Lamentamos verte partir. Si necesitas ayuda o tienes preguntas, estamos aquí para ti.',
            textSignoff: 'Equipo de Avoqado',
          }

    const subject = t.subject

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t.htmlTitle}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${t.title}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">${escapeHtml(data.venueName)}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; color: #000; margin: 0 0 16px 0;">${t.greeting}</p>
      <p style="font-size: 15px; color: #000; margin: 0 0 24px 0;">
        ${t.intro}
      </p>
    </div>

    <!-- Status Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">${t.suspensionLabel}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${suspendedDateFormatted}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">${t.cancellationLabel}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${canceledDateFormatted}</td>
        </tr>
      </table>
      <p style="font-size: 14px; color: #666; margin: 16px 0 0 0;">
        ${t.accessDeactivated}
      </p>
    </div>

    <!-- Info Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="font-size: 14px; font-weight: 600; color: #000; margin: 0 0 12px 0;">${t.reactivateLabel}</p>
      <p style="font-size: 14px; color: #000; margin: 0;">
        ${t.reactivateBody}
      </p>
    </div>

    <!-- CTA -->
    <div style="padding: 16px 0 24px 0; text-align: center;">
      <p style="font-size: 15px; color: #000; margin: 0 0 16px 0;">${t.ctaPrompt}</p>
      <a href="mailto:hola@avoqado.io" style="color: #1a73e8; text-decoration: none; font-weight: 600; font-size: 14px;">
        ${t.ctaLink}
      </a>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        ${t.footerNote}
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">${t.privacy}</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
${t.greeting}

${t.textCanceledHeadline}

${t.textSuspension}
${t.textCancellation}

${t.textAccessDeactivated}

${t.textReactivateLabel}
${t.textReactivateBody}

${t.textContact}

${t.textFooterNote}

${t.textSignoff}
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendTrialExpiredEmail(email: string, data: TrialExpiredEmailData): Promise<boolean> {
    const locale = data.locale ?? 'es'
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const expiredDateFormatted = data.expiredAt.toLocaleDateString(locale === 'en' ? 'en-US' : 'es-MX', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    })

    const t =
      locale === 'en'
        ? {
            subject: `Your ${data.featureName} trial has ended - ${data.venueName}`,
            htmlTitle: 'Trial period ended',
            title: 'Trial Period Ended',
            greeting: 'Hi,',
            intro: `Your <strong>${data.featureName}</strong> trial period ended on ${expiredDateFormatted}.`,
            expirationLabel: 'Expiration date',
            statusLabel: 'Status',
            statusValue: 'Access temporarily deactivated',
            likedLabel: `Did you like ${data.featureName}?`,
            likedBody:
              'You can subscribe at any time to keep enjoying all the features. Your data is safe and access will be restored immediately.',
            ctaPrompt: 'Ready to subscribe?',
            ctaBody: 'Visit the billing section in your dashboard to activate your subscription.',
            footerNote: `Thanks for trying ${data.featureName}. If you have questions, we're here to help.`,
            privacy: 'Privacy Policy',
            textExpiredHeadline: `Your ${data.featureName} trial period has ENDED on ${expiredDateFormatted}.`,
            textExpiration: `Expiration date: ${expiredDateFormatted}`,
            textAccess: `Your access to ${data.featureName} has been temporarily deactivated.`,
            textLikedLabel: `Did you like ${data.featureName}?`,
            textLikedBody:
              'You can subscribe at any time to keep enjoying all the features. Your data is safe and access will be restored immediately.',
            textCallToAction: 'Visit the billing section in your dashboard to activate your subscription.',
            textFooterNote: `Thanks for trying ${data.featureName}. If you have questions, we're here to help.`,
            textSignoff: 'The Avoqado Team',
          }
        : {
            subject: `Tu periodo de prueba de ${data.featureName} ha terminado - ${data.venueName}`,
            htmlTitle: 'Periodo de prueba terminado',
            title: 'Periodo de Prueba Terminado',
            greeting: 'Hola,',
            intro: `Tu periodo de prueba de <strong>${data.featureName}</strong> ha terminado el ${expiredDateFormatted}.`,
            expirationLabel: 'Fecha de expiración',
            statusLabel: 'Estado',
            statusValue: 'Acceso desactivado temporalmente',
            likedLabel: `¿Te gustó ${data.featureName}?`,
            likedBody:
              'Puedes suscribirte en cualquier momento para continuar disfrutando de todas las funcionalidades. Tus datos están seguros y el acceso se reactivará inmediatamente.',
            ctaPrompt: '¿Listo para suscribirte?',
            ctaBody: 'Visita la sección de facturación en tu dashboard para activar tu suscripción.',
            footerNote: `Gracias por probar ${data.featureName}. Si tienes preguntas, estamos aquí para ayudarte.`,
            privacy: 'Política de Privacidad',
            textExpiredHeadline: `Tu periodo de prueba de ${data.featureName} ha TERMINADO el ${expiredDateFormatted}.`,
            textExpiration: `Fecha de expiracion: ${expiredDateFormatted}`,
            textAccess: `Tu acceso a ${data.featureName} ha sido desactivado temporalmente.`,
            textLikedLabel: `Te gusto ${data.featureName}?`,
            textLikedBody:
              'Puedes suscribirte en cualquier momento para continuar disfrutando de todas las funcionalidades. Tus datos estan seguros y el acceso se reactivara inmediatamente.',
            textCallToAction: 'Visita la sección de facturación en tu dashboard para activar tu suscripción.',
            textFooterNote: `Gracias por probar ${data.featureName}. Si tienes preguntas, estamos aquí para ayudarte.`,
            textSignoff: 'Equipo de Avoqado',
          }

    const subject = t.subject

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${t.htmlTitle}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${t.title}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">${escapeHtml(data.venueName)}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; color: #000; margin: 0 0 16px 0;">${t.greeting}</p>
      <p style="font-size: 15px; color: #000; margin: 0 0 24px 0;">
        ${t.intro}
      </p>
    </div>

    <!-- Status Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">${t.expirationLabel}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${expiredDateFormatted}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">${t.statusLabel}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${t.statusValue}</td>
        </tr>
      </table>
    </div>

    <!-- Info Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="font-size: 14px; font-weight: 600; color: #000; margin: 0 0 12px 0;">${t.likedLabel}</p>
      <p style="font-size: 14px; color: #000; margin: 0;">
        ${t.likedBody}
      </p>
    </div>

    <!-- CTA -->
    <div style="padding: 16px 0 24px 0; text-align: center;">
      <p style="font-size: 15px; color: #000; margin: 0 0 16px 0;">${t.ctaPrompt}</p>
      <p style="font-size: 14px; color: #666; margin: 0;">
        ${t.ctaBody}
      </p>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        ${t.footerNote}
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">${t.privacy}</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
${t.greeting}

${t.textExpiredHeadline}

${t.textExpiration}

${t.textAccess}

${t.textLikedLabel}
${t.textLikedBody}

${t.textCallToAction}

${t.textFooterNote}

${t.textSignoff}
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendEmailVerification(email: string, data: EmailVerificationData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    // El código en el asunto: se lee en la notificación sin abrir el correo (como Google o Slack).
    const subject = `${data.verificationCode} es tu código de Avoqado`
    // «Usuario» era el relleno del registro directo, que no pide nombre: «Hola Usuario» se veía de robot.
    const nombre = (data.firstName || '').trim()
    const saludo = nombre && nombre !== 'Usuario' ? `Hola, ${nombre}:` : 'Hola:'
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Verifica tu correo</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Verifica tu correo</h1>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; color: #000; margin: 0 0 16px 0;">${escapeHtml(saludo)}</p>
      <p style="font-size: 15px; color: #000; margin: 0 0 24px 0;">
        Gracias por registrarte en Avoqado. Para continuar, verifica tu correo con este código:
      </p>
    </div>

    <!-- Verification Code Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 32px; margin-bottom: 24px; text-align: center;">
      <p style="margin: 0 0 12px 0; font-size: 13px; color: #666; text-transform: uppercase; letter-spacing: 0.5px; font-weight: 500;">
        TU CÓDIGO DE VERIFICACIÓN
      </p>
      <div style="font-size: 40px; font-weight: 600; color: #000; letter-spacing: 12px; font-family: 'SF Mono', 'Monaco', 'Inconsolata', 'Fira Mono', monospace; line-height: 1.2;">
        ${h.verificationCode}
      </div>
    </div>

    <!-- Warning -->
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0 0 4px 0; font-weight: 500;">
        Este código vence en 10 minutos
      </p>
      <p style="font-size: 13px; color: #92400e; margin: 0;">
        Si no lo pediste tú, ignora este correo.
      </p>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        ¿Necesitas ayuda? Escríbenos a hola@avoqado.io.
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
${saludo}

Gracias por registrarte en Avoqado. Para continuar, verifica tu correo con este código:

Código de verificación: ${data.verificationCode}

Este código vence en 10 minutos.

Si no lo pediste tú, ignora este correo.

¿Necesitas ayuda? Escríbenos a hola@avoqado.io.

Equipo de Avoqado
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendPasswordResetEmail(email: string, data: PasswordResetData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const subject = `Restablece tu contraseña - Avoqado`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Restablece tu contraseña</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Restablece tu contraseña</h1>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; color: #000; margin: 0 0 16px 0;">Hola ${h.firstName},</p>
      <p style="font-size: 15px; color: #000; margin: 0 0 24px 0;">
        Recibimos una solicitud para restablecer la contraseña de tu cuenta de Avoqado. Haz clic en el botón de abajo para crear una nueva contraseña.
      </p>
    </div>

    <!-- CTA Button -->
    <div style="padding: 16px 0 24px 0; text-align: center;">
      <a href="${h.resetLink}" style="background: #000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 4px; font-weight: 600; font-size: 14px; display: inline-block;">
        Restablecer contraseña
      </a>
    </div>

    <!-- Link Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="color: #666; margin: 0 0 8px 0; font-size: 13px; font-weight: 500;">
        O copia y pega este enlace:
      </p>
      <p style="color: #000; margin: 0; font-size: 13px; word-break: break-all; font-family: 'Courier New', monospace;">
        ${h.resetLink}
      </p>
    </div>

    <!-- Warning -->
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 16px;">
      <p style="font-size: 14px; color: #92400e; margin: 0;">
        <strong>Expira en ${h.expiresInMinutes} minutos</strong><br>
        Este enlace solo puede usarse una vez por seguridad.
      </p>
    </div>

    <!-- Security Info -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #000; margin: 0;">
        <strong>¿No solicitaste esto?</strong><br>
        Si no pediste restablecer tu contraseña, ignora este correo. Tu cuenta está segura.
      </p>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        ¿Necesitas ayuda? Contáctanos en <a href="mailto:hola@avoqado.io" style="color: #1a73e8; text-decoration: none;">hola@avoqado.io</a>
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
Restablece tu contraseña - Avoqado

Hola ${data.firstName},

Recibimos una solicitud para restablecer la contraseña de tu cuenta de Avoqado.

Para restablecer tu contraseña, visita el siguiente enlace:
${data.resetLink}

Este enlace expirará en ${data.expiresInMinutes} minutos y solo puede usarse una vez.

¿No solicitaste esto?
Si no pediste restablecer tu contraseña, ignora este correo. Tu cuenta está segura.

Equipo de Avoqado
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendTerminalPurchaseEmail(email: string, data: TerminalPurchaseEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const subject = `Confirmación de compra de terminales - ${data.venueName}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const shippingSpeedText =
      data.shippingSpeed === 'express'
        ? 'Express (2-3 días)'
        : data.shippingSpeed === 'overnight'
          ? 'Nocturno (1 día)'
          : 'Estándar (5-7 días)'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Confirmación de Compra - ${h.venueName}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Compra Confirmada</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">${h.venueName}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      <p style="font-size: 16px; color: #000; margin: 0 0 16px 0;">Hola ${h.contactName},</p>
      <p style="font-size: 15px; color: #000; margin: 0 0 24px 0;">
        ¡Gracias por tu compra! Hemos recibido tu orden de terminales PAX A910S. A continuación encontrarás los detalles de tu pedido:
      </p>
    </div>

    <!-- Order Details -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Detalles del Pedido</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Producto</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.productName}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Cantidad</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.quantity} ${h.quantity === 1 ? 'terminal' : 'terminales'}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Precio unitario</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.productPrice.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Fecha de orden</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${new Date(data.orderDate).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric' })}</td>
        </tr>
      </table>
    </div>

    <!-- Shipping Info -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Información de Envío</h3>
      <p style="font-size: 14px; color: #000; margin: 0 0 8px 0;">
        ${h.shippingAddress}<br>
        ${h.shippingCity}, ${h.shippingState} ${h.shippingPostalCode}<br>
        ${h.shippingCountry}
      </p>
      <p style="font-size: 14px; color: #666; margin: 16px 0 0 0;">
        <strong>Velocidad de envío:</strong> ${shippingSpeedText}
      </p>
    </div>

    <!-- Payment Summary -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Resumen de Pago</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Subtotal (${h.quantity} ${h.quantity === 1 ? 'terminal' : 'terminales'})</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.subtotal.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Envío</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.shippingCost.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">IVA (16%)</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.tax.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr style="border-top: 1px solid #e0e0e0;">
          <td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600; color: #000;">Total</td>
          <td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600; color: #000; text-align: right;">$${h.totalAmount.toFixed(2)} ${h.currency}</td>
        </tr>
      </table>
    </div>

    <!-- Next Steps -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="font-size: 14px; font-weight: 600; color: #000; margin: 0 0 12px 0;">Próximos pasos:</p>
      <ol style="font-size: 14px; margin: 0; padding-left: 20px; color: #000;">
        <li style="margin-bottom: 8px;">Tus terminales serán enviados a la dirección proporcionada</li>
        <li style="margin-bottom: 8px;">Una vez que recibas los dispositivos, encontrarás el <strong>número de serie físico</strong> en la parte posterior</li>
        <li style="margin-bottom: 8px;">Ingresa a tu dashboard de Avoqado y haz clic en <strong>"Activar"</strong> para registrar cada terminal</li>
        <li>¡Listo! Tus terminales estarán activos y listos para procesar pagos</li>
      </ol>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        Si tienes alguna pregunta sobre tu pedido, no dudes en contactarnos.
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
Compra confirmada! - ${data.venueName}

Hola ${data.contactName},

Gracias por tu compra! Hemos recibido tu orden de terminales PAX A910S.

DETALLES DEL PEDIDO
-------------------
Producto: ${data.productName}
Cantidad: ${data.quantity} ${data.quantity === 1 ? 'terminal' : 'terminales'}
Precio unitario: $${data.productPrice.toFixed(2)} ${data.currency}
Fecha de orden: ${new Date(data.orderDate).toLocaleDateString('es-MX')}

INFORMACION DE ENVIO
--------------------
${data.shippingAddress}
${data.shippingCity}, ${data.shippingState} ${data.shippingPostalCode}
${data.shippingCountry}

Velocidad de envio: ${shippingSpeedText}

RESUMEN DE PAGO
---------------
Subtotal: $${data.subtotal.toFixed(2)} ${data.currency}
Envio: $${data.shippingCost.toFixed(2)} ${data.currency}
IVA (16%): $${data.tax.toFixed(2)} ${data.currency}
-------------------
TOTAL: $${data.totalAmount.toFixed(2)} ${data.currency}

PROXIMOS PASOS:
1. Tus terminales seran enviados a la direccion proporcionada
2. Una vez que recibas los dispositivos, encontraras el numero de serie fisico en la parte posterior
3. Ingresa a tu dashboard de Avoqado y haz clic en "Activar" para registrar cada terminal
4. Listo! Tus terminales estaran activos y listos para procesar pagos

Si tienes alguna pregunta sobre tu pedido, no dudes en contactarnos.

Equipo de Avoqado
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  /**
   * Send admin notification for terminal purchase order
   * This email is sent to Avoqado team to process and ship the order
   */
  async sendTerminalPurchaseAdminNotification(data: TerminalPurchaseEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const adminEmail = process.env.ORDER_NOTIFICATIONS_EMAIL

    if (!adminEmail) {
      logger.warn('ORDER_NOTIFICATIONS_EMAIL not configured - skipping admin notification')
      return false
    }

    const subject = `Nueva orden de terminales - ${data.venueName} (${data.quantity}x)`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const shippingSpeedText =
      data.shippingSpeed === 'express'
        ? 'Express (2-3 días)'
        : data.shippingSpeed === 'overnight'
          ? 'Nocturno (1 día)'
          : 'Estándar (5-7 días)'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Nueva Orden - ${h.venueName}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Nueva Orden de Terminales</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Fecha: ${new Date(data.orderDate).toLocaleDateString('es-MX', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</p>
    </div>

    <!-- Warning -->
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0;">
        <strong>Acción requerida:</strong> Procesar orden y coordinar envío de terminales.
      </p>
    </div>

    <!-- Client Info -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Información del Cliente</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Restaurante</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.venueName}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Contacto</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.contactName}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Email</td>
          <td style="padding: 8px 0; font-size: 14px; text-align: right;"><a href="mailto:${h.contactEmail}" style="color: #1a73e8; text-decoration: none;">${h.contactEmail}</a></td>
        </tr>
      </table>
    </div>

    <!-- Order Details -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Detalles del Pedido</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Producto</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.productName}</td>
        </tr>
        <tr style="background: #f5f5f5;">
          <td style="padding: 12px 8px; font-size: 14px; color: #666;">Cantidad</td>
          <td style="padding: 12px 8px; font-size: 16px; font-weight: 600; color: #000; text-align: right;">${h.quantity} ${h.quantity === 1 ? 'terminal' : 'terminales'}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Precio unitario</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.productPrice.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Total</td>
          <td style="padding: 8px 0; font-size: 16px; font-weight: 600; color: #000; text-align: right;">$${h.totalAmount.toFixed(2)} ${h.currency}</td>
        </tr>
      </table>
    </div>

    <!-- Shipping Address -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Dirección de Envío</h3>
      <p style="font-size: 14px; color: #000; margin: 0 0 8px 0;">
        <strong>${h.contactName}</strong><br>
        ${h.shippingAddress}<br>
        ${h.shippingCity}, ${h.shippingState} ${h.shippingPostalCode}<br>
        ${h.shippingCountry}
      </p>
      <p style="font-size: 14px; color: #666; margin: 16px 0 0 0;">
        <strong>Velocidad de envío:</strong> ${shippingSpeedText}
      </p>
    </div>

    <!-- Payment Summary -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Resumen Financiero</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Subtotal (${h.quantity}x)</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.subtotal.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Envío</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.shippingCost.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">IVA (16%)</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">$${h.tax.toFixed(2)} ${h.currency}</td>
        </tr>
        <tr style="border-top: 1px solid #e0e0e0;">
          <td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600; color: #000;">Total</td>
          <td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600; color: #000; text-align: right;">$${h.totalAmount.toFixed(2)} ${h.currency}</td>
        </tr>
      </table>
    </div>

    <!-- Next Actions -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="font-size: 14px; font-weight: 600; color: #000; margin: 0 0 12px 0;">Próximas acciones:</p>
      <ol style="font-size: 14px; margin: 0; padding-left: 20px; color: #000;">
        <li style="margin-bottom: 8px;">Verificar disponibilidad de stock de terminales PAX A910S</li>
        <li style="margin-bottom: 8px;">Coordinar el envío ${shippingSpeedText} a la dirección proporcionada</li>
        <li style="margin-bottom: 8px;">Generar guía de rastreo y notificar al cliente</li>
        <li>El cliente activará las terminales cuando reciba los dispositivos físicos</li>
      </ol>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        Correo automático enviado por Avoqado Dashboard
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
NUEVA ORDEN DE TERMINALES
=========================

Restaurante: ${data.venueName}
Contacto: ${data.contactName}
Fecha: ${new Date(data.orderDate).toLocaleDateString('es-MX')}

DETALLES DEL PEDIDO
-------------------
Producto: ${data.productName}
Cantidad: ${data.quantity} ${data.quantity === 1 ? 'terminal' : 'terminales'}
Precio unitario: $${data.productPrice.toFixed(2)} ${data.currency}

DIRECCION DE ENVIO
------------------
${data.contactName}
${data.shippingAddress}
${data.shippingCity}, ${data.shippingState} ${data.shippingPostalCode}
${data.shippingCountry}

Velocidad: ${shippingSpeedText}

RESUMEN FINANCIERO
------------------
Subtotal: $${data.subtotal.toFixed(2)} ${data.currency}
Envio: $${data.shippingCost.toFixed(2)} ${data.currency}
IVA (16%): $${data.tax.toFixed(2)} ${data.currency}
-------------------
TOTAL: $${data.totalAmount.toFixed(2)} ${data.currency}

PROXIMAS ACCIONES:
1. Verificar disponibilidad de stock
2. Coordinar el envio a la direccion proporcionada
3. Generar guia de rastreo y notificar al cliente
4. El cliente activara las terminales al recibir los dispositivos

---
Avoqado Dashboard
    `

    return this.sendEmail({
      to: adminEmail,
      subject,
      html,
      text,
    })
  }

  /**
   * Send payment confirmation email to customer after a TPV Shop order is paid.
   * Sent to order.contactEmail after the Stripe checkout.session.completed webhook (or SPEI confirmation) flips the order to PAID.
   */
  async sendTerminalOrderPaymentConfirmed(
    data: TerminalOrderEmailData & { subirDocumentosUrl?: string; subirDocumentosBoton?: string },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const { order, items } = data
    const subject = `✅ Pago confirmado ${order.orderNumber}`
    const queSigue = data.subirDocumentosUrl
      ? 'Recibimos tu pago. Enviamos tu terminal en cuanto aprobemos tus documentos. Si no los aprobamos, te devolvemos todo tu dinero.'
      : 'Recibimos tu pago. Te avisamos cuando enviemos tu terminal, con su número de serie.'
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const fmtMx = (cents: number) =>
      `$${(cents / 100).toLocaleString('es-MX', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} ${order.currency}`

    const itemsRows = h.items
      .map(
        i => `
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #000;">${i.productName} × ${i.quantity}</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${fmtMx(i.unitPriceCents * i.quantity)}</td>
        </tr>`,
      )
      .join('')

    const receiptLink = order.stripeReceiptUrl
      ? `<p style="margin: 16px 0 0 0; font-size: 14px;"><a href="${h.order.stripeReceiptUrl}" style="color: #1a73e8; text-decoration: none;">Ver recibo de Stripe →</a></p>`
      : ''

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Pago confirmado ${h.order.orderNumber}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Pago confirmado</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Pedido ${h.order.orderNumber}</p>
    </div>
    <div style="background: #ecfdf5; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #065f46; margin: 0;">
        ${queSigue}
      </p>
    </div>
    ${
      h.subirDocumentosUrl
        ? `<div style="margin-bottom: 24px;"><a href="${h.subirDocumentosUrl}" style="display: inline-block; background: #000; color: #fff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px;">${h.subirDocumentosBoton ?? 'Activar mis cobros'}</a></div>`
        : ''
    }
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Resumen</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        ${itemsRows}
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">Subtotal</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${fmtMx(order.subtotalCents)}</td></tr>
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">IVA (16%)</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${fmtMx(order.taxCents)}</td></tr>
        <tr style="border-top: 1px solid #e0e0e0;"><td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600;">Total</td><td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600; text-align: right;">${fmtMx(order.totalCents)}</td></tr>
      </table>
      ${receiptLink}
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">Correo automático enviado por Avoqado Dashboard</p>
    </div>
  </div>
</body></html>`

    const text =
      `Pago confirmado — ${order.orderNumber}\n\n` +
      items.map(i => `${i.productName} × ${i.quantity}: ${fmtMx(i.unitPriceCents * i.quantity)}`).join('\n') +
      `\n\nSubtotal: ${fmtMx(order.subtotalCents)}\nIVA (16%): ${fmtMx(order.taxCents)}\nTotal: ${fmtMx(order.totalCents)}\n` +
      (order.stripeReceiptUrl ? `\nRecibo: ${order.stripeReceiptUrl}\n` : '') +
      `\n${queSigue}\n${data.subirDocumentosUrl ? `${data.subirDocumentosBoton ?? 'Activar mis cobros'}: ${data.subirDocumentosUrl}\n` : ''}\nAvoqado`

    return this.sendEmail({ to: order.contactEmail, subject, html, text })
  }

  /**
   * Send serial-assignment request to the sales team after a TPV Shop order is paid.
   * Sent to ORDER_NOTIFICATIONS_EMAIL — sales clicks the link, signs in to /superadmin, and assigns serials.
   */
  async sendTerminalOrderSerialAssignmentRequest(data: SerialAssignmentRequestEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const adminEmail = process.env.ORDER_NOTIFICATIONS_EMAIL
    if (!adminEmail) {
      logger.warn('ORDER_NOTIFICATIONS_EMAIL not configured — skipping serial-assignment notification')
      return false
    }

    const { order, items, serialAssignmentUrl, adminUiUrl, esperaDocumentos } = data
    // La terminal se paga desde el día 1 y se envía al aprobar los documentos (hz:7ec64f51:D2): el correo dice en cuál caso va.
    const titulo = esperaDocumentos
      ? 'Pedido pagado: todavía no lo envíes'
      : data.noEnviar
        ? 'Documentos aprobados, pero todavía no envíes la terminal'
        : data.documentosAprobados
          ? 'Documentos aprobados: ya puedes enviar la terminal'
          : 'Pedido pagado: asigna los números de serie'
    // Una devolución por SPEI se hace desde el banco y no cambia el pedido: aquí se pregunta antes de enviar. La de tarjeta la dice Stripe.
    const ojoDevolucion = data.documentosAprobados && order.paymentMethod === 'SPEI' ? ' Si ya le devolviste el dinero, no la envíes.' : ''
    const ojoCuenta = data.sinCuenta
      ? ' Todavía no tiene cuenta de cobros: va con el procesador de esa marca (PAX con Blumon, NexGo con AngelPay) y sin ella la terminal no cobra con tarjeta.'
      : ''
    const queHacer = data.noEnviar
      ? data.noEnviar
      : esperaDocumentos
        ? 'Este negocio todavía no tiene aprobados sus documentos y no podría cobrar con tarjeta. Al aprobarlos te llega otro correo para enviarla. Si no se aprueban, hay que devolverle todo su dinero.'
        : `Asigna los números de serie de las terminales que vas a enviar. El cliente recibe el aviso solo.${ojoDevolucion}${ojoCuenta}`
    const subject = `${esperaDocumentos || data.noEnviar ? '⏳' : '💰'} ${titulo} (${order.orderNumber})`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const fmtMx = (cents: number) =>
      `$${(cents / 100).toLocaleString('es-MX', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} ${order.currency}`

    const itemsRows = h.items
      .map(
        i => `
      <tr>
        <td style="padding: 8px 0; font-size: 14px; color: #000;">${i.productName}</td>
        <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${i.quantity} unidad${i.quantity === 1 ? '' : 'es'}</td>
      </tr>`,
      )
      .join('')

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${titulo}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400;">${titulo}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">${h.order.orderNumber} · ${h.order.contactName}</p>
    </div>
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0;">${queHacer}</p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Productos a asignar</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">${itemsRows}</table>
      <p style="margin: 16px 0 0 0; font-size: 14px; color: #666;">Total cobrado: <strong style="color: #000;">${fmtMx(order.totalCents)}</strong></p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Envío a</h3>
      <p style="font-size: 14px; margin: 0;"><strong>${h.order.contactName}</strong><br>${h.order.shippingAddress}${h.order.shippingAddress2 ? `, ${h.order.shippingAddress2}` : ''}<br>${h.order.shippingCity}, ${h.order.shippingState} ${h.order.shippingZip}<br>${h.order.shippingCountry}<br><br>Teléfono: ${h.order.contactPhone}<br>Email: ${h.order.contactEmail}</p>
    </div>
    ${
      esperaDocumentos
        ? ''
        : `<div style="text-align: center; margin-bottom: 24px;">
      <a href="${h.serialAssignmentUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">Asignar números de serie</a>
    </div>`
    }
    <div style="text-align: center; margin-bottom: 32px;">
      <a href="${h.adminUiUrl}" style="font-size: 13px; color: #666; text-decoration: none;">Abrir el pedido en el SUPERADMIN (con tu sesión) →</a>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Avoqado · Notificación de pedido pagado</p>
    </div>
  </div>
</body></html>`

    const text =
      `${titulo} (${order.orderNumber})\n\n${queHacer}\n\n` +
      items.map(i => `${i.productName} × ${i.quantity}`).join('\n') +
      `\n\nTotal: ${fmtMx(order.totalCents)}\nCliente: ${order.contactName} <${order.contactEmail}>\nTeléfono: ${order.contactPhone}\n\nEnvío: ${order.shippingAddress}, ${order.shippingCity}, ${order.shippingState}, ${order.shippingZip}\n\n${esperaDocumentos ? '' : `Asignar números de serie: ${serialAssignmentUrl}\n`}Ver el pedido en el SUPERADMIN: ${adminUiUrl}\n`

    return this.sendEmail({ to: adminEmail, subject, html, text })
  }

  /**
   * Le avisa al cliente que su terminal ya está preparada, con serie y código de activación, al asignarle la serie.
   * Todavía no sale: «en camino» lo dice `sendTerminalOrderOnItsWay`, que lleva la guía (hz:7ec64f51:D8).
   */
  async sendTerminalOrderTerminalsShipped(data: TerminalOrderShippedEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const { order, terminals } = data
    const titulo = terminals.length === 1 ? 'Ya preparamos tu terminal' : 'Ya preparamos tus terminales'
    const queSigue = 'Cuando salga el paquete te mandamos otro correo con la paquetería y el número de guía.'
    const subject = `📦 ${titulo} (${order.orderNumber})`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const termRows = h.terminals
      .map(
        t => `
      <tr style="background: #f5f5f5;">
        <td style="padding: 12px 8px; font-size: 14px; color: #000;"><strong>${t.name}</strong><br><span style="font-size: 12px; color: #666;">${t.brand} ${t.model}</span></td>
        <td style="padding: 12px 8px; font-size: 13px; color: #000; font-family: monospace;">${t.serialNumber ?? '—'}</td>
        <td style="padding: 12px 8px; font-size: 16px; color: #000; font-family: monospace; font-weight: 600; text-align: center;">${t.activationCode ?? '—'}</td>
      </tr>`,
      )
      .join('')

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${titulo}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400;">📦 ${titulo}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Pedido ${h.order.orderNumber}</p>
    </div>
    <div style="background: #ecfdf5; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #065f46; margin: 0;">${queSigue} Guarda este correo: trae los códigos de activación que vas a usar cuando lo recibas.</p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Terminales asignadas</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
        <thead><tr><th style="padding: 8px; text-align: left; font-size: 12px; color: #666; text-transform: uppercase;">Nombre / Modelo</th><th style="padding: 8px; text-align: left; font-size: 12px; color: #666; text-transform: uppercase;">Serial</th><th style="padding: 8px; text-align: center; font-size: 12px; color: #666; text-transform: uppercase;">Código activación</th></tr></thead>
        <tbody>${termRows}</tbody>
      </table>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Cómo activarlas</h3>
      <ol style="font-size: 14px; margin: 0; padding-left: 20px; color: #000;">
        <li style="margin-bottom: 8px;">Enciende el dispositivo físico (PAX A910S, NexGo N62 o N86).</li>
        <li style="margin-bottom: 8px;">Abre la app Avoqado TPV.</li>
        <li style="margin-bottom: 8px;">Ingresa el código de activación de 6 caracteres correspondiente.</li>
        <li>La terminal queda lista para cobrar.</li>
      </ol>
      <p style="font-size: 13px; color: #92400e; background: #fef3c7; padding: 12px; border-radius: 6px; margin: 16px 0 0 0;">⚠️ Los códigos de activación expiran a los 30 días. Activa cuanto antes.</p>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Avoqado · Terminal preparada</p>
    </div>
  </div>
</body></html>`

    const text =
      `${titulo} (${order.orderNumber})\n\n${queSigue}\n\n` +
      terminals
        .map(t => `${t.name} (${t.brand} ${t.model}) — Serial: ${t.serialNumber ?? '—'} — Código activación: ${t.activationCode ?? '—'}`)
        .join('\n') +
      `\n\nLos códigos expiran a los 30 días.\n\nAvoqado`

    return this.sendEmail({ to: order.contactEmail, subject, html, text })
  }

  /** «Tu pedido va en camino», con paquetería y guía, al marcar enviado el pedido (hz:7ec64f51:D8). `false` = no salió. */
  async sendTerminalOrderOnItsWay(data: TerminalOrderOnItsWayEmailData): Promise<boolean> {
    const h = escaparTextos(data) // la paquetería y la guía las teclea una persona; el texto plano usa `data`
    const { order, orderDetailUrl, corrige } = data
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const titulo = corrige ? 'Corregimos el número de guía de tu pedido' : 'Tu pedido va en camino'
    const comoSeguirlo = corrige
      ? 'La que te mandamos antes estaba mal: usa ésta para seguir tu paquete en la página de la paquetería.'
      : 'Con ese número puedes seguir tu paquete en la página de la paquetería.'

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${titulo}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400;">🚚 ${titulo}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Pedido ${h.order.orderNumber}</p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="font-size: 14px; margin: 0;">
        Paquetería: <strong>${h.order.carrier}</strong><br>
        Número de guía: <strong style="font-family: monospace;">${h.order.trackingNumber}</strong>
      </p>
      <p style="font-size: 14px; color: #666; margin: 16px 0 0 0;">${comoSeguirlo}</p>
    </div>
    <div style="text-align: center; margin-bottom: 32px;">
      <a href="${h.orderDetailUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">Ver mi pedido</a>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Avoqado · Pedido enviado</p>
    </div>
  </div>
</body></html>`

    const text =
      `${titulo} (${order.orderNumber})\n\n` +
      `Paquetería: ${order.carrier}\nNúmero de guía: ${order.trackingNumber}\n` +
      `${comoSeguirlo}\n\n` +
      `Ver mi pedido: ${orderDetailUrl}\n\nAvoqado`

    return this.sendEmail({ to: order.contactEmail, subject: `🚚 ${titulo} (${order.orderNumber})`, html, text })
  }

  /**
   * SPEI Email #1: SPEI payment instructions sent to the customer
   * Sent right after createOrder when paymentMethod = SPEI
   */
  async sendTerminalOrderSpeiInstructions(data: SpeiInstructionsEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const { order, items, speiRecipient, orderDetailUrl } = data
    const subject = `Datos para completar tu pedido ${order.orderNumber}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const fmtMx = (cents: number) =>
      `$${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${order.currency}`

    const itemsRows = h.items
      .map(
        i => `
      <tr>
        <td style="padding: 8px 0; font-size: 14px; color: #000;">${i.productName} × ${i.quantity}</td>
        <td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${fmtMx(i.unitPriceCents * i.quantity)}</td>
      </tr>`,
      )
      .join('')

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>SPEI ${h.order.orderNumber}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000;">Completa tu pago por SPEI</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Pedido ${h.order.orderNumber}</p>
    </div>
    <div style="background: #eff6ff; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #1e3a8a; margin: 0;">
        Haz la transferencia SPEI con estos datos y sube el comprobante en tu dashboard.
        Verificamos el depósito en 1-2 días hábiles.
      </p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Datos para la transferencia</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">Beneficiario</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.speiRecipient.beneficiary}</td></tr>
        <tr style="background: #f5f5f5;"><td style="padding: 12px 8px; font-size: 14px; color: #666;">CLABE</td><td style="padding: 12px 8px; font-size: 16px; color: #000; text-align: right; font-family: monospace; font-weight: 600;">${h.speiRecipient.clabe}</td></tr>
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">Banco</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${h.speiRecipient.bank}</td></tr>
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">RFC</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right; font-family: monospace;">${h.speiRecipient.rfc}</td></tr>
        <tr style="background: #fef3c7;"><td style="padding: 12px 8px; font-size: 14px; color: #666;">Monto exacto</td><td style="padding: 12px 8px; font-size: 18px; font-weight: 700; color: #000; text-align: right;">${fmtMx(order.totalCents)}</td></tr>
        <tr style="background: #fef3c7;"><td style="padding: 12px 8px; font-size: 14px; color: #666;">Concepto</td><td style="padding: 12px 8px; font-size: 16px; color: #000; text-align: right; font-family: monospace; font-weight: 600;">${h.order.orderNumber}</td></tr>
      </table>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Resumen de tu pedido</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        ${itemsRows}
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">Subtotal</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${fmtMx(order.subtotalCents)}</td></tr>
        <tr><td style="padding: 8px 0; font-size: 14px; color: #666;">IVA (16%)</td><td style="padding: 8px 0; font-size: 14px; color: #000; text-align: right;">${fmtMx(order.taxCents)}</td></tr>
        <tr style="border-top: 1px solid #e0e0e0;"><td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600;">Total</td><td style="padding: 16px 0 0 0; font-size: 16px; font-weight: 600; text-align: right;">${fmtMx(order.totalCents)}</td></tr>
      </table>
    </div>
    <div style="text-align: center; margin-bottom: 32px;">
      <a href="${h.orderDetailUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">Subir comprobante</a>
      <p style="margin: 12px 0 0 0; font-size: 12px; color: #666;">Una vez que hagas la transferencia, sube el comprobante (PDF o imagen) en tu dashboard.</p>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Avoqado · Notificación de pedido</p>
    </div>
  </div>
</body></html>`

    const text =
      `Datos SPEI — ${order.orderNumber}\n\n` +
      `Beneficiario: ${speiRecipient.beneficiary}\n` +
      `CLABE: ${speiRecipient.clabe}\n` +
      `Banco: ${speiRecipient.bank}\n` +
      `RFC: ${speiRecipient.rfc}\n` +
      `Monto exacto: ${fmtMx(order.totalCents)}\n` +
      `Concepto: ${order.orderNumber}\n\n` +
      `Sube tu comprobante en: ${orderDetailUrl}\n\nAvoqado`

    return this.sendEmail({ to: order.contactEmail, subject, html, text })
  }

  /**
   * SPEI Email #2: SPEI proof notification to sales with attachment + magic links
   * Sent when the customer uploads a payment proof. Includes approve/reject token URLs.
   */
  async sendTerminalOrderSpeiProofForSales(data: SpeiProofForSalesEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const adminEmail = process.env.ORDER_NOTIFICATIONS_EMAIL
    if (!adminEmail) {
      logger.warn('ORDER_NOTIFICATIONS_EMAIL not configured — skipping SPEI-proof notification')
      return false
    }

    const { order, items, proofUrl, proofMimeType, approveUrl, rejectUrl, adminUiUrl, isResubmit } = data
    const subject = isResubmit ? `🔁 Re-aprobar SPEI — ${order.orderNumber}` : `⏳ Aprobar SPEI — ${order.orderNumber}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const fmtMx = (cents: number) =>
      `$${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${order.currency}`

    const itemsRows = h.items
      .map(
        i => `
      <tr>
        <td style="padding: 8px 0; font-size: 14px;">${i.productName}</td>
        <td style="padding: 8px 0; font-size: 14px; text-align: right;">${i.quantity} u.</td>
      </tr>`,
      )
      .join('')

    // Try to fetch the proof file and attach. If too large (>5MB), fall back to URL only.
    let attachments: EmailAttachment[] | undefined
    try {
      const res = await fetch(proofUrl)
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        const MAX_ATTACH = 5 * 1024 * 1024
        if (buf.byteLength <= MAX_ATTACH) {
          const ext =
            proofMimeType === 'application/pdf'
              ? 'pdf'
              : proofMimeType === 'image/png'
                ? 'png'
                : proofMimeType === 'image/webp'
                  ? 'webp'
                  : 'jpg'
          attachments = [{ filename: `comprobante-${order.orderNumber}.${ext}`, content: buf, contentType: proofMimeType }]
        } else {
          logger.warn('SPEI proof too large for attachment, falling back to link only', {
            orderId: order.id,
            size: buf.byteLength,
          })
        }
      }
    } catch (err) {
      logger.warn('Could not fetch SPEI proof for attachment', {
        orderId: order.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 26px; font-weight: 400;">${isResubmit ? 'Comprobante re-subido' : 'Comprobante SPEI recibido'}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">${h.order.orderNumber} · ${h.order.contactName} · ${fmtMx(order.totalCents)}</p>
    </div>
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0;"><strong>Acción requerida:</strong> Verifica en el banco que llegó el SPEI por ${fmtMx(order.totalCents)} con concepto <strong>${h.order.orderNumber}</strong>, después aprueba o rechaza.</p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Productos</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">${itemsRows}</table>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Comprobante</h3>
      <p style="font-size: 14px; margin: 0;">
        ${attachments ? 'Adjunto en este correo' : 'No se pudo adjuntar (demasiado grande o no disponible)'}.
      </p>
      <p style="font-size: 13px; margin: 8px 0 0 0;">
        <a href="${h.proofUrl}" style="color: #1a73e8; text-decoration: none;">Ver comprobante online →</a>
      </p>
    </div>
    <div style="text-align: center; margin-bottom: 24px;">
      <a href="${h.approveUrl}" style="display: inline-block; background: #059669; color: #fff; padding: 14px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 15px; margin-right: 12px;">✅ Aprobar pedido</a>
      <a href="${h.rejectUrl}" style="display: inline-block; background: #dc2626; color: #fff; padding: 14px 24px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 15px;">❌ Rechazar pago</a>
    </div>
    <div style="text-align: center; margin-bottom: 32px;">
      <a href="${h.adminUiUrl}" style="font-size: 13px; color: #666; text-decoration: none;">Abrir el pedido en el SUPERADMIN (con tu sesión) →</a>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Los botones sirven 7 días. Después, apruébalo o recházalo desde el pedido en el SUPERADMIN.</p>
    </div>
  </div>
</body></html>`

    const text =
      `${subject}\n\n` +
      `Cliente: ${order.contactName} <${order.contactEmail}>\n` +
      `Monto: ${fmtMx(order.totalCents)}\n` +
      `Concepto SPEI: ${order.orderNumber}\n\n` +
      `Comprobante: ${proofUrl}\n\n` +
      `Aprobar: ${approveUrl}\n` +
      `Rechazar: ${rejectUrl}\n` +
      `Admin UI: ${adminUiUrl}\n`

    return this.sendEmail({
      to: adminEmail,
      subject,
      html,
      text,
      attachments,
    })
  }

  /**
   * SPEI Email #3: SPEI proof rejected — sent to the customer with a reason and a link
   * back to the order detail page so they can re-upload.
   */
  async sendTerminalOrderSpeiRejected(data: SpeiRejectedEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const { order, reason, orderDetailUrl } = data
    const subject = `Necesitamos verificar tu pago ${order.orderNumber}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 26px; font-weight: 400;">Necesitamos verificar tu pago</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Pedido ${h.order.orderNumber}</p>
    </div>
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0 0 8px 0;"><strong>No pudimos confirmar tu pago.</strong></p>
      <p style="font-size: 14px; color: #92400e; margin: 0;">Motivo: ${escapeHtml(reason)}</p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <p style="margin: 0 0 12px 0; font-size: 14px;">Por favor verifica los datos del comprobante (monto exacto, concepto = <strong>${h.order.orderNumber}</strong>) y vuelve a subirlo desde tu dashboard.</p>
    </div>
    <div style="text-align: center; margin-bottom: 32px;">
      <a href="${h.orderDetailUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">Volver a subir comprobante</a>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Si tienes dudas, escríbenos a sales@avoqado.io.</p>
    </div>
  </div>
</body></html>`

    const text =
      `Necesitamos verificar tu pago ${order.orderNumber}\n\n` +
      `Motivo: ${reason}\n\n` +
      `Vuelve a subir el comprobante: ${orderDetailUrl}\n\nAvoqado`

    return this.sendEmail({ to: order.contactEmail, subject, html, text })
  }

  async sendTerminalOrderSpeiReminder(data: SpeiReminderEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const { order, daysSinceCreation, daysRemaining, orderDetailUrl, speiRecipient } = data
    const subject = `Recordatorio: pago pendiente ${order.orderNumber}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const fmtMx = (cents: number) =>
      `$${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${order.currency}`

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 26px; font-weight: 400;">Recordatorio de pago</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Pedido ${h.order.orderNumber} · creado hace ${daysSinceCreation} día${daysSinceCreation === 1 ? '' : 's'}</p>
    </div>
    <div style="background: #fef3c7; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
      <p style="font-size: 14px; color: #92400e; margin: 0;">
        Aún no recibimos tu comprobante SPEI. Tu pedido expira en <strong>${daysRemaining} día${daysRemaining === 1 ? '' : 's'}</strong>.
      </p>
    </div>
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600;">Datos para tu transferencia</h3>
      <p style="font-size: 14px; margin: 0;">
        Beneficiario: <strong>${h.speiRecipient.beneficiary}</strong><br>
        CLABE: <strong style="font-family: monospace;">${h.speiRecipient.clabe}</strong><br>
        Banco: ${h.speiRecipient.bank}<br>
        Monto: <strong>${fmtMx(order.totalCents)}</strong><br>
        Concepto: <strong style="font-family: monospace;">${h.order.orderNumber}</strong>
      </p>
    </div>
    <div style="text-align: center; margin-bottom: 32px;">
      <a href="${h.orderDetailUrl}" style="display: inline-block; background: #000; color: #fff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: 600; font-size: 16px;">Subir comprobante</a>
    </div>
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <p style="margin: 0; font-size: 14px; color: #666;">Avoqado</p>
    </div>
  </div>
</body></html>`

    const text =
      `Recordatorio — ${order.orderNumber}\n\n` +
      `Aún no recibimos tu comprobante SPEI. Tu pedido expira en ${daysRemaining} días.\n\n` +
      `Beneficiario: ${speiRecipient.beneficiary}\n` +
      `CLABE: ${speiRecipient.clabe}\n` +
      `Monto: ${fmtMx(order.totalCents)}\n` +
      `Concepto: ${order.orderNumber}\n\n` +
      `Sube tu comprobante en: ${orderDetailUrl}\n\nAvoqado`

    return this.sendEmail({ to: order.contactEmail, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Send TPV feedback email (bug report or feature suggestion)
   * Sent to hola@avoqado.io with device info and venue context
   */
  async sendTpvFeedbackEmail(data: TpvFeedbackEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const feedbackTypeLabel = data.feedbackType === 'bug' ? 'Reporte de Bug' : 'Sugerencia de Funcion'
    const subject = data.feedbackType === 'bug' ? `Reporte de bug - ${data.venueSlug}` : `Sugerencia - ${data.venueSlug}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${feedbackTypeLabel} - ${h.venueSlug}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${feedbackTypeLabel}</h1>
      <p style="margin: 0; font-size: 16px; color: #666;">Desde TPV: ${h.venueSlug}</p>
    </div>

    <!-- Message Box -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Mensaje del Usuario:</h3>
      <div style="font-size: 14px; color: #000; white-space: pre-wrap; word-wrap: break-word;">${h.message}</div>
    </div>

    <!-- Device Info -->
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 16px; font-weight: 600; color: #000;">Informacion del Dispositivo</h3>
      <table cellpadding="0" cellspacing="0" style="width: 100%;">
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666; width: 140px;">Sucursal</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000;"><strong>${h.venueSlug}</strong></td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">App Version</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000;">${h.appVersion}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Build</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000;">${h.buildVersion}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Android</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000;">${h.androidVersion}</td>
        </tr>
        <tr>
          <td style="padding: 8px 0; font-size: 14px; color: #666;">Device</td>
          <td style="padding: 8px 0; font-size: 14px; color: #000;">${h.deviceManufacturer} ${h.deviceModel}</td>
        </tr>
      </table>
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 0;">
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0; font-size: 14px; color: #666;">
        Este email fue enviado automáticamente desde Avoqado TPV
      </p>
      <p style="margin: 8px 0 0 0; font-size: 14px; color: #666;">
        Para responder al usuario, contacta directamente a la sucursal: ${h.venueSlug}
      </p>
    </div>

  </div>
</body>
</html>
    `

    return this.sendEmail({
      to: 'hola@avoqado.io',
      subject,
      html,
    })
  }

  /**
   * Send daily sales summary email (similar to Square's daily digest)
   */
  async sendSalesSummaryEmail(
    email: string,
    data: {
      venueId: string
      venueName: string
      venueTimezone: string
      venueCurrency: string
      reportDate: Date
      businessHoursStart: string
      businessHoursEnd: string
      dashboardUrl: string
      metrics: {
        grossSales: number
        items: number
        serviceCosts: number
        discounts: number
        refunds: number
        netSales: number
        deferredSales: number
        taxes: number
        tips: number
        platformFees: number
        staffCommissions: number
        commissions: number
        totalCollected: number
        netProfit: number
        transactionCount: number
        /** Ventas de `netSales`: «Pedido promedio» divide entre éstas, no entre los cobros (hz:57ef22f9:D5). */
        orderCount?: number | null
        /** D6 (aditivo): cuentas abiertas o pagadas a medias — lo que deben sin propina. NO es venta. */
        unpaidSales?: number | null
        unpaidOrders?: number | null
        /** D1 (aditivo): comisiones de terceros (Rappi, Uber Eats, tipos de pago), ya restadas de `totalCollected`. */
        tenderCommissions?: number
      }
      previousPeriod?: {
        netSales: number
        avgOrder: number
        transactionCount: number
      }
      categoryBreakdown: Array<{
        name: string
        /** null on a row that is not a category (free-amount sales, refunds): it has no items. */
        itemsSold: number | null
        netSales: number
      }>
      orderSources: Array<{
        source: string
        orders: number
        netSales: number
        avgOrder: number
      }>
      customers?: {
        total: number
        new: number
        returning: number
      }
      // Last week's metrics for weekly comparison column
      lastWeekMetrics?: {
        grossSales: number
        items: number
        serviceCosts: number
        discounts: number
        refunds: number
        netSales: number
        taxes: number
        tips: number
        totalCollected: number
        platformFees: number
        transactionCount: number
        orderCount?: number | null
      }
      /** D15: alguno de los resúmenes del correo no pudo leer los cobros QR legacy; sus totales pueden estar incompletos. */
      legacyUnavailable?: true
    },
    _weeklyChange: number = 0,
    {
      unsubscribeUrl,
      idempotencyKey,
      paraRevisar = { html: '', text: '' },
    }: { unsubscribeUrl?: string; idempotencyKey?: string; paraRevisar?: { html: string; text: string } } = {},
  ): Promise<boolean> {
    const currency = data.venueCurrency || 'MXN'

    // Format weekly change for a specific metric
    const weeklyChangeFor = (current: number, lastWeek: number | undefined): string => {
      if (lastWeek === undefined || lastWeek === 0) return 'n/a'
      const change = ((current - lastWeek) / lastWeek) * 100
      const sign = change >= 0 ? '+' : ''
      return `${sign}${change.toFixed(1)}%`
    }

    const weeklyColorFor = (current: number, lastWeek: number | undefined): string => {
      if (lastWeek === undefined || lastWeek === 0) return '#666'
      return current >= lastWeek ? '#22c55e' : '#ef4444'
    }

    const lw = data.lastWeekMetrics

    // Format currency
    const formatCurrency = (amount: number) => {
      return new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(amount)
    }

    // Format date in Spanish
    const reportDateFormatted = data.reportDate.toLocaleDateString('es-MX', {
      weekday: 'long',
      day: 'numeric',
      month: 'short',
      timeZone: data.venueTimezone,
    })

    const reportDateCapitalized = reportDateFormatted.charAt(0).toUpperCase() + reportDateFormatted.slice(1)

    // D20: the venue's zone the way the time-zone database names it in Mexican Spanish («hora de Tijuana», «hora de Cancún»).
    // The text body used to say «CST» by hand, false outside the central zone.
    const venueZoneLabel =
      new Intl.DateTimeFormat('es-MX', { timeZone: data.venueTimezone, timeZoneName: 'shortGeneric' })
        .formatToParts(data.reportDate)
        .find(p => p.type === 'timeZoneName')?.value ?? data.venueTimezone
    const businessHours = data.businessHoursStart && data.businessHoursEnd ? ` ${data.businessHoursStart} - ${data.businessHoursEnd}` : ''

    // Calculate average order
    const porVenta = (m: { netSales: number; orderCount?: number | null }) => (m.orderCount ? m.netSales / m.orderCount : 0)
    const avgOrder = porVenta(data.metrics)

    // Weekly average order for comparison
    const lastWeekAvgOrder = lw ? porVenta(lw) : 0

    const subject = `${reportDateCapitalized} - Resumen de ventas - ${data.venueName}`

    // Logo URL (hosted on avoqado.io)
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    // D15: alguno de los resúmenes del correo (hoy, ayer o la semana pasada) no pudo leer los cobros QR legacy. Va en los DOS
    // cuerpos, antes de las cifras: el de texto es el que lee un cliente de correo sin HTML (Codex r2 #1: sólo estaba en el HTML).
    const avisoCobrosQr = data.legacyUnavailable
      ? {
          queFallo: 'No pudimos leer todos los cobros del sistema anterior de QR.',
          queHacer: 'Los totales y las comparaciones de este correo pueden estar incompletos: revísalos en el panel.',
        }
      : null

    // Las dos cifras de arriba: juntas donde caben y una debajo de la otra en un teléfono. Gmail respeta esto, pero no `flex-wrap`. Van
    // pegadas (`</div><div`): un espacio entre las dos ya no las deja caber juntas. Cada una trae su raya izquierda, y el recuadro no: así la
    // raya de en medio se vuelve su orilla cuando se acomodan una debajo de la otra.
    const bloque =
      'display: inline-block; width: 50%; min-width: 270px; box-sizing: border-box; vertical-align: top; padding: 24px; border-left: 1px solid #e0e0e0;'

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Resumen de ventas - ${escapeHtml(data.venueName)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title Section -->
    <div style="padding-bottom: 16px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">${reportDateCapitalized}, ${escapeHtml(data.venueName)}</h1>
      <p style="margin: 0 0 8px 0; font-size: 14px; color: #000;">
        ${reportDateFormatted}${businessHours} (${venueZoneLabel})
      </p>
      <p style="margin: 0 0 8px 0; font-size: 14px; color: #666;">
        Este informe solo considera los pedidos cerrados y las ventas realizadas durante el horario comercial.
      </p>
      <p style="margin: 0; font-size: 14px; color: #666;">
        Consulta el <a href="${data.dashboardUrl}/reports/sales-summary" style="color: #1a73e8; text-decoration: none;">informe de conciliación</a> para obtener más información sobre los pagos y las transferencias anteriores.
      </p>
      <p style="margin: 16px 0 0 0;">
        <a href="${data.dashboardUrl}" style="color: #1a73e8; text-decoration: none; font-size: 14px;">Abrir Dashboard</a>
      </p>
    </div>${paraRevisar.html}
    ${
      avisoCobrosQr
        ? `
    <!-- Aviso: totales incompletos (puente QR legacy) -->
    <div style="border: 1px solid #f59e0b; border-radius: 8px; background-color: #fffbeb; padding: 16px; margin: 8px 0 0 0;">
      <p style="margin: 0; font-size: 14px; color: #000;">
        <strong>${avisoCobrosQr.queFallo}</strong>
        ${avisoCobrosQr.queHacer}
      </p>
    </div>`
        : ''
    }

    <!-- Key Metrics Box -->
    <div style="border: 1px solid #e0e0e0; border-left: 0; border-radius: 8px; margin: 24px 0; overflow: hidden;">
      <div style="${bloque}">
        <div style="font-size: 14px; color: #666; margin-bottom: 8px;">Ventas netas</div>
        <div style="font-size: 36px; font-weight: 400; color: #000; margin-bottom: 4px;">${formatCurrency(data.metrics.netSales)}</div>
        <div style="font-size: 14px; color: ${weeklyColorFor(data.metrics.netSales, lw?.netSales)};">${weeklyChangeFor(data.metrics.netSales, lw?.netSales)} vs el mismo día de la semana pasada</div>
      </div><div style="${bloque}">
        <div style="font-size: 14px; color: #666; margin-bottom: 8px;">Pedido promedio</div>
        <div style="font-size: 36px; font-weight: 400; color: #000; margin-bottom: 4px;">${formatCurrency(avgOrder)}</div>
        <div style="font-size: 14px; color: ${weeklyColorFor(avgOrder, lastWeekAvgOrder)};">${weeklyChangeFor(avgOrder, lastWeekAvgOrder)} vs el mismo día de la semana pasada</div>
      </div>
    </div>

    <!-- Sales Section -->
    <div style="margin: 32px 0;">
      <table cellpadding="0" cellspacing="0" style="width: 100%; margin-bottom: 16px;">
        <tr>
          <td><h2 style="margin: 0; font-size: 24px; font-weight: 400; color: #000;">Ventas<sup style="font-size: 12px;">1</sup></h2></td>
          <td style="text-align: right;">
            <a href="${data.dashboardUrl}/reports/sales-summary" style="color: #1a73e8; text-decoration: none; font-size: 14px;">Mostrar más &rarr;</a>
          </td>
        </tr>
      </table>

      <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
        <tr style="border-bottom: 1px solid #e0e0e0;">
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000;">Descripción</td>
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Monto</td>
          <td style="padding: 12px 0 12px 12px; font-size: 14px; font-weight: 600; color: #000; text-align: right;">vs el mismo día de la semana pasada</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; font-weight: 600; color: #000;">Ventas brutas</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.grossSales)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.grossSales, lw?.grossSales)}; text-align: right;">${weeklyChangeFor(data.metrics.grossSales, lw?.grossSales)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0 16px 24px; font-size: 15px; color: #000;">Ventas de productos</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.items)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.items, lw?.items)}; text-align: right;">${weeklyChangeFor(data.metrics.items, lw?.items)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0 16px 24px; font-size: 15px; color: #000;">Cobro por servicio</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.serviceCosts)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.serviceCosts, lw?.serviceCosts)}; text-align: right;">${weeklyChangeFor(data.metrics.serviceCosts, lw?.serviceCosts)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">Reembolsos</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.refunds)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.refunds, lw?.refunds)}; text-align: right;">${weeklyChangeFor(data.metrics.refunds, lw?.refunds)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">Descuentos y cortesías</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.discounts)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.discounts, lw?.discounts)}; text-align: right;">${weeklyChangeFor(data.metrics.discounts, lw?.discounts)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #e0e0e0;">
          <td style="padding: 16px 0; font-size: 15px; font-weight: 600; color: #000;">Ventas netas</td>
          <td style="padding: 16px 0; font-size: 15px; font-weight: 600; color: #000; text-align: right;">${formatCurrency(data.metrics.netSales)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.netSales, lw?.netSales)}; text-align: right;">${weeklyChangeFor(data.metrics.netSales, lw?.netSales)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">Impuestos</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.taxes)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.taxes, lw?.taxes)}; text-align: right;">${weeklyChangeFor(data.metrics.taxes, lw?.taxes)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">Propinas</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.tips)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.tips, lw?.tips)}; text-align: right;">${weeklyChangeFor(data.metrics.tips, lw?.tips)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #e0e0e0;">
          <td style="padding: 16px 0; font-size: 15px; font-weight: 600; color: #000;">Total en ventas</td>
          <td style="padding: 16px 0; font-size: 15px; font-weight: 600; color: #000; text-align: right;">${formatCurrency(data.metrics.totalCollected)}</td>
          <td style="padding: 16px 0 16px 12px; font-size: 14px; color: ${weeklyColorFor(data.metrics.totalCollected, lw?.totalCollected)}; text-align: right;">${weeklyChangeFor(data.metrics.totalCollected, lw?.totalCollected)}</td>
        </tr>
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">
            <a href="${data.dashboardUrl}/settings/billing" style="color: #1a73e8; text-decoration: none;">Comisiones<sup style="font-size: 10px;">2</sup> &rarr;</a>
          </td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.platformFees)}</td>
          <td style="padding: 16px 0; font-size: 14px; color: #666; text-align: right;"></td>
        </tr>${
          // D1 (21-nov-2026): la comisión de Rappi/Uber/tipos de pago ya está restada del «Total en ventas»; aquí se dice cuánta fue.
          (data.metrics.tenderCommissions ?? 0) !== 0
            ? `
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">Comisiones de terceros (Rappi, Uber Eats, formas de pago)</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.tenderCommissions ?? 0)}</td>
          <td style="padding: 16px 0; font-size: 14px; color: #666; text-align: right;"></td>
        </tr>`
            : ''
        }${
          // D6 (21-nov-2026, base de caja): las cuentas abiertas no son venta; se dice cuánto falta cobrar y de cuántas.
          (data.metrics.unpaidSales ?? 0) > 0
            ? `
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">Sin cobrar (${data.metrics.unpaidOrders ?? 0} ${(data.metrics.unpaidOrders ?? 0) === 1 ? 'cuenta abierta' : 'cuentas abiertas'}, no es venta)</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(data.metrics.unpaidSales ?? 0)}</td>
          <td style="padding: 16px 0; font-size: 14px; color: #666; text-align: right;"></td>
        </tr>`
            : ''
        }
      </table>
    </div>

    <!-- Category Breakdown -->
    ${
      data.categoryBreakdown.length > 0
        ? `
    <div style="margin: 32px 0;">
      <h2 style="margin: 0 0 16px 0; font-size: 24px; font-weight: 400; color: #000;">Desglose de ventas</h2>

      <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
        <tr style="border-bottom: 1px solid #e0e0e0;">
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000;">Categoría</td>
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Productos vendidos</td>
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Ventas netas</td>
        </tr>
        ${data.categoryBreakdown
          .map(
            cat => `
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">${escapeHtml(cat.name)}</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${cat.itemsSold ?? '—'}</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(cat.netSales)}</td>
        </tr>
        `,
          )
          .join('')}
      </table>
    </div>
    `
        : ''
    }

    <!-- Order Sources -->
    ${
      data.orderSources.length > 0
        ? `
    <div style="margin: 32px 0;">
      <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
        <tr style="border-bottom: 1px solid #e0e0e0;">
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000;">Origen del pedido</td>
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Pedidos</td>
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Ventas netas</td>
          <td style="padding: 12px 0; font-size: 14px; font-weight: 600; color: #000; text-align: right;">Pedido promedio</td>
        </tr>
        ${data.orderSources
          .map(
            src => `
        <tr style="border-bottom: 1px solid #f0f0f0;">
          <td style="padding: 16px 0; font-size: 15px; color: #000;">${escapeHtml(src.source)}</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${src.orders}</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(src.netSales)}</td>
          <td style="padding: 16px 0; font-size: 15px; color: #000; text-align: right;">${formatCurrency(src.avgOrder)}</td>
        </tr>
        `,
          )
          .join('')}
      </table>
    </div>
    `
        : ''
    }

    <!-- Separator -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0;">

    <!-- Footer -->
    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 14px; color: #000;">
        Servicios Tecnologicos Avo S.A. de C.V.<br>
        Ciudad de México, México
      </p>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #666;">
        <sup>1</sup>Cuentas ya cobradas. No incluye las que todavía deben algo. Los reembolsos van sin la propina: ésa se resta en «Propinas».
      </p>
      <p style="margin: 0 0 24px 0; font-size: 12px; color: #666;">
        <sup>2</sup>Incluye tarifas de procesamiento de Avoqado y tarifas de cualquier tercero (p.ej. tarifas de envío)
      </p>
      <p style="margin: 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
      <p style="margin: 8px 0 0 0; font-size: 14px;">
        <a href="${data.dashboardUrl}/notifications/preferences" style="color: #000; text-decoration: none; font-weight: 600;">Administrar preferencias de notificaciones</a>
      </p>${
        unsubscribeUrl
          ? `
      <p style="margin: 8px 0 0 0; font-size: 14px;">
        <a href="${unsubscribeUrl}" style="color: #000; text-decoration: none; font-weight: 600;">Ya no quiero este correo</a>
      </p>`
          : ''
      }
    </div>

  </div>
</body>
</html>
    `

    const text = `
Resumen de ventas - ${data.venueName}
${reportDateCapitalized}
${reportDateFormatted}${businessHours} (${venueZoneLabel})
${paraRevisar.text && `\n${paraRevisar.text}\n`}${avisoCobrosQr ? `\nAVISO: ${avisoCobrosQr.queFallo} ${avisoCobrosQr.queHacer}\n` : ''}
METRICAS CLAVE
--------------
Ventas netas: ${formatCurrency(data.metrics.netSales)}
Pedido promedio: ${formatCurrency(avgOrder)}
Transacciones: ${data.metrics.transactionCount}

DESGLOSE DE VENTAS
------------------
Ventas brutas: ${formatCurrency(data.metrics.grossSales)}
Descuentos: ${formatCurrency(data.metrics.discounts)}
Reembolsos: ${formatCurrency(data.metrics.refunds)}
Ventas netas: ${formatCurrency(data.metrics.netSales)}
Impuestos: ${formatCurrency(data.metrics.taxes)}
Propinas: ${formatCurrency(data.metrics.tips)}
Total: ${formatCurrency(data.metrics.totalCollected)}
Comisiones: ${formatCurrency(data.metrics.platformFees)}${
      (data.metrics.tenderCommissions ?? 0) !== 0
        ? `\nComisiones de terceros (Rappi, Uber Eats, formas de pago): ${formatCurrency(data.metrics.tenderCommissions ?? 0)}`
        : ''
    }${
      (data.metrics.unpaidSales ?? 0) > 0
        ? `\nSin cobrar (${data.metrics.unpaidOrders ?? 0} ${(data.metrics.unpaidOrders ?? 0) === 1 ? 'cuenta abierta' : 'cuentas abiertas'}, no es venta): ${formatCurrency(data.metrics.unpaidSales ?? 0)}`
        : ''
    }

Ver mas detalles en: ${data.dashboardUrl}

---
Servicios Tecnologicos Avo S.A. de C.V.${unsubscribeUrl ? `\nYa no quiero este correo: ${unsubscribeUrl}` : ''}
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
      headers: encabezadosDeBaja(unsubscribeUrl ? { url: unsubscribeUrl } : undefined),
      idempotencyKey,
      logSeguro: true,
    })
  }

  renderConfirmedPurchaseOrder(data: {
    orderNumber: string
    venueName: string
    supplierName: string
    to: string
    shippingAddress: string
    items: Array<{ name: string; quantity: string; unit: string; unitPrice: string; total: string }>
    subtotal: string
    tax: string
    total: string
  }) {
    const subject = `Orden de compra ${data.orderNumber}`
    const lines = data.items.map(i => `${i.name} · ${i.quantity} ${i.unit} · $${conMiles(i.unitPrice)} por unidad · $${conMiles(i.total)}`)
    const details = [
      `De: ${data.venueName}`,
      `Para: ${data.supplierName}`,
      `Entregar en: ${data.shippingAddress}`,
      ...lines,
      `Subtotal: $${conMiles(data.subtotal)} MXN`,
      `IVA: $${conMiles(data.tax)} MXN`,
      `Total: $${conMiles(data.total)} MXN`,
    ]
    const logo = 'https://avoqado.io/isotipo.svg'
    const legal = 'Servicios Tecnologicos Avo S.A. de C.V.'
    const html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>
      <body style="background-color:#ffffff;color:#000000;font-family:Arial,sans-serif">
      <div style="max-width:600px;margin:auto;padding:32px 24px">
      <img src="${logo}" width="32" height="32" alt="Avoqado">
      <h1 style="font-size:28px;font-weight:400">${escapeHtml(subject)}</h1>
      <table style="width:100%;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
      ${details.map(line => `<tr><td style="padding:12px 16px;border-bottom:1px solid #e5e7eb">${escapeHtml(line)}</td></tr>`).join('')}
      </table>
      <p><img src="${logo}" width="24" height="24" alt="Avoqado"></p>
      <p style="font-size:12px;color:#666">${legal} · <a href="https://avoqado.io/privacy">Privacidad</a></p>
      </div></body></html>`
    return {
      from: process.env.EMAIL_FROM || FROM_EMAIL,
      to: data.to,
      subject,
      html,
      text: [subject, ...details, legal, 'https://avoqado.io/privacy'].join('\n'),
    }
  }

  /**
   * Send low stock digest email (similar to Square's "Alertas de bajas existencias")
   */
  async sendLowStockDigestEmail(
    email: string,
    data: {
      venueName: string
      items: Array<{
        name: string
        category: string | null
        currentStock: number
        reorderPoint: number
        unit: string
        isOutOfStock: boolean
      }>
      pending?: {
        count: number
        url: string
        /** `total` null: quien lo recibe no ve costos. */
        orders: Array<{ url: string; orderNumber: string; total: string | null; overdue: boolean; items: string[]; moreItems: number }>
      }
      dashboardUrl: string
      preferencesUrl: string
      // Login-free one-click unsubscribe URL (token-based). Optional so callers
      // that haven't wired it yet still compile; when present it powers the
      // footer link + the List-Unsubscribe headers.
      unsubscribeUrl?: string
    },
  ): Promise<boolean> {
    const now = new Date()
    const dateFormatted = now.toLocaleDateString('es-MX', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'America/Mexico_City',
    })
    const dateCapitalized = dateFormatted.charAt(0).toUpperCase() + dateFormatted.slice(1)

    const outOfStockCount = data.items.filter(i => i.isOutOfStock).length

    const subject = data.pending
      ? data.pending.count === 1
        ? 'Tienes 1 orden lista para enviar'
        : `Tienes ${data.pending.count} órdenes listas para enviar`
      : `Alertas de bajas existencias en ${data.venueName}`
    const cta = (url: string, label: string) =>
      `<a href="${escapeHtml(url)}" style="display:inline-block;background-color:#000000;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600;">${label}</a>`
    const pendingSections = data.pending
      ? [
          { label: 'Sigue pendiente desde ayer', orders: data.pending.orders.filter(order => order.overdue) },
          { label: 'Órdenes nuevas', orders: data.pending.orders.filter(order => !order.overdue) },
        ].filter(section => section.orders.length > 0)
      : []
    const orderLines = (order: NonNullable<typeof data.pending>['orders'][number]) => [
      order.orderNumber,
      ...order.items,
      ...(order.moreItems ? [`y ${order.moreItems} más`] : []),
      ...(order.total === null ? [] : [`$${order.total} MXN con IVA`]),
    ]
    const pendingHtml = pendingSections
      .map(
        section => `
      <h2 style="font-size:13px;font-weight:600;color:#666;letter-spacing:.5px;text-transform:uppercase">${escapeHtml(section.label)}</h2>
      <table style="width:100%;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
        ${section.orders.map(order => `<tr><td style="padding:12px 16px;border-bottom:1px solid #e5e7eb">${orderLines(order).map(escapeHtml).join('<br>')}<br>${cta(order.url, 'Revisar y enviar')}</td></tr>`).join('')}
      </table>`,
      )
      .join('')
    const pendingText = pendingSections
      .map(section =>
        [section.label, ...section.orders.map(order => `${orderLines(order).join(' · ')} — Revisar y enviar: ${order.url}`)].join('\n'),
      )
      .join('\n\n')
    const logoUrl = 'https://avoqado.io/isotipo.svg'

    // Build table rows
    const tableRows = data.items
      .map(item => {
        const statusLabel = item.isOutOfStock ? 'Sin stock' : 'Stock bajo'
        const statusColor = item.isOutOfStock ? '#dc2626' : '#f59e0b'
        const stockColor = item.isOutOfStock ? '#dc2626' : '#000'

        return `
          <tr>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb;">
              <div style="font-size: 14px; font-weight: 500; color: #000;">${escapeHtml(item.name)}</div>
              <div style="font-size: 12px; color: #666;">${escapeHtml(item.category || 'Sin categorizar')}</div>
            </td>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; text-align: right;">
              <span style="font-size: 14px; font-weight: 600; color: ${stockColor};">${item.currentStock}</span>
              <span style="font-size: 12px; color: #666;"> ${escapeHtml(item.unit)}</span>
            </td>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; text-align: right;">
              <span style="font-size: 14px; color: #666;">${item.reorderPoint}</span>
              <span style="font-size: 12px; color: #666;"> ${escapeHtml(item.unit)}</span>
            </td>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; text-align: center;">
              <span style="font-size: 13px; font-weight: 600; color: ${statusColor};">${statusLabel}</span>
            </td>
          </tr>`
      })
      .join('')

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title Section -->
    <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000; line-height: 1.2;">
      ${escapeHtml(subject)}
    </h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #666;">
      ${dateCapitalized}
    </p>

    ${pendingHtml}
    ${data.pending && data.pending.count > data.pending.orders.length ? `<p>${cta(data.pending.url, 'Ver órdenes de compra por enviar')}</p>` : ''}
    ${
      data.items.length > 0
        ? `
    <!-- Summary -->
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #000;">
      ${data.items.length} ${data.items.length === 1 ? 'ingrediente requiere' : 'ingredientes requieren'} tu atenci&oacute;n${outOfStockCount > 0 ? ` (${outOfStockCount} sin stock)` : ''}.
    </p>

    <!-- Items Table -->
    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
      <thead>
        <tr style="background-color: #f9fafb;">
          <th style="padding: 10px 16px; text-align: left; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">Producto</th>
          <th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">Disponible</th>
          <th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">M&iacute;nimo</th>
          <th style="padding: 10px 16px; text-align: center; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">Estado</th>
        </tr>
      </thead>
      <tbody>
        ${tableRows}
      </tbody>
    </table>

    <!-- CTA Button (black, per EMAIL_STANDARDS) -->
    <div style="margin: 32px 0; text-align: left;">
      <a href="${data.dashboardUrl}" style="display: inline-block; background-color: #000000; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Administrar inventario
      </a>
    </div>

    `
        : ''
    }

    <!-- Divider -->
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />

    <!-- Footer -->
    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        ${
          data.unsubscribeUrl
            ? `<a href="${data.unsubscribeUrl}" style="color: #666; text-decoration: underline;">Dejar de recibir estas alertas por correo</a> · `
            : ''
        }<a href="${data.preferencesUrl}" style="color: #666; text-decoration: underline;">Administra tus preferencias de notificaciones</a>
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `${subject}
${dateCapitalized}
${pendingText ? `\n${pendingText}\n\nVer órdenes de compra por enviar: ${data.pending?.url}\n` : ''}
${
  data.items.length
    ? `\n${data.items.length} ingrediente(s) requieren tu atención.\n
${data.items.map(i => `- ${i.name}: ${i.currentStock} ${i.unit} (mínimo: ${i.reorderPoint} ${i.unit}) - ${i.isOutOfStock ? 'SIN STOCK' : 'STOCK BAJO'}`).join('\n')}
Administrar inventario: ${data.dashboardUrl}`
    : ''
}
${data.unsubscribeUrl ? `\nDejar de recibir estas alertas por correo: ${data.unsubscribeUrl}\n` : ''}
---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
      // RFC 8058 one-click unsubscribe (required by Gmail/Yahoo for bulk mail).
      // Providers POST to the URL directly; the token authorizes it.
      ...(data.unsubscribeUrl && {
        headers: {
          'List-Unsubscribe': `<${data.unsubscribeUrl}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    })
  }

  /**
   * Conector Shopify (plan v2 B4): productos cuyo stock no cuadra entre Avoqado y Shopify y que el cuadre no supo
   * explicar. Plantilla canónica de `sendLowStockDigestEmail`; nombres escapados; html y text; uno por persona y día
   * (la llave de idempotencia lleva la fecha del negocio).
   */
  async sendShopifyPorRevisarEmail(
    email: string,
    data: {
      venueName: string
      total: number
      items: Array<{ name: string; avoqado: string; shopify: number; motivo: string }>
      dashboardUrl: string
      idempotencyKey?: string
    },
  ): Promise<boolean> {
    const esc = escapeHtmlForReferralEmail
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const subject = `Stock por revisar entre Avoqado y Shopify en ${data.venueName}`
    const fecha = new Date().toLocaleDateString('es-MX', {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'America/Mexico_City',
    })
    const fechaBonita = fecha.charAt(0).toUpperCase() + fecha.slice(1)
    const resto = Math.max(0, data.total - data.items.length)
    const resumen = `${data.total} ${data.total === 1 ? 'producto no cuadra' : 'productos no cuadran'} entre Avoqado y Shopify y no encontramos qu&eacute; venta lo explica.`
    const filas = data.items
      .map(
        i => `
          <tr>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb;">
              <div style="font-size: 14px; font-weight: 500; color: #000;">${esc(i.name)}</div>
              <div style="font-size: 12px; color: #666;">${esc(i.motivo)}</div>
            </td>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; text-align: right; font-size: 14px; color: #000;">${esc(i.avoqado)}</td>
            <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; text-align: right; font-size: 14px; color: #000;">${i.shopify}</td>
          </tr>`,
      )
      .join('')
    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000; line-height: 1.2;">
      Stock por revisar en ${esc(data.venueName)}
    </h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #666;">${fechaBonita}</p>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #000;">${resumen} Elige con un clic qu&eacute; n&uacute;mero es el bueno.</p>
    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">
      <thead>
        <tr style="background-color: #f9fafb;">
          <th style="padding: 10px 16px; text-align: left; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">Producto</th>
          <th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">Avoqado</th>
          <th style="padding: 10px 16px; text-align: right; font-size: 12px; font-weight: 600; color: #666; text-transform: uppercase; border-bottom: 2px solid #e5e7eb;">Shopify</th>
        </tr>
      </thead>
      <tbody>${filas}</tbody>
    </table>
    ${resto > 0 ? `<p style="margin: 12px 0 0 0; font-size: 13px; color: #666;">y ${resto} más en la página.</p>` : ''}
    <div style="margin: 32px 0; text-align: left;">
      <a href="${data.dashboardUrl}" style="display: inline-block; background-color: #000000; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Revisar en Avoqado
      </a>
    </div>
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />
    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
      <p style="margin: 0; font-size: 12px; color: #999;">Este correo sale una vez al día mientras haya algo por revisar.</p>
    </div>
  </div>
</body>
</html>`
    const text = `Stock por revisar en ${data.venueName}
${fechaBonita}

${data.total} producto(s) no cuadran entre Avoqado y Shopify y no encontramos que venta lo explica.

${data.items.map(i => `- ${i.name}: Avoqado ${i.avoqado}, Shopify ${i.shopify} (${i.motivo})`).join('\n')}
${resto > 0 ? `y ${resto} más en la página.\n` : ''}
Revisar en Avoqado: ${data.dashboardUrl}

---
Servicios Tecnologicos Avo S.A. de C.V.
Este correo sale una vez al día mientras haya algo por revisar.`
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Planes libres C4: la dueña tocó «Ya te pagué». Aviso interno al equipo que recibe los avisos del alta, con la liga a «Avisos de
   * pago» del SUPERADMIN. Plantilla canónica de `sendShopifyPorRevisarEmail`; html y text; la llave de idempotencia la arma quien
   * llama (una por comprobante y destinatario).
   */
  async sendAvisoDePagoEmail(
    email: string,
    data: {
      venueName: string
      folio: string
      /** Lo que la dueña dice que transfirió. */
      montoCents: number
      /** El importe de la cotización del intento; `null` si avisó sin instrucción. */
      importeEsperadoCents: number | null
      sinInstruccion: boolean
      /** `MENSAJE_CONFIRMAR_CON_TARJETA` si Stripe le cobra un plan; `null` si no. */
      avisoDeTarjeta: string | null
      url: string
      idempotencyKey: string
    },
  ): Promise<boolean> {
    const esc = escapeHtmlForReferralEmail
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const pesos = (cents: number) => `$${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    const subject = `Aviso de pago por transferencia de ${data.venueName}`
    const filas: [string, string][] = [
      ['Negocio', data.venueName],
      ['Folio', data.folio],
      ['Dice que transfirió', pesos(data.montoCents)],
      [
        'Importe a recibir',
        data.sinInstruccion || data.importeEsperadoCents === null
          ? 'Pagó sin instrucción: elige qué aplicar'
          : pesos(data.importeEsperadoCents),
      ],
      ...(data.avisoDeTarjeta ? [['Tarjeta', data.avisoDeTarjeta] as [string, string]] : []),
    ]
    const tabla = filas
      .map(
        ([k, v]) => `
        <tr>
          <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; width: 160px; font-size: 13px; color: #666;">${esc(k)}</td>
          <td style="padding: 12px 16px; border-bottom: 1px solid #e5e7eb; font-size: 14px; color: #000;">${esc(v)}</td>
        </tr>`,
      )
      .join('')
    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000; line-height: 1.2;">Aviso de pago de ${esc(data.venueName)}</h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #000;">El negocio tocó &laquo;Ya te pag&eacute;&raquo; y subió su comprobante. Rev&iacute;salo contra el banco antes de confirmarlo.</p>
    <h2 style="margin: 32px 0 12px; font-size: 13px; font-weight: 600; color: #666; text-transform: uppercase; letter-spacing: 0.5px;">El aviso</h2>
    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden;">${tabla}
    </table>
    <div style="margin: 32px 0; text-align: left;">
      <a href="${esc(data.url)}" style="display: inline-block; background-color: #000000; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Abrir en Avisos de pago
      </a>
    </div>
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />
    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
      <p style="margin: 0; font-size: 12px; color: #999;">Aviso interno para el equipo de Avoqado. <a href="https://avoqado.io/privacy" style="color: #999;">Aviso de privacidad</a></p>
    </div>
  </div>
</body>
</html>`
    const text = `Aviso de pago de ${data.venueName}

El negocio tocó «Ya te pagué» y subió su comprobante. Revísalo contra el banco antes de confirmarlo.

${filas.map(([k, v]) => `${k}: ${v}`).join('\n')}

Abrir en Avisos de pago: ${data.url}

---
Servicios Tecnologicos Avo S.A. de C.V.
Aviso interno para el equipo de Avoqado. Aviso de privacidad: https://avoqado.io/privacy`
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /** Planes libres C6: el SUPERADMIN confirmó la transferencia del plan. `pagadoHasta` ya viene en «4-ene» (Fallo #4: `finPagado`). */
  async sendPagoConfirmadoEmail(
    email: string,
    data: { venueName: string; planName: string; pagadoHasta: string; billingUrl: string; idempotencyKey: string },
  ): Promise<boolean> {
    const subject = 'Confirmamos tu pago'
    const linea = `Confirmamos tu pago. Tu plan ${data.planName} está pagado hasta el ${data.pagadoHasta}`
    const html = this.buildPlanEmailHtml({
      locale: 'es',
      title: subject,
      venueName: data.venueName,
      bodyHtml: `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${escapeHtml(linea)}</p>`,
      ctaLabel: 'Ver mi plan',
      ctaUrl: data.billingUrl,
    })
    const text = `${linea}

Ver mi plan: ${data.billingUrl}

---
Servicios Tecnologicos Avo S.A. de C.V.
Aviso de privacidad: https://avoqado.io/privacy`
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Planes libres D4: los avisos del plan («vence», «pasó a Gratis»). El texto y los botones los arma `avisosDelPlan.service.ts`; aquí
   * sólo la plantilla: el primer botón es el principal, el segundo el de borde y los demás, ligas debajo de ellos, en orden.
   */
  async sendAvisoDelPlanEmail(
    email: string,
    data: { venueName: string; subject: string; lineas: string[]; botones: { label: string; url: string }[]; idempotencyKey: string },
  ): Promise<boolean> {
    const [principal, segundo, ...demas] = data.botones
    const html = this.buildPlanEmailHtml({
      locale: 'es',
      title: data.subject,
      venueName: data.venueName,
      bodyHtml: data.lineas.map(l => `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${escapeHtml(l)}</p>`).join('\n'),
      ctaLabel: escapeHtml(principal.label),
      ctaUrl: escapeHtml(principal.url),
      ...(segundo && { secondaryCta: { label: escapeHtml(segundo.label), url: escapeHtml(segundo.url) } }),
      extraCtas: demas.map(b => ({ label: escapeHtml(b.label), url: escapeHtml(b.url) })),
    })
    const text = `${data.lineas.join('\n\n')}

${data.botones.map(b => `${b.label}: ${b.url}`).join('\n')}

---
Servicios Tecnologicos Avo S.A. de C.V.
Aviso de privacidad: https://avoqado.io/privacy`
    return this.sendEmail({ to: email, subject: data.subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /** Planes libres C6-2: el SUPERADMIN marcó «No llegó» el aviso de transferencia de la dueña. */
  async sendPagoNoLlegoEmail(email: string, data: { venueName: string; billingUrl: string; idempotencyKey: string }): Promise<boolean> {
    return this.enviarAvisoDeTransferencia(
      email,
      data,
      'No encontramos tu depósito',
      'No encontramos tu depósito. Si ya transferiste, escríbenos',
    )
  }

  /** Planes libres C6-2: las salidas del banco de Avoqado cubrieron toda la transferencia que se devolvía (sólo con evidencia). */
  async sendTransferenciaDevueltaEmail(
    email: string,
    data: { venueName: string; billingUrl: string; idempotencyKey: string },
  ): Promise<boolean> {
    return this.enviarAvisoDeTransferencia(
      email,
      data,
      'Te devolvimos tu transferencia',
      'Te devolvimos tu transferencia. Si tienes dudas, escríbenos',
    )
  }

  /** Una línea a la dueña sobre su transferencia, con «Ver mi plan» (la plantilla de `sendPagoConfirmadoEmail`). */
  private async enviarAvisoDeTransferencia(
    email: string,
    data: { venueName: string; billingUrl: string; idempotencyKey: string },
    subject: string,
    linea: string,
  ): Promise<boolean> {
    const html = this.buildPlanEmailHtml({
      locale: 'es',
      title: subject,
      venueName: data.venueName,
      bodyHtml: `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${escapeHtml(linea)}</p>`,
      ctaLabel: 'Ver mi plan',
      ctaUrl: data.billingUrl,
    })
    const text = `${linea}

Ver mi plan: ${data.billingUrl}

---
Servicios Tecnologicos Avo S.A. de C.V.
Aviso de privacidad: https://avoqado.io/privacy`
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Exportes en segundo plano: aviso de que el archivo quedó listo o de que no se pudo armar.
   * Plantilla canónica de `sendShopifyPorRevisarEmail`. EXENTO de baja: es un recibo de algo que la persona pidió con
   * «Exportar» (regla del founder del 28-oct), así que no lleva `List-Unsubscribe` ni liga a preferencias; el pie dice
   * por qué le llega. La liga abre el DASHBOARD (pide sesión), nunca descarga en público.
   */
  async sendExportResultEmail(email: string, data: ExportResultEmailData): Promise<boolean> {
    const esc = escapeHtmlForReferralEmail
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const ok = data.estado === 'READY'
    const subject = ok
      ? `${data.venueName}: tu archivo de ${data.titulo} está listo`
      : `${data.venueName}: no pudimos armar tu archivo de ${data.titulo}`
    const fmtFecha = data.expiresAt.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', timeZone: 'America/Mexico_City' })
    const filas = data.filas.toLocaleString('es-MX')
    const formato = data.formato === 'xlsx' ? 'Excel' : 'CSV'
    const h1 = ok ? 'Tu archivo est&aacute; listo' : 'No pudimos armar tu archivo'
    const parrafo = ok
      ? `Armamos tu archivo de <strong>${esc(data.titulo)}</strong> de <strong>${esc(data.venueName)}</strong>: ${filas} filas en ${formato}. Estar&aacute; disponible hasta el ${fmtFecha}.`
      : `Algo fall&oacute; al armar tu archivo de <strong>${esc(data.titulo)}</strong> de <strong>${esc(data.venueName)}</strong>. Puedes intentarlo otra vez desde el bot&oacute;n; si vuelve a fallar, escr&iacute;benos.`
    const boton = ok ? 'Descargar archivo' : 'Intentar otra vez'
    const nota = 'Por seguridad, el enlace te pide entrar a Avoqado antes de descargar.'
    const pie = 'Te llega porque pediste este archivo en Avoqado.'
    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000; line-height: 1.2;">${h1}</h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #000;">${parrafo}</p>
    <div style="margin: 32px 0 12px 0; text-align: left;">
      <a href="${esc(data.url)}" style="display: inline-block; background-color: #000000; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        ${boton}
      </a>
    </div>
    <p style="margin: 0 0 24px 0; font-size: 13px; color: #666;">${nota}</p>
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />
    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
      <p style="margin: 0; font-size: 12px; color: #999;">${pie} <a href="https://avoqado.io/privacy" style="color: #999;">Aviso de privacidad</a></p>
    </div>
  </div>
</body>
</html>`
    const cuerpo = ok
      ? `Tu archivo esta listo\n\nArmamos tu archivo de ${data.titulo} de ${data.venueName}: ${filas} filas en ${formato}. Estara disponible hasta el ${fmtFecha}.`
      : `No pudimos armar tu archivo\n\nAlgo fallo al armar tu archivo de ${data.titulo} de ${data.venueName}. Puedes intentarlo otra vez desde el boton; si vuelve a fallar, escribenos.`
    // Sin acentos ni ñ: se quita lo que no sea ASCII imprimible (incluido venueName).
    const text =
      `${cuerpo}\n\n${boton}:\n${data.url}\n\n${nota}\n\n---\nServicios Tecnologicos Avo S.A. de C.V.\n${pie}\nAviso de privacidad: https://avoqado.io/privacy`
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .replace(/[^\t\n\r -~]/g, '')
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Le manda al CLIENTE FINAL la liga de su tarjeta de sellos.
   *
   * 🔴 El lector NO es el negocio: aqui no se habla de planes, del dashboard ni de
   * suscripciones. El cliente tiene relacion con el café, no con Avoqado — por eso
   * el asunto nombra al negocio y nosotros solo aparecemos en el pie.
   *
   * Momento de envio: al ganar su PRIMER sello, no al darse de alta. Es lo que hace
   * Square ("after each transaction ... will only be sent if you provided an email
   * address"), y ademas evita mandarle una cartilla en 0/7 a alguien que todavia no
   * compro nada.
   */
  async sendWalletPassEmail(
    email: string,
    data: {
      venueName: string
      customerName: string
      /** La ruta publica del `.pkpass` (Apple Wallet). Va en su CTA Y en el texto plano. */
      applePassUrl: string
      /**
       * La ruta publica de la tarjeta de Google Wallet.
       *
       * 🔴 Un correo NO puede detectar el telefono de quien lo abre (se lee en
       * cualquier lado, y los clientes de correo no corren JavaScript) — a diferencia
       * de la pagina publica, aqui no se adivina: van DOS botones visibles, uno por
       * cartera. `null` cuando este servidor no tiene Google Wallet configurado; en
       * ese caso el correo sale como antes, solo con el boton de Apple.
       */
      googlePassUrl: string | null
      stampsEarned: number
      stampsRequired: number
      /** Lo que el negocio prometio. Puede venir vacio: no todos lo escriben. */
      rewardLabel: string
    },
  ): Promise<boolean> {
    const subject = `Tu tarjeta de ${data.venueName}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const saludo = data.customerName?.trim() ? `Hola ${data.customerName.trim()},` : 'Hola,'
    const faltan = Math.max(0, data.stampsRequired - data.stampsEarned)

    // El premio solo se menciona si el negocio lo escribio. Un "Tu premio: " vacio
    // se lee como un correo roto, y prometer algo sin nombre no convence a nadie.
    const premio = data.rewardLabel?.trim() ?? ''
    const lineaPremio = premio
      ? `<p style="margin: 0 0 24px 0; font-size: 14px; color: #000;">Al juntar ${data.stampsRequired}, te ganas: <strong>${escapeHtml(premio)}</strong>.</p>`
      : `<p style="margin: 0 0 24px 0; font-size: 14px; color: #000;">Al juntar ${data.stampsRequired} sellos, te ganas tu premio.</p>`
    const lineaPremioTexto = premio
      ? `Al juntar ${data.stampsRequired}, te ganas: ${premio}.`
      : `Al juntar ${data.stampsRequired} sellos, te ganas tu premio.`

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000; line-height: 1.2;">
      Ya tienes tu tarjeta de ${escapeHtml(data.venueName)}
    </h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #666;">
      ${escapeHtml(saludo)} gu&aacute;rdala en tu tel&eacute;fono y tus sellos se suman solos.
    </p>

    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; margin-bottom: 24px;">
      <tr>
        <td style="padding: 12px 16px; width: 160px; font-size: 13px; color: #666; border-bottom: 1px solid #e5e7eb;">Sellos</td>
        <td style="padding: 12px 16px; font-size: 14px; color: #000; border-bottom: 1px solid #e5e7eb;">${data.stampsEarned} de ${data.stampsRequired}</td>
      </tr>
      <tr>
        <td style="padding: 12px 16px; font-size: 13px; color: #666;">Te faltan</td>
        <td style="padding: 12px 16px; font-size: 14px; color: #000;">${faltan} ${faltan === 1 ? 'sello' : 'sellos'}</td>
      </tr>
    </table>

    ${lineaPremio}

    <div style="margin: 0 0 32px 0;">
      <div style="margin: 0 0 12px 0;">
        <a href="${data.applePassUrl}" style="display: inline-block; background-color:#000000; color: #ffffff; padding: 12px 24px; border-radius:6px; text-decoration: none; font-size: 14px; font-weight: 600;">
          Guardar en iPhone
        </a>
      </div>
      ${
        data.googlePassUrl
          ? `<div style="margin: 0;">
        <a href="${data.googlePassUrl}" style="display: inline-block; background-color:#000000; color: #ffffff; padding: 12px 24px; border-radius:6px; text-decoration: none; font-size: 14px; font-weight: 600;">
          Guardar en Android
        </a>
      </div>`
          : ''
      }
    </div>

    <div style="padding-top: 8px; border-top: 1px solid #e5e7eb;">
      <div style="margin: 16px 0;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Recibiste este correo porque ${escapeHtml(data.venueName)} te dio un sello en tu tarjeta.
      </p>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        <a href="https://avoqado.io/privacy" style="color: #666; text-decoration: underline;">Aviso de privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `Ya tienes tu tarjeta de ${data.venueName}

${saludo} guardala en tu telefono y tus sellos se suman solos.

Sellos: ${data.stampsEarned} de ${data.stampsRequired}
Te faltan: ${faltan} ${faltan === 1 ? 'sello' : 'sellos'}
${lineaPremioTexto}

Guardar en iPhone: ${data.applePassUrl}${data.googlePassUrl ? `\nGuardar en Android: ${data.googlePassUrl}` : ''}

---
Recibiste este correo porque ${data.venueName} te dio un sello en tu tarjeta.
Servicios Tecnologicos Avo S.A. de C.V.
Aviso de privacidad: https://avoqado.io/privacy`

    return this.sendEmail({ to: email, subject, html, text })
  }

  /**
   * Tarjetas de regalo 1b (S3, Q4): le lleva su tarjeta a quien la RECIBE. Mismo contenido que el WhatsApp: la liga de su
   * página y el folio, NUNCA el código (E8: el código sólo se ve en la página). El lector no es el negocio ni Avoqado: el
   * asunto nombra al negocio y nosotros sólo aparecemos en el pie (como `sendWalletPassEmail`).
   *
   * Devuelve el detalle (`sendEmailWithResult`): la entrega necesita el `resendId` (Q105, el rebote se cruza por él) y saber
   * si el fallo es transitorio. `idempotencyKey` la arma la entrega (`llaveDeCorreo`, Q46).
   */
  async sendGiftCardDeliveryEmail(
    email: string,
    d: { negocio: string; monto: string; deParteDe: string; para: string | null; folio: string; url: string },
    idempotencyKey: string,
  ): Promise<EmailSendResult> {
    const esc = escapeHtmlForReferralEmail
    const subject = `Tu tarjeta de regalo de ${d.negocio}`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const saludo = d.para ? `Hola ${d.para}:` : 'Hola:'
    // Dictamen legal § 6 (LFPDPPP art. 16 fr. II y 17): quien la recibe no dio sus datos; se le avisa en versión simplificada.
    const privacidad = `${d.negocio} usa tu nombre y tu correo sólo para entregarte esta tarjeta y avisarte de su saldo. Su aviso de privacidad y los términos están en la liga.`

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <h1 style="margin: 0 0 8px 0; font-size: 28px; font-weight: 400; color: #000; line-height: 1.2;">
      Recibiste una tarjeta de regalo de ${esc(d.negocio)}
    </h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #666;">
      ${esc(saludo)} toca &laquo;Ver mi tarjeta&raquo; para ver tu c&oacute;digo y tu saldo.
    </p>

    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; margin-bottom: 24px;">
      <tr>
        <td style="padding: 12px 16px; width: 160px; font-size: 13px; color: #666; border-bottom: 1px solid #e5e7eb;">Monto</td>
        <td style="padding: 12px 16px; font-size: 14px; color: #000; border-bottom: 1px solid #e5e7eb;">${esc(d.monto)}</td>
      </tr>
      <tr>
        <td style="padding: 12px 16px; width: 160px; font-size: 13px; color: #666; border-bottom: 1px solid #e5e7eb;">De parte de</td>
        <td style="padding: 12px 16px; font-size: 14px; color: #000; border-bottom: 1px solid #e5e7eb;">${esc(d.deParteDe)}</td>
      </tr>
      <tr>
        <td style="padding: 12px 16px; width: 160px; font-size: 13px; color: #666;">Folio</td>
        <td style="padding: 12px 16px; font-size: 14px; color: #000;">${esc(d.folio)}</td>
      </tr>
    </table>

    <div style="margin: 0 0 32px 0;">
      <a href="${esc(d.url)}" style="display: inline-block; background-color:#000000; color: #ffffff; padding: 12px 24px; border-radius:6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Ver mi tarjeta
      </a>
    </div>

    <p style="margin: 0 0 24px 0; font-size: 13px; color: #666;">
      ${esc(privacidad)}
    </p>

    <div style="padding-top: 8px; border-top: 1px solid #e5e7eb;">
      <div style="margin: 16px 0;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Recibiste este correo porque ${esc(d.deParteDe)} te regal&oacute; una tarjeta de ${esc(d.negocio)}.
      </p>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        <a href="https://avoqado.io/privacy" style="color: #666; text-decoration: underline;">Aviso de privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `Recibiste una tarjeta de regalo de ${d.negocio}

${saludo} abre la liga para ver tu código y tu saldo.

Monto: ${d.monto}
De parte de: ${d.deParteDe}
Folio: ${d.folio}

Ver mi tarjeta: ${d.url}

${privacidad}

---
Recibiste este correo porque ${d.deParteDe} te regaló una tarjeta de ${d.negocio}.
Servicios Tecnologicos Avo S.A. de C.V.
Aviso de privacidad: https://avoqado.io/privacy`

    return this.sendEmailWithResult({ to: email, subject, html, text, idempotencyKey })
  }

  async sendReservationRescheduledEmail(email: string, data: ReservationRescheduledEmailData): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:6dab954e:D3); el texto plano usa `data`
    const subject = `Tu reservación en ${data.venueName} cambió de horario`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const serviceLine = data.serviceName ? `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${h.serviceName}</p>` : ''
    const customMessageBlock = data.customMessage
      ? `
    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Nota de ${h.venueName}</p>
      <p style="font-size: 15px; margin: 0; color: #000; white-space: pre-wrap;">${h.customMessage}</p>
    </div>`
      : ''

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Reservación reagendada</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">Cambio de horario</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">Reservación ${h.confirmationCode}</p>
    </div>

    <!-- Greeting -->
    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.customerName},</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">
        Tu reservación en <strong>${h.venueName}</strong> se cambió a un nuevo horario.
      </p>
      ${serviceLine}
    </div>

    ${customMessageBlock}

    <!-- Old vs New -->
    <table cellpadding="0" cellspacing="0" border="0" style="width: 100%; margin-bottom: 32px; border-collapse: collapse;">
      <tr>
        <td style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; vertical-align: top;">
          <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 6px 0; text-transform: uppercase; letter-spacing: 0.5px;">Original</p>
          <p style="font-size: 16px; color: #666; margin: 0; text-decoration: line-through;">${h.oldDateTime}</p>
        </td>
      </tr>
      <tr><td style="height: 12px;"></td></tr>
      <tr>
        <td style="padding: 16px 20px; background-color: #ecfdf5; border-radius: 8px; border-left: 4px solid #1f9d55; vertical-align: top;">
          <p style="font-size: 13px; font-weight: 600; color: #1f9d55; margin: 0 0 6px 0; text-transform: uppercase; letter-spacing: 0.5px;">Nuevo horario</p>
          <p style="font-size: 18px; font-weight: 600; color: #000; margin: 0;">${h.newDateTime}</p>
        </td>
      </tr>
    </table>

    ${
      data.manageUrl
        ? `<div style="margin: 0 0 32px 0;">
      <a href="${escapeHtml(data.manageUrl)}" style="display: inline-block; background-color: #000; color: #fff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Ver mi reservación
      </a>
    </div>`
        : ''
    }

    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      Si tienes preguntas, contacta directamente con ${h.venueName}.
    </p>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0 24px 0;">
    <div>
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 14px; color: #000;">
        Servicios Tecnologicos Avo S.A. de C.V.<br>
        Ciudad de Mexico, Mexico
      </p>
      <p style="margin: 0; font-size: 12px; color: #666;">
        Recibiste este correo porque tienes una reservación activa en ${h.venueName}.
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">Política de Privacidad</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

    const text = `
Hola ${data.customerName},

Tu reservacion en ${data.venueName} (${data.confirmationCode}) se cambio a un nuevo horario.

${data.serviceName ? `Servicio: ${data.serviceName}\n` : ''}${data.customMessage ? `Nota de ${data.venueName}:\n${data.customMessage}\n\n` : ''}Original: ${data.oldDateTime}
Nuevo horario: ${data.newDateTime}
${data.manageUrl ? `\nVer mi reservación: ${data.manageUrl}\n` : ''}
Si tienes preguntas, contacta directamente con ${data.venueName}.

Saludos,
Equipo de Avoqado
    `

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  async sendReservationConfirmedEmail(
    email: string,
    data: {
      customerName: string
      venueName: string
      venueSlug: string
      confirmationCode: string
      cancelSecret: string | null
      /** "Martes, 13 de mayo de 2026" */
      dateLong: string
      /** "12:45" */
      time: string
      /** Service names to show in the summary card (max 5).
       *  DEPRECATED for new callers — prefer `services` (richer, includes modifiers). */
      serviceNames?: string[]
      /** Services with optional picked modifiers. When provided, replaces
       *  serviceNames-only rendering and shows "Extras" sub-rows under each
       *  service (e.g. "Esmalte de color +$150"). */
      services?: Array<{
        name: string
        modifiers?: Array<{ name: string; quantity: number; price: number }>
      }>
      /** Charged via Stripe at booking time. */
      depositPaidMxn?: number | null
      /** Owed by the customer when they arrive (pay-at-venue policy). */
      owedAtVenueMxn?: number | null
      /** Currency code, defaults to MXN. */
      currency?: string
    },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:6dab954e:D3); el texto plano usa `data`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const bookingHost = process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'
    const manageUrl = data.cancelSecret
      ? `${bookingHost}/${data.venueSlug}?manage=${encodeURIComponent(data.cancelSecret)}`
      : `${bookingHost}/${data.venueSlug}`
    const currency = data.currency || 'MXN'
    const fmt = (n: number) => new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(n)
    const subject = `Reservación confirmada: ${data.venueName} – ${data.dateLong} ${data.time}`

    // Prefer the rich `services` shape (with modifiers); fall back to flat
    // serviceNames for legacy callers.
    const richServices =
      data.services && data.services.length > 0
        ? data.services.slice(0, 5)
        : data.serviceNames && data.serviceNames.length > 0
          ? data.serviceNames.slice(0, 5).map(name => ({ name, modifiers: [] as { name: string; quantity: number; price: number }[] }))
          : []
    const servicesBlock =
      richServices.length > 0
        ? `
    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">${richServices.length === 1 ? 'Servicio' : 'Servicios'}</p>
      ${richServices
        .map(svc => {
          const mods = (svc.modifiers ?? [])
            .map(m => {
              const qtyLabel = m.quantity > 1 ? ` × ${m.quantity}` : ''
              const lineTotal = m.price * m.quantity
              const priceLabel = lineTotal > 0 ? ` (${fmt(lineTotal)})` : ''
              return `<p style="font-size: 13px; color: #666; margin: 2px 0 0 12px;">• ${escapeHtml(m.name)}${qtyLabel}${priceLabel}</p>`
            })
            .join('')
          return `<div style="margin: 0 0 6px 0;"><p style="font-size: 15px; color: #000; margin: 0;">${escapeHtml(svc.name)}</p>${mods}</div>`
        })
        .join('')}
    </div>`
        : ''

    const depositRow =
      data.depositPaidMxn != null && data.depositPaidMxn > 0
        ? `<tr><td style="padding: 6px 0; font-size: 14px; color: #666;">Pagado hoy</td><td style="padding: 6px 0; font-size: 14px; color: #1f9d55; text-align: right; font-weight: 600;">${fmt(data.depositPaidMxn)}</td></tr>`
        : ''
    const owedRow =
      data.owedAtVenueMxn != null && data.owedAtVenueMxn > 0
        ? `<tr><td style="padding: 6px 0; font-size: 14px; color: #666;">A pagar en el lugar</td><td style="padding: 6px 0; font-size: 14px; color: #000; text-align: right; font-weight: 600;">${fmt(data.owedAtVenueMxn)}</td></tr>`
        : ''
    const paymentBlock =
      depositRow || owedRow
        ? `
    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
      ${depositRow}
      ${owedRow}
    </table>`
        : ''

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">¡Tu reservación está confirmada!</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">${h.venueName} · ${h.confirmationCode}</p>
    </div>

    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.customerName},</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Tu cita en <strong>${h.venueName}</strong> quedó agendada. Te esperamos.</p>
    </div>

    <div style="padding: 20px 24px; background-color: #ecfdf5; border-radius: 8px; border-left: 4px solid #1f9d55; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #1f9d55; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Tu cita</p>
      <p style="font-size: 20px; font-weight: 600; color: #000; margin: 0 0 4px 0;">${h.dateLong}</p>
      <p style="font-size: 20px; font-weight: 600; color: #000; margin: 0;">${h.time} hrs</p>
    </div>

    ${servicesBlock}

    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 6px 0; text-transform: uppercase; letter-spacing: 0.5px;">Código de confirmación</p>
      <p style="font-size: 18px; font-weight: 600; color: #000; margin: 0; font-family: 'SFMono-Regular', Menlo, Monaco, monospace;">${h.confirmationCode}</p>
    </div>

    ${paymentBlock}

    <div style="margin: 0 0 32px 0;">
      <a href="${escapeHtml(manageUrl)}" style="display: inline-block; background-color: #000; color: #fff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Ver mi reservación
      </a>
    </div>

    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      Te enviaremos un recordatorio antes de tu cita. Si necesitas cancelar o reagendar, hazlo desde el enlace de arriba o contacta directamente con ${h.venueName}.
    </p>

    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />

    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        Recibiste este correo porque hiciste una reservación en ${h.venueName}.
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `¡Tu reservación está confirmada!
${data.venueName} · ${data.confirmationCode}

Hola ${data.customerName},

Tu cita en ${data.venueName} quedó agendada:
${data.dateLong} a las ${data.time} hrs
${data.serviceNames && data.serviceNames.length ? `\n${data.serviceNames.length === 1 ? 'Servicio' : 'Servicios'}: ${data.serviceNames.join(', ')}\n` : ''}
Código de confirmación: ${data.confirmationCode}
${data.depositPaidMxn ? `\nPagado hoy: ${fmt(data.depositPaidMxn)}` : ''}${data.owedAtVenueMxn ? `\nA pagar en el lugar: ${fmt(data.owedAtVenueMxn)}` : ''}

Ver mi reservación: ${manageUrl}

Te enviaremos un recordatorio antes de tu cita.

---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({ to: email, subject, html, text })
  }

  async sendReservationCancelledEmail(
    email: string,
    data: {
      customerName: string
      venueName: string
      venueSlug: string
      confirmationCode: string
      /** "Martes, 13 de mayo de 2026" */
      dateLong: string
      /** "12:45" */
      time: string
      /** Optional reason from the cancel request body. */
      reason?: string | null
      /** Who triggered the cancellation — used to soften the copy. */
      cancelledBy?: 'CUSTOMER' | 'STAFF' | 'SYSTEM'
      /** Lo primero que se le dice, si pagó en línea (hz:0e9fdf20:D4). Sin él, lo de siempre según `cancelledBy`. */
      intro?: string
      /** «Reservar nuevo horario»; por defecto, la página de citas. Una clase cancelada manda la del estudio (hz:6ecaa6e1:D2). */
      bookAgainUrl?: string
    },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:6dab954e:D3); el texto plano usa `data`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const bookingHost = process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'
    const bookAgainUrl = data.bookAgainUrl ?? `${bookingHost}/${data.venueSlug}/appointments`
    const subject = `Reservación cancelada: ${data.venueName} – ${data.confirmationCode}`

    const intro =
      data.intro ??
      (data.cancelledBy === 'STAFF'
        ? `${data.venueName} canceló tu reservación.`
        : data.cancelledBy === 'SYSTEM'
          ? 'Tu reservación fue cancelada automáticamente.'
          : 'Tu reservación fue cancelada exitosamente.')

    const reasonBlock = data.reason
      ? `
    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Motivo</p>
      <p style="font-size: 15px; color: #000; margin: 0; white-space: pre-wrap;">${h.reason}</p>
    </div>`
      : ''

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">Reservación cancelada</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">${h.venueName} · ${h.confirmationCode}</p>
    </div>

    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.customerName},</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${escapeHtml(intro)}</p>
    </div>

    <div style="padding: 20px 24px; background-color: #fef2f2; border-radius: 8px; border-left: 4px solid #dc2626; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #dc2626; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Horario cancelado</p>
      <p style="font-size: 18px; font-weight: 600; color: #000; margin: 0 0 4px 0; text-decoration: line-through;">${h.dateLong}</p>
      <p style="font-size: 18px; font-weight: 600; color: #000; margin: 0; text-decoration: line-through;">${h.time} hrs</p>
    </div>

    ${reasonBlock}

    <div style="margin: 0 0 32px 0;">
      <a href="${escapeHtml(bookAgainUrl)}" style="display: inline-block; background-color: #000; color: #fff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Reservar nuevo horario
      </a>
    </div>

    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      Si esto fue un error o tienes preguntas, contacta directamente con ${h.venueName}.
    </p>

    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />

    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        Recibiste este correo porque tenías una reservación en ${h.venueName}.
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `Reservación cancelada
${data.venueName} · ${data.confirmationCode}

Hola ${data.customerName},

${intro}

Horario cancelado: ${data.dateLong} a las ${data.time} hrs
${data.reason ? `\nMotivo: ${data.reason}\n` : ''}
Reservar nuevo horario: ${bookAgainUrl}

Si esto fue un error o tienes preguntas, contacta directamente con ${data.venueName}.

---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({ to: email, subject, html, text })
  }

  /** hz:0e9fdf20:D4 · Qué decidió el negocio con lo que el CLIENTE pagó en línea, ya cancelada su cita o en «No asistió». */
  async sendDepositDecisionEmail(
    email: string,
    data: {
      customerName: string
      venueName: string
      confirmationCode: string
      /** «Tu depósito» o «Tu anticipo». */
      asunto: string
      mensaje: string
    },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado; el texto plano usa `data`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const subject = `${data.asunto}: ${data.venueName} – ${data.confirmationCode}`

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">${h.asunto}</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">${h.venueName} · ${h.confirmationCode}</p>
    </div>

    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.customerName},</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${h.mensaje}</p>
    </div>

    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      Si tienes preguntas, contacta directamente con ${h.venueName}.
    </p>

    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />

    <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
      Servicios Tecnologicos Avo S.A. de C.V.
    </p>
    <p style="margin: 0; font-size: 12px; color: #999;">
      Recibiste este correo porque tenías una reservación en ${h.venueName}.
    </p>

  </div>
</body>
</html>`

    const text = `${data.asunto}
${data.venueName} · ${data.confirmationCode}

Hola ${data.customerName},

${data.mensaje}

Si tienes preguntas, contacta directamente con ${data.venueName}.

---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({ to: email, subject, html, text })
  }

  async sendCreditPackPurchaseEmail(
    email: string,
    data: {
      customerName: string
      venueName: string
      venueSlug: string
      packName: string
      /** Pack items breakdown: ["5 sesiones de Iyashi", "5 clases de Lagree"]. */
      itemLines: string[]
      amountPaid: number
      currency?: string
      /** ISO date string for "Válido hasta DD/MM/YYYY". Null = no expiry. */
      validUntilIso: string | null
      /** hz:79185340:D6: sin fecha pero con días, la compra no ha empezado: sus días corren desde su primera clase. */
      daysFromFirstClass?: number | null
      /** hz:05efe1a4:D2: lo que se reserva con el paquete (`palabrasDelPaquete`); sin él no se sabe y se dicen las dos. */
      reserva?: 'clase' | 'cita' | 'clase o cita'
      /** Confirmation code for the purchase (CreditPackPurchase.id or similar). */
      purchaseRef: string
      /** Clave de Resend (`creditpack-receipt:<purchaseId>`): un solo recibo por compra aunque se intente dos veces. */
      idempotencyKey?: string
      /** La zona de la sucursal para la vigencia (kiosco r2 #23); sin ella, Ciudad de México, nunca la del proceso. */
      timeZone?: string
    },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:6034db65:D1); el texto plano usa `data`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const bookingHost = process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'
    const portalUrl = `${bookingHost}/${data.venueSlug}`
    const currency = data.currency || 'MXN'
    const fmt = (n: number) => new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(n)
    const subject = `Compra exitosa: ${data.packName} – ${data.venueName}`

    const validityText = data.validUntilIso
      ? (() => {
          const d = new Date(data.validUntilIso)
          return `Válido hasta ${d.toLocaleDateString('es-MX', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone: data.timeZone || 'America/Mexico_City',
          })}`
        })()
      : data.daysFromFirstClass
        ? `Empieza en tu primera ${data.reserva ?? 'clase o cita'} · ${data.daysFromFirstClass} ${data.daysFromFirstClass === 1 ? 'día' : 'días'}`
        : 'Sin fecha de vencimiento'

    const itemsHtml = h.itemLines.map(line => `<li style="font-size: 15px; color: #000; margin: 0 0 6px 0;">${line}</li>`).join('')

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">¡Compra exitosa!</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">${h.venueName} · ${h.purchaseRef}</p>
    </div>

    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.customerName},</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Gracias por tu compra en <strong>${h.venueName}</strong>. Tus créditos ya están disponibles para reservar.</p>
    </div>

    <div style="padding: 20px 24px; background-color: #ecfdf5; border-radius: 8px; border-left: 4px solid #1f9d55; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #1f9d55; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Paquete adquirido</p>
      <p style="font-size: 20px; font-weight: 600; color: #000; margin: 0 0 12px 0;">${h.packName}</p>
      ${itemsHtml ? `<ul style="margin: 0 0 8px 0; padding: 0 0 0 20px;">${itemsHtml}</ul>` : ''}
      <p style="font-size: 13px; color: #666; margin: 8px 0 0 0;">${validityText}</p>
    </div>

    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 24px;">
      <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
        <tr>
          <td style="font-size: 14px; color: #666;">Total pagado</td>
          <td style="font-size: 18px; font-weight: 700; color: #000; text-align: right;">${fmt(data.amountPaid)}</td>
        </tr>
      </table>
    </div>

    <div style="margin: 0 0 32px 0;">
      <a href="${escapeHtml(portalUrl)}" style="display: inline-block; background-color: #000; color: #fff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Reservar mi primera sesión
      </a>
    </div>

    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      Puedes ver el saldo de tus créditos y reservar sesiones en cualquier momento desde tu cuenta en ${h.venueName}.
    </p>

    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />

    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        Este correo confirma tu compra de un paquete de créditos en ${h.venueName}.
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `¡Compra exitosa!
${data.venueName} · ${data.purchaseRef}

Hola ${data.customerName},

Gracias por tu compra en ${data.venueName}. Tus créditos ya están disponibles para reservar.

Paquete: ${data.packName}
${data.itemLines.map(l => `- ${l}`).join('\n')}
${validityText}

Total pagado: ${fmt(data.amountPaid)}

Reservar mi primera sesión: ${portalUrl}

---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  async sendPaymentLinkPaidEmail(
    email: string,
    data: {
      recipientName: string
      venueName: string
      linkTitle: string
      linkShortCode: string
      customerEmail?: string | null
      customerName?: string | null
      amountPaid: number
      tipAmount?: number | null
      currency?: string
      cardLast4?: string | null
      paidAtLong: string
      dashboardUrl: string
    },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:9274cfdc:D1); el texto plano usa `data`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const currency = data.currency || 'MXN'
    const fmt = (n: number) => new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(n)
    const subject = `Pago recibido: ${fmt(data.amountPaid)} en ${data.linkTitle}`

    const customerLine =
      data.customerName || data.customerEmail
        ? `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Pagado por <strong>${h.customerName ?? h.customerEmail}</strong>${h.customerName && h.customerEmail ? ` (${h.customerEmail})` : ''}.</p>`
        : ''
    const tipRow =
      data.tipAmount && data.tipAmount > 0
        ? `<tr><td style="padding: 6px 0; font-size: 14px; color: #666;">Propina</td><td style="padding: 6px 0; font-size: 14px; color: #1f9d55; text-align: right; font-weight: 600;">${fmt(data.tipAmount)}</td></tr>`
        : ''
    const cardRow = data.cardLast4
      ? `<tr><td style="padding: 6px 0; font-size: 14px; color: #666;">Tarjeta</td><td style="padding: 6px 0; font-size: 14px; color: #000; text-align: right;">···· ${h.cardLast4}</td></tr>`
      : ''

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">Pago recibido</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">${h.venueName} · ${h.linkShortCode}</p>
    </div>
    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.recipientName},</p>
      ${customerLine}
    </div>
    <div style="padding: 20px 24px; background-color: #ecfdf5; border-radius: 8px; border-left: 4px solid #1f9d55; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #1f9d55; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Monto cobrado</p>
      <p style="font-size: 28px; font-weight: 700; color: #000; margin: 0;">${fmt(data.amountPaid)}</p>
      <p style="font-size: 13px; color: #666; margin: 4px 0 0 0;">${h.paidAtLong}</p>
    </div>
    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Liga de pago</p>
      <p style="font-size: 16px; color: #000; margin: 0;">${h.linkTitle}</p>
    </div>
    ${tipRow || cardRow ? `<table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">${tipRow}${cardRow}</table>` : ''}
    <div style="margin: 0 0 32px 0;">
      <a href="${h.dashboardUrl}" style="display: inline-block; background-color: #000; color: #fff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Ver detalles en el dashboard
      </a>
    </div>
    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      Recibes este correo porque tu negocio tiene activadas las notificaciones de pagos por liga. Puedes desactivarlas en Ligas de Pago → Ajustes.
    </p>
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />
    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;"><img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;"><span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span></div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
    </div>
  </div>
</body>
</html>`

    const text = `Pago recibido
${data.venueName} · ${data.linkShortCode}

Hola ${data.recipientName},
${data.customerName ? `Pagado por ${data.customerName}${data.customerEmail ? ` (${data.customerEmail})` : ''}.\n` : ''}
Monto cobrado: ${fmt(data.amountPaid)}
${data.paidAtLong}

Liga: ${data.linkTitle}
${data.tipAmount && data.tipAmount > 0 ? `Propina: ${fmt(data.tipAmount)}\n` : ''}${data.cardLast4 ? `Tarjeta: ···· ${data.cardLast4}\n` : ''}
Ver detalles: ${data.dashboardUrl}

---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({ to: email, subject, html, text })
  }

  async sendReservationReminderEmail(
    email: string,
    data: {
      customerName: string
      venueName: string
      venueSlug: string
      confirmationCode: string
      cancelSecret: string | null
      /** Already-formatted in venue timezone, e.g. "Martes, 13 de mayo de 2026" */
      dateLong: string
      /** Already-formatted in venue timezone, e.g. "12:45" */
      time: string
      /** Minutes-before-start the reminder fires at (1440 = 24h, 120 = 2h). */
      offsetMinutes: number
    },
  ): Promise<boolean> {
    const h = escaparTextos(data) // lo que va al HTML, escapado (hz:6dab954e:D3); el texto plano usa `data`
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const bookingHost = process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'
    // Link straight into the widget's Manage Booking flow if we have a cancel
    // secret. The host page reads ?manage=<secret> and opens the widget there.
    const manageUrl = data.cancelSecret
      ? `${bookingHost}/${data.venueSlug}?manage=${encodeURIComponent(data.cancelSecret)}`
      : `${bookingHost}/${data.venueSlug}`

    // Subject mirrors the WhatsApp template — short and scannable.
    const subject = `Recordatorio: ${data.venueName} – ${data.dateLong} ${data.time}`

    // Human leadline: "tu cita es mañana" vs "tu cita es en 2 horas". Default
    // to "próxima" if we get something off-grid.
    let leadline = 'Te recordamos tu próxima cita.'
    if (data.offsetMinutes >= 60 * 20 && data.offsetMinutes <= 60 * 28) {
      leadline = 'Tu cita es mañana.'
    } else if (data.offsetMinutes <= 60 * 3 && data.offsetMinutes >= 60) {
      const horas = Math.round(data.offsetMinutes / 60)
      leadline = `Tu cita es en ${horas} ${horas === 1 ? 'hora' : 'horas'}.`
    } else if (data.offsetMinutes < 60) {
      leadline = `Tu cita es en ${data.offsetMinutes} minutos.`
    }

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2;">Recordatorio de tu cita</h1>
      <p style="font-size: 15px; color: #666; margin: 0;">${h.venueName} · ${h.confirmationCode}</p>
    </div>

    <!-- Greeting -->
    <div style="padding-bottom: 16px;">
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola ${h.customerName},</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${leadline}</p>
    </div>

    <!-- Highlight card with date/time -->
    <div style="padding: 20px 24px; background-color: #ecfdf5; border-radius: 8px; border-left: 4px solid #1f9d55; margin-bottom: 24px;">
      <p style="font-size: 13px; font-weight: 600; color: #1f9d55; margin: 0 0 8px 0; text-transform: uppercase; letter-spacing: 0.5px;">Tu cita</p>
      <p style="font-size: 20px; font-weight: 600; color: #000; margin: 0 0 4px 0;">${h.dateLong}</p>
      <p style="font-size: 20px; font-weight: 600; color: #000; margin: 0;">${h.time} hrs</p>
    </div>

    <!-- Confirmation code block -->
    <div style="padding: 16px 20px; background-color: #f5f5f5; border-radius: 8px; margin-bottom: 32px;">
      <p style="font-size: 13px; font-weight: 600; color: #666; margin: 0 0 6px 0; text-transform: uppercase; letter-spacing: 0.5px;">Código de confirmación</p>
      <p style="font-size: 18px; font-weight: 600; color: #000; margin: 0; font-family: 'SFMono-Regular', Menlo, Monaco, monospace;">${h.confirmationCode}</p>
    </div>

    <!-- CTA Button -->
    <div style="margin: 0 0 32px 0;">
      <a href="${escapeHtml(manageUrl)}" style="display: inline-block; background-color: #000; color: #fff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">
        Ver mi reservación
      </a>
    </div>

    <p style="font-size: 14px; color: #666; margin: 0 0 24px 0;">
      ¿Necesitas cancelar o reagendar? Puedes hacerlo desde el enlace de arriba o contactando directamente con ${h.venueName}.
    </p>

    <!-- Divider -->
    <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 32px 0;" />

    <!-- Footer -->
    <div style="padding-top: 8px;">
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 14px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 6px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #999;">
        Servicios Tecnologicos Avo S.A. de C.V.
      </p>
      <p style="margin: 0; font-size: 12px; color: #999;">
        Recibiste este correo porque tienes una reservación activa en ${h.venueName}.
      </p>
    </div>

  </div>
</body>
</html>`

    const text = `Hola ${data.customerName},

${leadline}

Tu cita en ${data.venueName}:
${data.dateLong} a las ${data.time} hrs
Código de confirmación: ${data.confirmationCode}

Ver mi reservación: ${manageUrl}

¿Necesitas cancelar o reagendar? Puedes hacerlo desde el enlace de arriba o contactando directamente con ${data.venueName}.

---
Servicios Tecnologicos Avo S.A. de C.V.`

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
    })
  }

  /**
   * Shared HTML shell for the subscription-lifecycle plan emails (confirmation, renewal reminder,
   * win-back). Mirrors the `sendPaymentFailedEmail` structure: white bg, isotipo in header + footer,
   * black CTA button. Keeps the 3 plan-email methods DRY. Locale only varies the footer chrome;
   * the title/body/CTA strings are passed pre-localized by each method.
   */
  private buildPlanEmailHtml(opts: {
    locale: 'es' | 'en'
    title: string
    venueName: string
    bodyHtml: string // inner content blocks (already localized + escaped where needed)
    ctaLabel: string
    ctaUrl: string
    /** Plan Básico (17-nov): segundo botón, con borde, debajo del principal. */
    secondaryCta?: { label: string; url: string }
    /** Planes libres D4: más ligas debajo de los dos botones, en orden (ya escapadas). Sin ellas, el correo sale idéntico. */
    extraCtas?: { label: string; url: string }[]
    /** Baja en un clic (avisos que se pueden apagar): pie con «Dejar de recibir estos avisos» y la liga a preferencias. */
    unsubscribe?: { url: string; preferencesUrl: string }
  }): string {
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const footer =
      opts.locale === 'en'
        ? {
            help: 'Need help? Contact us anytime.',
            privacy: 'Privacy Policy',
          }
        : {
            help: '¿Necesitas ayuda? Contáctanos en cualquier momento.',
            privacy: 'Política de Privacidad',
          }

    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(opts.title)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <!-- Header with Logo -->
    <div style="padding-bottom: 32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <!-- Title -->
    <div style="padding-bottom: 24px;">
      <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000;">${escapeHtml(opts.title)}</h1>
      <p style="margin: 0; font-size: 14px; color: #666;">${escapeHtml(opts.venueName)}</p>
    </div>

    <!-- Content -->
    <div style="padding-bottom: 24px;">
      ${opts.bodyHtml}
    </div>

    <!-- CTA Button -->
    <div style="padding: 32px 0; text-align: center;">
      <a href="${opts.ctaUrl}" style="background-color: #000000; color: #fff; padding: 14px 32px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; display: inline-block;">
        ${opts.ctaLabel}
      </a>${
        opts.secondaryCta
          ? `
      <div style="margin-top: 12px;">
        <a href="${opts.secondaryCta.url}" style="background-color: #ffffff; color: #000; padding: 13px 31px; text-decoration: none; border: 1px solid #000; border-radius: 6px; font-weight: 600; font-size: 14px; display: inline-block;">
          ${opts.secondaryCta.label}
        </a>
      </div>`
          : ''
      }${(opts.extraCtas ?? [])
        .map(
          b => `
      <div style="margin-top: 12px;">
        <a href="${b.url}" style="color: #000; font-size: 14px; font-weight: 600; text-decoration: underline;">${b.label}</a>
      </div>`,
        )
        .join('')}
    </div>

    <!-- Footer -->
    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0 24px 0;">
    <div>
      <div style="margin-bottom: 16px;">
        <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 16px 0; font-size: 14px; color: #000;">
        Servicios Tecnologicos Avo S.A. de C.V.<br>
        Ciudad de México, México
      </p>
      <p style="margin: 0; font-size: 12px; color: #666;">
        ${footer.help}
      </p>
      <p style="margin: 16px 0 0 0; font-size: 14px;">
        <a href="https://avoqado.io/privacy" style="color: #000; text-decoration: none; font-weight: 600;">${footer.privacy}</a>
      </p>${
        opts.unsubscribe
          ? `
      <p style="margin: 16px 0 0 0; font-size: 12px; color: #666;">
        <a href="${opts.unsubscribe.url}" style="color: #666; text-decoration: underline;">${opts.locale === 'en' ? 'Stop receiving these notices by email' : 'Dejar de recibir estos avisos por correo'}</a> · <a href="${opts.unsubscribe.preferencesUrl}" style="color: #666; text-decoration: underline;">${opts.locale === 'en' ? 'Manage your notification preferences' : 'Administra tus preferencias de notificaciones'}</a>
      </p>`
          : ''
      }
    </div>

  </div>
</body>
</html>
    `
  }

  /**
   * Plan confirmation email (Phase 1.5). Sent right after PLAN_PRO is enabled in onboarding.
   * Two variants: trial (payNow=false) and pay-now (payNow=true, with intro price for the first
   * 3 months on monthly). Money formatted via Intl.NumberFormat (es-MX/en-US, currency MXN).
   */
  async sendPlanConfirmationEmail(email: string, data: PlanConfirmationEmailData): Promise<boolean> {
    // D13 (28-oct): sin Intl. En producción el ICU escribió «$1970.84» (sin coma de miles); `formatMoney` agrupa siempre.
    const fmt = (cents: number) => formatMoney(cents)
    // 🔴 En la zona del NEGOCIO: con la del servidor (UTC), un cobro a las 20:00 de México se anunciaba para «mañana».
    const dateFormatted = data.firstChargeDate.toLocaleDateString(data.locale === 'en' ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: data.timeZone && isValidIANATimezone(data.timeZone) ? data.timeZone : 'America/Mexico_City',
    })
    const intervalLabel =
      data.locale === 'en' ? (data.interval === 'annual' ? 'year' : 'month') : data.interval === 'annual' ? 'año' : 'mes'

    const firstAmount = fmt(data.firstChargeAmountCents)
    const introAmount = data.introAmountCents != null ? fmt(data.introAmountCents) : null
    // 🔴 La renovación es un dato PROPIO, no el precio de lista: durante la promoción el
    // siguiente cobro sigue siendo el promocional. Sin el campo se cae al comportamiento
    // anterior, para que un llamador viejo no cambie de texto.
    const nextAmount = fmt(data.nextChargeAmountCents ?? data.firstChargeAmountCents)
    const introMonths = data.introMonths ?? 3
    const mesesEs = introMonths === 1 ? 'el primer mes' : `los primeros ${introMonths} meses`
    const monthsEn = introMonths === 1 ? 'the first month' : `the first ${introMonths} months`
    const planName = data.planName ?? 'Pro'
    // B4 Task 2: los días de la prueba son los de ESA suscripción (los que leyó Stripe), no «30» escrito a mano.
    const diasDePrueba = data.trialDays ?? 30
    // Al terminar el onboarding éste es el único correo que llega: también dice dónde bajar la app
    // (founder, 16-oct). Va antes de la facturación, que es lo menos urgente.
    const idioma = data.locale === 'en' ? 'en' : 'es'
    const descargaTexto = descargarAppTexto({ idioma })

    let subject: string
    let greeting: string
    let bodyHtml: string
    let ctaLabel: string
    let text: string

    if (data.payNow) {
      // Pay-now variant
      subject = data.locale === 'en' ? `Welcome to Avoqado ${planName}!` : `¡Bienvenido a Avoqado ${planName}!`
      ctaLabel = data.locale === 'en' ? 'View billing' : 'Ver facturación'
      if (data.locale === 'en') {
        greeting = 'Hi,'
        const introClause = introAmount
          ? `We received your payment of <strong>${introAmount}</strong>. You'll keep paying ${introAmount} for ${monthsEn}, then ${firstAmount}/${intervalLabel}.`
          : `We received your payment of <strong>${firstAmount}</strong>. Your plan renews at ${firstAmount}/${intervalLabel}.`
        bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        Your <strong>Avoqado ${planName}</strong> plan for ${escapeHtml(data.venueName)} is active. ${introClause}
      </p>
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 24px 0;">
        <p style="font-size: 14px; margin: 0; color: #666;">Next renewal: <strong>${dateFormatted}</strong> · <strong>${nextAmount}</strong>/${intervalLabel}.</p>
      </div>`
        text = `Hi,

Your Avoqado ${planName} plan for ${data.venueName} is active. ${
          introAmount
            ? `We received your payment of ${introAmount}. You'll keep paying ${introAmount} for ${monthsEn}, then ${firstAmount}/${intervalLabel}.`
            : `We received your payment of ${firstAmount}. Your plan renews at ${firstAmount}/${intervalLabel}.`
        }

Next renewal: ${dateFormatted} · ${nextAmount}/${intervalLabel}.

${descargaTexto}

View billing: ${data.billingPortalUrl}

Avoqado Team`
      } else {
        greeting = 'Hola,'
        const introClause = introAmount
          ? `Recibimos tu pago de <strong>${introAmount}</strong>. Seguirás con ${introAmount} ${mesesEs}, luego ${firstAmount}/${intervalLabel}.`
          : `Recibimos tu pago de <strong>${firstAmount}</strong>. Tu plan se renueva en ${firstAmount}/${intervalLabel}.`
        bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        Tu plan <strong>Avoqado ${planName}</strong> para ${escapeHtml(data.venueName)} está activo. ${introClause}
      </p>
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 24px 0;">
        <p style="font-size: 14px; margin: 0; color: #666;">Próxima renovación: <strong>${dateFormatted}</strong> · <strong>${nextAmount}</strong>/${intervalLabel}.</p>
      </div>`
        text = `Hola,

Tu plan Avoqado ${planName} para ${data.venueName} está activo. ${
          introAmount
            ? `Recibimos tu pago de ${introAmount}. Seguirás con ${introAmount} ${mesesEs}, luego ${firstAmount}/${intervalLabel}.`
            : `Recibimos tu pago de ${firstAmount}. Tu plan se renueva en ${firstAmount}/${intervalLabel}.`
        }

Próxima renovación: ${dateFormatted} · ${nextAmount}/${intervalLabel}.

${descargaTexto}

Ver facturación: ${data.billingPortalUrl}

Equipo de Avoqado`
      }
    } else if (data.trialEndsFree) {
      // Plan Básico: la prueba de Pro termina sola, sin cobro.
      subject = data.locale === 'en' ? `Your Avoqado ${planName} trial has started` : `Tu prueba de Avoqado ${planName} empezó`
      ctaLabel = data.locale === 'en' ? 'View my plan' : 'Ver mi plan'
      const precio = data.basicPlanPriceWithoutTaxCents != null ? fmt(data.basicPlanPriceWithoutTaxCents).replace(/\.00$/, '') : null
      // B2 Task 9: con una versión del editor el Básico ya no se vende. Termina sin cobro y lleva a «Tu plan», sin el Básico ni «30
      // días» (los días de prueba los fija la versión). Sin la marca, el texto de hoy, byte por byte.
      const sinBasico = data.basicPlanNotOffered === true
      const frase = sinBasico
        ? data.locale === 'en'
          ? `Your ${planName} trial ends on ${dateFormatted} and you won't be charged anything. If you want to stay on ${planName}, you can do it from «Your plan».`
          : `Tu prueba de ${planName} termina el ${dateFormatted} y no se te cobra nada. Si quieres quedarte en ${planName}, puedes hacerlo desde «Tu plan».`
        : data.locale === 'en'
          ? `30 days free with all of Pro. It ends on ${dateFormatted} and you won't be charged anything; that day you can get Básico${precio ? ` for ${precio} + VAT a month` : ''} with one click.`
          : `30 días gratis con todo Pro. Termina el ${dateFormatted} y no se te cobra nada; ese día podrás contratar el Básico${precio ? ` por ${precio} + IVA al mes` : ''} con un clic.`
      const cambialo = data.locale === 'en' ? 'Change it in «Your plan».' : 'Cámbialo en «Tu plan».'
      greeting = data.locale === 'en' ? 'Hi,' : 'Hola,'
      bodyHtml = sinBasico
        ? `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">${frase}</p>`
        : `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${frase}</p>
      <p style="font-size: 14px; margin: 0 0 24px 0; color: #666;">${cambialo}</p>`
      text = `${greeting}

${frase}${sinBasico ? '' : `\n${cambialo}`}

${descargaTexto}

${data.locale === 'en' ? 'View my plan' : 'Ver mi plan'}: ${data.billingPortalUrl}

${data.locale === 'en' ? 'Avoqado Team' : 'Equipo de Avoqado'}`
    } else {
      // Trial variant
      subject = data.locale === 'en' ? `Your Avoqado ${planName} trial has started` : `Tu prueba de Avoqado ${planName} empezó`
      ctaLabel = data.locale === 'en' ? 'View billing' : 'Ver facturación'
      if (data.locale === 'en') {
        greeting = 'Hi,'
        bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        Your ${diasDePrueba}-day trial is active. Your first charge of <strong>${firstAmount}</strong> is on <strong>${dateFormatted}</strong>.
      </p>`
        text = `Hi,

Your ${diasDePrueba}-day trial is active. Your first charge of ${firstAmount} is on ${dateFormatted}.

${descargaTexto}

View billing: ${data.billingPortalUrl}

Avoqado Team`
      } else {
        greeting = 'Hola,'
        bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        Tu prueba de ${diasDePrueba} días está activa. Tu primer cobro será de <strong>${firstAmount}</strong> el <strong>${dateFormatted}</strong>.
      </p>`
        text = `Hola,

Tu prueba de ${diasDePrueba} días está activa. Tu primer cobro será de ${firstAmount} el ${dateFormatted}.

${descargaTexto}

Ver facturación: ${data.billingPortalUrl}

Equipo de Avoqado`
      }
    }

    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml: bodyHtml + descargarAppHtml({ idioma }),
      ctaLabel,
      ctaUrl: data.billingPortalUrl,
    })

    return this.sendEmail({ to: email, subject, html, text })
  }

  /**
   * A prospect sent the modules they chose on /presentacion/precios. Internal notice to Avoqado sales, never to the
   * prospect; everything in it was recomputed by the server (`priceSelection`).
   */
  async sendPriceSelectionEmail(to: string, data: PriceSelectionEmailData): Promise<boolean> {
    const esc = escapeHtmlForReferralEmail
    const money = (totalCents: number) => new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' }).format(totalCents / 100)
    const { selection } = data
    // One line: the name travels in the subject, where a newline must never open a header.
    const who = (data.nombre || data.telefono || 'Un prospecto').replace(/\s+/g, ' ').trim()
    const count = selection.chosen.length + selection.quoted.length
    const subject = `${who} eligió ${count} ${count === 1 ? 'módulo' : 'módulos'} · ${money(selection.best.totalCents)}/mes`
    const when = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Mexico_City' }).format(
      new Date(),
    )
    const nameOf = (id: string) => selection.chosen.find(f => f.id === id)?.name ?? id
    // r3 #6: el nombre del plan sale de la MISMA lista que calculó el importe (`planNames`); sin ella, el de hoy.
    const optionLabel = (kind: string) =>
      kind === 'SUELTO'
        ? 'Funciones sueltas'
        : `Plan ${selection.planNames?.[kind as 'PRO' | 'PREMIUM'] ?? (kind === 'PRO' ? 'Pro' : 'Premium')}`
    const optionLabelHtml = (kind: string) => esc(optionLabel(kind))
    const row = (left: string, right: string) =>
      `<tr><td style="padding: 8px 0; border-bottom: 1px solid #e0e0e0; font-size: 14px;">${left}</td><td style="padding: 8px 0; border-bottom: 1px solid #e0e0e0; font-size: 14px; text-align: right; white-space: nowrap;">${right}</td></tr>`
    const chosenRows = selection.chosen.map(f => {
      const why = selection.addedByRequirement.includes(f.id)
        ? ` <span style="color: #666;">(lo requiere ${esc(selection.chosen.find(o => o.requires.includes(f.id))?.name ?? '')})</span>`
        : ''
      return row(`${esc(f.name)}${why}`, money(Math.round(f.price! * 100)))
    })
    const quotedRows = selection.quoted.map(f => row(esc(f.name), 'Se cotiza aparte'))
    const optionRows = selection.options.map(o => {
      const extras = o.extras.length ? ` <span style="color: #666;">+ ${o.extras.map(id => esc(nameOf(id))).join(', ')}</span>` : ''
      const label = `${optionLabelHtml(o.kind)}${extras}`
      return row(
        o === selection.best ? `<strong>${label}</strong>` : label,
        o === selection.best ? `<strong>${money(o.totalCents)}</strong>` : money(o.totalCents),
      )
    })
    const advice =
      selection.best.kind === 'SUELTO'
        ? ''
        : `<p style="font-size: 16px; margin: 24px 0 0 0;">💡 Le conviene el <strong>${optionLabelHtml(selection.best.kind)}</strong>${
            selection.best.extras.length ? ` + ${selection.best.extras.map(id => esc(nameOf(id))).join(', ')}` : ''
          }: ${money(selection.best.totalCents)}/mes, ahorra ${money(selection.savingsCents)} al mes.</p>`
    // The button never points where the visitor says (Codex r1 #2: a public POST must not put a phishing link in an
    // Avoqado e-mail): WhatsApp to the number, or the canonical page. `pageUri` is shown as text only when it is ours.
    const ctaUrl = data.whatsappUrl ?? PRICE_PAGE_URL
    const pageUri = data.pageUri?.startsWith(PRICE_PAGE_URL) ? data.pageUri : null
    const bodyHtml = `
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 0 0 24px 0;">
        <p style="font-size: 14px; margin: 0; color: #000;"><strong>${esc(data.nombre) || '—'}</strong></p>
        <p style="font-size: 14px; margin: 4px 0 0 0; color: #666;">${esc(data.telefono) || 'Sin teléfono'} · ${when}</p>
      </div>
      <p style="font-size: 14px; margin: 0 0 8px 0; color: #666;">Lo que eligió (IVA incluido)</p>
      <table style="width: 100%; border-collapse: collapse;">${[...chosenRows, ...quotedRows].join('')}</table>
      <p style="font-size: 14px; margin: 24px 0 8px 0; color: #666;">Cuánto pagaría al mes</p>
      <table style="width: 100%; border-collapse: collapse;">${optionRows.join('')}</table>
      ${advice}
      ${pageUri ? `<p style="font-size: 12px; margin: 24px 0 0 0; color: #666;">Desde: ${esc(pageUri)}</p>` : ''}`
    const html = this.buildPlanEmailHtml({
      locale: 'es',
      title: subject,
      venueName: 'Presentación de precios',
      bodyHtml,
      ctaLabel: data.whatsappUrl ? 'Escribir por WhatsApp' : 'Ver la presentación',
      ctaUrl: esc(ctaUrl),
    })
    const text = [
      subject,
      `${data.nombre ?? '—'} · ${data.telefono ?? 'Sin teléfono'} · ${when}`,
      '',
      ...selection.chosen.map(f => `- ${f.name}: ${money(Math.round(f.price! * 100))}`),
      ...selection.quoted.map(f => `- ${f.name}: se cotiza aparte`),
      '',
      ...selection.options.map(o => `${optionLabel(o.kind)}: ${money(o.totalCents)}`),
      pageUri ? `\nDesde: ${pageUri}` : '',
    ].join('\n')
    return this.sendEmail({ to, subject, html, text })
  }

  /**
   * Plan reminder before the next charge (renewal, or with `isTrialEnd` the end of the trial). Sent by the daily
   * `plan-renewal-reminder` job less than 9 days before the charge (first send normally 8-9 days out) and by the Stripe
   * `trial_will_end` webhook (3 days before).
   */
  async sendPlanRenewalReminderEmail(email: string, data: PlanRenewalReminderEmailData): Promise<boolean> {
    // D13 (28-oct): sin Intl, como la confirmación del plan (en producción el ICU no ponía la coma de miles).
    const amount = formatMoney(data.amountCents)
    // Sin zona explícita la fecha salía en la del servidor (UTC en Render): un cobro a las 20:00 del 16 en CDMX decía «17».
    const dateFormatted = data.renewalDate.toLocaleDateString(data.locale === 'en' ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      // Una zona inválida lanzaría RangeError y el aviso de cobro no saldría.
      timeZone: zonaValida(data.timeZone),
    })
    const planName = data.planName ?? 'Pro'

    let subject: string
    let ctaLabel: string
    let bodyHtml: string
    let text: string
    if (data.locale === 'en') {
      const greeting = 'Hi,'
      const cuerpo = data.sinTarjeta
        ? data.isTrialEnd
          ? `Your Avoqado ${planName} trial ends on <strong>${dateFormatted}</strong> and you have no saved card to continue for <strong>${amount}</strong>. Save one before that day to keep your plan.`
          : `Your Avoqado ${planName} plan renews on <strong>${dateFormatted}</strong> for <strong>${amount}</strong> and you have no saved card to pay for it. Save one before that day to keep your plan.`
        : data.isTrialEnd
          ? `Your Avoqado ${planName} trial ends on <strong>${dateFormatted}</strong>. On that day we'll charge <strong>${amount}</strong> to your card. If you don't want to continue, cancel before then from Billing.`
          : `Your Avoqado ${planName} plan will renew on <strong>${dateFormatted}</strong> for <strong>${amount}</strong>. You don't need to do anything; it charges your card automatically.`
      subject = data.sinTarjeta
        ? 'Your plan needs a card to renew'
        : data.isTrialEnd
          ? `Your Avoqado ${planName} trial ends on ${dateFormatted}`
          : data.basicOffer?.reason === 'DISCOUNT_ENDS'
            ? `Your ${planName} discount ends on ${dateFormatted}`
            : 'Your plan renews soon'
      ctaLabel = data.isTrialEnd ? 'View billing' : 'Manage plan'
      bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        ${cuerpo}
      </p>`
      text = `${greeting}

${cuerpo.replace(/<\/?strong>/g, '')}

${ctaLabel}: ${data.billingPortalUrl}

Avoqado Team`
    } else {
      const greeting = 'Hola,'
      const cuerpo = data.sinTarjeta
        ? data.isTrialEnd
          ? `Tu prueba de Avoqado ${planName} termina el <strong>${dateFormatted}</strong> y no tienes una tarjeta guardada para seguir por <strong>${amount}</strong>. Guarda una antes de ese día para no perder tu plan.`
          : `Tu plan Avoqado ${planName} se renueva el <strong>${dateFormatted}</strong> por <strong>${amount}</strong> y no tienes una tarjeta guardada para cobrarlo. Guarda una antes de ese día para no perderlo.`
        : data.isTrialEnd
          ? `Tu prueba de Avoqado ${planName} termina el <strong>${dateFormatted}</strong>. Ese día cobraremos <strong>${amount}</strong> a tu tarjeta. Si no quieres continuar, cancela antes desde Facturación.`
          : `Tu plan Avoqado ${planName} se renovará el <strong>${dateFormatted}</strong> por <strong>${amount}</strong>. No necesitas hacer nada; se cobra automáticamente a tu tarjeta.`
      subject = data.sinTarjeta
        ? 'Falta una tarjeta para renovar tu plan'
        : data.isTrialEnd
          ? `Tu prueba de Avoqado ${planName} termina el ${dateFormatted}`
          : data.basicOffer?.reason === 'DISCOUNT_ENDS'
            ? `Tu descuento de ${planName} termina el ${dateFormatted}`
            : 'Tu plan se renueva pronto'
      ctaLabel = data.isTrialEnd ? 'Ver facturación' : 'Administrar plan'
      bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">
        ${cuerpo}
      </p>`
      text = `${greeting}

${cuerpo.replace(/<\/?strong>/g, '')}

${ctaLabel}: ${data.billingPortalUrl}

Equipo de Avoqado`
    }

    // Plan Básico (17-nov): la alternativa, sin tocar lo que el correo dice del cobro (monto real de la vista previa).
    if (data.basicOffer) {
      const en = data.locale === 'en'
      const precio = precioSinIva(data.basicOffer.priceWithoutTaxCents)
      const pregunta = en ? `Would you rather have Básico for ${precio} + VAT?` : `¿Prefieres el Básico a ${precio} + IVA?`
      const detalle =
        data.basicOffer.reason === 'DISCOUNT_ENDS'
          ? en
            ? 'Your discount ends with this period. In «Your plan» you can end your Pro when the discount is over and, that day, get Básico with one click.'
            : 'Tu descuento termina con este periodo. En «Tu plan» puedes terminar tu Pro al acabar el descuento y, ese día, contratar el Básico con un clic.'
          : en
            ? `In «Your plan» you can end your trial without being charged for ${planName} and, that day, get Básico with one click.`
            : `En «Tu plan» puedes terminar tu prueba sin que se te cobre ${planName} y, ese día, contratar el Básico con un clic.`
      const boton =
        data.basicOffer.reason === 'DISCOUNT_ENDS'
          ? en
            ? 'End my Pro when the discount is over'
            : 'Terminar mi Pro al acabar el descuento'
          : en
            ? 'View my plan'
            : 'Ver mi plan'
      bodyHtml += `
      <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; margin: 0 0 24px 0;">
        <p style="font-size: 16px; margin: 0 0 8px 0; color: #000;"><strong>${pregunta}</strong></p>
        <p style="font-size: 14px; margin: 0 0 16px 0; color: #000;">${detalle}</p>
        <a href="${data.billingPortalUrl}" style="color: #000; font-weight: 600; font-size: 14px;">${boton}</a>
      </div>`
      text += `

${pregunta}
${detalle}
${boton}: ${data.billingPortalUrl}`
    }

    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ctaLabel,
      ctaUrl: data.billingPortalUrl,
    })

    return this.sendEmail({ to: email, subject, html, text })
  }

  /**
   * Plan Básico (17-nov): «Tu prueba termina» — la prueba de Pro termina SIN cobrar (la suscripción real trae
   * `cancel_at_period_end`). Nunca anuncia un cobro ni un monto. Lo manda el job `plan-renewal-reminder` 8–9 días antes y
   * otra vez el día anterior. Se puede apagar (categoría `PLAN`).
   */
  async sendPlanTrialEndsFreeEmail(email: string, data: PlanTrialEndsFreeEmailData): Promise<boolean> {
    const en = data.locale === 'en'
    const fecha = data.trialEndsAt.toLocaleDateString(en ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: zonaValida(data.timeZone),
    })
    const precio = data.basicPlanPriceWithoutTaxCents != null ? precioSinIva(data.basicPlanPriceWithoutTaxCents) : null
    // B4 (final, S1): el nombre del plan sigue a la versión del editor; sin él, «Pro» como hoy.
    const planName = data.planName ?? 'Pro'
    const subject = en ? `Your Avoqado ${planName} trial ends on ${fecha}` : `Tu prueba de Avoqado ${planName} termina el ${fecha}`
    const fraseDe = (p: string) =>
      precio
        ? en
          ? `Your ${p} trial ends on <strong>${fecha}</strong> and you won't be charged anything. That day you can get Básico (${precio} + VAT) with one click, or stay on ${p} starting today.`
          : `Tu prueba de ${p} termina el <strong>${fecha}</strong> y no se te cobrará nada. Ese día podrás contratar el Básico (${precio} + IVA) con un clic, o quedarte en ${p} desde hoy.`
        : en
          ? `Your ${p} trial ends on <strong>${fecha}</strong> and you won't be charged anything. If you want to stay on ${p}, you can do it from «Your plan».`
          : `Tu prueba de ${p} termina el <strong>${fecha}</strong> y no se te cobrará nada. Si quieres quedarte en ${p}, puedes hacerlo desde «Tu plan».`
    const frase = fraseDe(planName)
    const fraseHtml = fraseDe(escapeHtml(planName))
    const greeting = en ? 'Hi,' : 'Hola,'
    const ctaLabel = en ? 'View my plan' : 'Ver mi plan'
    const quedarme = en ? `Stay on ${planName}` : `Quedarme en ${planName}`
    const quedarmeHtml = en ? `Stay on ${escapeHtml(planName)}` : `Quedarme en ${escapeHtml(planName)}`
    const bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">${fraseHtml}</p>${
        data.ofertaAnuncio
          ? `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;"><strong>${escapeHtml(data.ofertaAnuncio.pregunta)}</strong></p>
      <p style="margin: 0 0 24px 0;"><a href="${escapeHtml(data.ofertaAnuncio.url)}" style="background-color: #000; color: #fff; padding: 13px 31px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; display: inline-block;">${escapeHtml(data.ofertaAnuncio.botonLabel)}</a></p>`
          : ''
      }`
    const text = `${greeting}

${frase.replace(/<\/?strong>/g, '')}
${data.ofertaAnuncio ? `\n${data.ofertaAnuncio.pregunta}\n${data.ofertaAnuncio.botonLabel}: ${data.ofertaAnuncio.url}\n` : ''}
${ctaLabel}: ${data.billingUrl}
${quedarme}: ${data.billingUrl}
${data.unsubscribe ? `\n${en ? 'Stop receiving these notices' : 'Dejar de recibir estos avisos'}: ${data.unsubscribe.url}\n` : ''}
${en ? 'Avoqado Team' : 'Equipo de Avoqado'}`
    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ctaLabel,
      ctaUrl: data.billingUrl,
      secondaryCta: { label: quedarmeHtml, url: data.billingUrl },
      unsubscribe: data.unsubscribe,
    })
    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
      idempotencyKey: data.idempotencyKey,
      ...(data.unsubscribe ? { headers: encabezadosDeBaja(data.unsubscribe) } : {}),
    })
  }

  /**
   * Plan Básico (17-nov): «Tu prueba terminó» / «Tu Pro terminó» — el plan terminó sin cobrar y el negocio quedó en Gratis.
   * Botones «Contratar Básico» (si hay Básico publicado) y «Contratar Pro», a «Tu plan». Lo manda el webhook
   * `customer.subscription.deleted` y, de respaldo, el job diario: una sola vez (sello en la fila del plan). Se puede apagar.
   */
  async sendPlanEndedEmail(email: string, data: PlanEndedEmailData): Promise<boolean> {
    const en = data.locale === 'en'
    // B4 Task 2: el nombre del plan que terminó sigue a la versión del editor; sin él, «Pro» como hoy.
    const planName = data.planName ?? 'Pro'
    const precio = data.basicPlanPriceWithoutTaxCents != null ? precioSinIva(data.basicPlanPriceWithoutTaxCents) : null
    const prueba = data.kind === 'TRIAL'
    const subject = prueba
      ? en
        ? `Your Avoqado ${planName} trial has ended`
        : `Tu prueba de Avoqado ${planName} terminó`
      : en
        ? `Your Avoqado ${planName} plan has ended`
        : `Tu plan Avoqado ${planName} terminó`
    // «No se te cobró nada» sólo es verdad de la PRUEBA: a quien pagó su Pro no se le dice (revisión de Task 6, hallazgo 3).
    // `parrafosDe(nombre)`: el mismo texto para el HTML (con el nombre escapado) y para el texto plano.
    const parrafosDe = (p: string, libre: string) =>
      en
        ? [
            `${prueba ? `Your ${p} trial ended and we didn't charge you anything.` : `Your ${p} plan ended.`} Your business keeps working on the ${libre} plan and your data stays as it is.`,
            precio
              ? `You can get Básico (${precio} + VAT) with one click, or go back to ${p}.`
              : `You can go back to ${p} whenever you want.`,
          ]
        : [
            `${prueba ? `Tu prueba de ${p} terminó y no se te cobró nada.` : `Tu plan ${p} terminó.`} Tu negocio sigue funcionando con el plan ${libre} y tus datos se quedan igual.`,
            precio ? `Puedes contratar el Básico (${precio} + IVA) con un clic, o volver a ${p}.` : `Puedes volver a ${p} cuando quieras.`,
          ]
    const libre = nombreDelGratis(data.freeName, en)
    const parrafos = parrafosDe(planName, libre)
    const parrafosHtml = parrafosDe(escapeHtml(planName), escapeHtml(libre))
    const greeting = en ? 'Hi,' : 'Hola,'
    const contratarBasico = en ? 'Get Básico' : 'Contratar Básico'
    const contratarPro = en ? `Get ${planName}` : `Contratar ${planName}`
    const contratarProHtml = en ? `Get ${escapeHtml(planName)}` : `Contratar ${escapeHtml(planName)}`
    const bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      ${parrafosHtml.map(p => `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${p}</p>`).join('\n      ')}`
    const text = `${greeting}

${parrafos.join('\n\n')}

${precio ? `${contratarBasico}: ${data.billingUrl}\n` : ''}${contratarPro}: ${data.billingUrl}
${data.unsubscribe ? `\n${en ? 'Stop receiving these notices' : 'Dejar de recibir estos avisos'}: ${data.unsubscribe.url}\n` : ''}
${en ? 'Avoqado Team' : 'Equipo de Avoqado'}`
    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ...(precio
        ? { ctaLabel: contratarBasico, ctaUrl: data.billingUrl, secondaryCta: { label: contratarProHtml, url: data.billingUrl } }
        : { ctaLabel: contratarProHtml, ctaUrl: data.billingUrl }),
      unsubscribe: data.unsubscribe,
    })
    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
      idempotencyKey: data.idempotencyKey,
      ...(data.unsubscribe ? { headers: encabezadosDeBaja(data.unsubscribe) } : {}),
    })
  }

  /**
   * Aviso de que se acaba una prueba REGALADA del plan (sin tarjeta), del job `plan-renewal-reminder` (D2, 5-nov-2026).
   * No hay cobro que anunciar. Durante la prueba Facturación la muestra «de cortesía» y no deja contratar, así que el
   * botón abre un correo a hola@avoqado.io en vez de mandar a pagar.
   */
  async sendPlanFreeTrialEndingEmail(email: string, data: PlanFreeTrialEndingEmailData): Promise<boolean> {
    // B2 Task 6: la prueba SIN tarjeta tiene su propio texto; la regalada sigue con el de hoy, intacto.
    if (data.empezo === true || data.tarjeta !== undefined || data.montoAlTerminarCents !== undefined) {
      return this.sendPlanNoCardTrialEmail(email, data)
    }
    const en = data.locale === 'en'
    const planName = data.planName ?? 'Pro'
    const libre = escapeHtml(nombreDelGratis(data.freeName, en))
    const fecha = data.endDate.toLocaleDateString(en ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: zonaValida(data.timeZone),
    })
    const subject = en
      ? `Your free Avoqado ${planName} trial ends on ${fecha}`
      : `Tu prueba gratis de Avoqado ${planName} termina el ${fecha}`
    const quedarse = !!data.billingUrl
    const ctaLabel = quedarse
      ? en
        ? `Keep ${planName}`
        : `Quedarme con ${planName}`
      : en
        ? `Keep ${planName}`
        : `Quiero seguir con ${planName}`
    const ctaUrl = data.billingUrl ?? `mailto:hola@avoqado.io?subject=${encodeURIComponent(`${ctaLabel} · ${data.venueName}`)}`
    const correo = '<a href="mailto:hola@avoqado.io" style="color: #000;">hola@avoqado.io</a>'
    const parrafos = en
      ? [
          `Your free Avoqado ${planName} trial ends on <strong>${fecha}</strong>. We won't charge you anything for this trial.`,
          quedarse
            ? `After that date your business keeps working on the ${libre} plan and your data stays as it is. To keep ${planName}, add your card in Billing: you pay nothing today and the first charge is on the day your trial ends. Questions? Write to ${correo}.`
            : `After that date your business keeps working on the ${libre} plan and your data stays as it is. To keep ${planName}, write to us at ${correo} and we'll help you sign up.`,
        ]
      : [
          `Tu prueba gratis de Avoqado ${planName} termina el <strong>${fecha}</strong>. Por esta prueba no te cobraremos nada.`,
          quedarse
            ? `Después de esa fecha tu negocio sigue funcionando con el plan ${libre} y tus datos se quedan igual. Si quieres seguir con ${planName}, pon tu tarjeta en Facturación: hoy no pagas nada y el primer cobro es el día que termina tu prueba. ¿Dudas? Escríbenos a ${correo}.`
            : `Después de esa fecha tu negocio sigue funcionando con el plan ${libre} y tus datos se quedan igual. Si quieres seguir con ${planName}, escríbenos a ${correo} y te ayudamos a contratarlo.`,
        ]
    const greeting = en ? 'Hi,' : 'Hola,'
    const bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      ${parrafos.map(p => `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${p}</p>`).join('\n      ')}`
    const text = `${greeting}

${parrafos.map(p => p.replace(/<[^>]+>/g, '')).join('\n\n')}

${ctaLabel}: ${data.billingUrl ?? 'hola@avoqado.io'}

${en ? 'Avoqado Team' : 'Equipo de Avoqado'}`

    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ctaLabel,
      ctaUrl,
    })
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Planes editables (B2, Task 6, §18, b2-r8): la prueba SIN tarjeta, que vive en Stripe. La bienvenida (`empezo`) y los
   * recordatorios (Task 9) dicen qué tarjeta cobraría Stripe al terminar (o que no hay ninguna) y cuánto, con la nota del saldo:
   * el monto que se enseña es el precio, y un saldo a favor o pendiente en Stripe se aplica en el recibo. Se avisa en vez de
   * impedir: nada compara esta tarjeta al cobrar.
   */
  private async sendPlanNoCardTrialEmail(email: string, data: PlanFreeTrialEndingEmailData): Promise<boolean> {
    const en = data.locale === 'en'
    const planName = data.planName ?? 'Pro'
    const libre = escapeHtml(nombreDelGratis(data.freeName, en))
    const fecha = data.endDate.toLocaleDateString(en ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: zonaValida(data.timeZone),
    })
    const subject = data.empezo
      ? en
        ? `Your Avoqado ${planName} trial started: it ends on ${fecha}`
        : `Empezó tu prueba de Avoqado ${planName}: termina el ${fecha}`
      : en
        ? `Your free Avoqado ${planName} trial ends on ${fecha}`
        : `Tu prueba gratis de Avoqado ${planName} termina el ${fecha}`
    const monto = data.montoAlTerminarCents !== undefined ? formatMoney(data.montoAlTerminarCents) : null
    const tarjeta = data.tarjeta
    // «Visa ••••4242»; sin marca, sólo «••••4242» (en inglés, «card ••••4242»).
    const terminacion = `••••${tarjeta?.last4 ?? '····'}`
    const marca = tarjeta ? escapeHtml(`${marcaLegible(tarjeta.brand) ?? (en ? 'card' : '')} ${terminacion}`.trim()) : ''
    const correo = '<a href="mailto:hola@avoqado.io" style="color: #000;">hola@avoqado.io</a>'
    const inicio = data.empezo
      ? en
        ? `Your Avoqado ${planName} trial started today and ends on <strong>${fecha}</strong>.`
        : `Empezó tu prueba de Avoqado ${planName}: termina el <strong>${fecha}</strong>.`
      : en
        ? `Your Avoqado ${planName} trial ends on <strong>${fecha}</strong>.`
        : `Tu prueba de Avoqado ${planName} termina el <strong>${fecha}</strong>.`
    // Codex b2-code #6: con la cancelación programada no habrá cobro (como un `ENDS_FREE`): ni tarjeta, ni monto, ni nota del saldo.
    const sinCobro = data.noHabraCobro === true
    const cobro = sinCobro
      ? en
        ? `When it ends, you won't be charged anything. If you want to stay on ${planName}, you can do it from «Your plan».`
        : `Al terminar no se te cobrará nada. Si quieres quedarte en ${planName}, puedes hacerlo desde «Tu plan».`
      : en
        ? tarjeta
          ? `If you do nothing, when it ends we'll charge ${monto ?? 'your plan'} to your ${marca}; you can remove it or cancel in «Your plan».`
          : tarjeta === null
            ? `To keep ${planName}, add your card in «Your plan»; otherwise you stay on ${libre}.${monto ? ` With your card, we'll charge ${monto} when it ends.` : ''}`
            : `In «Your plan» you can see which card will be charged when it ends, or cancel.`
        : tarjeta
          ? `Si no haces nada, al terminar ${monto ? `se cobrarán ${monto}` : 'se cobrará tu plan'} en tu tarjeta ${marca}; puedes quitarla o cancelar en «Tu plan».`
          : tarjeta === null
            ? `Para seguir con ${planName}, pon tu tarjeta en «Tu plan»; si no, sigues en ${libre}.${monto ? ` Con tu tarjeta, al terminar se cobrarán ${monto}.` : ''}`
            : `En «Tu plan» ves qué tarjeta se cobrará al terminar, o puedes cancelar.`
    const nota =
      monto && !sinCobro
        ? en
          ? 'If your account has a credit or pending balance in Stripe, it is applied to your receipt.'
          : 'Si tu cuenta tiene saldo a favor o pendiente en Stripe, se aplica en tu recibo.'
        : null
    const dudas = en ? `Questions? Write to ${correo}.` : `¿Dudas? Escríbenos a ${correo}.`
    const oferta = data.ofertaAnuncio
    const parrafos = [inicio, cobro, ...(nota ? [nota] : []), ...(oferta ? [`<strong>${escapeHtml(oferta.pregunta)}</strong>`] : []), dudas]
    const ctaLabel = en ? 'See my plan' : 'Ver mi plan'
    const ctaUrl = data.billingUrl ?? `mailto:hola@avoqado.io?subject=${encodeURIComponent(`${ctaLabel} · ${data.venueName}`)}`
    const greeting = en ? 'Hi,' : 'Hola,'
    const bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${greeting}</p>
      ${parrafos.map(p => `<p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">${p}</p>`).join('\n      ')}${
        oferta
          ? `
      <p style="margin: 0 0 24px 0;"><a href="${escapeHtml(oferta.url)}" style="background-color: #000; color: #fff; padding: 13px 31px; text-decoration: none; border-radius: 6px; font-weight: 600; font-size: 14px; display: inline-block;">${escapeHtml(oferta.botonLabel)}</a></p>`
          : ''
      }`
    const text = `${greeting}

${parrafos.map(p => p.replace(/<[^>]+>/g, '')).join('\n\n')}

${oferta ? `${oferta.botonLabel}: ${oferta.url}\n\n` : ''}${ctaLabel}: ${data.billingUrl ?? 'hola@avoqado.io'}

${en ? 'Avoqado Team' : 'Equipo de Avoqado'}`

    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ctaLabel,
      ctaUrl,
    })
    return this.sendEmail({ to: email, subject, html, text, idempotencyKey: data.idempotencyKey })
  }

  /**
   * Recordatorio a quien lleva unos 3 días con el plan suspendido por falta de pago: qué hacer y hasta cuándo.
   * Sin mes gratis ni descuento (founder, 21-dic-2026: «A»): docs/decisiones-de-producto/precedentes.md del workspace. Manda a pagar la
   * factura en la página de Stripe porque es lo que lo reactiva (probado el 21-dic): poner otra tarjeta no la cobra, y «Reintentar
   * Pago» de «Facturas» cobra la tarjeta que ya tiene la suscripción.
   */
  async sendPlanWinbackEmail(email: string, data: PlanWinbackEmailData): Promise<boolean> {
    // B4 Task 2: el nombre del plan es el del editor; sin él, «Pro» como hoy.
    const planName = data.planName ?? 'Pro'
    const planHtml = escapeHtml(planName)
    const en = data.locale === 'en'
    const fecha = data.cancelsAt.toLocaleDateString(en ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'America/Mexico_City',
    })
    const subject = en
      ? `Your Avoqado ${planName} plan is suspended: update your card`
      : `Tu plan Avoqado ${planName} está suspendido: actualiza tu tarjeta`
    const ctaLabel = en ? 'Update payment method' : 'Actualizar método de pago'

    let bodyHtml: string
    let text: string
    if (en) {
      bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hi,</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">
        We couldn't charge your Avoqado ${planHtml} plan, so it's suspended. Pay the outstanding invoice before <strong>${fecha}</strong> to keep it. Your data is safe.
      </p>
      <ol style="font-size: 16px; margin: 0 0 24px 0; padding-left: 20px; color: #000;">
        <li>Under <strong>Plan</strong>, tap <strong>Update payment method</strong>: your payments page opens.</li>
        <li>There, pay the outstanding invoice with any card.</li>
      </ol>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">Your plan comes back as soon as it's paid.</p>`
      text = `Hi,

We couldn't charge your Avoqado ${planName} plan, so it's suspended. Pay the outstanding invoice before ${fecha} to keep it. Your data is safe.

1. Under Plan, tap Update payment method: your payments page opens.
2. There, pay the outstanding invoice with any card.

Your plan comes back as soon as it's paid.

Update payment method: ${data.reactivateUrl}

Avoqado Team`
    } else {
      bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola,</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">
        No pudimos cobrar tu plan Avoqado ${planHtml} y está suspendido. Paga la factura pendiente antes del <strong>${fecha}</strong> para no perderlo. Tus datos siguen guardados.
      </p>
      <ol style="font-size: 16px; margin: 0 0 24px 0; padding-left: 20px; color: #000;">
        <li>En <strong>Plan</strong>, toca <strong>Actualizar método de pago</strong>: se abre tu página de pagos.</li>
        <li>Ahí, paga la factura pendiente con la tarjeta que quieras.</li>
      </ol>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">Tu plan vuelve en cuanto quede pagada.</p>`
      text = `Hola,

No pudimos cobrar tu plan Avoqado ${planName} y está suspendido. Paga la factura pendiente antes del ${fecha} para no perderlo. Tus datos siguen guardados.

1. En Plan, toca Actualizar método de pago: se abre tu página de pagos.
2. Ahí, paga la factura pendiente con la tarjeta que quieras.

Tu plan vuelve en cuanto quede pagada.

Actualizar método de pago: ${data.reactivateUrl}

Equipo de Avoqado`
    }

    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ctaLabel,
      ctaUrl: data.reactivateUrl,
    })

    return this.sendEmail({ to: email, subject, html, text })
  }

  /**
   * Plan cancellation confirmation email. Sent right after a merchant schedules cancellation (cancel_at_period_end): says when
   * access ends and how to stay («Reanudar»). Sin descuento (founder, 21-dic-2026: «A»): docs/decisiones-de-producto/precedentes.md
   * del workspace; el código del 30 % no se podía usar mientras el plan seguía activo.
   */
  async sendPlanCancellationEmail(email: string, data: PlanCancellationEmailData): Promise<boolean> {
    const en = data.locale === 'en'
    const accessUntilFormatted = data.accessUntil?.toLocaleDateString(en ? 'en-US' : 'es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: 'America/Mexico_City',
    })
    const untilEnHtml = accessUntilFormatted
      ? `until <strong>${accessUntilFormatted}</strong>`
      : 'until the end of the period you already paid for'
    const untilEn = accessUntilFormatted ? `until ${accessUntilFormatted}` : 'until the end of the period you already paid for'
    const untilEsHtml = accessUntilFormatted
      ? `hasta el <strong>${accessUntilFormatted}</strong>`
      : 'hasta el final del periodo que ya pagaste'
    const untilEs = accessUntilFormatted ? `hasta el ${accessUntilFormatted}` : 'hasta el final del periodo que ya pagaste'

    const subject = en ? 'Your Avoqado plan cancellation is scheduled' : 'Programamos la cancelación de tu plan Avoqado'
    const b = (texto: string) => `<strong>${texto}</strong>`
    const comoQuedarse = (marca: (texto: string) => string) =>
      data.owes
        ? en
          ? `We won't try to charge the outstanding invoice again. Changed your mind? Before that date, under ${marca('Plan')}, tap ${marca('Update payment method')} and pay it; then tap ${marca('Resume')} to keep it renewing.`
          : `Ya no intentaremos cobrar la factura pendiente. ¿Cambiaste de opinión? Antes de esa fecha, en ${marca('Plan')}, toca ${marca('Actualizar método de pago')} y págala; después toca ${marca('Reanudar')} para que se siga renovando.`
        : en
          ? `Changed your mind? Before that date, under ${marca('Plan')}, tap ${marca('Resume')}.`
          : `¿Cambiaste de opinión? Antes de esa fecha, en ${marca('Plan')}, toca ${marca('Reanudar')}.`
    const ctaLabel = en ? 'Keep my plan' : 'Seguir con mi plan'

    let bodyHtml: string
    let text: string
    if (en) {
      bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hi,</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">
        We've scheduled the cancellation of your Avoqado plan for ${escapeHtml(data.venueName)}. You'll keep full access ${untilEnHtml} — nothing changes before then.
      </p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">${comoQuedarse(b)}</p>`
      text = `Hi,

We've scheduled the cancellation of your Avoqado plan for ${data.venueName}. You'll keep full access ${untilEn} — nothing changes before then.

${comoQuedarse(t => t)}

Keep my plan: ${data.reactivateUrl}

Avoqado Team`
    } else {
      bodyHtml = `
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">Hola,</p>
      <p style="font-size: 16px; margin: 0 0 16px 0; color: #000;">
        Programamos la cancelación de tu plan Avoqado para ${escapeHtml(data.venueName)}. Conservarás el acceso completo ${untilEsHtml} — nada cambia antes de esa fecha.
      </p>
      <p style="font-size: 16px; margin: 0 0 24px 0; color: #000;">${comoQuedarse(b)}</p>`
      text = `Hola,

Programamos la cancelación de tu plan Avoqado para ${data.venueName}. Conservarás el acceso completo ${untilEs} — nada cambia antes de esa fecha.

${comoQuedarse(t => t)}

Seguir con mi plan: ${data.reactivateUrl}

Equipo de Avoqado`
    }

    const html = this.buildPlanEmailHtml({
      locale: data.locale,
      title: subject,
      venueName: data.venueName,
      bodyHtml,
      ctaLabel,
      ctaUrl: data.reactivateUrl,
    })

    return this.sendEmail({ to: email, subject, html, text })
  }

  async sendOtpCodeEmail(email: string, code: string, dashboard = false): Promise<boolean> {
    return this.sendEmail({
      to: email,
      logSeguro: true,
      subject: dashboard ? 'Tu código de acceso a Avoqado' : `${code} es tu código de acceso`,
      html: `<p>Tu código de acceso es <strong style="font-size:20px">${code}</strong>.</p><p>Vence en 10 minutos. Si no lo pediste, ignora este correo.</p>`,
      text: `Tu código de acceso es ${code}. Vence en 10 minutos.`,
    })
  }

  /** Kiosco de llegadas: el código por correo. El asunto no lo lleva y los logs no dejan rastro del destinatario ni del código. */
  async sendKioskCodeEmail(email: string, code: string): Promise<boolean> {
    return this.sendEmail({
      to: email,
      subject: 'Tu código de llegada',
      html: `<p>Tu código para registrar tu llegada es <strong style="font-size:20px">${code}</strong>. Sirve mientras esté abierto el registro de tu clase.</p>`,
      text: `Tu código para registrar tu llegada es ${code}. Sirve mientras esté abierto el registro de tu clase.`,
      logSeguro: true,
    })
  }

  /**
   * Fase 1 — los cuatro avisos de la aprobación de un cliente.
   *
   * Uno solo para los cuatro eventos, a propósito: el worker del outbox llama a UNA función
   * y no tiene que saber qué plantilla le toca a cada evento. Estética según
   * `.claude/rules/email-templates.md` (isotipo ×2, fondo blanco, CTA negro, sin emoji).
   */
  async sendCustomerApprovalEmail(
    event: 'REQUESTED_STAFF' | 'PENDING_CUSTOMER' | 'APPROVED_CUSTOMER' | 'REJECTED_CUSTOMER',
    email: string,
    data: {
      venueName: string
      customerName?: string | null
      bookingUrl: string
      dashboardUrl: string
      reason?: string | null
      idempotencyKey?: string
    },
  ): Promise<boolean> {
    // 🔴 Todo lo que escribe una persona se escapa: el motivo del rechazo lo teclea el
    // negocio y el nombre viene del registro del cliente. Sin esto, cualquiera podría
    // inyectar HTML en el correo que le llega a la dueña.
    const name = escapeHtmlForReferralEmail(data.customerName || 'Un cliente')
    const venue = escapeHtmlForReferralEmail(data.venueName)
    const reason = data.reason ? escapeHtmlForReferralEmail(data.reason) : null

    const P = 'font-size: 16px; margin: 0 0 16px 0; color: #000;'
    let subject: string
    let bodyHtml: string
    let text: string
    let ctaLabel: string
    let ctaUrl: string

    switch (event) {
      case 'REQUESTED_STAFF':
        subject = `${data.venueName}: una persona espera tu aprobación`
        ctaLabel = 'Revisar solicitud'
        ctaUrl = data.dashboardUrl
        bodyHtml = `
      <p style="${P}">Hola,</p>
      <p style="${P}"><strong>${name}</strong> creó su cuenta en ${venue} y está esperando tu aprobación para poder reservar en línea.</p>
      <p style="${P}">Hasta que la revises, no puede apartar lugar.</p>`
        text = `Hola,\n\n${data.customerName || 'Un cliente'} creó su cuenta en ${data.venueName} y espera tu aprobación para reservar en línea. Hasta que la revises, no puede apartar lugar.\n\nRevisar solicitud: ${data.dashboardUrl}\n\nEquipo de Avoqado`
        break

      case 'PENDING_CUSTOMER':
        subject = `Tu cuenta en ${data.venueName} está en revisión`
        ctaLabel = `Ver ${data.venueName}`
        ctaUrl = data.bookingUrl
        bodyHtml = `
      <p style="${P}">Hola${data.customerName ? ` ${name}` : ''},</p>
      <p style="${P}">Recibimos tu registro en ${venue}. El negocio revisa cada cuenta nueva antes de habilitar las reservas en línea.</p>
      <p style="${P}">Te avisamos por este medio en cuanto la revisen. No necesitas hacer nada más.</p>`
        text = `Hola,\n\nRecibimos tu registro en ${data.venueName}. El negocio revisa cada cuenta nueva antes de habilitar las reservas en línea. Te avisamos en cuanto la revisen.\n\nVer ${data.venueName}: ${data.bookingUrl}\n\nEquipo de Avoqado`
        break

      case 'APPROVED_CUSTOMER':
        subject = `Ya puedes reservar en ${data.venueName}`
        ctaLabel = 'Reservar ahora'
        ctaUrl = data.bookingUrl
        bodyHtml = `
      <p style="${P}">Hola${data.customerName ? ` ${name}` : ''},</p>
      <p style="${P}">${venue} aprobó tu cuenta. Ya puedes reservar en línea cuando quieras.</p>`
        text = `Hola,\n\n${data.venueName} aprobó tu cuenta. Ya puedes reservar en línea cuando quieras.\n\nReservar ahora: ${data.bookingUrl}\n\nEquipo de Avoqado`
        break

      case 'REJECTED_CUSTOMER':
      default:
        subject = `Sobre tu cuenta en ${data.venueName}`
        // 🔴 Al rechazado NO se le manda a la página de reservas: mandarlo a una puerta que
        // le van a cerrar es peor que no mandarlo a ningún lado. El CTA lleva a Avoqado.
        ctaLabel = 'Conocer Avoqado'
        ctaUrl = 'https://avoqado.io'
        bodyHtml = `
      <p style="${P}">Hola${data.customerName ? ` ${name}` : ''},</p>
      <p style="${P}">${venue} no habilitó tu cuenta para reservar en línea.</p>
      ${reason ? `<p style="${P}"><strong>Motivo:</strong> ${reason}</p>` : ''}
      <p style="${P}">Si crees que es un error, comunícate directamente con el negocio.</p>`
        text = `Hola,\n\n${data.venueName} no habilitó tu cuenta para reservar en línea.${data.reason ? `\n\nMotivo: ${data.reason}` : ''}\n\nSi crees que es un error, comunícate directamente con el negocio.\n\nEquipo de Avoqado`
        break
    }

    const html = this.buildPlanEmailHtml({ locale: 'es', title: subject, venueName: data.venueName, bodyHtml, ctaLabel, ctaUrl })

    return this.sendEmail({
      to: email,
      subject,
      html,
      text,
      ...(data.idempotencyKey ? { idempotencyKey: data.idempotencyKey } : {}),
    })
  }

  async verifyConnection(): Promise<boolean> {
    if (!resend || !this.isAvailable) {
      return false
    }

    // Resend doesn't have a verify method, just check if client is available
    logger.info('📧 Email service (Resend) is available')
    return true
  }
}

export default new EmailService()

// ===========================
// Referral Program Emails
// ===========================
//
// Two transactional emails for the customer referral program:
//
//   1. sendReferralWelcomeEmail — fires once when a Customer gets a
//      referralCode for the first time. Includes a generated PNG card
//      so the customer can save+share by screenshot, plus a WhatsApp
//      deep link as the primary CTA.
//   2. sendReferralTierUpEmail — fires when a Customer crosses a tier
//      threshold (TIER_1/2/3). Surfaces the coupon code they just
//      unlocked + a tier-up celebration card.
//
// Both functions follow the same fire-and-forget contract as the rest
// of this file: they return `false` on any error so the caller can
// keep moving without losing the parent operation (customer creation,
// order qualification). Callers MUST wrap the call in try/catch as
// well — defense in depth, since a thrown error from satori/resvg
// upstream of `await resend.emails.send(...)` would still propagate.
//
// PNG cards are attached as binary attachments referenced via CID
// (`<img src="cid:tu-codigo-referido.png">`). Most modern clients
// (Gmail web/app, Apple Mail, Outlook 365, Resend's preview) render
// these correctly. Older Outlook desktops fall back to showing the
// attachment as a download — the textual code + WhatsApp CTA still
// work.

/**
 * Locally-scoped HTML escape so we don't depend on the inner
 * `escapeHtml` declared inside `sendNewVenueOnboardingDigest`.
 */
function escapeHtmlForReferralEmail(value: string | null | undefined): string {
  if (!value) return ''
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** Texto simple de una persona → HTML: escapado y con sus renglones. */
const parrafoDeReferidos = (texto: string) => escapeHtmlForReferralEmail(texto).replace(/\r?\n/g, '<br>')

/**
 * Copia de los datos de un correo con cada texto escapado para el HTML (hz:6dab954e:D3): el nombre de quien reserva, un
 * motivo o una nota los escribe una persona y, sin esto, un `<a href>` salía como liga viva en un correo de Avoqado.
 * Recorre objetos simples y listas; números, fechas y lo demás pasan igual.
 */
function escaparTextos<T>(valor: T): T {
  if (typeof valor === 'string') return escapeHtml(valor) as T
  if (Array.isArray(valor)) return valor.map(escaparTextos) as T
  if (valor && Object.getPrototypeOf(valor) === Object.prototype) {
    return Object.fromEntries(Object.entries(valor).map(([k, v]) => [k, escaparTextos(v)])) as T
  }
  return valor
}

export interface SendReferralWelcomeEmailInput {
  to: string
  customerName: string
  venueName: string
  referralCode: string
  newCustomerDiscountPercent: number
  /** Lo que escribió el negocio (`welcomeMessageTemplate`); vacío = el párrafo de siempre. */
  mensaje?: string | null
  /** Pre-generated welcome PNG (1080x1080). */
  cardPng: Buffer
}

export async function sendReferralWelcomeEmail(input: SendReferralWelcomeEmailInput): Promise<boolean> {
  if (!resend) {
    logger.warn('[referral-email] Resend not configured — skipping welcome email')
    return false
  }
  // These two functions bypass EmailService.sendEmail, so they carry their own
  // copy of the undeliverable guard.
  if (!isDeliverableRecipient(input.to, 'sendReferralEmail')) {
    return false
  }
  if (await omitirPorDemo('correo de referidos', input.to)) return false
  try {
    const result = await resend.emails.send({
      from: FROM_EMAIL,
      to: input.to,
      subject: `¡Te damos la bienvenida a ${input.venueName}! Tu código de referido está listo`,
      html: buildWelcomeReferralHtml(input),
      attachments: [
        {
          filename: 'tu-codigo-referido.png',
          content: input.cardPng,
        },
      ],
    })

    if (result.error) {
      logger.error('[referral-email] Failed to send welcome email', { to: input.to, err: result.error })
      return false
    }

    logger.info('[referral-email] Welcome email sent', { to: input.to, resendId: result?.data?.id })
    return true
  } catch (err) {
    logger.error('[referral-email] Failed to send welcome email', { to: input.to, err })
    return false
  }
}

// Los dos textos de siempre se enseñan igual en el panel (`ReferralMessages.tsx` del DASHBOARD): si cambia uno, cambia el otro.
function buildWelcomeReferralHtml(input: SendReferralWelcomeEmailInput): string {
  const entrada =
    mensajeDelNegocio(input.mensaje, { nombre: input.customerName, negocio: input.venueName, codigo: input.referralCode }) ??
    `Ya eres parte de ${input.venueName}. Aquí tienes tu código de referido para compartir con tus amistades y tu familia.`
  // Pre-compose the WhatsApp share message so the CTA can pre-fill it.
  // wa.me reads the `text` query param; URL-encoded UTF-8 ensures
  // accents survive across clients.
  const waMessage = encodeURIComponent(
    `¡Te recomiendo ${input.venueName}! Usa mi código *${input.referralCode}* y te dan ${input.newCustomerDiscountPercent}% en tu primera compra.`,
  )
  return `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:40px 20px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;max-width:600px;">
        <tr><td style="padding:40px 40px 0 40px;text-align:center;">
          <h1 style="margin:0 0 10px 0;font-size:28px;color:#10b981;">¡Te damos la bienvenida, ${escapeHtmlForReferralEmail(input.customerName)}!</h1>
          <p style="margin:0 0 30px 0;font-size:16px;line-height:1.5;color:#555;">${parrafoDeReferidos(entrada)}</p>
        </td></tr>
        <tr><td align="center" style="padding:0 40px;">
          <img src="cid:tu-codigo-referido.png" alt="Tu código de referido" width="320" style="display:block;width:320px;max-width:320px;height:auto;border-radius:12px;" />
        </td></tr>
        <tr><td style="padding:30px 40px 0 40px;text-align:center;">
          <div style="font-size:14px;color:#888;margin-bottom:8px;">Tu código</div>
          <div style="font-family:monospace;font-size:24px;font-weight:bold;letter-spacing:2px;background:#f0fdf4;padding:16px;border-radius:8px;color:#10b981;">${escapeHtmlForReferralEmail(input.referralCode)}</div>
        </td></tr>
        <tr><td style="padding:30px 40px 40px 40px;text-align:center;">
          <a href="https://wa.me/?text=${waMessage}" style="display:inline-block;background:#25d366;color:#fff;padding:14px 32px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:16px;">Compartir por WhatsApp</a>
        </td></tr>
        <tr><td style="padding:0 40px 40px 40px;">
          <p style="margin:0;font-size:14px;line-height:1.5;color:#888;text-align:center;">Cuando una persona use tu código en su primera compra, recibirá ${input.newCustomerDiscountPercent}% de descuento y tú acumulas un referido hacia tus premios.</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`
}

export interface SendReferralTierUpEmailInput {
  to: string
  customerName: string
  venueName: string
  tier: 'TIER_1' | 'TIER_2' | 'TIER_3'
  tierLabel: string
  referralCount: number
  rewardPercent: number
  couponCode: string
  validDays: number
  /** Lo que escribió el negocio (`tierUpMessageTemplate`); vacío = el párrafo de siempre. */
  mensaje?: string | null
  /** Pre-generated tier-up PNG (1080x1080). */
  cardPng: Buffer
}

export async function sendReferralTierUpEmail(input: SendReferralTierUpEmailInput): Promise<boolean> {
  if (!resend) {
    logger.warn('[referral-email] Resend not configured — skipping tier-up email')
    return false
  }
  if (!isDeliverableRecipient(input.to, 'sendReferralEmail')) {
    return false
  }
  if (await omitirPorDemo('correo de referidos', input.to)) return false
  try {
    const result = await resend.emails.send({
      from: FROM_EMAIL,
      to: input.to,
      subject: `¡Lograste ${input.tierLabel} en ${input.venueName}! Aquí está tu premio`,
      html: buildTierUpReferralHtml(input),
      attachments: [
        {
          filename: 'premio-referido.png',
          content: input.cardPng,
        },
      ],
    })

    if (result.error) {
      logger.error('[referral-email] Failed to send tier-up email', { to: input.to, err: result.error })
      return false
    }

    logger.info('[referral-email] Tier-up email sent', { to: input.to, tier: input.tier, resendId: result?.data?.id })
    return true
  } catch (err) {
    logger.error('[referral-email] Failed to send tier-up email', { to: input.to, err })
    return false
  }
}

function buildTierUpReferralHtml(input: SendReferralTierUpEmailInput): string {
  const entrada =
    mensajeDelNegocio(input.mensaje, {
      nombre: input.customerName,
      negocio: input.venueName,
      nivel: input.tierLabel,
      referidos: String(input.referralCount),
      premio: `${input.rewardPercent}%`,
      cupon: input.couponCode,
      dias: String(input.validDays),
    }) ?? `${input.customerName}, refiriste a ${input.referralCount} personas a ${input.venueName}. Aquí tu premio.`
  return `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f5;padding:40px 20px;">
    <tr><td align="center">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;max-width:600px;">
        <tr><td style="padding:40px 40px 0 40px;text-align:center;">
          <h1 style="margin:0 0 10px 0;font-size:28px;color:#10b981;">¡Lograste ${escapeHtmlForReferralEmail(input.tierLabel)}!</h1>
          <p style="margin:0 0 30px 0;font-size:16px;line-height:1.5;color:#555;">${parrafoDeReferidos(entrada)}</p>
        </td></tr>
        <tr><td align="center" style="padding:0 40px;">
          <img src="cid:premio-referido.png" alt="Tu premio de tier" width="320" style="display:block;width:320px;max-width:320px;height:auto;border-radius:12px;" />
        </td></tr>
        <tr><td style="padding:30px 40px 0 40px;text-align:center;">
          <div style="font-size:14px;color:#888;margin-bottom:8px;">Tu cupón</div>
          <div style="font-family:monospace;font-size:22px;font-weight:bold;letter-spacing:2px;background:#f0fdf4;padding:16px;border-radius:8px;color:#10b981;">${escapeHtmlForReferralEmail(input.couponCode)}</div>
          <p style="margin:16px 0 0 0;font-size:14px;color:#888;">${input.rewardPercent}% de descuento · válido ${input.validDays} días</p>
        </td></tr>
        <tr><td style="padding:30px 40px 40px 40px;">
          <p style="margin:0;font-size:14px;line-height:1.5;color:#888;text-align:center;">Menciónalo en tu próxima visita o úsalo en tu próxima reserva. ¡Gracias por confiar en nosotros y por recomendarnos!</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`
}
