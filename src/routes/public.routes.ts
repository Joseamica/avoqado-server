import { getPosAppVersion } from '../controllers/public/posAppVersion.public.controller'
import { publicPosAppVersionQuerySchema } from './superadmin/posAppVersions.schemas'
import documentRequestsRoutes from './public/documentRequests.routes'
import {
  publicOffers as publicHybridOffers,
  publicOffer as publicHybridOffer,
  publicBasicPlan,
  publicPlanOffer,
} from '../controllers/hybridBilling.controller'
import express, { ErrorRequestHandler, RequestHandler, Router } from 'express'
import { soloConAltaConCodigo } from '../config/altaLandingConCodigo'
import { z } from 'zod'
import cors from 'cors'
import crypto from 'crypto'
import rateLimit from 'express-rate-limit'
import { ipDelCliente } from '../utils/clientIp'
import { getPublicReceipt } from '../controllers/public/receipt.public.controller'
import { descargarCobrosParaGoogleAds } from '../controllers/public/googleAdsFeed.public.controller'
import { descargarAppDeCampo } from '../controllers/public/descargaDeCampo.controller'
import {
  autofacturaController,
  getAutofacturaStatusController,
  sendCfdiWhatsAppController,
  downloadCfdiZipController,
} from '../controllers/public/cfdi.public.controller'
import { submitReviewFromReceipt, checkReviewStatus, getReviewForReceipt } from '../controllers/public/receiptReview.public.controller'
import * as reservationPublicController from '../controllers/public/reservation.public.controller'
import * as creditPackPublicController from '../controllers/public/creditPack.public.controller'
import * as customerPortalController from '../controllers/public/customerPortal.public.controller'
import * as otpAuthController from '../controllers/public/otpAuth.public.controller'
import * as paymentLinkPublicController from '../controllers/public/paymentLink.public.controller'
import * as venueCheckoutController from '../controllers/public/venueCheckout.public.controller'
import * as walletPassController from '../controllers/public/walletPass.public.controller'
import * as walletStampsController from '../controllers/public/walletStamps.public.controller'
import * as giftCardPublicController from '../controllers/public/giftCard.public.controller'
import * as workOrderPublicController from '../controllers/public/workOrder.public.controller'
import {
  submitContact,
  submitLabsBrief,
  continuarOnboarding,
  verificarAlta,
  reenviarAlta,
} from '../controllers/public/landing.public.controller'
import * as venueChatController from '../controllers/public/venueChat.public.controller'
import * as tpvOrderPublicController from '../controllers/public/tpvOrder.public.controller'
import { getUnsubscribePage, postUnsubscribe } from '../controllers/public/unsubscribe.public.controller'
import * as customerEmailController from '../controllers/public/customerEmail.public.controller'
import { getPlatformUnsubscribePage, postPlatformUnsubscribe } from '../controllers/public/platformUnsubscribe.public.controller'
import { getPublicPrivacyNotice } from '../controllers/public/privacyNotice.public.controller'
import { assignSerialsPublicSchema, rejectSpeiSchema } from '../schemas/public/tpvOrder.public.schema'
import { aprobarPorLigaSchema } from '../schemas/public/workOrder.public.schema'
import { BadRequestError } from '../errors/AppError'
import { validateRequest } from '../middlewares/validation'
import { receiptReviewSchema } from '../schemas/public/receiptReview.schema'
import {
  limiteContactoPorCorreo,
  limiteContactoPorIp,
  limiteEnviosDeCodigoEnContacto,
  contrasenaValidaEnAlta,
  limiteIntentosDeCodigo,
  limiteDiarioDeIntentosDeCodigoEnAlta,
} from '../middlewares/limitesDeCodigo'
import { paymentLinkMpPaySchema } from '../schemas/public/mercadoPagoPaymentIntent.schema'
import {
  authenticateCustomer,
  authenticateCustomerOptional,
  authenticateCustomerParaCambioDeNumero,
  activarReservasSiFalta,
} from '../middlewares/customerAuth.middleware'
import { resolveVenueBySlug } from '../middlewares/resolveVenueBySlug.middleware'
import * as kioskCheckInController from '../controllers/kiosk/kioskCheckIn.controller'
import { kioskCheckInCors } from '../middlewares/kioskCheckInCors.middleware'
import { checkPublicVenueFeature } from '../middlewares/checkFeatureAccess.middleware'
import { venueChatAuth } from '../middlewares/venueChatAuth.middleware'
import {
  createSessionBodySchema,
  pollMessagesQuerySchema,
  postMessageBodySchema,
  resumeSessionBodySchema,
  sessionParamsSchema,
} from '../schemas/public/venueChat.schema'
import {
  publicVenueParamsSchema,
  publicReservationParamsSchema,
  publicCreateReservationBodySchema,
  publicQuoteAppointmentBodySchema,
  publicCreateHoldBodySchema,
  publicHoldParamsSchema,
  getAvailabilityQuerySchema,
  cancelBodySchema,
  publicDepositCheckoutBodySchema,
  publicRescheduleBodySchema,
  rescheduleAvailabilityQuerySchema,
  rescheduleHoldBodySchema,
} from '../schemas/dashboard/reservation.schema'
import {
  publicPacksParamsSchema,
  publicBalanceQuerySchema,
  publicCheckoutSchema,
  customerLoginSchema,
  customerUpdateProfileSchema,
  otpRequestSchema,
  otpVerifySchema,
  sessionNuevaFichaSchema,
  googleSessionSchema,
  customerPhoneChangeRequestSchema,
  customerPhoneChangeVerifySchema,
  customerMyListSchema,
  customerClassReservationsSchema,
  customerGiftCardClaimSchema,
} from '../schemas/dashboard/creditPack.schema'
import { giftCardClaimRateLimiters } from '../middlewares/gift-card-lookup-rate-limit.middleware'
import { autofacturaSchema } from '../schemas/dashboard/cfdi.schema'
import {
  publicShortCodeSchema,
  publicCheckoutSchema as plCheckoutSchema,
  publicChargeSchema,
  publicSessionSchema,
  publicStripeCheckoutSchema,
  publicStripePaymentIntentSchema,
  publicSendReceiptWhatsappSchema,
  publicSendReceiptEmailSchema,
} from '../schemas/dashboard/paymentLink.schema'
import {
  venueCheckoutInfoSchema,
  venueStripeIntentSchema,
  venueMpIntentSchema,
  venueMpPaySchema,
  venueCheckoutSessionSchema,
} from '../schemas/public/venueCheckout.schema'

import * as passkitController from '../controllers/public/passkit.public.controller'
import { getFeaturedLaunchOffer, getLaunchOffer } from '../controllers/public/launchOffer.public.controller'
import { optionalLaunchCampaignCode, utmSchema } from '../schemas/acquisition.schema'
import { featuredVerticalParams, LANDING_SLUG_RE } from '../services/launchCampaigns/launchCampaign.schema'
import { featureCatalogQuery } from '../services/launchCampaigns/featureCatalog.service'
import { getFeatureCatalog } from '../controllers/public/featureCatalog.public.controller'
import { getPriceList, postPriceSelection } from '../controllers/public/priceList.public.controller'
import onlineOrderingPublicRoutes from './public/onlineOrdering.public.routes'
import { negocioPorLigaDePago, negocioPorReciboDigital, negocioPorSlug } from '../middlewares/negocioDeRutaPublica.middleware'
import { fichaJuntadaEnRuta } from '../middlewares/fichaJuntada.middleware'

const router = Router()
// hz:95925cb6:D13: leer una ficha juntada lleva a la que quedó; cambiarla a mano responde «Ábrela de nuevo» (409).
router.param('customerId', fichaJuntadaEnRuta)

// El negocio de cada ruta pública entra al contexto en cuanto la URL lo identifica (logs y candado de negocios demo).
router.param('venueSlug', negocioPorSlug)
router.param('shortCode', negocioPorLigaDePago)
router.param('accessKey', negocioPorReciboDigital)
router.use('/document-requests', documentRequestsRoutes)

