import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { clientaFirmada } from '@/jwt.service'
import { authenticateOrderingCustomerOptional } from '@/middlewares/customerAuth.middleware'
import { ORDERING_UNAVAILABLE_MESSAGE, requirePublicVenueFeatureStrict } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { resolveOperationalVenueBySlug } from '@/middlewares/resolveOperationalVenueBySlug.middleware'
import { resolveVenueBySlug, resolveVenueBySlugIncludingInactive } from '@/middlewares/resolveVenueBySlug.middleware'
import { validateRequest } from '@/middlewares/validation'
import { ipDelCliente } from '@/utils/clientIp'
import * as ctrl from '@/controllers/public/onlineOrdering.public.controller'
import {
  createOrderSchema,
  menuSchema,
  publicVenueSchema,
  quoteSchema,
  salidaSchema,
  trackingSchema,
  venueSlugGateSchema,
} from '@/schemas/public/onlineOrdering.schema'

const router = Router({ mergeParams: true })

// R10: por la IP REAL del visitante (la de Cloudflare es compartida, ver S14 en `public.routes.ts`) Y por negocio: en México
// las redes celulares comparten IP (CGNAT) y un tope por IP pura para toda la plataforma frenaría a clientes legítimos.
// Con una sesión nuestra, por clienta y no por IP: en el WiFi del estudio todas comparten la misma (hz:a5bfc2b4:D1).
const porVisitanteYNegocio = (req: Parameters<typeof ipDelCliente>[0]) =>
  `${clientaFirmada(req.headers.authorization) ?? (ipDelCliente(req) || 'desconocida')}:${String(req.params?.venueSlug ?? '')}`
const limiter = (max: number) =>
  rateLimit({
    windowMs: 60_000,
    max,
    keyGenerator: porVisitanteYNegocio,
    standardHeaders: true,
    legacyHeaders: false,
    // El 429 también va en el sobre JSON de esta API y en español (el texto por omisión es inglés y plano).
    message: {
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Demasiadas solicitudes en poco tiempo. Espera un minuto e intenta de nuevo.',
    },
  })
const readLimit = limiter(60)
const createLimit = limiter(5)
const cancelLimit = limiter(10)
// La tienda repite sola, cada vez más espaciado (≤ 8 en el primer minuto), y en el WiFi de un local varias comparten la IP.
const resolveLimit = limiter(60)

const requireOrdering = requirePublicVenueFeatureStrict('ONLINE_ORDERING', ORDERING_UNAVAILABLE_MESSAGE)

// A9: el slug se revisa ANTES que todo lo demás (antes de buscar el negocio en la base): un byte de control o un slug gigante es
// 400 en español, nunca una consulta ni un 500.
router.use(validateRequest(venueSlugGateSchema))

// Superficie de pedidos NUEVOS: venue operativo (sin demo) → plan en modo cerrado → validación (R14: candado estricto).
router.get('/info', readLimit, resolveOperationalVenueBySlug, requireOrdering, validateRequest(publicVenueSchema), ctrl.getInfo)
router.get(
  '/menu',
  readLimit,
  resolveOperationalVenueBySlug,
  // La carta de ahora no mira la sesión (tampoco una rota), como siempre; la de una salida (`?salida=`) es sólo para su dueña.
  (req, res, next) => (req.query.salida === undefined ? next() : authenticateOrderingCustomerOptional(req, res, next)),
  requireOrdering,
  validateRequest(menuSchema),
  ctrl.getMenu,
)
router.post(
  '/quote',
  readLimit,
  resolveOperationalVenueBySlug,
  authenticateOrderingCustomerOptional,
  requireOrdering,
  validateRequest(quoteSchema),
  ctrl.postQuote,
)
// Shake al salir (hz:a5bfc2b4:D1): ¿se le ofrece pedir para la salida de esta reserva? Sin `requireOrdering`: sin plan contesta 200 «no se
// ofrece», no un error. La sesión la exige el controlador.
router.get(
  '/salida/:codigo',
  readLimit,
  resolveOperationalVenueBySlug,
  authenticateOrderingCustomerOptional,
  validateRequest(salidaSchema),
  ctrl.getSalida,
)
// P1-06: negocio activo y operativo y plan los exige el servicio a un pedido NUEVO, DESPUÉS de buscar la repetición: un reintento
// de un pedido ya creado recibe SU pedido aunque el plan venza o el negocio deje de operar. Codex r3: aquí sólo quedan rechazos
// que no sueltan la llave (429, 401, 5xx) o que dan lo mismo al mismo envío (cuerpo, cabecera, slug mientras no se renombre); los
// que dependen del estado del negocio se deciden bajo el candado de la llave y se guardan.
router.post(
  '/orders',
  createLimit,
  resolveVenueBySlugIncludingInactive,
  // Sesión única o token anterior de pedidos; el servicio conserva el requisito de teléfono probado.
  authenticateOrderingCustomerOptional,
  validateRequest(createOrderSchema),
  ctrl.postOrder,
)

// hz:16b4e757:D4: la respuesta de un pedido se perdió. SIN candado de plan ni de negocio operativo ni sesión (como el reenvío, que también
// recibe SU pedido): si no se pudiera preguntar, la clienta se quedaría sin saber. Su propio limitador: no gasta el de pedir.
router.post('/orders/resolve', resolveLimit, resolveVenueBySlugIncludingInactive, ctrl.postResolve)

// Superficie de lo YA pedido: SIN candado de plan (un cliente con un pedido siempre puede verlo o cancelarlo). El token se
// valida ANTES de buscar el negocio: uno mal formado no cuesta una consulta.
router.get('/orders/:trackingToken', readLimit, validateRequest(trackingSchema), resolveVenueBySlug, ctrl.getOrder)
router.post('/orders/:trackingToken/cancel', cancelLimit, validateRequest(trackingSchema), resolveVenueBySlug, ctrl.postCancel)
// S5: regresar de Stripe sin pagar (`?pago=cancelado`). Aparte de cancelar (nunca cancela un pedido), con su mismo limitador.
router.post(
  '/orders/:trackingToken/abandon-payment',
  cancelLimit,
  validateRequest(trackingSchema),
  resolveVenueBySlug,
  ctrl.postAbandonPayment,
)

export default router
