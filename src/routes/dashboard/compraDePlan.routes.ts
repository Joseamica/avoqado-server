import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import * as controller from '@/controllers/dashboard/planesLibres.controller'
import * as hybridBilling from '@/controllers/hybridBilling.controller'
import { checkPermission } from '@/middlewares/checkPermission.middleware'

/**
 * Planes libres E2: «Pagar con tarjeta» un plan v2 (/api/v1/dashboard/venues/:venueId/plan/compra). Es la compra híbrida de hoy con
 * una línea (la lista del plan): se acepta igual que ella y, con la dueña presente, paga en la página de Stripe. El token va en el
 * montaje (`dashboard.routes.ts`); el permiso, en cada ruta con el puesto de la sucursal de la URL.
 */
const router = Router({ mergeParams: true })
// Las dos leen Stripe: el mismo tope que la compra híbrida.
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
router.post('/cotizar', checkPermission('billing:subscriptions:manage'), controller.soloConPlanesLibres, controller.cotizarCompra)
router.post('/:id/aceptar', checkPermission('billing:subscriptions:manage'), controller.soloConPlanesLibres, hybridBilling.accept)

export default router