// ── Tarjetas de regalo: la página pública del regalo (1b S6) ───────────────────────────────────────────────────────────
// 🔴 VA ANTES DEL COMODÍN DE ABAJO, a propósito (K-2). `cors({ origin: '*' })` contesta los OPTIONS de TODO el router y le
// pondría `*` a esta ruta, que enseña el código de la tarjeta. Aquí el GET termina la respuesta antes de llegar al comodín, y
// el OPTIONS lo resuelve su propio `cors` (204) sin pasar por el límite: el preflight no cuenta.
// 🔴 El límite lleva su propia llave: `porVisitante` es un `const` de más abajo y usarlo aquí revienta al cargar (B-S6 1).
// Nombres de Cloudflare Pages medidos el 21-oct (dig y la página que sirven: «Pago seguro — Avoqado»): `avoqado-checkout` y
// `avoqado-checkout-staging`, sin sufijo. `*.pages.dev` es un espacio GLOBAL (el panel quedó en `-4wx`, ver `corsOptions.ts`):
// si un proyecto cambia de nombre, se vuelve a medir antes de tocar esto.
export const ORIGENES_DE_LA_PAGINA_DE_COBRO: Array<string | RegExp> = [
  'https://pay.avoqado.io',
  /^https:\/\/[a-z0-9-]+\.avoqado-checkout\.pages\.dev$/,
  /^https:\/\/[a-z0-9-]+\.avoqado-checkout-staging\.pages\.dev$/,
  'http://localhost:5174',
]
const corsDeLaPaginaDelRegalo = cors({ origin: ORIGENES_DE_LA_PAGINA_DE_COBRO, methods: ['GET', 'OPTIONS'], credentials: false })
const regaloLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  keyGenerator: req => ipDelCliente(req) || 'desconocida',
  standardHeaders: true,
  legacyHeaders: false,
  // El 429 también en el sobre JSON de la API y en español (el texto por omisión es inglés y plano).
  message: {
    success: false,
    code: 'RATE_LIMIT_EXCEEDED',
    message: 'Demasiadas consultas seguidas. Espera un minuto e inténtalo de nuevo.',
  },
})
router.options('/gift-cards/:pageToken', corsDeLaPaginaDelRegalo)
router.get('/gift-cards/:pageToken', corsDeLaPaginaDelRegalo, regaloLimit, giftCardPublicController.getPaginaDelRegalo)
// 🔴 S6 m2: un token con un `%` suelto (`…/<token>%`) no se puede decodificar. Express 4 lanza `URIError` («Failed to decode
// param '<token>%'», `status` 400) al CASAR estas dos rutas, antes de su CORS, su límite y su controller, y el manejador global
// lo escribiría —con el token en el mensaje— a nivel `error` y contestaría 500. Aquí se contesta como cualquier token mal
// formado (S-11), con sus encabezados y su CORS propio, y sin log: el mensaje no se escribe en ningún lado y la URL ya sale
// tapada en el log de peticiones. Sólo ESE error: cualquier otro (el del controller, p. ej.) sigue al manejador global.
const tokenQueNoSeDecodifica: ErrorRequestHandler = (err, req, res, next) => {
  if (!(err instanceof URIError) || (err as { status?: number }).status !== 400) return next(err)
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' })
  corsDeLaPaginaDelRegalo(req, res, errDelCors =>
    errDelCors ? next(errDelCors) : res.json({ success: true, data: { disponible: false } }),
  )
}
router.use('/gift-cards', tokenQueNoSeDecodifica)

// ── Encargos: la página donde el cliente ve su cotización y la aprueba ──────────────────────────────────────────────────
// También antes del comodín, y con los mismos orígenes: es la misma página de cobro. Encabezados, CORS y límites van en el prefijo,
// antes de leer la liga: así los lleva toda respuesta y también cuentan las ligas que no abren. El preflight termina en el CORS.
const limiteDelEncargo = (max: number, cuenta: (metodo: string) => boolean) =>
  rateLimit({
    windowMs: 60_000,
    max,
    skip: req => !cuenta(req.method),
    keyGenerator: req => ipDelCliente(req) || 'desconocida',
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiadas consultas seguidas. Espera un minuto e inténtalo de nuevo.',
    },
  })
router.param('workOrderToken', workOrderPublicController.negocioDelEncargo)
router.use(
  '/work-orders',
  workOrderPublicController.sinGuardarNiIndexar,
  cors({ origin: ORIGENES_DE_LA_PAGINA_DE_COBRO, methods: ['GET', 'POST', 'OPTIONS'], credentials: false }),
  limiteDelEncargo(60, metodo => metodo !== 'POST'),
  limiteDelEncargo(10, metodo => metodo === 'POST'),
)
router.get('/work-orders/:workOrderToken', workOrderPublicController.getEncargo)
router.post('/work-orders/:workOrderToken/approve', validateRequest(aprobarPorLigaSchema), workOrderPublicController.aprobarEncargo)
router.use('/work-orders', workOrderPublicController.nadaMas, workOrderPublicController.ligaIlegible)

