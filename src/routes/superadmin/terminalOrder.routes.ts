import { Router } from 'express'
import * as terminalOrderSuperadminController from '../../controllers/superadmin/terminalOrder.superadmin.controller'
import {
  aprobarComprobanteSchema,
  assignSerialsSchema,
  markShippedSchema,
  rechazarComprobanteSchema,
} from '../../schemas/superadmin/terminalOrder.superadmin.schema'
import { validateRequest } from '../../middlewares/validation'
import * as depositosController from '../../controllers/superadmin/depositos.controller'

const router = Router()

/**
 * Superadmin TPV-orders routes — Plan 1 · Task 16.
 *
 * Base path: /api/v1/superadmin/tpv-orders
 *
 * All routes require SUPERADMIN role (enforced by parent router middleware
 * in src/routes/superadmin.routes.ts).
 */

/**
 * @route   GET /api/v1/superadmin/tpv-orders
 * @desc    List every TerminalOrder across all venues (newest first)
 * @access  Superadmin only
 */
router.get('/', terminalOrderSuperadminController.listAllOrdersHandler)

/**
 * @route   GET /api/v1/superadmin/tpv-orders/:id
 * @desc    Get one order with items, venue, terminals, createdBy
 * @access  Superadmin only
 */
router.get('/:id', terminalOrderSuperadminController.getOrderHandler)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/assign-serials
 * @desc    Create Terminals + advance order to SERIALS_ASSIGNED
 * @access  Superadmin only
 */
router.post('/:id/assign-serials', validateRequest(assignSerialsSchema), terminalOrderSuperadminController.assignSerialsHandler)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/mark-shipped
 * @desc    Advance order to SHIPPED (requires SERIALS_ASSIGNED + tracking)
 * @access  Superadmin only
 */
router.post('/:id/mark-shipped', validateRequest(markShippedSchema), terminalOrderSuperadminController.markShippedHandler)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/corregir-guia
 * @desc    Fix the carrier and tracking number of an order already SHIPPED, and email the customer the right one
 * @access  Superadmin only
 */
router.post('/:id/corregir-guia', validateRequest(markShippedSchema), terminalOrderSuperadminController.corregirGuiaHandler)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/mark-delivered
 * @desc    Advance order to DELIVERED (requires SHIPPED)
 * @access  Superadmin only
 */
router.post('/:id/mark-delivered', terminalOrderSuperadminController.markDeliveredHandler)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/aprobar-spei
 * @desc    Planes libres C2: aprueba un pedido SPEI con los datos de su depósito (depositoSchema + comprobanteSubidoEn)
 * @access  Superadmin only
 */
router.post('/:id/aprobar-spei', depositosController.aprobarSpei)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/aprobar-comprobante
 * @desc    Aprueba el comprobante SPEI que se tenía en pantalla, sin la liga del correo (hz:7ec64f51:D13)
 * @access  Superadmin only
 */
router.post(
  '/:id/aprobar-comprobante',
  validateRequest(aprobarComprobanteSchema),
  terminalOrderSuperadminController.aprobarComprobanteHandler,
)

/**
 * @route   POST /api/v1/superadmin/tpv-orders/:id/rechazar-comprobante
 * @desc    Rechaza el comprobante SPEI que se tenía en pantalla, con su motivo (le llega al cliente)
 * @access  Superadmin only
 */
router.post(
  '/:id/rechazar-comprobante',
  validateRequest(rechazarComprobanteSchema),
  terminalOrderSuperadminController.rechazarComprobanteHandler,
)

export default router
