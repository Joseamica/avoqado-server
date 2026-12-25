import { Router, type Request, type RequestHandler } from 'express'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { conAutorizacionAtada } from '@/middlewares/conAutorizacionAtada.middleware'
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego, type AccionDeFolio } from '@/services/online-ordering/llavesDeAutorizacion'
import { cuentaPagadaDelPedido } from '@/services/online-ordering/folios.service'
import { validateRequest } from '@/middlewares/validation'
import * as ctrl from '@/controllers/mobile/onlineOrders.mobile.controller'
import { getOnlineOrderHandler } from '@/controllers/dashboard/onlineOrdering.dashboard.controller'
import {
  acceptConPinSchema,
  accionConPinSchema,
  cancelarGuardadoConPinSchema,
  deliveryCashSchema,
  inboxSchema,
  orderActionSchema,
  pauseSchema,
  rejectConPinSchema,
  toPaySchema,
  yaLlegoConPinSchema,
} from '@/schemas/online-ordering.schema'

const router = Router({ mergeParams: true })

// R14: sin candado de plan. Perder el plan bloquea pedidos NUEVOS (público) y configurar (panel), nunca atender los que ya
// existen. Orden: auth → validación → permiso. `:orderId` es el id de la CUENTA (`Order.id`, el `orderId` de la bandeja).
router.get('/inbox', authenticateTokenMiddleware, validateRequest(inboxSchema), checkPermission('orders:read'), ctrl.inbox)
// Tienda híbrida (T12): «Por pagar» y «Por entregar» de la caja. Mismo criterio R14 (sin plan) y permiso de lectura de la bandeja;
// el latido (`x-online-orders-to-pay: 1`) lo decide el manejador según `payments:create`.
router.get('/to-pay', authenticateTokenMiddleware, validateRequest(toPaySchema), checkPermission('orders:read'), ctrl.toPay)
// Rappi 2b (decisión «A», 23-oct): la sección «Rappi · por cobrar» de esta misma pantalla. Mismo criterio R14 (sin candado de plan:
// cobrar un pedido que ya existe nunca se bloquea) y mismo permiso de lectura que la bandeja; cobrar pide el suyo (`payments:create`).
router.get(
  '/delivery-cash',
  authenticateTokenMiddleware,
  validateRequest(deliveryCashSchema),
  checkPermission('orders:read'),
  ctrl.deliveryCash,
)
// D661 (Ruling 14): UN pedido por su cuenta, con el lector y el manejador del panel (sin plan, sin latir): la caja imprime la comanda de
// `comandasPorImprimir` aunque el cierre del día ya lo haya sacado de «Por entregar». DESPUÉS de todo GET literal: «to-pay» no es un id.
router.get(
  '/:orderId',
  authenticateTokenMiddleware,
  validateRequest(orderActionSchema),
  checkPermission('orders:read'),
  getOnlineOrderHandler,
)
// R12 (founder, 16-oct): pausar desde el piso tiene su propio permiso, de gerente para arriba. En el POS, la cajera lo logra con
// el PIN del gerente (`x-permission-override`, que `checkPermission` ya resuelve). Sólo admite 15, 30 o 60 minutos (o null).
router.post('/pause', authenticateTokenMiddleware, validateRequest(pauseSchema), checkPermission('online-orders:pause'), ctrl.pause)
// F12 4b: «Ya llegó» convierte un pedido guardado en su folio de pagar en caja. Abre la cuenta del folio, así que pide lo mismo que
// cobrarlo (`payments:create` y `orders:update`); sin candado de plan en la ruta (el servicio decide «no se puede pasar a cuenta»).
// Permisos 4e-1 (hz:1c2e2347:D7): o el PIN de un gerente atado a ESE guardado, su tope y los beneficios que se quitan (la misma llave
// que la TPV, `onlineOrders.tpv.routes.ts`).
router.post(
  '/guardados/:guardadoId/ya-llego',
  authenticateTokenMiddleware,
  validateRequest(yaLlegoConPinSchema),
  conAutorizacionAtada(['payments:create', 'orders:update'], req =>
    llaveDeYaLlego(req.params.guardadoId, req.body.totalAceptado, req.body.quitarBeneficios),
  ),
  ctrl.yaLlego,
)
// Pedir sin caja prendida: cancelar un pedido guardado, con el mismo permiso que cancelar un folio sin pagar (o el PIN de un gerente).
router.post(
  '/guardados/:guardadoId/cancel',
  authenticateTokenMiddleware,
  validateRequest(cancelarGuardadoConPinSchema),
  conAutorizacionAtada(['orders:cancel-unpaid'], req => llaveDeGuardado(req.params.guardadoId)),
  ctrl.cancelarGuardado,
)

