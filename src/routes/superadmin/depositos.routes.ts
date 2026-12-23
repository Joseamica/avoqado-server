import { NextFunction, Request, Response, Router } from 'express'
import multer from 'multer'
import * as controller from '@/controllers/superadmin/depositos.controller'
import { BadRequestError } from '@/errors/AppError'
import { preserveContext } from '@/observability/preserveContext'

/**
 * Planes libres C2: abonos SPEI comprobados en el banco (/api/v1/superadmin/depositos). Hereda el token y el rol SUPERADMIN del padre
 * (`superadmin.routes.ts`), que corren antes de leer el archivo. La aprobación de un pedido con su depósito vive en
 * `terminalOrder.routes.ts` (`/:id/aprobar-spei`).
 */
const router = Router()

// La evidencia de la salida: un archivo opcional, en memoria (el servicio lo guarda en el almacenamiento privado y vuelve a medir).
const TIPOS = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp']
const evidencia = multer({
  storage: multer.memoryStorage(),
  // `+ 1`: busboy corta el archivo que LLEGA al límite; con el número pelón, 10 MB exactos no pasarían.
  // Los cinco campos del SPEI de la salida, cortos: con margen, nunca 1 MB por campo.
  limits: { fileSize: 10 * 1024 * 1024 + 1, files: 1, fields: 10, fieldSize: 1024 },
  fileFilter: (_req, file, acepta) =>
    TIPOS.includes(file.mimetype) ? acepta(null, true) : acepta(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname)),
})
const leerEvidencia = preserveContext(evidencia.single('evidencia'))
/** Lo que salga mal al leer el archivo (pesado, otro tipo, dos archivos, campos de más) es de lo que mandaron: 400, nunca 500. */
function archivoDeLaEvidencia(req: Request, res: Response, next: NextFunction) {
  leerEvidencia(req, res, (error?: unknown) => {
    if (!error) return next()
    const codigo = error instanceof multer.MulterError ? error.code : null
    if (!codigo) return next(error)
    return next(
      new BadRequestError(
        codigo === 'LIMIT_FILE_SIZE'
          ? 'La evidencia pesa más de 10 MB.'
          : codigo === 'LIMIT_FIELD_COUNT' || codigo === 'LIMIT_FIELD_VALUE' || codigo === 'LIMIT_FIELD_KEY'
            ? 'La salida trae datos de más o demasiado largos.'
            : 'Sube una sola evidencia en PDF, PNG, JPG o WEBP.',
        'EVIDENCIA_INVALIDA',
      ),
    )
  })
}

router.post('/devolucion', controller.devolucion)
router.post('/:id/tomar', controller.tomar)
router.post('/:id/devuelto', archivoDeLaEvidencia, controller.devuelto)
router.post('/:id/explicar', controller.explicar)
router.post('/:id/corregir', controller.corregir)

export default router
