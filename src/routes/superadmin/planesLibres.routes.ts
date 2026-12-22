import { Router } from 'express'
import * as controller from '@/controllers/superadmin/planesLibres.controller'
const router = Router()
// Planes libres B6 (E9): cortesía, extender prueba y corregir un fin. Hereda el token y el rol SUPERADMIN del padre (superadmin.routes).
router.post('/venues/:venueId/cortesia', controller.cortesia)
router.post('/venues/:venueId/extender-prueba', controller.extender)
router.patch('/contratos/:contratoId/fin', controller.corregir)
// C5 · «Avisos de pago». `buscar` va antes de `:intentoId`, o Express lo tomaría como un id.
router.get('/avisos-de-pago', controller.avisosDePago)
router.get('/avisos-de-pago/buscar', controller.buscarAvisoPorFolio)
router.get('/avisos-de-pago/:intentoId', controller.detalleDeAviso)
router.post('/avisos-de-pago/:intentoId/elegir', controller.elegirOfertaDelAviso)
router.post('/avisos-de-pago/:intentoId/ligar', controller.ligarAvisoAIntento)
router.post('/avisos-de-pago/:intentoId/confirmar', controller.confirmarAviso)
router.post('/avisos-de-pago/:intentoId/no-llego', controller.noLlegoAviso)
router.post('/avisos-de-pago/:intentoId/devolver', controller.devolverAvisoDePago)
router.get('/pedidos-de-terminal', controller.pedidosDeTerminal)
export default router
