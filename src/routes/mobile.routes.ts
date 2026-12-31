/**
 * Mobile Routes
 *
 * API endpoints for mobile apps (iOS, Android).
 * Base path: /api/v1/mobile
 */

import { cajaDelCobroDelCuerpo } from '../services/shared/cajaDelCobro'
import { Router, type Request, type Response, type NextFunction } from 'express'
import prisma from '../utils/prismaClient'
import { getMobile as getServiceCourses } from '../controllers/dashboard/serviceCourse.controller'
import * as authMobileController from '../controllers/mobile/auth.mobile.controller'
import * as coachClassController from '../controllers/mobile/coachClass.mobile.controller'
import * as kioskCheckInController from '../controllers/kiosk/kioskCheckIn.controller'
import * as promotionMobileController from '../controllers/mobile/promotion.mobile.controller'
import * as tenderTypeMobileController from '../controllers/mobile/tenderType.mobile.controller'
import * as orderMobileController from '../controllers/mobile/order.mobile.controller'
import * as timeEntryMobileController from '../controllers/mobile/time-entry.mobile.controller'
import * as staffMobileController from '../controllers/mobile/staff.mobile.controller'
import * as pushMobileController from '../controllers/mobile/push.mobile.controller'
import * as transactionMobileController from '../controllers/mobile/transaction.mobile.controller'
import * as paymentMobileController from '../controllers/mobile/payment.mobile.controller'
import * as terminalPaymentMobileController from '../controllers/mobile/terminal-payment.mobile.controller'
import * as inventoryMobileController from '../controllers/mobile/inventory.mobile.controller'
import * as wasteController from '../controllers/mobile/inventoryWaste.mobile.controller'
import * as loyaltyMobileController from '../controllers/mobile/loyalty.mobile.controller'
import * as loyaltyDashboardController from '../controllers/dashboard/loyalty.dashboard.controller'
import { AdjustStampsSchema } from '../schemas/dashboard/loyalty.schema'
import * as serviceChargeMobileController from '../controllers/mobile/service-charge.mobile.controller'
import * as menuMobileController from '../controllers/mobile/menu.mobile.controller'
import * as receiptMobileController from '../controllers/mobile/receipt.mobile.controller'
import * as receiptForPaymentController from '../controllers/shared/receiptForPayment.controller'
import * as reportsMobileController from '../controllers/mobile/reports.mobile.controller'
import * as customerController from '../controllers/dashboard/customer.dashboard.controller'
import * as customerGroupController from '../controllers/dashboard/customerGroup.dashboard.controller'
import * as productMobileController from '../controllers/mobile/product.mobile.controller'
import * as categoryMobileController from '../controllers/mobile/category.mobile.controller'
import * as discountMobileController from '../controllers/mobile/discount.mobile.controller'
import * as couponMobileController from '../controllers/mobile/coupon.mobile.controller'
import * as upsellMobileController from '../controllers/mobile/upsell.mobile.controller'
import { recordUpsellImpressionSchema, convertUpsellImpressionSchema } from '../schemas/dashboard/upsell.schema'
import { updateDisplayModeSchema, updateTerminalSettingsSchema } from '../schemas/mobile/tpvSettings.mobile.schema'
import * as tpvSettingsMobileController from '../controllers/mobile/tpvSettings.mobile.controller'
import { reportDeviceCapabilitiesSchema } from '../schemas/mobile/deviceCapabilities.mobile.schema'
import * as deviceCapabilitiesMobileController from '../controllers/mobile/deviceCapabilities.mobile.controller'
import * as customerDisplayMobileController from '../controllers/mobile/customerDisplay.mobile.controller'
import { customerDisplayAckSchema } from '../schemas/mobile/customerDisplay.mobile.schema'
import * as notificationMobileController from '../controllers/mobile/notification.mobile.controller'
import * as supplierMobileController from '../controllers/mobile/supplier.mobile.controller'
import * as cashDrawerMobileController from '../controllers/mobile/cash-drawer.mobile.controller'
import * as cashMachineMobileController from '../controllers/mobile/cashMachine.mobile.controller'
import { permisoDeReembolsoSegunElCobro } from '../middlewares/permisoDeReembolso.middleware'
import {
  consultarDudaDeLaMaquinaSchema,
  consultarVentaDeLaMaquinaSchema,
  cotizarParaLaMaquinaSchema,
  desemparejarAparatoSchema,
  emparejarAparatoSchema,
  registrarVentaDeLaMaquinaSchema,
  subirDudaDeLaMaquinaSchema,
  turnoDelNegocioSchema,
} from '../schemas/mobile/cashMachine.schema'
import { ponerLlaveDelRetiro } from '../lib/llaveDelRetiro'
import * as purchaseOrderMobileController from '../controllers/mobile/purchase-order.mobile.controller'
import { getYaPedido } from '../controllers/dashboard/inventory/purchaseOrder.controller'
import { YaPedidoQuerySchema } from '../schemas/dashboard/inventory.schema'
import * as transferMobileController from '../controllers/mobile/transfer.mobile.controller'
import * as refundMobileController from '../controllers/mobile/refund.mobile.controller'
import * as exchangeMobileController from '../controllers/mobile/exchange.mobile.controller'
import { createExchangeSchema, exchangeIdParamsSchema, cancelExchangeSchema } from '../schemas/mobile/exchange.mobile.schema'
import * as estimateMobileController from '../controllers/mobile/estimate.mobile.controller'
import * as productOptionMobileController from '../controllers/mobile/product-option.mobile.controller'
import * as measurementUnitMobileController from '../controllers/mobile/measurement-unit.mobile.controller'
import * as deliveryOrderMobileController from '../controllers/mobile/deliveryOrder.mobile.controller'
import * as deliveryChannelMobileController from '../controllers/mobile/deliveryChannel.mobile.controller'
import * as kdsMobileController from '../controllers/mobile/kds.mobile.controller'
import * as tableMobileController from '../controllers/mobile/table.mobile.controller'
import * as syncMobileController from '../controllers/mobile/sync.mobile.controller'
import * as creditPackMobileController from '../controllers/mobile/creditPack.mobile.controller'
import { loSuyoYaHecho } from '../services/credits/llaveDelMovimiento'
import * as giftCardMobileController from '../controllers/mobile/giftCard.mobile.controller'
import * as giftCardSaleController from '../controllers/shared/giftCardSale.controller'
import * as giftCardMobileSchemas from '../schemas/mobile/giftCard.mobile.schema'
import { soloVenueSchema as giftCardVenueSchema } from '../schemas/common/giftCard.common.schema'
import { exigirPlanDeTarjetas } from '../middlewares/giftCardsPlan.middleware'
import {
  giftCardLookupRateLimiters,
  giftCardPayFailureRateLimiters,
  giftCardPhoneRequestRateLimiters,
  giftCardPhoneVerifyRateLimiters,
  giftCardResendRateLimiter,
  giftCardRevealRateLimiters,
} from '../middlewares/gift-card-lookup-rate-limit.middleware'
import * as printMobileController from '../controllers/mobile/print.mobile.controller'
import * as areaTicketMobileController from '../controllers/mobile/areaTicket.mobile.controller'
import * as areaTicketV7MobileController from '../controllers/mobile/areaTicketV7.mobile.controller'
import * as areaTicketExternalMobileController from '../controllers/mobile/areaTicketExternal.mobile.controller'
import * as permissionOverrideMobileController from '../controllers/mobile/permission-override.mobile.controller'
import * as switchUserMobileController from '../controllers/mobile/switch-user.mobile.controller'
import { createPermissionOverrideSchema } from '../schemas/mobile/permissionOverride.mobile.schema'
import {
  relevoVigentesSchema,
  screenLockLearnSchema,
  screenUnlockSchema,
  switchUserSchema,
} from '../schemas/mobile/switchUser.mobile.schema'
import { attachCustomerToLatestPaymentSchema, attachCustomerToPaymentSchema } from '../schemas/mobile/paymentCustomer.mobile.schema'
import { cashPaymentByKeyParamsSchema } from '../schemas/mobile/paymentByKey.mobile.schema'
import { transactionCustomerSchema } from '../schemas/mobile/transactionCustomer.mobile.schema'
import { manualOrderDiscountSchema } from '../schemas/mobile/manualOrderDiscount.mobile.schema'
import { voidOrderItemSchema } from '../schemas/mobile/voidOrderItem.mobile.schema'
import { cajonSinVentaSchema } from '../schemas/mobile/cajonSinVenta.mobile.schema'
import { comandaCanceladaSchema } from '../schemas/mobile/comandaCancelada.mobile.schema'
import { handoffSchema, confirmExternalSettlementSchema, notChargedSchema } from '../schemas/mobile/areaTicketExternal.schema'
import { areaRoleSchema } from '../schemas/mobile/areaTicketRole.schema'
import { areaComandaSchema } from '../schemas/mobile/areaComanda.schema'
import { areaTicketResolveRateLimiter } from '../middlewares/area-ticket-rate-limit.middleware'
import { authenticateTokenMiddleware } from '../middlewares/authenticateToken.middleware'
import { httpOperationGuard } from '../middlewares/httpOperation.middleware'
import * as httpOperationMobileController from '../controllers/mobile/http-operation.mobile.controller'
import { checkFeatureAccess } from '../middlewares/checkFeatureAccess.middleware'
import { lealtadOLoGanado } from '../middlewares/lealtadOLoGanado.middleware'
import onlineOrdersMobileRoutes from './mobile/onlineOrders.mobile.routes'
import { checkAnyPermission, checkPermission } from '../middlewares/checkPermission.middleware'
import { PERMISOS_PARA_VENTAS_DE_HOY } from '../services/dashboard/ventasDeHoy.service'
import * as generalStatsController from '../controllers/dashboard/generalStats.dashboard.controller'
import { altaSinCosto, edicionSinCosto, ordenEnviadaConCostos } from '../middlewares/costoQueNoSeVe.middleware'
import { exigirVerCostos } from '../middlewares/ocultarCostos.middleware'
import { conAutorizacionAtada } from '../middlewares/conAutorizacionAtada.middleware'
import { llaveDeCancelarCuenta, llaveDeCargo, llaveDeCortesia, llaveDeRegresarSaldo } from '../lib/llavesDeCuenta'
import { llaveDeAbrirCuenta } from '../lib/llavesDeMesa'
import {
  centavosDeLaVenta,
  llaveDeCancelarVentaDeTarjetas,
  llaveDeLiberarCancelacionDeTarjetas,
  llaveDeVenderTarjetas,
} from '../lib/llavesDeTarjetas'
import { llaveDeLaVentaDeTarjetas } from '../services/giftCards/giftCardCuenta.service'
import { llaveDeRegistrarMerma } from '../services/shared/wasteKey'
import { BadRequestError } from '../errors/AppError'
import { z } from 'zod'
import { marcarPermiso, PERMISO_VER_ESPERADO } from '../middlewares/permissionFlag.middleware'
import { permisoDeLiberacion } from '../middlewares/permisoDeLiberacion.middleware'
import { permisoDeUnirCuentas } from '../middlewares/permisoDeUnirCuentas.middleware'
import { PAYMENT_OWNERSHIP_OVERRIDES, checkTableOwnership } from '../middlewares/checkTableOwnership.middleware'
import { conClave } from '../middlewares/simCustodyIdempotency.middleware'
import { validateVenueAccess, requireVenueMembership } from '../middlewares/validateVenueAccess.middleware'
import {
  noInstrumentPinRateLimiter,
  pinLoginRateLimiter,
  pinOverrideRateLimiter,
  pinSwitchUserRateLimiter,
  pinScreenLockLearnRateLimiter,
  pinAltaDactilarRateLimiter,
} from '../middlewares/pin-login-rate-limit.middleware'
import { exigirAparatoDeLaSucursal } from '../middlewares/pinSoloDesdeSusAparatos.middleware'
import { emailRateLimiter } from '../middlewares/password-reset-rate-limit.middleware'
import * as dactilarMobileController from '../controllers/mobile/dactilar.mobile.controller'
import {
  empezarAltaSchema,
  guardarAltaSchema,
  huellasSchema,
  permisoSchema,
  personasSchema,
  quitarSchema,
} from '../schemas/mobile/dactilar.mobile.schema'
import { capturarVenueDeLaRuta, registerDeviceMiddleware } from '../middlewares/registerDevice.middleware'
import { validateRequest } from '../middlewares/validation'
import { checadaDelPosSchema, checadasDelPosSchema } from '../schemas/mobile/checadorDelPos.schema'
import { finishKdsOrderSchema } from '../schemas/mobile/kdsFinish.mobile.schema'
import { googleLoginSchema } from '../schemas/mobile/googleLogin.mobile.schema'
import rateLimit from 'express-rate-limit'
import { ipDelCliente } from '../utils/clientIp'
import { applyCouponCodeSchema, recordFastPaymentParamsSchema, recordMobileFastPaymentBodySchema } from '../schemas/tpv.schema'
import * as discountTpvController from '../controllers/tpv/discount.tpv.controller'
import {
  gatewayHeartbeatSchema,
  impresoraObservadaSchema,
  kitchenPendingSchema,
  printConfigParamSchema,
  syncPrintJobsSchema,
} from '../schemas/mobile/print.mobile.schema'
import { setKitchenDisplaySchema } from '../schemas/dashboard/printStation.schema'
import { MobileUpdateCustomerSchema } from '../schemas/dashboard/customer.schema'
import {
  updateCustomerContact,
  getCustomers as getCustomersMobile,
  getUnusedDeposits,
} from '../controllers/mobile/customer.mobile.controller'
import * as announcementReadController from '../controllers/shared/announcement.read.controller'
import { avisarSiLaVentaDeLaColaFalla } from '../services/mobile/avisoDeVentaSinRed'
import {
  checkAprobacionDelDescuento,
  checkCortesiaEnDescuento,
  checkCortesiaPermissionIfPresent,
  checkCuponPermissionIfPresent,
  checkDescuentoDeMesa,
  checkDescuentoDelCliente,
  esVentaNuevaDeLaCola,
  exigirDescuentoDeCuenta,
  recordarPinDeEditarOrden,
  traeDescuentoDelCliente,
} from '../middlewares/cortesiaPidePermiso.middleware'
import { parseCourtesyReviewPublicInput } from '../services/mobile/cortesia-pendiente.public'
import { fichaJuntadaEnRuta, fichaJuntadaTrasPermiso } from '../middlewares/fichaJuntada.middleware'
import { descartarContactoVacio } from '../middlewares/veElContacto'

const router = Router()
// hz:95925cb6:D13: leer una ficha juntada lleva a la que quedó; cambiarla a mano responde «Ábrela de nuevo» (409).
router.param('customerId', fichaJuntadaEnRuta)

// Entrar con Google (hz:6bfcd3a1:D1): rutas sin sesión, con tope propio por la IP REAL del visitante (como `public.routes.ts`).
const limiteDeGoogle = (max: number) =>
  rateLimit({
    windowMs: 60_000,
    max,
    keyGenerator: req => ipDelCliente(req) || 'desconocida',
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, code: 'RATE_LIMIT_EXCEEDED', message: 'Demasiados intentos. Espera un minuto y vuelve a intentarlo.' },
  })
const limiteDeGoogleConfig = limiteDeGoogle(60)
const limiteDeGoogleVuelta = limiteDeGoogle(60) // contador aparte del de config
const limiteDeGoogleLogin = limiteDeGoogle(20)

// Registro pasivo de dispositivos (estilo Square Device Management).
//
// Va arriba de todo A PROPÓSITO aunque la autenticación de este router es por ruta: el
// middleware no hace nada en línea, sólo engancha el trabajo a `res.on('finish')`, así
// que corre cuando la respuesta ya salió y `authContext` ya lo pobló la ruta que
// autenticó. Un solo punto de montaje en vez de tocar las 126 rutas, y cero latencia
// añadida al camino del cobro. Un request sin `X-Device-Id` sólo se observa si trae sesión del POS (IVA por
// producto, §5.5: una app vieja); `router.param` le guarda el negocio de la ruta aunque la ruta termine en error.
router.use(registerDeviceMiddleware)
router.param('venueId', capturarVenueDeLaRuta)

// ============================================================================
// EMAIL/PASSWORD AUTHENTICATION
// Public endpoints - no authentication required
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/auth/login:
 *   post:
 *     tags: [Mobile - Authentication]
 *     summary: Login with email and password
 *     description: |
 *       Authenticate with email and password.
 *       Returns JWT tokens in the response body (mobile apps can't read httpOnly cookies).
 *
 *       **Store tokens securely:**
 *       - iOS: Store in Keychain
 *       - Android: Store in EncryptedSharedPreferences
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 description: User email address
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 description: User password
 *               rememberMe:
 *                 type: boolean
 *                 default: false
 *                 description: Extend token expiration (30 days vs 24 hours)
 *     responses:
 *       200:
 *         description: Login successful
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
 *                   example: Login exitoso
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     email:
 *                       type: string
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *                     venues:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           name:
 *                             type: string
 *                           slug:
 *                             type: string
 *                           role:
 *                             type: string
 *                 accessToken:
 *                   type: string
 *                   description: JWT access token (store in Keychain)
 *                 refreshToken:
 *                   type: string
 *                   description: JWT refresh token (store in Keychain)
 *       400:
 *         description: Missing email or password
 *       401:
 *         description: Invalid credentials
 *       403:
 *         description: Account locked, email not verified, or no venue access
 */
router.post('/auth/login', authMobileController.login)

/**
 * @openapi
 * /api/v1/mobile/auth/google/config:
 *   get:
 *     tags: [Mobile - Authentication]
 *     summary: Datos públicos para entrar al POS con Google
 *     description: |
 *       `{ success, android, windows, webClientId, redirectUri, desktopClientId }`. ANDROID se prende sólo con el cliente
 *       web completo (id, secreto y dirección de vuelta); lo apagado va en `null`. Nunca devuelve secretos.
 *     responses:
 *       200:
 *         description: Config de Google para el POS
 */
router.get('/auth/google/config', limiteDeGoogleConfig, authMobileController.googleConfig)

/**
 * @openapi
 * /api/v1/mobile/auth/google/vuelta:
 *   get:
 *     tags: [Mobile - Authentication]
 *     summary: La vuelta de Google para ANDROID (la abre la pestaña de Google, no la app)
 *     description: |
 *       Guarda el `code` por `state` (5 minutos, un solo uso, el primero gana) y regresa a la app. Nunca registra `code`.
 *     parameters:
 *       - { in: query, name: state, required: true, schema: { type: string, pattern: '^[A-Za-z0-9_-]{43}$' } }
 *       - { in: query, name: code, schema: { type: string } }
 *       - { in: query, name: error, schema: { type: string } }
 *     responses:
 *       302:
 *         description: |
 *           A `avoqado-pos://google?state=…`, o con `&error=<el de Google>` (o `sin_codigo`) si no llegó un código.
 *           Con `Cache-Control: no-store`.
 *       400:
 *         description: "`state` mal formado (texto plano: «Vuelve al POS y toca otra vez «Continuar con Google».»)"
 *       429:
 *         description: Más de 60 por minuto desde la misma IP
 */
router.get('/auth/google/vuelta', limiteDeGoogleVuelta, authMobileController.googleVuelta)

/**
 * @openapi
 * /api/v1/mobile/auth/google:
 *   post:
 *     tags: [Mobile - Authentication]
 *     summary: Entrar al POS con Google
 *     description: |
 *       PUBLIC. ANDROID manda `state` + `codeVerifier` (la vuelta ya llegó a `/auth/google/vuelta`); WINDOWS manda
 *       `code` + `codeVerifier` + `redirectUri`. Nunca las dos. Misma respuesta que `/auth/login`.
 *     responses:
 *       200:
 *         description: Login exitoso (accessToken, refreshToken, user, selectedVenueId)
 *       400:
 *         description: Cuerpo inválido
 *       401:
 *         description: Google no pudo confirmarse o la cuenta no coincide
 *       404:
 *         description: No hay cuenta de Avoqado con ese correo
 *       503:
 *         description: Entrar con Google no está disponible
 */
router.post('/auth/google', limiteDeGoogleLogin, validateRequest(googleLoginSchema), authMobileController.googleLogin)

/**
 * @openapi
 * /api/v1/mobile/auth/refresh:
 *   post:
 *     tags: [Mobile - Authentication]
 *     summary: Refresh access token
 *     description: |
 *       Get a new access token using a refresh token.
 *       Send the refresh token in the request body.
 *
 *       **When to use:**
 *       - When access token expires (401 response)
 *       - Proactively before expiration
 *       - To switch venues (`venueId`), or to finish a login that answered `elegirSucursalEntre`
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
 *                 description: The refresh token stored from login
 *               venueId:
 *                 type: string
 *                 description: Venue to bind the session to (optional)
 *               sucursalDeLaCaja:
 *                 type: string
 *                 description: Venue the register is working in, sent on automatic refreshes (optional). It never switches venues.
 *     responses:
 *       200:
 *         description: Token refreshed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 accessToken:
 *                   type: string
 *                   description: New JWT access token
 *                 refreshToken:
 *                   type: string
 *                   description: New JWT refresh token (rotate tokens for security)
 *       400:
 *         description: Missing refresh token
 *       401:
 *         description: Invalid or expired refresh token
 */
router.post('/auth/refresh', authMobileController.refresh)

// hz:4e87da3e:D7 · «Cerrar sesión» del POS: cierra la sesión también aquí (con la llave de renovación; sin red, la app sólo la borra).
router.post('/auth/logout', authMobileController.logout)

// ============================================================================
// PASSKEY (WebAuthn) AUTHENTICATION
// Public endpoints - no authentication required
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/auth/passkey/challenge:
 *   post:
 *     tags: [Mobile - Authentication]
 *     summary: Generate passkey authentication challenge
 *     description: |
 *       First step in passkey sign-in flow.
 *       Returns a challenge that must be signed by the user's passkey (Face ID, Touch ID, etc).
 *
 *       **Flow:**
 *       1. Mobile app calls this endpoint to get a challenge
 *       2. App presents the passkey authentication UI to the user
 *       3. User authenticates with biometrics
 *       4. App sends the signed assertion to /passkey/verify
 *     responses:
 *       200:
 *         description: Challenge generated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 challenge:
 *                   type: string
 *                   description: Base64URL encoded challenge to be signed
 *                 challengeKey:
 *                   type: string
 *                   description: Key to identify this challenge during verification (send back with /verify)
 *                 rpId:
 *                   type: string
 *                   description: Relying Party ID
 *                   example: avoqado.io
 *                 timeout:
 *                   type: number
 *                   description: Challenge validity in milliseconds
 *                   example: 300000
 *                 userVerification:
 *                   type: string
 *                   description: User verification requirement
 *                   example: preferred
 *       500:
 *         description: Server error
 */
router.post('/auth/passkey/challenge', authMobileController.passkeyChallenge)

/**
 * @openapi
 * /api/v1/mobile/auth/passkey/verify:
 *   post:
 *     tags: [Mobile - Authentication]
 *     summary: Verify passkey assertion and authenticate
 *     description: |
 *       Second step in passkey sign-in flow.
 *       Verifies the signed assertion from the authenticator and returns auth tokens.
 *
 *       **iOS Implementation:**
 *       Use ASAuthorizationController with ASAuthorizationPlatformPublicKeyCredentialProvider
 *       to get the credential assertion, then send it to this endpoint.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - credential
 *             properties:
 *               credential:
 *                 type: object
 *                 description: WebAuthn credential assertion from the authenticator
 *                 required:
 *                   - id
 *                   - response
 *                 properties:
 *                   id:
 *                     type: string
 *                     description: Base64URL encoded credential ID
 *                   rawId:
 *                     type: string
 *                     description: Base64URL encoded raw credential ID (same as id)
 *                   type:
 *                     type: string
 *                     default: public-key
 *                   response:
 *                     type: object
 *                     required:
 *                       - authenticatorData
 *                       - clientDataJSON
 *                       - signature
 *                       - userHandle
 *                     properties:
 *                       authenticatorData:
 *                         type: string
 *                         description: Base64URL encoded authenticator data
 *                       clientDataJSON:
 *                         type: string
 *                         description: Base64URL encoded client data JSON
 *                       signature:
 *                         type: string
 *                         description: Base64URL encoded signature
 *                       userHandle:
 *                         type: string
 *                         description: Base64URL encoded user handle (user ID)
 *               challengeKey:
 *                 type: string
 *                 description: The challengeKey returned from /passkey/challenge
 *               rememberMe:
 *                 type: boolean
 *                 default: false
 *                 description: Whether to extend token expiration (30 days vs 24 hours)
 *     responses:
 *       200:
 *         description: Authentication successful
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
 *                   example: Login exitoso
 *                 user:
 *                   type: object
 *                   description: Authenticated user data
 *                   properties:
 *                     id:
 *                       type: string
 *                     email:
 *                       type: string
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *                     venues:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           name:
 *                             type: string
 *                           slug:
 *                             type: string
 *                           role:
 *                             type: string
 *                 accessToken:
 *                   type: string
 *                   description: JWT access token (store in Keychain)
 *                 refreshToken:
 *                   type: string
 *                   description: JWT refresh token (store in Keychain)
 *       400:
 *         description: Invalid credential format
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
 *                   example: Credential requerido
 *       401:
 *         description: Authentication failed (invalid passkey, expired challenge, etc)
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
 *                   example: Passkey no registrado. Por favor usa otro método de autenticación.
 */
router.post('/auth/passkey/verify', authMobileController.passkeyVerify)

// ============================================================================
// PASSKEY REGISTRATION & MANAGEMENT
// Authenticated — a passkey is created/managed from a logged-in session.
// ============================================================================

/**
 * POST /api/v1/mobile/auth/passkey/register/challenge
 * Body: { password: string }. Confirm the current password before starting registration.
 */
router.post('/auth/passkey/register/challenge', authenticateTokenMiddleware, authMobileController.passkeyRegisterChallenge)

/**
 * POST /api/v1/mobile/auth/passkey/register/verify
 * Return the challengeKey from registration with the attestation.
 */
router.post('/auth/passkey/register/verify', authenticateTokenMiddleware, authMobileController.passkeyRegisterVerify)

/**
 * GET /api/v1/mobile/auth/passkeys
 * List the authenticated user's registered passkeys.
 */
router.get('/auth/passkeys', authenticateTokenMiddleware, authMobileController.listPasskeys)

/**
 * DELETE /api/v1/mobile/auth/passkeys/:passkeyId
 * Delete one of the authenticated user's passkeys.
 */
router.delete('/auth/passkeys/:passkeyId', authenticateTokenMiddleware, authMobileController.deletePasskey)

/**
 * DELETE /api/v1/mobile/account
 * Delete the requesting staff member's own account (App Store 5.1.1(v)).
 * Soft delete: anonymizes PII + revokes all access; retains financial/audit
 * records (payments company, regulated).
 */
router.delete('/account', authenticateTokenMiddleware, authMobileController.deleteAccount)

// ============================================================================
// PASSWORD RESET
// Public endpoint - no authentication required
// ============================================================================

/**
 * POST /api/v1/mobile/auth/request-reset
 * Request a password reset email.
 * Same answer whether or not the account exists; shares the dashboard's per-email limit (429).
 */
router.post('/auth/request-reset', emailRateLimiter, authMobileController.requestReset)

// ============================================================================
// ORDER MANAGEMENT
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/orders:
 *   post:
 *     tags: [Mobile - Orders]
 *     summary: Create order with items
 *     description: |
 *       Creates an order with products/items for the dual-mode payment flow.
 *       Returns orderId which should be sent to TPV via BLE for payment.
 *
 *       **Dual-Mode Payment Flow:**
 *       1. iOS creates order with items (this endpoint)
 *       2. iOS sends `{orderId, amount, tip}` to TPV via BLE
 *       3. TPV processes card and completes payment
 *
 *       **Quick Payment (no products):**
 *       - Skip this endpoint, send `{amount, tip}` directly to TPV
 *       - TPV uses FastPayment flow
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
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
 *               - items
 *             properties:
 *               items:
 *                 type: array
 *                 description: Products to add to the order
 *                 items:
 *                   type: object
 *                   required:
 *                     - productId
 *                     - quantity
 *                   properties:
 *                     productId:
 *                       type: string
 *                       description: Product ID
 *                     quantity:
 *                       type: integer
 *                       minimum: 1
 *                       description: Quantity
 *                     notes:
 *                       type: string
 *                       description: Item notes (e.g., "sin cebolla")
 *                     modifierIds:
 *                       type: array
 *                       items:
 *                         type: string
 *                       description: Selected modifier IDs
 *                     discountId:
 *                       type: string
 *                       description: Optional item/category-scoped Discount id to apply to this line (must belong to the venue and be active)
 *               staffId:
 *                 type: string
 *                 description: Staff member ID (defaults to authenticated user)
 *               orderType:
 *                 type: string
 *                 enum: [DINE_IN, TAKEOUT, DELIVERY, PICKUP]
 *                 default: TAKEOUT
 *               source:
 *                 type: string
 *                 enum: [AVOQADO_IOS, AVOQADO_ANDROID]
 *                 default: AVOQADO_IOS
 *               customerId:
 *                 type: string
 *                 description: Optional customer to link order as pay-later account receivable
 *     responses:
 *       201:
 *         description: Order created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 order:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                       description: Order ID (send this to TPV)
 *                     orderNumber:
 *                       type: string
 *                       example: ORD-1706285432123
 *                     status:
 *                       type: string
 *                       example: PENDING
 *                     paymentStatus:
 *                       type: string
 *                       example: PENDING
 *                     subtotal:
 *                       type: number
 *                       description: Subtotal in cents
 *                     total:
 *                       type: number
 *                       description: Total in cents
 *                     items:
 *                       type: array
 *                       items:
 *                         type: object
 *       400:
 *         description: Invalid request (missing items, invalid productId)
 *       401:
 *         description: Not authenticated
 */
/**
 * Candados que dependen del BODY, no de la ruta: sólo corren si la venta trae
 * al menos un `items[].promotionRef`.
 *
 * 1. `discounts:apply` — aplicar una promoción regala mercancía, igual que
 *    aplicar un descuento. Es el espejo online del guard del reducer
 *    (sync.mobile.service.ts → requiredPermissionsForIntent); sin él, la venta
 *    rápida sería la puerta de atrás de ese permiso.
 * 2. `PROMOTIONS` (plan PRO) — el MISMO candado que el catálogo de promociones
 *    del POS (checkFeatureAccess más abajo) y que el reducer
 *    (assertPromotionsFeature): un venue degradado a FREE tampoco aplica
 *    promociones por aquí.
 *
 * El permiso va ANTES del plan a propósito: a quien no puede aplicar
 * promociones no se le revela el plan del negocio.
 *
 * Una venta sin `promotionRef` ni rebaja manual no paga ninguna consulta extra y se comporta
 * EXACTAMENTE igual que antes.
 */
/** El plan que pide la venta por su cuerpo: `PROMOTIONS` si trae una promoción y `TABLE_SERVICE` si trae tiempos de servicio. */
const checkPlanDeLaVenta = (req: Request, res: Response, next: NextFunction) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : []
  const hasServiceCourse = items.some(
    (item: any) =>
      item?.serviceCourse != null ||
      (Array.isArray(item?.promotionRef?.selections) &&
        item.promotionRef.selections.some((selection: any) => selection?.serviceCourse != null)),
  )
  const afterPromotion = () => (hasServiceCourse ? checkFeatureAccess('TABLE_SERVICE')(req, res, next) : next())
  return items.some((item: any) => item?.promotionRef) ? checkFeatureAccess('PROMOTIONS')(req, res, afterPromotion) : afterPromotion()
}