// Permisos 4e-1 (hz:1c2e2347:D7): «Aceptar», «Rechazar», «Listo», «Entregado» y «Cancelar folio» (y «Preparar ya», hz:a5bfc2b4:D1), con el
// permiso o con el PIN de un gerente atado a ESE folio y ESA acción (las mismas llaves que la TPV). Sin `autorizacion`, la misma cadena de
// `checkPermission` de hoy.
const folio = (accion: AccionDeFolio) => (req: Request) => llaveDeFolio(accion, req.params.orderId)
router.post(
  '/:orderId/accept',
  authenticateTokenMiddleware,
  validateRequest(acceptConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('aceptar')),
  ctrl.accept,
)
router.post(
  '/:orderId/preparar-ya',
  authenticateTokenMiddleware,
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('preparar')),
  ctrl.prepararYa,
)
// hz:be9ff982:D1: «Ya llegó» de un pedido que ya se pagó con tarjeta: lo suelta sin cobrar nada (el que se cobra al llegar, arriba).
router.post(
  '/:orderId/ya-llego',
  authenticateTokenMiddleware,
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('ya-llego')),
  ctrl.yaLlegoDePagado,
)
router.post(
  '/:orderId/reject',
  authenticateTokenMiddleware,
  validateRequest(rejectConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('rechazar')),
  ctrl.reject,
)
router.post(
  '/:orderId/ready',
  authenticateTokenMiddleware,
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('listo')),
  ctrl.ready,
)
router.post(
  '/:orderId/delivered',
  authenticateTokenMiddleware,
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('entregado')),
  ctrl.delivered,
)
// R15: cancelar exige el permiso de la terminal, como `DELETE /mobile/venues/:venueId/orders/:orderId`.
router.post(
  '/:orderId/cancel',
  authenticateTokenMiddleware,
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:cancel-unpaid'], folio('cancelar')),
  ctrl.cancel,
)

// Impresión de la comanda (cabecera `x-device-id`). El aparato lo dice el cliente, así que el permiso va atado al `:venueId`
// de la ruta. La llave es `Order.id`: con el `onlineOrderId` el reclamo daría `claimed: false` siempre y nadie imprimiría.
// `confirm` con `ok: false` = ya estaba sellada o este aparato perdió el reclamo; NO significa «reimprime».
// hz:1c2e2347:D5: la comanda sale sola al cobrar el folio (la caja). Si el pedido ya está pagado, basta poder cobrar: la cajera con un
// puesto sin «orders:update» recibía 403 y la cocina no se enteraba. Lo que no está pagado sigue pidiendo «orders:update».
const puedeImprimirComanda = checkPermission('orders:update', {
  otroPermiso: { permiso: 'payments:create', basta: (req, venueId) => cuentaPagadaDelPedido(venueId, req.params.orderId) },
})
// Permisos 4e-1 (hz:1c2e2347:D7): la caja que aceptó con el PIN de un gerente imprime la comanda de ESE pedido con ese mismo PIN, sólo si
// ya se gastó en su aceptación (nunca se gasta aquí). Sin `autorizacion` (una app vieja, «Reimprimir»), `puedeImprimirComanda` tal cual.
const comandaConElPinDeAceptar = conAutorizacionAtada(['orders:update'], folio('aceptar'), { soloAplicada: true })
const puedeImprimir: RequestHandler = (req, res, next) =>
  typeof req.body?.autorizacion === 'string' ? comandaConElPinDeAceptar(req, res, next) : puedeImprimirComanda(req, res, next)
router.post('/:orderId/print/claim', authenticateTokenMiddleware, validateRequest(accionConPinSchema), puedeImprimir, ctrl.printClaim)
router.post('/:orderId/print/confirm', authenticateTokenMiddleware, validateRequest(accionConPinSchema), puedeImprimir, ctrl.printConfirm)

export default router
