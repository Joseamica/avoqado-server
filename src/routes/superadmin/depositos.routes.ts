import { Router } from 'express'
import multer from 'multer'
import * as controller from '@/controllers/superadmin/depositos.controller'
import { preserveContext } from '@/observability/preserveContext'

/**
 * Planes libres C2: abonos SPEI comprobados en el banco (/api/v1/superadmin/depositos). Hereda el token y el rol SUPERADMIN del padre
 * (`superadmin.routes.ts`). La aprobación de un pedido con su depósito vive en `terminalOrder.routes.ts` (`/:id/aprobar-spei`).
 */
const router = Router()

// La evidencia de la salida: un archivo opcional, en memoria (el servicio lo guarda en el almacenamiento privado y valida tipo y tamaño).
const evidencia = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } })

router.post('/devolucion', controller.devolucion)
router.post('/:id/tomar', controller.tomar)
router.post('/:id/devuelto', preserveContext(evidencia.single('evidencia')), controller.devuelto)
router.post('/:id/explicar', controller.explicar)
router.post('/:id/corregir', controller.corregir)

export default router
