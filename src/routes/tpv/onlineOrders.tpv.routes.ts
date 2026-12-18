/**
 * Tienda híbrida (R21): la TPV cobra y entrega los folios de la tienda en línea. Monta SÓLO lo que necesita (la lista «Por pagar»,
 * leer un pedido (D661), aceptar, cancelar, listo, entregado, la impresión de la comanda, y «Ya llegó» y cancelar de un pedido guardado (F12)),
 * con los MISMOS manejadores, esquemas y permisos que `/mobile/venues/:venueId/online-orders`. Nada de bandeja, rechazar, pausar ni
 * efectivo de plataformas: no es de la terminal.
 */
import { Router } from 'express'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { validateVenueAccess } from '@/middlewares/validateVenueAccess.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { cuentaPagadaDelPedido } from '@/services/online-ordering/folios.service'
import { validateRequest } from '@/middlewares/validation'
import * as ctrl from '@/controllers/mobile/onlineOrders.mobile.controller'
import { getOnlineOrderHandler } from '@/controllers/dashboard/onlineOrdering.dashboard.controller'
import { acceptSchema, cancelarGuardadoSchema, orderActionSchema, toPaySchema, yaLlegoSchema } from '@/schemas/online-ordering.schema'

const router = Router({ mergeParams: true })
// Una TPV está atada a UN negocio por sesión: el `:venueId` de la URL debe ser el del token (plan IDOR). Sin esto, quien tiene rol en dos
// sucursales haría latir la caja de B desde la TPV de A.
router.use(authenticateTokenMiddleware, validateVenueAccess)

router.get('/to-pay', validateRequest(toPaySchema), checkPermission('orders:read'), ctrl.toPay)
// F12 4b: «Ya llegó», con los dos permisos de cobrar un folio (como en el POS).
router.post(
  '/guardados/:guardadoId/ya-llego',
  validateRequest(yaLlegoSchema),
  checkPermission('payments:create'),
  checkPermission('orders:update'),
  ctrl.yaLlego,
)
// Pedir sin caja prendida: cancelar un pedido guardado (el permiso de cancelar un folio sin pagar, como en el POS).
router.post(
  '/guardados/:guardadoId/cancel',
  validateRequest(cancelarGuardadoSchema),
  checkPermission('orders:cancel-unpaid'),
  ctrl.cancelarGuardado,
)
// D661 (Ruling 14): UN pedido por su cuenta, el mismo lector y manejador del panel; después de `/to-pay` («to-pay» no es un id).
router.get('/:orderId', validateRequest(orderActionSchema), checkPermission('orders:read'), getOnlineOrderHandler)
router.post('/:orderId/accept', validateRequest(acceptSchema), checkPermission('orders:update'), ctrl.accept)
router.post('/:orderId/ready', validateRequest(orderActionSchema), checkPermission('orders:update'), ctrl.ready)
router.post('/:orderId/delivered', validateRequest(orderActionSchema), checkPermission('orders:update'), ctrl.delivered)
router.post('/:orderId/cancel', validateRequest(orderActionSchema), checkPermission('orders:cancel-unpaid'), ctrl.cancel)
// hz:1c2e2347:D5: la comanda de apoyo sale al cobrar el folio: si el pedido ya está pagado, basta poder cobrar (igual que en `/mobile`).
const puedeImprimirComanda = checkPermission('orders:update', {
  otroPermiso: { permiso: 'payments:create', basta: (req, venueId) => cuentaPagadaDelPedido(venueId, req.params.orderId) },
})
router.post('/:orderId/print/claim', validateRequest(orderActionSchema), puedeImprimirComanda, ctrl.printClaim)
router.post('/:orderId/print/confirm', validateRequest(orderActionSchema), puedeImprimirComanda, ctrl.printConfirm)

export default router
