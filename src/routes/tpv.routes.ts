import { permisoDeReembolsoSegunElCobro } from '../middlewares/permisoDeReembolso.middleware'
import { cajaDelCobroDelCuerpo } from '../services/shared/cajaDelCobro'
import { PaymentStatus, StaffRole } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import express, { NextFunction, Request, Response } from 'express'
import logger from '../config/logger'
import { fromZonedTime } from 'date-fns-tz'
import { getVenueTimezone } from '../services/dashboard/commission/commission-utils'
import { zonaValida } from '../utils/datetime'
import { venueMonthKey } from '../utils/venueDateKeys'
import rateLimit from 'express-rate-limit'
import * as activationController from '../controllers/tpv/activation.controller'
import { acceptSims, listMySims, rejectSim } from '../controllers/tpv/simCustody.tpv.controller'
import { simCustodyIdempotency } from '../middlewares/simCustodyIdempotency.middleware'
import { requireSerializedInventoryVenue } from '../middlewares/requireSerializedInventory.middleware'
import * as appUpdateController from '../controllers/tpv/appUpdate.tpv.controller'
import * as authController from '../controllers/tpv/auth.tpv.controller'
import * as cryptoController from '../controllers/tpv/crypto.tpv.controller'
import * as customerController from '../controllers/tpv/customer.tpv.controller'
import * as discountController from '../controllers/tpv/discount.tpv.controller'
import * as floorElementController from '../controllers/tpv/floor-element.tpv.controller'
import * as heartbeatController from '../controllers/tpv/heartbeat.tpv.controller'
import * as menuTpvController from '../controllers/tpv/menu.tpv.controller'
import * as orderController from '../controllers/tpv/order.tpv.controller'
import * as orderTableController from '../controllers/tpv/order-table.tpv.controller'
import * as paymentController from '../controllers/tpv/payment.tpv.controller'
import * as receiptForPaymentController from '../controllers/shared/receiptForPayment.controller'
import * as merchantRoutingController from '../controllers/tpv/merchantRouting.tpv.controller'
import { merchantEligibilityRequestSchema } from '../schemas/dashboard/merchantRouting.schema'
import { ValidateReferralCodeSchema, CaptureReferralSchema, ForceOverrideReferralSchema } from '../schemas/dashboard/referrals.schemas'
import * as refundController from '../controllers/tpv/refund.tpv.controller'
import * as referralsTpvController from '../controllers/tpv/referrals.tpv.controller'
import * as reportsController from '../controllers/tpv/reports.tpv.controller'
import * as saleVerificationController from '../controllers/tpv/sale-verification.tpv.controller'
import * as shiftController from '../controllers/tpv/shift.tpv.controller'
import * as syncTpvController from '../controllers/tpv/sync.tpv.controller'
import * as tableController from '../controllers/tpv/table.tpv.controller'
import * as terminalController from '../controllers/tpv/terminal.tpv.controller'
import * as terminalPaymentTpvController from '../controllers/tpv/terminal-payment.tpv.controller'
import { declararSinCobroDesdeLaTerminal } from '../controllers/mobile/terminal-payment.mobile.controller'
import * as timeEntryController from '../controllers/tpv/time-entry.tpv.controller'
import * as tpvMessageController from '../controllers/tpv/tpv-message.tpv.controller'
import * as trainingController from '../controllers/tpv/training.tpv.controller'
import * as venueController from '../controllers/tpv/venue.tpv.controller'
import * as angelpayValidationController from '../controllers/tpv/angelpayValidation.tpv.controller'
import onlineOrdersTpvRoutes from './tpv/onlineOrders.tpv.routes'
import giftCardsTpvRoutes from './tpv/giftCards.tpv.routes'
import campoTpvRouter from './campo.tpv.routes'
import AppError from '../errors/AppError'
import { getPromoterCashOut, withdrawAsPromoter } from '../services/dashboard/cash-out/cash-out.promoter.service'
import { conNombresViejosDeLaTerminal, listaDeLaTpv, literalesDeListaExacta } from '../lib/permisosDelRol'
import { resolveStaffVenuePermissions } from '../lib/resolveEffectivePermissions'
import { authenticateTokenMiddleware } from '../middlewares/authenticateToken.middleware'
import * as kioskCheckInController from '../controllers/kiosk/kioskCheckIn.controller'
import { checkFeatureAccess } from '../middlewares/checkFeatureAccess.middleware'
import { checkPermission, resolveUserRoleForVenue } from '../middlewares/checkPermission.middleware'
import { permisoOAutorizacionDelCierre } from '../middlewares/permisoOAutorizacionDelCierre.middleware'
import { MASTER_ADMIN_PRINCIPAL_ID } from '../lib/authPrincipals'
import { CHECKED_UNCHARGED_PERMISSION, NO_INSTRUMENT_PERMISSION } from '../services/tpv/no-instrument-resolution.service'
import {
  noInstrumentPinRateLimiter,
  pinChecadorTpvRateLimiter,
  pinLoginRateLimiter,
  pinMasterRateLimiter,
} from '../middlewares/pin-login-rate-limit.middleware'
import { exigirTerminalQuePuedeEntrar } from '../middlewares/pinSoloDesdeSusAparatos.middleware'
import { touchTerminalHeartbeatMiddleware } from '../middlewares/touchTerminalHeartbeat.middleware'
import { requireVenueMembership, validateVenueAccess } from '../middlewares/validateVenueAccess.middleware'
import { permisoDeLiberacion } from '../middlewares/permisoDeLiberacion.middleware'
import { permisoDeUnirCuentas } from '../middlewares/permisoDeUnirCuentas.middleware'
import { checkTableOwnership } from '../middlewares/checkTableOwnership.middleware'
import { validateRequest } from '../middlewares/validation'
import { activateTerminalSchema } from '../schemas/activation.schema'
import { recordPromoterPingSchema } from '../schemas/promoterLocation.schema'
import { recordPromoterPing } from '../services/promoters/promoterLocation.service'
import { getStaffProgressQuerySchema, trainingIdParamSchema, updateProgressSchema } from '../schemas/superadmin/training.schema'
import {
  addOrderCustomerSchema,
  addOrderItemsSchema,
  applyAutomaticDiscountsSchema,
  applyCouponCodeSchema,
  applyDiscountSchema,
  applyManualDiscountSchema,
  applyPredefinedDiscountSchema,
  assignTableSchema,
  cancelCryptoPaymentSchema,
  clearTableSchema,
  compItemsSchema,
  createAndAddCustomerSchema,
  createOrderWithItemsSchema,
  cuentasPorCobrarSchema,
  retirarVentaSinCobroSchema,
  createProofOfSaleSchema,
  setVerificationNumberSchema,
  terminalVerificationPageSchema,
  checkLinkingNumberSchema,
  verificationStatusesSchema,
  createSaleVerificationSchema,
  getAvailableDiscountsSchema,
  getCryptoPaymentStatusSchema,
  getOrderDiscountsSchema,
  getSaleVerificationSchema,
  initiateCryptoPaymentSchema,
  getCryptoOperationSchema,
  listSaleVerificationsSchema,
  logoutSchema,
  orderParamsSchema,
  paymentRouteSchema,
  paymentsQuerySchema,
  pinLoginSchema,
  recordFastPaymentParamsSchema,
  recordPaymentBodySchema,
  recordPaymentParamsSchema,
  refreshTokenSchema,
  removeOrderCustomerSchema,
  removeOrderDiscountSchema,
  removeOrderItemSchema,
  reportarResultadoDelReversoSchema,
  sendReceiptBodySchema,
  sendReceiptParamsSchema,
  sendWhatsAppReceiptBodySchema,
  serialNumberParamSchema,
  shiftIdentityQuerySchema,
  shiftQuerySchema,
  shiftsQuerySchema,
  shiftsSummaryQuerySchema,
  tableParamsSchema,
  tpvFeedbackSchema,
  updateGuestInfoSchema,
  validateCouponSchema,
  venueIdParamSchema,
  voidItemsSchema,
} from '../schemas/tpv.schema'
import * as goalResolutionService from '../services/dashboard/commission/goal-resolution.service'
import * as productService from '../services/dashboard/product.dashboard.service'
import { ensureQuantityInventoryRow, inventoryMethodForNewProduct } from '../services/dashboard/quantityInventoryRow'
import { categoriaParaProductoSinCategoria } from '../services/mobile/categoriaGeneral.service'
import { logAction } from '../services/dashboard/activity-log.service'
import { toLegacyProductPayload } from '../utils/legacyProductPayload'
import * as rolePermissionService from '../services/dashboard/rolePermission.service'
import emailService from '../services/email.service'
import { moduleService } from '../services/modules/module.service'
import { serializedInventoryService } from '../services/serialized-inventory/serializedInventory.service'
import { simRegistrationService } from '../services/serialized-inventory/simRegistration.service'
import { abrioLaCajaQuienPuede } from '../services/tpv/firmaDeAutor.service'
import * as orderTpvService from '../services/tpv/order.tpv.service'
import prisma from '../utils/prismaClient'
import {
  assertLegacyCatalogGovernanceForVenue,
  assertLegacyProductReferencesForVenue,
  resolveLegacyCatalogActor,
  writeLegacyServiceProductCreationAuditForVenue,
} from '../services/master-catalog/catalogGovernance.service'

import * as walletScanController from '../controllers/tpv/walletScan.tpv.controller'
import { avisarSiLaVentaDeLaColaFalla } from '../services/mobile/avisoDeVentaSinRed'
import {
  checkCortesiaPermissionIfPresent,
  checkCuponConPinIfPresent,
  checkDescuentoManualPermissionIfPresent,
  checkCortesiaEnDescuento,
} from '../middlewares/cortesiaPidePermiso.middleware'
import { esSuperadminDeLaSesion, esSuperadminReal } from '../services/access/rolVigente'
import { leerCorte } from '../services/shared/salidaOlvidada'
import { fichaJuntadaEnCuenta } from '../middlewares/fichaJuntada.middleware'

const router = express.Router()
// hz:95925cb6:D13: el id de una ficha que se juntó con otra se vuelve el de la que quedó.
router.param('customerId', fichaJuntadaEnCuenta)

// Touch terminal.lastHeartbeat as a side-effect of any authenticated TPV request.
// Hooks into res.on('finish') so it runs after the route handler (when authContext
// is populated) and after the response is sent (zero added latency). Public TPV
// endpoints (heartbeat, activation, check-update) carry no authContext and are
// skipped by the middleware itself. See middleware file for full design notes.
router.use(touchTerminalHeartbeatMiddleware)

/**
 * @openapi
 * components:
 *   schemas:
 *     VenueIdResponse:
 *       type: object
 *       properties:
 *         venueId:
 *           type: string
 *           format: cuid
 *           description: The ID of the venue
 *       required:
 *         - venueId
 *     TerminalMerchantResponse:
 *       type: object
 *       properties:
 *         venueId:
 *           type: string
 *           format: cuid
 *           description: The ID of the venue
 *         terminalId:
 *           type: string
 *           format: uuid
 *           description: Menta's terminal UUID (required for payment processing - automatically fetched and cached)
 *         serialCode:
 *           type: string
 *           description: The serial number of the terminal
 *         status:
 *           type: string
 *           enum: [ACTIVE, INACTIVE, MAINTENANCE]
 *           description: Current status of the terminal
 *         model:
 *           type: string
 *           description: Terminal model/type
 *         hardwareVersion:
 *           type: string
 *           description: Hardware version
 *         features:
 *           type: array
 *           items:
 *             type: string
 *           description: Terminal capabilities/features
 *       required:
 *         - venueId
 *         - terminalId
 *         - serialCode
 *         - status
 *
 *     VenueTPVResponse:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: cuid
 *         name:
 *           type: string
 *         slug:
 *           type: string
 *         type:
 *           type: string
 *           enum: [RESTAURANT, BAR, CAFE, FOOD_TRUCK, OTHER]
 *         address:
 *           type: string
 *         city:
 *           type: string
 *         staff:
 *           type: array
 *           items:
 *             type: object
 *             properties:
 *               pin:
 *                 type: string
 *                 nullable: true
 *                 description: Siempre null. El PIN del personal no sale de esta ruta (hz:b18b3ed3:D2)
 *               staff:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: string
 *                   firstName:
 *                     type: string
 *                   lastName:
 *                     type: string
 */

/**
 * @openapi
 * /tpv/venues/{venueId}:
 *   get:
 *     tags:
 *       - TPV - Venues
 *     summary: Get venue details for TPV
 *     description: Retrieve venue information including staff details for TPV usage
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     responses:
 *       200:
 *         description: Venue details retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/VenueTPVResponse'
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       404:
 *         description: Venue not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   example: "Venue with ID {venueId} not found"
 *       500:
 *         description: Internal server error
 */
/**
 * SECURITY UPDATE: This endpoint now requires authentication and permission checks.
 * Middlewares order: authenticateTokenMiddleware -> checkPermission -> validateRequest -> controller
 */
router.get(
  '/venues/:venueId',
  authenticateTokenMiddleware,
  checkPermission('home:read'),
  validateRequest(venueIdParamSchema),
  venueController.getVenueById,
)

/**
 * @openapi
 * /tpv/serial-number/{serialNumber}:
 *   get:
 *     tags:
 *       - TPV - Venues
 *     summary: Get terminal information from serial number (Smart Caching)
 *     description: |
 *       Retrieve complete terminal information including venue ID and Menta terminal UUID for payment processing.
 *
 *       **Smart Caching Behavior:**
 *       - First request: Fetches terminal ID from Menta API and caches it in database
 *       - Subsequent requests: Returns cached terminal ID (no API call to Menta)
 *
 *       This ensures optimal performance while maintaining accurate terminal information.
 *     parameters:
 *       - in: path
 *         name: serialNumber
 *         required: true
 *         schema:
 *           type: string
 *         description: The serial number of the terminal (printed on hardware)
 *     responses:
 *       200:
 *         description: Terminal information retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TerminalMerchantResponse'
 *       404:
 *         description: Terminal not found or not registered in Menta
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   examples:
 *                     terminal_not_found:
 *                       value: "Terminal not found"
 *                     venue_not_found:
 *                       value: "VenueId not found"
 *                     menta_not_found:
 *                       value: "Terminal {serialNumber} not found in Menta system. Please register the terminal in Menta dashboard first."
 *       500:
 *         description: Internal server error or Menta API unavailable
 */
router.get('/serial-number/:serialNumber', validateRequest(serialNumberParamSchema), venueController.getVenueIdFromSerialNumber)

/**
 * @openapi
 * /tpv/status-sync/{serialNumber}:
 *   get:
 *     tags:
 *       - TPV - Terminal Status
 *     summary: Get terminal status for synchronization
 *     description: Retrieve current terminal status from server for synchronization purposes
 *     parameters:
 *       - in: path
 *         name: serialNumber
 *         required: true
 *         schema:
 *           type: string
 *         description: The serial number of the terminal
 *     responses:
 *       200:
 *         description: Terminal status retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 status:
 *                   type: string
 *                   description: Current terminal status
 *                 message:
 *                   type: string
 *                 lastSeen:
 *                   type: string
 *                   format: date-time
 *                   description: Last time terminal was seen
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *                   description: Current server timestamp
 *       404:
 *         description: Terminal not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 error:
 *                   type: string
 *                   example: "Terminal not found"
 *       500:
 *         description: Internal server error
 */
router.get('/status-sync/:serialNumber', validateRequest(serialNumberParamSchema), heartbeatController.getTerminalStatus)

/**
 * @openapi
 * /api/v1/tpv/heartbeat:
 *   post:
 *     tags: [TPV Health]
 *     summary: Process heartbeat from TPV terminal (unauthenticated)
 *     description: |
 *       Unauthenticated endpoint for TPV terminals to send periodic heartbeat data.
 *       Follows Square/Toast POS pattern: heartbeats are sent BEFORE login to enable
 *       terminal health monitoring. Backend uses this to determine ONLINE/OFFLINE status.
 *
 *       **Design Pattern (Square/Toast):**
 *       - Heartbeat does NOT require authentication
 *       - Terminal sends heartbeat every 30 seconds
 *       - Backend marks terminal as ONLINE if heartbeat received < 2 minutes
 *       - Backend marks terminal as OFFLINE if no heartbeat > 2 minutes
 *       - Offline status does NOT block login (terminal can recover automatically)
 *
 *       **Race Condition Prevention:**
 *       - Endpoint is idempotent (multiple simultaneous heartbeats are safe)
 *       - Only updates lastHeartbeat timestamp, does not change operational status
 *       - Login can proceed even if terminal is OFFLINE
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - terminalId
 *               - timestamp
 *               - status
 *             properties:
 *               terminalId:
 *                 type: string
 *                 description: Terminal serial number (without AVQD- prefix)
 *                 example: "1A2B3C4D5E6F"
 *               timestamp:
 *                 type: string
 *                 format: date-time
 *                 description: Heartbeat timestamp in ISO 8601 format
 *                 example: "2025-01-22T18:30:00.000Z"
 *               status:
 *                 type: string
 *                 enum: [ACTIVE, MAINTENANCE]
 *                 description: Current terminal operational status
 *               version:
 *                 type: string
 *                 description: AvoqadoPOS app version
 *                 example: "1.0.0"
 *               systemInfo:
 *                 type: object
 *                 description: Device health metrics (battery, memory, storage, etc.)
 *               networkInfo:
 *                 type: object
 *                 description: Network connection details (type, quality, etc.)
 *     responses:
 *       200:
 *         description: Heartbeat processed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 message:
 *                   type: string
 *                   example: "Heartbeat processed successfully"
 *                 serverStatus:
 *                   type: string
 *                   enum: [ACTIVE, INACTIVE, MAINTENANCE, RETIRED]
 *                   description: Server's view of terminal status (for sync)
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *       400:
 *         description: Invalid heartbeat data
 *       404:
 *         description: Terminal not found or not activated
 */
// Anonymous health reports remain supported. Command delivery additionally needs a
// device secret or a fully validated legacy staff token with a signed terminal serial.
const commandIdentity = (req: Request, res: Response, next: NextFunction) => {
  if (req.headers['x-tpv-command-token'] || !req.headers.authorization) return next()
  return authenticateTokenMiddleware(req, res, next)
}
router.post('/heartbeat', commandIdentity, heartbeatController.processHeartbeat)
router.post('/commands/permit', commandIdentity, heartbeatController.permitCommand)
router.post('/commands/ready', commandIdentity, heartbeatController.commandsReady)
router.post('/command-credential', authenticateTokenMiddleware, heartbeatController.provisionCommandCredential)

/**
 * @openapi
 * /api/v1/tpv/command-ack:
 *   post:
 *     tags:
 *       - TPV - Health & Commands
 *     summary: Acknowledge command execution (Square Terminal API pattern)
 *     description: |
 *       Called by TPV terminal after processing a command received via heartbeat.
 *       This completes the polling pattern:
 *       1. Dashboard sends command → stored as PENDING in TpvCommandQueue
 *       2. Terminal receives command via heartbeat response
 *       3. Terminal executes command and calls this endpoint
 *       4. Dashboard receives notification via WebSocket
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - commandId
 *               - resultStatus
 *             properties:
 *               commandId:
 *                 type: string
 *                 format: cuid
 *                 description: The ID of the command being acknowledged
 *               resultStatus:
 *                 type: string
 *                 enum: [SUCCESS, FAILED, REJECTED, TIMEOUT]
 *                 description: Result of command execution
 *               resultMessage:
 *                 type: string
 *                 description: Optional human-readable result message
 *               resultPayload:
 *                 type: object
 *                 description: Optional result data (e.g., exported log URL)
 *     responses:
 *       200:
 *         description: Acknowledgment processed successfully
 *       400:
 *         description: Invalid request (missing commandId or resultStatus)
 *       404:
 *         description: Command not found
 */
router.post('/command-ack', commandIdentity, heartbeatController.acknowledgeCommand)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders:
 *   get:
 *     tags:
 *       - TPV - Orders
 *     summary: Get all open orders for a venue
 *     description: Retrieve all open orders (orders with pending or partial payment status) for a specific venue
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     responses:
 *       200:
 *         description: List of open orders retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: string
 *                     format: cuid
 *                   orderNumber:
 *                     type: string
 *                   total:
 *                     type: number
 *                     format: decimal
 *                   paymentStatus:
 *                     type: string
 *                     enum: [PENDING, PARTIAL]
 *                   items:
 *                     type: array
 *                     items:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: string
 *                         quantity:
 *                           type: integer
 *                         unitPrice:
 *                           type: number
 *                         product:
 *                           type: object
 *                           properties:
 *                             id:
 *                               type: string
 *                             name:
 *                               type: string
 *                             price:
 *                               type: number
 *                   payments:
 *                     type: array
 *                     items:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: string
 *                         amount:
 *                           type: number
 *                         tipAmount:
 *                           type: number
 *                         method:
 *                           type: string
 *                   createdBy:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       firstName:
 *                         type: string
 *                       lastName:
 *                         type: string
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       404:
 *         description: Venue not found
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/orders',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(venueIdParamSchema),
  orderController.getOrders,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/pay-later:
 *   get:
 *     tags:
 *       - TPV - Orders
 *     summary: Get pay-later orders
 *     description: Get all orders marked as "pay later" (orders with customer linkage and pending payment status). Used by TPV to display "Pendientes de Pago" filter.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     responses:
 *       200:
 *         description: Pay-later orders retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     description: Order with customer information
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient permissions
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/orders/pay-later',
  authenticateTokenMiddleware,
  checkPermission('orders:read'), // Reuse existing permission
  validateRequest(venueIdParamSchema),
  orderController.getPayLaterOrders,
)

