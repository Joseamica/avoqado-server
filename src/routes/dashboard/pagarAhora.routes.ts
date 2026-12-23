import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import * as controller from '@/controllers/dashboard/planesLibres.controller'
import { checkPermission } from '@/middlewares/checkPermission.middleware'

/**
 * Planes libres E8: «Pagar ahora» en los 3 días después de que el cobro con tarjeta no pasó
 * (/api/v1/dashboard/venues/:venueId/plan/pagar-ahora). El token va en el montaje (`dashboard.routes.ts`); el permiso, el mismo de las
 * demás rutas del plan.
 */
const router = Router({ mergeParams: true })
// Habla con Stripe: el mismo tope que la compra con tarjeta.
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
router.post('/', checkPermission('billing:subscriptions:manage'), controller.soloConPlanesLibres, controller.pagarAhoraDelPlan)

export default router
