/**
 * El paquete de clases en el folio (hz:433063d4:D18). Montado en /dashboard/venues/:venueId/orders/:orderId/credit-packs con
 * authenticateToken en el montaje (dashboard.routes.ts).
 */
import { Router } from 'express'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import * as controller from '../../controllers/dashboard/creditPackFolio.controller'

const router = Router({ mergeParams: true })

// El permiso del detalle de la cuenta; cada parte de la respuesta sale según los demás permisos de la sesión.
router.get('/', checkPermission('orders:read'), controller.getCreditPackFolio)

export default router
