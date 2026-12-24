// Montado en dashboard.routes.ts con `authenticateTokenMiddleware` a nivel router.
import { Router, type NextFunction, type Request, type Response } from 'express'
import { checkFeatureAccess } from '@/middlewares/checkFeatureAccess.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { validateRequest } from '@/middlewares/validation'
import * as orders from '@/controllers/mobile/onlineOrders.mobile.controller'
import * as admin from '@/controllers/dashboard/onlineOrdering.dashboard.controller'
import {
  acceptSchema,
  cancelarGuardadoSchema,
  cardRefundResolveSchema,
  cardRefundSchema,
  cardRefundsListSchema,
  inboxSchema,
  menuAvailabilitySchema,
  menuCategoriesSchema,
  menuProductsSchema,
  orderActionSchema,
  pauseSchema,
  rejectSchema,
  settingsGetSchema,
  settingsPatchSchema,
  toPaySchema,
} from '@/schemas/online-ordering.schema'

const router = Router({ mergeParams: true })
// R14: el plan sólo donde se configura la tienda, y siempre DESPUÉS del permiso.
const plan = checkFeatureAccess('ONLINE_ORDERING')

router.get('/settings', validateRequest(settingsGetSchema), checkPermission('online-orders:manage'), admin.getSettingsHandler)
router.put('/settings', validateRequest(settingsPatchSchema), checkPermission('online-orders:manage'), plan, admin.updateSettingsHandler)
router.put(
  '/menu/availability',
  validateRequest(menuAvailabilitySchema),
  checkPermission('online-orders:manage'),
  plan,
  admin.setMenuAvailabilityHandler,
)
// 1b: VER el menú en línea no lleva candado de plan (como GET /settings); sólo cambiarlo.
router.get(
  '/menu/categories',
  validateRequest(menuCategoriesSchema),
  checkPermission('online-orders:manage'),
  admin.getMenuCategoriesHandler,
)
router.get('/menu/products', validateRequest(menuProductsSchema), checkPermission('online-orders:manage'), admin.listMenuProductsHandler)
// 1b: pausar desde el panel = el MISMO manejador y permiso de las apps (misma respuesta y mismo 400 si no hay ajustes). Sin plan (R14).
router.post('/pause', validateRequest(pauseSchema), checkPermission('online-orders:pause'), orders.pause)

// La bandeja del panel comparte manejadores con las apps; late sólo si su página de bandeja manda `x-online-orders-tray: 1`
// (permitida en CORS, H2) y quien mira tiene `orders:update` efectivo (H3). hz:be9ff982:D1: además trae `pagadosEnEspera`, que la de
// las apps no lleva.
router.get('/orders', validateRequest(inboxSchema), checkPermission('orders:read'), orders.inboxPanel)
// Tienda híbrida (T12): la misma lista de folios, sin latido (el panel no cuenta como caja). ANTES de `/orders/:orderId`, o «to-pay» se leería como id.
router.get('/orders/to-pay', validateRequest(toPaySchema), checkPermission('orders:read'), orders.toPayPanel)
// S3 (clientes): UN pedido por su cuenta, para devolver a la tarjeta después de las 24 h de la bandeja. Sin plan (R14).
router.get('/orders/:orderId', validateRequest(orderActionSchema), checkPermission('orders:read'), admin.getOnlineOrderHandler)
// D661: el panel acepta «Mi equipo» como siempre, pero no abre (cobra) un pedido pagado con tarjeta en «Nadie»: eso es de la caja.
router.post('/orders/:orderId/accept', validateRequest(acceptSchema), checkPermission('orders:update'), orders.acceptPanel)
router.post('/orders/:orderId/reject', validateRequest(rejectSchema), checkPermission('orders:update'), orders.reject)
router.post('/orders/:orderId/ready', validateRequest(orderActionSchema), checkPermission('orders:update'), orders.ready)
router.post('/orders/:orderId/delivered', validateRequest(orderActionSchema), checkPermission('orders:update'), orders.delivered)
// Pedir sin caja prendida, pagado con tarjeta: venció sin llegada registrada y el dueño dice que sí se lo llevaron.
router.post(
  '/orders/:orderId/entregado-sin-llegada',
  validateRequest(orderActionSchema),
  checkPermission('orders:update'),
  orders.entregadoSinLlegadaPanel,
)
router.post('/orders/:orderId/cancel', validateRequest(orderActionSchema), checkPermission('orders:cancel-unpaid'), orders.cancel)
// Pedir sin caja prendida: cancelar un pedido guardado desde el panel (mismo permiso; sin plan, R14).
router.post(
  '/guardados/:guardadoId/cancel',
  validateRequest(cancelarGuardadoSchema),
  checkPermission('orders:cancel-unpaid'),
  orders.cancelarGuardadoPanel,
)

// Fase 2 (T10): devolver a la tarjeta y «Devolver por otro medio». El dinero ya cobrado se devuelve aunque se pierda el plan.
router.get(
  '/orders/:orderId/card-refunds',
  validateRequest(cardRefundsListSchema),
  checkPermission('payments:read'),
  admin.listCardRefundsHandler,
)
router.post('/orders/:orderId/card-refund', validateRequest(cardRefundSchema), checkPermission('payments:refund'), admin.refundCardHandler)
/**
 * F2: «Devolver por otro medio» en EFECTIVO saca billetes del cajón por un cobro que fue con tarjeta: pide `payments:refund-to-cash`
 * EN LUGAR de `payments:refund`, como «Devolver con: Efectivo de la caja» del POS (`permisoDeReembolso`, mobile.routes). UNA sola
 * revisión por petición (el código del encargado es de un solo uso). Va después de validar el cuerpo.
 */
const revisarReembolso = checkPermission('payments:refund')
const revisarDevolverEnEfectivo = checkPermission('payments:refund-to-cash')
const permisoParaResolver = Object.assign(
  (req: Request, res: Response, next: NextFunction) =>
    (req.body as { method?: unknown } | undefined)?.method === 'CASH'
      ? revisarDevolverEnEfectivo(req, res, next)
      : revisarReembolso(req, res, next),
  { requiredPermission: 'payments:refund' },
)
router.post(
  '/orders/:orderId/card-refund/:refundId/resolve',
  validateRequest(cardRefundResolveSchema),
  permisoParaResolver,
  admin.resolveCardRefundHandler,
)

export default router