// Wildcard CORS for public endpoints — no credentials needed, safe for embedding
router.use(
  cors({ origin: '*', credentials: false, methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'], exposedHeaders: ['x-customer-session'] }),
)

// Rate limiting: read endpoints (60 req/min), write (5 req/min), cancel (10 req/min)
//
// 🔴 S14 (medido 2026-09-17): TODOS llaveaban por el `req.ip` por defecto, que en producción es
// SIEMPRE un borde de Cloudflare compartido — el 100 % de ~22 000 peticiones medidas en 24 h. O sea
// que «5 por minuto» eran 5 para TODOS los visitantes de esa región, no 5 por persona. Se llavean
// por la IP REAL del visitante. Detalle y el límite declarado: `utils/clientIp`.
const porVisitante = (req: Parameters<typeof ipDelCliente>[0]) => ipDelCliente(req) || 'desconocida'
const readLimit = rateLimit({ windowMs: 60_000, max: 60, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// D10 (founder 16-nov, «~100 por minuto»): las lecturas del portal de la clienta (el negocio, su cuenta, sus paquetes y listas)
// tienen su propio tope. Al abrir, cada persona hace 3; con `readLimit` (60) cabían ~20 alumnas por minuto en el WiFi del estudio.
const portalReadLimit = rateLimit({ windowMs: 60_000, max: 300, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
const writeLimit = rateLimit({ windowMs: 60_000, max: 5, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
const cancelLimit = rateLimit({ windowMs: 60_000, max: 10, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// Asistencia verificada (hallado en la D3, 16-nov): toda la clase llega por el WiFi del estudio, o sea por UNA IP. Con
// `writeLimit` (5 por minuto por IP, compartido con pedir el código) la sexta alumna del minuto recibía 429 y su celular
// decía «Sin conexión». Las llegadas exigen sesión de clienta y las firmas malas ya se cuentan aparte (10 y se bloquea),
// así que aquí sólo va un techo por IP, el mismo de `/contact`.
const checkInLimit = rateLimit({ windowMs: 60_000, max: 120, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// Entrar con código (founder, 16-nov, «A: subir a 30»): alumnas SIN sesión llegan juntas por el WiFi del estudio, o sea por
// UNA IP. Pedir el código iba en `writeLimit` (5 por minuto por IP) y verificarlo + crear la ficha en `authLimit` (10, entonces compartido
// con Google): la sexta del minuto se frenaba. Topes propios por IP: 30 códigos por minuto, y 60 para verificar y crear la ficha
// (dos pasos por persona). «Cambiar mi número» gasta del mismo cupo de 30 (y conserva su 5 de `writeLimit`). Lo demás no cambia: por teléfono, un código cada 30 s y su tope por hora; por reto, sus intentos.
const otpRequestLimit = rateLimit({ windowMs: 60_000, max: 30, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
const otpAccessLimit = rateLimit({ windowMs: 60_000, max: 60, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// Entrar con Google (hz:fdfb76ce:D1): con los 10 de `authLimit`, la clienta 11 del WiFi no entraba a comprar. Cupo propio, para no quitarle
// lugar a quien entra con código.
const googleLimit = rateLimit({ windowMs: 60_000, max: 60, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// Reservar (hz:a71fa74a:D2): apartar el horario y reservar gastaban de `writeLimit` (5 por IP), y la tercera clienta del minuto en el
// mismo WiFi se quedaba sin cita. UN cupo para los tres pasos: apartar, soltar (cambiar de horario; con los 10 de `cancelLimit` la página
// no la dejaba seguir) y reservar. 60 = dos pasos por persona, ~30 personas por minuto, como `otpAccessLimit`.
// También pagar el anticipo que pidió el personal (hz:0e9fdf20:D1): en el WiFi del negocio comparten IP.
const reservaLimit = rateLimit({
  windowMs: 60_000,
  max: 60,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMIT_EXCEEDED',
    message: 'Hay mucho movimiento en este momento. Espera un minuto y vuelve a intentar.',
  },
})
// Pagar en línea, con una liga o en la página de cobro del negocio (hz:37752219:D5). En el WiFi de un local todos comparten IP, y con
// `writeLimit` (5 por IP) la segunda o tercera persona del minuto no podía pagar. `pagoReadLimit`, `pagoLimit` y `estadoDelPagoLimit` sólo paran
// una avalancha: llevan el doble de lo que hacen 25 personas en un minuto.
const muchoMovimiento = {
  success: false,
  code: 'RATE_LIMIT_EXCEEDED',
  message: 'Hay mucho movimiento en este momento. Espera un minuto y vuelve a intentar.',
}
// Mover la cita (hz:fdfb76ce:D1): apartar la hora nueva y confirmar. Cupo propio, con holgura para 25 personas que cambian de opinión: en el
// de reservar, quien ya había apartado se podía quedar sin confirmar. Lo que lee la página para reservar o mover (horarios, cotización y la
// reserva; unas 5 lecturas por persona, y una más por cada fecha que mira) sale de su propio cupo, como `portalReadLimit`.
const cambioLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  message: muchoMovimiento,
})
const reservaReadLimit = rateLimit({
  windowMs: 60_000,
  max: 300,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  message: muchoMovimiento,
})
// Abrir la liga.
const pagoReadLimit = rateLimit({
  windowMs: 60_000,
  max: 300,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  message: muchoMovimiento,
})
// Preparar el pago (la página lo repite con cada dígito del importe y de la propina: hasta 12 por persona), pagar y pedir el recibo.
// También comprar un paquete de clases (hz:fdfb76ce:D1): sólo abre la página de Stripe, y la tarjeta va directo con ellos.
const pagoLimit = rateLimit({
  windowMs: 60_000,
  max: 600,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  message: muchoMovimiento,
})
// «¿Cómo va mi pago?»: la página pregunta cada 2 s, hasta 30 veces. Aparte, para que quien espera su SPEI no le quite a otro el abrir su liga.
const estadoDelPagoLimit = rateLimit({
  windowMs: 60_000,
  max: 1800,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  message: muchoMovimiento,
})
// 🔴 Quien prueba tarjetas robadas: en las rutas donde viaja una tarjeta cuenta SÓLO lo que no se cobró, con un cupo para todas. 50 en 10
// minutos son los mismos 5 por minuto de `writeLimit`. Un pago bueno ocupa un lugar mientras el banco contesta y luego lo regresa; lo que este
// mismo tope frenó también, para no alargarle el castigo a toda la red. Mercado Pago contesta 201 aunque el banco diga que no: el controlador lo
// marca en `sinCobrar`. SPEI y OXXO no llevan tarjeta. Con Stripe la tarjeta no pasa por aquí: la frena Stripe.
const tarjetasSinCobrarLimit = rateLimit({
  windowMs: 10 * 60_000,
  max: 50,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => (res.statusCode < 400 && !res.locals.sinCobrar) || res.statusCode === 429,
  skip: req => /\/mp-pay\/?$/i.test(req.path) && !req.body?.token && ['oxxo', 'clabe'].includes(req.body?.paymentMethodId),
  message: { ...muchoMovimiento, message: 'Demasiados intentos sin cobrarse. Espera unos minutos y vuelve a intentar.' },
})
// Cada recibo manda un WhatsApp o un correo a donde diga quien pagó: el tope es por PAGO, para que uno solo no sirva para mandar muchos.
const reciboLimit = rateLimit({
  windowMs: 60_000,
  max: 5,
  keyGenerator: req => req.body.sessionId,
  standardHeaders: true,
  legacyHeaders: false,
  message: { ...muchoMovimiento, message: 'Ya pediste varios recibos de este pago. Espera un minuto y vuelve a intentar.' },
})
const authLimit = rateLimit({ windowMs: 60_000, max: 10, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// El actualizador del POS: cada aparato pregunta al abrir y al volver la red; 120 por minuto por visitante.
const posAppVersionLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
})
// La oferta de lanzamiento la consulta la LANDING desde un servidor de Cloudflare, así que
// muchísimas visitas comparten pocas IPs de salida. Con `readLimit` (60/min) el destino del
// CTA pagado se apagaría solo en cuanto el anuncio funcionara — el peor momento posible.
const offerReadLimit = rateLimit({ windowMs: 60_000, max: 600, standardHeaders: true, legacyHeaders: false })

// Google Ads recoge aquí cada día los primeros cobros (hz:9401be1e:D1). Con usuario y contraseña; el límite frena quien adivine.
router.get('/conversiones/google-ads.csv', readLimit, descargarCobrosParaGoogleAds)

router.get('/feature-catalog', offerReadLimit, validateRequest(z.object({ query: featureCatalogQuery })), getFeatureCatalog)
router.get('/pos-app-version', posAppVersionLimit, validateRequest(publicPosAppVersionQuerySchema), getPosAppVersion)
router.get('/hybrid-offers', offerReadLimit, publicHybridOffers)
router.get('/basic-plan', offerReadLimit, publicBasicPlan)
// /presentacion/precios del DASHBOARD: precios de lista vivos del SUPERADMIN (spec 2026-10-26-presentacion-de-precios).
router.get('/price-list', offerReadLimit, getPriceList)
router.get('/hybrid-offers/:slug', offerReadLimit, publicHybridOffer)
// Planes editables (B4): la lectura pública de los planes pagados (correos, DASHBOARD, presentación). 🔴 Su propia instancia de
// `rateLimit`: cada instancia lleva su cuenta, así que 600 lecturas de aquí nunca le dan 429 a `/price-list` ni a las ofertas.
const planOfferReadLimit = rateLimit({
  windowMs: 60_000,
  max: 600,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
})
router.get('/plan-offer', planOfferReadLimit, publicPlanOffer)

// CFDI stamping costs money — tight per-IP cap to prevent abuse
const cfdiLimit = rateLimit({ windowMs: 60_000, max: 5, keyGenerator: porVisitante, standardHeaders: true, legacyHeaders: false })
// Second limiter keyed on the receipt accessKey: no single ticket can be hammered regardless of IP.
// Mitigates wallet-drain + slot-denial velocity (e.g. a customer double-tapping the autofactura button).
const cfdiPerKeyLimit = rateLimit({
  windowMs: 60_000,
  max: 3,
  keyGenerator: req => (req.params as any).accessKey ?? porVisitante(req),
  standardHeaders: true,
  legacyHeaders: false,
})

// Pedidos en línea (tienda del restaurante): /venues/:venueSlug/ordering/*
router.use('/venues/:venueSlug/ordering', onlineOrderingPublicRoutes)

// Digital Receipt routes
router.get('/receipt/:accessKey', getPublicReceipt)
// App de campo: la liga de primera instalación (siempre la última versión de producción de ANDROID_CAMPO).
router.get('/campo/descargar', readLimit, descargarAppDeCampo)

// CFDI autofactura (Flow A) — customer self-service invoice from receipt page
// Both cfdiLimit (per-IP) and cfdiPerKeyLimit (per-accessKey) must pass to reach the controller.
router.post('/receipt/:accessKey/cfdi', cfdiLimit, cfdiPerKeyLimit, validateRequest(autofacturaSchema), autofacturaController)
router.get('/receipt/:accessKey/cfdi', readLimit, getAutofacturaStatusController)
// Send the stamped factura to a WhatsApp number (rate-limited like the stamp itself).
router.post('/receipt/:accessKey/cfdi/whatsapp', cfdiLimit, cfdiPerKeyLimit, sendCfdiWhatsAppController)
// Download a single .zip with the factura's PDF + XML.
router.get('/receipt/:accessKey/cfdi/download', readLimit, downloadCfdiZipController)

// Receipt Review routes
// Tope por TICKET y no por persona: las terminales de un negocio, y sus clientes en el WiFi del local, salen por la misma IP.
const calificacionLimit = rateLimit({
  windowMs: 60_000,
  max: 30,
  keyGenerator: req => (req.params as any).accessKey ?? porVisitante(req),
  standardHeaders: true,
  legacyHeaders: false,
})
router.post('/receipt/:accessKey/review', calificacionLimit, validateRequest(receiptReviewSchema), submitReviewFromReceipt)
router.get('/receipt/:accessKey/review/status', calificacionLimit, checkReviewStatus)
router.get('/receipt/:accessKey/review', calificacionLimit, getReviewForReceipt)

// ---- Public Reservation / Booking Routes (unauthenticated) ----

// Plan-tier gate (RESERVATIONS · Pro) — CREATE-NEW-booking surface ONLY.
// GOLDEN RULE: never gate manage-existing flows (magic-link :cancelSecret
// cancel/reschedule, customer portal/login/OTP, balance reads) — a customer who
// already booked must always be able to manage that booking, regardless of the
// venue's current plan. The 403 wording is CUSTOMER-facing: it's the venue's
// plan, not the customer's, so it never mentions plans or upgrades.
const requireReservationsPlan = checkPublicVenueFeature(
  'RESERVATIONS',
  'Este negocio no tiene reservaciones en línea disponibles por el momento.',
)

router.get(
  '/venues/:venueSlug/info',
  portalReadLimit,
  validateRequest(z.object({ params: publicVenueParamsSchema })),
  reservationPublicController.getVenueInfo,
)

router.get(
  '/venues/:venueSlug/availability',
  reservaReadLimit,
  requireReservationsPlan,
  validateRequest(z.object({ params: publicVenueParamsSchema, query: getAvailabilityQuerySchema })),
  reservationPublicController.getAvailability,
)

// Fase 0.B: el venue se resuelve ANTES de la identidad (el slug manda sobre el token), y
// la identidad ANTES del plan (401 de "no eres tú" gana a 403 de "este venue no tiene PRO").
// Cualquier Authorization presente se valida; sin header sigue siendo invitado.
router.post(
  '/venues/:venueSlug/reservations',
  reservaLimit,
  resolveVenueBySlug,
  authenticateCustomerOptional,
  activarReservasSiFalta,
  requireReservationsPlan,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: publicCreateReservationBodySchema })),
  reservationPublicController.createReservation,
)

// hz:cf6cbc51:D1: lo que la cita paga hoy y en la cita, calculado por el SERVIDOR (la página sólo lo enseña). Sólo lee.
router.post(
  '/venues/:venueSlug/reservations/quote',
  reservaReadLimit,
  requireReservationsPlan,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: publicQuoteAppointmentBodySchema })),
  reservationPublicController.quoteAppointment,
)

// Slot hold (Square "Cita reservada durante 9:56" countdown). Minting belongs
// to the paid create flow; releasing is deliberately ungated so a downgraded
// venue cannot strand capacity until TTL.
// Fase 1: el hold aparta capacidad, así que pasa por el gate de aprobación — y para eso
// necesita identidad. Mismo orden EXACTO que crear reserva, y los tres pasos importan:
// 🔴 `resolveVenueBySlug` va PRIMERO. Sin él, `authenticateCustomer*` no tiene contra qué
// venue validar el token y responde 500 `CUSTOMER_AUTH_INTERNAL` — la ruta se cae para
// TODOS, con o sin sesión. Lo cazó /full-testing con un cliente real; los tests unitarios
// no lo ven porque montan el controlador sin la cadena de middlewares.
// Después la identidad, y al final el plan: el 401 de "no eres tú" gana al 403 de "este
// venue no tiene PRO".
router.post(
  '/venues/:venueSlug/reservations/hold',
  reservaLimit,
  resolveVenueBySlug,
  authenticateCustomerOptional,
  activarReservasSiFalta,
  requireReservationsPlan,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: publicCreateHoldBodySchema })),
  reservationPublicController.createHold,
)
router.delete(
  '/venues/:venueSlug/reservations/hold/:holdId',
  reservaLimit,
  validateRequest(z.object({ params: publicHoldParamsSchema })),
  reservationPublicController.cancelHold,
)

router.get(
  '/venues/:venueSlug/reservations/:cancelSecret',
  reservaReadLimit,
  validateRequest(z.object({ params: publicReservationParamsSchema })),
  reservationPublicController.getReservation,
)

router.post(
  '/venues/:venueSlug/reservations/:cancelSecret/cancel',
  cancelLimit,
  validateRequest(z.object({ params: publicReservationParamsSchema, body: cancelBodySchema })),
  reservationPublicController.cancelReservation,
)

// hz:0e9fdf20:D1: pagar el anticipo que pidió el personal. Sin exigir el plan, como ver y cancelar: la cita ya existe.
router.post(
  '/venues/:venueSlug/reservations/:cancelSecret/deposit/checkout',
  reservaLimit,
  validateRequest(z.object({ params: publicReservationParamsSchema, body: publicDepositCheckoutBodySchema })),
  reservationPublicController.payRequestedDeposit,
)

// Appointment reschedule sub-flow (scoped by cancelSecret; self-exclusion server-side).
// Registered before the bare /reschedule POST is irrelevant (distinct path segments),
// but kept together for readability.
router.get(
  '/venues/:venueSlug/reservations/:cancelSecret/reschedule/availability',
  reservaReadLimit,
  requireReservationsPlan,
  validateRequest(z.object({ params: publicReservationParamsSchema, query: rescheduleAvailabilityQuerySchema })),
  reservationPublicController.getRescheduleAvailability,
)
router.post(
  '/venues/:venueSlug/reservations/:cancelSecret/reschedule/hold',
  cambioLimit,
  requireReservationsPlan,
  validateRequest(z.object({ params: publicReservationParamsSchema, body: rescheduleHoldBodySchema })),
  reservationPublicController.createRescheduleHold,
)
// Fase 0.B: la autorización sigue siendo `cancelSecret`; la identidad opcional va SÓLO para
// rechazar un Authorization presente pero inválido/ajeno (nunca degradar a invitado en silencio).
router.post(
  '/venues/:venueSlug/reservations/:cancelSecret/reschedule',
  cambioLimit,
  resolveVenueBySlug,
  authenticateCustomerOptional,
  activarReservasSiFalta,
  validateRequest(z.object({ params: publicReservationParamsSchema, body: publicRescheduleBodySchema })),
  reservationPublicController.rescheduleReservation,
)

// ---- Public Credit Pack / Bundle Routes (unauthenticated) ----

router.get(
  '/venues/:venueSlug/credit-packs',
  portalReadLimit,
  validateRequest(publicPacksParamsSchema),
  creditPackPublicController.getAvailablePacks,
)

// Fase 0.B: el balance es dato de CUENTA → sesión obligatoria (el slug manda sobre el
// token). Sin plan gate: es lectura manage-existing (regla de oro de arriba).
router.get(
  '/venues/:venueSlug/credit-packs/balance',
  portalReadLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  activarReservasSiFalta,
  validateRequest(publicBalanceQuerySchema),
  creditPackPublicController.getCustomerBalance,
)

// Checkout is a PRE-PAYMENT to book (create-flow surface) → gated. The pack
// LIST + BALANCE reads above stay UNGATED: existing credit holders must always
// be able to see what they already paid for, regardless of the venue's plan.
// Fase 0.B: con sesión, la compra se liga al customer del token (el email del body no manda).
// Sin header sigue siendo checkout de invitado.
router.post(
  '/venues/:venueSlug/credit-packs/:packId/checkout',
  pagoLimit,
  resolveVenueBySlug,
  authenticateCustomerOptional,
  activarReservasSiFalta,
  requireReservationsPlan,
  validateRequest(publicCheckoutSchema),
  creditPackPublicController.createCheckout,
)

// ---- Kiosco: la página del celular que confirma la compra de un paquete (30-nov) ----
//
// Stripe regresa a la alumna a `/<slug>/compra?s=<id de la sesión>`. Sin sesión de cliente: la llave es el id de la sesión de
// Stripe, y sólo contesta compras del KIOSCO de esa sucursal durante 48 h (el servicio). Tope propio por IP: toda la clase llega
// por el WiFi del estudio y la página pregunta cada 2 s durante un minuto (~30 por alumna).
const packPurchaseReadLimit = rateLimit({
  windowMs: 60_000,
  max: 120,
  keyGenerator: porVisitante,
  standardHeaders: true,
  legacyHeaders: false,
})
router.get('/venues/:venueSlug/pack-purchase/:sessionId', packPurchaseReadLimit, creditPackPublicController.getKioskPurchase)

// ---- Kiosco: consumir el reto de check-in desde el teléfono del cliente (Fase 5) ----
//
// 🔴 CORS ACOTADO, a diferencia del resto de /public (que es `origin: '*'` para poder
// embeberse en cualquier sitio). Aquí no: este endpoint actúa sobre una sesión de cliente
// autenticada, así que un `*` dejaría a cualquier página ajena dispararlo con la sesión
// de quien la visite. Sólo el widget.
router.post(
  '/venues/:venueSlug/customer/checkin/:challengeId',
  kioskCheckInCors,
  checkInLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  activarReservasSiFalta,
  kioskCheckInController.consumeChallenge,
)

// Asistencia verificada (16-nov): el QR que firma el propio kiosco (rota cada 30 s, sirve a toda la fila y sin internet
// en el local). Mismas guardas que el reto: CORS acotado al widget y sesión de cliente obligatoria.
router.options('/venues/:venueSlug/customer/checkin-qr', kioskCheckInCors)
router.post(
  '/venues/:venueSlug/customer/checkin-qr',
  kioskCheckInCors,
  checkInLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  activarReservasSiFalta,
  kioskCheckInController.consumeQr,
)

// ---- Customer Portal (authenticated) ----

// Toda cuenta nueva se crea con código (seguridad, 1-oct): esta ruta sólo responde, igual siempre, para páginas viejas en caché.
router.post('/venues/:venueSlug/customer/register', authLimit, customerPortalController.register)

router.post('/venues/:venueSlug/customer/login', authLimit, validateRequest(customerLoginSchema), customerPortalController.login)

// Fase 0.B: el slug manda. Antes el portal usaba sólo el venue del JWT e ignoraba la URL.
router.get(
  '/venues/:venueSlug/customer/portal',
  portalReadLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  activarReservasSiFalta,
  customerPortalController.getPortal,
)

// Sus clases reservadas en la ventana del horario (mismas dateFrom/dateTo): «Reservada» en el horario y «¿sí quedó?» tras un error
// de red. El mismo cerco que el portal; sin el candado de plan: leer lo ya reservado nunca se bloquea.
router.get(
  '/venues/:venueSlug/customer/class-reservations',
  portalReadLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  activarReservasSiFalta,
  validateRequest(customerClassReservationsSchema),
  customerPortalController.listMyClassReservations,
)

router.patch(
  '/venues/:venueSlug/customer/profile',
  writeLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  activarReservasSiFalta,
  validateRequest(customerUpdateProfileSchema),
  customerPortalController.updateProfile,
)

// S8 (P2-1): cambiar de número. Nunca editando el campo (`customer/profile` lo sigue prohibiendo): se prueba el nuevo con su código.
// También manda un código por WhatsApp: gasta del MISMO cupo que entrar con código, para que el total por IP siga en 30.
router.post(
  '/venues/:venueSlug/customer/phone/request',
  writeLimit,
  otpRequestLimit,
  resolveVenueBySlug,
  authenticateCustomerParaCambioDeNumero,
  validateRequest(customerPhoneChangeRequestSchema),
  customerPortalController.requestPhoneChange,
)
router.post(
  '/venues/:venueSlug/customer/phone/verify',
  authLimit,
  resolveVenueBySlug,
  authenticateCustomerParaCambioDeNumero,
  validateRequest(customerPhoneChangeVerifySchema),
  customerPortalController.verifyPhoneChange,
)

// S13 (P2-6): «Mi cuenta» por páginas (el portal trae la primera de cada una) y «Guardar en mi cuenta». El slug manda, como el portal.
router.get(
  '/venues/:venueSlug/customer/orders',
  portalReadLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  validateRequest(customerMyListSchema),
  customerPortalController.listMyOrders,
)
router.get(
  '/venues/:venueSlug/customer/gift-cards',
  portalReadLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  validateRequest(customerMyListSchema),
  customerPortalController.listMyGiftCards,
)
router.get(
  '/venues/:venueSlug/customer/discounts',
  portalReadLimit,
  resolveVenueBySlug,
  authenticateCustomer,
  validateRequest(customerMyListSchema),
  customerPortalController.listMyDiscounts,
)
// R2 (codex-s13-r2 #1, r3 #2): sus límites propios reemplazan a `writeLimit` (sólo IP, compartido entre negocios y en inglés). Antes de
// tocar la base, un cupo de FALLOS por IP real (los slugs inventados se suman ahí); luego negocio + IP y negocio + clienta.
router.post(
  '/venues/:venueSlug/customer/gift-cards/claim',
  giftCardClaimRateLimiters.fallosPorIp,
  resolveVenueBySlug,
  giftCardClaimRateLimiters.porIp,
  authenticateCustomer,
  giftCardClaimRateLimiters.porClienta,
  validateRequest(customerGiftCardClaimSchema),
  customerPortalController.claimGiftCard,
)

// ---- Passwordless OTP login (WhatsApp / email) ----

router.post(
  '/venues/:venueSlug/auth/otp/request',
  otpRequestLimit,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: otpRequestSchema })),
  otpAuthController.requestOtp,
)
router.post(
  '/venues/:venueSlug/auth/otp/verify',
  otpAccessLimit,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: otpVerifySchema })),
  otpAuthController.verifyOtp,
)
// S7 (P2-1): «no, soy nueva» con la prueba del contacto, y Google de respaldo. El slug manda (el controller resuelve el venue).
router.post(
  '/venues/:venueSlug/auth/session/nueva-ficha',
  otpAccessLimit,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: sessionNuevaFichaSchema })),
  otpAuthController.crearFichaNueva,
)
router.post(
  '/venues/:venueSlug/auth/google',
  googleLimit,
  validateRequest(z.object({ params: publicVenueParamsSchema, body: googleSessionSchema })),
  otpAuthController.entrarConGoogle,
)

