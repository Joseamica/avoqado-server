/**
 * Encargos: panel (`/venues/:venueId/work-orders`). `dashboard.routes.ts` ya puso `authenticateTokenMiddleware` arriba.
 *
 * Validación → permiso → controller. Las rutas literales van ANTES de `/:id`.
 */
import { Router, type RequestHandler } from 'express'
import multer from 'multer'
import * as ctrl from '@/controllers/dashboard/workOrder.dashboard.controller'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { checkFeatureAccess } from '@/middlewares/checkFeatureAccess.middleware'
import { checkAnyPermission, checkPermission } from '@/middlewares/checkPermission.middleware'
import { validateRequest } from '@/middlewares/validation'
import { preserveContext } from '@/observability/preserveContext'
import { soloVenueSchema } from '@/schemas/common/giftCard.common.schema'
import * as forma from '@/schemas/dashboard/workOrder.schema'
import { seOfrecenEncargos } from '@/services/workOrders/disponibles'

/** Escondida, para el panel estas rutas no existen. Se revisa en cada petición. */
const soloSiSeOfrecen: RequestHandler = (_req, _res, next) =>
  next(seOfrecenEncargos() ? undefined : new NotFoundError('Encargos no está disponible.', 'WORK_ORDERS_NOT_AVAILABLE'))

const photoUpload = multer({
  storage: multer.memoryStorage(),
  // `+ 1`: busboy corta el archivo que LLEGA al límite; con el número pelón, 8 MB exactos no pasarían.
  limits: { fileSize: 8 * 1024 * 1024 + 1, files: 1, fields: 1, fieldSize: 1024 },
})
const leerFoto = preserveContext(photoUpload.single('photo'))
/** Aquí nada depende del servidor: lo que falle al leer (pesada, dos archivos, envío cortado) es de lo que mandaron, 400. */
const conFoto: RequestHandler = (req, res, next) =>
  leerFoto(req, res, (error?: unknown) => {
    if (!error) return next()
    const pesada = error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE'
    return next(new BadRequestError(pesada ? 'La foto pesa más de 8 MB.' : 'No se pudo leer la foto. Vuelve a subirla.'))
  })

const router = Router({ mergeParams: true })

// La única que contesta escondida: `{ available: false }`.
router.get('/settings', validateRequest(soloVenueSchema), checkPermission('work-orders:read'), ctrl.getSettings)

router.use(soloSiSeOfrecen)

router.put('/settings', validateRequest(forma.guardarAjustesSchema), checkPermission('work-orders:configure'), ctrl.updateSettings)

router.get('/', validateRequest(forma.listarSchema), checkPermission('work-orders:read'), ctrl.list)
// Con algo recibido antes pide además `work-orders:refund`: lo revisa el servicio.
router.post('/', validateRequest(forma.crearEncargoSchema), checkPermission('work-orders:manage'), ctrl.create)
router.get('/board', validateRequest(soloVenueSchema), checkPermission('work-orders:read'), ctrl.board)
router.get('/board/:column', validateRequest(forma.columnaSchema), checkPermission('work-orders:read'), ctrl.boardColumn)
// La escogen al recibir y al regresar efectivo.
router.get(
  '/cash-registers',
  validateRequest(soloVenueSchema),
  checkAnyPermission(['work-orders:collect', 'work-orders:refund']),
  ctrl.cashRegisters,
)
router.get('/:id', validateRequest(forma.encargoSchema), checkPermission('work-orders:read'), ctrl.getOne)
router.get('/:id/history', validateRequest(forma.historialSchema), checkPermission('work-orders:read'), ctrl.history)
router.put('/:id/draft', validateRequest(forma.guardarBorradorSchema), checkPermission('work-orders:manage'), ctrl.saveDraft)
router.post('/:id/discard-change', validateRequest(forma.soloVersionSchema), checkPermission('work-orders:manage'), ctrl.discardChange)
router.post('/:id/send', validateRequest(forma.soloVersionSchema), checkPermission('work-orders:manage'), ctrl.send)
router.post('/:id/approve', validateRequest(forma.aprobarSchema), checkPermission('work-orders:manage'), ctrl.approve)
router.put('/:id/promised', validateRequest(forma.moverFechaSchema), checkPermission('work-orders:manage'), ctrl.movePromised)
router.post('/:id/new-link', validateRequest(forma.soloVersionSchema), checkPermission('work-orders:manage'), ctrl.newLink)
// Si recibió dinero pide además `work-orders:refund`: lo sabe el servicio.
router.post('/:id/cancel', validateRequest(forma.cancelarSchema), checkPermission('work-orders:manage'), ctrl.cancel)
router.post('/:id/payments', validateRequest(forma.abonarSchema), checkPermission('work-orders:collect'), ctrl.addPayment)
router.post('/:id/terminal', validateRequest(forma.mandarALaTerminalSchema), checkPermission('work-orders:collect'), ctrl.sendToTerminal)
router.post('/:id/terminal/remove', validateRequest(forma.encargoSchema), checkPermission('work-orders:collect'), ctrl.removeFromTerminal)
router.post(
  '/:id/payments/:paymentId/refund',
  validateRequest(forma.regresarSchema),
  checkPermission('work-orders:refund'),
  ctrl.refundPayment,
)
router.post(
  '/:id/payments/:paymentId/correct',
  validateRequest(forma.corregirSchema),
  checkPermission('work-orders:refund'),
  ctrl.correctPayment,
)
router.post(
  '/:id/refunds/:refundId/still-owed',
  validateRequest(forma.todaviaLoDebeSchema),
  checkPermission('work-orders:refund'),
  ctrl.stillOwed,
)
router.put(
  '/:id/received-before',
  validateRequest(forma.recibidoAntesSchema),
  checkPermission('work-orders:refund'),
  ctrl.updateReceivedBefore,
)
// Entregar debiendo pide además `work-orders:credit`: si debe, lo sabe el servicio.
router.post('/:id/deliver', validateRequest(forma.entregarSchema), checkPermission('work-orders:manage'), ctrl.deliver)
router.post('/:id/undo-delivery', validateRequest(forma.soloVersionSchema), checkPermission('work-orders:manage'), ctrl.undoDelivery)
router.post('/:id/forgive', validateRequest(forma.perdonarSchema), checkPermission('work-orders:credit'), ctrl.forgive)
// «Ya la facturó tu contador»: con la función y el permiso de «Facturar», y el de ver el encargo, porque contesta su ficha.
router.put(
  '/:id/accounts/:orderId/invoiced-outside',
  validateRequest(forma.facturadaPorFueraSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('work-orders:read'),
  checkPermission('cfdi:issue'),
  ctrl.markInvoicedOutside,
)
router.post('/:id/items/:itemId/move', validateRequest(forma.moverPiezaSchema), checkPermission('work-orders:manage'), ctrl.moveItem)
// El permiso va antes de la foto: a quien no puede, no se le leen 8 MB a memoria.
router.post(
  '/:id/items/:itemId/photos',
  validateRequest(forma.piezaSchema),
  checkPermission('work-orders:manage'),
  conFoto,
  validateRequest(forma.subirFotoSchema),
  ctrl.uploadPhoto,
)
router.delete('/:id/photos/:photoId', validateRequest(forma.borrarFotoSchema), checkPermission('work-orders:manage'), ctrl.deletePhoto)

export default router
