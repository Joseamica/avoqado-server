import { Router, type Request } from 'express'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { conAutorizacionAtada } from '@/middlewares/conAutorizacionAtada.middleware'
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego } from '@/services/online-ordering/llavesDeAutorizacion'
import { cuentaPagadaDelPedido } from '@/services/online-ordering/folios.service'
import { validateRequest } from '@/middlewares/validation'
import * as ctrl from '@/controllers/mobile/onlineOrders.mobile.controller'
import { getOnlineOrderHandler } from '@/controllers/dashboard/onlineOrdering.dashboard.controller'
import {
  acceptSchema,
  accionConPinSchema,
  cancelarGuardadoConPinSchema,
  deliveryCashSchema,
  inboxSchema,
  orderActionSchema,
  pauseSchema,
  rejectSchema,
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

router.post('/:orderId/accept', authenticateTokenMiddleware, validateRequest(acceptSchema), checkPermission('orders:update'), ctrl.accept)
router.post('/:orderId/reject', authenticateTokenMiddleware, validateRequest(rejectSchema), checkPermission('orders:update'), ctrl.reject)
// Permisos 4e-1 (hz:1c2e2347:D7): «Listo», «Entregado» y «Cancelar folio», con el permiso o con el PIN de un gerente atado a ESE folio y
// ESA acción (las mismas llaves y esquemas que la TPV).
const folio = (accion: 'listo' | 'entregado' | 'cancelar') => (req: Request) => llaveDeFolio(accion, req.params.orderId)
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
router.post('/:orderId/print/claim', authenticateTokenMiddleware, validateRequest(orderActionSchema), puedeImprimirComanda, ctrl.printClaim)
router.post(
  '/:orderId/print/confirm',
  authenticateTokenMiddleware,
  validateRequest(orderActionSchema),
  puedeImprimirComanda,
  ctrl.printConfirm,
)

export default router