// ---- Public Payment Link Routes (unauthenticated) ----

router.get(
  '/payment-links/:shortCode',
  pagoReadLimit,
  validateRequest(publicShortCodeSchema),
  paymentLinkPublicController.resolvePaymentLink,
)

router.post(
  '/payment-links/:shortCode/checkout',
  pagoLimit,
  tarjetasSinCobrarLimit,
  validateRequest(plCheckoutSchema),
  paymentLinkPublicController.createCheckout,
)

// Stripe Connect hosted-checkout flow. Returns a redirect URL the public
// checkout site sends the customer to — application_fee_amount (Avoqado's
// margin) is automatically applied based on the merchant's platformFeeBps.
router.post(
  '/payment-links/:shortCode/stripe-checkout',
  pagoLimit,
  validateRequest(publicStripeCheckoutSchema),
  paymentLinkPublicController.createStripeCheckout,
)

// Stripe Elements (inline) flow — customer stays on pay.avoqado.io and pays
// via embedded Stripe Elements. Returns clientSecret to confirm on the frontend.
router.post(
  '/payment-links/:shortCode/payment-intent',
  pagoLimit,
  validateRequest(publicStripePaymentIntentSchema),
  paymentLinkPublicController.createStripePaymentIntent,
)

// Mercado Pago Bricks (inline) flow — customer stays on pay.avoqado.io and pays
// via embedded MP Brick (analog of Stripe Elements). Returns publicKey +
// sessionId so the frontend SDK can initialize and tokenize the card in-iframe.
router.post('/payment-links/:shortCode/mp-payment-intent', pagoLimit, paymentLinkPublicController.createMercadoPagoPaymentIntent)

