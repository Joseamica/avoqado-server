import { Router } from 'express'
import * as controller from '@/controllers/superadmin/planesLibres.controller'
const router = Router()
// Planes libres B6 (E9): cortesía, extender prueba y corregir un fin. Hereda el token y el rol SUPERADMIN del padre (superadmin.routes).
router.post('/venues/:venueId/cortesia', controller.cortesia)
router.post('/venues/:venueId/extender-prueba', controller.extender)
router.patch('/contratos/:contratoId/fin', controller.corregir)
export default router
