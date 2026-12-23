import { Router } from 'express'
import { validateRequest } from '../../middlewares/validation'
import * as controller from '../../controllers/superadmin/moneyCases.controller'
import { closeMoneyCaseSchema, listMoneyCasesSchema } from './moneyCases.schemas'

/**
 * Casos de dinero (hz:38974bf4:D2). Montado en `/money-cases` desde superadmin.routes.ts, que ya exige token y rol SUPERADMIN.
 *
 *   GET   /api/v1/superadmin/money-cases?estado=abiertos|cerrados&cursor=&limit=
 *   POST  /api/v1/superadmin/money-cases/:id/cerrar
 */
const router = Router()

router.get('/', validateRequest(listMoneyCasesSchema), controller.list)
router.post('/:id/cerrar', validateRequest(closeMoneyCaseSchema), controller.close)

export default router