// hz:3e3883b6:D5: si la revisión no pasa, el pago ni salió. Se dice con el código que la página entiende, para que deje corregirlo.
const datosDelPagoConMp = (schema: Parameters<typeof validateRequest>[0]): RequestHandler => {
  const validar = validateRequest(schema)
  return (req, res, next) =>
    void validar(req, res, error => {
      if (!(error instanceof BadRequestError)) return next(error)
      const motivo = error.message.replace('Error de validación: ', '')
      next(new BadRequestError(`${motivo}. No se te cobró: revísalo e inténtalo otra vez.`, 'PAYMENT_DATA_REJECTED'))
    })
}

// Brick onSubmit callback — receives the tokenized card from the Brick frontend
// and creates the MP payment with application_fee on the seller's account.
router.post(
  '/payment-links/:shortCode/mp-pay',
  pagoLimit,
  tarjetasSinCobrarLimit,
  datosDelPagoConMp(paymentLinkMpPaySchema),
  paymentLinkPublicController.executeMercadoPagoPayment,
)

router.post(
  '/payment-links/:shortCode/charge',
  pagoLimit,
  tarjetasSinCobrarLimit,
  validateRequest(publicChargeSchema),
  paymentLinkPublicController.completeCharge,
)

router.get(
  '/payment-links/:shortCode/session/:sessionId',
  estadoDelPagoLimit,
  validateRequest(publicSessionSchema),
  paymentLinkPublicController.getSessionStatus,
)

