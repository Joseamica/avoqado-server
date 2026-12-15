/**
 * El paquete de clases en el folio (hz:433063d4:D18). Montado en /dashboard/venues/:venueId/orders/:orderId/credit-packs con
 * authenticateToken en el montaje (dashboard.routes.ts).
 */
import { Router } from 'express'
import { checkPermission } from '../../middlewares/checkPermission.middleware'
import { checkTodosLosPermisos } from '../../middlewares/permissionFlag.middleware'
import { validateRequest } from '../../middlewares/validation'
import { PERMISOS_DEL_FOLIO } from '../../services/creditPacks/puertaDelPaquete'
import * as controller from '../../controllers/dashboard/creditPackFolio.controller'
import {
  absorbPackShortfallSchema,
  externalRefundInFolioSchema,
  refundPackInFolioSchema,
  retirePackInFolioSchema,
} from '../../schemas/dashboard/creditPack.schema'

const router = Router({ mergeParams: true })

// Las que piden dos permisos los deciden con UNA lectura del puesto: con dos `checkPermission`, un cambio del puesto en medio dejaba pasar a
// quien nunca tuvo los dos juntos. Sin PIN de gerente: sólo las llama el panel, que no lo manda.
const SIN_PERMISO = 'No tienes permiso para esto. Pídeselo a quien administra el negocio.'

// El permiso del detalle de la cuenta; cada parte de la respuesta sale según los demás permisos de la sesión.
router.get('/', checkPermission('orders:read'), controller.getCreditPackFolio)

// «Devolver paquete» saca dinero Y retira clases: pide los dos permisos. El de efectivo, si su destino lo pide, lo revisa el servicio con
// esta misma lectura (`PERMISOS_DEL_FOLIO`).
router.post(
  '/:orderItemId/refund',
  checkTodosLosPermisos(['payments:refund', 'creditPacks:delete'], SIN_PERMISO, PERMISOS_DEL_FOLIO),
  validateRequest(refundPackInFolioSchema),
  controller.refundPackInFolio,
)

// «Ya se devolvió por fuera»: no mueve dinero, pero también retira clases. Los mismos dos permisos.
router.post(
  '/external-refund',
  checkTodosLosPermisos(['payments:refund', 'creditPacks:delete'], SIN_PERMISO, PERMISOS_DEL_FOLIO),
  validateRequest(externalRefundInFolioSchema),
  controller.recordExternalRefundInFolio,
)

// «Retirar el paquete» y «El negocio absorbe» no mueven dinero: deciden las clases. Absorber pide además ver los cobros, como su botón.
router.post(
  '/:orderItemId/retire',
  checkPermission('creditPacks:delete'),
  validateRequest(retirePackInFolioSchema),
  controller.retirePackInFolio,
)
router.post(
  '/absorb',
  checkTodosLosPermisos(['creditPacks:delete', 'payments:read'], SIN_PERMISO, PERMISOS_DEL_FOLIO),
  validateRequest(absorbPackShortfallSchema),
  controller.absorbPackShortfall,
)

// «Entendido»: quita el aviso de una devolución de la terminal.
router.post('/notices/:noticeId/dismiss', checkPermission('payments:refund'), controller.dismissPackNotice)

export default router
