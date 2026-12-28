import { Router } from 'express'

import * as controller from '@/controllers/dashboard/panelDeNegocios.controller'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { checkOwnerAccess } from '@/middlewares/checkOwnerAccess.middleware'
import { validateRequest } from '@/middlewares/validation'
import { panelDeNegociosSchema } from '@/schemas/dashboard/panelDeNegocios.schema'

const router = Router()

router.get('/my-businesses/overview', authenticateTokenMiddleware, validateRequest(panelDeNegociosSchema), controller.misNegocios)
router.get(
  '/organizations/:orgId/panel',
  authenticateTokenMiddleware,
  checkOwnerAccess,
  validateRequest(panelDeNegociosSchema),
  controller.unNegocio,
)

export default router