router.post(
  '/payment-links/:shortCode/send-receipt-whatsapp',
  pagoLimit,
  validateRequest(publicSendReceiptWhatsappSchema),
  reciboLimit,
  paymentLinkPublicController.sendReceiptWhatsapp,
)

router.post(
  '/payment-links/:shortCode/send-receipt-email',
  pagoLimit,
  validateRequest(publicSendReceiptEmailSchema),
  reciboLimit,
  paymentLinkPublicController.sendReceiptEmail,
)

// ---- Public Venue Checkout Routes (unauthenticated) ----
// Powers the embeddable checkout widget. Charges go directly to a venue's
// connected processor with a host/customer-provided amount — no payment link.

router.get(
  '/venues/:venueSlug/checkout-info',
  pagoReadLimit,
  validateRequest(venueCheckoutInfoSchema),
  venueCheckoutController.getCheckoutInfo,
)

// ==========================================
// CREDENCIAL DE CLIENTE — Apple Wallet
// ==========================================
// Publica porque el iPhone descarga el .pkpass sin sesion. El aislamiento no lo da
// un token: el controlador exige que el cliente pertenezca a ESE venue.
//
// Pide LOYALTY_PROGRAM, el mismo codigo con el que el dueño la diseña y la prende en el panel: la
// tarjeta va con el programa de lealtad, en el plan que lo traiga o comprado suelto. Tuvo codigo
// propio (LOYALTY_WALLET), y como un codigo que no esta en el reparto de planes no lo trae ninguno
// (`elPlanConcede`), se la negaba a quien paga.
//
// El mensaje es para el CLIENTE FINAL: el plan es del negocio, no suyo, asi que
// nunca menciona planes ni mejoras de suscripcion.
const requireWalletPlan = checkPublicVenueFeature('LOYALTY_PROGRAM', 'Este negocio todavía no tiene tarjeta digital disponible.')

router.get('/venues/:venueSlug/wallet/apple/:customerId', readLimit, requireWalletPlan, walletPassController.downloadApplePass)

// La tarjeta para Android. Mismo candado de plan que la de Apple: el negocio tiene el
// mismo derecho a una u otra, y sería absurdo que el plan cubriera un teléfono y no el otro.
router.get('/venues/:venueSlug/wallet/google/:customerId', readLimit, requireWalletPlan, walletPassController.downloadGooglePass)

// La franja de sellos que Google descarga para pintar la tarjeta. Sin gate de plan: la
// pide un servidor de Google, no una persona, y para llegar aquí ya tuvo que existir un
// pase emitido — que sí pasó por el candado.
router.get('/wallet/stamps/:serialNumber/:revision.png', readLimit, walletStampsController.getStampStrip)

// La marca del negocio y si tiene sellos, para la pagina publica de la tarjeta
// (`book.avoqado.io/<negocio>/tarjeta`, la del cartel del mostrador).
//
// 🔴 Ruta propia y NO `/info`: aquella cierra con 400 cuando el negocio apago las
// reservaciones publicas, y son 69 de 73 los negocios activos que ni siquiera las
// tienen configuradas. Un café con sellos no puede quedar fuera de su propia tarjeta
// por no aceptar citas. Mismo candado de PLAN que la descarga del pase, para que la
// pagina no prometa algo que el ultimo paso va a negar.
router.get('/venues/:venueSlug/stamp-card', readLimit, requireWalletPlan, walletPassController.getStampCardInfo)

router.post(
  '/venues/:venueSlug/checkout/payment-intent',
  pagoLimit,
  validateRequest(venueStripeIntentSchema),
  venueCheckoutController.createStripePaymentIntent,
)

router.post(
  '/venues/:venueSlug/checkout/mp-payment-intent',
  pagoLimit,
  validateRequest(venueMpIntentSchema),
  venueCheckoutController.createMercadoPagoPaymentIntent,
)

router.post(
  '/venues/:venueSlug/checkout/mp-pay',
  pagoLimit,
  tarjetasSinCobrarLimit,
  datosDelPagoConMp(venueMpPaySchema),
  venueCheckoutController.executeMercadoPagoPayment,
)

router.get(
  '/venues/:venueSlug/checkout/session/:sessionId',
  estadoDelPagoLimit,
  validateRequest(venueCheckoutSessionSchema),
  venueCheckoutController.getSessionStatus,
)

// ---- Landing Page Routes (unauthenticated) — called from avoqado.io frontend ----
// nodemailer doesn't work on Cloudflare Pages Functions, so the landing proxies
// email submissions to this server which uses Resend (HTTP).
// El correo se valida con Zod y no a mano: el controller solo comprobaba que el campo
// existiera, asi que un "noesemail" respondia 200 y la confirmacion al prospecto se perdia
// en silencio (nadie se enteraba de que el lead nunca recibio nada).
// Los UTMs se MOVIERON, sin cambios, a `src/schemas/acquisition.schema.ts` (spec 2026-09-17
// § 3.5): el alta por el dashboard tiene que guardar EXACTAMENTE la misma lista permitida que el
// formulario de la landing, y con dos copias eso dura hasta que alguien agrega una llave de un
// solo lado. Hay una prueba que compara las dos listas.