// hz:0e9fdf20:D11: las cuentas sin mesa que la terminal cobra (cita que ya llegó, «Pagar después»), con lo que falta de cada una.
router.get(
  '/venues/:venueId/cuentas-por-cobrar',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('orders:read'),
  validateRequest(cuentasPorCobrarSchema),
  orderController.getCuentasPorCobrar,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders:
 *   post:
 *     tags:
 *       - TPV - Orders
 *     summary: Create a new order
 *     description: Create a new order for quick orders, counter service, delivery, etc. Generates CUID orderId and sequential orderNumber.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               tableId:
 *                 type: string
 *                 nullable: true
 *                 description: Table ID (null for counter/quick orders)
 *               covers:
 *                 type: integer
 *                 default: 1
 *                 description: Number of people
 *               waiterId:
 *                 type: string
 *                 description: Staff member ID
 *               orderType:
 *                 type: string
 *                 enum: [DINE_IN, TAKEOUT, DELIVERY, PICKUP]
 *                 default: DINE_IN
 *     responses:
 *       201:
 *         description: Order created successfully
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Unauthorized
 *       500:
 *         description: Internal server error
 */
router.post('/venues/:venueId/orders', authenticateTokenMiddleware, checkPermission('orders:create'), orderController.createOrder)

router.post(
  '/venues/:venueId/orders/with-items',
  authenticateTokenMiddleware,
  checkPermission('orders:create'),
  validateRequest(createOrderWithItemsSchema),
  // S9: regalar una línea (`isCortesia`) pide `orders:comp`. DESPUÉS de validar: un cuerpo mal armado sigue siendo 400 del esquema (no
  // 403), y el candado lee el cuerpo ya parseado, el mismo que recibe el controlador.
  checkCortesiaPermissionIfPresent,
  checkDescuentoManualPermissionIfPresent,
  checkCuponConPinIfPresent,
  orderController.createOrderWithItems,
)

/**
 * POST /tpv/venues/{venueId}/orders/{orderId}/retirar-sin-cobro
 *
 * hz:e82938e1:D36 (20-nov): «atrás» en la pantalla de cobro de «Cobrar» SIN ningún intento de cobro. La venta que «Cobrar» creó al ir a
 * cobrar se anula (nunca se borra) en vez de quedarse abierta para siempre. Sólo una venta de Cobrar de ESTA terminal, declarada para
 * cobrarse en el momento (`payLater=false`), de las últimas 24 h, sin ningún pago ni solicitud del POS, revisado bajo el candado
 * (`ventaDeCobrarSinCobro.tpv.service.ts`). 200 `{ estado: 'RETIRADA' | 'YA_RETIRADA' }`.
 *
 * Permiso `orders:create` a propósito: quien armó la venta la retira antes de cobrar, como vaciar el carrito; no es «Cancelar cuenta»
 * (`orders:cancel-unpaid`), que cancela cualquier cuenta sin cobrar. Sin `TABLE_SERVICE`: Cobrar no es de mesas.
 */
router.post(
  '/venues/:venueId/orders/:orderId/retirar-sin-cobro',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('orders:create'),
  validateRequest(retirarVentaSinCobroSchema),
  orderController.retirarVentaSinCobro,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}:
 *   get:
 *     tags:
 *       - TPV - Orders
 *     summary: Get a specific order by ID
 *     description: Retrieve detailed information about a specific order including payment calculations
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the order
 *     responses:
 *       200:
 *         description: Order details retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                   format: cuid
 *                 orderNumber:
 *                   type: string
 *                 total:
 *                   type: number
 *                   format: decimal
 *                 paymentStatus:
 *                   type: string
 *                   enum: [PENDING, PARTIAL]
 *                 amount_left:
 *                   type: number
 *                   description: Amount remaining to be paid
 *                 items:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       quantity:
 *                         type: integer
 *                       unitPrice:
 *                         type: number
 *                       total:
 *                         type: number
 *                       product:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           name:
 *                             type: string
 *                           price:
 *                             type: number
 *                       paymentAllocations:
 *                         type: array
 *                         items:
 *                           type: object
 *                 payments:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       amount:
 *                         type: number
 *                       tipAmount:
 *                         type: number
 *                       method:
 *                         type: string
 *                       status:
 *                         type: string
 *                       allocations:
 *                         type: array
 *                         items:
 *                           type: object
 *                 createdBy:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *                 servedBy:
 *                   type: object
 *                   nullable: true
 *                   properties:
 *                     id:
 *                       type: string
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *       404:
 *         description: Order not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 error:
 *                   type: string
 *                   example: "Order not found"
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/orders/:orderId',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(orderParamsSchema),
  orderController.getOrder,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/payments:
 *   post:
 *     tags:
 *       - TPV - Payments
 *     summary: Get payments for a venue
 *     description: Retrieve payments with pagination and filtering options (uses POST for complex filters in body)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: query
 *         name: pageSize
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Number of items per page
 *       - in: query
 *         name: pageNumber
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               fromDate:
 *                 type: string
 *                 format: date-time
 *                 description: Filter payments from this date
 *               toDate:
 *                 type: string
 *                 format: date-time
 *                 description: Filter payments to this date
 *               staffId:
 *                 type: string
 *                 description: Filter payments by staff member ID
 *     responses:
 *       200:
 *         description: Payments retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       amount:
 *                         type: number
 *                       tipAmount:
 *                         type: number
 *                       method:
 *                         type: string
 *                       status:
 *                         type: string
 *                       processedBy:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           firstName:
 *                             type: string
 *                           lastName:
 *                             type: string
 *                       order:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           orderNumber:
 *                             type: string
 *                           total:
 *                             type: number
 *                 meta:
 *                   type: object
 *                   properties:
 *                     totalCount:
 *                       type: integer
 *                     currentPage:
 *                       type: integer
 *                     totalPages:
 *                       type: integer
 *                     hasNextPage:
 *                       type: boolean
 *                     hasPrevPage:
 *                       type: boolean
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       400:
 *         description: Invalid pagination parameters or filters
 *       500:
 *         description: Internal server error
 */
router.post(
  '/venues/:venueId/payments',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(paymentsQuerySchema),
  paymentController.getPayments,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/merchant-accounts:
 *   get:
 *     tags:
 *       - TPV - Payments
 *     summary: Get available merchant accounts for a venue
 *     description: Retrieve active merchant accounts configured for the venue for payment processing
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     responses:
 *       200:
 *         description: Merchant accounts retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: cuid
 *                         description: Merchant account ID
 *                       accountType:
 *                         type: string
 *                         enum: [PRIMARY, SECONDARY, TERTIARY]
 *                         description: Account type in the venue configuration
 *                       displayName:
 *                         type: string
 *                         description: User-friendly name for the account
 *                       providerName:
 *                         type: string
 *                         description: Payment provider name
 *                       providerCode:
 *                         type: string
 *                         description: Payment provider code
 *                       active:
 *                         type: boolean
 *                         description: Whether the account is active
 *                       hasValidCredentials:
 *                         type: boolean
 *                         description: Whether the account has valid credentials
 *                       displayOrder:
 *                         type: integer
 *                         description: Display order for UI
 *                       ecommerceMerchantId:
 *                         type: string
 *                         description: External merchant ID from provider
 *                 message:
 *                   type: string
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       404:
 *         description: Venue not found or not accessible
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/merchant-accounts',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(venueIdParamSchema),
  paymentController.getMerchantAccounts,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/merchant-eligibility:
 *   post:
 *     tags:
 *       - TPV - Payments
 *     summary: Evaluate conditional merchant visibility for the charge in progress
 *     description: >
 *       Evaluates MERCHANT_ROUTING_RULES (PREMIUM feature) with the current charge context
 *       (amount in PESOS, optional staff/location) and returns which merchant accounts the
 *       TPV should offer, an autoSelectMerchantAccountId when exactly one is eligible, and
 *       fallbackAll=true when none matched (the TPV shows all with a warning — a rule never
 *       blocks a sale). Venues without the feature get all merchants eligible (legacy behavior).
 */
router.post(
  '/venues/:venueId/merchant-eligibility',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(merchantEligibilityRequestSchema),
  merchantRoutingController.getMerchantEligibility,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/menta/route:
 *   post:
 *     tags:
 *       - TPV - Payments
 *     summary: Get Menta payment routing information
 *     description: Get dynamic merchant credentials and routing information for Menta payment processing
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - amount
 *               - merchantAccountId
 *               - terminalSerial
 *             properties:
 *               amount:
 *                 type: integer
 *                 description: Payment amount in cents
 *               factura:
 *                 type: boolean
 *                 description: Whether this payment should generate an invoice
 *                 default: false
 *               bin:
 *                 type: string
 *                 description: Card BIN (first 6 digits) for routing decisions
 *                 nullable: true
 *               merchantAccountId:
 *                 type: string
 *                 format: cuid
 *                 description: Selected merchant account ID
 *               terminalSerial:
 *                 type: string
 *                 description: Terminal serial number
 *     responses:
 *       200:
 *         description: Menta routing information retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     route:
 *                       type: string
 *                       description: Routing decision (primary/secondary/tertiary)
 *                     merchantId:
 *                       type: string
 *                       description: Merchant ID for this transaction
 *                     apiKeyMerchant:
 *                       type: string
 *                       description: API key for merchant operations
 *                     customerId:
 *                       type: string
 *                       description: Customer ID in Menta system
 *                     acquirer:
 *                       type: string
 *                       description: Acquirer identifier (BANORTE, GPS, etc.)
 *                 message:
 *                   type: string
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       404:
 *         description: Venue or merchant account not found
 *       500:
 *         description: Internal server error
 */
router.post(
  '/venues/:venueId/menta/route',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(paymentRouteSchema),
  paymentController.getMentaRoute,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/shift:
 *   get:
 *     tags:
 *       - TPV - Shifts
 *     summary: Get current active shift
 *     description: Retrieve the current active shift for a venue
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: query
 *         name: pos_name
 *         schema:
 *           type: string
 *         description: POS name (optional)
 *     responses:
 *       200:
 *         description: Current shift retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               oneOf:
 *                 - type: object
 *                   properties:
 *                     shift:
 *                       type: null
 *                   description: No active shift found
 *                 - type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     venueId:
 *                       type: string
 *                     startTime:
 *                       type: string
 *                       format: date-time
 *                     endTime:
 *                       type: string
 *                       format: date-time
 *                       nullable: true
 *                     createdAt:
 *                       type: string
 *                       format: date-time
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/shift',
  authenticateTokenMiddleware,
  checkPermission('shifts:read'),
  validateRequest(shiftQuerySchema),
  shiftController.getCurrentShift,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/shift/identity:
 *   get:
 *     tags:
 *       - TPV - Shifts
 *     summary: Which business shift is open, without figures
 *     description: |
 *       D24 (Testarudo, 22-nov-2026). Lo que la terminal necesita para pasarse sola a la caja abierta del negocio cuando la
 *       suya se cerró en otro aparato, aunque quien esté dentro no tenga `shifts:read` (Cocina): basta el permiso de cobrar.
 *       Sin ventas, propinas, órdenes ni efectivo esperado. `known` dice cómo está una caja que la terminal ya conoce, sólo si
 *       es de esta sucursal. GET /shift no cambia.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: known, in: query, required: false, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "{ shift: { id, venueId, status, startTime, staffId, startingCash, cashDrawerSessionId } | null, known: { id, venueId, status } | null }"
 *       403:
 *         description: Sin acceso a la sucursal (sin permiso de cobrar ni de leer turnos, el fondo llega en null)
 */
router.get(
  '/venues/:venueId/shift/identity',
  authenticateTokenMiddleware,
  // Permisos 4d-3: cualquiera del negocio (el servicio lo revisa); el fondo sólo a quien cobra o lee turnos.
  validateRequest(shiftIdentityQuerySchema),
  shiftController.getShiftIdentity,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/shifts/open:
 *   post:
 *     tags:
 *       - TPV - Shifts
 *     summary: Open a new shift
 *     description: |
 *       Abre el TURNO DE CAJA DEL NEGOCIO: un solo gesto que deja abiertos y ligados el turno
 *       (`Shift`) y el cajón físico (`CashDrawerSession`). Funciona igual con POS integrado y en
 *       modo autónomo.
 *
 *       Si el negocio ya tiene un turno abierto, NO es un error: se devuelve ese turno (201) en vez
 *       de crear un segundo. Si ya hay un cajón abierto, el turno se liga a él y hereda su fondo —
 *       el dinero que alguien contó gana sobre el que se teclea aquí.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - staffId
 *             properties:
 *               staffId:
 *                 type: string
 *                 format: cuid
 *                 description: Staff member opening the shift
 *               startingCash:
 *                 type: number
 *                 description: Starting cash amount
 *                 default: 0
 *               stationId:
 *                 type: string
 *                 description: POS station ID (optional)
 *     responses:
 *       201:
 *         description: Shift opened successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     venueId:
 *                       type: string
 *                     staffId:
 *                       type: string
 *                     startTime:
 *                       type: string
 *                       format: date-time
 *                     status:
 *                       type: string
 *                       enum: [OPEN]
 *                     startingCash:
 *                       type: number
 *                     externalId:
 *                       type: string
 *                       nullable: true
 *                     cashDrawerSessionId:
 *                       type: string
 *                       description: |
 *                         ADITIVO (3-sep-2026). El cajón físico que quedó ligado a este turno. Un
 *                         cliente que no lo lea se comporta exactamente como antes.
 *       400:
 *         description: Bad request - Missing required fields, or negative starting cash
 *       409:
 *         description: |
 *           Conflicto. `SHIFT_CLOSE_IN_PROGRESS` = hay un cierre de turno EN CURSO (transitorio:
 *           reintenta en unos segundos). `CASH_SHIFT_ALREADY_OPEN` = otra terminal ganó la carrera
 *           de apertura. `SHIFT_HANDOVER_RETRY` = no se pudo relevar el turno del día anterior.
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       404:
 *         description: Venue or staff not found
 *       500:
 *         description: Internal server error
 */
// 🔴 `tpv-shifts:create`, no `shifts:create`: abrir el turno de ESTA terminal es operar,
// no administrar turnos ajenos desde el back-office. Con `shifts:create` el CASHIER y el
// WAITER no podían abrirlo —y con turnos activos el POS deja Cobrar/Órdenes/Mesas
// apagados—, así que un gerente tenía que venir físicamente. MANAGER+ no pierde nada:
// sus puestos de fábrica traen `tpv-shifts:create`.
// hz:14c40593:D7: la caja abierta sin red la sube quien está adentro; si no puede abrir caja, vale el permiso de quien la abrió (su firma).
router.post(
  '/venues/:venueId/shifts/open',
  authenticateTokenMiddleware,
  checkPermission('tpv-shifts:create', { loHizoQuienPuede: abrioLaCajaQuienPuede }),
  shiftController.openShift,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/shifts/{shiftId}/close:
 *   post:
 *     tags:
 *       - TPV - Shifts
 *     summary: Close an existing shift
 *     description: >-
 *       Atomically closes one shift. New opted-in clients send cashReconciliationAction with a
 *       canonical Decimal(10,2) countedCash string. Existing top-level and nested cashDeclared
 *       bodies remain supported with their legacy semantics. Reconciliation problems never block
 *       the close; inspect the additive reconciliation outcome. Concurrent close attempts return 409.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: path
 *         name: shiftId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the shift to close
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               cashDeclared:
 *                 type: number
 *                 description: Legacy cash declaration (active Desktop/old clients; semantics unchanged)
 *               cardDeclared:
 *                 type: number
 *                 description: Card payment amount declared
 *                 default: 0
 *               vouchersDeclared:
 *                 type: number
 *                 description: Vouchers amount declared
 *                 default: 0
 *               otherDeclared:
 *                 type: number
 *                 description: Other payment methods amount declared
 *                 default: 0
 *               notes:
 *                 type: string
 *                 description: Optional closing notes
 *               closeData:
 *                 type: object
 *                 description: Legacy nested declaration shape used by older clients
 *                 properties:
 *                   cashDeclared:
 *                     type: number
 *                   cardDeclared:
 *                     type: number
 *                   vouchersDeclared:
 *                     type: number
 *                   otherDeclared:
 *                     type: number
 *                   notes:
 *                     type: string
 *               cashReconciliationAction:
 *                 type: string
 *                 enum: [COUNTED, SKIPPED]
 *                 description: Explicit additive reconciliation action; when present it owns the request
 *               countedCash:
 *                 type: string
 *                 pattern: '^(?:0|[1-9]\\d{0,7})(?:\\.\\d{1,2})?$'
 *                 example: '6000.00'
 *                 description: Total physical drawer cash including starting float; required only for COUNTED
 *     responses:
 *       200:
 *         description: Shift closed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     venueId:
 *                       type: string
 *                     staffId:
 *                       type: string
 *                     startTime:
 *                       type: string
 *                       format: date-time
 *                     endTime:
 *                       type: string
 *                       format: date-time
 *                     status:
 *                       type: string
 *                       enum: [CLOSED]
 *                     totalSales:
 *                       type: number
 *                     totalTips:
 *                       type: number
 *                     cashDeclared:
 *                       type: number
 *                     cardDeclared:
 *                       type: number
 *                     cashDifference:
 *                       type: string
 *                       nullable: true
 *                       example: "0.00"
 *                 reconciliation:
 *                   type: object
 *                   properties:
 *                     outcome:
 *                       type: string
 *                       enum: [APPLIED, SKIPPED, LEGACY_APPLIED, IGNORED_DISABLED, IGNORED_INVALID, IGNORED_OVERFLOW, NOT_REQUESTED]
 *                     countedCash:
 *                       type: string
 *                     cashDifference:
 *                       type: string
 *                     cashDrawer:
 *                       type: object
 *                       nullable: true
 *                       description: Fase 5 (unificación de caja) — arqueo del CAJÓN físico (Android/iOS) vigente al cerrar el turno. Campo NUEVO y opcional; ausente si ninguna caja cubrió el turno.
 *                       properties:
 *                         sessionId:
 *                           type: string
 *                         status:
 *                           type: string
 *                           enum: [OPEN, CLOSED]
 *                         deviceName:
 *                           type: string
 *                           nullable: true
 *                         openedAt:
 *                           type: string
 *                           format: date-time
 *                         closedAt:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                         expectedAmount:
 *                           type: number
 *                         counted:
 *                           type: boolean
 *                         actualAmount:
 *                           type: number
 *                           nullable: true
 *                         overShort:
 *                           type: number
 *                           nullable: true
 *       400:
 *         description: Bad request - Shift already closed
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       404:
 *         description: Shift not found
 *       409:
 *         description: Another request is closing this shift (code SHIFT_CLOSE_IN_PROGRESS)
 *       500:
 *         description: Internal server error
 */
// 🔴 `tpv-shifts:close`, no `shifts:close`: el corte al entregar caja es del cajero.
// Con `shifts:close` no podía hacerlo y el turno quedaba abierto — los cobros del
// siguiente cajero caían sin turno asignado y se perdía el conteo físico, que es
// justamente el dato para saber de quién es un faltante. Quién cerró queda auditado
// en ActivityLog (SHIFT_CLOSED con `actorStaffId`). MANAGER+ no pierde nada:
// `shifts:close` implica `tpv-shifts:close`.
router.post(
  '/venues/:venueId/shifts/:shiftId/close',
  authenticateTokenMiddleware,
  // Permisos 4d-3: o el permiso de la sesión, o el PIN de un gerente para ESTA caja (el servicio lo exige).
  permisoOAutorizacionDelCierre('tpv-shifts:close', 'cuerpo'),
  shiftController.closeShift,
)

router.get(
  '/venues/:venueId/shift-operations/:operationId',
  authenticateTokenMiddleware,
  permisoOAutorizacionDelCierre('shifts:read', 'encabezado'),
  shiftController.getShiftOperation,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/shifts:
 *   get:
 *     tags:
 *       - TPV - Shifts
 *     summary: Get shifts with pagination
 *     description: Retrieve shifts with pagination and filtering options
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: query
 *         name: pageSize
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Number of items per page
 *       - in: query
 *         name: pageNumber
 *         schema:
 *           type: integer
 *           default: 1
 *         description: Page number
 *       - in: query
 *         name: staffId
 *         schema:
 *           type: string
 *         description: Filter by staff member ID
 *       - in: query
 *         name: startTime
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter shifts from this date
 *       - in: query
 *         name: endTime
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter shifts to this date
 *     responses:
 *       200:
 *         description: Shifts retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       venueId:
 *                         type: string
 *                       startTime:
 *                         type: string
 *                         format: date-time
 *                       endTime:
 *                         type: string
 *                         format: date-time
 *                         nullable: true
 *                       tipsSum:
 *                         type: number
 *                       paymentSum:
 *                         type: number
 *                       avgTipPercentage:
 *                         type: number
 *                 meta:
 *                   type: object
 *                   properties:
 *                     totalCount:
 *                       type: integer
 *                     currentPage:
 *                       type: integer
 *                     totalPages:
 *                       type: integer
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       400:
 *         description: Invalid pagination parameters
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/shifts',
  authenticateTokenMiddleware,
  checkPermission('shifts:read'),
  validateRequest(shiftsQuerySchema),
  shiftController.getShifts,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/shifts-summary:
 *   get:
 *     tags:
 *       - TPV - Shifts
 *     summary: Get shift summary with totals
 *     description: Retrieve aggregated shift data with sales, tips, and staff breakdown
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: query
 *         name: staffId
 *         schema:
 *           type: string
 *         description: Filter by staff member ID
 *       - in: query
 *         name: startTime
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter shifts from this date
 *       - in: query
 *         name: endTime
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Filter shifts to this date
 *       - in: query
 *         name: soloCompletadasAlCorte
 *         schema:
 *           type: string
 *           enum: ['true', 'false']
 *         description: |
 *           With `true`, `summary.ordersCount` leaves out the orders that were finished after `endTime` (to compare "today so far" with
 *           "yesterday at this time"). Everything else in the response is unchanged. Ignored without `endTime`.
 *     responses:
 *       200:
 *         description: Shift summary retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     dateRange:
 *                       type: object
 *                       properties:
 *                         startTime:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                         endTime:
 *                           type: string
 *                           format: date-time
 *                           nullable: true
 *                     summary:
 *                       type: object
 *                       properties:
 *                         totalSales:
 *                           type: number
 *                         totalTips:
 *                           type: number
 *                         ordersCount:
 *                           type: integer
 *                         averageTipPercentage:
 *                           type: number
 *                         ratingsCount:
 *                           type: integer
 *                     waiterTips:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           staffId:
 *                             type: string
 *                           name:
 *                             type: string
 *                           amount:
 *                             type: number
 *                           count:
 *                             type: integer
 *       401:
 *         description: Unauthorized - missing or invalid token
 *       403:
 *         description: Forbidden - insufficient role permissions
 *       400:
 *         description: Invalid date filters
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/shifts-summary',
  authenticateTokenMiddleware,
  checkPermission('shifts:read'),
  validateRequest(shiftsSummaryQuerySchema),
  shiftController.getShiftsSummary,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/reports/historical:
 *   get:
 *     tags:
 *       - TPV Reports
 *     summary: Get historical sales summaries grouped by time period
 *     description: |
 *       Retrieve aggregated sales data for multiple time periods with period-over-period comparisons.
 *       Supports grouping by day, week, month, quarter, or year with automatic comparison calculations.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *       - in: query
 *         name: grouping
 *         required: true
 *         schema:
 *           type: string
 *           enum: [DAILY, WEEKLY, MONTHLY, QUARTERLY, YEARLY]
 *         description: Time grouping for aggregation
 *       - in: query
 *         name: startDate
 *         required: true
 *         schema:
 *           type: string
 *           format: date-time
 *         description: Start date for historical range (ISO 8601). Widened to the start of its period on the venue clock
 *       - in: query
 *         name: endDate
 *         required: true
 *         schema:
 *           type: string
 *           format: date-time
 *         description: End date for historical range (ISO 8601). Widened to the end of its period on the venue clock
 *       - in: query
 *         name: cursor
 *         required: false
 *         schema:
 *           type: string
 *         description: Pagination cursor (timestamp)
 *       - in: query
 *         name: limit
 *         required: false
 *         schema:
 *           type: integer
 *           default: 20
 *         description: Number of periods to return
 *     responses:
 *       200:
 *         description: Historical summaries retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     periods:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           periodStart:
 *                             type: string
 *                             format: date-time
 *                           periodEnd:
 *                             type: string
 *                             format: date-time
 *                           grouping:
 *                             type: string
 *                             enum: [DAILY, WEEKLY, MONTHLY, QUARTERLY, YEARLY]
 *                           label:
 *                             type: string
 *                             example: "15 Enero 2025"
 *                           subtitle:
 *                             type: string
 *                             example: "Martes"
 *                           totalSales:
 *                             type: number
 *                             description: Collected in the period, without tips and net of refunds. Same basis as `/shifts-summary`; negative if there were only refunds.
 *                           totalOrders:
 *                             type: integer
 *                             description: Completed orders opened in the period
 *                           totalProducts:
 *                             type: integer
 *                           averageOrderValue:
 *                             type: number
 *                           salesChange:
 *                             type: number
 *                             nullable: true
 *                             description: Percentage change vs previous period. Null while the period is still in progress, or without a positive base
 *                           ordersChange:
 *                             type: number
 *                             nullable: true
 *                             description: Percentage change vs previous period
 *                     pagination:
 *                       type: object
 *                       properties:
 *                         nextCursor:
 *                           type: string
 *                           nullable: true
 *                         hasMore:
 *                           type: boolean
 *       400:
 *         description: Invalid parameters
 *       404:
 *         description: Venue not found
 *       500:
 *         description: Internal server error
 */
router.get(
  '/venues/:venueId/reports/historical',
  authenticateTokenMiddleware,
  checkPermission('tpv-reports:read'),
  reportsController.getHistoricalReports,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/auth:
 *   post:
 *     tags:
 *       - TPV Auth
 *     summary: Staff sign-in using PIN
 *     description: Authenticate staff member using PIN for TPV access
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The ID of the venue
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               pin:
 *                 type: string
 *                 description: Staff PIN (4-6 digits)
 *                 example: "1234"
 *             required:
 *               - pin
 *     responses:
 *       200:
 *         description: Staff signed in successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                   format: cuid
 *                 staffId:
 *                   type: string
 *                   format: cuid
 *                 venueId:
 *                   type: string
 *                   format: cuid
 *                 role:
 *                   type: string
 *                   enum: [ADMIN, MANAGER, WAITER, CASHIER, KITCHEN]
 *                 permissions:
 *                   type: object
 *                   nullable: true
 *                 totalSales:
 *                   type: number
 *                   format: decimal
 *                 totalTips:
 *                   type: number
 *                   format: decimal
 *                 averageRating:
 *                   type: number
 *                   format: decimal
 *                 totalOrders:
 *                   type: integer
 *                 staff:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       format: cuid
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *                     email:
 *                       type: string
 *                       format: email
 *                     phone:
 *                       type: string
 *                       nullable: true
 *                     employeeCode:
 *                       type: string
 *                       nullable: true
 *                     photoUrl:
 *                       type: string
 *                       nullable: true
 *                     active:
 *                       type: boolean
 *                 venue:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       format: cuid
 *                     name:
 *                       type: string
 *       400:
 *         description: Bad request - Missing PIN or venue ID
 *       404:
 *         description: Pin Incorrecto
 *       500:
 *         description: Internal server error
 */

/**
 * @openapi
 * /tpv/activate:
 *   post:
 *     tags: [TPV - Activation]
 *     summary: Activate terminal with activation code
 *     description: |
 *       Activates a terminal using its serial number and a 6-character activation code.
 *       This is similar to Square POS device activation flow.
 *
 *       **First-time Setup:**
 *       1. Admin generates activation code from dashboard (expires in 7 days)
 *       2. Android app automatically detects device serial number
 *       3. User enters activation code manually
 *       4. Terminal becomes activated and receives venueId
 *       5. Subsequent app launches go directly to login screen
 *
 *       **Security:**
 *       - Maximum 5 failed attempts before lockout
 *       - Code expires after 7 days
 *       - Single-use codes (cleared after activation)
 *       - Case-insensitive code matching
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - serialNumber
 *               - activationCode
 *             properties:
 *               serialNumber:
 *                 type: string
 *                 description: Device serial number (auto-detected by Android app)
 *                 example: "AVQD-1A2B3C4D5E6F"
 *               activationCode:
 *                 type: string
 *                 description: 6-character alphanumeric code (case-insensitive)
 *                 example: "A3F9K2"
 *                 pattern: "^[A-Z0-9]{6}$"
 *     responses:
 *       200:
 *         description: Terminal activated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 venueId:
 *                   type: string
 *                   format: cuid
 *                   description: Venue ID assigned to this terminal
 *                 terminalId:
 *                   type: string
 *                   format: cuid
 *                   description: Terminal ID
 *                 venueName:
 *                   type: string
 *                   description: Venue name
 *                 venueSlug:
 *                   type: string
 *                   description: Venue URL slug
 *                 activatedAt:
 *                   type: string
 *                   format: date-time
 *                   description: Activation timestamp
 *       400:
 *         description: Bad request (invalid code, expired, already activated)
 *       401:
 *         description: Unauthorized (invalid code, too many attempts)
 *       404:
 *         description: Terminal not registered
 *       500:
 *         description: Internal server error
 */
router.post('/activate', validateRequest(activateTerminalSchema), activationController.activateTerminal)

/**
 * @openapi
 * /tpv/terminals/{serialNumber}/activation-status:
 *   get:
 *     tags: [TPV - Activation]
 *     summary: Check terminal activation status
 *     description: |
 *       Checks if a terminal is activated by verifying backend activatedAt field.
 *       Used by SplashScreen to prevent routing to LoginScreen when terminal is not activated.
 *
 *       **Square/Toast Pattern:**
 *       - SplashScreen calls this BEFORE routing to Login
 *       - If not activated → route to ActivationScreen
 *       - If activated → route to LoginScreen (if no session) or HomeScreen (if session)
 *       - If RETIRED → clear local data and force re-activation (will fail)
 *
 *       **Security:**
 *       - No authentication required (terminal needs to check before login)
 *       - Returns RETIRED status to force logout of stolen devices
 *       - Returns Spanish error messages for user-friendly UX
 *     parameters:
 *       - in: path
 *         name: serialNumber
 *         required: true
 *         schema:
 *           type: string
 *         description: Device serial number (e.g., AVQD-1A2B3C4D5E6F)
 *         example: "AVQD-2841548417"
 *     responses:
 *       200:
 *         description: Activation status returned successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 isActivated:
 *                   type: boolean
 *                   description: Whether terminal is activated (activatedAt !== null)
 *                 status:
 *                   type: string
 *                   enum: [ACTIVE, INACTIVE, MAINTENANCE, RETIRED]
 *                   description: Current terminal status
 *                 venueId:
 *                   type: string
 *                   format: cuid
 *                   description: Venue ID (null if not activated)
 *                   nullable: true
 *                 venueName:
 *                   type: string
 *                   description: Venue name (only if activated)
 *                 venueSlug:
 *                   type: string
 *                   description: Venue URL slug (only if activated)
 *                 activatedAt:
 *                   type: string
 *                   format: date-time
 *                   description: Activation timestamp (only if activated)
 *                 message:
 *                   type: string
 *                   description: Spanish user-friendly message
 *       404:
 *         description: Terminal not registered
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: "Terminal no registrado. Contacta a tu administrador."
 *       500:
 *         description: Internal server error
 */
router.get('/terminals/:serialNumber/activation-status', activationController.checkActivationStatus)

/**
 * @openapi
 * /tpv/terminals/{serialNumber}/config:
 *   get:
 *     tags: [TPV - Terminal Configuration]
 *     summary: Get terminal configuration with assigned merchant accounts
 *     description: |
 *       Fetch terminal configuration for Android TPV app on startup.
 *       Returns terminal info + assigned merchant accounts for multi-merchant support.
 *
 *       **Use Case:**
 *       - Android app calls this on startup to get dynamic config
 *       - No authentication required (terminal needs config before login)
 *       - Only returns active merchant accounts assigned to this terminal
 *
 *       **Multi-Merchant Flow:**
 *       1. Android fetches config for serial "2841548417"
 *       2. Backend returns terminal + 2 merchant accounts (Main + Ghost Kitchen)
 *       3. Android stores in TerminalConfig object
 *       4. User can switch between merchants in payment screen
 *     parameters:
 *       - in: path
 *         name: serialNumber
 *         required: true
 *         schema:
 *           type: string
 *           example: "2841548417"
 *         description: Terminal serial number (printed on hardware)
 *     responses:
 *       200:
 *         description: Terminal config retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     terminal:
 *                       type: object
 *                       properties:
 *                         id:
 *                           type: string
 *                           example: "term_xxxxx"
 *                         serialNumber:
 *                           type: string
 *                           example: "2841548417"
 *                         brand:
 *                           type: string
 *                           example: "PAX"
 *                         model:
 *                           type: string
 *                           example: "A910S"
 *                         status:
 *                           type: string
 *                           enum: [ACTIVE, INACTIVE, MAINTENANCE]
 *                         venueId:
 *                           type: string
 *                         venue:
 *                           type: object
 *                           properties:
 *                             id:
 *                               type: string
 *                             name:
 *                               type: string
 *                     merchantAccounts:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                             example: "ma_xxxxx"
 *                           displayName:
 *                             type: string
 *                             example: "Main Account"
 *                           serialNumber:
 *                             type: string
 *                             example: "2841548417"
 *                           posId:
 *                             type: string
 *                             example: "376"
 *                           environment:
 *                             type: string
 *                             enum: [SANDBOX, PRODUCTION]
 *                           merchantId:
 *                             type: string
 *                           credentials:
 *                             type: object
 *                             description: Encrypted credentials (decrypted by Android)
 *                           providerConfig:
 *                             type: object
 *       404:
 *         description: Terminal not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 message:
 *                   type: string
 *                   example: "Terminal not found with serial number: 2841548417"
 */
// ──────────────────────────────────────────────────────────────────────────────
// 🔴 Este endpoint es PÚBLICO (sin auth) y devuelve la configuración del comercio.
// El límite NO lo arregla —a quien ya tiene un serial le basta UNA petición— pero
// encarece raspar muchos seriales y deja el intento visible en el log.
// 60/min por IP es holgadísimo para uso legítimo: una terminal lo llama al arrancar,
// así que ni un local con decenas de terminales reiniciando a la vez lo alcanza.
// El arreglo de fondo (autenticar el endpoint y sacar credenciales del payload) exige
// desplegar la app de PAX antes — 3-5 días por la firma — y va aparte.
// ──────────────────────────────────────────────────────────────────────────────
const terminalConfigLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.ip,
  message: { error: 'RATE_LIMIT', message: 'Demasiadas solicitudes. Intenta de nuevo en un minuto.' },
})

router.get(
  '/terminals/:serialNumber/config',
  terminalConfigLimiter,
  validateRequest(serialNumberParamSchema),
  terminalController.getTerminalConfig,
)

// ==========================================
// APP UPDATE ENDPOINTS (Dual Update System)
// Avoqado self-managed updates (independent of Blumon)
// ==========================================

/**
 * @openapi
 * /tpv/check-update:
 *   get:
 *     tags:
 *       - TPV App Updates
 *     summary: Check if a newer app version is available (Avoqado updates)
 *     description: |
 *       **Dual Update System - Avoqado Source**
 *
 *       This endpoint checks for updates managed by Avoqado (independent of Blumon).
 *       The TPV app should check both sources:
 *       1. Blumon: Via CheckVersionUseCase (provider-managed)
 *       2. Avoqado: Via this endpoint (self-managed)
 *
 *       **No authentication required** - called before login.
 *
 *       **Flow:**
 *       1. TPV sends current versionCode and environment
 *       2. Backend checks for newer active version
 *       3. Returns update info including signed APK URL from Firebase Storage
 *
 *     parameters:
 *       - in: query
 *         name: currentVersion
 *         required: true
 *         schema:
 *           type: integer
 *         description: Current app versionCode (e.g., 6)
 *       - in: query
 *         name: environment
 *         required: true
 *         schema:
 *           type: string
 *           enum: [SANDBOX, PRODUCTION]
 *         description: App environment (matches build variant)
 *     responses:
 *       200:
 *         description: Update check result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 hasUpdate:
 *                   type: boolean
 *                 update:
 *                   type: object
 *                   properties:
 *                     versionName:
 *                       type: string
 *                       example: "1.3.0"
 *                     versionCode:
 *                       type: integer
 *                       example: 6
 *                     downloadUrl:
 *                       type: string
 *                       description: Firebase Storage URL for APK download
 *                     fileSize:
 *                       type: string
 *                       description: File size in bytes
 *                     checksum:
 *                       type: string
 *                       description: SHA-256 hash for integrity verification
 *                     releaseNotes:
 *                       type: string
 *                       description: Markdown changelog
 *                     isRequired:
 *                       type: boolean
 *                       description: Force update flag
 *       400:
 *         description: Invalid parameters
 */
router.get('/check-update', appUpdateController.checkForUpdate)

/**
 * @openapi
 * /tpv/report-update-installed:
 *   post:
 *     tags:
 *       - TPV App Updates
 *     summary: Report successful update installation (analytics)
 *     description: |
 *       Called after an update is successfully installed to track adoption.
 *       Updates the terminal's version record.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - versionCode
 *               - versionName
 *               - updateSource
 *             properties:
 *               versionCode:
 *                 type: integer
 *               versionName:
 *                 type: string
 *               updateSource:
 *                 type: string
 *                 enum: [AVOQADO, BLUMON]
 *               serialNumber:
 *                 type: string
 *     responses:
 *       200:
 *         description: Report recorded
 */
router.post('/report-update-installed', authenticateTokenMiddleware, appUpdateController.reportUpdateInstalled)

/**
 * @openapi
 * /tpv/report-install-attempt:
 *   post:
 *     tags: [TPV - App Updates]
 *     summary: Report APK install attempt (success or failure)
 *     description: |
 *       Called by TPV after every install attempt for diagnostics.
 *       Logs strategy used, timing, error details, and device info.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [versionName, success, strategy, androidVersion, durationMs, updateSource, deviceModel, packageName]
 *             properties:
 *               versionName:
 *                 type: string
 *               serialNumber:
 *                 type: string
 *               success:
 *                 type: boolean
 *               strategy:
 *                 type: string
 *                 enum: [PACKAGE_INSTALLER, PAX_SDK, BOTH_FAILED, EXCEPTION]
 *               errorMessage:
 *                 type: string
 *               androidVersion:
 *                 type: integer
 *               durationMs:
 *                 type: integer
 *               updateSource:
 *                 type: string
 *                 enum: [AVOQADO, BLUMON]
 *               deviceModel:
 *                 type: string
 *               packageName:
 *                 type: string
 *     responses:
 *       200:
 *         description: Install attempt reported
 */
router.post('/report-install-attempt', authenticateTokenMiddleware, appUpdateController.reportInstallAttempt)

/**
 * @openapi
 * /tpv/get-version:
 *   get:
 *     tags: [TPV - App Updates]
 *     summary: Get specific app version (for INSTALL_VERSION command)
 *     description: |
 *       Returns download information for a specific version by versionCode.
 *       Used by TPV when processing INSTALL_VERSION command to download
 *       a specific (older or newer) version for rollback/upgrade.
 *
 *       **Use Cases:**
 *       - Rollback to older stable version if new version has bugs
 *       - Upgrade specific terminals to a target version
 *       - SUPERADMIN-initiated version control
 *     parameters:
 *       - in: query
 *         name: versionCode
 *         required: true
 *         schema:
 *           type: integer
 *         description: The versionCode of the version to retrieve
 *         example: 5
 *       - in: query
 *         name: environment
 *         required: true
 *         schema:
 *           type: string
 *           enum: [SANDBOX, PRODUCTION]
 *         description: Environment (SANDBOX or PRODUCTION)
 *     responses:
 *       200:
 *         description: Version info or not found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 found:
 *                   type: boolean
 *                 version:
 *                   type: object
 *                   properties:
 *                     versionName:
 *                       type: string
 *                     versionCode:
 *                       type: integer
 *                     downloadUrl:
 *                       type: string
 *                     fileSize:
 *                       type: string
 *                     checksum:
 *                       type: string
 *       400:
 *         description: Invalid parameters
 */
router.get('/get-version', appUpdateController.getSpecificVersion) // Public (no auth) — same as check-update. Allows INSTALL_VERSION command to work without active session.

/**
 * @openapi
 * /tpv/terminals/{serialNumber}/settings:
 *   put:
 *     tags: [TPV - Terminal Configuration]
 *     summary: Update TPV settings for a specific terminal
 *     description: |
 *       Update payment flow screen configuration for a specific terminal.
 *       Each terminal can have individual settings (different from other terminals in the same venue).
 *
 *       **Configurable Settings:**
 *       - showReviewScreen: Show star rating after amount entry
 *       - showTipScreen: Show tip selection before payment
 *       - showReceiptScreen: Show QR code and print options after payment
 *       - defaultTipPercentage: Pre-selected tip percentage
 *       - tipSuggestions: Available tip percentage options
 *       - requirePinLogin: Require PIN for staff login
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: serialNumber
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal serial number (e.g., "AVQD-2841548417")
 *         example: "AVQD-2841548417"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               showReviewScreen:
 *                 type: boolean
 *                 description: Show star rating screen after amount entry
 *                 example: true
 *               showTipScreen:
 *                 type: boolean
 *                 description: Show tip selection screen before payment
 *                 example: false
 *               showReceiptScreen:
 *                 type: boolean
 *                 description: Show QR code and print button after payment
 *                 example: true
 *               defaultTipPercentage:
 *                 type: integer
 *                 nullable: true
 *                 description: Pre-selected tip percentage (null = no pre-selection)
 *                 example: 15
 *               tipSuggestions:
 *                 type: array
 *                 items:
 *                   type: integer
 *                 description: Available tip percentage options
 *                 example: [15, 18, 20, 25]
 *               requirePinLogin:
 *                 type: boolean
 *                 description: Require PIN for staff login
 *                 example: false
 *     responses:
 *       200:
 *         description: Settings updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     showReviewScreen:
 *                       type: boolean
 *                     showTipScreen:
 *                       type: boolean
 *                     showReceiptScreen:
 *                       type: boolean
 *                     defaultTipPercentage:
 *                       type: integer
 *                       nullable: true
 *                     tipSuggestions:
 *                       type: array
 *                       items:
 *                         type: integer
 *                     requirePinLogin:
 *                       type: boolean
 *       401:
 *         description: Unauthorized - Invalid or missing JWT token
 *       404:
 *         description: Terminal not found
 */
router.put('/terminals/:serialNumber/settings', authenticateTokenMiddleware, terminalController.updateTpvSettings)

router.post(
  '/venues/:venueId/auth',
  validateRequest(pinLoginSchema),
  exigirTerminalQuePuedeEntrar,
  pinLoginRateLimiter,
  authController.staffSignIn,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/auth/master:
 *   post:
 *     tags: [TPV - Authentication]
 *     summary: Master TOTP sign-in for emergency SUPERADMIN access
 *     description: |
 *       Uses Google Authenticator TOTP code for emergency access to any TPV.
 *       10-digit code changes every 60 seconds.
 *
 *       **Security:**
 *       - TOTP algorithm (RFC 6238)
 *       - All attempts logged for audit
 *       - Only for emergency/support use
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - totpCode
 *               - serialNumber
 *             properties:
 *               totpCode:
 *                 type: string
 *                 description: 10-digit TOTP code from Google Authenticator
 *                 example: "1234567890"
 *               serialNumber:
 *                 type: string
 *                 description: Terminal serial number
 *                 example: "AVQD-1234567890"
 *     responses:
 *       200:
 *         description: SUPERADMIN session created
 *       401:
 *         description: Invalid or expired TOTP code
 *       404:
 *         description: Venue or terminal not found
 */
router.post('/venues/:venueId/auth/master', pinMasterRateLimiter, authController.masterSignIn)

/**
 * @openapi
 * /tpv/venues/{venueId}/auth/refresh:
 *   post:
 *     tags: [TPV - Authentication]
 *     summary: Refresh access token (venue-scoped)
 *     description: Generate a new access token using a valid refresh token. This allows users to maintain their session without re-entering their PIN.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - refreshToken
 *             properties:
 *               refreshToken:
 *                 type: string
 *                 description: Valid refresh token received during login
 *                 example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
 *     responses:
 *       200:
 *         description: Access token refreshed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 accessToken:
 *                   type: string
 *                   description: New JWT access token
 *                 expiresIn:
 *                   type: number
 *                   description: Token expiration time in seconds (3600 = 1 hour)
 *                 tokenType:
 *                   type: string
 *                   description: Token type (always "Bearer")
 *                 correlationId:
 *                   type: string
 *                   description: Unique correlation ID for request tracing
 *                 issuedAt:
 *                   type: string
 *                   format: date-time
 *                   description: Token issue timestamp in ISO 8601 format
 *       400:
 *         description: Bad request - Missing refresh token
 *       401:
 *         description: Unauthorized - Invalid or expired refresh token
 *       500:
 *         description: Internal server error
 */
// ✅ Venue-scoped refresh (used by Android TPV)
router.post('/venues/:venueId/auth/refresh', validateRequest(refreshTokenSchema), authController.refreshAccessToken)
// 🔧 Legacy route (kept for backward compatibility)
router.post('/auth/refresh', validateRequest(refreshTokenSchema), authController.refreshAccessToken)

/**
 * @openapi
 * /tpv/venues/{venueId}/auth/logout:
 *   post:
 *     tags: [TPV - Authentication]
 *     summary: Logout staff member (Cambio de usuario)
 *     description: Logout staff member from TPV. Records logout event for audit purposes. Client should clear tokens from secure storage after calling this endpoint.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - accessToken
 *             properties:
 *               accessToken:
 *                 type: string
 *                 description: Valid access token to logout
 *                 example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
 *     responses:
 *       200:
 *         description: Logout successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   description: Success message
 *                   example: "Logout successful"
 *                 loggedOutAt:
 *                   type: string
 *                   format: date-time
 *                   description: Logout timestamp in ISO 8601 format
 *       400:
 *         description: Bad request - Missing access token
 *       401:
 *         description: Unauthorized - Invalid or expired access token
 *       500:
 *         description: Internal server error
 */
// ✅ Venue-scoped logout (used by Android TPV)
router.post('/venues/:venueId/auth/logout', validateRequest(logoutSchema), authController.staffLogout)
// 🔧 Legacy route (kept for backward compatibility)
router.post('/auth/logout', validateRequest(logoutSchema), authController.staffLogout)

/**
 * @openapi
 * /tpv/auth/permissions:
 *   get:
 *     tags: [TPV - Authentication]
 *     summary: Get current staff permissions
 *     description: |
 *       Retrieves the complete list of resolved permissions for the authenticated staff member.
 *
 *       **Permission Resolution:** the EFFECTIVE permissions the server itself enforces
 *       (`resolveStaffVenuePermissions`): the assigned PermissionSet if any; otherwise the exact
 *       list the venue saved for the role, or the factory defaults if it never saved one, with
 *       wildcards expanded.
 *
 *       **Use Cases:**
 *       - TPV UI: Show/hide features based on permissions
 *       - Client-side authorization before API calls
 *       - Permission caching in mobile app
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Permissions retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     staffId:
 *                       type: string
 *                       description: Staff member ID
 *                     venueId:
 *                       type: string
 *                       description: Venue ID
 *                     role:
 *                       type: string
 *                       enum: [SUPERADMIN, OWNER, ADMIN, MANAGER, CASHIER, WAITER, KITCHEN, HOST, VIEWER]
 *                       description: Staff member role
 *                     pinVersion:
 *                       type: string
 *                       nullable: true
 *                       description: "«<id de StaffVenue>:<versión>»; cambia con cada cambio de PIN. null sin fila en la sucursal"
 *                     permissions:
 *                       type: array
 *                       items:
 *                         type: string
 *                       description: Resolved permissions array (exactly what the server enforces)
 *                       example: ["home:read", "orders:read", "orders:create", "payments:read", "tpv-terminal:settings", "tpv-orders:comp"]
 *       401:
 *         description: Unauthorized - Missing or invalid access token
 *       500:
 *         description: Internal server error
 */
/**
 * Codex r9 (P2-6): el rol con el que el servidor autoriza a quien NO es miembro de este negocio, con la MISMA regla que
 * `checkPermission`: el acceso maestro de la terminal (token de TOTP), un SUPERADMIN acreditado en cualquier `StaffVenue`
 * (salvo suplantando, igual que el middleware) y el OWNER activo de la organización del negocio. `null` ⇒ 403.
 */
async function rolAutorizadoSinMembresia(staffId: string, venueId: string, isImpersonating: boolean): Promise<StaffRole | null> {
  if (staffId === MASTER_ADMIN_PRINCIPAL_ID) return StaffRole.SUPERADMIN
  if (!isImpersonating) {
    if (await esSuperadminReal(staffId)) return StaffRole.SUPERADMIN
  }
  const { source } = await resolveUserRoleForVenue({ userId: staffId, targetVenueId: venueId })
  return source === 'orgOwner' ? StaffRole.OWNER : null
}

/** Las declaraciones de un cobro no hecho: el servidor sólo las acepta de un MIEMBRO activo del negocio (`miembroDelVenue`). */
const DECLARACIONES_DEL_MIEMBRO: readonly string[] = [NO_INSTRUMENT_PERMISSION, CHECKED_UNCHARGED_PERMISSION]

router.get('/auth/permissions', authenticateTokenMiddleware, async (req: Request, res: Response) => {
  try {
    // Get authenticated user from authContext (set by authenticateTokenMiddleware)
    const authContext = req.authContext
    if (!authContext) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized - Missing auth context',
      })
    }

    const { venueId } = authContext
    const staffId = authContext.userId

    // 🔴 Codex r8 (P2-5, 22-sep): la identidad sale de `StaffVenue`, NO del token. El token no se entera de los cambios: un
    // OWNER bajado a CASHIER seguía descargando —con éxito— la lista de OWNER, y la terminal la usa SIN RED para el respaldo
    // de «no se presentó tarjeta», mientras la declaración en el servidor (`miembroDelVenue`) ya lo rechazaba con su rol
    // vigente. Misma membresía que aquélla: activo en el negocio y activo en Avoqado.
    const staffVenue = await prisma.staffVenue.findUnique({
      where: {
        staffId_venueId: { staffId, venueId },
      },
      select: {
        id: true,
        pinVersion: true,
        role: true,
        active: true,
        permissionSetId: true,
        permissionSet: true,
        staff: { select: { active: true } },
      },
    })

    if (!staffVenue) {
      // 🔴 Codex r9 (P2-6, 23-sep): sin membresía en el negocio, el servidor SÍ autoriza a tres identidades (`checkPermission`):
      // el acceso maestro de la terminal, un SUPERADMIN acreditado en cualquier `StaffVenue` y el OWNER activo de la organización.
      // El 403 de la ronda 8 les quitaba Ajustes y el modo kiosco local. Reciben la lista de su rol MENOS la declaración «no se
      // presentó tarjeta»: ésa el servidor la exige de un MIEMBRO (`miembroDelVenue`), y sin red la terminal decide con esta lista.
      const rolSinMembresia = await rolAutorizadoSinMembresia(staffId, venueId, authContext.isImpersonating === true)
      if (!rolSinMembresia) {
        return res.status(403).json({
          success: false,
          error: 'No access to this venue',
        })
      }
      const customPermsSinMembresia = await rolePermissionService.getRolePermissions(venueId, rolSinMembresia)
      const permissionsSinMembresia = conNombresViejosDeLaTerminal(listaDeLaTpv(rolSinMembresia, customPermsSinMembresia)).filter(
        p => !DECLARACIONES_DEL_MIEMBRO.includes(p),
      )
      logger.info(
        `[TPV] Permissions fetched for ${staffId} WITHOUT venue membership (${rolSinMembresia}): ${permissionsSinMembresia.length}`,
      )
      return res.json({
        success: true,
        data: { staffId, venueId, role: rolSinMembresia, permissions: permissionsSinMembresia, pinVersion: null },
      })
    }
    const role = staffVenue.role

    let expandedPermissions: string[]

    if (!staffVenue.active || !staffVenue.staff?.active) {
      // Dado de baja: la lista VACÍA es la respuesta, y es autoritativa. Un error aquí haría que la terminal siguiera
      // usando la lista vieja de esa misma persona (su respaldo sin red cae a lo guardado).
      expandedPermissions = []
    } else if (staffVenue.permissionSetId && staffVenue.permissionSet) {
      // Conjunto de Permisos: su lista EXACTA (hz:58b9ff48:D2), la misma con la que autoriza el servidor, en nombres literales.
      expandedPermissions = literalesDeListaExacta(
        resolveStaffVenuePermissions({ role, permissionSetId: staffVenue.permissionSetId, permissionSet: staffVenue.permissionSet }),
      )
    } else {
      // Sin Conjunto: los permisos del ROL como los guardó el local, por la regla
      // canónica `resolveStaffVenuePermissions` — la MISMA con la que el servidor autoriza.
      // 🔴 Codex r7 (P2-1, 22-sep): esta ruta tenía su propia copia de la regla, que SUMABA base + agregados sin restar lo
      // quitado ni aplicar el reemplazo de los roles con comodín. La terminal mostraba botones que el servidor rechazaba,
      // y el respaldo SIN RED de «no se presentó tarjeta» —que no pasa por el servidor— depende de esta lista para decidir
      // quién puede declarar: un permiso negado en el dashboard tenía que seguir negado sin conexión.
      const customPerms = await rolePermissionService.getRolePermissions(venueId, role)
      // Nombres literales: también se abren los `*:acción` (`listaDeLaTpv`).
      expandedPermissions = listaDeLaTpv(role, customPerms)
    }

    logger.info(`[TPV] Permissions fetched for staff ${staffId} (${role}): ${expandedPermissions.length} permissions`)

    return res.json({
      success: true,
      data: {
        staffId,
        venueId,
        role,
        // La terminal instalada busca la cortesía con su nombre viejo; llega sólo si llega el de la ruta (4d).
        permissions: conNombresViejosDeLaTerminal(expandedPermissions),
        // hz:5930cb52:D1: la misma de la entrada con PIN; si cambió, la terminal olvida el PIN que recuerda de esta persona.
        pinVersion: `${staffVenue.id}:${staffVenue.pinVersion}`,
      },
    })
  } catch (error) {
    logger.error('[TPV] Error fetching staff permissions:', error)
    return res.status(500).json({
      success: false,
      error: 'Failed to fetch permissions',
    })
  }
})

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}:
 *   post:
 *     tags: [TPV - Payments]
 *     security:
 *       - bearerAuth: []
 *     summary: Record a payment for a specific table
 *     description: Records a payment transaction for an order
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The venue ID
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The order ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - venueId
 *               - amount
 *               - tip
 *               - status
 *               - method
 *               - splitType
 *               - staffId
 *             properties:
 *               venueId:
 *                 type: string
 *                 format: cuid
 *               amount:
 *                 type: integer
 *                 description: Payment amount in cents
 *               tip:
 *                 type: integer
 *                 description: Tip amount in cents
 *               status:
 *                 type: string
 *                 enum: [COMPLETED, PENDING, FAILED, PROCESSING, REFUNDED]
 *               method:
 *                 type: string
 *                 enum: [CASH, CREDIT_CARD, DEBIT_CARD, DIGITAL_WALLET]
 *               splitType:
 *                 type: string
 *                 enum: [PERPRODUCT, EQUALPARTS, CUSTOMAMOUNT, FULLPAYMENT]
 *               staffId:
 *                 type: string
 *                 format: cuid
 *               paidProductsId:
 *                 type: array
 *                 items:
 *                   type: string
 *               cardBrand:
 *                 type: string
 *               last4:
 *                 type: string
 *               typeOfCard:
 *                 type: string
 *                 enum: [CREDIT, DEBIT]
 *               currency:
 *                 type: string
 *                 default: MXN
 *               bank:
 *                 type: string
 *               mentaAuthorizationReference:
 *                 type: string
 *               mentaOperationId:
 *                 type: string
 *                 format: uuid
 *               mentaTicketId:
 *                 type: string
 *               isInternational:
 *                 type: boolean
 *                 default: false
 *                 deprecated: true
 *                 description: Legacy client guess; retained temporarily for financial compatibility
 *               issuerCountryCode:
 *                 type: string
 *                 description: Optional raw issuer country evidence (for example EMV 5F28 value 0484)
 *               issuerCountrySource:
 *                 type: string
 *                 enum: [EMV_5F28, PROCESSOR]
 *                 description: Origin of issuerCountryCode; shadow classification only
 *               reviewRating:
 *                 type: string
 *     responses:
 *       201:
 *         description: Payment recorded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                 message:
 *                   type: string
 *       401:
 *         description: Unauthorized - Missing or invalid token
 *       403:
 *         description: Forbidden - Role not allowed
 *       400:
 *         description: Bad request - Invalid payment data
 *       404:
 *         description: Table or order not found
 *       500:
 *         description: Internal server error
 */
router.post(
  '/venues/:venueId/orders/:orderId',
  authenticateTokenMiddleware,
  // S7: la venta de la cola de la terminal que se rechaza (también el 403 del permiso) avisa al gerente.
  avisarSiLaVentaDeLaColaFalla,
  // D8: sin «Cobrar», una tarjeta que el banco YA aprobó se registra igual (y se avisa al dueño); lo demás sigue en 403.
  checkPermission('payments:create', { tarjetaYaCobrada: true }),
  // Varias cajas: DESPUÉS del aviso (un 400 por `cajaDelCobro` de una venta de la cola también avisa al gerente) y del permiso (el
  // aviso exige el permiso justo detrás), y ANTES de validar
  // el cuerpo (`validateRequest` lo reemplaza con lo que declara su esquema y borraría `cajaDelCobro`).
  cajaDelCobroDelCuerpo,
  validateRequest(recordPaymentParamsSchema),
  validateRequest(recordPaymentBodySchema),
  paymentController.recordPayment,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/fast:
 *   post:
 *     tags: [TPV - Payments]
 *     security:
 *       - bearerAuth: []
 *     summary: Record a fast payment (without table association)
 *     description: Records a fast payment transaction without associating it to a specific table
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - venueId
 *               - amount
 *               - tip
 *               - status
 *               - method
 *               - splitType
 *               - tpvId
 *               - waiterName
 *             properties:
 *               venueId:
 *                 type: string
 *                 format: cuid
 *               amount:
 *                 type: integer
 *                 description: Payment amount in cents
 *               tip:
 *                 type: integer
 *                 description: Tip amount in cents
 *               status:
 *                 type: string
 *                 enum: [ACCEPTED, PENDING, DECLINED]
 *               method:
 *                 type: string
 *                 enum: [CASH, CARD]
 *               splitType:
 *                 type: string
 *                 enum: [PERPRODUCT, EQUALPARTS, CUSTOMAMOUNT, FULLPAYMENT]
 *               tpvId:
 *                 type: string
 *                 format: cuid
 *               waiterName:
 *                 type: string
 *               paidProductsId:
 *                 type: array
 *                 items:
 *                   type: string
 *               cardBrand:
 *                 type: string
 *               last4:
 *                 type: string
 *               typeOfCard:
 *                 type: string
 *                 enum: [CREDIT, DEBIT]
 *               currency:
 *                 type: string
 *                 default: MXN
 *               bank:
 *                 type: string
 *               mentaAuthorizationReference:
 *                 type: string
 *               mentaOperationId:
 *                 type: string
 *                 format: uuid
 *               mentaTicketId:
 *                 type: string
 *               isInternational:
 *                 type: boolean
 *                 default: false
 *                 deprecated: true
 *                 description: Legacy client guess; retained temporarily for financial compatibility
 *               issuerCountryCode:
 *                 type: string
 *                 description: Optional raw issuer country evidence (for example EMV 5F28 value 0484)
 *               issuerCountrySource:
 *                 type: string
 *                 enum: [EMV_5F28, PROCESSOR]
 *                 description: Origin of issuerCountryCode; shadow classification only
 *               reviewRating:
 *                 type: string
 *     responses:
 *       201:
 *         description: Fast payment recorded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                 message:
 *                   type: string
 *       401:
 *         description: Unauthorized - Missing or invalid token
 *       403:
 *         description: Forbidden - Role not allowed
 *       400:
 *         description: Bad request - Invalid payment data
 *       500:
 *         description: Internal server error
 */
router.post(
  '/venues/:venueId/fast',
  authenticateTokenMiddleware,
  // S7: la venta de la cola de la terminal que se rechaza (también el 403 del permiso) avisa al gerente.
  avisarSiLaVentaDeLaColaFalla,
  // D8: sin «Cobrar», una tarjeta que el banco YA aprobó se registra igual (y se avisa al dueño); lo demás sigue en 403.
  checkPermission('payments:create', { tarjetaYaCobrada: true }),
  // Varias cajas: DESPUÉS del aviso (un 400 por `cajaDelCobro` de una venta de la cola también avisa al gerente) y del permiso (el
  // aviso exige el permiso justo detrás), y ANTES de validar
  // el cuerpo (`validateRequest` lo reemplaza con lo que declara su esquema y borraría `cajaDelCobro`).
  cajaDelCobroDelCuerpo,
  validateRequest(recordFastPaymentParamsSchema),
  validateRequest(recordPaymentBodySchema),
  paymentController.recordFastPayment,
)

// ==========================================
// CRYPTO PAYMENTS (B4Bit Integration)
// ==========================================

/**
 * @openapi
 * /tpv/venues/{venueId}/crypto/initiate:
 *   post:
 *     tags: [TPV - Crypto Payments]
 *     security:
 *       - bearerAuth: []
 *     summary: Initiate a cryptocurrency payment
 *     description: |
 *       Creates a pending payment record and requests a crypto payment order from B4Bit.
 *       Returns a payment URL that can be displayed as a QR code for the customer to scan.
 *
 *       **Flow:**
 *       1. TPV calls this endpoint with payment amount
 *       2. Backend creates pending payment and calls B4Bit API
 *       3. Returns payment URL + request ID for tracking
 *       4. TPV displays QR code from payment URL
 *       5. Customer scans QR and pays with crypto
 *       6. B4Bit sends webhook when payment confirmed
 *       7. Backend emits Socket.IO event to TPV
 *       8. TPV shows success screen
 *
 *       **Supported Cryptocurrencies:**
 *       BTC, ETH, USDT, USDC, DAI, SOL, XRP, and more (13 total)
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - amount
 *               - staffId
 *             properties:
 *               amount:
 *                 type: integer
 *                 description: Payment amount in centavos (e.g., 5500 = $55.00 MXN)
 *                 example: 5500
 *               tip:
 *                 type: integer
 *                 description: Tip amount in centavos
 *                 example: 500
 *               staffId:
 *                 type: string
 *                 format: cuid
 *                 description: Staff member processing the payment
 *               shiftId:
 *                 type: string
 *                 format: cuid
 *                 deprecated: true
 *                 description: |
 *                   IGNORADO desde el 3-sep-2026 (aislamiento de tenant). El turno de caja lo
 *                   resuelve el servidor por `venueId`; el valor que mande el cliente no se lee.
 *                   Se sigue aceptando para no romper a una app que todavía lo envíe.
 *               orderId:
 *                 type: string
 *                 format: cuid
 *                 description: Associated order ID (optional, for order payments)
 *               orderNumber:
 *                 type: string
 *                 description: Order number for display
 *               deviceSerialNumber:
 *                 type: string
 *                 description: Terminal serial number
 *               rating:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 5
 *                 description: Customer rating (1-5)
 *     responses:
 *       200:
 *         description: Crypto payment initiated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: object
 *                   properties:
 *                     requestId:
 *                       type: string
 *                       description: B4Bit request ID for tracking
 *                     paymentId:
 *                       type: string
 *                       format: cuid
 *                       description: Internal payment ID
 *                     paymentUrl:
 *                       type: string
 *                       description: URL for QR code generation
 *                       example: "https://pay.b4bit.com/order/abc123"
 *                     expiresAt:
 *                       type: string
 *                       format: date-time
 *                       description: When the payment order expires
 *                     expiresInSeconds:
 *                       type: integer
 *                       description: Seconds until expiration
 *                       example: 900
 *                     shiftId:
 *                       type: string
 *                       format: cuid
 *                       nullable: true
 *                       description: |
 *                         Turno de caja del NEGOCIO en el que quedó el cobro; `null` si no había
 *                         ninguno abierto. Campo nuevo y opcional (3-sep-2026).
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden - Insufficient permissions
 *       400:
 *         description: Bad request
 *       500:
 *         description: B4Bit API error
 */
router.get(
  '/venues/:venueId/crypto/operations/:idempotencyKey',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(getCryptoOperationSchema),
  cryptoController.getCryptoOperationHandler,
)

router.post(
  '/venues/:venueId/crypto/initiate',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(initiateCryptoPaymentSchema),
  cryptoController.initiateCryptoPaymentHandler,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/crypto/cancel:
 *   post:
 *     tags: [TPV - Crypto Payments]
 *     security:
 *       - bearerAuth: []
 *     summary: Cancel a pending crypto payment
 *     description: |
 *       Cancels a pending crypto payment before it's confirmed.
 *       Can only cancel payments in PENDING status.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - paymentId
 *             properties:
 *               paymentId:
 *                 type: string
 *                 format: cuid
 *     responses:
 *       200:
 *         description: Payment cancelled
 *       400:
 *         description: Cannot cancel (already completed/failed)
 */
router.post(
  '/venues/:venueId/crypto/cancel',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(cancelCryptoPaymentSchema),
  cryptoController.cancelCryptoPaymentHandler,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/crypto/status/{requestId}:
 *   get:
 *     tags: [TPV - Crypto Payments]
 *     security:
 *       - bearerAuth: []
 *     summary: Get crypto payment status (polling fallback)
 *     description: |
 *       Queries B4Bit API for current payment status.
 *       Use this as a fallback if Socket.IO connection is lost.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema:
 *           type: string
 *         description: B4Bit request ID
 *     responses:
 *       200:
 *         description: Payment status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [PE, AC, CO, OC, EX]
 *                   description: |
 *                     PE = Pending, AC = Awaiting Confirmation,
 *                     CO = Completed, OC = Out of Condition, EX = Expired
 *                 cryptoAmount:
 *                   type: string
 *                 cryptoCurrency:
 *                   type: string
 *                 txHash:
 *                   type: string
 */
router.get(
  '/venues/:venueId/crypto/status/:requestId',
  authenticateTokenMiddleware,
  validateRequest(getCryptoPaymentStatusSchema),
  cryptoController.getCryptoPaymentStatusHandler,
)

// ==========================================
// SEND RECEIPT BY EMAIL
// ==========================================

/**
 * @openapi
 * /tpv/venues/{venueId}/payments/{paymentId}/send-receipt:
 *   post:
 *     summary: Send a payment receipt by email
 *     description: |
 *       Sends the payment receipt to the specified email address.
 *       Uses the same template as the dashboard receipt email.
 *
 *       **Flow:**
 *       1. TPV app displays email input dialog
 *       2. User enters customer email
 *       3. TPV calls this endpoint
 *       4. Backend generates receipt (if not exists) and sends email
 *       5. TPV shows confirmation toast
 *     tags:
 *       - TPV - Payments
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: Venue ID
 *       - in: path
 *         name: paymentId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: Payment ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               recipientCustomerId:
 *                 type: string
 *                 description: Ficha a la que se le manda, en lugar de recipientEmail (hz:e255fb63:D1). Hace falta uno de los dos.
 *               recipientEmail:
 *                 type: string
 *                 format: email
 *                 description: Email address to send the receipt to
 *     responses:
 *       200:
 *         description: Receipt sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 receiptId:
 *                   type: string
 *                 message:
 *                   type: string
 *       400:
 *         description: Invalid email format
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Payment not found
 */
router.post(
  '/venues/:venueId/payments/:paymentId/send-receipt',
  authenticateTokenMiddleware,
  validateRequest(sendReceiptParamsSchema),
  validateRequest(sendReceiptBodySchema),
  paymentController.sendPaymentReceipt,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/payments/{paymentId}/customer:
 *   get:
 *     tags:
 *       - TPV - Payments
 *     summary: De quién es un cobro
 *     description: >
 *       El cliente de la venta, para mandarle su ticket sin volver a escribir su correo o su teléfono. `customer` es null si la venta no
 *       tiene cliente o si este cobro no pagó la cuenta entera (se dividió o falta una parte): ahí el cliente de la cuenta puede no ser
 *       quien pagó.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: paymentId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: "{ success, customer }"
 *       404:
 *         description: El cobro no existe o no es de esta sucursal
 */
router.get(
  '/venues/:venueId/payments/:paymentId/customer',
  authenticateTokenMiddleware,
  checkPermission('payments:create'), // quien puede cobrar, manda el ticket de lo que cobró
  paymentController.getPaymentCustomer,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/payments/{paymentId}/receipt:
 *   get:
 *     tags:
 *       - TPV - Payments
 *     summary: Liga del recibo digital de un pago
 *     description: >
 *       Devuelve la liga del recibo digital para que la terminal dibuje el QR al REIMPRIMIR un
 *       ticket desde el historial. Genera el recibo si el pago todavía no tenía uno (idempotente:
 *       la misma llave siempre). `autofacturaAvailable` sólo decide la leyenda; el QR se imprime
 *       igual. Es el MISMO handler que sirve a android/iOS en `/mobile`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: paymentId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ success, receipt: { accessKey, receiptUrl, autofacturaAvailable } }"
 *       404:
 *         description: El pago no existe o no pertenece a este venue
 *       401:
 *         description: Unauthorized
 */
router.get(
  '/venues/:venueId/payments/:paymentId/receipt',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  receiptForPaymentController.getReceiptLink,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/terminal-payment/attempts/{attemptId}:
 *   get:
 *     tags: [TPV]
 *     summary: Consulta durable POR INTENTO de un cobro remoto (S6, webhook como primer confirmador)
 *     description: |
 *       Lo que la TERMINAL puede saber de SU intento al reconectar. Contesta por separado el resultado del intento
 *       (`attempt`: el Payment cuya llave es ESTE attemptId — nunca el de otro intento — con `outcome`
 *       RECORDED / SECOND_CAPTURE_EVIDENCE / REFERENCE_COLLISION_EVIDENCE / NOT_RECORDED y la evidencia del procesador) y el estado de la solicitud
 *       (`request`: la misma proyección que ve el POS y el MCP, más `closedVia` y `winnerAttemptId`).
 *       Sólo intentos de la terminal del JWT. Un intento desconocido, de otra terminal o de otro venue responde 404 con
 *       `outcome: NO_EVIDENCE` — NUNCA equivale a «no cobrado»; tampoco un timeout ni un rechazo aislado.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: attemptId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: >
 *           "{ success, attemptId, requestId, attempt: { outcome, paymentId, paymentStatus, recordedVia, amountCents,
 *           tipCents, isWinner, winnerPaymentId, processorEvidence, processorEvidenceAt, paymentContradiction,
 *           evidenceContradiction, unattributedEvidence, resolution, linkedAt }, request: { …estado de la solicitud,
 *           closedVia, winnerAttemptId } }".
 *           🔴 En un cobro LOCAL (Pago rápido, iniciado EN la terminal, sin solicitud del POS) `requestId`, `request` y
 *           `linkedAt` son **null** — no hay solicitud que proyectar — y la declaración del cajero viaja en
 *           `attempt.resolution` en lugar de en `request.outcome`. `attempt.unattributedEvidence` avisa de evidencia del
 *           procesador que el servidor no pudo atribuir a nadie: mientras esté en true, NINGUNA declaración sirve para
 *           liberar la venta, igual que `paymentContradiction` y `evidenceContradiction`. Ningún dato del pago o del
 *           negocio ajeno se publica: sólo que existe algo que contradice.
 *       403:
 *         description: El token no lleva identidad de terminal (TERMINAL_IDENTITY_REQUIRED) o el venue no es el del token
 *       404:
 *         description: "Sin evidencia para esta terminal: { status: ATTEMPT_NOT_FOUND, outcome: NO_EVIDENCE } — no acredita ausencia de cobro"
 *       401:
 *         description: Unauthorized
 */
router.get(
  '/venues/:venueId/terminal-payment/attempts/:attemptId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  terminalPaymentTpvController.getAttemptStatus,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/terminal-payment/attempts/{folio}/reverso/resultado:
 *   post:
 *     tags: [TPV]
 *     summary: La terminal reporta cómo terminó el reverso de una venta del motor propio (S-motor-1)
 *     description: |
 *       Guarda UN reporte por folio (32 hexadecimales), bajo candado. «REVERSADA» ⇒ `reversed`; «SIN_RESPUESTA» ⇒
 *       `reverse_unconfirmed`; otro código ⇒ `reverse_failed`. El mismo reporte otra vez contesta el mismo `eventLogId`; sólo un
 *       `reverse_unconfirmed` puede subir a `reversed`; cualquier otro cambio contesta 409. Sólo el JWT de la terminal: sin
 *       `validateVenueAccess`, porque lo ajeno (otra sucursal, otra terminal, un serial que no es de esta sucursal) contesta 404
 *       y la terminal lo deja pendiente; un 403 lo tomaría como final.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: folio
 *         required: true
 *         schema:
 *           type: string
 *           pattern: '^[0-9a-f]{32}$'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reversadoEn]
 *             properties:
 *               descripcion: { type: string, nullable: true, example: REVERSADA }
 *               codigo: { type: string, nullable: true, example: SIN_RESPUESTA }
 *               operationNumber: { type: integer, nullable: true }
 *               reversadoEn: { type: string, description: 'Hora que observó la terminal, ISO 8601 con zona' }
 *               operacion: { type: string, enum: [CANCELACION], nullable: true, description: 'Una devolución con tarjeta en duda' }
 *               folioOriginal: { type: string, nullable: true, description: 'El folio de la venta que se quiso devolver' }
 *     responses:
 *       200:
 *         description: '{ estado, eventLogId, attemptId } en la raíz del JSON'
 *       400:
 *         description: Folio sin forma, o un reporte sin descripcion ni codigo
 *       404:
 *         description: '{ code: REVERSAL_NOT_FOUND } — el folio no es de esta terminal en esta sucursal'
 *       409:
 *         description: '{ code: REVERSAL_RESULT_CONFLICT, estado } — ya hay otro resultado guardado'
 *       401:
 *         description: Unauthorized
 */
router.post(
  '/venues/:venueId/terminal-payment/attempts/:folio/reverso/resultado',
  authenticateTokenMiddleware,
  validateRequest(reportarResultadoDelReversoSchema),
  terminalPaymentTpvController.reportarResultadoDelReverso,
)

/**
 * @openapi
 * /api/v1/tpv/venues/{venueId}/terminal-payment/requests/{requestId}:
 *   get:
 *     tags: [TPV - Terminal Payment]
 *     summary: Estado de UNA solicitud de cobro, para la terminal dueña (pieza D)
 *     description: >
 *       La hermana de la consulta por intento, pero por SOLICITUD. Existe porque una fila de la bandeja de la
 *       terminal puede quedar sin intento correlacionado: entonces nada la alcanza —toda la recuperación pregunta
 *       por intento— y el aviso de «cobro sin confirmar» se queda para siempre, aunque el servidor ya lo haya
 *       resuelto. Sólo lectura, con la misma pertenencia que la consulta por intento: venue del token y terminal
 *       del JWT. Devuelve `{ success, requestId, request: {…la proyección de siempre…, closedVia}, resuelta, ejecutable }`.
 *       🔴 `resuelta` dice que el servidor ya NO cuenta esa solicitud como desenlace pendiente — se calcula con el
 *       MISMO predicado que retiene la ranura. NUNCA acredita por sí sola ausencia de cobro: eso lo dicen `outcome`
 *       y `outcomeEvidence`. `ejecutable` dice si la terminal todavía puede abrir el lector para ella (la misma regla que
 *       `executionAuthorized` del vínculo); la pregunta la PAX antes de pedir la tarjeta.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ success, requestId, request: { …, closedVia }, resuelta, ejecutable }"
 *       403:
 *         description: El token no lleva identidad de terminal (TERMINAL_IDENTITY_REQUIRED) o el venue no es el del token
 *       404:
 *         description: "{ status: REQUEST_NOT_FOUND } — no es de esta terminal. No acredita nada sobre el cobro"
 *       401:
 *         description: Unauthorized
 */
router.get(
  '/venues/:venueId/terminal-payment/requests/:requestId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  terminalPaymentTpvController.getRequestStatus,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/terminal-payment/attempts/{attemptId}/no-instrument-resolution:
 *   post:
 *     tags: [TPV]
 *     summary: La declaración del cajero «no se presentó tarjeta» — cierra el intento en UN paso (plan 16-sep)
 *     description: |
 *       La TERMINAL declara que nadie presentó tarjeta, teléfono ni reloj para ESTE intento, y la solicitud queda
 *       `FAILED / OPERATOR_RECONCILED_NO_CHARGE` (evidencia de clase OPERADOR: libera la orden y la ranura, el POS puede
 *       volver a cobrar). Es testimonio de una persona, nunca evidencia del procesador: un Payment tardío reabre la fila
 *       a COMPLETED y avisa; la declaración se conserva inmutable en el vínculo del intento.
 *
 *       La identidad sale del JWT de la terminal —`terminalSerialNumber` y `sub` (la sesión con la que entró el cajero)—,
 *       nunca del cuerpo (esquema estricto: una llave extra es 409). Sin PIN si la sesión tiene el permiso efectivo
 *       `payments:resolve-no-instrument` (OWNER/ADMIN/MANAGER de fábrica); `supervisorPin` sólo eleva a un miembro válido
 *       del venue que no lo tiene. Una sesión que ya no es miembro activo del venue no se rescata con ningún PIN.
 *
 *       Veta la declaración cualquier evidencia positiva: un Payment del intento o de la solicitud, `paymentId` en la fila,
 *       una señal positiva en el sobre de la terminal, un webhook APROBADO o con contradicción de procedencia, una fila
 *       retenida por el banco (`BANK_APPROVED_AWAITING_PAYMENT`). Un replay con el mismo `resolutionId` y el mismo cuerpo
 *       devuelve 200 sin escribir nada.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: attemptId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [resolutionId, statement, statementVersion]
 *             properties:
 *               requestId:
 *                 type: string
 *                 description: >
 *                   La solicitud del POS. OPCIONAL desde el 22-sep («ninguna terminal muerta»): un Pago rápido —cobro
 *                   iniciado EN la terminal— no tiene solicitud, y exigirla dejaba al cajero sin salida con el aparato
 *                   apartado. Omitirla NO elige el camino: si el intento tiene vínculo, el servidor aplica igualmente
 *                   las guardas de su solicitud, y un valor que contradiga al vínculo es un 404.
 *               resolutionId:
 *                 type: string
 *                 format: uuid
 *                 description: Lo genera la terminal UNA vez por declaración; el replay con el mismo id es idempotente
 *               statement:
 *                 type: string
 *                 enum: [NO_INSTRUMENT_PRESENTED, NO_BANK_TRACE_AFTER_WINDOW, UNCHARGED_VERIFIED]
 *                 description: >
 *                   `UNCHARGED_VERIFIED` (D22, 17-nov) = el CAJERO revisó la terminal y no se cobró. Sólo en un Pago rápido
 *                   (sin solicitud del POS: con ella, 409 ATTEMPT_NOT_ELIGIBLE), con el permiso `payments:reconcile-uncharged`
 *                   y con `amountCents`/`tipCents` obligatorios. Mismo veto de dinero; queda en la bitácora como
 *                   TERMINAL_PAYMENT_OPERATOR_RECONCILED_UNCHARGED.
 *                   `NO_BANK_TRACE_AFTER_WINDOW` (ronda 20, 23-sep) = la TERMINAL, no una persona: esperó el aviso del banco
 *                   y no llegó. Sólo en un Pago rápido (sin solicitud del POS), sin `supervisorPin`, sin pedir permiso de
 *                   declarar, y sólo donde el aviso del banco del comercio de ESE cobro (`merchantAccountId`) está
 *                   comprobado: cada uno de sus últimos 10 cobros con tarjeta trajo su aviso. Mismo veto de dinero; la
 *                   sesión tiene que ser miembro activo del negocio.
 *               merchantAccountId:
 *                 type: string
 *                 description: >
 *                   Ronda 21. Obligatorio con `NO_BANK_TRACE_AFTER_WINDOW`: el comercio con el que se hizo ese cobro. Tiene
 *                   que ser AngelPay y del negocio; si no, 409 ATTEMPT_NOT_ELIGIBLE.
 *               amountCents:
 *                 type: integer
 *                 description: D22. Obligatorio con `UNCHARGED_VERIFIED` y prohibido con los otros dos — el monto del cobro según la terminal, en centavos
 *               tipCents:
 *                 type: integer
 *                 description: D22. Igual que `amountCents`, para la propina
 *               statementVersion:
 *                 type: integer
 *                 enum: [1]
 *               supervisorPin:
 *                 type: string
 *                 description: Sólo cuando la sesión NO tiene el permiso — el PIN de alguien que sí lo tiene. Nunca se guarda
 *     responses:
 *       200:
 *         description: "{ success, …la respuesta del GET del intento (S6), resolution: { id, acceptedAt, by: SESSION | SUPERVISOR_PIN | AUTOMATIC } }"
 *       403:
 *         description: "{ success: false, code: TERMINAL_IDENTITY_REQUIRED | SUPERVISOR_AUTHORIZATION_REQUIRED | SESSION_NOT_IN_VENUE }"
 *       404:
 *         description: "{ success: false, code: ATTEMPT_NOT_FOUND } — intento desconocido, de otra terminal o de otro venue"
 *       409:
 *         description: "{ success: false, code: ATTEMPT_NOT_ELIGIBLE | POSITIVE_EVIDENCE_EXISTS | RESOLUTION_CONFLICT | OTHER_ATTEMPT_UNRESOLVED | WEBHOOK_NOT_CONFIRMED }"
 *       429:
 *         description: Demasiados intentos de autorización — sólo cuenta las llamadas CON supervisorPin (mismos topes que el PIN de gerente)
 *       503:
 *         description: "{ success: false, code: RESOLUTION_UNAVAILABLE } — la terminal conserva el intento pendiente"
 *       401:
 *         description: Unauthorized
 */
router.post(
  '/venues/:venueId/terminal-payment/attempts/:attemptId/no-instrument-resolution',
  authenticateTokenMiddleware,
  validateVenueAccess,
  ...noInstrumentPinRateLimiter, // sólo cuenta los cuerpos CON supervisorPin
  terminalPaymentTpvController.resolveNoInstrument,
)

/**
 * Por aquí sólo se DECLARA. `permisoDeLiberacion` también deja a un gerente liberar a secas, y eso no le toca a un botón de la terminal:
 * sin la declaración exacta ni se llega al limitador ni al permiso, así que un cuerpo así tampoco gasta la cubeta del PIN.
 */
const exigirDeclaracionSinCobro = (req: Request, res: Response, next: NextFunction) => {
  if ((req.body as { statement?: unknown } | undefined)?.statement === 'UNCHARGED_VERIFIED') return next()
  return res.status(400).json({
    success: false,
    released: false,
    code: 'UNCHARGED_STATEMENT_REQUIRED',
    message: 'Esta ruta sólo acepta la declaración de que el cobro no pasó.',
  })
}

/**
 * @openapi
 * /api/v1/tpv/venues/{venueId}/terminal-payment/requests/{requestId}/uncharged-declaration:
 *   post:
 *     tags: [TPV - Terminal Payment]
 *     summary: «No se cobró» desde el banner de la terminal (botón del banner verde, 3-nov)
 *     description: >
 *       La MISMA declaración de `POST /mobile/venues/{venueId}/terminal-payment/{requestId}/release`, con las mismas puertas y el
 *       mismo núcleo (`reconcileUncharged`), para un cobro que mandó el POS y quedó en duda. Lo único distinto es el origen: la
 *       bitácora y la fila dicen `source: TPV`. Una persona revisó y afirma que no se cobró: si el banco avisa después que sí, se
 *       registra y salta la alerta, como hoy. A diferencia de la ruta del POS no libera a secas: exige `statement`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: requestId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [resolutionId, statement, statementVersion]
 *             properties:
 *               resolutionId:
 *                 type: string
 *                 format: uuid
 *                 description: La terminal lo deriva de la solicitud; repetir la misma declaración es idempotente
 *               statement:
 *                 type: string
 *                 enum: [UNCHARGED_VERIFIED]
 *               statementVersion:
 *                 type: integer
 *                 enum: [1]
 *               supervisorPin:
 *                 type: string
 *                 description: Sólo cuando la sesión NO tiene `payments:reconcile-uncharged` — el PIN de alguien que sí lo tiene. Nunca se guarda
 *     responses:
 *       200:
 *         description: "{ success, released, status, requestId, paymentId, outcome, outcomeEvidence, resolution, message }. `released: false` = apareció dinero: no se liberó"
 *       400:
 *         description: "{ code: UNCHARGED_STATEMENT_REQUIRED } — el cuerpo no trae la declaración; no libera nada"
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: "{ code: SUPERVISOR_AUTHORIZATION_REQUIRED | NOT_ALLOWED } o la negación de `checkPermission`; quien no es del negocio ni llega al limitador"
 *       404:
 *         description: "{ code: ATTEMPT_NOT_FOUND } — no acredita nada sobre el cobro"
 *       409:
 *         description: "{ code: POSITIVE_EVIDENCE_EXISTS | TERMINAL_NEVER_ANSWERED | EXECUTION_STILL_ACTIVE | RESOLUTION_CONFLICT | ATTEMPT_NOT_ELIGIBLE, message } — el mensaje está escrito para el cajero"
 *       429:
 *         description: Demasiados intentos de autorización — sólo cuenta las llamadas CON supervisorPin (mismos topes que el PIN de gerente)
 */
router.post(
  '/venues/:venueId/terminal-payment/requests/:requestId/uncharged-declaration',
  authenticateTokenMiddleware,
  requireVenueMembership, // antes de la cubeta: un token de otro negocio no gasta la del PIN de gerente de éste
  exigirDeclaracionSinCobro,
  ...noInstrumentPinRateLimiter, // sólo cuenta los cuerpos CON supervisorPin
  permisoDeLiberacion,
  declararSinCobroDesdeLaTerminal,
)

// ==========================================
// SEND RECEIPT BY WHATSAPP
// ==========================================

/**
 * @openapi
 * /tpv/venues/{venueId}/payments/{paymentId}/send-whatsapp:
 *   post:
 *     summary: Send a payment receipt via WhatsApp
 *     description: |
 *       Sends the payment receipt to the specified phone number via WhatsApp Business API.
 *       Uses the receipt_link template with venue name, total amount, and receipt URL.
 *     tags:
 *       - TPV - Payments
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID (CUID)
 *       - in: path
 *         name: paymentId
 *         required: true
 *         schema:
 *           type: string
 *         description: The payment ID (CUID)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               recipientCustomerId:
 *                 type: string
 *                 description: Ficha a la que se le manda, en lugar de recipientPhone (hz:e255fb63:D1). Hace falta uno de los dos.
 *               recipientPhone:
 *                 type: string
 *                 description: Phone number with country code (e.g., "5215512345678")
 *                 example: "5215512345678"
 *     responses:
 *       200:
 *         description: WhatsApp receipt sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 receiptId:
 *                   type: string
 *                 message:
 *                   type: string
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Payment not found
 */
router.post(
  '/venues/:venueId/payments/:paymentId/send-whatsapp',
  authenticateTokenMiddleware,
  validateRequest(sendReceiptParamsSchema),
  validateRequest(sendWhatsAppReceiptBodySchema),
  paymentController.sendPaymentReceiptWhatsApp,
)

// ==========================================
// REFUND ROUTES
// ==========================================

/**
 * @openapi
 * /tpv/venues/{venueId}/refunds:
 *   post:
 *     summary: Record a refund for an existing payment
 *     description: |
 *       Records a refund that was processed by the Blumon SDK (CancelIcc).
 *       The refund MUST be processed through the same merchant account as the original payment.
 *
 *       **Flow:**
 *       1. TPV app processes refund via Blumon SDK (CancelIcc)
 *       2. TPV app calls this endpoint to record the refund
 *       3. Backend validates and creates refund record
 *       4. Backend updates original payment's refunded tracking
 *       5. Backend generates digital receipt
 *     tags:
 *       - TPV - Refunds
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - originalPaymentId
 *               - amount
 *               - reason
 *               - staffId
 *               - blumonSerialNumber
 *               - authorizationNumber
 *               - referenceNumber
 *             properties:
 *               originalPaymentId:
 *                 type: string
 *                 description: ID of the original payment being refunded
 *               amount:
 *                 type: integer
 *                 description: Refund amount in cents (5000 = $50.00)
 *               reason:
 *                 type: string
 *                 description: Refund reason (CUSTOMER_REQUEST, DUPLICATE_CHARGE, etc.)
 *               staffId:
 *                 type: string
 *                 description: ID of staff processing the refund
 *               merchantAccountId:
 *                 type: string
 *                 description: Merchant account ID (must match original payment)
 *               blumonSerialNumber:
 *                 type: string
 *                 description: Blumon terminal serial number
 *               authorizationNumber:
 *                 type: string
 *                 description: Authorization code from Blumon CancelIcc
 *               referenceNumber:
 *                 type: string
 *                 description: Reference number from Blumon CancelIcc
 *     responses:
 *       201:
 *         description: Refund recorded successfully
 *       400:
 *         description: Invalid refund data or amount exceeds refundable
 *       404:
 *         description: Original payment not found
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden - missing refunds:create permission
 */
router.post(
  '/venues/:venueId/refunds',
  authenticateTokenMiddleware,
  // `payments:refund`; devolver una venta de la máquina saca efectivo de la gaveta: `payments:refund-to-cash` (Codex r1 #14, decisión c).
  permisoDeReembolsoSegunElCobro({ paymentIdDe: req => req.body?.originalPaymentId, entrada: 'TPV' }),
  validateRequest(recordFastPaymentParamsSchema), // Reuse for venueId param validation
  refundController.recordRefund,
)

// ==========================================
// TIME ENTRY ROUTES
// ==========================================

/**
 * Clock in
 * Security fix (open finding #3): was authenticateTokenMiddleware-only — a
 * token from venue A could clock in/out on venue B (IDOR). Same guard as the
 * table/floor-element routes.
 */
router.post(
  '/venues/:venueId/time-entries/clock-in',
  authenticateTokenMiddleware,
  validateVenueAccess,
  pinChecadorTpvRateLimiter,
  timeEntryController.clockIn,
)

/**
 * Clock out
 */
router.post(
  '/venues/:venueId/time-entries/clock-out',
  authenticateTokenMiddleware,
  validateVenueAccess,
  pinChecadorTpvRateLimiter,
  timeEntryController.clockOut,
)

/**
 * Start / end break.
 *
 * Sin `:venueId` en la ruta (contrato de la TPV, que sólo manda el id). El aislamiento va
 * en el controlador: la checada se busca acotada al venue DEL TOKEN — antes se buscaba por
 * `id + staffId` y la TPV no manda staffId, así que cualquier token pausaba checadas de
 * otro venue (auditoría Codex fase 2, P1-1).
 */
router.post('/time-entries/:timeEntryId/break/start', authenticateTokenMiddleware, timeEntryController.startBreak)
router.post('/time-entries/:timeEntryId/break/end', authenticateTokenMiddleware, timeEntryController.endBreak)

/**
 * Ver checadas PROPIAS nunca pide permiso (el reloj de pared tiene que funcionar para un
 * mesero); ver las de OTRA persona es administrar asistencia y exige
 * `tpv-time-entries:read`. Mismo patrón que los middlewares por sub-acción de
 * `.claude/rules/permissions-policy.md`. (Auditoría Codex fase 2, P1-2.)
 */
const selfOrTimeEntriesRead = (req: Request, res: Response, next: NextFunction) => {
  const authContext = (req as any).authContext
  if (authContext?.userId && req.params.staffId === authContext.userId) return next()
  return checkPermission('tpv-time-entries:read')(req, res, next)
}

/**
 * Get time entries for a venue (manager view — all staff).
 *
 * Permission: tpv-time-entries:read (was 'shifts:manage' which is a phantom
 * string not present in the permission catalog — default-role users passed via
 * 'shifts:*' wildcard match, but venues with custom VenueRolePermission
 * overrides that explode wildcards to individual perms had no way to satisfy
 * the gate and got 403. The TPV self-service endpoint below is unaffected;
 * managers/admins use tpv-time-entries:read which already exists in
 * DEFAULT_PERMISSIONS for MANAGER/ADMIN/OWNER.)
 */
router.get(
  '/venues/:venueId/time-entries',
  authenticateTokenMiddleware,
  checkPermission('tpv-time-entries:read'),
  timeEntryController.getTimeEntries,
)

/**
 * Get MY time entries (self-service, no special permissions)
 * Used by TimeclockScreen to show the current clock-in status for the logged-in user.
 * Staff can always see their own clock-in/out history.
 */
router.get(
  '/venues/:venueId/staff/:staffId/time-entries',
  authenticateTokenMiddleware,
  validateVenueAccess, // el venue de la URL tiene que ser el del token (P1-2)
  selfOrTimeEntriesRead, // las propias sin permiso; las ajenas con tpv-time-entries:read
  timeEntryController.getMyTimeEntries,
)

/**
 * Get staff time summary. Sin `:venueId` en la ruta: el controlador acota al venue del token.
 */
router.get('/staff/:staffId/time-summary', authenticateTokenMiddleware, selfOrTimeEntriesRead, timeEntryController.getStaffTimeSummary)

/**
 * Get currently clocked in staff.
 *
 * Permission: tpv-time-entries:read (see note on /time-entries above —
 * 'shifts:manage' was a phantom string; tpv-time-entries:read is the canonical
 * manager-view perm and is held by MANAGER/ADMIN/OWNER by default).
 */
router.get(
  '/venues/:venueId/time-entries/active',
  authenticateTokenMiddleware,
  checkPermission('tpv-time-entries:read'),
  timeEntryController.getCurrentlyClockedInStaff,
)

/**
 * Get staff eligible for order/table reassignment — the ASSIGN_ORDER staff
 * picker (Fix 2, "staff picker", 2026-08-07 — see
 * .superpowers/sdd/2026-07-24-tpv-plan-b-superficie-tpv-server/zombie-table-and-staff-picker.md).
 *
 * 🔴 Deliberately NOT `tpv-time-entries:read` (the route above, MANAGER+): that
 * gate protects the time-clock MANAGER view (full attendance history). The
 * ASSIGN_ORDER action itself only needs `orders:update` (WAITER has it by
 * default — src/lib/permissions.ts), so a waiter who CAN reassign a table
 * could not previously even see who to reassign it to. Same permission as the
 * action it serves, on purpose — and `getAssignableStaff` returns only name +
 * on-break flag, never a clock-in/out timestamp.
 */
router.get(
  '/venues/:venueId/staff/assignable',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  timeEntryController.getAssignableStaff,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/tables:
 *   get:
 *     summary: Get all tables with current status for floor plan display
 *     tags: [Tables]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *     responses:
 *       200:
 *         description: List of tables with their current status and orders
 */
router.get(
  '/venues/:venueId/tables',
  authenticateTokenMiddleware,
  validateVenueAccess,
  validateRequest(tableParamsSchema),
  tableController.getTables,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/tables/assign:
 *   post:
 *     summary: Assign a table to create or return existing order
 *     tags: [Tables]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               tableId:
 *                 type: string
 *               staffId:
 *                 type: string
 *               covers:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Existing order returned
 *       201:
 *         description: New order created
 */
// TABLE_SERVICE (PRO+) — assigning a table OPERATES table service (creates/returns the
// DINE_IN order tied to it), mirroring how /mobile gates the equivalent tables/:tableId/open
// (mobile.routes.ts:1601). checkFeatureAccess is a Feature-system gate (venueHasFeatureAccess /
// PLAN_PRO+ blanket) — TABLE_SERVICE is NOT in MODULE_CODES, so it must never be gated with
// moduleService.isModuleEnabled (see .claude/rules/feature-gating.md — crossing the two
// resolvers fails silently for grandfathered venues). Placed AFTER validateVenueAccess so a
// cross-tenant probe 403s on tenant ownership before this reveals anything about the venue's plan.
// 🔴 Llevaba CERO checkPermission: cualquier miembro del venue podía abrir mesa desde
// la TPV. Es la misma acción que `/tables/:tableId/open` (crea o devuelve la orden
// DINE_IN de la mesa), así que lleva el mismo permiso de SALA.
router.post(
  '/venues/:venueId/tables/assign',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('tables:update'),
  validateRequest(assignTableSchema),
  tableController.assignTable,
)

// POST /venues/:venueId/tables - Create a new table
// Security fix 2026-07-24 (spec §4.4): was authenticateTokenMiddleware-only — any
// authenticated WAITER could create tables, and the venueId in the URL was never
// checked against the token's venue (cross-tenant write). tpv-tables:write is the
// pre-existing catalog permission for "create/modify tables" (MANAGER/ADMIN/OWNER
// only) — it was already cataloged and mirrored in the dashboard's role editor,
// just never enforced on this route.
router.post(
  '/venues/:venueId/tables',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-tables:write'),
  tableController.createTable,
)

// PUT /venues/:venueId/tables/:tableId/position - Update table position on floor plan
// Security fix 2026-07-24 (spec §4.4) — see createTable comment above.
router.put(
  '/venues/:venueId/tables/:tableId/position',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-tables:write'),
  tableController.updateTablePosition,
)

// PUT /venues/:venueId/tables/:tableId - Update table properties (number, capacity, shape, rotation, areaId)
// Security fix 2026-07-24 (spec §4.4) — see createTable comment above.
router.put(
  '/venues/:venueId/tables/:tableId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-tables:write'),
  tableController.updateTable,
)

// DELETE /venues/:venueId/tables/:tableId - Delete a table (soft delete)
// Security fix 2026-07-24 (spec §4.4): this was the headline hole — a WAITER could
// delete tables via the legacy edit dialog's delete button. tpv-tables:delete is
// the pre-existing catalog permission (MANAGER/ADMIN/OWNER only).
router.delete(
  '/venues/:venueId/tables/:tableId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-tables:delete'),
  tableController.deleteTable,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/tables/{tableId}/clear:
 *   post:
 *     summary: Clear table after payment is completed
 *     tags: [Tables]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: tableId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Table cleared successfully
 */
// TABLE_SERVICE (PRO+) — same gate as assign above; clearing releases a table after its
// order is paid, the other half of the dine-in service loop. Mirrors /mobile's
// tables/:tableId/clear (mobile.routes.ts:1616).
// 🔴 Igual que assign: sin checkPermission, liberar una mesa desde la TPV estaba
// abierto a cualquier miembro del venue. Mismo permiso de sala que /mobile.
router.post(
  '/venues/:venueId/tables/:tableId/clear',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('tables:update'),
  validateRequest(clearTableSchema),
  tableController.clearTable,
)

// ============================================
// FLOOR ELEMENTS (Walls, Bars, Service Areas, Labels)
// ============================================

/**
 * GET /tpv/venues/:venueId/floor-elements
 * Get all floor elements for floor plan display
 *
 * Not in the brief's original line list, but same venueId-echo pattern as GET
 * /tables above (§4.4) — added validateVenueAccess for consistency; see task-1 report.
 */
router.get('/venues/:venueId/floor-elements', authenticateTokenMiddleware, validateVenueAccess, floorElementController.getFloorElements)

/**
 * POST /tpv/venues/:venueId/floor-elements
 * Create a new floor element
 *
 * Security fix 2026-07-24 (spec §4.4) — see the tables POST comment above.
 * tpv-floor-elements:write is the pre-existing catalog permission (MANAGER/ADMIN/OWNER only).
 */
router.post(
  '/venues/:venueId/floor-elements',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-floor-elements:write'),
  floorElementController.createFloorElement,
)

/**
 * PUT /tpv/venues/:venueId/floor-elements/:elementId
 * Update a floor element
 *
 * Security fix 2026-07-24 (spec §4.4) — see above.
 */
router.put(
  '/venues/:venueId/floor-elements/:elementId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-floor-elements:write'),
  floorElementController.updateFloorElement,
)

/**
 * DELETE /tpv/venues/:venueId/floor-elements/:elementId
 * Delete a floor element (soft delete)
 *
 * Security fix 2026-07-24 (spec §4.4) — see above.
 * tpv-floor-elements:delete is the pre-existing catalog permission (MANAGER/ADMIN/OWNER only).
 */
router.delete(
  '/venues/:venueId/floor-elements/:elementId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tpv-floor-elements:delete'),
  floorElementController.deleteFloorElement,
)

// ============================================
// OFFLINE-FIRST SYNC (Plan B Task 3, 2026-07-27)
// ============================================

/**
 * POST /tpv/venues/{venueId}/sync/intents
 *
 * Replay del outbox offline del TPV: batch FIFO por dispositivo, un ack por intent
 * (idempotente vía [venueId, idempotencyKey]). El handler es LITERALMENTE el mismo
 * reducer que usa /mobile (reexportado en sync.tpv.controller.ts) — el gating de
 * TABLE_SERVICE y la propiedad de mesa se evalúan POR INTENT dentro del reducer, así
 * que esta ruta NO lleva checkFeatureAccess: gatearla aquí rechazaría un batch entero
 * por un solo intent de mesa, aunque el resto (p.ej. PAY_CASH de un OrderType sin mesa)
 * fuera legítimo. La autorización se hace POR INTENT en el reducer usando el
 * permiso de su ruta online equivalente; un gate genérico aquí permitiría una
 * escalación o bloquearía batches legítimos.
 * Body: { deviceId, intents: [...] }
 */
router.post('/venues/:venueId/sync/intents', authenticateTokenMiddleware, validateVenueAccess, syncTpvController.syncIntents)

// ============================================
// TABLE SERVICE — ORDER LIFECYCLE (Plan B Task 4, 2026-07-27)
// ============================================
// Ciclo de orden de mesa: separar cuenta, dividir por puesto, fusionar cuentas,
// cancelar cuenta, cobros por servicio, y abrir mesa. `split`/`split-by-seat`/
// `merge`/`cancel`/`service-charges` son wrappers delgados en
// order-table.tpv.controller.ts sobre los MISMOS servicios puros que usa
// /mobile (order.mobile.service.ts / service-charge.mobile.service.ts).
// `openTable` es un re-export del controller de /mobile (ver table.tpv.controller.ts).
//
// Cadena de middleware — espejo EXACTO de /mobile por nombre de permiso
// (mobile.routes.ts:1892-1998,1599): validateVenueAccess (Task 1) ANTES de
// checkFeatureAccess (para que una sonda cross-tenant 403 por tenant, no por plan)
// y checkPermission AL FINAL. A diferencia de las rutas genéricas de orden de
// arriba (items/guest, deliberadamente NO gateadas por TABLE_SERVICE porque
// también sirven OrderTypes sin mesa — ver task-2-report.md), estas 6 rutas SÍ
// llevan checkFeatureAccess('TABLE_SERVICE'): son EXCLUSIVAS de servicio a mesa.
// `cancel` además lleva checkPermission('orders:cancel') (no 'orders:update' —
// mismo permiso que exige el reducer offline para CANCEL_ORDER) y
// checkTableOwnership('order'), espejo exacto de la ruta /mobile equivalente
// (DELETE /mobile/venues/:venueId/orders/:orderId).
//
// NO se agregó discounts/comp aquí — /tpv YA tiene esa familia completa
// (discounts/apply, discounts/manual, discounts/coupon, discounts/auto,
// orders/:orderId/comp) y es territorio de Cobrar (founder: intocable). Ver
// task-4-brief.md.

/**
 * POST /tpv/venues/{venueId}/orders/{orderId}/split
 * "Separar cuenta": mueve los artículos seleccionados a una cuenta NUEVA en la
 * misma mesa (Square's separate checks). Body: { itemIds: string[] }
 */
router.post(
  '/venues/:venueId/orders/:orderId/split',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  orderTableController.splitOrder,
)

/**
 * POST /tpv/venues/{venueId}/orders/{orderId}/split-by-seat
 * "Dividir por puesto" (Square): un cheque por asiento, en una sola transacción.
 */
router.post(
  '/venues/:venueId/orders/:orderId/split-by-seat',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  orderTableController.splitOrderBySeat,
)

/**
 * POST /tpv/venues/{venueId}/orders/{orderId}/merge
 * "Fusionar cuentas" (Square's merge): vuelca los artículos de sourceOrderId en
 * esta cuenta y cancela el origen. Body: { sourceOrderId: string }
 */
// 🔴 Permiso PROPIO, igual que la ruta de mobile: junta el dinero de dos
// cheques y cierra el origen. Antes pedía `orders:update` y el candado quedaba
// aplicado en 2 de las 3 superficies POS — el mesero bloqueado en la tablet
// caminaba a la PAX y fusionaba sin PIN. La TPV pide el PIN del gerente desde la
// 2.25.1 (hz:9a3fa1e1:D4); en una más vieja el "no" es definitivo. «Deshacer separación»
// (`deshacerSeparacion: true`) pide el de separar: `permisoDeUnirCuentas`.
router.post(
  '/venues/:venueId/orders/:orderId/merge',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  permisoDeUnirCuentas,
  orderTableController.mergeOrders,
)

/**
 * POST /tpv/venues/{venueId}/orders/{orderId}/cancel
 *
 * "Cancelar cuenta" — la ÚNICA acción de mesa que hasta ahora NO tenía ruta
 * online bajo `/tpv` (2026-08-07, ver
 * .superpowers/sdd/2026-07-24-tpv-plan-b-superficie-tpv-server/tpv-cancel-order-route.md):
 * la TPV la mandaba SIEMPRE como intent (`CANCEL_ORDER`) aunque estuviera en
 * línea, porque no había otro camino — verificado contra este archivo por
 * `TablesRepository.cancelOrder` en avoqado-tpv. Body: { reason?: string }
 *
 * Cadena de permiso — mismo permiso que `requiredPermissionForIntent('CANCEL_ORDER')`
 * en `sync.mobile.service.ts` (`orders:cancel-unpaid` desde 2026-08-17, NO
 * `orders:update` como split/merge/service-charges: cancelar es más destructivo que
 * actualizar, y el reducer offline ya lo trata distinto) + `checkTableOwnership('order')`,
 * espejo EXACTO de la ruta `/mobile` equivalente (`DELETE
 * /mobile/venues/:venueId/orders/:orderId`) y de la propia `assertOwnership`
 * que corre el reducer antes de aplicar CUALQUIER `CANCEL_ORDER` reproducido.
 */
router.post(
  '/venues/:venueId/orders/:orderId/cancel',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:cancel-unpaid'),
  checkTableOwnership('order'),
  orderTableController.cancelOrder,
)

/**
 * POST /tpv/venues/{venueId}/orders/{orderId}/service-charges
 * Aplica un cobro por servicio del catálogo (propina automática por comensales,
 * descorche, etc.) a la cuenta abierta. Body: { serviceChargeId: string }
 *
 * SIN `checkTableOwnership`, igual que la familia de descuentos de Cobrar: aplicar un
 * cargo sobre una mesa ajena está permitido a propósito (ningún referente —Square, Toast,
 * Fudo— ata el descuento/cargo a de quién es la mesa). 🔴 Si algún día se decide cerrar
 * esta ruta, hay que cerrar TAMBIÉN el DELETE de abajo en el mismo cambio: la asimetría
 * entre las dos es justo el bug que se arregló el 2026-08-18 y que
 * `tpv.loQuePonesLoQuitas.routes.test.ts` vigila en las dos direcciones.
 */
router.post(
  '/venues/:venueId/orders/:orderId/service-charges',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  orderTableController.applyServiceCharge,
)

/**
 * DELETE /tpv/venues/:venueId/orders/:orderId/service-charges/:orderServiceChargeId
 *
 * 🔴 SIN `checkTableOwnership` — A PROPÓSITO, y es el arreglo de una asimetría medida
 * (auditoría de permisos de piso, 2026-08-18). Antes la cadena SÍ lo llevaba, copiada
 * de la ruta /mobile equivalente. El problema: en /mobile el par está COMPLETO (POST y
 * DELETE llevan el guard), y aquí sólo se copió la mitad de abajo. El POST de arriba
 * nunca tuvo candado de propiedad, así que el resultado medido era:
 *
 *     POST   …/service-charges       orders:update  SIN checkTableOwnership → PONE
 *     DELETE …/service-charges/:id   orders:update  CON checkTableOwnership → 403 al QUITAR
 *
 * El cajero aplicaba el cargo en una mesa ajena y después no podía deshacerlo: un
 * estado del que el usuario no puede salir. La UI le ofrece el botón de deshacer —
 * `orders:update` sí lo tiene — y lo frena un guard que el POST no aplicó.
 *
 * POR QUÉ SE QUITA AQUÍ Y NO SE PONE EN EL POST. Que el piso pueda aplicar cargos y
 * descuentos sobre una mesa ajena está DECIDIDO y respaldado por el mercado: ninguno de
 * los tres referentes ata el descuento/cargo a de quién es la mesa — Square lo gobierna
 * con "Apply Restricted Discounts and Comps", Toast con `3.1 Discounts` + código de
 * gerente, y Fudo con `Crear descuentos`. La propiedad de mesa, donde existe (Toast
 * `1.8`), controla qué VES, no qué puedes hacer. Con el POST abierto por decisión, el
 * candado del DELETE no protegía nada: sólo dejaba basura que nadie podía limpiar.
 * Cerrar el POST sería la decisión contraria — de producto, no de código, y NO se tomó
 * aquí.
 *
 * La regla que queda: poner y quitar comparten cadena. `tpv.loQuePonesLoQuitas.routes.test.ts`
 * fija la simetría como invariante en las dos direcciones, y la ablación de ese archivo
 * comprueba que cancelar y editar líneas SIGUEN cerradas para el cajero.
 *
 * 🔭 CAMINO FUTURO (declarado, NO construido) — partir el permiso en aplicar/cancelar.
 * Hoy `discounts:apply` gobierna aplicar Y quitar un descuento, y `orders:update` hace
 * lo propio con los cargos: quien puede poner puede quitar, siempre. Fudo tiene el
 * modelo bueno y separa DESHACER como verbo propio — sus permisos de descuento son tres
 * distintos: «Listar descuentos», «Crear descuentos» y «Cancelar descuentos»
 * (https://soporte.fu.do/es/articles/11730992-funcion-de-permisos-de-usuario, verificado
 * 2026-08-18). Eso permitiría "el mesero aplica pero sólo el gerente cancela" sin
 * reintroducir la asimetría que este comentario arregla, porque la diferencia viviría en
 * el PERMISO —visible y asignable desde el editor de roles— y no en un guard invisible
 * que sólo aparece en una de las dos rutas. Partirlo implica migrar los
 * `VenueRolePermission` ya guardados (ver "Renaming a permission" en
 * `.claude/rules/permissions-policy.md`), así que es su propio cambio.
 *
 * Ver el KDoc del controller: deshacer es online-only a propósito (no existe intent
 * REMOVE_SERVICE_CHARGE), así que esta ruta es el ÚNICO camino para revertir.
 */
router.delete(
  '/venues/:venueId/orders/:orderId/service-charges/:orderServiceChargeId',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  orderTableController.removeServiceCharge,
)

/**
 * GET /tpv/venues/{venueId}/service-charges
 *
 * 🆕 Companion de lectura (Fase 3 de Mesas en avoqado-tpv, completitud del
 * módulo — ver `avoqado-tpv/.superpowers/sdd/2026-07-24-tpv-plan-c-modulo-mesas/`):
 * el POST de arriba existía SIN ningún caller bajo `/tpv` — la TPV no tenía
 * forma de listar el catálogo para dejar que un mesero elija un cargo antes de
 * aplicarlo (a diferencia de `discounts/available`, que ya existía). Mismo
 * criterio de lectura pura que `discounts/available`: sin `checkFeatureAccess`
 * (el catálogo en sí no es una acción exclusiva de mesa; aplicar uno sigue
 * gateado arriba), `checkPermission('orders:read')` — cualquiera que pueda ver
 * el cheque puede ver qué cargos existen.
 */
router.get(
  '/venues/:venueId/service-charges',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('orders:read'),
  orderTableController.listServiceCharges,
)

/**
 * POST /tpv/venues/{venueId}/tables/{tableId}/open
 * Abre una mesa: reusa la cuenta activa si existe, o crea una orden DINE_IN vacía
 * y marca la mesa OCCUPIED. Body: { covers?: number }
 */
// `tables:update`, espejo EXACTO de la ruta /mobile equivalente: abrir una mesa es un
// acto de SALA. Ver el comentario largo en mobile.routes.ts.
router.post(
  '/venues/:venueId/tables/:tableId/open',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('tables:update'),
  tableController.openTable,
)

// ============================================
// MENU, PRODUCTS & CATEGORIES (Plan B Task 5, 2026-07-27)
// ============================================
// La TPV pegaba directo a `dashboard/venues/{venueId}/products` y
// `dashboard/venues/{venueId}/categories` (ApiService.kt:505,555 en avoqado-tpv) — la segunda
// NO EXISTE (404 silencioso, ver task-5-brief.md). Sin checkFeatureAccess a propósito: el menú
// es capacidad core, gatearlo dejaría sin catálogo a retail/servicios en FREE (el ICP real de
// la plataforma) — misma razón por la que las rutas genéricas de orden de Task 2 tampoco lo
// llevan. Detalle de cada shape en menu.tpv.controller.ts.

/**
 * GET /tpv/venues/{venueId}/products
 * Mismo sobre que dashboard/venues/{venueId}/products — el shape que el cliente ya parsea hoy
 * (`{ message, data, correlationId }`) — más `catalogAt` (hora del servidor) en la raíz.
 */
router.get(
  '/venues/:venueId/products',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('menu:read'),
  menuTpvController.getProducts,
)

/**
 * GET /tpv/venues/{venueId}/categories
 * Array plano compatible con `CategoryDto` (avoqado-tpv, ProductDto.kt:128) — no el sobre
 * `{ success, data }` de /mobile. Ver menu.tpv.controller.ts para el porqué.
 */
router.get(
  '/venues/:venueId/categories',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('menu:read'),
  menuTpvController.getCategories,
)

/**
 * GET /tpv/venues/{venueId}/menus
 * Net-new (sin llamada previa en la TPV) — mismo servicio y shape que
 * dashboard/venues/{venueId}/menus.
 */
router.get(
  '/venues/:venueId/menus',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('menu:read'),
  menuTpvController.getMenus,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/items:
 *   patch:
 *     summary: Add items to an existing order with version control
 *     tags: [Orders]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               items:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     productId:
 *                       type: string
 *                     quantity:
 *                       type: integer
 *                     notes:
 *                       type: string
 *               version:
 *                 type: integer
 *                 description: Current version number for optimistic locking
 *     responses:
 *       200:
 *         description: Items added successfully
 *       400:
 *         description: Version mismatch (concurrent update detected)
 */
// Security fix (open findings #2, #3): was authenticateTokenMiddleware-only — a
// token from venue A could add rounds to an order in venue B (IDOR), and with
// VenueSettings.enforceTableOwnership ON, a terminal that didn't own the table
// could still add items as long as it had internet (the rule only applied via
// the offline sync reducer, backwards). validateVenueAccess closes the IDOR
// (same guard as the table/floor-element routes). checkTableOwnership('order')
// mirrors the EXACT rule the offline reducer already enforces
// (`assertOwnership` in sync.mobile.service.ts) — same isTableOwnershipEnforced/
// staffCanManageAllTables — so online and offline agree. It is a no-op when the
// switch is off or the order has no table (mostrador/counter sale), so it never
// 403s a FREE retail/services venue; deliberately NOT paired with
// checkFeatureAccess('TABLE_SERVICE') here since this route also serves
// non-table order types.
router.patch(
  '/venues/:venueId/orders/:orderId/items',
  authenticateTokenMiddleware,
  validateVenueAccess,
  // `orders:create` — nombre EXACTO de su gemela sana, `POST /items` de /mobile. Antes esta
  // ruta no pedía NINGÚN permiso: con `enforceTableOwnership` apagado (el default)
  // `checkTableOwnership` hace `return next()` de inmediato, el controller no tiene guard, y
  // cualquier miembro del venue —VIEWER incluido— metía productos a cualquier cuenta abierta.
  checkPermission('orders:create'),
  validateRequest(addOrderItemsSchema),
  checkTableOwnership('order'),
  orderController.addItemsToOrder,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/items/{itemId}:
 *   delete:
 *     tags:
 *       - TPV - Orders
 *     summary: Remove an item from an order
 *     description: Delete a specific item from an order with optimistic locking
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: itemId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: query
 *         name: version
 *         required: true
 *         schema:
 *           type: integer
 *         description: Current version number for optimistic locking
 *     responses:
 *       200:
 *         description: Item removed successfully
 *       400:
 *         description: Version mismatch or order already paid
 *       404:
 *         description: Order or item not found
 */
router.delete(
  '/venues/:venueId/orders/:orderId/items/:itemId',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  validateRequest(removeOrderItemSchema),
  // Faltaba, y por eso esta ruta IGNORABA lo que el admin configuró. El guard no decide
  // "el mesero no puede tocar mesas ajenas": decide que se OBEDEZCA el switch del venue
  // (`VenueSettings.enforceTableOwnership`). Apagado —el default— no cambia nada; encendido,
  // se respeta. Sin él, poner un renglón respetaba al dueño de la mesa y quitarlo no.
  // `checkPermission` ya ató el venue (`resolveUserRoleForVenue` → 403 "No access to this
  // venue"), así que `validateVenueAccess` sería redundante aquí.
  checkTableOwnership('order'),
  orderController.removeOrderItem,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/guest:
 *   patch:
 *     tags:
 *       - TPV - Orders
 *     summary: Update guest information for an order
 *     description: Update covers, customer name, phone, and special requests
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               covers:
 *                 type: integer
 *                 minimum: 1
 *               customerName:
 *                 type: string
 *                 nullable: true
 *               customerPhone:
 *                 type: string
 *                 nullable: true
 *               specialRequests:
 *                 type: string
 *                 nullable: true
 *                 description: Allergies, dietary restrictions, special occasions
 *     responses:
 *       200:
 *         description: Guest information updated successfully
 *       404:
 *         description: Order not found
 */
router.patch(
  '/venues/:venueId/orders/:orderId/guest',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  validateRequest(updateGuestInfoSchema),
  orderController.updateGuestInfo,
)

// ============================================================================
// Order-Customer Relationship Routes (Multi-Customer Support)
// ============================================================================

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/customers:
 *   get:
 *     tags:
 *       - TPV - Orders
 *     summary: Get all customers for an order
 *     description: Returns list of customers associated with an order (multi-customer support)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: List of order customers
 */
router.get(
  '/venues/:venueId/orders/:orderId/customers',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  orderController.getOrderCustomers,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/customers:
 *   post:
 *     tags:
 *       - TPV - Orders
 *     summary: Add customer to order
 *     description: Add an existing customer to an order (multi-customer support). First customer becomes primary.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - customerId
 *             properties:
 *               customerId:
 *                 type: string
 *                 format: cuid
 *     responses:
 *       201:
 *         description: Customer added to order successfully
 */
router.post(
  '/venues/:venueId/orders/:orderId/customers',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  validateRequest(addOrderCustomerSchema),
  orderController.addCustomerToOrder,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/customers/create:
 *   post:
 *     tags:
 *       - TPV - Orders
 *     summary: Create customer and add to order
 *     description: Create a new customer with minimal info and immediately add to order
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               firstName:
 *                 type: string
 *               phone:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       201:
 *         description: Customer created and added to order successfully
 */
router.post(
  '/venues/:venueId/orders/:orderId/customers/create',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  validateRequest(createAndAddCustomerSchema),
  orderController.createAndAddCustomerToOrder,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/customers/{customerId}:
 *   delete:
 *     tags:
 *       - TPV - Orders
 *     summary: Remove customer from order
 *     description: Remove a customer from an order. If primary is removed, next oldest becomes primary.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: customerId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: Customer removed from order successfully
 */
router.delete(
  '/venues/:venueId/orders/:orderId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  validateRequest(removeOrderCustomerSchema),
  orderController.removeCustomerFromOrder,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/comp:
 *   post:
 *     tags:
 *       - TPV - Orders
 *     summary: Comp items or entire order
 *     description: Comp specific items or the entire order (for service recovery, food quality issues, etc.)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - reason
 *               - staffId
 *             properties:
 *               itemIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: cuid
 *                 default: []
 *                 description: Empty array = comp entire order
 *               reason:
 *                 type: string
 *                 description: Required reason for comp
 *               staffId:
 *                 type: string
 *                 format: cuid
 *               notes:
 *                 type: string
 *     responses:
 *       200:
 *         description: Items comped successfully
 *       400:
 *         description: Order already paid
 *       404:
 *         description: Order not found
 */
router.post(
  '/venues/:venueId/orders/:orderId/comp',
  authenticateTokenMiddleware,
  checkPermission('orders:comp'),
  validateRequest(compItemsSchema),
  orderController.compItems,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/void:
 *   post:
 *     tags:
 *       - TPV - Orders
 *     summary: Void items from an order
 *     description: Void specific items (for incorrectly entered items, customer cancellation, etc.)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - itemIds
 *               - reason
 *               - staffId
 *               - expectedVersion
 *             properties:
 *               itemIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: cuid
 *                 minItems: 1
 *               reason:
 *                 type: string
 *               staffId:
 *                 type: string
 *                 format: cuid
 *               expectedVersion:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Items voided successfully
 *       400:
 *         description: Version mismatch or order already paid
 *       404:
 *         description: Order not found
 */
router.post(
  '/venues/:venueId/orders/:orderId/void',
  authenticateTokenMiddleware,
  checkPermission('orders:void'),
  validateRequest(voidItemsSchema),
  orderController.voidItems,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discount:
 *   post:
 *     tags:
 *       - TPV - Orders
 *     summary: Apply discount to order or specific items
 *     description: Apply percentage or fixed amount discount
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - type
 *               - value
 *               - staffId
 *               - expectedVersion
 *             properties:
 *               type:
 *                 type: string
 *                 enum: [PERCENTAGE, FIXED_AMOUNT]
 *               value:
 *                 type: number
 *                 description: 1-100 for percentage, dollar amount for fixed
 *               reason:
 *                 type: string
 *               staffId:
 *                 type: string
 *                 format: cuid
 *               itemIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: cuid
 *                 nullable: true
 *                 description: Null = order-level discount
 *               expectedVersion:
 *                 type: integer
 *     responses:
 *       200:
 *         description: Discount applied successfully
 *       400:
 *         description: Invalid discount value or version mismatch
 *       404:
 *         description: Order not found
 */
router.post(
  '/venues/:venueId/orders/:orderId/discount',
  authenticateTokenMiddleware,
  checkPermission('discounts:apply'),
  validateRequest(applyDiscountSchema),
  orderController.applyDiscount,
)

// ==========================================
// CUSTOMER LOOKUP ROUTES (Phase 1: Customer System)
// ==========================================

/**
 * @openapi
 * /tpv/venues/{venueId}/customers/search:
 *   get:
 *     tags:
 *       - TPV - Customers
 *     summary: Search customers for checkout
 *     description: |
 *       Search customers by phone, email, or general query.
 *       Returns customers sorted by visit frequency.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: query
 *         name: phone
 *         schema:
 *           type: string
 *         description: Search by phone number (partial match)
 *       - in: query
 *         name: email
 *         schema:
 *           type: string
 *         description: Search by email address (partial match)
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *         description: General search (name, email, phone)
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *         description: Maximum results to return
 *     responses:
 *       200:
 *         description: Search results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       firstName:
 *                         type: string
 *                       lastName:
 *                         type: string
 *                       email:
 *                         type: string
 *                       phone:
 *                         type: string
 *                       loyaltyPoints:
 *                         type: integer
 *                       totalVisits:
 *                         type: integer
 *                       totalSpent:
 *                         type: number
 *                       customerGroup:
 *                         type: object
 *                         nullable: true
 *                       descuentoDelCliente:
 *                         type: object
 *                         nullable: true
 *                         description: Descuento asignado al cliente (opcional; terminales viejas lo ignoran)
 *                         properties:
 *                           discountId:
 *                             type: string
 *                           name:
 *                             type: string
 *                           type:
 *                             type: string
 *                             enum: [PERCENTAGE, FIXED_AMOUNT]
 *                           value:
 *                             type: number
 *                           maxDiscountAmount:
 *                             type: number
 *                             nullable: true
 *                 count:
 *                   type: integer
 */
router.get(
  '/venues/:venueId/customers/search',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  customerController.searchCustomers,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/customers/recent:
 *   get:
 *     tags:
 *       - TPV - Customers
 *     summary: Get recent customers for quick selection
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *     responses:
 *       200:
 *         description: Recent customers list
 */
router.get(
  '/venues/:venueId/customers/recent',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  customerController.getRecentCustomers,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/customers/{customerId}:
 *   get:
 *     tags:
 *       - TPV - Customers
 *     summary: Get customer by ID for checkout confirmation
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: customerId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: Customer details
 *       404:
 *         description: Customer not found
 */
router.get(
  '/venues/:venueId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  customerController.getCustomer,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/customers:
 *   post:
 *     tags:
 *       - TPV - Customers
 *     summary: Quick create customer during checkout
 *     description: |
 *       Creates a new customer with minimal data.
 *       If customer with same phone/email exists, returns existing customer (no error).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               firstName:
 *                 type: string
 *               lastName:
 *                 type: string
 *               phone:
 *                 type: string
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       201:
 *         description: Customer created or existing customer returned
 *       400:
 *         description: At least phone or email is required
 */
router.post(
  '/venues/:venueId/customers',
  authenticateTokenMiddleware,
  checkPermission('customers:create'),
  customerController.quickCreateCustomer,
)

// ==========================================
// DISCOUNT SYSTEM ROUTES (Phase 2: Discount System)
// ==========================================

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts:
 *   get:
 *     tags:
 *       - TPV - Discounts
 *     summary: Get all discounts applied to an order
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: List of applied discounts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       name:
 *                         type: string
 *                       type:
 *                         type: string
 *                       amount:
 *                         type: number
 *                       isAutomatic:
 *                         type: boolean
 *                       isCoupon:
 *                         type: boolean
 *                       couponCode:
 *                         type: string
 *                 count:
 *                   type: integer
 *                 totalSavings:
 *                   type: number
 */
router.get(
  '/venues/:venueId/orders/:orderId/discounts',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(getOrderDiscountsSchema),
  discountController.getOrderDiscounts,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts/available:
 *   get:
 *     tags:
 *       - TPV - Discounts
 *     summary: Get available discounts for an order
 *     description: Returns discounts that can be applied to the order based on eligibility rules
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: query
 *         name: customerId
 *         schema:
 *           type: string
 *           format: cuid
 *         description: Customer ID for customer-specific discounts
 *     responses:
 *       200:
 *         description: List of available discounts with estimated savings
 */
router.get(
  '/venues/:venueId/orders/:orderId/discounts/available',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(getAvailableDiscountsSchema),
  discountController.getAvailableDiscounts,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts/auto:
 *   post:
 *     tags:
 *       - TPV - Discounts
 *     summary: Apply all eligible automatic discounts
 *     description: Automatically applies all eligible discounts based on order context and customer
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: Automatic discounts applied
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     applied:
 *                       type: integer
 *                     totalSavings:
 *                       type: number
 *                     discounts:
 *                       type: array
 */
router.post(
  '/venues/:venueId/orders/:orderId/discounts/auto',
  authenticateTokenMiddleware,
  checkPermission('discounts:apply'),
  validateRequest(applyAutomaticDiscountsSchema),
  discountController.applyAutomaticDiscounts,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts/apply:
 *   post:
 *     tags:
 *       - TPV - Discounts
 *     summary: Apply a predefined discount to an order
 *     description: Apply a discount from the venue's discount list
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - discountId
 *             properties:
 *               discountId:
 *                 type: string
 *                 format: cuid
 *               authorizedById:
 *                 type: string
 *                 format: cuid
 *                 description: Ignored since D2 — approval comes from the manager PIN (x-permission-override) or the caller's own orders:comp; only a COMP rule can be approved
 *     responses:
 *       200:
 *         description: Discount applied successfully
 *       400:
 *         description: Discount cannot be applied
 */
router.post(
  '/venues/:venueId/orders/:orderId/discounts/apply',
  authenticateTokenMiddleware,
  checkPermission('discounts:apply'),
  validateRequest(applyPredefinedDiscountSchema),
  // D1 (hz:f34960c5:D1): si el descuento regala (COMP), pide `orders:comp`. Después de validar el cuerpo.
  checkCortesiaEnDescuento,
  discountController.applyPredefinedDiscount,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts/manual:
 *   post:
 *     tags:
 *       - TPV - Discounts
 *     summary: Apply a manual (on-the-fly) discount
 *     description: Apply a custom discount not in the predefined list
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - type
 *               - value
 *               - reason
 *             properties:
 *               type:
 *                 type: string
 *                 enum: [PERCENTAGE, FIXED_AMOUNT, COMP]
 *               value:
 *                 type: number
 *               reason:
 *                 type: string
 *               authorizedById:
 *                 type: string
 *                 format: cuid
 *                 description: Required for COMP discounts
 *     responses:
 *       200:
 *         description: Manual discount applied
 *       400:
 *         description: Invalid discount parameters
 */
router.post(
  '/venues/:venueId/orders/:orderId/discounts/manual',
  authenticateTokenMiddleware,
  checkPermission('discounts:apply'),
  validateRequest(applyManualDiscountSchema),
  // D1 (hz:f34960c5:D1): si el descuento regala (COMP), pide `orders:comp`. Después de validar el cuerpo.
  checkCortesiaEnDescuento,
  discountController.applyManualDiscount,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts/coupon:
 *   post:
 *     tags:
 *       - TPV - Discounts
 *     summary: Apply a coupon code to an order
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - couponCode
 *             properties:
 *               couponCode:
 *                 type: string
 *                 minLength: 3
 *                 maxLength: 30
 *     responses:
 *       200:
 *         description: Coupon applied successfully
 *       400:
 *         description: Invalid or expired coupon
 */
router.post(
  '/venues/:venueId/orders/:orderId/discounts/coupon',
  authenticateTokenMiddleware,
  checkPermission('discounts:apply'),
  // hz:3f9045b4:D3: canjear es «Canjear cupones», como en el POS y en «Cobrar». Se suma al de arriba, que es el de quitarlo.
  checkPermission('coupons:redeem'),
  validateRequest(applyCouponCodeSchema),
  discountController.applyCouponCode,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/coupons/validate:
 *   post:
 *     tags:
 *       - TPV - Discounts
 *     summary: Validate a coupon code without applying
 *     description: Check if a coupon is valid and preview the discount
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - couponCode
 *               - orderTotal
 *             properties:
 *               couponCode:
 *                 type: string
 *               orderTotal:
 *                 type: number
 *               customerId:
 *                 type: string
 *                 format: cuid
 *     responses:
 *       200:
 *         description: Coupon validation result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: object
 *                   properties:
 *                     valid:
 *                       type: boolean
 *                     message:
 *                       type: string
 *                     discountName:
 *                       type: string
 *                     estimatedSavings:
 *                       type: number
 */
router.post(
  '/venues/:venueId/coupons/validate',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(validateCouponSchema),
  discountController.validateCoupon,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/orders/{orderId}/discounts/{discountId}:
 *   delete:
 *     tags:
 *       - TPV - Discounts
 *     summary: Remove a discount from an order
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: orderId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: discountId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: The OrderDiscount ID to remove
 *     responses:
 *       200:
 *         description: Discount removed successfully
 *       404:
 *         description: Discount not found on order
 */
router.delete(
  '/venues/:venueId/orders/:orderId/discounts/:discountId',
  authenticateTokenMiddleware,
  checkPermission('discounts:apply'),
  validateRequest(removeOrderDiscountSchema),
  discountController.removeDiscount,
)

// ============================================================
// SALE VERIFICATION ROUTES (Step 4 - Post-payment verification)
// ============================================================

/**
 * @openapi
 * /tpv/venues/{venueId}/verificaciones:
 *   post:
 *     tags:
 *       - TPV - Sale Verification
 *     summary: Create a sale verification record
 *     description: Records photos and scanned barcodes for post-payment verification (Step 4)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - paymentId
 *               - staffId
 *             properties:
 *               paymentId:
 *                 type: string
 *                 format: cuid
 *               staffId:
 *                 type: string
 *                 format: cuid
 *               photos:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: uri
 *               scannedProducts:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     barcode:
 *                       type: string
 *                     format:
 *                       type: string
 *                     productName:
 *                       type: string
 *                     productId:
 *                       type: string
 *                     hasInventory:
 *                       type: boolean
 *                     quantity:
 *                       type: number
 *               deviceId:
 *                 type: string
 *               notes:
 *                 type: string
 *               status:
 *                 type: string
 *                 enum: [PENDING, PROCESSING, COMPLETED, FAILED, SKIPPED]
 *     responses:
 *       201:
 *         description: Verification created successfully
 *       400:
 *         description: Verification already exists or invalid data
 *       404:
 *         description: Payment or staff not found
 */
router.post(
  '/venues/:venueId/verificaciones',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(createSaleVerificationSchema),
  saleVerificationController.createSaleVerification,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/verificaciones:
 *   get:
 *     tags:
 *       - TPV - Sale Verification
 *     summary: List sale verifications
 *     description: Get a paginated list of sale verifications for a venue
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: query
 *         name: pageSize
 *         schema:
 *           type: integer
 *           default: 20
 *       - in: query
 *         name: pageNumber
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [PENDING, PROCESSING, COMPLETED, FAILED, SKIPPED]
 *       - in: query
 *         name: staffId
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: query
 *         name: fromDate
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: toDate
 *         schema:
 *           type: string
 *           format: date-time
 *     responses:
 *       200:
 *         description: List of verifications with pagination
 */
router.get(
  '/venues/:venueId/verificaciones',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(listSaleVerificationsSchema),
  saleVerificationController.listSaleVerifications,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/verificaciones/{verificationId}:
 *   get:
 *     tags:
 *       - TPV - Sale Verification
 *     summary: Get a sale verification by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: verificationId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: Verification details
 *       404:
 *         description: Verification not found
 */
router.get(
  '/venues/:venueId/verificaciones/:verificationId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(getSaleVerificationSchema),
  saleVerificationController.getSaleVerification,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/payments/{paymentId}/verificacion:
 *   get:
 *     tags:
 *       - TPV - Sale Verification
 *     summary: Get verification by payment ID
 *     description: Get the verification associated with a specific payment
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *       - in: path
 *         name: paymentId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: Verification details
 *       404:
 *         description: No verification found for payment
 */
router.get(
  '/venues/:venueId/payments/:paymentId/verificacion',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  saleVerificationController.getVerificationByPaymentId,
)

/**
 * @openapi
 * /tpv/verification/proof-of-sale:
 *   post:
 *     tags:
 *       - TPV - Sale Verification
 *     summary: Upload proof-of-sale photo
 *     description: |
 *       Simplified endpoint for uploading proof-of-sale photos after successful payment.
 *       Used when SERIALIZED_INVENTORY module is active.
 *
 *       - If verification exists: Appends photos to existing record
 *       - If no verification: Creates new verification with COMPLETED status
 *
 *       Terminal nueva (manda `captureSeq` con `captureDeviceId`, `idempotencyKey` y `capturedAt`): sólo escribe en
 *       PENDING/FAILED, una captura vieja del mismo aparato no pisa a una nueva y no pisa un número del back-office.
 *       Con el interruptor del número apagado, la foto se guarda y los números salen `DISABLED` (no es error).
 *       Un portado en una venta que no es de portabilidad no se guarda (`NOT_PORTABILIDAD`). El reintento de una
 *       captura que ya entró contesta `SUPERSEDED_BY_NEWER` aunque la venta ya se haya aprobado o rechazado.
 *       Las terminales publicadas (sin `captureSeq`) siguen exactamente igual.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - paymentId
 *               - photoUrls
 *             properties:
 *               paymentId:
 *                 type: string
 *                 format: cuid
 *                 description: Payment ID to attach proof-of-sale photo
 *               photoUrls:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: uri
 *                 minItems: 1
 *                 description: Firebase Storage URLs of uploaded photos
 *               verificationId: { type: string, format: cuid }
 *               replaceIndex: { type: integer, minimum: 0, maximum: 1 }
 *               photoLabel: { type: string, enum: [Vinculacion, Portabilidad] }
 *               linkingNumber: { type: string, description: 'Número de vinculación, 9 o 10 dígitos (sólo con captureSeq)' }
 *               portedNumber: { type: string, description: 'Número portado, 9 o 10 dígitos (sólo con captureSeq)' }
 *               idempotencyKey: { type: string }
 *               captureSeq: { type: integer, minimum: 0 }
 *               captureDeviceId: { type: string }
 *               capturedAt: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Proof-of-sale uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 verificationId:
 *                   type: string
 *                   format: cuid
 *                 status:
 *                   type: string
 *                 message:
 *                   type: string
 *                 outcome: { type: string, enum: [APPLIED, SUPERSEDED_BY_NEWER, SALE_ALREADY_APPROVED], description: 'Sólo con captureSeq' }
 *                 photoOutcome: { type: string, enum: [APPLIED, SUPERSEDED_BY_NEWER] }
 *                 linkingNumberOutcome: { type: string, enum: [APPLIED, UNCHANGED, SUPERSEDED_BY_NEWER, LOCKED_BY_BACKOFFICE, DISABLED] }
 *                 portedNumberOutcome: { type: string, enum: [APPLIED, UNCHANGED, SUPERSEDED_BY_NEWER, LOCKED_BY_BACKOFFICE, DISABLED, NOT_PORTABILIDAD], description: 'NOT_PORTABILIDAD: la venta no es de portabilidad y el portado no se guardó' }
 *                 linkingDuplicate: { type: boolean, description: 'El número guardado ya está en otra venta de la organización' }
 *                 portedDuplicate: { type: boolean, description: 'Siempre false: el portado puede repetirse (26-nov)' }
 *       400:
 *         description: Invalid request data; SALE_REJECTED, CAPTURE_REQUIRED (número sin captureSeq, o captureSeq incompleto) o INVALID_LINKING_NUMBER
 *       404:
 *         description: Payment or staff not found
 *       409:
 *         description: VERIFICATION_MOVED (la venta cambió de tienda; reintentar)
 */
router.post(
  '/verification/proof-of-sale',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(createProofOfSaleSchema),
  saleVerificationController.createProofOfSale,
)

/**
 * @openapi
 * /tpv/verification/{verificationId}/number:
 *   post:
 *     tags:
 *       - TPV - Sale Verification
 *     summary: Corregir sólo el número de vinculación o el portado (terminal nueva)
 *     description: |
 *       Mismas reglas que proof-of-sale para el número (sólo PENDING o FAILED; no pisa lo del back-office; una captura
 *       vieja del mismo aparato no pisa a una nueva). Nunca toca las fotos. Una venta FAILED vuelve a PENDING con la nota
 *       del back-office. Con el interruptor apagado responde 422 antes de revisar el número.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: verificationId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [slot, number, idempotencyKey, captureSeq, captureDeviceId, capturedAt]
 *             properties:
 *               slot: { type: string, enum: [VINCULACION, PORTABILIDAD] }
 *               number: { type: string, description: '9 o 10 dígitos (se quitan espacios, guiones, puntos y paréntesis)' }
 *               idempotencyKey: { type: string }
 *               captureSeq: { type: integer, minimum: 0 }
 *               captureDeviceId: { type: string }
 *               capturedAt: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Número guardado (o por qué no)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *                 verificationId: { type: string }
 *                 status: { type: string }
 *                 outcome: { type: string, enum: [APPLIED, SUPERSEDED_BY_NEWER, SALE_ALREADY_APPROVED] }
 *                 linkingNumberOutcome: { type: string, enum: [APPLIED, UNCHANGED, SUPERSEDED_BY_NEWER, LOCKED_BY_BACKOFFICE] }
 *                 portedNumberOutcome: { type: string, enum: [APPLIED, UNCHANGED, SUPERSEDED_BY_NEWER, LOCKED_BY_BACKOFFICE, NOT_PORTABILIDAD], description: 'NOT_PORTABILIDAD: la venta no es de portabilidad y el portado no se guardó' }
 *                 linkingDuplicate: { type: boolean }
 *                 portedDuplicate: { type: boolean, description: 'Siempre false: el portado puede repetirse (26-nov)' }
 *       400:
 *         description: INVALID_LINKING_NUMBER, SALE_REJECTED o cuerpo incompleto
 *       403:
 *         description: MODULE_DISABLED (la tienda del token no tiene SERIALIZED_INVENTORY)
 *       404:
 *         description: La venta no es de la organización del token
 *       409:
 *         description: VERIFICATION_MOVED (la venta cambió de tienda; reintentar)
 *       422:
 *         description: LINKING_NUMBER_DISABLED (interruptor de la organización apagado)
 */
router.post(
  '/verification/:verificationId/number',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(setVerificationNumberSchema),
  saleVerificationController.setVerificationNumber,
)

/**
 * @openapi
 * /tpv/verification/pending:
 *   get:
 *     summary: Get pending verifications for the authenticated staff
 *     description: |
 *       Todas las PENDING del promotor en la organización del token, 200 por página: primero las que les falta una
 *       foto, luego de la más vieja a la más nueva. `total` y `nextCursor` son nuevos; la terminal vieja lee `data`.
 *     tags: [TPV - Sale Verification]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *         description: El nextCursor de la página anterior
 *     responses:
 *       200:
 *         description: '{ success, data, total, nextCursor } con linkingNumber, portedNumber, …Locked y alerts por venta'
 *       400:
 *         description: INVALID_CURSOR
 */
router.get(
  '/verification/pending',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(terminalVerificationPageSchema),
  saleVerificationController.getPendingVerifications,
)

// Las tres literales van ANTES de `/verification/:verificationId`, o ésa las atrapa como si fueran un id.

/**
 * @openapi
 * /tpv/verification/actionable:
 *   get:
 *     summary: Las PENDING y FAILED del promotor (la lista que la TPV nueva guarda para trabajar sin señal)
 *     tags: [TPV - Sale Verification]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: '{ success, data, total, nextCursor }, cada venta en el formato del detalle'
 *       400:
 *         description: INVALID_CURSOR
 *       403:
 *         description: MODULE_DISABLED (la tienda del token no tiene SERIALIZED_INVENTORY)
 */
router.get(
  '/verification/actionable',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(terminalVerificationPageSchema),
  saleVerificationController.getActionableVerifications,
)

/**
 * @openapi
 * /tpv/verification/number-check:
 *   get:
 *     summary: ¿El número de vinculación o portado ya está en otra venta de la organización?
 *     description: Sólo dice si está repetido, nunca con qué venta. Con su verificationId, la venta no choca consigo misma.
 *     tags: [TPV - Sale Verification]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: number
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: kind
 *         required: true
 *         schema: { type: string, enum: [linking, ported] }
 *       - in: query
 *         name: verificationId
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: '{ success, duplicate }'
 *       400:
 *         description: INVALID_LINKING_NUMBER (9 o 10 dígitos)
 *       403:
 *         description: MODULE_DISABLED o LINKING_NUMBER_DISABLED (interruptor apagado)
 *       404:
 *         description: La verificación no es del promotor en esta organización
 */
router.get(
  '/verification/number-check',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(checkLinkingNumberSchema),
  saleVerificationController.checkLinkingNumber,
)

/**
 * @openapi
 * /tpv/verification/status:
 *   get:
 *     summary: Estado de la verificación de cada pago (hasta 100), dentro de la organización del token
 *     description: NONE si el pago no tiene verificación o no es de la organización. La TPV quita una tarjeta guardada sólo con COMPLETED o REJECTED.
 *     tags: [TPV - Sale Verification]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: paymentIds
 *         required: true
 *         schema: { type: string }
 *         description: Ids separados por comas
 *     responses:
 *       200:
 *         description: '{ success, data: [{ paymentId, status }] }'
 *       400:
 *         description: Sin ids o más de 100
 *       403:
 *         description: MODULE_DISABLED
 */
router.get(
  '/verification/status',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(verificationStatusesSchema),
  saleVerificationController.getVerificationStatuses,
)

/**
 * @openapi
 * /tpv/verification/{verificationId}:
 *   get:
 *     summary: Get a single verification owned by the authenticated staff
 *     description: Used by the TPV sale-correction flow to re-upload rejected documentation.
 *     tags: [TPV - Sale Verification]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: verificationId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Verification detail
 *       404:
 *         description: Verification not found for this staff member
 */
router.get(
  '/verification/:verificationId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  saleVerificationController.getVerificationDetail,
)

// ══════════════════════════════════════════════════════════════════════════════
// BARCODE QUICK ADD (Square POS "Scan & Go" Pattern)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * @openapi
 * /tpv/venues/{venueId}/products/barcode/{barcode}:
 *   get:
 *     tags:
 *       - TPV - Products
 *     summary: Search product by barcode (Scan & Go)
 *     description: |
 *       Find a product by scanning its barcode. Used by Android TPV app for quick product lookup.
 *
 *       **Square POS Pattern:**
 *       - Scan barcode → Find product by SKU → Add to order
 *       - If not found → Show "Quick Add Product" dialog
 *
 *       **Flow:**
 *       1. User presses VOLUME+ button on PAX terminal
 *       2. Opens barcode scanner
 *       3. Scans product barcode
 *       4. Calls this endpoint
 *       5. If found → Add to order with quantity=1
 *       6. If not found (404) → Show creation dialog
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: Venue ID from terminal authentication
 *       - in: path
 *         name: barcode
 *         required: true
 *         schema:
 *           type: string
 *         description: Barcode string (EAN-13, UPC-A, Code-128, etc.)
 *         example: "AVO-PROD-ALO"
 *     responses:
 *       200:
 *         description: Product found
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: "Product found for barcode AVO-PROD-ALO"
 *                 data:
 *                   type: object
 *                   description: Product details with inventory, modifiers, recipe
 *                 catalogAt:
 *                   type: string
 *                   description: Server time (ISO-8601 UTC, 24 chars) taken BEFORE reading the product. Optional for old clients.
 *                   example: "2026-10-20T18:00:00.000Z"
 *       404:
 *         description: Product not found (client should show Quick Add dialog)
 *       401:
 *         description: Unauthorized (terminal not authenticated)
 *       403:
 *         description: Forbidden (terminal lacks menu:read permission)
 */
export async function getTpvProductByBarcodeHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, barcode } = req.params
    // Cobrar sin red (S1): la hora del SERVIDOR, tomada ANTES de leer el producto, en la raíz (aditivo). Un producto
    // escaneado con red lleva así su fecha al carrito, igual que el listado (menu.tpv.controller.getProducts).
    const catalogAt = new Date().toISOString()

    logger.info(`🔍 [TPV Barcode] Searching product by barcode: ${barcode} for venueId: ${venueId}`, {
      correlationId: req.correlationId,
      venueId,
      barcode,
    })

    // Search product by SKU (Product.sku stores barcode)
    const product = await productService.getProductByBarcode(venueId, barcode)

    if (!product) {
      logger.warn(`⚠️ [TPV Barcode] Product not found for barcode: ${barcode}`, {
        correlationId: req.correlationId,
        venueId,
        barcode,
      })

      return next(new AppError(`Product with barcode ${barcode} not found in venue ${venueId}`, 404))
    }

    logger.info(`✅ [TPV Barcode] Product found: ${product.name} (${product.id})`, {
      correlationId: req.correlationId,
      productId: product.id,
      productName: product.name,
    })

    res.status(200).json({
      message: `Product found for barcode ${barcode}`,
      data: toLegacyProductPayload(product),
      correlationId: req.correlationId,
      catalogAt,
    })
  } catch (error) {
    logger.error(`❌ [TPV Barcode] Error searching product by barcode`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
}

router.get(
  '/venues/:venueId/products/barcode/:barcode',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  getTpvProductByBarcodeHandler,
)

/**
 * @openapi
 * /tpv/venues/{venueId}/products/quick-add:
 *   post:
 *     tags:
 *       - TPV - Products
 *     summary: Create product on-the-fly from barcode scan
 *     description: |
 *       Create a new product when barcode is not found during scanning.
 *       Allows cashier to add products to catalog in real-time without leaving MenuScreen.
 *
 *       **Square POS Pattern:**
 *       - Scan unknown barcode → 404 from search endpoint
 *       - Show "Quick Add Product" dialog
 *       - User enters name, price, category
 *       - Submit → Product created → Added to order
 *
 *       **Flow:**
 *       1. Scan barcode "7501234567890"
 *       2. GET /barcode/:barcode returns 404
 *       3. Show dialog with barcode pre-filled (readonly)
 *       4. User enters: name="iPhone 15", price=999.00
 *       5. POST to this endpoint
 *       6. Product created with sku=barcode
 *       7. Automatically add to current order
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - barcode
 *               - name
 *               - price
 *               - categoryId
 *             properties:
 *               barcode:
 *                 type: string
 *                 description: Scanned barcode (will be saved as SKU)
 *                 example: "7501234567890"
 *               name:
 *                 type: string
 *                 description: Product name
 *                 example: "iPhone 15 Pro Max 256GB"
 *               price:
 *                 type: number
 *                 format: decimal
 *                 description: Product price
 *                 example: 999.00
 *               categoryId:
 *                 type: string
 *                 format: cuid
 *                 description: Category ID (required)
 *               trackInventory:
 *                 type: boolean
 *                 default: false
 *                 description: Whether to track inventory for this product
 *     responses:
 *       201:
 *         description: Product created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: "Product created successfully"
 *                 data:
 *                   type: object
 *                   description: Created product with inventory
 *       409:
 *         description: Product with this barcode already exists
 *       400:
 *         description: Invalid request (missing required fields)
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden (lacks tpv-products:write permission)
 */
export async function createTpvQuickAddProductHandler(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { barcode, name, price, categoryId, trackInventory } = req.body

    // Validate required fields. `categoryId` es opcional: sin él va la primera del negocio o «General» (cuenta nueva).
    if (!barcode || !String(name ?? '').trim() || price === undefined) {
      return next(new AppError('Missing required fields: barcode, name and price are required', 400))
    }

    logger.info(`📦 [TPV Quick Add] Creating product from barcode scan`, {
      correlationId: req.correlationId,
      venueId,
      barcode,
      name,
      price,
      categoryId,
    })

    // Check if product already exists with this barcode
    const existingProduct = await productService.getProductByBarcode(venueId, barcode)
    if (existingProduct) {
      logger.warn(`⚠️ [TPV Quick Add] Product already exists with barcode: ${barcode}`, {
        correlationId: req.correlationId,
        existingProductId: existingProduct.id,
      })

      return res.status(409).json({
        message: `Product already exists with barcode ${barcode}`,
        data: toLegacyProductPayload(existingProduct),
        correlationId: req.correlationId,
      })
    }

    // Create product using Prisma directly
    let categoriaCreada: string | null = null
    const product = await prisma.$transaction(async tx => {
      const authContext = req.authContext!
      const actor = resolveLegacyCatalogActor(authContext.userId, Boolean(authContext.isImpersonating))
      await assertLegacyCatalogGovernanceForVenue(tx, {
        venueId,
        operation: 'CREATE',
        willBeVendable: true,
        actor,
      })
      const categoria = categoryId ? { id: categoryId as string, creada: false } : await categoriaParaProductoSinCategoria(tx, venueId)
      if (categoria.creada) categoriaCreada = categoria.id
      await assertLegacyProductReferencesForVenue(tx, { venueId, categoryId: categoria.id })
      const created = await tx.product.create({
        data: {
          venueId,
          createdById: actor.type === 'HUMAN' ? actor.staffId : null,
          sku: barcode, // ✅ Store barcode as SKU
          name,
          price: new Decimal(price),
          categoryId: categoria.id,
          trackInventory: trackInventory || false,
          // Con inventario, el alta por código de barras es «por cantidad» (sin método no había merma ni descuento).
          inventoryMethod: inventoryMethodForNewProduct(trackInventory === true, undefined),
          active: true,
          displayOrder: 0,
        },
        include: {
          category: true,
          inventory: true,
        },
      })
      await ensureQuantityInventoryRow(tx, created)
      // El `include` se leyó antes de la fila: la respuesta lleva la que quedó en la base.
      if (!created.inventory && created.inventoryMethod === 'QUANTITY') {
        created.inventory = await tx.inventory.findUnique({ where: { productId: created.id } })
      }
      if (actor.type === 'SERVICE') {
        await writeLegacyServiceProductCreationAuditForVenue(tx, { venueId, productId: created.id, actor })
      }
      return created
    })

    void logAction({
      staffId: req.authContext?.userId,
      venueId,
      action: 'PRODUCT_CREATED',
      entity: 'Product',
      entityId: product.id,
      data: { name: product.name },
    })
    if (categoriaCreada) {
      void logAction({
        staffId: req.authContext?.userId,
        venueId,
        action: 'MENU_CATEGORY_CREATED',
        entity: 'MenuCategory',
        entityId: categoriaCreada,
        data: { name: 'General', automatica: true, motivo: 'primer producto sin categoría', productId: product.id },
      })
    }

    logger.info(`✅ [TPV Quick Add] Product created successfully: ${product.name} (${product.id})`, {
      correlationId: req.correlationId,
      productId: product.id,
      barcode,
    })

    res.status(201).json({
      message: 'Product created successfully',
      data: toLegacyProductPayload(product),
      correlationId: req.correlationId,
    })
  } catch (error) {
    logger.error(`❌ [TPV Quick Add] Error creating product`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
}

// 🔴 `tpv-products:write` — el MISMO permiso que su gemela de `/mobile`
// (`POST /mobile/venues/:venueId/products`). Scan & Go tiene DOS puertas y el fix
// original sólo cerró una: este endpoint —cuyo propio OpenAPI de aquí arriba dice
// "Create product on-the-fly from barcode scan"— seguía pidiendo `menu:create`, así que
// el MISMO gesto exigía permiso distinto según por qué app entrara el cajero. Un rol
// personalizado con el toggle de Scan & Go encendido recibía 403 por la puerta de TPV.
// `menu:create` lo implica (puente), así que nadie que administre el menú pierde el alta.
router.post(
  '/venues/:venueId/products/quick-add',
  authenticateTokenMiddleware,
  checkPermission('tpv-products:write'),
  createTpvQuickAddProductHandler,
)

/**
 * @openapi
 * /api/v1/tpv/feedback:
 *   post:
 *     tags:
 *       - TPV Feedback
 *     summary: Send feedback from TPV (bug report or feature suggestion)
 *     description: Sends an email to hola@avoqado.io with bug reports or feature suggestions from TPV terminals
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - feedbackType
 *               - message
 *               - venueSlug
 *               - appVersion
 *               - buildVersion
 *               - androidVersion
 *               - deviceModel
 *               - deviceManufacturer
 *             properties:
 *               feedbackType:
 *                 type: string
 *                 enum: [bug, feature]
 *               message:
 *                 type: string
 *                 minLength: 10
 *               venueSlug:
 *                 type: string
 *               appVersion:
 *                 type: string
 *               buildVersion:
 *                 type: string
 *               androidVersion:
 *                 type: string
 *               deviceModel:
 *                 type: string
 *               deviceManufacturer:
 *                 type: string
 *     responses:
 *       200:
 *         description: Feedback sent successfully
 *       400:
 *         description: Invalid request body
 *       500:
 *         description: Server error
 */
router.post('/feedback', validateRequest(tpvFeedbackSchema), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { feedbackType, message, venueSlug, appVersion, buildVersion, androidVersion, deviceModel, deviceManufacturer } = req.body

    logger.info(`📧 [TPV Feedback] Saving and sending ${feedbackType} feedback from ${venueSlug}`, {
      correlationId: req.correlationId,
      venueSlug,
      feedbackType,
    })

    // Save feedback to database first
    const feedbackRecord = await prisma.tpvFeedback.create({
      data: {
        feedbackType: feedbackType.toUpperCase() as 'BUG' | 'FEATURE',
        message,
        venueSlug,
        appVersion,
        buildVersion,
        androidVersion,
        deviceModel,
        deviceManufacturer,
      },
    })

    logger.info(`💾 [TPV Feedback] Saved to database with ID: ${feedbackRecord.id}`, {
      correlationId: req.correlationId,
      feedbackId: feedbackRecord.id,
    })

    // Send email
    const emailSent = await emailService.sendTpvFeedbackEmail({
      feedbackType,
      message,
      venueSlug,
      appVersion,
      buildVersion,
      androidVersion,
      deviceModel,
      deviceManufacturer,
    })

    // Update email status
    if (emailSent) {
      await prisma.tpvFeedback.update({
        where: { id: feedbackRecord.id },
        data: {
          emailSent: true,
          emailSentAt: new Date(),
        },
      })

      logger.info(`✅ [TPV Feedback] Email sent successfully`, {
        correlationId: req.correlationId,
        feedbackId: feedbackRecord.id,
        venueSlug,
        feedbackType,
      })
    } else {
      logger.warn(`⚠️ [TPV Feedback] Failed to send email, but feedback saved to database`, {
        correlationId: req.correlationId,
        feedbackId: feedbackRecord.id,
        venueSlug,
        feedbackType,
      })
      // Don't throw error - feedback is saved even if email fails
    }

    return res.status(200).json({
      success: true,
      message: 'Feedback enviado correctamente',
      correlationId: req.correlationId,
      feedbackId: feedbackRecord.id,
    })
  } catch (error) {
    logger.error(`❌ [TPV Feedback] Error processing feedback`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

// ==========================================
// MODULES - Get enabled modules for a venue
// ==========================================

/**
 * GET /tpv/v1/modules
 * Get all enabled modules for a venue.
 *
 * Authentication: Semi-public endpoint
 * - If user is logged in: Uses authContext.venueId
 * - If no session (pre-login): Uses X-Venue-Id header from activated device
 *
 * This allows the TPV to fetch module configuration at app startup (splash screen)
 * before user login, enabling features like Timeclock to have correct UI from the start.
 *
 * Security: Only returns UI configuration (labels, feature flags).
 * Actual operations (clock-in, sales) still require full authentication.
 */
router.get('/modules', async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Try to get venueId from auth context first (logged in user)
    let venueId = (req as any).authContext?.venueId

    // If no auth context, try X-Venue-Id header (activated device, pre-login)
    if (!venueId) {
      venueId = req.headers['x-venue-id'] as string
    }

    if (!venueId) {
      logger.warn(`⚠️ [TPV MODULES] No venueId provided`, {
        correlationId: req.correlationId,
        hasAuthContext: !!(req as any).authContext,
        hasVenueIdHeader: !!req.headers['x-venue-id'],
      })
      return res.status(400).json({
        error: 'venueId required',
        message: 'Provide venueId via authentication or X-Venue-Id header',
      })
    }

    // Validate that the venue exists (basic security check)
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        id: true,
        status: true,
        timezone: true,
        settings: { select: { salidaOlvidadaEnabled: true, salidaOlvidadaCorte: true } },
        organization: { select: { attendanceConfig: { select: { registrarComida: true } } } },
      },
    })

    if (!venue) {
      logger.warn(`⚠️ [TPV MODULES] Venue not found`, {
        venueId,
        correlationId: req.correlationId,
      })
      return res.status(404).json({ error: 'Venue not found' })
    }

    logger.info(`📦 [TPV MODULES] Getting enabled modules`, {
      venueId,
      source: (req as any).authContext?.venueId ? 'authContext' : 'header',
      correlationId: req.correlationId,
    })

    const modules = await moduleService.getEnabledModules(venueId)

    logger.info(`✅ [TPV MODULES] Found ${modules.length} enabled modules`, {
      venueId,
      modules: modules.map(m => m.code),
      correlationId: req.correlationId,
    })

    // La app de campo calcula sola, sin red, cuándo vence el turno (salida olvidada): necesita la regla de su sucursal. Campo
    // nuevo y opcional: las TPV publicadas lo ignoran. Sin fila de ajustes = prendida y con el corte de fábrica (null).
    const asistencia = {
      salidaOlvidadaEnabled: venue.settings?.salidaOlvidadaEnabled ?? true,
      salidaOlvidadaCorte: leerCorte(venue.settings?.salidaOlvidadaCorte) ? venue.settings!.salidaOlvidadaCorte : null,
      // La zona de la sucursal: el celular calcula el corte en ella, no en la suya (Codex 26-nov r3 #3).
      timezone: venue.timezone,
      // El registro de comida (hz:c2377907) es de toda la organización: una sucursal nueva ya lo trae.
      registrarComida: venue.organization?.attendanceConfig?.registrarComida ?? false,
    }

    return res.status(200).json({ modules, asistencia })
  } catch (error) {
    logger.error(`❌ [TPV MODULES] Error getting modules`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

// ==========================================
// SALES GOAL - Staff sales targets
// Returns the current staff's active sales goal with progress
// ==========================================

/**
 * GET /tpv/sales-goal
 * Get the current staff's sales goal with progress.
 *
 * Returns the active sales goal for the logged-in staff member,
 * or the venue-wide goal if no staff-specific goal exists.
 *
 * Response:
 * - If goal exists: { salesGoal: { goal, period, currentSales, staffId } }
 * - If no goal: { salesGoal: null }
 */
router.get('/sales-goal', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, userId: staffId } = (req as any).authContext

    logger.info(`🎯 [TPV SALES GOAL] Getting sales goal`, {
      venueId,
      staffId,
      correlationId: req.correlationId,
    })

    // Use goal resolution service with org inheritance (venue > org fallback)
    const allGoals = await goalResolutionService.getEffectiveGoals(venueId)

    // Find best match: staff-specific first, then venue-wide (staffId === null)
    const staffGoal = allGoals.find(g => g.staffId === staffId)
    const venueWideGoal = allGoals.find(g => g.staffId === null)
    const salesGoal = staffGoal || venueWideGoal

    if (salesGoal) {
      logger.info(`✅ [TPV SALES GOAL] Found sales goal (source: ${salesGoal.source})`, {
        venueId,
        staffId,
        period: salesGoal.period,
        goal: salesGoal.goal,
        currentSales: salesGoal.currentSales,
        source: salesGoal.source,
        correlationId: req.correlationId,
      })

      return res.status(200).json({
        salesGoal: {
          goal: salesGoal.goal.toString(),
          goalType: salesGoal.goalType || 'AMOUNT',
          period: salesGoal.period,
          currentSales: salesGoal.currentSales.toString(),
          staffId: salesGoal.staffId,
        },
      })
    }

    logger.info(`ℹ️ [TPV SALES GOAL] No sales goal configured`, {
      venueId,
      staffId,
      correlationId: req.correlationId,
    })

    return res.status(200).json({ salesGoal: null })
  } catch (error) {
    logger.error(`❌ [TPV SALES GOAL] Error getting sales goal`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

// ==========================================
// SALES GOALS (PLURAL) - All effective goals with inheritance
// Returns all resolved goals (venue > organization hierarchy)
// ==========================================

/**
 * GET /tpv/sales-goals
 * Get all effective sales goals for the current venue, resolved via hierarchy:
 * 1. If venue has its own goals → use those (source: 'venue')
 * 2. If no venue goals → fall back to organization goals (source: 'organization')
 *
 * Filters to only return goals relevant to the logged-in staff member
 * (staff-specific goals + venue-wide goals where staffId is null).
 *
 * Response: { salesGoals: [...] }
 */
router.get('/sales-goals', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, userId: staffId } = (req as any).authContext

    logger.info(`🎯 [TPV SALES GOALS] Getting all effective goals`, {
      venueId,
      staffId,
      correlationId: req.correlationId,
    })

    const allGoals = await goalResolutionService.getEffectiveGoals(venueId)

    // Filter: only goals for this staff + venue-wide goals (staffId === null)
    const relevantGoals = allGoals.filter(g => g.staffId === null || g.staffId === staffId)

    logger.info(`✅ [TPV SALES GOALS] Found ${relevantGoals.length} goals (from ${allGoals.length} total)`, {
      venueId,
      staffId,
      sources: relevantGoals.map(g => g.source),
      correlationId: req.correlationId,
    })

    return res.status(200).json({
      salesGoals: relevantGoals.map(g => ({
        goal: g.goal.toString(),
        goalType: g.goalType || 'AMOUNT',
        period: g.period,
        currentSales: g.currentSales.toString(),
        staffId: g.staffId,
        source: g.source, // 'venue' | 'organization'
      })),
    })
  } catch (error) {
    logger.error(`❌ [TPV SALES GOALS] Error getting sales goals`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

// ==========================================
// SERIALIZED INVENTORY - Barcode-scanned items
// For SIMs, jewelry, electronics, etc.
// ==========================================

/**
 * GET /tpv/v1/serialized-inventory/categories
 * Get all item categories with stock counts.
 */
router.get(
  '/serialized-inventory/categories',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = (req as any).authContext

      logger.info(`📦 [SERIALIZED INV] Getting categories`, {
        venueId,
        correlationId: req.correlationId,
      })

      const categoriesWithStock = await serializedInventoryService.getStockByCategory(venueId)

      // Transform to format expected by TPV Android
      const data = categoriesWithStock.map(item => ({
        id: item.category.id,
        name: item.category.name,
        description: item.category.description,
        suggestedPrice: item.category.suggestedPrice?.toString() ?? null,
        availableCount: item.available,
      }))

      logger.info(`📦 [SERIALIZED INV] Found ${data.length} categories`, {
        venueId,
        correlationId: req.correlationId,
      })

      return res.status(200).json({ success: true, data })
    } catch (error) {
      logger.error(`❌ [SERIALIZED INV] Error getting categories`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

/**
 * POST /tpv/serialized-inventory/categories
 * Create a new category from TPV.
 */
router.post(
  '/serialized-inventory/categories',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = (req as any).authContext
      const { name, description, suggestedPrice } = req.body

      if (!name || typeof name !== 'string' || name.trim().length === 0) {
        throw new AppError('name is required', 400)
      }

      logger.info(`📦 [SERIALIZED INV] Creating category`, {
        venueId,
        name,
        correlationId: req.correlationId,
      })

      const category = await serializedInventoryService.createCategory({
        venueId,
        name: name.trim(),
        description: description?.trim(),
        suggestedPrice: suggestedPrice ? parseFloat(suggestedPrice) : undefined,
      })

      logger.info(`✅ [SERIALIZED INV] Category created`, {
        venueId,
        categoryId: category.id,
        name: category.name,
        correlationId: req.correlationId,
      })

      return res.status(201).json({
        success: true,
        data: {
          id: category.id,
          name: category.name,
          description: category.description,
          suggestedPrice: category.suggestedPrice?.toString() ?? null,
        },
      })
    } catch (error) {
      logger.error(`❌ [SERIALIZED INV] Error creating category`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

/**
 * POST /tpv/v1/serialized-inventory/scan
 * Scan a barcode and get item status.
 */
router.post('/serialized-inventory/scan', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, userId } = (req as any).authContext
    const { serialNumber } = req.body

    if (!serialNumber || typeof serialNumber !== 'string') {
      throw new AppError('serialNumber is required', 400)
    }

    logger.info(`🔍 [SERIALIZED INV] Scanning barcode`, {
      venueId,
      serialNumber,
      correlationId: req.correlationId,
    })

    const result = await serializedInventoryService.scan(venueId, serialNumber)

    // Plan §1.5 — SIM custody precheck at scan time. Surfaces SIM_NOT_ACCEPTED
    // to the promoter BEFORE they try to sell, so the ViewModel can deep-link
    // to "Mis SIMs". Non-blocking in OFF mode, throws 400 in ENFORCE mode.
    if (result.found && result.item && userId) {
      const appVersionHeader = req.header('x-app-version-code')
      const appVersionCode = appVersionHeader ? parseInt(appVersionHeader, 10) : undefined
      await serializedInventoryService.ensureSellable(venueId, serialNumber, {
        staffId: userId,
        appVersionCode,
      })
    }

    logger.info(`✅ [SERIALIZED INV] Scan result: ${result.status}`, {
      venueId,
      serialNumber,
      found: result.found,
      status: result.status,
      correlationId: req.correlationId,
    })

    return res.status(200).json(result)
  } catch (error) {
    // Surface SIM_NOT_ACCEPTED as structured error so TPV can deep-link to Mis SIMs.
    if (error && typeof error === 'object' && 'code' in error && (error as any).code === 'SIM_NOT_ACCEPTED') {
      const e = error as any
      return res.status(e.httpStatus ?? 400).json({ error: e.code, message: e.message })
    }
    // Un rechazo esperado (un artículo dañado) es parte del trabajo, no una falla: va como aviso, igual que al vender.
    logger.log(error instanceof AppError && error.statusCode < 500 ? 'warn' : 'error', `❌ [SERIALIZED INV] Error scanning`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

/**
 * POST /tpv/v1/serialized-inventory/register-batch
 * Register multiple items in batch (bulk registration by manager).
 * Items are registered at org-level (shared across all venues) when
 * the venue belongs to an organization. Falls back to venue-level
 * registration if the venue has no organization.
 * Requires serialized-inventory:create permission.
 */
router.post(
  '/serialized-inventory/register-batch',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('serialized-inventory:create'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // userId from authContext IS the staffId (authenticated staff member)
      const { venueId, userId: staffId, role: scannerRole } = (req as any).authContext
      const { categoryId, serialNumbers } = req.body

      if (!categoryId || typeof categoryId !== 'string') {
        throw new AppError('categoryId is required', 400)
      }

      if (!Array.isArray(serialNumbers) || serialNumbers.length === 0) {
        throw new AppError('serialNumbers array is required and cannot be empty', 400)
      }

      // Check if venue belongs to an org → register at org-level for all venues
      const venue = await prisma.venue.findUnique({
        where: { id: venueId },
        select: { organizationId: true },
      })

      const isOrgLevel = !!venue?.organizationId

      // Approval mode (org en ENFORCE): el alta NO crea inventario vendible; crea
      // una solicitud que el OWNER aprueba. Respuesta retrocompatible: las TPVs
      // viejas leen { created: 0, duplicates, assignedToYou: 0 } y NO añaden stock.
      if (isOrgLevel && (await simRegistrationService.isApprovalModeEnabled(venue!.organizationId!))) {
        const reqResult = await simRegistrationService.createRequest({
          organizationId: venue!.organizationId!,
          requestedByStaffId: staffId,
          registeredFromVenueId: venueId,
          proposedCategoryId: categoryId,
          serialNumbers,
        })
        logger.info(`📦 [SERIALIZED INV] Approval request created`, {
          venueId,
          organizationId: venue!.organizationId,
          requestId: reqResult.requestId,
          submitted: reqResult.submitted,
          duplicates: reqResult.duplicates.length,
          invalid: reqResult.invalid.length,
          correlationId: req.correlationId,
        })
        return res.status(200).json({
          success: true,
          data: {
            created: 0,
            duplicates: reqResult.duplicates,
            assignedToYou: 0,
            mode: 'approval',
            requestId: reqResult.requestId,
            submitted: reqResult.submitted,
            invalid: reqResult.invalid,
          },
        })
      }

      logger.info(`📦 [SERIALIZED INV] Batch registration (${isOrgLevel ? 'org-level' : 'venue-level'})`, {
        venueId,
        staffId,
        categoryId,
        count: serialNumbers.length,
        organizationId: venue?.organizationId || null,
        correlationId: req.correlationId,
      })

      const result = isOrgLevel
        ? await serializedInventoryService.registerBatchOrg({
            organizationId: venue!.organizationId!,
            categoryId,
            serialNumbers,
            createdBy: staffId,
            registeredFromVenueId: venueId,
            scannerRole,
          })
        : await serializedInventoryService.registerBatch({
            venueId,
            categoryId,
            serialNumbers,
            createdBy: staffId,
            scannerRole,
          })

      logger.info(`✅ [SERIALIZED INV] Batch complete: ${result.created} created, ${result.duplicates.length} duplicates`, {
        venueId,
        created: result.created,
        duplicatesCount: result.duplicates.length,
        correlationId: req.correlationId,
      })

      return res.status(200).json({ success: true, data: result })
    } catch (error) {
      logger.error(`❌ [SERIALIZED INV] Error in batch registration`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

/**
 * GET /tpv/v1/cash-out/my-saldo
 * The current promoter's OWN available cash-out balance + whether today is an
 * active withdrawal day. Self-scoped to the authenticated promoter (authContext).
 * Gated by SERIALIZED_INVENTORY (module, inside the service) + cash-out:view_own.
 */
router.get(
  '/cash-out/my-saldo',
  authenticateTokenMiddleware,
  checkPermission('cash-out:view_own'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId, userId: staffId } = (req as any).authContext
      const result = await getPromoterCashOut(venueId, staffId)
      res.json({ data: result })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /tpv/v1/cash-out/withdraw
 * The current promoter requests a withdrawal ("Retirar") of their full available
 * balance. Self-scoped; only allowed on a configured active day. Returns the
 * created withdrawal (folio + net amount, pesos 1:1).
 * Gated by SERIALIZED_INVENTORY (module) + cash-out:withdraw (active-day enforced).
 */
router.post(
  '/cash-out/withdraw',
  authenticateTokenMiddleware,
  checkPermission('cash-out:withdraw'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId, userId: staffId } = (req as any).authContext
      const result = await withdrawAsPromoter(venueId, staffId)
      res.status(201).json({
        data: { ...result, grossAmount: result.grossAmount.toString(), netAmount: result.netAmount.toString() },
      })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /tpv/v1/serialized-inventory/my-sales
 * Sales history of serialized inventory items for the current staff member.
 * Requires serialized-inventory:sell permission.
 */
router.get(
  '/serialized-inventory/my-sales',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('serialized-inventory:sell'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId, userId: staffId } = (req as any).authContext

      // Parse query params
      // D19: the month is the VENUE's calendar month. The process clock (UTC in production) moved both the default month and
      // its bounds 6 h in Mexico City: the month ran from 18:00 of the previous month's last day to 18:00 of its own.
      const timezone = zonaValida(await getVenueTimezone(venueId))
      const monthParam = (req.query.month as string) || venueMonthKey(new Date(), timezone)
      const limit = Math.min(Math.max(parseInt(req.query.limit as string) || 100, 1), 500)
      const offset = Math.max(parseInt(req.query.offset as string) || 0, 0)

      // Validate month format YYYY-MM
      if (!/^\d{4}-\d{2}$/.test(monthParam)) {
        throw new AppError('month must be in YYYY-MM format', 400)
      }

      const [year, month] = monthParam.split('-').map(Number)
      const monthMidnight = (m: number) =>
        fromZonedTime(`${new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 10)}T00:00:00.000`, timezone)
      const startOfMonth = monthMidnight(month - 1)
      const endOfMonth = monthMidnight(month) // first day of next month

      logger.info(`📊 [SERIALIZED INV] My sales query`, {
        venueId,
        staffId,
        month: monthParam,
        limit,
        offset,
        correlationId: req.correlationId,
      })

      // Query orders created by this staff member with SN prefix
      // Only PAID orders — PENDING would include abandoned/cancelled sales (e.g. payment failures)
      // Also exclude CANCELLED orders explicitly (belt-and-suspenders)
      const whereClause = {
        venueId,
        createdById: staffId,
        orderNumber: { startsWith: 'SN' },
        paymentStatus: PaymentStatus.PAID,
        status: { not: 'CANCELLED' as const },
        createdAt: { gte: startOfMonth, lt: endOfMonth },
      }

      const [orders, totalCount, totalAmountResult] = await Promise.all([
        prisma.order.findMany({
          where: whereClause,
          include: {
            items: true,
            // Include payments + their sale verification to surface back-office review status
            // (PlayTelecom / Walmart documentation flow). Each order typically has one payment,
            // but if multiple exist we use the most recent verified one.
            payments: {
              include: {
                saleVerification: {
                  select: {
                    id: true,
                    status: true,
                    reviewedAt: true,
                    reviewNotes: true,
                    rejectionReasons: true,
                    photos: true,
                  },
                },
              },
              orderBy: { createdAt: 'desc' },
            },
          },
          // `id` is the TIEBREAK — the TPV "mis ventas" list is paged, and prod has 619 orders sharing a
          // `createdAt` with another (groups up to 25), so a non-unique sort key can hide a promoter's
          // own sale from them. Same defect as the sales export (Asana 1217127206664238).
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: limit,
          skip: offset,
        }),
        prisma.order.count({ where: whereClause }),
        prisma.order.aggregate({
          where: whereClause,
          _sum: { total: true },
        }),
      ])

      const totalAmount = totalAmountResult._sum?.total ? parseFloat(totalAmountResult._sum.total.toString()) : 0

      // Map to response format
      // Note: Prisma enum is PAID but TPV client expects COMPLETED
      const sales = orders.map(order => {
        const firstItem = order.items[0]
        const price = parseFloat(order.total.toString())

        // Pick the payment (and its verification) from the most recent payment that has one.
        // payments is already ordered by createdAt desc.
        const paymentWithVerification = order.payments.find(p => p.saleVerification != null) ?? null
        const verification = paymentWithVerification?.saleVerification ?? null

        return {
          id: order.id,
          orderNumber: order.orderNumber,
          serialNumber: firstItem?.productSku || null,
          categoryName: firstItem?.categoryName || firstItem?.productName || null,
          price,
          date: order.createdAt.toISOString(),
          paymentStatus: order.paymentStatus === PaymentStatus.PAID ? 'COMPLETED' : order.paymentStatus,
          isGift: price === 0,
          // Back-office review status (nullable for backwards compat with old TPV clients)
          // paymentId is required by the TPV correction flow to re-upload proof-of-sale photos.
          paymentId: paymentWithVerification?.id ?? null,
          verificationId: verification?.id ?? null,
          verificationStatus: verification?.status ?? null,
          reviewedAt: verification?.reviewedAt ? verification.reviewedAt.toISOString() : null,
          reviewNotes: verification?.reviewNotes ?? null,
          rejectionReasons: verification?.rejectionReasons ?? null,
          hasPhotos: (verification?.photos?.length ?? 0) > 0,
        }
      })

      logger.info(`✅ [SERIALIZED INV] My sales returned ${sales.length} of ${totalCount}`, {
        venueId,
        staffId,
        month: monthParam,
        totalSales: totalCount,
        totalAmount,
        correlationId: req.correlationId,
      })

      return res.status(200).json({
        success: true,
        data: {
          month: monthParam,
          totalSales: totalCount,
          totalAmount,
          sales,
        },
      })
    } catch (error) {
      logger.error(`❌ [SERIALIZED INV] Error fetching my sales`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

/**
 * GET /tpv/v1/serialized-inventory/sales-to-review
 * Cross-month feed of THIS promoter's sales that still need attention:
 * back-office REJECTED (FAILED → must re-upload docs) or still under review
 * (PENDING / PROCESSING). Powers the pinned "Por revisar" section at the top of
 * "Mis Ventas" so promoters don't miss rejected sales among many correct ones
 * (field finding 2026-06: with many correct sales they get complacent and skip
 * the unapproved ones). Same SaleItem shape as /my-sales, but NOT month-scoped.
 * Always scoped by venueId (tenant isolation). Requires serialized-inventory:sell.
 */
router.get(
  '/serialized-inventory/sales-to-review',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('serialized-inventory:sell'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId, userId: staffId } = (req as any).authContext

      // Statuses the promoter should still look at. COMPLETED / SKIPPED are done.
      const REVIEW_STATUSES = ['PENDING', 'PROCESSING', 'FAILED'] as const

      const whereClause = {
        venueId,
        createdById: staffId,
        orderNumber: { startsWith: 'SN' },
        paymentStatus: PaymentStatus.PAID,
        status: { not: 'CANCELLED' as const },
        // Only orders whose proof-of-sale review is still pending or was rejected.
        payments: { some: { saleVerification: { is: { status: { in: [...REVIEW_STATUSES] } } } } },
      }

      const orders = await prisma.order.findMany({
        where: whereClause,
        include: {
          items: true,
          payments: {
            include: {
              saleVerification: {
                select: {
                  id: true,
                  status: true,
                  reviewedAt: true,
                  reviewNotes: true,
                  rejectionReasons: true,
                  photos: true,
                },
              },
            },
            orderBy: { createdAt: 'desc' },
          },
        },
        // Oldest first → the most overdue review floats to the top of the section.
        orderBy: { createdAt: 'asc' },
        take: 200, // hard cap (1GB RAM target); a promoter should never have this many open.
      })

      const sales = orders
        .map(order => {
          const firstItem = order.items[0]
          const price = parseFloat(order.total.toString())

          // Prefer the payment whose verification is actually in a review state; an order
          // could in theory carry multiple payments/verifications.
          const paymentWithReview =
            order.payments.find(
              p => p.saleVerification != null && (REVIEW_STATUSES as readonly string[]).includes(p.saleVerification.status),
            ) ??
            order.payments.find(p => p.saleVerification != null) ??
            null
          const verification = paymentWithReview?.saleVerification ?? null

          return {
            id: order.id,
            orderNumber: order.orderNumber,
            serialNumber: firstItem?.productSku || null,
            categoryName: firstItem?.categoryName || firstItem?.productName || null,
            price,
            date: order.createdAt.toISOString(),
            paymentStatus: order.paymentStatus === PaymentStatus.PAID ? 'COMPLETED' : order.paymentStatus,
            isGift: price === 0,
            paymentId: paymentWithReview?.id ?? null,
            verificationId: verification?.id ?? null,
            verificationStatus: verification?.status ?? null,
            reviewedAt: verification?.reviewedAt ? verification.reviewedAt.toISOString() : null,
            reviewNotes: verification?.reviewNotes ?? null,
            rejectionReasons: verification?.rejectionReasons ?? null,
            hasPhotos: (verification?.photos?.length ?? 0) > 0,
          }
        })
        // Defensive: drop rows whose chosen verification isn't actually in review.
        .filter(s => s.verificationStatus != null && (REVIEW_STATUSES as readonly string[]).includes(s.verificationStatus))

      // FAILED (action required) first, then PENDING/PROCESSING. Stable sort keeps the
      // oldest-first ordering inside each group.
      const rank = (st: string | null) => (st === 'FAILED' ? 0 : 1)
      sales.sort((a, b) => rank(a.verificationStatus) - rank(b.verificationStatus))

      logger.info(`✅ [SERIALIZED INV] Sales-to-review returned ${sales.length}`, {
        venueId,
        staffId,
        correlationId: req.correlationId,
      })

      return res.status(200).json({
        success: true,
        data: {
          totalToReview: sales.length,
          sales,
        },
      })
    } catch (error) {
      logger.error(`❌ [SERIALIZED INV] Error fetching sales-to-review`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

/**
 * POST /tpv/v1/serialized-inventory/sell
 * Quick sell a serialized item (creates order + item in one shot).
 * Requires serialized-inventory:sell permission.
 */
router.post(
  '/serialized-inventory/sell',
  authenticateTokenMiddleware,
  checkPermission('serialized-inventory:sell'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // userId from authContext IS the staffId (authenticated staff member)
      const { venueId, userId: staffId } = (req as any).authContext
      const { serialNumber, categoryId, price, paymentMethodId, notes, terminalId, isPortabilidad } = req.body

      if (!serialNumber || typeof serialNumber !== 'string') {
        throw new AppError('serialNumber is required', 400)
      }

      if (typeof price !== 'number' || price < 0) {
        throw new AppError('price must be a non-negative number', 400)
      }

      logger.info(`💵 [SERIALIZED INV] Quick sell`, {
        venueId,
        staffId,
        serialNumber,
        price,
        correlationId: req.correlationId,
      })

      const result = await orderTpvService.sellSerializedItem(
        venueId,
        { serialNumber, categoryId, price, paymentMethodId, notes, terminalId, isPortabilidad },
        staffId,
      )

      logger.info(`✅ [SERIALIZED INV] Order created: ${result.orderNumber}`, {
        venueId,
        orderId: result.id,
        orderNumber: result.orderNumber,
        correlationId: req.correlationId,
      })

      return res.status(201).json(result)
    } catch (error) {
      // Expected 4xx rejections (e.g. "ya fue vendido" re-submits of an already-completed
      // sale) are user-flow noise, not incidents — log as warn so error dashboards only
      // surface real failures. The global error handler still records the AppError.
      const isOperational = error instanceof AppError && error.statusCode < 500
      const logQuickSellError = isOperational ? logger.warn.bind(logger) : logger.error.bind(logger)
      logQuickSellError(`❌ [SERIALIZED INV] Error in quick sell`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

/**
 * POST /tpv/v1/superadmin/modules/toggle
 * SUPERADMIN-only: toggle a module ON/OFF for the current venue directly from TPV SuperAdmin screen.
 * Body: { moduleCode: string, enabled: boolean }
 */
router.post('/superadmin/modules/toggle', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authContext = (req as any).authContext
    const { venueId, userId: staffId, role } = authContext

    // SUPERADMIN sólo si LO ES en la base (Codex ronda 3).
    if (!(await esSuperadminDeLaSesion({ userId: staffId, role }))) {
      throw new AppError('Solo SUPERADMIN puede cambiar módulos desde TPV', 403)
    }

    const { moduleCode, enabled } = req.body

    if (!moduleCode || typeof moduleCode !== 'string') {
      throw new AppError('moduleCode is required', 400)
    }

    if (typeof enabled !== 'boolean') {
      throw new AppError('enabled must be a boolean', 400)
    }

    const moduleRecord = await prisma.module.findUnique({
      where: { code: moduleCode },
      select: { id: true, code: true },
    })

    if (!moduleRecord) {
      throw new AppError(`Módulo no encontrado: ${moduleCode}`, 404)
    }
    // SUPERADMIN desde TPV puede alternar VenueModule libremente.
    // El override per-venue tiene precedencia sobre Organization y sobre Module.active global.

    // Default preset per module so the UI actually transforms on toggle.
    // Without a preset, enableModule falls back to Module.defaultConfig, which
    // may leave simplifiedOrderFlow=false and the UI looks unchanged.
    const defaultPresetByModule: Record<string, string | undefined> = {
      SERIALIZED_INVENTORY: 'telecom',
    }
    const preset = req.body.preset || defaultPresetByModule[moduleCode]

    logger.info(`🎛️ [TPV SUPERADMIN] Toggle module ${moduleCode} = ${enabled}${preset ? ` (preset=${preset})` : ''}`, {
      venueId,
      staffId,
      correlationId: req.correlationId,
    })

    const venueModule = enabled
      ? await moduleService.enableModule(venueId, moduleCode as any, staffId, undefined, preset)
      : await moduleService.disableModule(venueId, moduleCode as any)

    if (!enabled && !venueModule) {
      throw new AppError(`Módulo ${moduleCode} no estaba habilitado para esta sucursal`, 404)
    }

    return res.status(200).json({
      success: true,
      message: `Módulo ${moduleCode} ${enabled ? 'habilitado' : 'deshabilitado'}`,
      venueModule,
    })
  } catch (error) {
    logger.error(`❌ [TPV SUPERADMIN] Error toggling module`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

/**
 * POST /tpv/v1/orders/:orderId/serialized-item
 * Add a serialized item to an existing order (mixed cart support).
 * Requires orders:update permission.
 */
router.post(
  '/orders/:orderId/serialized-item',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // userId from authContext IS the staffId (authenticated staff member)
      const { venueId, userId: staffId } = (req as any).authContext
      const { orderId } = req.params
      const { serialNumber, categoryId, price, notes, expectedVersion } = req.body

      if (!serialNumber || typeof serialNumber !== 'string') {
        throw new AppError('serialNumber is required', 400)
      }

      if (typeof price !== 'number' || price < 0) {
        throw new AppError('price must be a non-negative number', 400)
      }

      if (typeof expectedVersion !== 'number') {
        throw new AppError('expectedVersion is required', 400)
      }

      logger.info(`📦 [SERIALIZED INV] Adding to order`, {
        venueId,
        staffId,
        orderId,
        serialNumber,
        price,
        correlationId: req.correlationId,
      })

      const result = await orderTpvService.addSerializedItemToOrder(
        venueId,
        orderId,
        { serialNumber, categoryId, price, notes },
        expectedVersion,
        staffId,
      )

      logger.info(`✅ [SERIALIZED INV] Added to order: ${result.orderNumber}`, {
        venueId,
        orderId: result.id,
        orderNumber: result.orderNumber,
        newTotal: result.total,
        correlationId: req.correlationId,
      })

      return res.status(200).json(result)
    } catch (error) {
      logger.error(`❌ [SERIALIZED INV] Error adding to order`, {
        correlationId: req.correlationId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
      next(error)
    }
  },
)

// ==============================================
// GEOLOCATION (Cell ID + WiFi to Coordinates)
// ==============================================

/**
 * POST /tpv/v1/geolocation/cell-towers
 * Convert cell tower + WiFi info to GPS coordinates using Google Geolocation API.
 * Used by PAX devices for indoor location (no GPS satellite visibility).
 *
 * Accuracy:
 * - Cell towers only: ~100-1000m
 * - Cell + WiFi: ~20-50m (MUCH BETTER!)
 *
 * @requires GOOGLE_GEOLOCATION_API_KEY env variable
 */
router.post('/geolocation/cell-towers', authenticateTokenMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { cellTowers, wifiAccessPoints } = req.body

    // Validate: need at least one of cell towers or WiFi APs
    const hasCellTowers = Array.isArray(cellTowers) && cellTowers.length > 0
    const hasWifiAPs = Array.isArray(wifiAccessPoints) && wifiAccessPoints.length > 0

    if (!hasCellTowers && !hasWifiAPs) {
      logger.error(`❌ [GEOLOCATION] Empty request - no cell towers or WiFi APs`, {
        correlationId: req.correlationId,
        rawBody: JSON.stringify(req.body),
        cellTowersType: typeof cellTowers,
        cellTowersIsArray: Array.isArray(cellTowers),
        cellTowersLength: cellTowers?.length,
        wifiAPsType: typeof wifiAccessPoints,
        wifiAPsIsArray: Array.isArray(wifiAccessPoints),
        wifiAPsLength: wifiAccessPoints?.length,
        userAgent: req.headers['user-agent'],
        appVersion: req.headers['x-app-version-code'],
      })
      throw new AppError('cellTowers or wifiAccessPoints array is required', 400)
    }

    logger.info(`📍 [GEOLOCATION] Network location request`, {
      cellTowersCount: cellTowers?.length || 0,
      wifiAPsCount: wifiAccessPoints?.length || 0,
      firstTower: cellTowers?.[0],
      allTowers: cellTowers?.map(
        (t: CellTowerInput) =>
          `${t.radioType} MCC=${t.mobileCountryCode} MNC=${t.mobileNetworkCode} LAC=${t.locationAreaCode} CID=${t.cellId}`,
      ),
      wifiAPs: wifiAccessPoints?.map((w: WifiInput) => `${w.macAddress} signal=${w.signalStrength} ch=${w.channel}`),
      correlationId: req.correlationId,
    })

    // Call geolocation providers (smart routing: WiFi → Google first, no WiFi → Unwired Labs first)
    const result = await getNetworkLocation(cellTowers || [], wifiAccessPoints || [])

    if (!result) {
      logger.warn(`📍 [GEOLOCATION] All providers failed — no location determined`, {
        cellTowersCount: cellTowers?.length || 0,
        wifiAPsCount: wifiAccessPoints?.length || 0,
        correlationId: req.correlationId,
      })
      throw new AppError('Could not determine location from network data', 404)
    }

    logger.info(`📍 [GEOLOCATION] ✅ Location determined via ${result.provider}`, {
      latitude: result.latitude,
      longitude: result.longitude,
      accuracy: `${result.accuracy}m`,
      provider: result.provider,
      correlationId: req.correlationId,
    })

    return res.status(200).json(result)
  } catch (error) {
    // A 404 here just means the providers couldn't resolve a location from the
    // supplied network data — an expected outcome, not a backend failure. Log it
    // as a warning so it doesn't trip error alerting. Anything else is a real error.
    const isExpectedNoLocation = error instanceof AppError && error.statusCode === 404
    const logLevel = isExpectedNoLocation ? 'warn' : 'error'
    const logPrefix = isExpectedNoLocation ? '⚠️' : '❌'
    logger[logLevel](`${logPrefix} [GEOLOCATION] Could not determine network location`, {
      correlationId: req.correlationId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    next(error)
  }
})

/**
 * POST /tpv/v1/geolocation/promoter-ping
 * Record ONE periodic location ping for a field promoter ("cambaceo").
 * Called hourly by the TPV during the venue-local work window.
 *
 * venueId + staffId come from the auth token (tenant isolation), NOT the body.
 * A null/failed capture is simply not sent by the TPV, so there is no partial write here.
 */
router.post(
  '/geolocation/promoter-ping',
  authenticateTokenMiddleware,
  validateRequest(recordPromoterPingSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, venueId, terminalSerialNumber } = (req as any).authContext
      const { latitude, longitude, accuracy, capturedAt, source } = req.body

      let terminalId: string | null = null
      let terminalTrackOverride: boolean | null = null
      if (terminalSerialNumber) {
        const terminal = await prisma.terminal.findFirst({
          where: {
            OR: [
              { serialNumber: { equals: terminalSerialNumber, mode: 'insensitive' } },
              { serialNumber: { equals: `AVQD-${terminalSerialNumber}`, mode: 'insensitive' } },
              { id: terminalSerialNumber },
            ],
          },
          select: { id: true, configOverrides: true },
        })
        terminalId = terminal?.id ?? null
        // Tri-state per-terminal override for the promoter-tracking gate below (absent = inherit venue flag).
        terminalTrackOverride =
          typeof (terminal?.configOverrides as any)?.trackPromoterLocation === 'boolean'
            ? (terminal!.configOverrides as any).trackPromoterLocation
            : null
      }

      const ping = await recordPromoterPing({
        venueId,
        staffId: userId,
        latitude,
        longitude,
        accuracy: accuracy ?? null,
        capturedAt: capturedAt ? new Date(capturedAt) : new Date(),
        source: source ?? 'PERIODIC',
        terminalId,
        terminalTrackOverride,
      })

      res.status(201).json({ success: true, data: { id: ping.id } })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * Maximum acceptable accuracy in meters.
 * Locations with accuracy worse than this are rejected as unreliable.
 * - GPS: 5-20m, Cell + WiFi: 20-50m, Cell only: 100-1000m
 * - IP-based fallback: 2,000,000+ meters (GARBAGE — must reject!)
 */
const MAX_ACCURACY_METERS = 1000

type CellTowerInput = {
  radioType: string
  mobileCountryCode: number
  mobileNetworkCode: number
  locationAreaCode: number
  cellId: number
  signalStrength?: number // dBm — helps triangulation accuracy
}

type WifiInput = {
  macAddress: string
  signalStrength: number
  channel: number
}

type GeoResult = { latitude: number; longitude: number; accuracy: number; provider: string }

/**
 * Smart provider routing based on WiFi availability:
 * - WITH WiFi  → Google first (best WiFi DB) → Unwired Labs
 * - WITHOUT WiFi → Unwired Labs first (204M cell towers) → Google
 *
 * Returns the first successful result with accuracy <= 1000m.
 */
async function getNetworkLocation(cellTowers: CellTowerInput[], wifiAccessPoints: WifiInput[]): Promise<GeoResult | null> {
  const hasWifi = wifiAccessPoints.length > 0

  if (hasWifi) {
    // WiFi available → Google has the best WiFi database (billions of Android phones)
    logger.info(`📍 [GEOLOCATION] WiFi detected (${wifiAccessPoints.length} APs) → trying Google first`)
    const googleResult = await getLocationFromGoogle(cellTowers, wifiAccessPoints)
    if (googleResult) return googleResult

    // Fallback to Unwired Labs
    const unwiredResult = await getLocationFromUnwiredLabs(cellTowers, wifiAccessPoints)
    if (unwiredResult) return unwiredResult
  } else {
    // No WiFi → Unwired Labs first (204M cell towers, best cell-only coverage)
    logger.info(`📍 [GEOLOCATION] No WiFi → trying Unwired Labs first`)
    const unwiredResult = await getLocationFromUnwiredLabs(cellTowers, wifiAccessPoints)
    if (unwiredResult) return unwiredResult

    // Fallback to Google (with considerIp: false)
    const googleResult = await getLocationFromGoogle(cellTowers, wifiAccessPoints)
    if (googleResult) return googleResult
  }

  logger.warn('📍 [GEOLOCATION] All providers failed to determine location')
  return null
}

/**
 * Unwired Labs LocationAPI — cell tower geolocation provider.
 * 204M cell towers globally (5x more than OpenCellID).
 * No IP fallback by default — returns error instead of garbage data.
 * https://unwiredlabs.com/
 */
async function getLocationFromUnwiredLabs(cellTowers: CellTowerInput[], wifiAccessPoints: WifiInput[]): Promise<GeoResult | null> {
  const token = process.env.UNWIRED_LABS_API_TOKEN

  if (!token) {
    logger.warn('📍 [GEOLOCATION] UNWIRED_LABS_API_TOKEN not configured, skipping Unwired Labs')
    return null
  }

  try {
    // Determine radio type from first cell tower
    const radioType = cellTowers[0]?.radioType || 'lte'

    const requestBody: Record<string, unknown> = {
      token,
      radio: radioType,
      mcc: cellTowers[0]?.mobileCountryCode,
      mnc: cellTowers[0]?.mobileNetworkCode,
      // ipf: 0 = no IP fallback, lacf: 1 = allow LAC-level fallback (area-level, ~few km)
      fallbacks: { ipf: 0, lacf: 1 },
    }

    // Add cell towers
    if (cellTowers.length > 0) {
      requestBody.cells = cellTowers.map(tower => ({
        lac: tower.locationAreaCode,
        cid: tower.cellId,
        radio: tower.radioType,
        ...(tower.signalStrength != null && { signal: tower.signalStrength }),
      }))
    }

    // Add WiFi access points
    if (wifiAccessPoints.length > 0) {
      requestBody.wifi = wifiAccessPoints.map(wifi => ({
        bssid: wifi.macAddress,
        signal: wifi.signalStrength,
        channel: wifi.channel,
      }))
    }

    const response = await fetch('https://us1.unwiredlabs.com/v2/process', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    })

    const data = (await response.json()) as {
      status: string
      lat?: number
      lon?: number
      accuracy?: number
      balance?: number
      fallback?: string
    }

    if (data.status !== 'ok' || data.lat == null || data.lon == null) {
      logger.warn(`📍 [GEOLOCATION] Unwired Labs: no result`, { status: data.status, balance: data.balance })
      return null
    }

    const accuracy = data.accuracy || 9999

    // Reject locations with poor accuracy
    if (accuracy > MAX_ACCURACY_METERS) {
      logger.warn(`📍 [GEOLOCATION] Unwired Labs: rejected poor accuracy ${accuracy}m`, {
        lat: data.lat,
        lon: data.lon,
        accuracy,
        fallback: data.fallback,
      })
      return null
    }

    logger.info(`📍 [GEOLOCATION] Unwired Labs: success`, {
      lat: data.lat,
      lon: data.lon,
      accuracy: `${accuracy}m`,
      fallback: data.fallback || 'none',
      balance: data.balance,
    })

    return { latitude: data.lat, longitude: data.lon, accuracy, provider: 'unwired-labs' }
  } catch (error) {
    logger.error(`📍 [GEOLOCATION] Unwired Labs: failed`, {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return null
  }
}

/**
 * Google Geolocation API — fallback provider.
 * considerIp: false prevents using the SERVER's IP (Oregon) as location fallback.
 * https://developers.google.com/maps/documentation/geolocation/overview
 */
async function getLocationFromGoogle(cellTowers: CellTowerInput[], wifiAccessPoints: WifiInput[]): Promise<GeoResult | null> {
  const apiKey = process.env.GOOGLE_GEOLOCATION_API_KEY

  if (!apiKey) {
    logger.warn('📍 [GEOLOCATION] GOOGLE_GEOLOCATION_API_KEY not configured, skipping Google')
    return null
  }

  try {
    const requestBody: Record<string, unknown> = {
      considerIp: false,
    }

    if (cellTowers.length > 0) {
      requestBody.cellTowers = cellTowers.map(tower => ({
        cellId: tower.cellId,
        locationAreaCode: tower.locationAreaCode,
        mobileCountryCode: tower.mobileCountryCode,
        mobileNetworkCode: tower.mobileNetworkCode,
        radioType: tower.radioType,
        ...(tower.signalStrength != null && { signalStrength: tower.signalStrength }),
      }))
    }

    if (wifiAccessPoints.length > 0) {
      requestBody.wifiAccessPoints = wifiAccessPoints.map(wifi => ({
        macAddress: wifi.macAddress,
        signalStrength: wifi.signalStrength,
        channel: wifi.channel,
      }))
    }

    const response = await fetch(`https://www.googleapis.com/geolocation/v1/geolocate?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody),
    })

    if (!response.ok) {
      const errorBody = await response.text()
      logger.warn(`📍 [GEOLOCATION] Google: API error ${response.status}`, { errorBody })
      return null
    }

    const data = (await response.json()) as {
      location: { lat: number; lng: number }
      accuracy: number
    }

    if (data.accuracy > MAX_ACCURACY_METERS) {
      logger.warn(`📍 [GEOLOCATION] Google: rejected poor accuracy ${data.accuracy}m`, {
        lat: data.location.lat,
        lng: data.location.lng,
        accuracy: data.accuracy,
      })
      return null
    }

    logger.info(`📍 [GEOLOCATION] Google: success`, {
      lat: data.location.lat,
      lng: data.location.lng,
      accuracy: `${data.accuracy}m`,
    })

    return {
      latitude: data.location.lat,
      longitude: data.location.lng,
      accuracy: data.accuracy,
      provider: 'google',
    }
  } catch (error) {
    logger.error(`📍 [GEOLOCATION] Google: failed`, {
      error: error instanceof Error ? error.message : 'Unknown error',
    })
    return null
  }
}

// ==========================================
// TPV MESSAGES - Pending messages & acknowledgment
// ==========================================

/**
 * @openapi
 * /api/v1/tpv/messages/history:
 *   get:
 *     tags: [TPV Messages]
 *     summary: Get message history for this terminal
 *     description: Returns all messages delivered to this terminal with delivery status. Used for inbox UI.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 50 }
 *       - in: query
 *         name: offset
 *         schema: { type: integer, default: 0 }
 *     responses:
 *       200: { description: Paginated message history with delivery statuses }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/messages/history', authenticateTokenMiddleware, tpvMessageController.getMessageHistory)

/**
 * @openapi
 * /api/v1/tpv/messages/pending:
 *   get:
 *     tags: [TPV Messages]
 *     summary: Get pending messages for this terminal
 *     description: Returns undelivered/unacknowledged messages. Used for offline recovery.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: List of pending messages }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/messages/pending', authenticateTokenMiddleware, tpvMessageController.getPendingMessages)

/**
 * @openapi
 * /api/v1/tpv/messages/{messageId}/acknowledge:
 *   post:
 *     tags: [TPV Messages]
 *     summary: Acknowledge a message
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               staffId: { type: string }
 *     responses:
 *       200: { description: Message acknowledged }
 *       404: { description: Delivery not found }
 */
router.post('/messages/:messageId/acknowledge', authenticateTokenMiddleware, tpvMessageController.acknowledgeMessage)

/**
 * @openapi
 * /api/v1/tpv/messages/{messageId}/dismiss:
 *   post:
 *     tags: [TPV Messages]
 *     summary: Dismiss a message
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Message dismissed }
 *       404: { description: Delivery not found }
 */
router.post('/messages/:messageId/dismiss', authenticateTokenMiddleware, tpvMessageController.dismissMessage)

/**
 * @openapi
 * /api/v1/tpv/messages/{messageId}/respond:
 *   post:
 *     tags: [TPV Messages]
 *     summary: Submit a survey response
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [selectedOptions]
 *             properties:
 *               selectedOptions: { type: array, items: { type: string } }
 *               staffId: { type: string }
 *               staffName: { type: string }
 *     responses:
 *       200: { description: Survey response submitted }
 *       404: { description: Message not found }
 */
router.post('/messages/:messageId/respond', authenticateTokenMiddleware, tpvMessageController.respondToMessage)

// ==========================================
// TPV TRAINING / LMS - Training modules & progress
// ==========================================

/**
 * @openapi
 * /api/v1/tpv/trainings:
 *   get:
 *     tags: [TPV Training]
 *     summary: List available trainings (auto-filtered by org modules)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: List of available training modules }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/trainings', authenticateTokenMiddleware, trainingController.getTrainings)

/**
 * @openapi
 * /api/v1/tpv/trainings/progress:
 *   get:
 *     tags: [TPV Training]
 *     summary: Get all progress for current staff member
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: staffId
 *         schema: { type: string }
 *     responses:
 *       200: { description: Staff training progress }
 */
router.get(
  '/trainings/progress',
  authenticateTokenMiddleware,
  validateRequest(getStaffProgressQuerySchema),
  trainingController.getStaffProgress,
)

/**
 * @openapi
 * /api/v1/tpv/trainings/{trainingId}:
 *   get:
 *     tags: [TPV Training]
 *     summary: Get training detail with steps and quiz
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: trainingId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Training detail with steps and quiz }
 *       404: { description: Training not found }
 */
router.get(
  '/trainings/:trainingId',
  authenticateTokenMiddleware,
  validateRequest(trainingIdParamSchema),
  trainingController.getTrainingDetail,
)

/**
 * @openapi
 * /api/v1/tpv/trainings/{trainingId}/progress:
 *   post:
 *     tags: [TPV Training]
 *     summary: Update training progress for staff member
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: trainingId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               staffId: { type: string }
 *               lastStepViewed: { type: integer }
 *               isCompleted: { type: boolean }
 *               quizScore: { type: integer }
 *               quizTotal: { type: integer }
 *               quizPassed: { type: boolean }
 *     responses:
 *       200: { description: Progress updated }
 *       404: { description: Training not found }
 */
router.post(
  '/trainings/:trainingId/progress',
  authenticateTokenMiddleware,
  validateRequest(updateProgressSchema),
  trainingController.updateProgress,
)

// ==========================================
// SIM CUSTODY (plan §1.4)
// /tpv/sim-custody/my-sims   GET   WAITER
// /tpv/sim-custody/accept    POST  WAITER (bulk + idempotent)
// /tpv/sim-custody/reject    POST  WAITER (single)
// ==========================================
const simCustodyActorKey = (req: any) => req.authContext?.userId ?? req.ip
const simCustodyBulkLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: simCustodyActorKey,
  message: { error: 'RATE_LIMIT', message: 'Demasiadas solicitudes. Intenta de nuevo en un minuto.' },
})
const simCustodySingleLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: simCustodyActorKey,
  message: { error: 'RATE_LIMIT', message: 'Demasiadas solicitudes. Intenta de nuevo en un minuto.' },
})

// /my-sims is personal info (like /my-sales): any authenticated staff can
// check their own custody inbox. Service filters by `assignedPromoterId ===
// currentStaffId`, so a staff with no SIMs just sees an empty list — no 403.
// Gating by role was too strict because PlayTelecom creates promoters with
// heterogeneous roles (WAITER or MANAGER depending on venue setup).
router.get('/sim-custody/my-sims', authenticateTokenMiddleware, requireSerializedInventoryVenue, simCustodySingleLimiter, listMySims)

router.post(
  '/sim-custody/accept',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  simCustodyBulkLimiter,
  simCustodyIdempotency({ required: true }),
  checkPermission('tpv-sim-custody:accept'),
  acceptSims,
)

router.post(
  '/sim-custody/reject',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  simCustodySingleLimiter,
  simCustodyIdempotency({ required: false }),
  checkPermission('tpv-sim-custody:reject'),
  rejectSim,
)

// ==========================================
// ANGELPAY VALIDATION REPORTS (Task 14, spec §4.6 / §8.2)
// Closes backend Phase 1 of the AngelPay multi-merchant migration.
// Both endpoints are terminal-authenticated via the standard JWT middleware
// (req.authContext.terminalSerialNumber). The report-validation endpoint
// mutates AngelPayUserAccount.lastValidatedAt / lastValidationErr /
// externalUserId; report-merchant-switch is audit-only (structured logs).
// ==========================================
router.post('/angelpay/report-validation', authenticateTokenMiddleware, angelpayValidationController.reportAngelPayValidation)

router.post('/angelpay/report-merchant-switch', authenticateTokenMiddleware, angelpayValidationController.reportAngelPayMerchantSwitch)

// Option B workaround: TPV reports merchants from AngelPaySDK.getUserMerchants()
// after successful auth. Backend upserts MerchantAccount rows with active=false
// (PENDING_REVIEW) for admin approval in the dashboard. See controller for full
// design notes and `upsertDiscoveredAngelPayMerchants` for upsert semantics.
router.post('/angelpay/report-discovered-merchants', authenticateTokenMiddleware, angelpayValidationController.reportDiscoveredMerchants)

// ==========================================
// REFERRAL PROGRAM — capture-only surface (superficie /tpv, 2026-07-27)
// Closes the TPV's last 3 calls into /dashboard (avoqado-tpv ReferralsApiService.kt:41,58,68).
// Deliberately narrow: only validate/capture/force-override are exposed here — config,
// summary, hall-of-fame, listing, and manual-void stay dashboard-only (a terminal mid-sale
// has no business reading program config or aggregate stats; a smaller surface is the point
// of the /tpv isolation). Controller re-exported VERBATIM from dashboard/referrals (see
// referrals.tpv.controller.ts) and same Zod schemas, so response shapes stay byte-identical
// for the client's ReferralValidateResponse/ReferralCaptureResponse.
//
// checkFeatureAccess('REFERRAL_PROGRAM') mirrors the dashboard's gate EXACTLY
// (dashboard.routes.ts:4074 — same feature code, same tier system). Permission strings mirror
// dashboard/referrals.routes.ts:94,104,114 exactly: validate/capture use 'referral:read';
// force-override carries the STRONGER 'referral:override-existing-customer' (MANAGER+) —
// that asymmetry is preserved on purpose, not an oversight.
//
// validateVenueAccess runs BEFORE checkFeatureAccess/checkPermission (same ordering as every
// other /tpv route added this plan) so a cross-tenant probe 403s on tenant ownership before
// either gate reveals anything about the venue's plan or the caller's role.
// ==========================================
router.post(
  '/venues/:venueId/referrals/validate',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('REFERRAL_PROGRAM'),
  checkPermission('referral:read'),
  validateRequest(ValidateReferralCodeSchema),
  referralsTpvController.validate,
)

router.post(
  '/venues/:venueId/referrals/capture',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('REFERRAL_PROGRAM'),
  checkPermission('referral:read'),
  validateRequest(CaptureReferralSchema),
  referralsTpvController.captureCode,
)

router.post(
  '/venues/:venueId/referrals/force-override',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkFeatureAccess('REFERRAL_PROGRAM'),
  checkPermission('referral:override-existing-customer'),
  validateRequest(ForceOverrideReferralSchema),
  referralsTpvController.forceOverride,
)

// ─────────────────────────────────────────────────────────────────────────────
// Kiosco — Fase 5: el reto de check-in
//
// El aparato pide un reto (QR), sondea si alguien lo resolvió, y como respaldo deja
// teclear el código de confirmación. Nunca recibe la identidad de quien hizo check-in:
// esta pantalla la ve la fila entera.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/kiosk/challenge', authenticateTokenMiddleware, kioskCheckInController.createChallenge)
router.get('/kiosk/challenge/:challengeId', authenticateTokenMiddleware, kioskCheckInController.getChallenge)
router.post('/kiosk/check-in-by-code', authenticateTokenMiddleware, kioskCheckInController.checkInByCode)

/**
 * @openapi
 * /api/v1/tpv/venues/{venueId}/wallet/scan:
 *   post:
 *     tags: [TPV]
 *     summary: Resuelve el QR de la tarjeta de un cliente
 *     description: >
 *       Devuelve el NOMBRE del cliente, su avance de sellos y los premios que tiene sin
 *       cobrar — lo que el cajero necesita ver al momento de cobrar. No devuelve
 *       teléfono ni correo. Un código que no resuelve responde 200 con found:false, no
 *       404: nada distingue un código ajeno de uno inventado.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [qrToken]
 *             properties:
 *               qrToken: { type: string }
 *               acceptsComboRewards:
 *                 type: boolean
 *                 description: >
 *                   La caja sabe canjear un premio combo (más de una parte). Sin la marca, los combos no viajan y
 *                   pendingRewardsTotal cuenta sólo los compatibles; con ella, cada premio trae `version`.
 *     responses:
 *       200: { description: El cliente y su cartilla, o found:false }
 */
router.post(
  '/venues/:venueId/wallet/scan',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  walletScanController.scanWalletPassHandler,
)

// Tienda híbrida (R21): los folios de la tienda en línea se cobran y se entregan desde la terminal (subconjunto de /mobile, mismos permisos).
router.use('/venues/:venueId/online-orders', onlineOrdersTpvRoutes)
router.use('/venues/:venueId/gift-cards', giftCardsTpvRoutes)

// App de campo (bloque 0): lo que sube el celular del promotor.
router.use('/campo', campoTpvRouter)

export default router