const checkPromotionGuardsIfPresent = (req: Request, res: Response, next: NextFunction, revisarDescuentoManual = true) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : []
  const hasPromotion = items.some((item: any) => item?.promotionRef)
  // D6 · B (hz:1d10e3f9:D6): el descuento de CUENTA (libre o del catálogo) ya no se juzga aquí: lo juzga quien escribe la venta, con
  // el que aplica de verdad (`conPermisoDelDescuentoDeCuenta` en el controlador). Aquí quedan la promoción y el descuento del cliente.
  const traeDelCliente = revisarDescuentoManual && traeDescuentoDelCliente(req.body)
  const afterPermission = () => checkPlanDeLaVenta(req, res, next)
  if (!hasPromotion && !traeDelCliente) return afterPermission()
  // La promoción pide `discounts:apply`; lo que acredita (permiso propio o el gerente del PIN por encabezado) también cubre el
  // descuento de cuenta de la venta: una sola ficha de gerente por petición. Una venta NUEVA de la cola nunca se rechaza por esto:
  // el escritor la marca si no hay permiso (Codex r1 #8).
  const promocion = () =>
    hasPromotion && !esVentaNuevaDeLaCola(req) ? exigirDescuentoDeCuenta(req, res, afterPermission) : afterPermission()
  // Descuento del cliente (fase 2): su rebaja la autoriza el permiso propio o el PIN del cuerpo atado al monto (lo valida el
  // servicio). Ese PIN no autoriza nada más. Su 403 o el error de la base (500, reintentable) cortan la cadena: se pasan tal cual.
  if (traeDelCliente) {
    return checkDescuentoDelCliente(req, res, (error?: unknown) => (error ? next(error) : promocion()))
  }
  return promocion()
}

router.post(
  '/venues/:venueId/orders/courtesy-review',
  authenticateTokenMiddleware,
  (req, res, next) => {
    try {
      // Validar la subacción ANTES de elegir permiso; la revisión también sirve en mostrador.
      const input = parseCourtesyReviewPublicInput(req.body)
      res.locals.courtesyReviewInput = input
      return checkPermission(input.confirm ? 'orders:comp' : 'orders:read')(req, res, next)
    } catch (error) {
      next(error)
    }
  },
  orderMobileController.reviewPendingCourtesy,
)

/**
 * S1 del rumbo A (hz:ca384958:D3): la cotización del premio combo de una venta nueva, con el cuerpo del alta. Los guardias de NEGOCIO del
 * alta (`orders:create` con el alcance de la sucursal y el plan de la venta), pero ninguno que gaste el PIN del gerente: el encabezado
 * `X-Permission-Override` se quita antes, y la cotización no juzga cortesías ni descuentos (los juzga y los gasta el alta real).
 */
router.post(
  '/venues/:venueId/orders/stamp-reward-quote',
  authenticateTokenMiddleware,
  (req, _res, next) => {
    delete req.headers['x-permission-override']
    next()
  },
  checkPermission('orders:create'),
  checkPlanDeLaVenta,
  orderMobileController.quoteStampReward,
)

/**
 * hz:62375354:D2: el POS pregunta, al abrir el cobro, si la cita del carrito todavía se puede cobrar (ya tiene otra cuenta o un anticipo en
 * línea). Es un aviso: quien decide es el alta de abajo. `orders:create`, el mismo permiso con que se va a vender.
 */
router.get(
  '/venues/:venueId/orders/reservation-check/:reservationId',
  authenticateTokenMiddleware,
  checkPermission('orders:create'),
  orderMobileController.revisarCitaAntesDeCobrar,
)

router.post(
  '/venues/:venueId/orders',
  authenticateTokenMiddleware,
  // S7: si la venta de la cola de una terminal se rechaza (también el 403 del permiso), avisa al gerente.
  avisarSiLaVentaDeLaColaFalla,
  checkPermission('orders:create'),
  // S9: regalar una línea (`isCortesia`) pide `orders:comp`. Después del aviso (S7) para que su 403 también avise al gerente.
  checkCortesiaPermissionIfPresent,
  checkCuponPermissionIfPresent,
  // D4 (hz:f34960c5:D4): un % o fijo de catálogo con «Requiere aprobación» pide `tpv-orders:discount` (PIN de gerente incluido).
  checkAprobacionDelDescuento,
  checkPromotionGuardsIfPresent,
  orderMobileController.createOrder,
)

router.get('/venues/:venueId/staff', authenticateTokenMiddleware, checkPermission('teams:read'), staffMobileController.getActiveStaff)

/**
 * GET /api/v1/mobile/venues/:venueId/tender-types
 * Catálogo de tipos de pago que el POS pinta en "ya pagó de otra forma".
 * Sólo lectura. `payments:read` — cualquier rol que pueda cobrar puede listarlos.
 */
