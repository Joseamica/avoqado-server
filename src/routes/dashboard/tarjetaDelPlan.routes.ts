import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import * as controller from '@/controllers/dashboard/planesLibres.controller'
import { checkPermission } from '@/middlewares/checkPermission.middleware'

/**
 * Planes libres E4: la tarjeta que la dueña guarda para el día que vence su plan (/api/v1/dashboard/venues/:venueId/plan/tarjeta).
 * El token va en el montaje (`dashboard.routes.ts`); el permiso, en cada ruta, el mismo de las demás rutas del plan.
 */
const router = Router({ mergeParams: true })
// Hablan con Stripe: el mismo tope que la compra con tarjeta.
router.use(
  rateLimit({
    windowMs: 60000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: req => `${req.authContext?.userId}:${req.params.venueId}`,
    message: { success: false, message: 'Hay varias solicitudes en curso. Espera un minuto y retoma el mismo intento.' },
  }),
)
router.post('/preparar', checkPermission('billing:subscriptions:manage'), controller.soloConPlanesLibres, controller.prepararTarjetaDelPlan)
router.post(
  '/confirmar',
  checkPermission('billing:subscriptions:manage'),
  controller.soloConPlanesLibres,
  controller.confirmarTarjetaDelPlan,
)
router.post(
  '/intervalo',
  checkPermission('billing:subscriptions:manage'),
  controller.soloConPlanesLibres,
  controller.cambiarIntervaloDelPlan,
)
router.delete('/', checkPermission('billing:subscriptions:manage'), controller.soloConPlanesLibres, controller.quitarTarjetaDelPlan)

export default router