// El `hutk` es la cookie de HubSpot del visitante y es lo unico que le da
// campana/origen al lead dentro del CRM. Se valida con la misma logica que los
// UTMs — allowlist y descarte SILENCIOSO — y no con un `.regex()` a secas:
// un token malformado tiraria el request entero con 400 y perderiamos el lead
// por un dato de marketing. Formato real: 32 hex.
const hutkSchema = z
  .string()
  .optional()
  .transform(v => (typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v.trim()) ? v.trim() : undefined))

// Mismo criterio: viene de internet sin autenticar y termina como texto en el
// CRM. Solo se acepta una URL http(s) recortada; cualquier otra cosa se tira.
const paginaSchema = z
  .string()
  .optional()
  .transform(v => {
    if (typeof v !== 'string') return undefined
    const s = v.trim().slice(0, 300)
    return /^https?:\/\//i.test(s) ? s : undefined
  })

const contactSchema = z.object({
  body: z.object({
    firstName: z.string().trim().min(1, 'El nombre es requerido'),
    lastName: z.string().trim().min(1, 'El apellido es requerido'),
    phone: z.string().trim().min(1, 'El teléfono es requerido'),
    email: z.string().trim().email('Formato de correo inválido'),
    companyName: z.string().trim().min(1, 'El nombre del negocio es requerido'),
    // Calificacion opcional que manda la landing de sector
    employees: z.string().optional(),
    revenue: z.string().optional(),
    businessType: z.string().optional(),
    modules: z.string().optional(),
    source: z.string().optional(),
    utm: utmSchema,
    // Campaña ligera reclamada desde la landing (spec § 3.5). Descarte SILENCIOSO si viene
    // mal formado: la atribución vale mucho menos que el lead.
    launchCampaignCode: optionalLaunchCampaignCode,
    // Contexto del visitante para el espejo en HubSpot (ver hubspot.client.ts).
    hutk: hutkSchema,
    pageUri: paginaSchema,
    pageName: z.string().trim().max(120).optional(),
    // La casilla «Quiero recibir novedades de Avoqado por correo» y la versión del aviso de privacidad que se mostró.
    // Sólo un booleano de verdad cuenta como sí; el CRM guarda el consentimiento al aplicar la entrada.
    marketingConsent: z.boolean().optional(),
    privacyNoticeVersion: z.string().trim().max(20, 'La versión del aviso es muy larga').optional(),
  }),
})
/**
 * @openapi
 * /api/v1/public/launch-offers/{slug}:
 *   get:
 *     tags: [Public, LaunchCampaigns]
 *     summary: La oferta de lanzamiento que pinta /oferta/<slug> en la landing
 *     description: >
 *       Sin autenticar. Nunca expone cupo, conteo, ids internos ni el cupón de Stripe.
 *       Una ficha en DRAFT responde 404; una que existe pero no se puede vender responde 200
 *       con `available:false` y SIN ninguna llave de precio.
 *     parameters:
 *       - in: path
 *         name: slug
 *         required: true
 *         schema: { type: string, maxLength: 60 }
 *     responses:
 *       200: { description: LaunchOfferView o LaunchOfferUnavailableView }
 *       400: { description: Slug con formato inválido }
 *       404: { description: LAUNCH_OFFER_NOT_FOUND }
 */
router.get(
  '/launch-offers/:slug',
  offerReadLimit,
  validateRequest(z.object({ params: z.object({ slug: z.string().regex(LANDING_SLUG_RE).max(60) }) })),
  getLaunchOffer,
)

/**
 * @openapi
 * /api/v1/public/launch-offers/featured/{vertical}:
 *   get:
 *     tags: [Public, LaunchCampaigns]
 *     summary: La oferta que ocupa la VITRINA de un giro (la que pinta /restaurants)
 *     description: >
 *       Sin autenticar. La campaña que el superadmin marcó como vitrina del giro; cambiarla no
 *       exige desplegar la landing. Misma vista que /launch-offers/{slug}: sin campaña marcada
 *       o marcada en DRAFT responde 404; marcada pero no vendible responde 200 con
 *       `available:false` y SIN ninguna llave de precio.
 *     parameters:
 *       - in: path
 *         name: vertical
 *         required: true
 *         schema: { type: string, enum: [ALL, FOOD_SERVICE, RETAIL, SERVICES, HOSPITALITY, ENTERTAINMENT] }
 *     responses:
 *       200: { description: LaunchOfferView o LaunchOfferUnavailableView }
 *       400: { description: Giro inválido }
 *       404: { description: LAUNCH_OFFER_NOT_FOUND }
 */
router.get(
  '/launch-offers/featured/:vertical',
  offerReadLimit,
  validateRequest(z.object({ params: featuredVerticalParams })),
  getFeaturedLaunchOffer,
)

// `/contact` cuenta por CORREO (la landing llama desde su servidor: todos comparten IP), con un techo
// holgado por IP, y —sólo con ALTA_LANDING_CON_CODIGO prendido— cuenta como un envío de código, igual
// que `/onboarding/resend-verification` (mismo contador).
router.post(
  '/contact',
  limiteContactoPorIp,
  limiteContactoPorCorreo,
  limiteEnviosDeCodigoEnContacto,
  validateRequest(contactSchema),
  submitContact,
)

// El prospecto manda los módulos que eligió en /presentacion/precios: un correo interno a onboarding, nunca a él.
const priceSelectionSchema = z.object({
  body: z
    .object({
      nombre: z.string().trim().max(80, 'El nombre es muy largo').optional(),
      telefono: z
        .string()
        .trim()
        .max(20, 'El teléfono es muy largo')
        .regex(/^[0-9+\s()-]*$/, 'Teléfono inválido')
        .optional(),
      ids: z
        .array(z.string().max(64), { invalid_type_error: 'Elige al menos un módulo' })
        .min(1, 'Elige al menos un módulo')
        .max(50, 'Son demasiados módulos'),
      pageUri: paginaSchema,
      // Planes editables (B2, Task 10): la versión de la lista que vio la pestaña. `z.unknown()` a propósito (b2-r3 #8): sin versión
      // del editor se ignora (con `null` o un texto también, como hoy, que el esquema la descartaba); su forma la revisa el servicio.
      offerVersion: z.unknown().optional(),
    })
    .refine(body => !!body.nombre || !!body.telefono, { message: 'Escribe tu nombre o tu teléfono', path: ['nombre'] }),
})
router.post('/price-list/selection', writeLimit, validateRequest(priceSelectionSchema), postPriceSelection)

// ---- Alta con código (landing): verificar el código de 6 dígitos + crear contraseña, y reenviar ----
// Con ALTA_LANDING_CON_CODIGO apagado las dos rutas responden 404 (antes de gastar ningún límite).
// Los límites son las MISMAS instancias de `/onboarding/*` y `/contact`: un correo tiene UN solo
// presupuesto de intentos (5/15 min) y UN solo presupuesto de envíos (3/h) entre todas las puertas.

const altaVerificarSchema = z.object({
  body: z.object({
    email: z.string().trim().email('Formato de correo inválido'),
    codigo: z.string({ required_error: 'El código es requerido.' }).trim().min(1, 'El código es requerido.'),
    // La regla de contraseña la aplica el servicio (responde CONTRASENA_INVALIDA con su mensaje).
    password: z.string({ required_error: 'La contraseña es requerida.' }).min(1, 'La contraseña es requerida.').max(1024),
  }),
})
const altaReenviarSchema = z.object({ body: z.object({ email: z.string().trim().email('Formato de correo inválido') }) })

// Una prueba lee esta línea tal cual (límites del alta con código, la compuerta primero): que el formateador no la parta.
// prettier-ignore
router.post('/alta/verificar', soloConAltaConCodigo, contrasenaValidaEnAlta, limiteIntentosDeCodigo, limiteDiarioDeIntentosDeCodigoEnAlta, validateRequest(altaVerificarSchema), verificarAlta)
router.post('/alta/reenviar', soloConAltaConCodigo, limiteEnviosDeCodigoEnContacto, validateRequest(altaReenviarSchema), reenviarAlta)

