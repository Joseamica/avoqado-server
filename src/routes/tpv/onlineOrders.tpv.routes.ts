/**
 * Tienda híbrida (R21): la TPV cobra y entrega los folios de la tienda en línea. Monta SÓLO lo que necesita (la lista «Por pagar»,
 * leer un pedido (D661), aceptar, preparar ya, cancelar, listo, entregado, la impresión de la comanda, y «Ya llegó» y cancelar de un
 * pedido guardado (F12)), con los MISMOS manejadores, esquemas y permisos que `/mobile/venues/:venueId/online-orders`. Nada de bandeja,
 * rechazar, pausar ni efectivo de plataformas: no es de la terminal.
 */
import { Router, type Request } from 'express'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { validateVenueAccess } from '@/middlewares/validateVenueAccess.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { cuentaPagadaDelPedido } from '@/services/online-ordering/folios.service'
import { validateRequest } from '@/middlewares/validation'
import * as ctrl from '@/controllers/mobile/onlineOrders.mobile.controller'
import { getOnlineOrderHandler } from '@/controllers/dashboard/onlineOrdering.dashboard.controller'
import {
  acceptSchema,
  accionConPinSchema,
  cancelarGuardadoConPinSchema,
  orderActionSchema,
  toPaySchema,
  yaLlegoConPinSchema,
} from '@/schemas/online-ordering.schema'
import { conAutorizacionAtada } from '@/middlewares/conAutorizacionAtada.middleware'
import { llaveDeFolio, llaveDeGuardado, llaveDeYaLlego } from '@/services/online-ordering/llavesDeAutorizacion'

const router = Router({ mergeParams: true })
// Una TPV está atada a UN negocio por sesión: el `:venueId` de la URL debe ser el del token (plan IDOR). Sin esto, quien tiene rol en dos
// sucursales haría latir la caja de B desde la TPV de A.
router.use(authenticateTokenMiddleware, validateVenueAccess)

router.get('/to-pay', validateRequest(toPaySchema), checkPermission('orders:read'), ctrl.toPay)
// F12 4b: «Ya llegó», con los dos permisos de cobrar un folio (como en el POS). 4d-2: o el PIN de un gerente atado a ESE guardado, su
// tope y los beneficios que se quitan (ajuste 6).
router.post(
  '/guardados/:guardadoId/ya-llego',
  validateRequest(yaLlegoConPinSchema),
  conAutorizacionAtada(['payments:create', 'orders:update'], req =>
    llaveDeYaLlego(req.params.guardadoId, req.body.totalAceptado, req.body.quitarBeneficios),
  ),
  ctrl.yaLlego,
)
// Pedir sin caja prendida: cancelar un pedido guardado (el permiso de cancelar un folio sin pagar, como en el POS).
router.post(
  '/guardados/:guardadoId/cancel',
  validateRequest(cancelarGuardadoConPinSchema),
  conAutorizacionAtada(['orders:cancel-unpaid'], req => llaveDeGuardado(req.params.guardadoId)),
  ctrl.cancelarGuardado,
)
// D661 (Ruling 14): UN pedido por su cuenta, el mismo lector y manejador del panel; después de `/to-pay` («to-pay» no es un id).
router.get('/:orderId', validateRequest(orderActionSchema), checkPermission('orders:read'), getOnlineOrderHandler)
router.post('/:orderId/accept', validateRequest(acceptSchema), checkPermission('orders:update'), ctrl.accept)
// 4d-2: «Listo», «Entregado» y «Cancelar folio» (y «Preparar ya», hz:a5bfc2b4:D1), con el permiso o con el PIN de un gerente atado a ESE
// folio y ESA acción.
const folio = (accion: 'preparar' | 'listo' | 'entregado' | 'cancelar' | 'ya-llego') => (req: Request) =>
  llaveDeFolio(accion, req.params.orderId)
router.post(
  '/:orderId/preparar-ya',
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('preparar')),
  ctrl.prepararYa,
)
// hz:be9ff982:D1: «Ya llegó» de un pedido que ya se pagó con tarjeta: lo suelta sin cobrar nada (el que se cobra al llegar, arriba).
router.post(
  '/:orderId/ya-llego',
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('ya-llego')),
  ctrl.yaLlegoDePagado,
)
router.post('/:orderId/ready', validateRequest(accionConPinSchema), conAutorizacionAtada(['orders:update'], folio('listo')), ctrl.ready)
router.post(
  '/:orderId/delivered',
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:update'], folio('entregado')),
  ctrl.delivered,
)
router.post(
  '/:orderId/cancel',
  validateRequest(accionConPinSchema),
  conAutorizacionAtada(['orders:cancel-unpaid'], folio('cancelar')),
  ctrl.cancel,
)
// hz:1c2e2347:D5: la comanda de apoyo sale al cobrar el folio: si el pedido ya está pagado, basta poder cobrar (igual que en `/mobile`).
const puedeImprimirComanda = checkPermission('orders:update', {
  otroPermiso: { permiso: 'payments:create', basta: (req, venueId) => cuentaPagadaDelPedido(venueId, req.params.orderId) },
})
router.post('/:orderId/print/claim', validateRequest(orderActionSchema), puedeImprimirComanda, ctrl.printClaim)
router.post('/:orderId/print/confirm', validateRequest(orderActionSchema), puedeImprimirComanda, ctrl.printConfirm)

export default router
