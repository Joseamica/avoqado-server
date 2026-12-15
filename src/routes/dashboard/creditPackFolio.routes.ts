/**
 * El paquete de clases en el folio (hz:433063d4:D18). Montado en /dashboard/venues/:venueId/orders/:orderId/credit-packs con
 * authenticateToken en el montaje (dashboard.routes.ts).
 */
import { Router } from 'express'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { validateRequest } from '../../middlewares/validation'
import * as controller from '../../controllers/dashboard/creditPackFolio.controller'
import { externalRefundInFolioSchema, refundPackInFolioSchema } from '../../schemas/dashboard/creditPack.schema'

const router = Router({ mergeParams: true })

// El permiso del detalle de la cuenta; cada parte de la respuesta sale según los demás permisos de la sesión.
router.get('/', checkPermission('orders:read'), controller.getCreditPackFolio)

// «Devolver paquete» saca dinero Y retira clases: pide los dos permisos. El de efectivo, si su destino lo pide, lo revisa el servicio.
router.post(
  '/:orderItemId/refund',
  checkPermission('payments:refund'),
  checkPermission('creditPacks:delete'),
  validateRequest(refundPackInFolioSchema),
  controller.refundPackInFolio,
)

// «Ya se devolvió por fuera»: no mueve dinero, pero también retira clases. Los mismos dos permisos.
router.post(
  '/external-refund',
  checkPermission('payments:refund'),
  checkPermission('creditPacks:delete'),
  validateRequest(externalRefundInFolioSchema),
  controller.recordExternalRefundInFolio,
)

export default router