// Salto medido del magic link del correo de bienvenida: cuenta el clic y redirige
// a la pantalla de contrasena del dashboard. readLimit (no writeLimit) porque un
// usuario puede legitimamente abrir el enlace varias veces desde su correo.
router.get('/onboarding/continuar/:token', readLimit, continuarOnboarding)
router.post('/labs/submit', writeLimit, submitLabsBrief)

// ---- Venue Chat (customer ↔ venue messaging via WABA relay) ----
//
// Customer-facing endpoints. POST /sessions is the only one without
// venueChatAuth — it mints the accessToken returned to the widget. All
// others require Bearer <accessToken>.
//
// Rate limits: writeLimit (5/min IP) for session creation is intentional —
// real customers create at most one session per visit. Per-session limits
// for poll (60/min) and post (30/min) are tighter than venueChatPollLimit
// below so a single abusive session can't DoS the dispatcher.

const venueChatPollLimit = rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false })
const venueChatPostLimit = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false })

router.post(
  '/venue-chat/sessions',
  writeLimit,
  validateRequest(z.object({ body: createSessionBodySchema })),
  venueChatController.postSession,
)

router.get(
  '/venue-chat/sessions/:id',
  readLimit,
  validateRequest(z.object({ params: sessionParamsSchema })),
  venueChatAuth,
  venueChatController.getSession,
)

router.get(
  '/venue-chat/sessions/:id/messages',
  venueChatPollLimit,
  validateRequest(z.object({ params: sessionParamsSchema, query: pollMessagesQuerySchema })),
  venueChatAuth,
  venueChatController.getMessages,
)

router.post(
  '/venue-chat/sessions/:id/messages',
  venueChatPostLimit,
  validateRequest(z.object({ params: sessionParamsSchema, body: postMessageBodySchema })),
  venueChatAuth,
  venueChatController.postMessage,
)

// Email-link resume: no Bearer auth (whole point is to mint one). writeLimit
// caps brute-force on email-vs-sessionId combinations to 5/min/IP.
router.post(
  '/venue-chat/sessions/:id/resume',
  writeLimit,
  validateRequest(z.object({ params: sessionParamsSchema, body: resumeSessionBodySchema })),
  venueChatController.postResume,
)

// ---- Public TerminalOrder SPEI Magic-Link Routes (Plan 2 · Task 9) ----
// Token-based, no session/Bearer auth. The signed JWT in `?token=...` proves
// authorization and is verified inside each controller. Rate-limited like the
// other mutating public endpoints.
router.post('/tpv-orders/:id/approve', cancelLimit, tpvOrderPublicController.approveOrderHandler)
router.get('/tpv-orders/:id/approve/check', readLimit, tpvOrderPublicController.approveCheckHandler)
router.post('/tpv-orders/:id/reject', cancelLimit, validateRequest(rejectSpeiSchema), tpvOrderPublicController.rejectOrderHandler)

// ---- Public TerminalOrder Serial-Assignment Magic-Link Routes (Plan 3 · Task 4) ----
// Same token-based pattern as approve/reject: the signed JWT in `?token=...`
// (action: 'assign-serials') proves authorization. The link keeps working after use:
// repeating the same serials is a no-op (hz:710814b0:D2).
router.get('/tpv-orders/:id/assign-serials/check', readLimit, tpvOrderPublicController.assignSerialsCheckHandler)
router.post(
  '/tpv-orders/:id/assign-serials',
  cancelLimit,
  validateRequest(assignSerialsPublicSchema),
  tpvOrderPublicController.assignSerialsPublicHandler,
)

// ---- Public one-click email unsubscribe (token-based, no auth) ----
// The signed token in `?token=…` (purpose 'unsub') proves authorization and is
// verified inside the controller. GET renders a confirm page (never mutates —
// email clients prefetch links); POST performs the unsubscribe and doubles as
// the RFC 8058 List-Unsubscribe-Post one-click target for Gmail/Yahoo.
const unsubscribePostLimit = rateLimit({ windowMs: 60_000, max: 20, standardHeaders: true, legacyHeaders: false })
router.get('/unsubscribe', readLimit, getUnsubscribePage)
router.post('/unsubscribe', unsubscribePostLimit, postUnsubscribe)

// ---- Baja one-click y captura de cumpleaños de CLIENTES (token propio, no auth) ----
// La baja usa rate limit POR TOKEN: los one-click de Gmail/Yahoo salen de pocas IPs
// compartidas y un límite por IP los tiraría con 429 (auditoría Codex ronda 1 #22).
const customerUnsubLimit = rateLimit({
  windowMs: 60_000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req =>
    crypto
      .createHash('sha256')
      .update(String(req.query.token ?? porVisitante(req)))
      .digest('hex'),
})
router.get('/customers/unsubscribe', readLimit, customerEmailController.getCustomerUnsubscribePage)
router.post('/customers/unsubscribe', customerUnsubLimit, customerEmailController.postCustomerUnsubscribe)
router.get('/customers/birthdate', readLimit, customerEmailController.getBirthdateCapturePage)
// El GET no necesita parseo de body; el POST viene de un <form> HTML real (no fetch/JSON),
// que el navegador manda como application/x-www-form-urlencoded — sin este parser, escoped
// SOLO a esta ruta, `req.body.birthdate` llegaría undefined (sólo `express.json()` está
// montado a nivel app para /api/v1/public).
router.post(
  '/customers/birthdate',
  customerUnsubLimit,
  express.urlencoded({ extended: true }),
  customerEmailController.postBirthdateCapture,
)

// ---- Baja one-click de los correos de AVOQUADO (campañas del CRM; token propio firmado por correo, no auth) ----
// Mismo límite POR TOKEN que la de clientes, por la misma razón (Gmail/Yahoo salen de pocas IPs compartidas). El GET sólo
// muestra la pregunta; el POST da de baja y es el destino del clic de RFC 8058.
router.get('/avoqado/unsubscribe', readLimit, getPlatformUnsubscribePage)
router.post('/avoqado/unsubscribe', customerUnsubLimit, postPlatformUnsubscribe)

// ---- Aviso de privacidad del NEGOCIO — enlace desde el pie de cada correo (Fase 1C, T7) ----
// Sin auth: cualquiera puede leer un aviso de privacidad, y así lo exige la propia LFPDPPP.
// No lleva token porque no protege nada personal — sólo el texto que el propio negocio ya
// publicó (o, si aún no publicó ninguno, su borrador precargado — Task 8).
router.get('/venues/:venueId/privacy-notice', readLimit, getPublicPrivacyNotice)

// ==========================================
// SERVICIO WEB DE PASSKIT — lo llama APPLE, no nuestro dashboard
// ==========================================
//
// 🔴 Sin autenticación de sesión a propósito: el que llama es el iPhone de un cliente.
// Lo que los protege es el token que viaja dentro del propio pase, verificado en
// tiempo constante dentro del servicio.
//
// Las rutas son las que Apple espera EXACTAMENTE. Un path distinto no da error: Apple
// simplemente nunca llama, y las tarjetas se quedan congeladas sin una sola señal.
router.post(
  '/passkit/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber',
  passkitController.registerDeviceHandler,
)
router.delete(
  '/passkit/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier/:serialNumber',
  passkitController.unregisterDeviceHandler,
)
router.get('/passkit/v1/devices/:deviceLibraryIdentifier/registrations/:passTypeIdentifier', passkitController.listUpdatedSerialsHandler)
router.get('/passkit/v1/passes/:passTypeIdentifier/:serialNumber', passkitController.downloadUpdatedPassHandler)
router.post('/passkit/v1/log', passkitController.passkitLogHandler)

export default router