router.get(
  '/venues/:venueId/tender-types',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  tenderTypeMobileController.listTenderTypesForPos,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/orders:
 *   get:
 *     tags: [Mobile - Orders]
 *     summary: List orders for a venue (paginated)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *           default: 1
 *       - name: pageSize
 *         in: query
 *         schema:
 *           type: integer
 *           default: 20
 *       - name: search
 *         in: query
 *         schema:
 *           type: string
 *       - name: status
 *         in: query
 *         schema:
 *           type: string
 *           description: Comma-separated statuses (e.g. COMPLETED,PENDING)
 *       - name: paymentStatus
 *         in: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Paginated list of orders
 */
router.get('/venues/:venueId/orders', authenticateTokenMiddleware, checkPermission('orders:read'), orderMobileController.listOrders)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/orders/{orderId}:
 *   get:
 *     tags: [Mobile - Orders]
 *     summary: Get order details
 *     description: Retrieve order with items and payment status
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: orderId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Order details
 *       404:
 *         description: Order not found
 */
router.get('/venues/:venueId/orders/:orderId', authenticateTokenMiddleware, checkPermission('orders:read'), orderMobileController.getOrder)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/by-external-id/:externalId/release
 * D9: el POS cierra la llave de una «Pagar después» rechazada al reenviarse, antes de devolver la venta a «Carritos guardados».
 * hz:ca384958:D3: también la llave del alta (uuid) de un cobro en efectivo con premio combo que la cajera canceló sin respuesta.
 * `orders:read`, como leer la cuenta: un empleado al que le quitaron `orders:create` también recupera su venta.
 */
router.post(
  '/venues/:venueId/orders/by-external-id/:externalId/release',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  orderMobileController.releaseOrderKey,
)

/**
 * POST /api/v1/mobile/venues/:venueId/comandas/canceladas
 * hz:ffa5d034:D6: antes de imprimir una comanda que se quedó pendiente, la caja pregunta cuáles de sus renglones ya se cancelaron.
 * Sólo lee (POST por el tamaño de la lista). Body: { llaves }. `orders:read`, como leer la cuenta.
 */
router.post(
  '/venues/:venueId/comandas/canceladas',
  authenticateTokenMiddleware,
  validateRequest(comandaCanceladaSchema),
  checkPermission('orders:read'),
  orderMobileController.comandasCanceladas,
)

/**
 * Aceptar o rechazar un pedido de una app de delivery, desde el punto de venta.
 *
 * 🔴 Sin esto, el modo MANUAL era una trampa: el dashboard dejaba activarlo, entraban los
 * pedidos, NADIE podía aceptarlos, y el proveedor los cancelaba a los ~11.5 minutos. Todos,
 * en silencio y sin que nada fallara.
 *
 * Y es la salida cuando el marketplace vende algo que la cocina no puede preparar — cosa
 * que pasa de verdad en un venue sin inventario, porque ahí nunca se marca nada como
 * agotado y el proveedor lo sigue ofreciendo.
 *
 * Permiso `orders:update`: quien puede modificar una cuenta puede decir si la cocina la
 * saca. No se inventa un permiso nuevo — uno más que nadie tiene asignado deja el botón
 * muerto para todos.
 */
router.post(
  '/venues/:venueId/orders/:orderId/delivery/accept',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  deliveryOrderMobileController.acceptOrder,
)

router.post(
  '/venues/:venueId/orders/:orderId/delivery/deny',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  deliveryOrderMobileController.denyOrder,
)

/**
 * "Me saturé" — frenar los pedidos de reparto un rato, desde el POS.
 *
 * Permiso `delivery-channels:snooze`, NUEVO y angosto a propósito: NO es
 * `delivery-channels:manage`, que además deja reconectar el canal y cambiar precios y
 * horario. Quien cocina necesita el freno, no el tablero. Es el mismo corte que hace Toast,
 * que separa "Throttle Online Orders" del permiso de configuración justo para poder
 * dárselo al puesto de cocina. Lo tienen KITCHEN, WAITER, CASHIER, MANAGER, y —vía
 * dependencia— ADMIN y OWNER.
 *
 * El feature gate PREMIUM no se repite aquí: `listChannelLinks` sólo devuelve canales de
 * venues que ya lo tienen, y un venue sin canales simplemente no ve el control.
 */
router.get(
  '/venues/:venueId/delivery/channels',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('delivery-channels:snooze'),
  deliveryChannelMobileController.listChannels,
)

router.post(
  '/venues/:venueId/delivery/channels/:linkId/snooze',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('delivery-channels:snooze'),
  deliveryChannelMobileController.snoozeChannel,
)

router.delete(
  '/venues/:venueId/delivery/channels/:linkId/snooze',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('delivery-channels:snooze'),
  deliveryChannelMobileController.resumeChannel,
)

// Pedidos en línea: bandeja, acciones, impresión de la comanda y pausa desde el piso (auth y permiso por ruta, sin plan: R14).
router.use('/venues/:venueId/online-orders', onlineOrdersMobileRoutes)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/orders/{orderId}/pay:
 *   post:
 *     tags: [Mobile - Orders]
 *     summary: Pay order with cash
 *     description: |
 *       Record a cash payment for an order. No TPV terminal involved.
 *       Payment goes directly to backend. Used when the user selects "Efectivo".
 *
 *       **Cash Payment Flow:**
 *       1. iOS creates order with items
 *       2. User selects "Efectivo" payment method
 *       3. User selects cash amount tendered (preset buttons or custom)
 *       4. iOS calculates and displays change
 *       5. iOS calls this endpoint to record the payment
 *       6. Backend marks order as PAID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: orderId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - amount
 *             properties:
 *               amount:
 *                 type: integer
 *                 description: Payment amount in cents
 *                 example: 5000
 *               tip:
 *                 type: integer
 *                 description: Tip amount in cents (optional)
 *                 default: 0
 *               staffId:
 *                 type: string
 *                 description: Staff ID (defaults to authenticated user)
 *     responses:
 *       200:
 *         description: Cash payment recorded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 payment:
 *                   type: object
 *                   properties:
 *                     paymentId:
 *                       type: string
 *                     orderId:
 *                       type: string
 *                     orderNumber:
 *                       type: string
 *                     amount:
 *                       type: integer
 *                       description: Amount in cents
 *                     tipAmount:
 *                       type: integer
 *                       description: Tip in cents
 *                     method:
 *                       type: string
 *                       enum: [CASH]
 *                     status:
 *                       type: string
 *                       enum: [COMPLETED]
 *       400:
 *         description: Invalid request (missing amount, order already paid)
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Order not found
 */
// 🔴 Única ruta eximida del candado de propiedad de mesa con `tables:pay-any`: con la
// propiedad encendida, el CAJERO no podía liquidar ninguna mesa abierta por un mesero
// —su trabajo literal— y el único escape era `tables:manage-all`, que le regalaría
// editar, descontar, cortesiar, cancelar, mover y fusionar CUALQUIER mesa. Toast y
// Square resuelven igual: hay dueño de mesa para EDITAR el cheque, y la caja lo liquida.
// Las demás rutas de esta orden conservan el override default.
// R2-6: y sólo ésta deja pasar el dinero YA capturado (la cola sin red) sobre una mesa que reasignaron, con rastro.
router.post(
  '/venues/:venueId/orders/:orderId/pay',
  authenticateTokenMiddleware,
  avisarSiLaVentaDeLaColaFalla,
  checkPermission('payments:create'),
  // Varias cajas: DESPUÉS del aviso (un 400 por `cajaDelCobro` de una venta de la cola también avisa al gerente) y del permiso (el
  // aviso exige el permiso justo detrás), y ANTES de validar
  // el cuerpo: esta ruta no tiene `validateRequest`, pero si se le pone uno reemplazaría el cuerpo y borraría `cajaDelCobro`.
  cajaDelCobroDelCuerpo,
  // Permisos 4e-5 (hz:1c2e2347:D7): el PIN del gerente para cobrar ESTA mesa ajena sólo vale aquí y en `/pay-gift-card`.
  checkTableOwnership('order', PAYMENT_OWNERSHIP_OVERRIDES, { dineroCapturado: true, pinDeMesaAjena: true }),
  orderMobileController.payCash,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/orders/{orderId}:
 *   delete:
 *     tags: [Mobile - Orders]
 *     summary: Cancel unpaid order
 *     description: Cancel an order that hasn't been paid yet
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: orderId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *                 description: Cancellation reason
 *     responses:
 *       200:
 *         description: Order cancelled
 *       400:
 *         description: Cannot cancel paid order
 *       404:
 *         description: Order not found
 */
// 🔴 `orders:cancel-unpaid`, no `orders:cancel`: el POS crea la orden ANTES de cobrar,
// así que si el cliente se arrepiente o falla la terminal el mostrador tiene que poder
// deshacerla — con `orders:cancel` (MANAGER+) quedaba una orden abierta y cobrable
// ensuciando el corte, y el cajero atrapado en la pantalla de error. Dar `orders:cancel`
// al mostrador habría permitido anular cheques AJENOS ya en servicio; el permiso acotado
// no, porque el servicio rechaza cualquier orden con pagos (PAID o PARTIAL).
// `orders:cancel` lo implica, así que MANAGER+ no pierde nada.
// Permisos 4e-2 (hz:1c2e2347:D7): sin el permiso, el PIN de un gerente atado a ESTA cuenta (`autorizacion` en el cuerpo); sin
// `autorizacion`, la misma cadena de `checkPermission` de hoy (y el PIN suelto por `X-Permission-Override`).
// Sin `validateRequest`: un esquema del cuerpo tiraría `httpOperation` y `esperado`, que viajan sin validar aquí.
const autorizacionUuid = (req: Request, _res: Response, next: NextFunction) => {
  const a = req.body?.autorizacion
  // `null` = no viene (la app de Kotlin manda los nulos explícitos).
  if (a !== undefined && a !== null && !z.string().uuid().safeParse(a).success) return next(new BadRequestError('Autorización inválida'))
  next()
}
router.delete(
  '/venues/:venueId/orders/:orderId',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  autorizacionUuid,
  conAutorizacionAtada(['orders:cancel-unpaid'], req => llaveDeCancelarCuenta(req.params.orderId)),
  checkTableOwnership('order'),
  orderMobileController.cancelOrder,
)

// ============================================================================
// TRANSACTIONS
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/transactions:
 *   get:
 *     tags: [Mobile - Transactions]
 *     summary: List transactions (paginated)
 *     description: Get paginated list of completed transactions for a venue
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *           default: 1
 *       - name: pageSize
 *         in: query
 *         schema:
 *           type: integer
 *           default: 20
 *           maximum: 50
 *       - name: search
 *         in: query
 *         schema:
 *           type: string
 *       - name: method
 *         in: query
 *         schema:
 *           type: string
 *           enum: [CARD, CASH, OTHER]
 *       - name: dateFrom
 *         in: query
 *         schema:
 *           type: string
 *           format: date
 *       - name: dateTo
 *         in: query
 *         schema:
 *           type: string
 *           format: date
 *     responses:
 *       200:
 *         description: Paginated transaction list
 *       401:
 *         description: Not authenticated
 */
router.get(
  '/venues/:venueId/transactions',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  transactionMobileController.listTransactions,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/transactions/{paymentId}:
 *   get:
 *     tags: [Mobile - Transactions]
 *     summary: Get transaction detail
 *     description: Get full transaction detail including order items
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
 *         description: Transaction detail with order items
 *       404:
 *         description: Transaction not found
 *       401:
 *         description: Not authenticated
 */
router.get(
  '/venues/:venueId/transactions/:paymentId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  transactionMobileController.getTransaction,
)

router.post(
  '/venues/:venueId/transactions/:paymentId/customer',
  authenticateTokenMiddleware,
  validateRequest(transactionCustomerSchema),
  // El controller exige permiso efectivo Y piso MANAGER, sin override de PIN.
  transactionMobileController.assignCustomer,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/payments/{paymentId}/receipt:
 *   get:
 *     tags: [Mobile - Transactions]
 *     summary: Liga del recibo digital de un pago
 *     description: >
 *       Devuelve la liga del recibo digital para que el POS dibuje el QR al REIMPRIMIR un ticket.
 *       Genera el recibo si el pago todavía no tenía uno (idempotente: la misma llave siempre).
 *       `autofacturaAvailable` sólo decide la leyenda del ticket; el QR se imprime igual.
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
 *         description: Not authenticated
 */
router.get(
  '/venues/:venueId/payments/:paymentId/receipt',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  receiptForPaymentController.getReceiptLink,
)

// ============================================================================
// PIN DE AUTORIZACIÓN DE GERENTE (manager override)
// ============================================================================

/**
 * POST /api/v1/mobile/venues/:venueId/permission-overrides
 * Cambia el PIN de alguien CON el permiso por un token de un solo uso (60 s)
 * para ESE permiso y ESE venue. No ejecuta nada: el POS reintenta su request
 * original con el header `X-Permission-Override`.
 *
 * Mismo rate limit que el login por PIN (prod: 10/15 min por IP, 20 por venue)
 * y 120 autorizaciones por negocio cada 15 min, salgan como salgan.
 */
router.post(
  '/venues/:venueId/permission-overrides',
  authenticateTokenMiddleware,
  requireVenueMembership,
  // 🔴 Cubeta PROPIA, no la del login: compartirla hacía que un cambio de turno
  // dejara al local sin poder autorizar, y que las autorizaciones dejaran al
  // personal sin poder checar entrada. Mismos topes, presupuesto separado.
  pinOverrideRateLimiter,
  validateRequest(createPermissionOverrideSchema),
  permissionOverrideMobileController.createOverride,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/auth/switch-user:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: Cambiar de usuario con PIN, sin cerrar sesión
 *     description: |
 *       Releva a quien está operando el aparato. Devuelve la MISMA forma que el login
 *       (`accessToken`, `refreshToken`, `staff`) para que la app reuse su camino de guardado y
 *       refresque la UI con los permisos de quien entra.
 *
 *       Requiere una sesión VIVA en el aparato: el PIN nunca abre una tablet donde nadie inició
 *       sesión con contraseña. La sesión saliente queda revocada.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-Id
 *         schema: { type: string }
 *         description: Identificador del aparato. Es la llave del limitador de intentos.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: "`pin` o `credencial`, exactamente uno"
 *             properties:
 *               pin: { type: string, example: "1234", description: "4 a 10 dígitos" }
 *               credencial: { type: string, description: "La `credencialDeRelevo` que esta caja guardó de quien entró sin internet" }
 *     responses:
 *       200: { description: Usuario cambiado; tokens, permisos y `credencialDeRelevo` nuevos }
 *       422: { description: "CREDENCIAL_YA_NO_VALE: le cambiaron el PIN, ya no trabaja aquí o es de otro aparato. La sesión de la caja sigue viva" }
 *       401: { description: PIN incorrecto, o no hay sesión viva en el aparato }
 *       429: { description: Demasiados intentos desde este aparato }
 */
router.post(
  '/venues/:venueId/auth/switch-user',
  authenticateTokenMiddleware,
  requireVenueMembership,
  // 🔴 Cubeta PROPIA y contada por APARATO (no por IP): las tablets de un local comparten IP por
  // NAT, así que contar por IP dejaría a todo el negocio sin cambiar de usuario por los dedos de
  // una sola persona. Misma lección que ya documentó el override al compartir cubeta con el reloj.
  pinSwitchUserRateLimiter,
  validateRequest(switchUserSchema),
  switchUserMobileController.switchUser,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/auth/relevo/vigentes:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: De las personas que la caja recuerda para entrar sin internet, las que hoy siguen pudiendo entrar
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [personas]
 *             properties:
 *               personas:
 *                 type: array
 *                 maxItems: 50
 *                 items: { type: object, required: [staffId, pinVersion], properties: { staffId: { type: string }, pinVersion: { type: string } } }
 *     responses:
 *       200: { description: "`{ personas: [{ pinVersion, user }] }`, con el `user` del login. La que falta ya no entra sin internet" }
 */
router.post(
  '/venues/:venueId/auth/relevo/vigentes',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(relevoVigentesSchema),
  switchUserMobileController.relevoVigentes,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/auth/screen-unlock:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: Bloqueo de pantalla — destapar con el PIN (con red)
 *     description: |
 *       El POS destapa primero sin red con su verificador local; llama aquí si no coincide o si el PIN es de otra persona.
 *       Pide la MISMA sesión viva y el MISMO aparato (`X-Device-Id`) que `switch-user`, y gasta su mismo limitador.
 *       - PIN de quien tiene la sesión ⇒ `{ result: 'UNLOCKED', pinVersion }`, sin tocar la sesión.
 *       - PIN de otra persona y `puedeRelevo: true` ⇒ el «Cambiar usuario» de hoy, con la forma de `switch-user` más
 *         `result: 'SWITCHED'` y `pinVersion` de quien entra.
 *       - Otro caso ⇒ 422 `PIN_INCORRECTO`.
 *       `pinVersion` = «<id de StaffVenue>:<versión>», la misma forma que `sessionPinVersion` de `/settings`.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [pin, puedeRelevo]
 *             properties:
 *               pin: { type: string, description: "4 a 10 dígitos" }
 *               puedeRelevo: { type: boolean }
 *     responses:
 *       200: { description: UNLOCKED o SWITCHED }
 *       401: { description: Sin sesión viva en el aparato, o el aparato no coincide }
 *       403: { description: Su mensaje (sesión sin aparato, negocio no operativo, alta sin terminar) }
 *       422: { description: PIN_INCORRECTO }
 *       429: { description: Demasiados intentos (cupo de «Cambiar usuario») }
 */
router.post(
  '/venues/:venueId/auth/screen-unlock',
  authenticateTokenMiddleware,
  requireVenueMembership,
  pinSwitchUserRateLimiter,
  validateRequest(screenUnlockSchema),
  switchUserMobileController.screenUnlock,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/auth/screen-lock/learn:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: Bloqueo de pantalla — el POS aprende el PIN de quien tiene la sesión
 *     description: 200 `{ pinVersion }` si es el PIN de quien tiene la sesión; si no, 422 `PIN_INCORRECTO`. Limitador propio por sesión (5 cada 15 min).
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [pin]
 *             properties:
 *               pin: { type: string, description: "4 a 10 dígitos" }
 *     responses:
 *       200: { description: "{ pinVersion }" }
 *       422: { description: PIN_INCORRECTO }
 *       429: { description: Demasiados intentos }
 */
router.post(
  '/venues/:venueId/auth/screen-lock/learn',
  authenticateTokenMiddleware,
  requireVenueMembership,
  pinScreenLockLearnRateLimiter,
  validateRequest(screenLockLearnSchema),
  switchUserMobileController.learnScreenLockPin,
)

// ============================================================================
// HUELLA EN LUGAR DEL PIN (hz:45c542ef:D1) — el lector de huellas de la caja (POS de WINDOWS en fase 1)
// Todas: JWT → membresía → sin `DACTILAR_PLANTILLA_KEY`, 422 HUELLA_NO_DISPONIBLE antes de todo. Sólo una caja activada de la
// sucursal, no retirada y con el secreto que recibió al activarse (encabezado `X-Dactilar-Caja`), recibe huellas o registra
// (HUELLA_APARATO). Una sesión de otra sucursal contesta HUELLA_SESION en todas (Codex windows r2 #3): falla la sesión, no la
// caja, y la caja no debe borrar su secreto. Activar no lo pide: lo entrega. Registrar y quitar piden internet; nada se encola.
// ============================================================================
const dactilar = [authenticateTokenMiddleware, requireVenueMembership, dactilarMobileController.exigirDactilar]

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar/caja:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: Huella — activar el lector en esta caja y recibir su secreto
 *     description: "Con `teams:update` efectivo o la autorización de un gerente que lo tenga (de un uso, sin llave de operación). 200 `{ activadaAt, secreto }`: la caja guarda el secreto y lo manda en `X-Dactilar-Caja` en las demás rutas. Sale UNA vez; activar otra vez da la misma fecha y otro secreto (el anterior ya no sirve)."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ activadaAt, secreto }" }
 *       422: { description: "HUELLA_NO_DISPONIBLE, HUELLA_APARATO, HUELLA_SESION (la sesión es de otra sucursal: la caja no borra su secreto) o HUELLA_AUTORIZO (quien autorizó ya no tiene teams:update)" }
 *       503: { description: "HUELLA_REINTENTA" }
 */
router.post('/venues/:venueId/dactilar/caja', ...dactilar, checkPermission('teams:update'), dactilarMobileController.activarCaja)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar/altas:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: Huella — empezar el alta (la persona acepta el permiso con su PIN)
 *     description: |
 *       Revisa la caja (con su `X-Dactilar-Caja`), el aviso que la persona vio (`consentimientoSha256`, el de
 *       `GET …/dactilar/permiso`), la persona y su PIN ANTES de gastar la autorización del gerente (`teams:update`); el PIN se
 *       compara sólo ahí. Contesta una llave de alta cifrada que vale 3 min, con el texto aceptado. Limitador propio por sesión
 *       (10 cada 15 min, devuelve los aciertos). Tu propia huella: la autorización de OTRO gerente se gasta aunque la sesión
 *       tenga `teams:update`; sin ella, HUELLA_TU_MISMO.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [staffVenueId, pinDeLaPersona, consentimientoVersion, consentimientoSha256]
 *             properties:
 *               staffVenueId: { type: string }
 *               pinDeLaPersona: { type: string, description: "4 a 10 dígitos" }
 *               consentimientoVersion: { type: string }
 *               consentimientoSha256: { type: string, description: "sha256 (64 hex en minúsculas) del texto que la caja mostró" }
 *     responses:
 *       201: { description: "{ llave, revision, venceAt, version }" }
 *       403: { description: "Sin teams:update ni autorización" }
 *       404: { description: "La persona no es de esta sucursal o está dada de baja" }
 *       422: { description: "HUELLA_APARATO, HUELLA_SESION (la sesión es de otra sucursal), HUELLA_PERMISO_CAMBIO (el aviso cambió: mostrarlo otra vez), HUELLA_SIN_PIN, HUELLA_PIN_DE_LA_PERSONA, HUELLA_TU_MISMO" }
 *       429: { description: "Demasiados intentos" }
 */
router.post(
  '/venues/:venueId/dactilar/altas',
  ...dactilar,
  pinAltaDactilarRateLimiter,
  validateRequest(empezarAltaSchema),
  dactilarMobileController.revisarPersonaDelAlta,
  checkPermission('teams:update', { gastarAutorizacionAunqueTenga: dactilarMobileController.gastarAutorizacionDelAltaPropia }),
  dactilarMobileController.empezarAlta,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar/altas/guardar:
 *   post:
 *     tags: [Mobile Auth]
 *     summary: Huella — guardar el alta con su llave
 *     description: |
 *       Sin checkPermission: el permiso se gastó al empezar y se vuelve a revisar dentro (quien autorizó). Con `X-Dactilar-Caja`.
 *       Reintentar con la misma llave es seguro: 200 si ya estaba guardada; HUELLA_CAMBIO si alguien la quitó o la registró otra vez.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "Ya estaba guardada con esta llave" }
 *       201: { description: "{ staffVenueId, staffId, revision, cambio, version }" }
 *       422: { description: "HUELLA_APARATO (también si la sesión se cerró o el secreto ya no es el de la caja), HUELLA_SESION (la sesión es de otra sucursal), HUELLA_LLAVE (también si la caja se reactivó), HUELLA_CAMBIO, HUELLA_LISTA_VIEJA, HUELLA_TOPE, HUELLA_FORMATO, HUELLA_AUTORIZO" }
 *       503: { description: "HUELLA_REINTENTA" }
 */
router.post(
  '/venues/:venueId/dactilar/altas/guardar',
  ...dactilar,
  validateRequest(guardarAltaSchema),
  dactilarMobileController.guardarAlta,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar/personas:
 *   get:
 *     tags: [Mobile Auth]
 *     summary: Huella — personas de la sucursal para registrar (50 por página, sin PIN)
 *     description: "Con `X-Dactilar-Caja`."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ personas, total, pagina }" }
 *       422: { description: "HUELLA_APARATO o HUELLA_SESION (la sesión es de otra sucursal)" }
 */
router.get('/venues/:venueId/dactilar/personas', ...dactilar, validateRequest(personasSchema), dactilarMobileController.personas)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar/permiso:
 *   get:
 *     tags: [Mobile Auth]
 *     summary: Huella — el texto del permiso que la persona acepta con su PIN
 *     description: "Con `X-Dactilar-Caja`. La caja manda el `sha256` al empezar el alta (`consentimientoSha256`); el texto trae la versión del aviso de privacidad publicado."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ version, texto, sha256 }" }
 *       422: { description: "HUELLA_APARATO o HUELLA_SESION (la sesión es de otra sucursal)" }
 */
router.get('/venues/:venueId/dactilar/permiso', ...dactilar, validateRequest(permisoSchema), dactilarMobileController.permiso)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar:
 *   get:
 *     tags: [Mobile Auth]
 *     summary: Huella — la lista de huellas de la sucursal para esta caja
 *     description: "Con `X-Dactilar-Caja`. Con `?version=` igual a la vigente, `{ version, sinCambios: true }`; si no, `{ version, total, huellas }`: `total` son las huellas vigentes de la sucursal; si trae menos `huellas` que `total` (una plantilla que no se pudo descifrar, o más del tope) la lista está incompleta y la caja no la sella."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "La lista o «sin cambios»" }
 *       422: { description: "HUELLA_APARATO (de la caja: sin activar, retirada, con otro secreto, o la sesión se cerró) o HUELLA_SESION (la sesión es de otra sucursal: ahora no; la caja conserva su secreto)" }
 *       503: { description: "HUELLA_REINTENTA" }
 */
router.get('/venues/:venueId/dactilar', ...dactilar, validateRequest(huellasSchema), dactilarMobileController.huellas)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/dactilar/{staffVenueId}:
 *   delete:
 *     tags: [Mobile Auth]
 *     summary: Huella — quitar desde la caja la huella que se vio (`?revision=`)
 *     description: "Con `X-Dactilar-Caja`."
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: "{ quitada: true } o { quitada: false, motivo: 'ya-no-estaba' | 'cambio' }" }
 *       422: { description: "HUELLA_APARATO o HUELLA_SESION (la sesión es de otra sucursal)" }
 *       503: { description: "HUELLA_REINTENTA" }
 */
router.delete(
  '/venues/:venueId/dactilar/:staffVenueId',
  ...dactilar,
  validateRequest(quitarSchema), // antes del permiso: una petición sin `revision` no gasta la autorización del gerente
  checkPermission('teams:update'),
  dactilarMobileController.quitar,
)

// ============================================================================
// TIME CLOCK (Reloj Checador)
// PIN-based identification - no JWT required
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/identify:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Identify staff by PIN
 *     description: |
 *       Identify a staff member by their PIN and return their current time entry status.
 *       This is the first step in the time clock flow.
 *
 *       **Flow:**
 *       1. User enters PIN
 *       2. Call this endpoint to identify staff and get status
 *       3. Based on `currentEntry`:
 *          - null → Show "Iniciar turno" button
 *          - exists with status CLOCKED_IN → Show "Cerrar turno" / "Tomar descanso"
 *          - exists with status ON_BREAK → Show "Terminar descanso"
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - pin
 *             properties:
 *               pin:
 *                 type: string
 *                 description: Staff PIN (4-10 digits)
 *     responses:
 *       200:
 *         description: Staff identified
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 staff:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *                     role:
 *                       type: string
 *                     roleDisplayName:
 *                       type: string
 *                       description: El puesto como lo llama el negocio; falta si no se pudo leer
 *                 currentEntry:
 *                   type: object
 *                   nullable: true
 *                   description: Current active time entry (null if not clocked in)
 *                   properties:
 *                     id:
 *                       type: string
 *                     status:
 *                       type: string
 *                       enum: [CLOCKED_IN, ON_BREAK]
 *                     clockInTime:
 *                       type: string
 *                       format: date-time
 *                     isOnBreak:
 *                       type: boolean
 *                     vigenteHasta:
 *                       type: string
 *                       format: date-time
 *                       nullable: true
 *                       description: Cuándo lo cerrará el sistema si nadie marca la salida; null si el negocio apagó la salida olvidada
 *                 leidoEn:
 *                   type: number
 *                   description: Cuándo se leyó (microsegundos, reloj de la base); se compara con el `ahora` de `registrar`
 *       401:
 *         description: Invalid PIN
 */
router.post('/venues/:venueId/time-clock/identify', exigirAparatoDeLaSucursal, pinLoginRateLimiter, timeEntryMobileController.identifyByPin)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/registrar:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Registra una checada que la caja guardó con su llave (con o sin internet)
 *     description: |
 *       Sin sesión y sin PIN: `firma` es la que contestó `identify` a un aparato registrado, y dice de quién es. La misma `llave` dos veces
 *       es la misma checada (200 con `repetida: true`). `yaTerminada: true` si es una entrada cuyo turno ya acabó, sea la primera vez o no.
 *       Toda respuesta trae cómo quedó la persona en `ahora` (en un rechazo, `details.ahora`): `turno` (null si no está adentro; con `timeEntryId`, `clockInTime`, `llaveEntrada`,
 *       `descanso` y `vigenteHasta`) y `leidoEn`. De dos respuestas, también la de `identify`, vale la de `leidoEn` mayor.
 *       Un rechazo dice además a qué hora se tocó, con el reloj de aquí (`details.hora`).
 *       La hora es la del toque; si no se puede saber, 422 y no se guarda.
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [tipo, llave, firma, ocurrioAt]
 *             properties:
 *               tipo: { type: string, enum: [ENTRADA, SALIDA, INICIO_DESCANSO, FIN_DESCANSO] }
 *               llave: { type: string, format: uuid }
 *               firma: { type: string }
 *               ocurrioAt: { type: string, format: date-time }
 *               edadMs: { type: integer, description: "Cuánto esperó en la caja, con su reloj monotónico" }
 *               timeEntryId: { type: string, description: "La entrada de la que habla, o `llaveEntrada`; sin ninguna, la del turno" }
 *               llaveEntrada: { type: string, format: uuid }
 *               entradaDeAntes: { type: string, format: uuid, description: "En una SALIDA con `timeEntryId`: la llave de la entrada que tocó ahí justo antes. La salida es del último de los dos que empezó" }
 *               descanso: { type: string, description: "En FIN_DESCANSO, el que la caja conoce: su id, o la llave con que lo inició" }
 *               sinEsperar: { type: boolean, description: "La app acepta `guardado: true` sin `timeEntryId`: el toque de descanso espera en el servidor a que suba su entrada" }
 *               nota: { type: string }
 *               checkInPhoto: { type: string, description: "JPEG en base64" }
 *     responses:
 *       201: { description: Registrada }
 *       200: { description: Ya estaba registrada }
 *       403: { description: ATTENDANCE_DISABLED }
 *       404: { description: "ENTRADA_NO_ENCONTRADA o DESCANSO_NO_ENCONTRADO" }
 *       409: { description: "YA_TIENE_ENTRADA, ENTRADA_SE_ENCIMA, YA_TIENE_SALIDA (`details.timeEntryId` dice de qué turno), SALIDA_SE_ENCIMA, LLAVE_REUSADA, PERSONA_DADA_DE_BAJA, DESCANSO_POR_REVISAR o CHECADA_EN_PROCESO" }
 *       422: { description: "FIRMA_INVALIDA, HORA_FUERA_DE_RANGO o SALIDA_ANTES_DE_ENTRADA" }
 */
// Sin límite propio a propósito: la firma no se adivina, y una caja que vuelve de un día sin internet sube todo de golpe.
router.post('/venues/:venueId/time-clock/registrar', validateRequest(checadaDelPosSchema), timeEntryMobileController.registrar)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/registrar-juntas:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Registra, en orden, lo que la caja tiene por subir de una persona
 *     description: |
 *       Cada una es el cuerpo de `registrar`, con su firma, y se guarda igual. La respuesta trae, en el mismo orden, `llave`, `status` y `cuerpo` como los
 *       habría contestado `registrar`; el `ahora` de la última cuenta todo lo anterior. Si de una no se sabe cómo quedó, la lista termina antes de
 *       ella: ésa y las que siguen se mandan otra vez.
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [checadas]
 *             properties:
 *               checadas: { type: array, minItems: 1, maxItems: 50, items: { type: object } }
 *     responses:
 *       200: { description: Qué pasó con cada una }
 */
router.post(
  '/venues/:venueId/time-clock/registrar-juntas',
  validateRequest(checadasDelPosSchema),
  timeEntryMobileController.registrarJuntas,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/clock-in:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Clock in (by PIN)
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - pin
 *             properties:
 *               pin:
 *                 type: string
 *               jobRole:
 *                 type: string
 *               checkInPhotoUrl:
 *                 type: string
 *               latitude:
 *                 type: number
 *               longitude:
 *                 type: number
 *     responses:
 *       201:
 *         description: Clocked in successfully
 *       400:
 *         description: Already clocked in
 *       401:
 *         description: Invalid PIN
 */
router.post('/venues/:venueId/time-clock/clock-in', exigirAparatoDeLaSucursal, pinLoginRateLimiter, timeEntryMobileController.clockIn)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/clock-out:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Clock out (by PIN)
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - pin
 *             properties:
 *               pin:
 *                 type: string
 *               timeEntryId:
 *                 type: string
 *                 description: "Opcional: el turno que muestra la caja (`currentEntry.id` de identify). Si ya no es el abierto, 409 y no se cierra nada."
 *               checkOutPhotoUrl:
 *                 type: string
 *               latitude:
 *                 type: number
 *               longitude:
 *                 type: number
 *     responses:
 *       200:
 *         description: Clocked out successfully
 *       400:
 *         description: Not clocked in
 *       401:
 *         description: Invalid PIN
 *       409:
 *         description: "TURNO_YA_CERRADO: con `timeEntryId`, ese turno ya no es el abierto (ya se cerró, o hay otro). Opcional: `clockOutTime` (ISO), la hora en que se cerró ese turno, si se conoce."
 */
router.post('/venues/:venueId/time-clock/clock-out', exigirAparatoDeLaSucursal, pinLoginRateLimiter, timeEntryMobileController.clockOut)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/break/start:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Start break (by PIN)
 */
router.post('/venues/:venueId/time-clock/break/start', exigirAparatoDeLaSucursal, pinLoginRateLimiter, timeEntryMobileController.startBreak)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/time-clock/break/end:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: End break (by PIN)
 */
router.post('/venues/:venueId/time-clock/break/end', exigirAparatoDeLaSucursal, pinLoginRateLimiter, timeEntryMobileController.endBreak)

// ============================================================================
// DEVICE REGISTRATION (Push Notifications)
// Authenticated endpoints
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/devices/register:
 *   post:
 *     tags: [Mobile - Push Notifications]
 *     summary: Register device for push notifications
 *     description: |
 *       Register an FCM token for push notifications.
 *       Call this after login and whenever the FCM token is refreshed.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - token
 *               - platform
 *             properties:
 *               token:
 *                 type: string
 *                 description: FCM registration token
 *               platform:
 *                 type: string
 *                 enum: [IOS, ANDROID, WEB]
 *               deviceModel:
 *                 type: string
 *                 description: Device model (e.g., "iPhone 15 Pro")
 *               osVersion:
 *                 type: string
 *                 description: OS version (e.g., "iOS 17.2")
 *               appVersion:
 *                 type: string
 *                 description: App version (e.g., "1.0.0")
 *               bundleId:
 *                 type: string
 *                 description: App bundle ID
 *     responses:
 *       200:
 *         description: Device registered successfully
 *       401:
 *         description: Authentication required
 */
router.post('/devices/register', authenticateTokenMiddleware, pushMobileController.registerDevice)

/**
 * @openapi
 * /api/v1/mobile/devices/unregister:
 *   post:
 *     tags: [Mobile - Push Notifications]
 *     summary: Unregister device (on logout)
 *     description: Remove the FCM token to stop receiving push notifications.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - token
 *             properties:
 *               token:
 *                 type: string
 *                 description: FCM registration token to unregister
 *     responses:
 *       200:
 *         description: Device unregistered successfully
 */
router.post('/devices/unregister', pushMobileController.unregisterDevice)

/**
 * @openapi
 * /api/v1/mobile/devices:
 *   get:
 *     tags: [Mobile - Push Notifications]
 *     summary: Get my registered devices
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: List of registered devices
 */
router.get('/devices', authenticateTokenMiddleware, pushMobileController.getMyDevices)

/**
 * @openapi
 * /api/v1/mobile/push/test:
 *   post:
 *     tags: [Mobile - Push Notifications]
 *     summary: Send test push notification
 *     description: Send a test push notification to all devices of the authenticated user
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *                 description: Notification title (optional)
 *               body:
 *                 type: string
 *                 description: Notification body (optional)
 *     responses:
 *       200:
 *         description: Test notification sent
 */
router.post('/push/test', authenticateTokenMiddleware, pushMobileController.sendTestPush)

// ============================================================================
// CUSTOMERS (for POS app)
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/customers:
 *   get:
 *     tags: [Mobile - Customers]
 *     summary: List customers for a venue
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: pageSize
 *         schema: { type: integer, default: 20, maximum: 100 }
 *       - in: query
 *         name: limit
 *         description: Alias de pageSize (clientes viejos). Tope 100. Si vienen los dos, gana pageSize.
 *         schema: { type: integer }
 *       - in: query
 *         name: search
 *         description: Teléfono (se comparan dígitos; 52/521 sobrantes se ignoran) o palabras de nombre/apellido/correo, sin acentos ni mayúsculas. Con más de 5000 coincidencias se paginan las más nuevas, meta.totalCount = las alcanzables (5000), meta.totalMatches = el total exacto y meta.searchCapped = true.
 *         schema: { type: string }
 *       - in: query
 *         name: sortBy
 *         schema:
 *           type: string
 *       - in: query
 *         name: sortOrder
 *         schema:
 *           type: string
 *           enum: [asc, desc]
 *     responses:
 *       200:
 *         description: "{ data, meta: { totalCount, pageSize, currentPage, totalPages, hasNextPage, hasPrevPage, totalMatches?, searchCapped? } } — totalMatches y searchCapped sólo vienen cuando la búsqueda se topó en 5000."
 */
router.get('/venues/:venueId/customers', authenticateTokenMiddleware, checkPermission('customers:read'), getCustomersMobile)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/customers:
 *   post:
 *     tags: [Mobile - Customers]
 *     summary: Create a new customer
 *     description: >
 *       `Idempotency-Key` opcional: con la misma llave y el mismo cuerpo contesta lo que ya hizo (mismo cliente), sin pedir otro PIN.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         schema:
 *           type: string
 *       - in: path
 *         name: venueId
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
 *               firstName:
 *                 type: string
 *               lastName:
 *                 type: string
 *               phone:
 *                 type: string
 *               email:
 *                 type: string
 *     responses:
 *       201:
 *         description: Customer created
 */
router.post(
  '/venues/:venueId/customers',
  authenticateTokenMiddleware,
  conClave, // hz:95925cb6:D3: antes del permiso, para que repetir no pida otro PIN de gerente
  checkPermission('customers:create'),
  customerController.createCustomer,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/customers/{customerId}:
 *   put:
 *     tags: [Mobile - Customers]
 *     summary: Editar los datos de contacto de un cliente desde el POS
 *     description: >
 *       Mismo servicio que el dashboard; responde sólo datos de contacto. Exige `customers:update` (gerente para arriba por default;
 *       acepta el PIN de gerente con `X-Permission-Override`). Sólo nombre, apellido, teléfono y correo.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200: { description: Cliente actualizado }
 *       400: { description: 'Datos inválidos, o code CUSTOMER_PHONE_TAKEN / CUSTOMER_EMAIL_TAKEN' }
 *       403: { description: Sin permiso (con `overridable` si el negocio tiene el PIN de gerente) }
 *       404: { description: El cliente no es de este negocio }
 */
router.put(
  '/venues/:venueId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('customers:update'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  descartarContactoVacio,
  validateRequest(MobileUpdateCustomerSchema),
  updateCustomerContact,
)

/**
 * hz:0e9fdf20:D1 (R16): al elegir a la clienta, la caja pregunta si trae hoy un anticipo sin descontar. Es un aviso y siempre contesta una
 * lista. `orders:create`, el mismo permiso con que se va a vender: quien no ve reservaciones también tiene que enterarse.
 */
router.get(
  '/venues/:venueId/customers/:customerId/unused-deposits',
  authenticateTokenMiddleware,
  checkPermission('orders:create'),
  getUnusedDeposits,
)

// ─── CREDIT PACKS (prepaid packages — sell in person / redeem at the POS) ───
// List a venue's active packs (optionally ?productId= to only those including it).
router.get(
  '/venues/:venueId/credit-packs',
  authenticateTokenMiddleware,
  checkPermission('creditPacks:read'),
  creditPackMobileController.listPacks,
)
// A customer's active, non-expired credit balances.
router.get(
  '/venues/:venueId/customers/:customerId/credit-balance',
  authenticateTokenMiddleware,
  checkPermission('creditPacks:read'),
  creditPackMobileController.getBalance,
)
// Sell a pack to a customer in person (paid through the POS, not Stripe).
// `creditPacks:sell`, NO `:create` — esta ruta vende un paquete YA existente; `:create`
// es la llave de crear uno nuevo en el CATÁLOGO (precio y sesiones) desde el dashboard.
router.post(
  '/venues/:venueId/credit-packs/:packId/sell',
  authenticateTokenMiddleware,
  checkPermission('creditPacks:sell'),
  creditPackMobileController.sellPack,
)
// Redeem one credit from a balance.
// `creditPacks:redeem`, NO `:update` — descontar la clase que el socio ya pagó no puede
// costar el permiso de editarle el precio al paquete (founder, 2026-08-16).
router.post(
  '/venues/:venueId/credit-balances/:balanceId/redeem',
  authenticateTokenMiddleware,
  loSuyoYaHecho('REDEEM', transaction => ({ success: true, transaction })), // antes del permiso: repetir no pide otro PIN
  checkPermission('creditPacks:redeem'),
  creditPackMobileController.redeemCredit,
)

// ─── TARJETAS DE REGALO (fase 1a) ───
// Contrato para las apps: docs/superpowers/plans/2026-10-14-tarjetas-de-regalo-contrato-api-1b.md (workspace).
// Sólo con internet (spec §10): ninguna tiene intent de cola. Sólo VENDER pide el plan (R9): cobrar con saldo, consultar,
// regresar el saldo y cancelar una venta siguen funcionando aunque el negocio baje de plan (spec §6).
// Orden: autenticar → validar (español) → permiso exacto → [plan | límite de intentos | propiedad de mesa] → controller.
router.get(
  '/venues/:venueId/gift-cards/settings',
  authenticateTokenMiddleware,
  validateRequest(giftCardVenueSchema),
  checkPermission('giftCards:read'),
  giftCardSaleController.getSettings,
)
// Founder, 3-nov-2026: administrador para arriba las prende también desde el POS. Mismo servicio que el panel; apagar sigue en el panel.
router.post(
  '/venues/:venueId/gift-cards/settings/turn-on',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.turnOnSchema),
  checkPermission('giftCards:enable'),
  exigirPlanDeTarjetas,
  giftCardSaleController.turnOn,
)
router.post(
  '/venues/:venueId/gift-cards/orders',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.createGiftCardOrderSchema),
  // Permisos 4e-3 (hz:1c2e2347:D7): sin `giftCards:sell`, el PIN del gerente atado a ESTA venta y a su total (después de validar: la
  // llave lee `sobres`). El servicio lo gasta en la transacción que crea la venta. Sin `autorizacion`, la cadena de hoy.
  conAutorizacionAtada(['giftCards:sell'], req => llaveDeVenderTarjetas(req.body.idempotencyKey, centavosDeLaVenta(req.body.sobres))),
  exigirPlanDeTarjetas,
  giftCardMobileController.createOrder,
)
// A3 (cierre): POST con el código en el CUERPO. En la query lo escribían sin tapar la bitácora (`checkPermission`) y la base
// (`PermissionOverride.consumedRoute`); `redactUrlSecrets` sólo cubría el log. Ninguna app la usaba todavía.
router.post(
  '/venues/:venueId/gift-cards/lookup',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.lookupSchema),
  checkPermission('giftCards:read'),
  ...giftCardLookupRateLimiters,
  giftCardMobileController.lookup,
)
router.get(
  '/venues/:venueId/gift-cards/payments/:idempotencyKey',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.paymentByKeySchema),
  checkPermission('giftCards:redeem'),
  giftCardMobileController.getPaymentByKey,
)
// hz:a029cb6b:D26: cerrar un cobro con saldo en duda antes de soltar su venta (premio combo): después ya no se puede cobrar con esa llave.
router.post(
  '/venues/:venueId/gift-cards/payments/:idempotencyKey/close',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.paymentByKeySchema),
  checkPermission('giftCards:redeem'),
  giftCardMobileController.closePaymentByKey,
)
// Cobrar con saldo y regresarlo son de CAJA, como `/orders/:orderId/pay`: con la propiedad de mesa encendida, la caja
// liquida (y deshace su propio cobro con saldo en) un cheque ajeno con `tables:pay-any`, sin ganar el derecho a editarlo.
// Nota 1 del coordinador: un código que no existe responde 404, así que cobrar lleva su límite de intentos FALLIDOS (sólo
// cuentan las respuestas ≥ 400; un cobro que sale bien nunca gasta el tope).
router.post(
  '/venues/:venueId/orders/:orderId/pay-gift-card',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.payGiftCardSchema),
  checkPermission('giftCards:redeem'),
  ...giftCardPayFailureRateLimiters,
  checkTableOwnership('order', PAYMENT_OWNERSHIP_OVERRIDES, { pinDeMesaAjena: true }),
  giftCardMobileController.payWithBalance,
)
// S2b (Q58, Q61): una venta de mostrador nace y se cobra con saldo en UNA transacción. Crear la cuenta es crear una venta
// (`orders:create`, con los candados de promociones de `POST /orders`); cobrar con saldo, `giftCards:redeem`. Los fallos gastan
// el MISMO contador que `pay-gift-card` (la misma instancia): un código que no existe es un 404 en las dos.
router.post(
  '/venues/:venueId/gift-cards/pay-new-order',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.payNewOrderSchema),
  checkPermission('orders:create'),
  checkPermission('giftCards:redeem'),
  // Unión con develop (S9): esta venta también puede regalar (`isCortesia`, descuento COMP); pide `orders:comp` como `POST /orders`.
  checkCortesiaPermissionIfPresent,
  checkCuponPermissionIfPresent,
  // D4 (hz:f34960c5:D4): un % o fijo de catálogo con «Requiere aprobación» pide `tpv-orders:discount` (PIN de gerente incluido).
  checkAprobacionDelDescuento,
  checkPromotionGuardsIfPresent,
  ...giftCardPayFailureRateLimiters,
  giftCardMobileController.payNewOrder,
)
router.post(
  '/venues/:venueId/orders/:orderId/gift-balance-return-and-cancel',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.operationKeyOnOrderConPinSchema),
  // Permisos 4e-2 (hz:1c2e2347:D7): sin `autorizacion`, el `checkPermission` de hoy; con ella, el PIN atado a esta cuenta y a su tope.
  conAutorizacionAtada(['giftCards:redeem'], req => llaveDeRegresarSaldo(req.params.orderId, req.body.hastaCentavos)),
  checkTableOwnership('order', PAYMENT_OWNERSHIP_OVERRIDES),
  giftCardMobileController.returnBalanceAndCancel,
)
router.post(
  '/venues/:venueId/gift-cards/orders/:orderId/cancel-sale',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.operationKeyOnOrderConAutorizacionSchema),
  // Permisos 4e-3 (hz:1c2e2347:D7): sin `giftCards:manage`, el PIN del gerente atado a ESTA venta y a la `operationKey` de la ventana. El
  // servicio lo gasta sólo si bloquea algo. Sin `autorizacion`, el `checkPermission` de hoy.
  conAutorizacionAtada(['giftCards:manage'], req => llaveDeCancelarVentaDeTarjetas(req.params.orderId, req.body.operationKey)),
  giftCardSaleController.cancelSale,
)
// F6: liberar exige `confirmacionNoDevuelto: true`; un timeout de la terminal no prueba que el dinero no salió.
router.post(
  '/venues/:venueId/gift-cards/orders/:orderId/release-cancel',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.liberarCancelacionConAutorizacionSchema),
  // Permisos 4e-3 (hz:1c2e2347:D7): igual que `cancel-sale`, con su propia llave: el PIN de cancelar no libera, ni al revés.
  conAutorizacionAtada(['giftCards:manage'], req => llaveDeLiberarCancelacionDeTarjetas(req.params.orderId, req.body.operationKey)),
  giftCardSaleController.releaseCancel,
)
// 1b S4: el detalle de la cuenta (sin códigos; su GET es la patada de la entrega, Q17/Q36), reenviar al mismo destino y mostrar el
// código el mismo día (cajero). Lo de GERENTE —cambiar el destino y mostrar el código cualquier día— va en rutas propias con
// `giftCards:manage`, porque sólo `checkPermission` honra el PIN del gerente (Q16). Las tres que muestran el código comparten
// el límite de S-5. Reenviar, revelar y teléfono + código NO van al MCP: el código no viaja por el chat.
router.get(
  '/venues/:venueId/gift-cards/orders/:orderId',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.cuentaDeTarjetasSchema),
  checkPermission('giftCards:read'),
  giftCardMobileController.getCuenta,
)
router.post(
  '/venues/:venueId/gift-cards/orders/:orderId/reveal',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.operationKeyOnOrderConAutorizacionSchema),
  // Permisos 4e-3 (hz:1c2e2347:D7): sin `giftCards:sell`, el PIN que YA se gastó en vender ESTA cuenta (la llave la arma el servidor desde
  // la orden); aquí nunca se gasta. Sin `autorizacion`, el `checkPermission` de hoy.
  conAutorizacionAtada(['giftCards:sell'], req => llaveDeLaVentaDeTarjetas(req.params.venueId, req.params.orderId), { soloAplicada: true }),
  ...giftCardRevealRateLimiters,
  giftCardMobileController.revealCuenta,
)
// 1b S5 (S-2): teléfono + código, ANTES de las rutas de `/:giftCardId`. Sin `X-Device-Id` ⇒ 400 desde el controller. Tampoco van
// al MCP: el código no viaja por el chat.
router.post(
  '/venues/:venueId/gift-cards/phone/request',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.phoneRequestSchema),
  checkPermission('giftCards:read'),
  ...giftCardPhoneRequestRateLimiters,
  giftCardMobileController.phoneRequest,
)
router.post(
  '/venues/:venueId/gift-cards/phone/verify',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.phoneVerifySchema),
  checkPermission('giftCards:read'),
  ...giftCardPhoneVerifyRateLimiters,
  giftCardMobileController.phoneVerify,
)
// Cierre A (C4): reenviar y cambiar el destino comparten con el `resend` del panel UN límite por tarjeta (5 por hora).
router.post(
  '/venues/:venueId/gift-cards/:giftCardId/resend',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.resendSchema),
  checkPermission('giftCards:sell'),
  giftCardResendRateLimiter,
  giftCardMobileController.resend,
)
router.post(
  '/venues/:venueId/gift-cards/:giftCardId/change-destination',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.changeDestinationSchema),
  checkPermission('giftCards:manage'),
  giftCardResendRateLimiter,
  giftCardMobileController.changeDestination,
)
router.post(
  '/venues/:venueId/gift-cards/:giftCardId/reveal',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.revealSchema),
  checkPermission('giftCards:sell'),
  ...giftCardRevealRateLimiters,
  giftCardMobileController.reveal,
)
router.post(
  '/venues/:venueId/gift-cards/:giftCardId/reveal-manager',
  authenticateTokenMiddleware,
  validateRequest(giftCardMobileSchemas.revealSchema),
  checkPermission('giftCards:manage'),
  ...giftCardRevealRateLimiters,
  giftCardMobileController.revealManager,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/customer-groups:
 *   get:
 *     tags: [Mobile - Customers]
 *     summary: List customer groups for a venue
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of customer groups
 */
router.get(
  '/venues/:venueId/customer-groups',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  customerGroupController.getCustomerGroups,
)

// ============================================================================
// PAYMENTS
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/fast:
 *   post:
 *     tags: [Mobile - Payments]
 *     summary: Record a fast payment (no order)
 *     description: Record a quick payment with just an amount, no order required.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [amount, method]
 *             properties:
 *               amount:
 *                 type: integer
 *                 description: Amount in cents
 *               tip:
 *                 type: integer
 *                 description: Tip in cents
 *               method:
 *                 type: string
 *                 enum: [CASH, CREDIT_CARD]
 *     responses:
 *       201:
 *         description: Payment recorded
 *       401:
 *         description: Unauthorized
 */
router.post(
  '/venues/:venueId/fast',
  authenticateTokenMiddleware,
  cajaDelCobroDelCuerpo,
  checkPermission('payments:create'),
  validateRequest(recordFastPaymentParamsSchema),
  // Redondeo de efectivo: esquema propio (el de la TPV con `cashRoundingCents`/`cashRoundingMode` dentro de `body`).
  validateRequest(recordMobileFastPaymentBodySchema),
  paymentMobileController.recordFastPayment,
)

/** GET exact cash evidence for recovery; absence never creates a replacement payment. */
router.get(
  '/venues/:venueId/payments/by-key/:idempotencyKey',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('payments:read'),
  validateRequest(cashPaymentByKeyParamsSchema),
  paymentMobileController.getCashPaymentByKey,
)

// BAJO-2 (full-testing, 15-oct-2026): el body se valida (un `customerId` numérico respondía 500). El schema nombra TODOS los
// campos que lee cada controller: `validateRequest` quita los demás.
router.post(
  '/venues/:venueId/payments/:paymentId/customer',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(attachCustomerToPaymentSchema),
  paymentMobileController.attachCustomerToPayment,
)

router.post(
  '/venues/:venueId/payments/customer',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  validateRequest(attachCustomerToLatestPaymentSchema),
  paymentMobileController.attachCustomerToLatestPayment,
)

/**
 * GET /api/v1/mobile/venues/:venueId/payments/:paymentId/loyalty
 * Sello de la venta de ese pago para su cliente principal (spec 2026-10-14 §3.1). Sólo lee.
 * data: { stampsEnabled, stamped, reason, stampsEarned, stampsRequired, rewardReady, saleCard } | null
 * Sin checkFeatureAccess a propósito: un negocio sin el plan recibe `stampsEnabled: false` y la app no pinta nada.
 */
router.get(
  '/venues/:venueId/payments/:paymentId/loyalty',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  paymentMobileController.getPaymentLoyalty,
)

// ============================================================================
// TERMINAL PAYMENTS (Socket.IO Bridge)
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * POST /api/v1/mobile/venues/:venueId/terminal-payment
 * Send payment request to a TPV terminal via Socket.IO.
 * Long-polls until terminal responds (max 60s).
 */
router.post(
  '/venues/:venueId/terminal-payment',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  terminalPaymentMobileController.sendTerminalPayment,
)

/**
 * POST /api/v1/mobile/venues/:venueId/terminal-payment/cancel
 * Cancel a pending terminal payment. Sends cancel signal to TPV.
 * requestId ensures TPV only cancels if still on THAT payment (idempotency).
 */
router.post(
  '/venues/:venueId/terminal-payment/cancel',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  terminalPaymentMobileController.cancelTerminalPayment,
)

/**
 * POST /api/v1/mobile/venues/:venueId/terminals/:terminalId/print-receipt
 * Print a receipt on a connected TPV terminal.
 */
router.post(
  '/venues/:venueId/terminals/:terminalId/print-receipt',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  terminalPaymentMobileController.printReceiptOnTerminal,
)

/**
 * POST /api/v1/mobile/venues/:venueId/terminals/:terminalId/refund-request
 * Abrir en una terminal conectada la devolución de un cobro con tarjeta.
 * Pide `payments:refund` —el mismo permiso que reembolsar desde el POS—, no
 * `payments:create`: quien no puede devolver aquí tampoco puede mandarlo al
 * aparato para que lo devuelvan por él.
 */
router.post(
  '/venues/:venueId/terminals/:terminalId/refund-request',
  authenticateTokenMiddleware,
  checkPermission('payments:refund'),
  terminalPaymentMobileController.requestRefundOnTerminal,
)

/**
 * POST /api/v1/mobile/venues/:venueId/terminal-payment/:requestId/release
 * Free a terminal stuck BUSY by a charge that never got an answer (UNKNOWN). Money-safe: if a
 * card payment exists the request is closed as COMPLETED and NOT released. The watchdog also
 * frees it on its own once the terminal is back + 2 min; this is the manager's shortcut.
 * Releasing WITHOUT a declaration needs `tpv:update` (MANAGER+, managing the terminal). DECLARING «no se cobró» (the
 * `UNCHARGED_VERIFIED` statement) passes with `payments:create` or `payments:reconcile-uncharged`: see `permisoDeLiberacion`.
 */
router.post(
  '/venues/:venueId/terminal-payment/:requestId/release',
  authenticateTokenMiddleware,
  // A5 · Fix round 1 (I-1): la pertenencia al venue va ANTES de la cubeta, como en `permission-overrides` y en «no presentó
  // tarjeta». Sin esto, un token de CUALQUIER organización quemaba la cubeta del PIN de gerente de otro negocio.
  requireVenueMembership,
  // A5 (Codex plan-r1-3): la MISMA cubeta que el PIN de gerente, contando SÓLO los cuerpos con `supervisorPin` (429 por HTTP).
  ...noInstrumentPinRateLimiter,
  permisoDeLiberacion,
  terminalPaymentMobileController.releaseTerminalPayment,
)

/**
 * GET /api/v1/mobile/venues/:venueId/terminal-payment/:requestId
 * Status of a terminal payment request — recovery after a dropped long-poll /
 * timeout. Trichotomy: terminal status / IN_PROGRESS / 404 NOT_FOUND. Clients
 * MUST call this before retrying a timed-out charge (never blind-retry money).
 */
router.get(
  '/venues/:venueId/terminal-payment/:requestId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  terminalPaymentMobileController.getTerminalPaymentStatus,
)

/**
 * GET /api/v1/mobile/venues/:venueId/terminals/online
 * List terminals currently connected via Socket.IO.
 *
 * Pide `payments:create` —el mismo permiso que mandar el cobro a la terminal—,
 * no `tpv:read`: ver qué aparato está prendido es parte de COBRAR, no de
 * ADMINISTRAR terminales (listarlas y ver su salud desde el dashboard). Con
 * `tpv:read` un CASHIER, cuyo trabajo es justamente cobrar, recibía «No tienes
 * permiso» a media pantalla de propina porque la app consulta esta ruta sola.
 */
router.get(
  '/venues/:venueId/terminals/online',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  terminalPaymentMobileController.getOnlineTerminals,
)

// ============================================================================
// PRODUCTS
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/products
 * List all active, non-deleted products with category, inventory, modifierGroups.
 */
router.get('/venues/:venueId/products', authenticateTokenMiddleware, checkPermission('menu:read'), productMobileController.listProducts)

/**
 * POST /api/v1/mobile/venues/:venueId/products
 * Create a new product.
 */
// 🔴 `tpv-products:write`, el permiso que el catálogo declara literal como "crear
// productos al vuelo (Scan & Go)" y que hasta hoy NO RESOLVÍA A NADA: se le daba a
// MANAGER+ y esta ruta —la del diálogo "Crear nuevo" del escáner— pedía `menu:create`.
// Un rol personalizado con el toggle de Scan & Go encendido recibía 403 con la captura
// ya hecha. `menu:create` lo implica (puente), así que nadie que administre el menú
// pierde el alta. El alta de catálogo del back-office se queda en `menu:create`.
router.post(
  '/venues/:venueId/products',
  authenticateTokenMiddleware,
  // hz:310453f8:D14: antes del permiso, para que repetir un alta cuya respuesta se perdió no cree otra ni pida otro PIN.
  conClave,
  checkPermission('tpv-products:write'),
  altaSinCosto(),
  productMobileController.createProduct,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/products/:productId
 * Update product fields.
 */
router.put(
  '/venues/:venueId/products/:productId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  edicionSinCosto(),
  productMobileController.updateProduct,
)

/**
 * DELETE /api/v1/mobile/venues/:venueId/products/:productId
 * Soft delete a product (sets deletedAt + active=false).
 */
router.delete(
  '/venues/:venueId/products/:productId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  productMobileController.deleteProduct,
)

// ============================================================================
// CATEGORIES
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/categories
 * List all active categories ordered by displayOrder.
 */
router.get(
  '/venues/:venueId/categories',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  categoryMobileController.listCategories,
)

/**
 * POST /api/v1/mobile/venues/:venueId/categories
 * Create a new category (generates slug from name).
 */
router.post(
  '/venues/:venueId/categories',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  categoryMobileController.createCategory,
)

/**
 * PATCH /api/v1/mobile/venues/:venueId/categories/:categoryId
 * Update a category.
 */
router.patch(
  '/venues/:venueId/categories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  categoryMobileController.updateCategory,
)

/**
 * DELETE /api/v1/mobile/venues/:venueId/categories/:categoryId
 * Eliminar una categoría. Con productos o subcategorías vivas sólo la apaga (apps viejas); con `?explain=true` la rechaza con su porqué.
 */
router.delete(
  '/venues/:venueId/categories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  categoryMobileController.deleteCategory,
)

// ============================================================================
// DISCOUNTS
//
// 🔴 Estas rutas llevaban SÓLO `requireVenueMembership`: cualquier miembro del
// venue —mesero, cocinero o VIEWER— podía crear, editar y borrar los descuentos
// del negocio desde el POS, mientras la gemela de /dashboard sí exigía
// `discounts:create/update/delete`. El POS era la puerta de atrás al mismo
// catálogo. Mismos nombres que /dashboard: un permiso se espeja EXACTO o el
// mismo usuario puede en un cliente y no en el otro.
// El mostrador NO pierde nada: leer descuentos para aplicarlos sigue siendo
// `discounts:read` + `discounts:apply`, que CASHIER y WAITER ya traen.
// ============================================================================

router.get(
  '/venues/:venueId/discounts',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('discounts:read'),
  discountMobileController.listDiscounts,
)
router.post(
  '/venues/:venueId/discounts',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('discounts:create'),
  discountMobileController.createDiscount,
)
router.put(
  '/venues/:venueId/discounts/:discountId',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('discounts:update'),
  discountMobileController.updateDiscount,
)
router.delete(
  '/venues/:venueId/discounts/:discountId',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('discounts:delete'),
  discountMobileController.deleteDiscount,
)

// ============================================================================
// COUPONS
//
// 🔴 Mismo hueco que descuentos: sin `checkPermission`, cualquier miembro creaba
// y borraba cupones del negocio. `validate` es el gesto del COBRO (comprobar un
// código con el cliente enfrente) → `coupons:redeem`, que CASHIER y WAITER ya
// tienen; no `coupons:create`, que administra el catálogo.
// ============================================================================

router.get(
  '/venues/:venueId/coupons',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('coupons:read'),
  couponMobileController.listCoupons,
)
router.post(
  '/venues/:venueId/coupons',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('coupons:create'),
  couponMobileController.createCoupon,
)
router.put(
  '/venues/:venueId/coupons/:couponId',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('coupons:update'),
  couponMobileController.updateCoupon,
)
router.delete(
  '/venues/:venueId/coupons/:couponId',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('coupons:delete'),
  couponMobileController.deleteCoupon,
)
router.post(
  '/venues/:venueId/coupons/validate',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('coupons:redeem'),
  couponMobileController.validateCoupon,
)

// ============================================================================
// UPSELL "¿Algo más?"
//
// 🔴 `checkFeatureAccess('UPSELL')` va PRIMERO a propósito: su 403 lleva
// `featureCode` en el cuerpo, y el POS borra su caché de reglas SÓLO cuando ve ese
// campo. Un 403 de permisos no lo trae, así que no apaga la función en un local
// que sí la paga (spec R3).
//
// Las impresiones NO llevan feature gate: son analítica fuego-y-olvido y un 403
// ahí sólo generaría ruido en el log de un POS que ya dejó de mostrar tarjetas.
// ============================================================================

// 🔴 El permiso va ANTES del candado de plan, no al revés.
//
// Dos razones, y las dos importan:
//  1. Al revés, un extraño que no es de este local recibe primero la respuesta
//     del PLAN — o sea, se entera de qué contrata un negocio ajeno antes de que
//     se le diga que no pertenece. Es la fuga "feature-antes-de-permiso" que ya
//     está identificada en la plataforma; aquí no se agrega otra.
//  2. El POS borra su tabla cacheada SÓLO ante un 403 con `featureCode`. Con este
//     orden, ese cuerpo lo produce únicamente el candado de plan de verdad: a un
//     mesero sin permiso se le niega sin `featureCode` y el local conserva sus
//     sugerencias en lugar de apagarlas por una confusión de roles.
router.get(
  '/venues/:venueId/upsell-rules',
  authenticateTokenMiddleware,
  checkPermission('upsells:read'),
  checkFeatureAccess('UPSELL'),
  upsellMobileController.listUpsellRules,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/promotions:
 *   get:
 *     tags: [Mobile - Promotions]
 *     summary: Promociones del POS (vigentes y próximas) y, para la tablet que lo entiende, el carrusel de la pantalla del cliente
 *     description: |
 *       `active` y `upcoming` son el catálogo de siempre (vigentes ahora y las que abren en las próximas 4 horas); no
 *       cambian. `timezone` y `fetchedAt` son aditivos y van para todos.
 *
 *       **Carrusel (sólo POS_ANDROID con binding exacto por `X-Device-Id` y versión de diseño ≥ 2):** `carousel`,
 *       `carouselTruncated`, `carouselEvaluated`, `carouselStatus` y `fingerprints.promotions`. Si el carrusel falla,
 *       la ruta NO falla: `active`/`upcoming` salen igual y `carouselStatus` es `failed`, sin `carousel` (ausente ≠
 *       vacío). Con carrusel, `timezone` es la zona con que se calculó su huella.
 *
 *       `requireVenueMembership` va ANTES del candado de plan (`PROMOTIONS`) por la misma razón documentada arriba
 *       para upsell: un extraño no se entera del plan de un negocio ajeno antes de que se le diga que no pertenece.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-Id
 *         required: false
 *         schema: { type: string, maxLength: 64 }
 *         description: El `deviceUid` del aparato. Sólo con él (y binding POS_ANDROID versión ≥ 2) viaja el carrusel.
 *     responses:
 *       200:
 *         description: Catálogo de promociones (y el carrusel, si aplica)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   required: [active, upcoming, timezone, fetchedAt]
 *                   properties:
 *                     active: { type: array, items: { type: object }, description: Vigentes ahora (sin cambios) }
 *                     upcoming: { type: array, items: { type: object }, description: Abren en ≤ 4 h, con `startsAt` (sin cambios) }
 *                     timezone: { type: string, example: America/Mexico_City, description: La zona CRUDA del venue; con carrusel, la de su huella }
 *                     fetchedAt: { type: string, format: date-time, description: Hora del servidor al responder }
 *                     carousel:
 *                       type: array
 *                       description: Sólo POS_ANDROID con versión de diseño ≥ 2 y carouselStatus ok. ≤ 50 tarjetas, en orden de descarga
 *                       items:
 *                         type: object
 *                         properties:
 *                           id: { type: string }
 *                           name: { type: string }
 *                           displayOrder: { type: integer }
 *                           presentationRank: { type: integer, description: Orden de presentación 0..n-1 (la tablet no compara cadenas) }
 *                           schedule:
 *                             type: object
 *                             properties:
 *                               daysOfWeek: { type: array, items: { type: integer } }
 *                               timeFrom: { type: string, nullable: true }
 *                               timeUntil: { type: string, nullable: true }
 *                               validFrom: { type: string, format: date-time, nullable: true }
 *                               validUntil: { type: string, format: date-time, nullable: true }
 *                           displayPriceCents: { type: integer, nullable: true, description: Sólo si el precio cobrado es demostrable }
 *                           displayBadge: { type: string, nullable: true, example: 2x1 }
 *                           photo:
 *                             type: object
 *                             nullable: true
 *                             properties:
 *                               url: { type: string }
 *                               version: { type: string }
 *                     carouselTruncated: { type: boolean, description: Sólo POS_ANDROID versión ≥ 2. Se topó un escaneo (1,000 vigentes o 200 futuras) }
 *                     carouselEvaluated: { type: integer, description: Sólo POS_ANDROID versión ≥ 2. Candidatas evaluadas (no el total de elegibles) }
 *                     carouselStatus: { type: string, enum: [ok, failed], description: Sólo POS_ANDROID versión ≥ 2 }
 *                     fingerprints:
 *                       type: object
 *                       description: Sólo POS_ANDROID versión ≥ 2 con carouselStatus ok
 *                       properties:
 *                         promotions: { type: string, pattern: '^[0-9a-f]{32}$', description: 'Huella de { timezone, carousel }, sin fetchedAt' }
 *       401: { description: Sin sesión }
 *       403: { description: No pertenece al venue, o el plan no incluye PROMOTIONS }
 *       500: { description: Error interno (el catálogo no se pudo leer) }
 */
router.get(
  '/venues/:venueId/promotions',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkFeatureAccess('PROMOTIONS'),
  promotionMobileController.getPromotions,
)

router.post(
  '/venues/:venueId/upsell-impressions',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(recordUpsellImpressionSchema),
  upsellMobileController.recordUpsellImpression,
)

router.patch(
  '/venues/:venueId/upsell-impressions/:impressionId',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(convertUpsellImpressionSchema),
  upsellMobileController.convertUpsellImpression,
)

// ============================================================================
// TPV SETTINGS (combined terminals + settings in one call)
// ============================================================================

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/settings:
 *   get:
 *     tags: [Mobile - TPV Settings]
 *     summary: Los ajustes del POS — terminales, ajustes de la terminal del aparato, plan, ticket y pantalla del cliente
 *     description: |
 *       Lo consumen las apps POS (Android, iOS, Windows). Los campos de siempre salen IDÉNTICOS; lo de la pantalla del
 *       cliente es aditivo y opcional. Los ajustes salen de la terminal del propio aparato (`X-Device-ID`) si está ACTIVE o
 *       INACTIVE; si no, de la primera ACTIVE del negocio por nombre e id (la misma fuente que firma la huella del poll).
 *       - `fingerprints.settings`: sólo para un POS_ANDROID con binding exacto `{ venueId, X-Device-ID, POS_ANDROID }` y
 *         versión de diseño ≥ 1. Se lee ANTES que el cuerpo: si alguien escribe en medio, el cuerpo sale más nuevo que la
 *         huella y el siguiente poll pide un refresco de más (nunca se confirma algo que no se entregó). Omitida = desconocida.
 *       - `componentsStatus`: SIEMPRE presente. Por componente: `ok`; `failed` = «no se pudo leer: conserva lo que
 *         tenías» (el cuerpo trae lo de siempre: defaults o el campo omitido); `not_applicable` = «no esperes este bloque».
 *         `receipt` es `ok` sólo con `receiptInfo` Y `receiptLayout`; `promotionsPanel` cubre la fila entera de
 *         `VenueSettings` (`promotions` y `managerPinOverrideEnabled`); sin fila es `ok` (los defaults son la verdad).
 *         `customerDisplay` es `not_applicable` sin cabecera, sin binding POS_ANDROID (p. ej. iPad) o sin versión; `failed`
 *         si no se pudo leer el aparato o armar la ficha.
 *       - `customerDisplay`: el MISMO bloque que `GET /customer-display`, sólo con `componentsStatus.customerDisplay = ok`.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-ID
 *         required: false
 *         schema: { type: string, maxLength: 64 }
 *     responses:
 *       200:
 *         description: Los ajustes (los campos de siempre, sin cambios, más los aditivos de abajo)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   required: [terminals, settings, activeTerminalId, deviceTerminal, promotions, managerPinOverrideEnabled, componentsStatus]
 *                   properties:
 *                     terminals: { type: array, items: { type: object } }
 *                     settings: { type: object, nullable: true }
 *                     activeTerminalId: { type: string, nullable: true }
 *                     deviceTerminal: { type: object, nullable: true }
 *                     plan: { type: object, description: Omitido si no se pudo leer }
 *                     promotions: { type: object }
 *                     managerPinOverrideEnabled: { type: boolean }
 *                     cashRoundingMode: { type: string, enum: [OFF, DOWN, NEAREST, UP], description: 'Redondeo de efectivo al $0.50. Opcional; se omite si la fila no se pudo leer' }
 *                     discountReasonRequired: { type: boolean, description: 'Motivo obligatorio en los descuentos (encargo f998c8). Opcional; ausente = false' }
 *                     discountReasons: { type: array, items: { type: string }, description: 'La lista de motivos del negocio. Opcional; ausente = []' }
 *                     receiptInfo: { type: object, description: Omitido si no se pudo leer }
 *                     receiptLayout: { type: object, description: Omitido si no se pudo leer }
 *                     fingerprints:
 *                       type: object
 *                       description: Sólo POS_ANDROID o POS_DESKTOP con binding exacto (desde el bloqueo de pantalla ya no exige versión de la pantalla del cliente)
 *                       properties:
 *                         settings: { type: string, pattern: '^[0-9a-f]{32}$', description: La misma huella que anuncia el poll para este estado }
 *                     screenLockEnabled: { type: boolean, description: 'Bloqueo de pantalla con PIN. Sólo para el aparato exacto (X-Device-Id, POS_ANDROID o POS_DESKTOP)' }
 *                     screenLockMinutes: { type: integer, enum: [1, 2, 5, 10], description: Sólo para el aparato exacto }
 *                     sessionPinVersion: { type: string, nullable: true, description: '«<id de StaffVenue>:<versión>» de la persona de la sesión; null si no tiene fila en la sucursal. Se omite si su lectura falló (screenLock failed)' }
 *                     sessionHasPin: { type: boolean, description: Si la persona de la sesión tiene PIN. Se omite si su lectura falló }
 *                     componentsStatus:
 *                       type: object
 *                       required: [receipt, plan, promotionsPanel, customerDisplay]
 *                       properties:
 *                         receipt: { type: string, enum: [ok, failed] }
 *                         plan: { type: string, enum: [ok, failed] }
 *                         promotionsPanel: { type: string, enum: [ok, failed], description: Cubre promotions y managerPinOverrideEnabled }
 *                         customerDisplay: { type: string, enum: [ok, failed, not_applicable] }
 *                         screenLock: { type: string, enum: [ok, failed, not_applicable], description: 'failed = conserva lo que tenías (no des la huella por aplicada)' }
 *                     customerDisplay:
 *                       type: object
 *                       description: Sólo con componentsStatus.customerDisplay = ok
 *                       required: [terminalId, ficha, imageOrigins]
 *                       properties:
 *                         terminalId: { type: string }
 *                         ficha: { type: object, description: La ficha efectiva, con su `fingerprint` de 32 hex }
 *                         imageOrigins: { type: array, items: { type: string } }
 *       401: { description: Sin sesión }
 *       403: { description: No pertenece al venue }
 */
router.get(
  '/venues/:venueId/settings',
  authenticateTokenMiddleware,
  requireVenueMembership,
  tpvSettingsMobileController.getVenueTpvSettings,
)

// Hechos técnicos observados por el POS Android. El dispositivo se identifica por
// X-Device-ID; no requiere activación y no acepta un terminalId elegido por el body.
/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/device-capabilities:
 *   put:
 *     tags: [Mobile - TPV Settings]
 *     summary: El reporte de capacidades del POS Android — pantalla del cliente, versión de diseño e instalación
 *     description: |
 *       El aparato se identifica por `X-Device-ID` + `X-Device-Platform: ANDROID` (registro explícito); la escritura va
 *       condicionada al binding EXACTO `{ terminalId, venueId, deviceUid, POS_ANDROID }`. La respuesta no cambia.
 *       `customerDisplayDesignVersion` e `installationId` son OPCIONALES y van JUNTOS o ninguno: la app los manda sólo
 *       si el poll anunció `capabilities.customerDisplayDesign`. Cada uno puede omitirse o ser null (los dos en null =
 *       ninguno; uno en null y el otro con valor = 400). Todas las horas son del servidor.
 *       - Sin los campos nuevos (app vieja, o una que bajó de versión): versión `null`, el ack se limpia, la instalación
 *         y su lista de cambios se conservan.
 *       - Con la misma instalación: se guarda la versión; ack, instalación y lista igual.
 *       - Con instalación sobre un aparato SIN instalación (primera vez o recién mudado): se adopta desde ahora, el ack
 *         se limpia y NO cuenta como cambio.
 *       - Con OTRA instalación: se guarda desde ahora, el ack se limpia y la hora entra a la lista de cambios (últimas
 *         5); queda en la bitácora (`CUSTOMER_DISPLAY_INSTALLATION_CHANGED`).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-ID
 *         required: true
 *         schema: { type: string, maxLength: 64 }
 *       - in: header
 *         name: X-Device-Platform
 *         required: true
 *         schema: { type: string, enum: [ANDROID] }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [customerDisplay, displayModeProtocolVersion]
 *             properties:
 *               customerDisplay:
 *                 type: object
 *                 required: [present, invertible]
 *                 properties:
 *                   present: { type: boolean }
 *                   invertible: { type: boolean, description: Sólo puede ser true si present es true }
 *               displayModeProtocolVersion: { type: integer, enum: [1] }
 *               customerDisplayDesignVersion:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 2
 *                 nullable: true
 *                 description: Puede omitirse o ser null; junto con installationId. min(la versión de la app, la que anuncia el poll)
 *               installationId:
 *                 type: string
 *                 pattern: '^[A-Za-z0-9-]{1,64}$'
 *                 nullable: true
 *                 description: Puede omitirse o ser null; junto con customerDisplayDesignVersion. Identifica la instalación de la app
 *     responses:
 *       200:
 *         description: Reporte guardado
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     terminalId: { type: string }
 *                     observedAt: { type: string, format: date-time }
 *       400: { description: Cuerpo inválido o faltan X-Device-ID / X-Device-Platform ANDROID }
 *       401: { description: Sin sesión }
 *       403: { description: El aparato no pertenece a este venue o no es un POS Android }
 *       409: { description: Otra instalación reportó al mismo tiempo dos veces seguidas (CUSTOMER_DISPLAY_INSTALLATION_RACE); reintentar }
 *       503: { description: No se pudo registrar el aparato (DEVICE_REGISTRY_UNAVAILABLE); reintentar }
 */
router.put(
  '/venues/:venueId/device-capabilities',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(reportDeviceCapabilitiesSchema),
  deviceCapabilitiesMobileController.reportDeviceCapabilities,
)

// Entrega v1 ligera: el terminalId viene del vínculo exacto del propio X-Device-ID.
// No se mezcla con /settings y una lectura nunca expira ni muta la intención.
/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/display-mode-request:
 *   get:
 *     tags: [Mobile - TPV Settings]
 *     summary: El poll del POS Android — la solicitud de inversión vigente y el sobre de la pantalla del cliente
 *     description: |
 *       El aparato se identifica por el binding EXACTO `{ venueId, X-Device-ID, POS_ANDROID }`, leído en la base antes de
 *       consultar cualquier caché. `terminalId` y `request` no cambian (versiones viejas de la app los leen así).
 *       Lo demás es aditivo:
 *       - `fingerprints`: cada huella OMITIDA significa «desconocida» — la tablet conserva lo que tenga guardado; nunca
 *         significa «vacío». Sin versión de diseño reportada sale `{}`. Con una solicitud entregable sólo trae lo que ya
 *         estaba en caché (la entrega no espera); sin ella, lo que falte se calcula con un plazo conjunto de 150 ms.
 *       - `capabilities.customerDisplayDesign`: la versión de diseño que entiende este servidor; la tablet reporta
 *         `min(la suya, ésta)`.
 *       - `capabilityReport.requested`: `true` mientras el servidor no sepa la versión o la instalación de ESTE aparato
 *         en ESTE negocio (app vieja, primera vez o recién mudada); la tablet reporta en ese momento, sin esperar 24 h.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-ID
 *         required: true
 *         schema: { type: string, maxLength: 64 }
 *     responses:
 *       200:
 *         description: La solicitud vigente (o null) y el sobre
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   required: [terminalId, request, fingerprints, capabilities, capabilityReport]
 *                   properties:
 *                     terminalId: { type: string, description: El id que devolvió el binding (sin cambios) }
 *                     request:
 *                       type: object
 *                       nullable: true
 *                       description: Sólo una solicitud PENDING y vigente (sin cambios)
 *                       properties:
 *                         requestId: { type: string }
 *                         desiredInverted: { type: boolean }
 *                         requestedAt: { type: string, format: date-time }
 *                         expiresAt: { type: string, format: date-time }
 *                     fingerprints:
 *                       type: object
 *                       description: Omitida = desconocida (conserva lo guardado)
 *                       properties:
 *                         customerDisplay: { type: string, pattern: '^[0-9a-f]{32}$', description: Huella de la ficha de diseño de este aparato }
 *                         settings: { type: string, pattern: '^[0-9a-f]{32}$', description: Huella de lo que entrega /settings a este aparato }
 *                         promotions: { type: string, pattern: '^[0-9a-f]{32}$', description: Sólo versión ≥ 2. Ceros = el plan no incluye PROMOTIONS }
 *                     capabilities:
 *                       type: object
 *                       properties:
 *                         customerDisplayDesign: { type: integer, example: 2 }
 *                     capabilityReport:
 *                       type: object
 *                       properties:
 *                         requested: { type: boolean }
 *       400: { description: Falta X-Device-ID (DEVICE_ID_REQUIRED) }
 *       401: { description: Sin sesión }
 *       403: { description: No pertenece al venue }
 *       404: { description: El aparato no está ligado a este negocio como POS Android (DEVICE_NOT_FOUND) }
 */
router.get(
  '/venues/:venueId/display-mode-request',
  authenticateTokenMiddleware,
  requireVenueMembership,
  tpvSettingsMobileController.getDisplayModeRequest,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/customer-display:
 *   get:
 *     tags: [Mobile - TPV Settings]
 *     summary: La ficha de diseño de la pantalla del cliente de ESTE aparato
 *     description: |
 *       El aparato se identifica por el binding EXACTO `{ venueId, X-Device-ID, POS_ANDROID }`, sin respaldo a otra
 *       terminal. La ficha se calcula fresca (y renueva la caché del poll): su `fingerprint` es la que el poll anunciará.
 *       `imageOrigins` es la lista blanca de orígenes desde los que la tablet puede descargar las imágenes de la ficha.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-ID
 *         required: true
 *         schema: { type: string, maxLength: 64 }
 *     responses:
 *       200:
 *         description: La ficha vigente
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   required: [terminalId, ficha, imageOrigins]
 *                   properties:
 *                     terminalId: { type: string, description: El id que devolvió el binding }
 *                     ficha:
 *                       type: object
 *                       description: La ficha efectiva (lo que ve el cliente), con su `fingerprint` de 32 hex
 *                     imageOrigins:
 *                       type: array
 *                       items: { type: string, example: 'https://storage.googleapis.com' }
 *       400: { description: Falta X-Device-ID (DEVICE_ID_REQUIRED) }
 *       401: { description: Sin sesión }
 *       403: { description: No pertenece al venue }
 *       404: { description: El aparato no está ligado a este negocio como POS Android (DEVICE_NOT_FOUND) — usa la fábrica }
 */
router.get(
  '/venues/:venueId/customer-display',
  authenticateTokenMiddleware,
  requireVenueMembership,
  customerDisplayMobileController.getCustomerDisplay,
)

/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/customer-display/ack:
 *   put:
 *     tags: [Mobile - TPV Settings]
 *     summary: El acuse de la tablet — qué ficha dice tener guardada o mostrada
 *     description: |
 *       Es un REPORTE del cliente, no una prueba física. El aparato se identifica por el binding EXACTO
 *       `{ venueId, X-Device-ID, POS_ANDROID }` y la instalación tiene que ser la registrada por el reporte de capacidades.
 *       Se guarda con una escritura condicionada al acuse leído; un REENVÍO del mismo contenido se acepta sin escribir.
 *       Las horas se guardan en ISO-8601 con `Z`; una hora de la tablet más de 5 min por delante se sustituye por la del
 *       servidor y se marca `clientClockSkew`. `accepted` significa «guardado», no «es lo vigente»:
 *       - `{ accepted: true, current: true }`: guardado y es la huella vigente.
 *       - `{ accepted: true, current: false, currentFingerprint }`: guardado, pero ya hay otra vigente.
 *       - `{ accepted: true }` (sin `current`): guardado, pero no se pudo recalcular la ficha vigente.
 *       - `{ accepted: false, reason: STALE_SEQ }`: ya hay uno legible con `seq` mayor o igual (la app cierra ese ack).
 *       - `{ accepted: false, reason: OTHER_INSTALLATION }`: la instalación no es la registrada (primero el reporte).
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: header
 *         name: X-Device-ID
 *         required: true
 *         schema: { type: string, maxLength: 64 }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [installationId, fingerprint, seq, storedAt, imagesReady, imagesPending, imagesFailed, unsupportedSchema]
 *             properties:
 *               installationId: { type: string, pattern: '^[A-Za-z0-9-]{1,64}$' }
 *               fingerprint: { type: string, pattern: '^[0-9a-f]{32}$' }
 *               seq: { type: integer, minimum: 0, maximum: 9007199254740991 }
 *               storedAt: { type: string, format: date-time }
 *               shownAt: { type: string, format: date-time, nullable: true, description: 'Puede omitirse o ser null (= aún no mostrado)' }
 *               surface: { type: string, nullable: true, enum: [presentation, activity, kiosk, window], description: 'Puede omitirse o ser null' }
 *               imagesReady: { type: integer, minimum: 0, maximum: 100 }
 *               imagesPending: { type: integer, minimum: 0, maximum: 100 }
 *               imagesFailed: { type: integer, minimum: 0, maximum: 100 }
 *               unsupportedSchema: { type: boolean }
 *     responses:
 *       200:
 *         description: El resultado del acuse (ver la lista de arriba)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   required: [accepted]
 *                   properties:
 *                     accepted: { type: boolean }
 *                     current: { type: boolean }
 *                     currentFingerprint: { type: string, pattern: '^[0-9a-f]{32}$' }
 *                     reason: { type: string, enum: [STALE_SEQ, OTHER_INSTALLATION] }
 *       400: { description: Cuerpo inválido o falta X-Device-ID (DEVICE_ID_REQUIRED) }
 *       401: { description: Sin sesión }
 *       403: { description: No pertenece al venue }
 *       404: { description: El aparato no está ligado a este negocio como POS Android (DEVICE_NOT_FOUND) }
 *       503: { description: Otros acuses se guardaron en medio tres veces seguidas (CUSTOMER_DISPLAY_ACK_BUSY); reintentar con espera y conservar el ack }
 */
router.put(
  '/venues/:venueId/customer-display/ack',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(customerDisplayAckSchema),
  customerDisplayMobileController.acknowledgeCustomerDisplayRoute,
)

// Mostrador invertido (customer-display grande/chico) — por DISPOSITIVO. El POS
// aplica su valor local y sincroniza con este; el dashboard lo puede cambiar remoto.
router.patch(
  '/venues/:venueId/terminals/:terminalId/display-mode',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(updateDisplayModeSchema),
  tpvSettingsMobileController.updateDisplayMode,
)

// Ajustes de ESTE aparato desde la propia app (Más > Configuración). El binding por X-Device-ID
// vive en el controlador: un POS sólo escribe su ficha, y sólo los ajustes que su tipo obedece
// (`device-capabilities.service.ts`). La pestaña de Configuración del dashboard sigue siendo sólo
// para las terminales de COBRO — de ahí que una tablet no tuviera dónde apagar la calificación.
router.patch(
  '/venues/:venueId/terminals/:terminalId/settings',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('tpv-settings:update'),
  validateRequest(updateTerminalSettingsSchema),
  tpvSettingsMobileController.updateTerminalSettings,
)

// ============================================================================
// NOTIFICATIONS (user-scoped, not venue-scoped)
// ============================================================================

router.get('/notifications', authenticateTokenMiddleware, notificationMobileController.getUserNotifications)

// ===== Anuncios de plataforma (aditivo: el buzon de /notifications NO se toca) =====
// 🔴 `/home` va ANTES que `/:id`, si no Express toma "home" como un id.
router.get('/announcements/home', authenticateTokenMiddleware, announcementReadController.home)
router.get('/announcements/:id', authenticateTokenMiddleware, announcementReadController.getDetail)
router.post('/announcements/:id/open', authenticateTokenMiddleware, announcementReadController.open)
router.post('/announcements/:id/cta', authenticateTokenMiddleware, announcementReadController.cta)
router.post('/announcements/:id/dismiss', authenticateTokenMiddleware, announcementReadController.dismiss)

router.get('/notifications/unread-count', authenticateTokenMiddleware, notificationMobileController.getUnreadCount)
router.patch('/notifications/:notificationId/read', authenticateTokenMiddleware, notificationMobileController.markAsRead)
router.patch('/notifications/mark-all-read', authenticateTokenMiddleware, notificationMobileController.markAllAsRead)
router.delete('/notifications/:notificationId', authenticateTokenMiddleware, notificationMobileController.deleteNotification)

// ============================================================================
// SUPPLIERS
// ============================================================================

router.get('/venues/:venueId/suppliers', authenticateTokenMiddleware, requireVenueMembership, supplierMobileController.listSuppliers)

// ============================================================================
// TABLES (reservation MESA picker — reuses the same table.tpv.service the
// /tpv/venues/:venueId/tables endpoint uses; identical response shape)
// ============================================================================

/**
 * @openapi
 * /mobile/venues/{venueId}/tables:
 *   get:
 *     summary: Get all tables with current status (for reservation table picker)
 *     tags: [Mobile - Tables]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "List of tables with their current status and orders. `settings.tableTimeColors` = { enabled, orangeMinutes, redMinutes } (colores de mesa por tiempo; se omite si no hay versiones; sin `revision`)."
 */
router.get('/venues/:venueId/tables', authenticateTokenMiddleware, checkPermission('tables:read'), tableMobileController.getTables)

/**
 * @openapi
 * /mobile/venues/{venueId}/tables/version:
 *   get:
 *     summary: Versión barata de mesas y plano (el POS la pregunta cada 10 s y sólo baja lo que cambió)
 *     tags: [Mobile - Tables]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ success, data: { tablesVersion, floorPlanVersion, tableTimeColors: { enabled, orangeMinutes, redMinutes } } }"
 */
router.get(
  '/venues/:venueId/tables/version',
  authenticateTokenMiddleware,
  checkPermission('tables:read'),
  tableMobileController.getTablesVersion,
)

/**
 * @openapi
 * /mobile/venues/{venueId}/floor-plan:
 *   get:
 *     summary: Plano del salón para el POS (áreas + elementos activos; las mesas viajan en /tables)
 *     tags: [Mobile - Tables]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ success, data: { floorPlanVersion, areas, elements, overLimit } }"
 */
router.get('/venues/:venueId/floor-plan', authenticateTokenMiddleware, checkPermission('tables:read'), tableMobileController.getFloorPlan)

// ─── TABLE_SERVICE (PRO) — restaurant table service from the mobile POS ─────
// Open/clear tables and add rounds to an open order. Gated by the
// TABLE_SERVICE feature code (paid-tier blanket grant → PRO+; FREE gets 403),
// mirrored by exact name in the iOS/Android plan gates. Delegates to the same
// TPV services, so Socket.IO TABLE_STATUS_CHANGE stays consistent everywhere.

/**
 * POST /api/v1/mobile/venues/{venueId}/tables/{tableId}/open
 * Open a table: reuses its active order or creates an empty DINE_IN order and
 * marks the table OCCUPIED. Body: { covers?: number }
 */
// 🔴 `tables:update`, no `orders:create`: abrir una mesa es un acto de SALA — cambia
// el estado del piso. La orden DINE_IN vacía que se crea nace sin líneas y sin dinero,
// es un detalle de implementación. Con `orders:create` el HOST —que decide dónde se
// sienta la gente— no podía abrir una mesa, y `tables:update`, que sí tiene, no abría
// NINGUNA ruta: era un permiso muerto. Mismo nombre que ya usa el MCP `set_table_status`.
router.post(
  '/venues/:venueId/tables/:tableId/open',
  authenticateTokenMiddleware,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('tables:update'),
  // Propiedad de mesa: abrir una mesa OCUPADA por otro mesero reutilizaría su
  // orden activa → 403 TABLE_OWNED_BY_OTHER (el cliente muestra read-only).
  checkTableOwnership('table'),
  tableMobileController.openTable,
)

// Fichas de barra (cuenta con nombre): reabasto del surtido libre. Mismo permiso que abrir una mesa, o el PIN del gerente atado a la
// cuenta que se va a abrir en una (Permisos 4e-5, hz:1c2e2347:D7): aquí sólo se revisa, lo gasta su `OPEN_TABLE` en la cola.
router.post(
  '/venues/:venueId/tab-slots/ensure',
  authenticateTokenMiddleware,
  checkFeatureAccess('TABLE_SERVICE'),
  autorizacionUuid,
  conAutorizacionAtada(['tables:update'], req => llaveDeAbrirCuenta(req.body?.localOrderId)),
  tableMobileController.ensureTabSlots,
)

/**
 * POST /api/v1/mobile/venues/{venueId}/tables/{tableId}/clear
 * Release a table after its order is PAID (rejects unpaid orders).
 */
// Liberar la mesa es la otra mitad del mismo acto de sala (y sólo procede con la
// cuenta PAGADA), así que comparte permiso con abrir.
router.post(
  '/venues/:venueId/tables/:tableId/clear',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('tables:update'),
  checkTableOwnership('table'),
  tableMobileController.clearTable,
)

/**
 * POST /api/v1/mobile/venues/{venueId}/orders/{orderId}/move
 * Move an OPEN check to another table (Square's "Mover").
 * Body: { targetTableId: string }
 */
// Mover la cuenta a otra mesa es reubicar gente en el salón, no editar la comanda:
// Toast lo separa igual ("Change Table" es su propio permiso). Con `orders:update` lo
// podía hacer KITCHEN y no lo podía hacer el HOST — justo al revés.
router.post(
  '/venues/:venueId/orders/:orderId/move',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('tables:update'),
  checkTableOwnership('order'),
  tableMobileController.moveOrder,
)

/**
 * POST /api/v1/mobile/venues/{venueId}/orders/{orderId}/assign
 * Reassign an OPEN check to another waiter (Square's "Asignar").
 * Body: { staffId: string }
 */
router.post(
  '/venues/:venueId/orders/:orderId/assign',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  tableMobileController.assignOrder,
)

/**
 * POST /api/v1/mobile/venues/{venueId}/orders/{orderId}/items
 * Add a round of items to an OPEN order (optimistic concurrency via body
 * `version`; stale version → 409).
 */
router.post(
  '/venues/:venueId/orders/:orderId/items',
  authenticateTokenMiddleware,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:create'),
  checkTableOwnership('order'),
  // S9: esta ruta también honra `items[].isCortesia` (`addItemsToOrder`, lineComped/plainComped): sin el candado, la cortesía se
  // regalaba en dos pasos (crear la orden sin cortesía y luego agregar el renglón regalado).
  checkCortesiaPermissionIfPresent,
  (req, res, next) => checkPromotionGuardsIfPresent(req, res, next, false),
  orderMobileController.addItemsToOrder,
)

// ─── OFFLINE-FIRST SYNC (Fase 1, Corte D) ────────────────────────────────────

/**
 * POST /api/v1/mobile/venues/{venueId}/sync/intents
 * Replay del outbox offline de los POS: batch FIFO por dispositivo, un ack por
 * intent (idempotente vía [venueId, idempotencyKey]). El gating de features
 * (TABLE_SERVICE) y la propiedad de mesa se evalúan POR INTENT en el reducer —
 * sincronizar no es puerta trasera. Body: { deviceId, intents: [...] }
 */
router.post('/venues/:venueId/sync/intents', authenticateTokenMiddleware, validateVenueAccess, syncMobileController.syncIntents)
// Consulta resultados ya materializados; nunca ejecuta un intent ni crea una orden.
router.post(
  '/venues/:venueId/sync/recovery',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('orders:read'),
  syncMobileController.syncRecovery,
)

router.get(
  '/venues/:venueId/service-courses',
  authenticateTokenMiddleware,
  validateVenueAccess,
  checkPermission('tables:read'),
  checkFeatureAccess('TABLE_SERVICE'),
  getServiceCourses,
)

// ============================================================================
// INVENTORY
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/inventory/stock-overview
 * List products with inventory tracking and stock levels.
 */
router.get(
  '/venues/:venueId/inventory/stock-overview',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  inventoryMobileController.getStockOverview,
)

/**
 * MERMA DESDE EL POS (spec 2026-09-21 §4.3-§4.4) — el contrato que espejan Android e iOS.
 *
 * GET /api/v1/mobile/venues/:venueId/inventory/waste-items?search&page&pageSize
 * Catálogo de artículos que se pueden mermar (ingredientes activos + productos por cantidad):
 * `{ items: [{ itemType, itemId, name, sku, unit }], total, page, pageSize }`. SIN existencias ni
 * costos: `inventory:log-waste` no concede `inventory:read`. `pageSize` hostil ⇒ se recorta a 200.
 *
 * 🔴 PIN de gerente (Ruling 18): TODO rechazo va ANTES de `checkPermission` —la query y la
 * activación/cuenta (`requireActivation`)— porque `checkPermission` gasta el token de un solo uso
 * de `X-Permission-Override`. Después de él sólo queda leer.
 * Permisos 4e-4 (hz:1c2e2347:D7): con `X-Autorizacion-Atada` y `?folio`, el PIN atado a ESA merma abre la lista sin gastarse.
 */
router.get(
  '/venues/:venueId/inventory/waste-items',
  authenticateTokenMiddleware,
  requireVenueMembership,
  wasteController.parseItemsQuery,
  checkFeatureAccess('INVENTORY_TRACKING'),
  wasteController.requireActivation,
  // Un `folio` que no es UN texto (falta, repetido o `folio[x]=…`) no arma ninguna llave que exista.
  conAutorizacionAtada(['inventory:log-waste'], req => llaveDeRegistrarMerma(typeof req.query.folio === 'string' ? req.query.folio : ''), {
    enEncabezado: true,
  }),
  wasteController.listItems,
)

/**
 * GET /api/v1/mobile/venues/:venueId/inventory/waste-reports?page&pageSize&search&startDate&endDate
 * Historial de mermas del POS: `{ scope: 'MINE' | 'ALL', items, total, page, pageSize }`. Con
 * `inventory:adjust` ve las de todos; sin él, SÓLO las suyas (el filtro lo pone la base). Nunca
 * entrega pesos. Mismo orden de candados que `waste-items` (Ruling 18: nada rechaza después del PIN).
 */
router.get(
  '/venues/:venueId/inventory/waste-reports',
  authenticateTokenMiddleware,
  requireVenueMembership,
  wasteController.parseItemsQuery,
  checkFeatureAccess('INVENTORY_TRACKING'),
  wasteController.requireActivation,
  checkPermission('inventory:log-waste'),
  wasteController.listReports,
)

/**
 * POST /api/v1/mobile/venues/:venueId/inventory/waste
 * Registra una merma con folio (`idempotencyKey`, UUID que genera el aparato ANTES de la red).
 * 201 `{ reportId, declared, deducted, unrecorded }`. La merma nunca se rechaza por falta de
 * existencia: descuenta lo que haya y reporta el resto en `unrecorded`.
 *
 * 🔴 El ORDEN es el contrato: membresía → recuperar por folio (valida el cuerpo) → plan →
 * activación/cuenta → permiso → registrar. Sólo los candados de escritura NUEVA van detrás del
 * folio: un reintento de una merma ya aplicada recupera su resumen aunque entre tanto se revocara
 * el permiso o venciera el plan, pero nunca por quien ya no pertenece al venue.
 * 🔴 PIN de gerente (Ruling 18): el permiso lo decide SÓLO `checkPermission` (respeta
 * `X-Permission-Override`); la activación va ANTES para que su 403 no queme el token.
 * Permisos 4e-4 (hz:1c2e2347:D7): con `autorizacion` en el cuerpo, el PIN va atado a este folio (`merma:<folio>`) y lo gasta `logWaste`
 * en su transacción; sin ella, la misma cadena de hoy.
 */
router.post(
  '/venues/:venueId/inventory/waste',
  authenticateTokenMiddleware,
  requireVenueMembership,
  wasteController.recover,
  checkFeatureAccess('INVENTORY_TRACKING'),
  wasteController.requireActivation,
  conAutorizacionAtada(['inventory:log-waste'], req => llaveDeRegistrarMerma(req.body.idempotencyKey)),
  wasteController.create,
)

/**
 * POST /api/v1/mobile/venues/:venueId/inventory/waste/void — body `{ idempotencyKey }`
 * Anula un folio cuyo envío quedó con desenlace desconocido: `{ outcome: 'VOIDED', … }` o
 * `{ outcome: 'ALREADY_APPLIED', report? }`. 🔴 SIN `checkFeatureAccess` ni `checkPermission` a
 * propósito (Ruling 12): la autorización es de `voidWasteKey` — membresía vigente y (`inventory:log-waste`, `inventory:adjust` O
 * haber pedido el PIN de ese folio, vencido o no: permisos 4e-4, hz:1c2e2347:D7).
 * Un candado aquí dejaría en el aparato folios imposibles de cerrar, y un `checkPermission`
 * dejaría fuera al gerente que sólo tiene `inventory:adjust`.
 */
router.post('/venues/:venueId/inventory/waste/void', authenticateTokenMiddleware, requireVenueMembership, wasteController.voidKey)

/**
 * GET /api/v1/mobile/venues/:venueId/inventory/stock-counts
 * List stock counts for a venue.
 */
// hz:76b83345:D2: conteos, órdenes de compra y traslados piden el plan (`INVENTORY_TRACKING`, Premium) al crear, terminar,
// enviar y recibir. Sin plan a propósito: LEER (sin Premium las apps dibujan la sección borrosa detrás de su aviso y piden la lista;
// con un 403, el iPad abriría encima una ventana de error) y guardar el avance o descartar un conteo YA abierto: no mueven existencias
// y la app los manda sola al volver la red, quizá con el plan recién vencido.
router.get(
  '/venues/:venueId/inventory/stock-counts',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  inventoryMobileController.getStockCounts,
)

/**
 * GET /api/v1/mobile/venues/:venueId/inventory/raw-materials
 * List active raw materials (ingredients) for cycle-count picking and
 * barcode matching in the counting flow.
 */
router.get(
  '/venues/:venueId/inventory/raw-materials',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  inventoryMobileController.getRawMaterials,
)

/**
 * POST /api/v1/mobile/venues/:venueId/inventory/stock-counts
 * Create a new stock count (CYCLE or FULL).
 */
router.post(
  '/venues/:venueId/inventory/stock-counts',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:create'),
  inventoryMobileController.createStockCount,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/inventory/stock-counts/:countId
 * Update stock count items (set counted quantities).
 */
router.put(
  '/venues/:venueId/inventory/stock-counts/:countId',
  authenticateTokenMiddleware,
  checkPermission('inventory:update'),
  inventoryMobileController.updateStockCount,
)

/**
 * POST /api/v1/mobile/venues/:venueId/inventory/stock-counts/:countId/confirm
 * Confirm stock count and apply inventory adjustments.
 */
router.post(
  '/venues/:venueId/inventory/stock-counts/:countId/confirm',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:adjust'),
  inventoryMobileController.confirmStockCount,
)

/**
 * POST /api/v1/mobile/venues/:venueId/inventory/stock-counts/:countId/cancel
 * Cancel an IN_PROGRESS stock count ("dejarlo ir"). Never touches inventory.
 */
router.post(
  '/venues/:venueId/inventory/stock-counts/:countId/cancel',
  authenticateTokenMiddleware,
  checkPermission('inventory:update'),
  inventoryMobileController.cancelStockCount,
)

// ============================================================================
// RECEIPTS (Digital Receipt Sending)
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * POST /api/v1/mobile/venues/:venueId/receipts/send-email
 * Send a digital receipt via email.
 * Body: { receiptAccessKey: string, email: string }
 */
router.post(
  '/venues/:venueId/receipts/send-email',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  receiptMobileController.sendReceiptEmail,
)

/**
 * POST /api/v1/mobile/venues/:venueId/receipts/send-whatsapp
 * Send a digital receipt via WhatsApp Business API.
 * Body: { receiptAccessKey: string, phone: string }
 */
router.post(
  '/venues/:venueId/receipts/send-whatsapp',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  receiptMobileController.sendReceiptWhatsapp,
)

// ============================================================================
// REPORTS (Sales Reports)
// Authenticated endpoints - requires MANAGER+ role
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/reports/sales-summary
 * Get sales summary report with payment method breakdown and hourly data.
 * Query: { startDate: string, endDate: string, groupBy?: string, reportType?: string }
 */
router.get(
  '/venues/:venueId/reports/sales-summary',
  authenticateTokenMiddleware,
  checkPermission('reports:read'),
  reportsMobileController.salesSummary,
)

/**
 * GET /api/v1/mobile/venues/:venueId/ventas-de-hoy
 * Lo cobrado hoy, sin fechas: el día lo pone el servidor (hz:e255fb63:D1, fase 6).
 */
router.get(
  '/venues/:venueId/ventas-de-hoy',
  authenticateTokenMiddleware,
  checkAnyPermission(PERMISOS_PARA_VENTAS_DE_HOY),
  generalStatsController.getVentasDeHoy,
)

/**
 * GET /api/v1/mobile/venues/:venueId/reports/sales-by-item
 * Get sales by item report (top products).
 * Query: { startDate: string, endDate: string }
 */
router.get(
  '/venues/:venueId/reports/sales-by-item',
  authenticateTokenMiddleware,
  checkPermission('reports:read'),
  reportsMobileController.salesByItem,
)

// ============================================================================
// CASH DRAWER (Caja de Efectivo)
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/cash-drawer/current
 * Get current open cash drawer session with events.
 * `aparatosSinConectar?: Array<{ nombre: string; ultimaVez: string (ISO) }>` (aditivo, plan v12 §9): las otras cajas POS de la sucursal
 * calladas hace más de 60 s y menos de 12 h (sin la que pide ni las retiradas; ≤ 50, la más reciente primero). Sin el campo si su
 * lectura falla.
 */
router.get(
  '/venues/:venueId/cash-drawer/current',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  // No bloquea: sólo marca si puede ver el efectivo esperado. Sin el permiso, la respuesta
  // llega sin ese campo mientras la caja esté abierta (conteo ciego). El POS no lo lee —lo
  // calcula con `startingAmount` y los eventos, que sí siguen viajando—, así que ninguna app
  // instalada cambia de comportamiento.
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  cashDrawerMobileController.getCurrent,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-drawer/open
 * Abre el TURNO DE CAJA DEL NEGOCIO desde la tablet: un solo gesto que deja abiertos y ligados el
 * cajón físico (`CashDrawerSession`) y el turno (`Shift`).
 * Body: { startingAmount: number (pesos), deviceName?: string, staffName?: string,
 *         localId?: string, openedAt?: string ISO-8601 | number epoch ms, cajaId?: string }
 *
 * `cajaId` (varias cajas, aditivo): la caja que se abre. Ausente = la principal, aunque el aparato ya esté en otra.
 *
 * `localId` y `openedAt` son ADITIVOS (Task 8b N1, 5-sep-2026): la llave idempotente de la apertura
 * reproducida desde la cola offline (la misma llave ⇒ la MISMA caja, 200 en vez de 201) y la hora REAL
 * a la que el aparato abrió (acotada: nunca futuro, nunca más de 24 h atrás). Sin ellos, todo igual.
 *
 * Respuesta: la sesión de siempre (`formatSession`) MÁS `shiftId`, `cajaCreada`, `shiftCreado`,
 * `localId` (echo de la llave del evento OPEN de la caja devuelta) y `reintento`, todos aditivos.
 * Si ya hay una caja abierta NO contesta 409: la LIGA y la devuelve, para que una apertura repetida
 * —o encolada sin red— confirme en vez de rebotar. Un cierre de TURNO en curso sí rechaza con 409
 * `SHIFT_CLOSE_IN_PROGRESS`: abrir la gaveta a media firma la ataría al turno equivocado.
 */
router.post(
  '/venues/:venueId/cash-drawer/open',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  // Mismo criterio que `current`: quien puede ver el esperado lo recibe también al abrir.
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  cashDrawerMobileController.openSession,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-drawer/pay-in
 * Add pay-in event to open session.
 * Body: { amount: number (cents), note?: string, staffName: string, localId?: string }
 *
 * `localId` (opcional, ≤64 chars, no vacío) = el id local del POS. Es la llave de
 * idempotencia: reenviar el MISMO `localId` devuelve el movimiento original con **200**
 * en vez de crear otro (**201** sólo cuando de verdad se creó). Sin él, un reintento tras
 * una respuesta perdida duplica el ingreso y el arqueo inventa efectivo.
 */
router.post(
  '/venues/:venueId/cash-drawer/pay-in',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  cashDrawerMobileController.payIn,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-drawer/pay-out
 * Add pay-out event to open session.
 * Body: { amount: number (cents), note?: string, staffName: string, localId?: string }
 *
 * `localId` igual que en pay-in: MISMA llave → **200** con el retiro original, sin restar
 * el dinero dos veces. Aquí el defecto va al otro lado (faltante inventado).
 *
 * `staffId` (opcional, en pay-in y pay-out; hz:nube0000:na7ab987) = quien hizo el movimiento en el aparato (cola sin red).
 * Queda como autor si viene con `localId`, esa persona está activa en el negocio y tuvo sesión en ESTE aparato durante esa caja,
 * nacida antes que la sesión que sube; si no (o si viene malformado), como siempre, a nombre de la sesión: la bitácora dice a quién
 * declaró el aparato y por qué no se aceptó. Nunca da 400.
 */
router.post(
  '/venues/:venueId/cash-drawer/pay-out',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  // Un retiro ya registrado se reconoce sin pedir autorización (ver su JSDoc); la llave ata el PIN del gerente a ESTE retiro.
  cashDrawerMobileController.devolverRetiroYaRegistrado,
  ponerLlaveDelRetiro,
  checkPermission('cash-drawer:pay-out'),
  cashDrawerMobileController.payOut,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-drawer/close
 * Close current cash drawer session.
 * Body: { actualAmount: number (pesos), note?: string, staffName: string, sessionId?: string, localId?: string }
 * Con sessionId + localId (contrato v3, sin importes): reintento del mismo cierre → 200 { sessionId, status: 'CLOSED', closedAt,
 * reintento: true }; caja ya cerrada por otro → 409 CAJA_YA_CERRADA { corte: { sessionId, closedAt, cierreAutomatico } }.
 * El 200 de reintento sale aunque ya no tenga `payments:create` (hz:211a4ce9:D4); el 409 y todo lo demás siguen pidiéndolo.
 */
router.post(
  '/venues/:venueId/cash-drawer/close',
  authenticateTokenMiddleware,
  // hz:211a4ce9:D4 — si el permiso dice «no», el reintento de un cierre ya guardado (misma llave y caja) pasa a confirmarse: quitárselo
  // a la cajera entre el envío y el reintento no convierte en «rechazado» un cierre que existe. Con el permiso, todo igual.
  checkPermission('payments:create', { reintentoYaAplicado: cashDrawerMobileController.esCierreYaGuardado }),
  cashDrawerMobileController.closeSession,
)

/**
 * GET /api/v1/mobile/venues/:venueId/cash-drawer/history
 * List closed cash drawer sessions (paginated).
 * Query: { page?: number, pageSize?: number, sesionId?: string, llegoDespuesCursor?: string }
 * B9 (aditivo): cada sesión trae su primera página de `llegoDespues` (≤ 200) y `llegoDespuesSiguiente` (cursor o null); con
 * `sesionId` + `llegoDespuesCursor` sale sólo esa sesión con su página siguiente. Cursor sin `sesionId` o ilegible → 400.
 */
router.get(
  '/venues/:venueId/cash-drawer/history',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  cashDrawerMobileController.getHistory,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/items/:itemId/comp
 * "Dar de cortesía": the line stays on the check but stops costing money.
 * Body: { reason } (required). Rejected once the order is PAID/PARTIAL.
 */
router.post(
  '/venues/:venueId/orders/:orderId/split',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  orderMobileController.splitOrder,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/merge
 * "Fusionar cuentas" (Square's merge): el inverso de dividir.
 * 🔴 Permiso PROPIO desde 2026-08: junta el dinero de dos cheques y cierra el
 * origen. WAITER no lo trae — el POS ofrece PIN de gerente si el venue lo activó.
 * «Deshacer separación» (`deshacerSeparacion: true`) pide el de separar: `permisoDeUnirCuentas`.
 */
router.post(
  '/venues/:venueId/orders/:orderId/merge',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  permisoDeUnirCuentas,
  checkTableOwnership('order'),
  orderMobileController.mergeOrders,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/split-by-seat
 * "Dividir por puesto" (Square): un cheque por asiento, atómico.
 */
router.post(
  '/venues/:venueId/orders/:orderId/split-by-seat',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  orderMobileController.splitOrderBySeat,
)

router.post(
  '/venues/:venueId/orders/:orderId/discounts',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  // D6 (apps viejas): guarda al gerente del PIN de «Editar órdenes»; si tiene los demás permisos, cubre cortesía, aprobación y descuento.
  recordarPinDeEditarOrden,
  checkTableOwnership('order'),
  // D1 (hz:f34960c5:D1): un descuento de cuenta tipo cortesía (COMP) pide `orders:comp`, con PIN de gerente.
  checkCortesiaEnDescuento,
  // D4 (hz:f34960c5:D4): un % o fijo con «Requiere aprobación» pide `tpv-orders:discount`, con PIN de gerente.
  checkAprobacionDelDescuento,
  // D6 (hz:1d10e3f9:D6): `discounts:apply`, como su cola sin red y la TPV (salvo que la cortesía o la aprobación ya lo cubrieran).
  checkDescuentoDeMesa,
  orderMobileController.applyOrderDiscount,
)

/**
 * 7133e3: `discounts:apply` del descuento manual de MESAS, resuelto al llegar la petición (no al montar el router): así la guardia de
 * `mobileCreateOrderPromotion.routes.test.ts` sigue probando que «crear venta» no exige ese permiso fijo. Lleva `requiredPermission`
 * como cualquier `checkPermission`, para las pruebas de cableado.
 */
const exigirPermisoDeDescuentoManual = Object.assign(
  (req: Request, res: Response, next: NextFunction) => checkPermission('discounts:apply')(req, res, next),
  { requiredPermission: 'discounts:apply' },
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/discounts/manual
 * Encargo 7133e3 (hz:0555ee15:D2): «Descuento manual» (% o fijo) en una cuenta de MESAS del POS, con los candados de MOSTRADOR:
 * `discounts:apply` (de fábrica mesero, cajero y gerente para arriba; sin él, el 403 `overridable` abre el PIN del gerente), el
 * motivo opcional de f998c8 y el tope contra lo que la cuenta debe (en el servicio). No es cortesía: `COMP` no entra por aquí.
 * No admite recibos HTTP (`httpOperation`): su anti-duplicado es la `llave` del cuerpo, la misma que viaja en la cola sin red.
 */
router.post(
  '/venues/:venueId/orders/:orderId/discounts/manual',
  authenticateTokenMiddleware,
  httpOperationGuard(false),
  checkFeatureAccess('TABLE_SERVICE'),
  // La forma antes que el permiso: un cuerpo inválido no le pide el PIN al gerente para después decir 400.
  validateRequest(manualOrderDiscountSchema),
  exigirPermisoDeDescuentoManual,
  checkTableOwnership('order'),
  orderMobileController.applyManualOrderDiscount,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/discounts/coupon
 * hz:9520ac8a:D2: «Cupón» en una cuenta de MESAS del POS. Desde hz:3f9045b4:D2 el descuento con cupón no sale en la lista y se da con su
 * código. Es el MISMO servicio de la TPV (`applyCouponCode`: valida bajo el candado de la cuenta, rechaza con abono o con la terminal
 * cobrando, uno por cuenta, aparta el uso) con los candados de Mesas y el permiso de canjear cupones del POS (`coupons:redeem`, el de
 * «Validar cupón» de Cobrar). Sólo en línea: el POS no lo encola. Sin recibos HTTP: el segundo toque tras perder la respuesta recibe
 * «ya está en la cuenta» y no lo pone dos veces.
 */
router.post(
  '/venues/:venueId/orders/:orderId/discounts/coupon',
  authenticateTokenMiddleware,
  httpOperationGuard(false),
  checkFeatureAccess('TABLE_SERVICE'),
  validateRequest(applyCouponCodeSchema),
  // Codex r1 #7: «Editar órdenes» como todo cambio de la cuenta de Mesas (también «Quitar», que lo pide): quien pone el cupón lo
  // puede quitar. Y el de canjear cupones del POS.
  checkPermission('orders:update'),
  checkPermission('coupons:redeem'),
  checkTableOwnership('order'),
  discountTpvController.applyCouponCode,
)

/**
 * DELETE /api/v1/mobile/venues/:venueId/orders/:orderId/discounts/:orderDiscountId
 * Removes one applied order discount from the open check.
 */
router.delete(
  '/venues/:venueId/orders/:orderId/discounts/:orderDiscountId',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  orderMobileController.removeOrderDiscount,
)

// Regalar pide `orders:comp`, igual que la TPV y la cola sin red (intents COMP_ORDER y
// ADD_ITEMS con isCortesia). Hasta el 25-oct pedía `orders:update` (WAITER y CASHIER):
// decisión del founder «A» (21-oct), cerrarla. De fábrica regala MANAGER+; el dueño se lo
// da a otro rol desde el panel (`tpv-orders:comp`), y sin él el 403 abre el PIN de gerente.
// Permisos 4e-5 (hz:1c2e2347:D7): ese PIN va atado a ESTA cuenta, a la versión que vio el gerente y a los centavos que regala como máximo
// (`autorizacion`, `version` y `hastaCentavos` en el cuerpo); sin `autorizacion`, la misma cadena de hoy.
router.post(
  '/venues/:venueId/orders/:orderId/comp',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  autorizacionUuid,
  conAutorizacionAtada(['orders:comp'], req => llaveDeCortesia(req.params.orderId, req.body?.version, req.body?.hastaCentavos)),
  checkTableOwnership('order'),
  orderMobileController.compWholeOrder,
)

/**
 * GET /api/v1/mobile/venues/:venueId/menus
 * Menús del venue con su horario y cuál aplica AHORA (zona horaria del venue).
 * El POS filtra su cuadrícula por las categorías del menú seleccionado.
 */
router.get('/venues/:venueId/menus', authenticateTokenMiddleware, checkPermission('menu:read'), menuMobileController.listMenus)

/**
 * GET /api/v1/mobile/venues/:venueId/service-charges
 * Catálogo de cobros por servicio (propina automática por grupo, descorche…).
 */
router.get(
  '/venues/:venueId/service-charges',
  authenticateTokenMiddleware,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:read'),
  serviceChargeMobileController.listServiceCharges,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/service-charges
 * Aplica un cobro por servicio a la cuenta abierta — SUMA al total (ingreso
 * gravable del negocio, a diferencia de la propina).
 */
router.post(
  '/venues/:venueId/orders/:orderId/service-charges',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  autorizacionUuid,
  conAutorizacionAtada(['orders:update'], req => llaveDeCargo(req.params.orderId, req.body?.serviceChargeId, req.body?.hastaCentavos)),
  checkTableOwnership('order'),
  serviceChargeMobileController.applyServiceCharge,
)

/**
 * DELETE /api/v1/mobile/venues/:venueId/orders/:orderId/service-charges/:orderServiceChargeId
 */
router.delete(
  '/venues/:venueId/orders/:orderId/service-charges/:orderServiceChargeId',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  serviceChargeMobileController.removeServiceCharge,
)

/**
 * GET /api/v1/mobile/venues/:venueId/customers/:customerId/loyalty
 * "Recompensas": balance + program rules for the customer on the check.
 * Optional ?orderId= caps the redeemable amount at that check's total.
 */
router.get(
  '/venues/:venueId/customers/:customerId/loyalty',
  authenticateTokenMiddleware,
  lealtadOLoGanado(req => req.params.customerId),
  checkPermission('loyalty:read'),
  loyaltyMobileController.getCustomerLoyalty,
)

/**
 * GET /api/v1/mobile/venues/:venueId/customers/:customerId/stamp-card
 * Cartilla de sellos del cliente (avance, `version` y `stampsEnabled`) para el ajuste manual y para saber si tiene premios por usar.
 */
router.get(
  '/venues/:venueId/customers/:customerId/stamp-card',
  authenticateTokenMiddleware,
  lealtadOLoGanado(req => req.params.customerId),
  checkPermission('loyalty:read'),
  loyaltyDashboardController.getStampCardHandler,
)

/**
 * GET /api/v1/mobile/venues/:venueId/customers/:customerId/stamp-card/checkout
 * hz:797e1cc9:D2: la tarjeta para usar un premio en «Cobrar» con la clienta elegida por nombre: lo que contesta el escaneo, sin su
 * nombre. `?acceptsComboRewards=true`: la caja sabe canjear combos (sin la marca no viajan), igual que en el escaneo.
 */
router.get(
  '/venues/:venueId/customers/:customerId/stamp-card/checkout',
  authenticateTokenMiddleware,
  lealtadOLoGanado(req => req.params.customerId),
  checkPermission('loyalty:read'),
  loyaltyMobileController.getStampCardForCheckout,
)

/**
 * POST /api/v1/mobile/venues/:venueId/customers/:customerId/stamps/adjust
 * Ajuste manual de sellos desde el POS (deja la cartilla abierta en `stampsEarned`; 409 si cambió).
 * `Idempotency-Key` opcional: con la misma llave y el mismo cuerpo contesta el ajuste que ya hizo.
 */
router.post(
  '/venues/:venueId/customers/:customerId/stamps/adjust',
  authenticateTokenMiddleware,
  conClave, // hz:95925cb6:D3: antes del permiso, para que repetir no pida otro PIN de gerente
  checkFeatureAccess('LOYALTY_PROGRAM'),
  checkPermission('loyalty:adjust'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(AdjustStampsSchema),
  loyaltyDashboardController.adjustStampsHandler,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/loyalty/redeem
 * Burns points and applies the matching discount to the OPEN check in ONE
 * transaction (see loyalty.mobile.service — the dashboard path never did).
 */
router.post(
  '/venues/:venueId/order-operations/:operationId/resolve',
  authenticateTokenMiddleware,
  requireVenueMembership,
  httpOperationMobileController.resolveOperation,
)

router.post(
  '/venues/:venueId/orders/:orderId/loyalty/redeem',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  lealtadOLoGanado(req => req.body?.customerId),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  loyaltyMobileController.redeemPoints,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/details
 * Partial update of the check's metadata: { name?, notes?, covers?, customerId? }
 */
router.post(
  '/venues/:venueId/orders/:orderId/details',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:update'),
  checkTableOwnership('order'),
  orderMobileController.updateOrderDetails,
)

// Mismo candado que la cortesía de la cuenta entera (ver arriba).
router.post(
  '/venues/:venueId/orders/:orderId/items/:itemId/comp',
  authenticateTokenMiddleware,
  httpOperationGuard(true),
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('orders:comp'),
  checkTableOwnership('order'),
  orderMobileController.compOrderItem,
)

/**
 * POST /api/v1/mobile/venues/:venueId/orders/:orderId/items/:itemId/void
 * «Anular producto» (Flautas, 20-nov): el renglón sale de la cuenta, aunque ya esté en cocina. Body: { reason, expectedVersion? }.
 * También lo agregado por error a la cuenta de una cita (hz:97e5caff:D4); ahí `expectedVersion` es obligatoria (sin ella, 409).
 * Los candados de la cortesía de renglón con `orders:void` (sin él, el PIN de gerente del 403 `overridable`). La forma antes que
 * el permiso: un cuerpo inválido no le pide el PIN al gerente para después decir 400. Sin recibos HTTP (las apps no los mandan).
 */
router.post(
  '/venues/:venueId/orders/:orderId/items/:itemId/void',
  authenticateTokenMiddleware,
  httpOperationGuard(false),
  checkFeatureAccess('TABLE_SERVICE'),
  validateRequest(voidOrderItemSchema),
  checkPermission('orders:void'),
  checkTableOwnership('order'),
  orderMobileController.voidOrderItem,
)

/**
 * GET /api/v1/mobile/venues/:venueId/end-of-day
 * "Cierre del día": the day's sales by tender + blockers (open checks, open
 * cash drawers, clocked-in staff). Read-only aggregator.
 */
router.get(
  '/venues/:venueId/end-of-day',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  // No bloquea: sólo marca si puede ver el esperado; sin el permiso, el redondeo de efectivo no viaja (conteo ciego).
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  cashDrawerMobileController.getEndOfDay,
)

/**
 * GET /api/v1/mobile/venues/:venueId/cash-without-drawer?fecha=&cursor=&limite=
 * «Efectivo sin corte» (hz:de3ca3e4:D1, plan v12 §4): el efectivo del día que no entró a ninguna caja, renglón por renglón, con su
 * total exacto. Mismo permiso que el Cierre del día, donde vive su total («Sin caja»).
 */
router.get(
  '/venues/:venueId/cash-without-drawer',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  cashDrawerMobileController.getEfectivoSinCorte,
)

/**
 * GET /api/v1/mobile/venues/:venueId/cash-drawer/tender-breakdown?from=&to=
 * Payments grouped by method for the corte de caja Z-report (card + cash + other).
 */
router.get(
  '/venues/:venueId/cash-drawer/tender-breakdown',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  cashDrawerMobileController.getTenderBreakdown,
)

/**
 * GET /api/v1/mobile/venues/:venueId/cash-drawer/category-breakdown?sesionId=
 * «Ventas por categoría» del corte de ESA caja (hz:310453f8:D3). Mismo permiso que el desglose por forma de pago: no pide `reports:read`.
 */
router.get(
  '/venues/:venueId/cash-drawer/category-breakdown',
  authenticateTokenMiddleware,
  // En todos los planes, también cortes de días anteriores (founder, 22-dic-2026): hz:310453f8:D3
  checkPermission('payments:read'),
  // No bloquea: con la caja abierta y sin el permiso, los importes no viajan (conteo ciego).
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  cashDrawerMobileController.getCategoryBreakdown,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-drawer/sync
 * Bulk sync events from mobile (offline-first support).
 * Body: { events: Array<{ type, amount, note?, staffId, staffName, orderId?, createdAt? }> }
 */
router.post(
  '/venues/:venueId/cash-drawer/sync',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  marcarPermiso('cash-drawer:pay-out', 'puedeRetirar'), // /sync es la otra puerta del PAY_OUT: misma regla con y sin red
  cashDrawerMobileController.syncEvents,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-drawer/no-sale-opens
 * hz:e255fb63:D1: «Abrir cajón» sin una venta. Body: { localId: UUID, openedAt: ISO, staffId? }
 *
 * No pide `cash-drawer:open-no-sale` a propósito: ya se tocó «Abrir cajón» (la app decidió, o un gerente puso su PIN) y rechazarlo borraría
 * el registro. Sólo pide ser de la sucursal. La misma `localId` dos veces es la misma apertura (200).
 */
router.post(
  '/venues/:venueId/cash-drawer/no-sale-opens',
  authenticateTokenMiddleware,
  requireVenueMembership,
  validateRequest(cajonSinVentaSchema),
  cashDrawerMobileController.registrarAperturaSinVenta,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-machine/sales
 * Máquina de efectivo (fase 1a, R4-1): UNA operación de la QuickPay por petición (folio = `referenceCC`). `PAGADO` crea la cuenta
 * y su pago en la misma transacción que el cierre; `CANCELADO`/`GUARDADO`, sólo el cierre. Idempotente por folio.
 * Body: { referenceCC, cierre: { outcome, dueCents, saleCents, tipCents, creditCents, changeDispensedCents, occurredAt?, occurredAtKnown, saleShiftId? }, pedido? }
 */
router.post(
  '/venues/:venueId/cash-machine/sales',
  authenticateTokenMiddleware,
  validateRequest(registrarVentaDeLaMaquinaSchema),
  checkPermission('payments:create'),
  cashMachineMobileController.registrarVenta,
)

/** GET /api/v1/mobile/venues/:venueId/cash-machine/sales/:referenceCC — la misma evidencia que el POST (acuse perdido). */
router.get(
  '/venues/:venueId/cash-machine/sales/:referenceCC',
  authenticateTokenMiddleware,
  validateRequest(consultarVentaDeLaMaquinaSchema),
  checkPermission('payments:read'),
  cashMachineMobileController.consultarVenta,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-machine/binding — emparejar ESTA PC (la del `X-Device-ID`) con la máquina (R4-3, R5#3).
 * Body: { machineIp }. 201 { bindingId, credential }: la credencial sale una sola vez y viaja después en `X-Cash-Machine-Credential`.
 * Revoca a la PC anterior de esa máquina. Sólo una sesión con `cash-machine:configure` (R5#10). Recorte R1: con cobros a medias
 * (dudas o desenlaces sin terminar) 409 `CASH_MACHINE_FOLIOS_PENDING` `{ count, folios: [{ referenceCC, kind }] }`, sin revocar nada.
 */
router.post(
  '/venues/:venueId/cash-machine/binding',
  authenticateTokenMiddleware,
  validateRequest(emparejarAparatoSchema),
  checkPermission('cash-machine:configure'),
  cashMachineMobileController.emparejar,
)

/** DELETE /api/v1/mobile/venues/:venueId/cash-machine/binding — esta PC deja de ser emisor. 200 { revoked }; con cobros a medias, el mismo 409. */
router.delete(
  '/venues/:venueId/cash-machine/binding',
  authenticateTokenMiddleware,
  validateRequest(desemparejarAparatoSchema),
  checkPermission('cash-machine:configure'),
  cashMachineMobileController.desemparejar,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-machine/quote — el total del carrito ANTES del `paycash`, con la lógica de `POST /orders`
 * y sin escribir nada (R4-2). Body: el mismo de `POST /orders`. 200 { quoteId, expiresAt, totalCents, saleCents, tipCents,
 * discountCents, renglones, cobrableEnMaquina, motivo? }. Sin guardias de cortesía ni de aprobación: un carrito con descuento contesta
 * `motivo: 'DESCUENTO'` (la fase 1a no lo cobra en la máquina; decisión a del founder, Codex r1 #9). Recorte R6 (Codex servidor r8): un
 * carrito ligado a una reserva o clase → `RESERVA`, antes que nada; un carrito de más de 512 KiB → `CARRITO_MUY_GRANDE` (su cierre y su
 * duda leen hasta 4 MiB, `config/cuerpoJson.ts`).
 */
router.post(
  '/venues/:venueId/cash-machine/quote',
  authenticateTokenMiddleware,
  validateRequest(cotizarParaLaMaquinaSchema),
  checkPermission('payments:create'),
  cashMachineMobileController.cotizar,
)

/**
 * POST /api/v1/mobile/venues/:venueId/cash-machine/doubts — «Cobros en duda» (R4-4, R5#6): la PC perdió el cierre y no sabe cómo
 * terminó. La MISMA puerta que la venta: `payments:create` y la PC emparejada (`X-Cash-Machine-Credential`). Idempotente por folio.
 * La resuelve un gerente SÓLO en el panel (recorte R2).
 * Body: { referenceCC, dueCents, saleCents, tipCents, pedido, startedAt, lastSeen?, saleShiftId?, creditCents? }. 200 { status: 'ABIERTO' }
 * o la evidencia del cierre si el folio ya se resolvió. H3/H4 (Codex servidor r5): la ruta sólo exige el folio y el adeudo como número;
 * lo demás lo lee el servicio después de guardar la duda (nunca un 400 sin evidencia). H1: `creditCents` (opcional) = lo que vio entrar.
 */
router.post(
  '/venues/:venueId/cash-machine/doubts',
  authenticateTokenMiddleware,
  validateRequest(subirDudaDeLaMaquinaSchema),
  checkPermission('payments:create'),
  cashMachineMobileController.subirDuda,
)

/** GET /api/v1/mobile/venues/:venueId/cash-machine/doubts/:referenceCC — la PC pregunta cada 60 s: { status: 'ABIERTO' } o la evidencia. */
router.get(
  '/venues/:venueId/cash-machine/doubts/:referenceCC',
  authenticateTokenMiddleware,
  validateRequest(consultarDudaDeLaMaquinaSchema),
  checkPermission('payments:read'),
  cashMachineMobileController.consultarDuda,
)

// Recorte R2 (founder «a», 21-nov): listar, resolver y revisar los cobros de la máquina es SÓLO del panel (`dashboard.routes.ts`). La PC
// sube su duda y la consulta; el POS no tiene bandeja.

/**
 * GET /api/v1/mobile/venues/:venueId/shifts/business-current — el turno vivo del NEGOCIO para la PC de la máquina, que no tiene gaveta
 * (R3#8, Codex r1 #13). 200 `{ shiftId, startTime }` o `null`. `payments:create` o `shifts:read` (Codex r2 #6, el contrato del plan):
 * sólo devuelve el id y el inicio del turno vivo, y quien cobra en la máquina lo necesita aunque su rol no lea turnos.
 */
router.get(
  '/venues/:venueId/shifts/business-current',
  authenticateTokenMiddleware,
  validateRequest(turnoDelNegocioSchema),
  checkAnyPermission(['payments:create', 'shifts:read']),
  cashMachineMobileController.turnoDelNegocio,
)

// ============================================================================
// PURCHASE ORDERS
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/purchase-orders
 * List purchase orders (paginated, with filters).
 * Query: { page?, pageSize?, status?, dateFrom?, dateTo?, search? }
 */
router.get(
  '/venues/:venueId/purchase-orders',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  purchaseOrderMobileController.listPurchaseOrders,
)

/**
 * POST /api/v1/mobile/venues/:venueId/purchase-orders
 * Create a new purchase order.
 * Body: { supplierName, items: [{ rawMaterialId, quantity, unitPrice, unit?, notes? }], notes?, expectedDate? }
 */
router.post(
  '/venues/:venueId/purchase-orders',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:create'),
  exigirVerCostos,
  purchaseOrderMobileController.createPurchaseOrder,
)

/**
 * GET /api/v1/mobile/venues/:venueId/purchase-orders/costos-sugeridos?supplierId=&ids=a,b
 * hz:99a60f18:D1: costo sugerido por renglón. Va ANTES de `/:poId`, que tomaría «costos-sugeridos» como folio.
 */
router.get(
  '/venues/:venueId/purchase-orders/costos-sugeridos',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  exigirVerCostos,
  purchaseOrderMobileController.getCostosSugeridos,
)

/**
 * GET /api/v1/mobile/venues/:venueId/purchase-orders/on-order
 * D54: por artículo, las órdenes abiertas que ya lo traen (aviso de «Nueva orden» en la tablet). Sólo lee.
 * Query: { productIds?, rawMaterialIds?, excludeOrderId? } — ids separados por coma, hasta 100.
 * 🔴 Estática: va ANTES de `/purchase-orders/:poId`, o «on-order» se lee como un id.
 */
router.get(
  '/venues/:venueId/purchase-orders/on-order',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  validateRequest(YaPedidoQuerySchema),
  getYaPedido,
)

/**
 * GET /api/v1/mobile/venues/:venueId/purchase-orders/:poId
 * Get purchase order detail with items.
 */
router.get(
  '/venues/:venueId/purchase-orders/:poId',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  purchaseOrderMobileController.getPurchaseOrder,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/purchase-orders/:poId/status
 * Update purchase order status (send, cancel, approve, etc.).
 * Body: { status: string }
 */
router.put(
  '/venues/:venueId/purchase-orders/:poId/status',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  // D44 (hz:77bc0e80:D44): «editar», como el panel; con «crear» se aprobaba y se metían existencias.
  checkPermission('inventory:update'),
  ordenEnviadaConCostos,
  purchaseOrderMobileController.updateStatus,
)

/**
 * POST /api/v1/mobile/venues/:venueId/purchase-orders/:poId/email
 * «Mandar por correo» la orden al proveedor (hz:99a60f18:D1). `Idempotency-Key` por confirmación; body: { updatedAt, correo }
 */
router.post(
  '/venues/:venueId/purchase-orders/:poId/email',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:update'),
  exigirVerCostos,
  purchaseOrderMobileController.mandarPorCorreo,
)

/**
 * POST /api/v1/mobile/venues/:venueId/purchase-orders/:poId/receive
 * Receive stock from a purchase order. Creates inventory movements.
 * Body: { items: [{ itemId: string, receivedQuantity: number }] }
 */
router.post(
  '/venues/:venueId/purchase-orders/:poId/receive',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  // D44 (hz:77bc0e80:D44): «editar», como el panel; con «crear» se aprobaba y se metían existencias.
  checkPermission('inventory:update'),
  purchaseOrderMobileController.receiveStock,
)

// ============================================================================
// INVENTORY TRANSFERS
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/transfers
 * List inventory transfers (paginated).
 * Query: { page?, pageSize? }
 */
router.get(
  '/venues/:venueId/transfers',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  transferMobileController.listTransfers,
)

/**
 * POST /api/v1/mobile/venues/:venueId/transfers
 * Create a new inventory transfer.
 * Body: { fromLocationName, toLocationName, items: [{ productId, productName, quantity }], notes? }
 * Quién la crea sale de la sesión.
 */
router.post(
  '/venues/:venueId/transfers',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:create'),
  transferMobileController.createTransfer,
)

/**
 * GET /api/v1/mobile/venues/:venueId/transfers/:id
 * Get transfer detail.
 */
router.get(
  '/venues/:venueId/transfers/:id',
  authenticateTokenMiddleware,
  checkPermission('inventory:read'),
  transferMobileController.getTransfer,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/transfers/:id/status
 * Update transfer status (send, complete, cancel).
 * Body: { status: string }
 */
router.put(
  '/venues/:venueId/transfers/:id/status',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:create'),
  transferMobileController.updateStatus,
)

// ============================================================================
// REFUNDS (Unassociated)
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * POST /api/v1/mobile/venues/:venueId/refunds
 * Create an unassociated refund (not tied to a specific order).
 * Body: { amount: number (cents), reason: string, method, staffName?: string }
 *
 * `method` es cómo se devolvió el dinero DE VERDAD: CASH sale del cajón;
 * CREDIT_CARD/DEBIT_CARD significa que la devolución la hizo la TERMINAL con su
 * propia función —no hay API para eso— y aquí sólo se registra para que la
 * venta deje de contar como cobrada, sin tocar el arqueo.
 */
router.post(
  '/venues/:venueId/refunds',
  authenticateTokenMiddleware,
  checkPermission('payments:create'),
  refundMobileController.createRefund,
)

/**
 * «Devolver con: Efectivo de la caja» pide `payments:refund-to-cash` EN LUGAR de `payments:refund` (founder, 1-oct-2026):
 * el dinero sale del cajón por un cobro que no entró ahí. La dependencia refund-to-cash → refund deja la autorización
 * equivalente. Sin el permiso no se bloquea: es el 403 de siempre, que el POS convierte en el código del encargado.
 *
 * 🔴 UNA sola revisión por petición: el código del encargado es de un solo uso y de UN permiso. Dos revisiones
 * encadenadas gastaban el código en la primera y la segunda lo rechazaba (mesero escogiendo efectivo: sin salida).
 *
 * «Saldo a favor» (`STORE_CREDIT`) pide `payments:refund`, el mismo que un reembolso (spec 2026-10-30-saldo-a-favor §5.5): no sale
 * dinero del cajón.
 */
const revisarReembolso = checkPermission('payments:refund')
const revisarDevolverEnEfectivo = checkPermission('payments:refund-to-cash')
// Máquina de efectivo (Codex r1 #14, decisión c): una venta de la QuickPay devuelta en efectivo (medio vacío o «Efectivo») también pide
// `payments:refund-to-cash`. La regla vive en `permisoDeReembolsoSegunElCobro`, la misma del panel y de la terminal.
export const permisoDeReembolso = permisoDeReembolsoSegunElCobro({ paymentIdDe: req => req.params.paymentId, entrada: 'POS' })

// Una sola revisión: el código del encargado autoriza un permiso y se consume una vez.
export const permisoDeCambio = Object.assign(
  async (req: Request, res: Response, next: NextFunction) => {
    // Un reintento propio ya autorizado no gasta otro PIN; el servicio comprueba la huella del cuerpo.
    // shortcut: dos simultáneas aún dan 201 + 403 y el siguiente reintento pasa; ampliar si se exige 201 + 200 simultáneo.
    let existing: { staffId: string } | null = null
    try {
      existing = await prisma.exchange.findUnique({
        where: { venueId_idempotencyKey: { venueId: req.params.venueId, idempotencyKey: req.body.idempotencyKey } },
        select: { staffId: true },
      })
    } catch {
      // Si falla la lectura, se exige el permiso normal; nunca se concede acceso por el fallo.
    }
    if (existing && existing.staffId === req.authContext!.userId) return next()

    const settlement = req.body?.settlement
    return settlement?.kind === 'PAYOUT' && settlement.method === 'CASH' && settlement.cashFromNonCash === true
      ? revisarDevolverEnEfectivo(req, res, next)
      : revisarReembolso(req, res, next)
  },
  { requiredPermission: 'payments:refund' as const },
)

// Cerrar (complete/cancel) un cambio que la misma persona creó en esta sucursal no pide otro PIN: el código del encargado
// ya autorizó el cambio al crearlo y es de un solo uso. Cualquier otra persona, otra sucursal o una lectura fallida → permiso normal.
export const permisoDeCerrarCambio = Object.assign(
  async (req: Request, res: Response, next: NextFunction) => {
    let existing: { staffId: string; venueId: string } | null = null
    try {
      existing = await prisma.exchange.findUnique({ where: { id: req.params.exchangeId }, select: { staffId: true, venueId: true } })
    } catch {
      // Sin la lectura se exige el permiso normal; nunca se concede acceso por el fallo.
    }
    if (existing && existing.venueId === req.params.venueId && existing.staffId === req.authContext!.userId) return next()
    return revisarReembolso(req, res, next)
  },
  { requiredPermission: 'payments:refund' as const },
)

/**
 * POST /api/v1/mobile/venues/:venueId/payments/:paymentId/refund
 * Issue an associated refund (by amount OR by items, with optional restock).
 * Mobile wrapper that delegates to the shared dashboard refund service.
 * `cajaDelCobro: "NINGUNA"` (hz:d412f812:D4): el aparato ya contó su caja y el cierre sigue por subir; aquí todavía sale abierta.
 */
router.post(
  '/venues/:venueId/payments/:paymentId/refund',
  authenticateTokenMiddleware,
  cajaDelCobroDelCuerpo,
  permisoDeReembolso,
  refundMobileController.issueAssociatedRefund,
)

/** De qué cobros de la cuenta saldría la devolución de unos productos (hz:801a9cf9:D2). Sólo lee. */
router.post(
  '/venues/:venueId/payments/:paymentId/refund/preview',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  refundMobileController.previewRefund,
)

router.post(
  '/venues/:venueId/exchanges',
  authenticateTokenMiddleware,
  validateRequest(createExchangeSchema),
  permisoDeCambio,
  exchangeMobileController.createExchange,
)

router.post(
  '/venues/:venueId/exchanges/:exchangeId/complete',
  authenticateTokenMiddleware,
  validateRequest(exchangeIdParamsSchema),
  permisoDeCerrarCambio,
  exchangeMobileController.completeExchange,
)

router.post(
  '/venues/:venueId/exchanges/:exchangeId/cancel',
  authenticateTokenMiddleware,
  validateRequest(cancelExchangeSchema),
  permisoDeCerrarCambio,
  exchangeMobileController.cancelExchange,
)

// ============================================================================
// ESTIMATES / PRESUPUESTOS
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/estimates
 * List estimates (paginated, with filters).
 * Query: { page?, pageSize?, status?, dateFrom?, dateTo?, search? }
 */
router.get(
  '/venues/:venueId/estimates',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  estimateMobileController.listEstimates,
)

/**
 * POST /api/v1/mobile/venues/:venueId/estimates
 * Create a new estimate.
 * Body: { items: [{ productId?, productName, quantity, unitPrice }], staffName, customerName?, customerEmail?, customerPhone?, notes?, validUntil? }
 */
// 🔴 `estimates:create`, no `orders:create`: cotizar no es tomar comanda. Con el
// permiso de comanda la recepcionista (HOST) llenaba el presupuesto con el cliente
// enfrente y truena al guardar; darle `orders:create` le abriría de golpe líneas,
// cortesías, cargos y separar. `orders:create` implica `estimates:create` (puente), así
// que nadie que ya cotizaba pierde nada.
router.post(
  '/venues/:venueId/estimates',
  authenticateTokenMiddleware,
  conClave, // hz:40b5938b:D4: el POS repite solo un envío cuya respuesta se perdió; sin la llave quedaban dos iguales
  checkPermission('estimates:create'),
  estimateMobileController.createEstimate,
)

/**
 * GET /api/v1/mobile/venues/:venueId/estimates/:estimateId
 * Get estimate detail with items.
 */
router.get(
  '/venues/:venueId/estimates/:estimateId',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  estimateMobileController.getEstimate,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/estimates/:estimateId/status
 * Update estimate status (send, accept, reject, cancel).
 * Body: { status: string }
 */
// Enviar, aceptar, rechazar y cancelar son el ciclo de vida del MISMO presupuesto:
// mismo permiso que crearlo.
router.put(
  '/venues/:venueId/estimates/:estimateId/status',
  authenticateTokenMiddleware,
  checkPermission('estimates:create'),
  estimateMobileController.updateStatus,
)

/**
 * POST /api/v1/mobile/venues/:venueId/estimates/:estimateId/convert
 * Convert an accepted estimate to an order.
 */
// 🔴 CONVERTIR pide `estimates:create`, NO `orders:create`. (Antes decía lo contrario
// "a propósito"; la verificación mostró que dejaba al HOST a media función y el
// razonamiento no se sostiene.)
//
// 1. La autoridad YA se gastó antes: el HOST escribe los renglones y los PRECIOS al
//    crear el presupuesto, y lo ACEPTA (mismo permiso). `convertToOrder` no deja
//    escribir nada nuevo — COPIA verbatim lo ya aceptado. El candado estaba en el paso
//    equivocado.
// 2. Square: el permiso de presupuestos es el de facturas, y con Invoices Plus el
//    presupuesto se AUTO-CONVIERTE al aceptarlo el cliente, sin humano en medio. Si
//    convertir fuera frontera de autoridad, no se podría automatizar.
// 3. `orders:create` abre de más: es también el gate de `POST /orders/:orderId/items`
//    (agregar renglones a CUALQUIER cuenta abierta) y arrastra `inventory:read`.
//
// Nadie pierde: `orders:create` implica `estimates:create`. La orden que nace es inerte
// (PENDING/PENDING) y el HOST no puede cobrarla, editarla, descontarla ni anularla.
router.post(
  '/venues/:venueId/estimates/:estimateId/convert',
  authenticateTokenMiddleware,
  checkPermission('estimates:create'),
  estimateMobileController.convertToOrder,
)

// ============================================================================
// PRODUCT OPTIONS (Variants)
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/product-options
 * List all product options with values.
 */
router.get(
  '/venues/:venueId/product-options',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  productOptionMobileController.listProductOptions,
)

/**
 * POST /api/v1/mobile/venues/:venueId/product-options
 * Create a product option with values.
 * Body: { name: string, values: [{ value: string, sortOrder?: number }] }
 */
router.post(
  '/venues/:venueId/product-options',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  productOptionMobileController.createProductOption,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/product-options/:optionId
 * Update a product option and/or its values.
 * Body: { name?: string, values?: [{ value: string, sortOrder?: number }] }
 */
router.put(
  '/venues/:venueId/product-options/:optionId',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  productOptionMobileController.updateProductOption,
)

/**
 * DELETE /api/v1/mobile/venues/:venueId/product-options/:optionId
 * Delete a product option and all its values.
 */
router.delete(
  '/venues/:venueId/product-options/:optionId',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  productOptionMobileController.deleteProductOption,
)

// ============================================================================
// MEASUREMENT UNITS
// Authenticated endpoints - requires valid JWT
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/measurement-units
 * List custom measurement units for a venue.
 */
router.get(
  '/venues/:venueId/measurement-units',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  measurementUnitMobileController.listMeasurementUnits,
)

/**
 * POST /api/v1/mobile/venues/:venueId/measurement-units
 * Create a custom measurement unit.
 * Body: { name: string, abbreviation: string }
 */
router.post(
  '/venues/:venueId/measurement-units',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  measurementUnitMobileController.createMeasurementUnit,
)

/**
 * DELETE /api/v1/mobile/venues/:venueId/measurement-units/:id
 * Delete a custom measurement unit.
 */
router.delete(
  '/venues/:venueId/measurement-units/:id',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  measurementUnitMobileController.deleteMeasurementUnit,
)

// ============================================================================
// KDS (Kitchen Display System)
// Authenticated endpoints - requires valid JWT
//
// 🔴 Las 4 rutas llevaban SÓLO `requireVenueMembership`: cualquier miembro del
// venue, VIEWER incluido, podía crear comandas, cambiarles el estado y
// BUMPEARLAS — o sea borrar de la pantalla el trabajo de la cocina.
//
// El permiso se elige fail-open PARA LA COCINA, que es la regla de este dominio:
// se toma el más conservador que NO deje fuera a KITCHEN. `orders:update` es el
// que KITCHEN ya trae por default (avanzar comandas es su trabajo) y que también
// tiene el POS que crea la comanda tras el cobro (CASHIER/WAITER/MANAGER+).
// NO se inventa un namespace `kds:*`: habría nacido sin roles y habría apagado
// la cocina el día del deploy. Leer el tablero se queda en `orders:read`, que
// tienen los 9 roles — mirar la pantalla nunca debe requerir escritura.
// ============================================================================

/**
 * GET /api/v1/mobile/venues/:venueId/kds/orders
 * List active KDS orders for a venue.
 * Query: ?status=NEW,PREPARING,READY (default: active orders)
 */
router.get(
  '/venues/:venueId/kds/capabilities',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  kdsMobileController.getPreparationCapabilities,
)
router.get(
  '/venues/:venueId/kds/preparation',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  checkFeatureAccess('KITCHEN_DISPLAY'),
  kdsMobileController.getKitchenPreparation,
)

router.get(
  '/venues/:venueId/kds/orders',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  kdsMobileController.listKdsOrders,
)

/**
 * POST /api/v1/mobile/venues/:venueId/kds/orders
 * Create a new KDS order (after payment succeeds).
 * Body: { orderNumber, orderType?, orderId?, items: [{ productName, quantity, modifiers?, notes? }] }
 */
router.post(
  '/venues/:venueId/kds/orders',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.createKdsOrder,
)

/**
 * GET /api/v1/mobile/venues/:venueId/kds/orders/recent?stationId=
 * Últimas comandas terminadas («Recientes», para deshacer un LISTO por error). Etapa 3 del KDS.
 */
router.get(
  '/venues/:venueId/kds/orders/recent',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  kdsMobileController.listRecentKdsOrders,
)

/**
 * GET /api/v1/mobile/venues/:venueId/kds/pantallas-desconectadas
 * D6 de Flautas (opción B): qué pantallas de cocina del negocio no han pedido su tablero en 90 s. Sólo lee.
 */
router.get(
  '/venues/:venueId/kds/pantallas-desconectadas',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  kdsMobileController.listarPantallasDesconectadas,
)

/**
 * POST /api/v1/mobile/venues/:venueId/kds/orders/bump-batch
 * «Marcar todas listas». Body: { ids: string[] } (1..100). Etapa 3 del KDS.
 */
router.post(
  '/venues/:venueId/kds/orders/bump-batch',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.bumpKdsOrdersBatch,
)

/**
 * POST /api/v1/mobile/venues/:venueId/kds/orders/:id/recall
 * «Deshacer»: la comanda terminada vuelve a la cocina. Etapa 3 del KDS.
 */
router.post(
  '/venues/:venueId/kds/orders/:id/recall',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.recallKdsOrder,
)

/**
 * POST /api/v1/mobile/venues/:venueId/kds/orders/:id/finish
 * «Terminar comanda» (hz:6ee38407:D2): la cocina termina de un toque la comanda con tiempos entera; lo que faltaba queda Listo.
 * Body: { vistas: [{ id, preparationRevision }] } (lo que vio la cocina de cada fila). El mismo permiso que «Marcar listo» desde
 * la cocina, sin dueño de mesa y sin PIN. Respuestas: 200 { terminada, pendientesDeLiberar, items } · 409 KDS_FINISH_STALE
 * («La comanda cambió. Revisa el tablero.») si alguna fila cambió, sin escribir nada.
 */
router.post(
  '/venues/:venueId/kds/orders/:id/finish',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  validateRequest(finishKdsOrderSchema),
  kdsMobileController.finishKdsOrder,
)

/**
 * Reclamar / confirmar / soltar la impresión de una comanda que llegó sola.
 *
 * Permiso `orders:update`, el MISMO que ya pide crear y avanzar una comanda: quien puede
 * mover el tablero puede imprimirlo. Inventar un permiso nuevo aquí dejaría el papel sin
 * salir para todos hasta que alguien se acordara de otorgarlo — y en este dominio el
 * fail-safe no puede ser no imprimir.
 */
router.post(
  '/venues/:venueId/kds/orders/:id/claim-print',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.claimKdsPrint,
)

router.post(
  '/venues/:venueId/kds/orders/:id/confirm-print',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.confirmKdsPrinted,
)

router.post(
  '/venues/:venueId/kds/orders/:id/release-print',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.releaseKdsPrint,
)

/**
 * GET /api/v1/mobile/venues/:venueId/kds/orders/:kdsOrderId/courier
 * "¿Quién trae este pedido?" — nombre, teléfono (con su código) y vehículo del repartidor,
 * cuando el proveedor ya asignó a alguien. `orders:read`, igual que ver el tablero: es una
 * lectura, no una acción sobre la comanda.
 */
router.get(
  '/venues/:venueId/kds/orders/:kdsOrderId/courier',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  kdsMobileController.fetchKdsCourier,
)

/**
 * POST /api/v1/mobile/venues/:venueId/kds/orders/:kdsOrderId/items/:itemId/out-of-stock
 * «No tengo este artículo»: pide al proveedor retirar el renglón de un pedido de reparto (el
 * cliente recibe el aviso en su app). `orders:update`, el mismo que avanzar la comanda: es la
 * cocina la que sabe que se acabó. 200 · 202 · 409 · 502 (spec KDS Uber §3.3).
 */
router.post(
  '/venues/:venueId/kds/orders/:kdsOrderId/items/:itemId/out-of-stock',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.reportKdsItemOutOfStock,
)

/**
 * POST …/out-of-stock/retry `{ expectedAttempt }` — reintento HUMANO de un aviso que el proveedor
 * no confirmó, a partir de `canRetryAt` (§3.5). Dos cajeros a la vez producen UN solo intento.
 */
router.post(
  '/venues/:venueId/kds/orders/:kdsOrderId/items/:itemId/out-of-stock/retry',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.retryKdsItemOutOfStock,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/kds/orders/:id/status
 * Update KDS order status.
 * Body: { status: "PREPARING" | "READY" | "COMPLETED" }
 */
router.put(
  '/venues/:venueId/kds/orders/:id/status',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.updateKdsOrderStatus,
)

/**
 * POST /api/v1/mobile/venues/:venueId/kds/orders/:id/bump
 * Mark KDS order as COMPLETED instantly.
 */
router.post(
  '/venues/:venueId/kds/orders/:id/bump',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:update'),
  kdsMobileController.bumpKdsOrder,
)

// ============================================================================
// PRINT STATIONS (PRINT_STATIONS) — routing config + gateway outbox replica
// Feature gratis/core. print-config lo lee cualquiera que toma/rutea órdenes
// (orders:read); la réplica del outbox la escribe el gateway designado (también orders:read).
// ============================================================================
router.get(
  '/venues/:venueId/print-config',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(printConfigParamSchema),
  printMobileController.getPrintConfig,
)
// Etapa 3 del KDS: prender/apagar la pantalla de una estación desde la tablet — el MISMO registro y las mismas
// reglas que el dashboard (quien configura impresoras; prender pasa por la puerta de lanzamiento y el plan Pro).
router.put(
  '/venues/:venueId/print-stations/:stationId/kitchen-display',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('printers:manage'),
  validateRequest(setKitchenDisplaySchema),
  printMobileController.setStationKitchenDisplay,
)
// «La impresora que se encuentra sola» (Testarudo, 2-oct): la tablet encontró una impresora de red en otra dirección
// (DHCP) y lo avisa para que el panel y las demás tablets la tengan. Mismo permiso que leer la config: quien imprime
// comandas la puede corregir; el service sólo acepta red local, nunca pisa una corrección más nueva (CAS) y audita.
router.post(
  '/venues/:venueId/printers/:printerId/observed',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  validateRequest(impresoraObservadaSchema),
  printMobileController.reportarImpresoraObservada,
)
// El GERENTE se entera de que una impresora no imprime (hz:ffa5d034:D3): cualquier aparato que manda comandas reporta lo que debe,
// sin que nadie lo designe. Mismo permiso que `observed`.
router.put(
  '/venues/:venueId/kitchen-pending',
  authenticateTokenMiddleware,
  requireVenueMembership,
  checkPermission('orders:read'),
  validateRequest(kitchenPendingSchema),
  printMobileController.putKitchenPending,
)
// La caja la llama sola tras cada comanda (hz:2eb4740a:D9): mismo permiso que `observed`. El candado es el aparato designado.
router.post(
  '/venues/:venueId/print-jobs/sync',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(syncPrintJobsSchema),
  printMobileController.syncPrintJobs,
)
router.post(
  '/venues/:venueId/print-gateway/heartbeat',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(gatewayHeartbeatSchema),
  printMobileController.gatewayHeartbeat,
)

// ============================================================================
// VALES POR ÁREA (AREA_TICKETS) — cuenta compartida entre áreas emisoras
// Contrato CONGELADO §6 del spec 2026-07-28-vales-por-area-y-bascula-design.md.
// Las rutas y sus nombres NO se cambian: Android se implementa contra esto.
//
// 🔴 EL GATE DE PLAN VA SÓLO EN "ABRIR" (§2). `AREA_TICKETS` es PRO (blanket: NO
// va en PREMIUM_ONLY_CODES). Consultar, agregar a un vale YA abierto, reclamar y
// **entregar** quedan SIN gate a propósito: si el plan vence a media mañana, hay
// producto de un cliente guardado en el mostrador y dejarlo secuestrado detrás de
// un paywall sería indefendible. Lo que se corta es abrir vales NUEVOS.
// ============================================================================

/**
 * POST /api/v1/mobile/devices/partition
 * Asigna (o devuelve) la partición del dispositivo. Se llama al iniciar sesión.
 * Sin gate de plan: sin partición el dispositivo no puede ni consultar un vale ya
 * abierto, y el venue puede haber caído de plan con producto en el mostrador.
 */
router.post('/devices/partition', authenticateTokenMiddleware, areaTicketMobileController.assignDevicePartition)

/**
 * POST /api/v1/mobile/venues/:venueId/area-tickets
 * Abre la cuenta con el código ACUÑADO POR EL CLIENTE. Único endpoint con gate.
 */
router.post(
  '/venues/:venueId/area-tickets',
  authenticateTokenMiddleware,
  (req, res, next) => checkPermission(Array.isArray(req.body?.lines) ? 'area-tickets:issue' : 'orders:create')(req, res, next),
  checkFeatureAccess('AREA_TICKETS'),
  (req, res, next) =>
    Array.isArray(req.body?.lines)
      ? areaTicketV7MobileController.issue(req, res, next)
      : areaTicketMobileController.openAreaTicket(req, res, next),
)

// V7 es aditivo: los endpoints legacy de arriba/abajo siguen disponibles para
// apps desplegadas. La forma del body (`lines` vs `items + code`) discrimina la
// emisión sin reinterpretar una petición vieja.
router.get(
  '/venues/:venueId/area-ticket-settings',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  areaTicketV7MobileController.getSettings,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/terminals/:terminalId/area-role
 * D3: el aparato guarda su propio papel en los vales (caja o emite vales de un área). Sólo su terminal (X-Device-Id).
 */
router.put(
  '/venues/:venueId/terminals/:terminalId/area-role',
  authenticateTokenMiddleware,
  validateRequest(areaRoleSchema),
  checkPermission('area-tickets:configure'),
  areaTicketV7MobileController.setAreaRole,
)

/**
 * PUT /api/v1/mobile/venues/:venueId/fulfillment-areas/:areaId/comanda
 * D2 de vales: «Manda comanda a cocina» del área que ESTE aparato emite (X-Device-Id). Mismo permiso que el papel.
 */
router.put(
  '/venues/:venueId/fulfillment-areas/:areaId/comanda',
  authenticateTokenMiddleware,
  validateRequest(areaComandaSchema),
  checkPermission('area-tickets:configure'),
  areaTicketV7MobileController.setAreaComanda,
)

// 🔴 `SCALE_INTEGRATION` es PREMIUM (basePlan.service.ts) y NADIE lo exigía:
// ni esta ruta, ni iOS, ni Android. El código estaba declarado Premium y la
// báscula funcionaba en cualquier plan — una etiqueta de precio que no cobraba.
//
// El permiso va ANTES del candado de plan, por lo mismo que en upsell-rules:
// al revés, alguien ajeno al local se entera de qué contrata ese negocio antes
// de que se le diga que no pertenece.
router.get(
  '/venues/:venueId/scale-settings',
  authenticateTokenMiddleware,
  checkPermission('scale:use'),
  checkFeatureAccess('SCALE_INTEGRATION'),
  areaTicketV7MobileController.getScaleSettings,
)

router.post(
  '/venues/:venueId/scans/resolve',
  authenticateTokenMiddleware,
  areaTicketResolveRateLimiter,
  checkPermission('orders:read'),
  areaTicketV7MobileController.resolveScan,
)

router.post(
  '/venues/:venueId/area-ticket-checkouts',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  checkFeatureAccess('AREA_TICKETS'),
  areaTicketV7MobileController.createCheckout,
)

router.post(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/tickets',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  areaTicketV7MobileController.addTicket,
)

router.delete(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/tickets/:ticketId',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  areaTicketV7MobileController.removeTicket,
)

router.patch(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/tickets/:ticketId/lines/:lineId',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  areaTicketV7MobileController.setTicketLineQuantity,
)

router.post(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/materialize-order',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  areaTicketV7MobileController.materialize,
)

router.post(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/heartbeat',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  areaTicketV7MobileController.heartbeat,
)

router.post(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/prepare-payment',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  checkPermission('payments:create'),
  areaTicketV7MobileController.preparePayment,
)

router.get(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/payment-attempts/:attemptId',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  checkPermission('payments:read'),
  areaTicketV7MobileController.getPaymentAttempt,
)

// Quien cobra vales suelta la venta si no tiene dinero, sin la casilla «Cancelar vales» (founder, 22-dic-2026): hz:310453f8:D2
// Hacen falta los DOS: el mesero trae `orders:cancel-unpaid` de fábrica y no cobra vales. `basta` no repite la revisión del dinero: la
// hace `cancelAreaTicketCheckout` con la venta bloqueada, para todos, y contesta su 409; aquí sería una lectura sin candado y un 403 falso.
router.post(
  '/venues/:venueId/area-ticket-checkouts/:sessionId/cancel',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:cancel', {
    otroPermiso: { permiso: ['area-tickets:checkout', 'orders:cancel-unpaid'], basta: async () => true },
  }),
  areaTicketV7MobileController.cancelCheckout,
)

router.get(
  '/venues/:venueId/area-ticket-checkouts/:sessionId',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:checkout'),
  areaTicketV7MobileController.getCheckout,
)

router.post(
  '/venues/:venueId/area-tickets/:ticketId/print-attempts',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:issue'),
  areaTicketV7MobileController.recordPrintAttempt,
)

router.get(
  '/venues/:venueId/area-ticket-fulfillment/pending',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:deliver'),
  areaTicketV7MobileController.pendingFulfillment,
)

router.post(
  '/venues/:venueId/area-ticket-fulfillment/resolve',
  authenticateTokenMiddleware,
  areaTicketResolveRateLimiter,
  checkPermission('area-tickets:deliver'),
  areaTicketV7MobileController.resolveFulfillment,
)

router.post(
  '/venues/:venueId/area-tickets/:ticketId/fulfill',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:deliver'),
  areaTicketV7MobileController.fulfill,
)

// ─── COBRO EXTERNO (settlementRoute EXTERNAL) — Task 11 de
// "caja externa fase 1": la puerta HTTP de lo que ya construyeron las Tasks
// 6-9 en `areaTicketExternal.mobile.service.ts`. `handoff` y la cola comparten
// el permiso de emitir (`area-tickets:issue`, trabajo de piso — kitchen/waiter
// también lo tienen); `confirm` y `not-charged` exigen
// `area-tickets:confirm-external` (MANAGER+ — es una afirmación sobre dinero
// que Avoqado nunca vio, no una tarea de piso).
//
// Sin `checkFeatureAccess('AREA_TICKETS')` en ninguna de las cuatro: mismo
// criterio que ya explica el comentario de arriba para checkout/cancel/deliver
// — un vale YA emitido es un compromiso vigente, no una apertura nueva. El
// propio servicio (`markExternalHandoff`) deja explícito por qué NO llama a
// `assertAreaTicketsEnabled`.
router.post(
  '/venues/:venueId/area-tickets/:ticketId/external-settlement/handoff',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:issue'),
  validateRequest(handoffSchema),
  areaTicketExternalMobileController.handoff,
)

router.post(
  '/venues/:venueId/area-tickets/:ticketId/external-settlement/confirm',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:confirm-external'),
  validateRequest(confirmExternalSettlementSchema),
  areaTicketExternalMobileController.confirm,
)

router.post(
  '/venues/:venueId/area-tickets/:ticketId/external-settlement/not-charged',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:confirm-external'),
  validateRequest(notChargedSchema),
  areaTicketExternalMobileController.notCharged,
)

// 🔴 DEBE ir antes de `GET /area-tickets/:code` (justo abajo): mismo verbo y
// misma forma de ruta (2 segmentos bajo `area-tickets/`), y Express resuelve
// por ORDEN DE REGISTRO, no por especificidad — un segmento `:code` hace match
// de CUALQUIER string, incluida la palabra literal "pending-confirmation". Se
// verificó empíricamente en el RED de esta tarea: con este bloque después de
// `:code`, la petición caía en `resolveAreaTicket` (que por diseño responde
// SIEMPRE 200 con `state: NOT_FOUND` en vez de un 404) y el 200 salía por la
// razón equivocada — nunca llegaba a este controlador.
router.get(
  '/venues/:venueId/area-tickets/pending-confirmation',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:issue'),
  areaTicketExternalMobileController.listPendingConfirmation,
)

/**
 * GET /api/v1/mobile/venues/:venueId/area-tickets/:code
 * Resuelve el vale. SIEMPRE 200 con `state` (OPEN | CHECKOUT_CLAIMED | ALREADY_PAID
 * | DELIVERED | CANCELLED | NOT_FOUND) y `message` en español — nunca un 404 mudo.
 * Con límite de tasa: el verificador mod-10 es público y no es seguridad (§5.1).
 */
router.get(
  '/venues/:venueId/area-tickets/:code',
  authenticateTokenMiddleware,
  areaTicketResolveRateLimiter,
  checkPermission('orders:read'),
  areaTicketMobileController.resolveAreaTicket,
)

/**
 * POST /api/v1/mobile/venues/:venueId/area-tickets/:code/items
 * Agrega renglones (área o caja). El server pone el área desde
 * `Terminal.fulfillmentAreaId`, NUNCA desde el payload.
 */
router.post(
  '/venues/:venueId/area-tickets/:code/items',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  areaTicketMobileController.addAreaTicketItems,
)

/**
 * POST /api/v1/mobile/venues/:venueId/area-tickets/:code/claim
 * La caja reclama la cuenta (CHECKOUT_CLAIMED). Caduca sola a los 5 minutos.
 */
router.post(
  '/venues/:venueId/area-tickets/:code/claim',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  areaTicketMobileController.claimAreaTicket,
)

/**
 * POST /api/v1/mobile/orders/:id/fulfill
 * Entrega de TODOS los renglones de un área. Idempotente; exige PAID.
 */
router.post(
  '/orders/:id/fulfill',
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  areaTicketMobileController.fulfillOrderArea,
)

/**
 * GET /api/v1/mobile/venues/:venueId/fulfillment/pending
 * Vales PAGADOS y NO ENTREGADOS del área de esta terminal (o de `?fulfillmentAreaId`).
 */
router.get(
  '/venues/:venueId/fulfillment/pending',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  areaTicketMobileController.listPendingFulfillment,
)

// ─────────────────────────────────────────────────────────────────────────────
// Fase 8 del kiosco — "Mi clase ahora"
//
// El permiso es el más estrecho del catálogo a propósito: quien da la clase ve SU clase
// y nada más. `reservations:read` abriría la agenda entera del negocio.
// ─────────────────────────────────────────────────────────────────────────────
// Respaldo del kiosco: "no aparezco en la lista". El kiosco vive dentro de esta app y usa
// la sesión que ya tiene (la credencial de aparato es la Fase 3, que el founder sacó del
// piloto), así que entra por el espacio móvil y no por el de terminales.
// Compra en el kiosco: catálogo y enlace de pago para el QR. Sin PIN de empleado a
// propósito (decisión del founder) — lo que lo hace seguro es que el precio sale del
// catálogo y el cliente paga con SU tarjeta en SU teléfono, no que se pida un PIN.
router.get('/venues/:venueId/kiosk/packs', authenticateTokenMiddleware, kioskCheckInController.kioskPacks)
router.post('/venues/:venueId/kiosk/pack-checkout', authenticateTokenMiddleware, kioskCheckInController.kioskPackCheckout)
// El kiosco pregunta cada 3 s si ya se pagó (D3): PAID sólo cuando las clases ya son suyas.
router.get(
  '/venues/:venueId/kiosk/pack-checkout/:sessionId/status',
  authenticateTokenMiddleware,
  kioskCheckInController.kioskPackCheckoutStatus,
)

// Modo Autoservicio 0.e — lista y check-in del kiosco: `self-service:check-in` (la identidad «Autoservicio» de la
// Fase 1). Los puestos de fábrica con `reservations:update` también lo traen.
router.get(
  '/venues/:venueId/kiosk/roster',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.kioskRoster,
)
router.post(
  '/venues/:venueId/kiosk/reservations/:reservationId/check-in',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.kioskReservationCheckIn,
)
// hz:d46b99a0 — pedir (o reenviar) el código de llegada: un solo código por reserva y clase, 3 entregas.
router.post(
  '/venues/:venueId/kiosk/reservations/:reservationId/code',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.kioskReservationCode,
)
// Codex r4 #1: confirmar con el código en su propia ruta (la de check-in por reserva queda como antes para apps viejas).
router.post(
  '/venues/:venueId/kiosk/reservations/:reservationId/code/confirm',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.kioskReservationCodeConfirm,
)
router.post(
  '/venues/:venueId/kiosk/check-in',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.checkInByCode,
)
/**
 * @openapi
 * /api/v1/mobile/venues/{venueId}/kiosk/coach-clock:
 *   post:
 *     tags: [Mobile - Time Clock]
 *     summary: Botón «Coach» del kiosco (entrada o salida en UN paso)
 *     description: |
 *       La coach escribe su PIN y el servidor decide la única acción posible con su estado, y la aplica en el mismo toque.
 *       Una entrada de un día anterior se cierra como salida olvidada y NO se abre la de hoy (`STALE_CLOSED`). Si no se puede
 *       cerrar así (el negocio apagó ese cierre automático, o el reintento tampoco entró), no se escribe nada (`STALE_OPEN`:
 *       ciérrala en el mostrador). Una entrada vencida nunca se vuelve salida normal.
 *       El mismo `actionId` repetido devuelve el MISMO cuerpo de la primera vez, sin escribir ni contar intentos.
 *       Checada repetida: si la última checada de la persona en la sucursal (su entrada o su salida) fue hace menos de 5 min,
 *       contesta esa misma (con su hora y `replayed: true`) sin tocar la checada.
 *       Con foto obligatoria, 409 `PHOTO_REQUIRED` tanto para la entrada como para la salida.
 *       Un PIN malo es 422 (nunca 401). Más de 10 PIN malos en 15 min en la sucursal ⇒ 429.
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [pin, actionId]
 *             properties:
 *               pin:
 *                 type: string
 *                 description: PIN de 4 a 10 dígitos
 *               actionId:
 *                 type: string
 *                 format: uuid
 *                 description: UUID v4 que genera la D3 antes de mandar (se repite en el reintento)
 *     responses:
 *       200:
 *         description: Registrado
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 result:
 *                   type: string
 *                   enum: [CLOCKED_IN, CLOCKED_OUT, CLOCKED_OUT_FROM_BREAK, STALE_CLOSED, STALE_OPEN]
 *                 firstName:
 *                   type: string
 *                 at:
 *                   type: string
 *                   format: date-time
 *                 staleStartedAt:
 *                   type: string
 *                   format: date-time
 *                   description: Sólo con STALE_CLOSED o STALE_OPEN
 *                 replayed:
 *                   type: boolean
 *                   description: Sólo cuando la respuesta sale de lo ya guardado para (actionId, persona); las nuevas no lo traen
 *       400:
 *         description: Cuerpo mal formado, o la checada cambió mientras se registraba (`CHECADA_CAMBIO`)
 *       409:
 *         description: "`PHOTO_REQUIRED`: el negocio pide foto al checar (entrada y salida)"
 *       422:
 *         description: "`PIN_INCORRECTO`"
 *       429:
 *         description: "`{ code: 'DEMASIADOS_INTENTOS', retryAfterSeconds }`"
 */
router.post(
  '/venues/:venueId/kiosk/coach-clock',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.kioskCoachClock,
)
// Asistencia verificada (16-nov): la llave con la que el kiosco firma su QR (una por aparato; sirve sin red).
router.post(
  '/venues/:venueId/kiosk/qr-key',
  authenticateTokenMiddleware,
  checkPermission('self-service:check-in'),
  kioskCheckInController.kioskQrKey,
)

router.get(
  '/venues/:venueId/my-class-now',
  authenticateTokenMiddleware,
  checkPermission('class-sessions:read-assigned'),
  coachClassController.myClassNow,
)

export default router
