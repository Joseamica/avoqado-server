import { NextFunction, Request, Response, Router } from 'express'
import multer from 'multer'
import * as controller from '@/controllers/dashboard/planesLibres.controller'
import { BadRequestError } from '@/errors/AppError'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { preserveContext } from '@/observability/preserveContext'

/**
 * Planes libres C4: la dueña paga su plan por transferencia (/api/v1/dashboard/venues/:venueId/plan/transferencia). El token va en el
 * montaje (`dashboard.routes.ts`); el permiso se resuelve en cada ruta con el puesto de la sucursal de la URL.
 */
const router = Router({ mergeParams: true })

const TIPOS = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp']
const comprobante = multer({
  storage: multer.memoryStorage(),
  // `+ 1`: busboy corta el archivo que LLEGA al límite; con el número pelón, 10 MB exactos no pasarían. El servicio vuelve a medir.
  // Seis campos de texto cortos (la llave, el intento, el monto, el banco, la cuenta y la fecha): con margen, nunca 1 MB por campo.
  limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 10, fieldSize: 1024 },
  fileFilter: (_req, file, acepta) =>
    TIPOS.includes(file.mimetype) ? acepta(null, true) : acepta(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname)),
})
const leerComprobante = preserveContext(comprobante.single('comprobante'))
/** Lo que salga mal al leer el archivo (pesado, otro tipo, dos archivos) es del archivo que mandaron: 400, nunca 500. */
function archivoDelComprobante(req: Request, res: Response, next: NextFunction) {
  leerComprobante(req, res, (error?: unknown) => {
    if (!error) return next()
    const codigo = error instanceof multer.MulterError ? error.code : null
    if (!codigo) return next(error)
    return next(
      new BadRequestError(
        codigo === 'LIMIT_FILE_SIZE'
          ? 'El comprobante pesa más de 10 MB.'
          : codigo === 'LIMIT_FIELD_COUNT' || codigo === 'LIMIT_FIELD_VALUE' || codigo === 'LIMIT_FIELD_KEY'
            ? 'El aviso trae datos de más o demasiado largos.'
            : 'Sube un solo comprobante en PDF, PNG, JPG o WEBP.',
        'COMPROBANTE_INVALIDO',
      ),
    )
  })
}

router.post('/', checkPermission('billing:subscriptions:manage'), controller.instruir)
router.get('/intentos', checkPermission('billing:subscriptions:read'), controller.intentos)
// El permiso primero: a quien no puede, no se le leen 10 MB a memoria.
router.post('/aviso', checkPermission('billing:subscriptions:manage'), archivoDelComprobante, controller.avisar)

export default router
