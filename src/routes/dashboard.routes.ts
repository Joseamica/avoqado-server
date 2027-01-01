import hybridBillingRoutes from './dashboard/hybridBilling.routes'
import planesLibresRoutes from './dashboard/planesLibres.routes'
import compraDePlanRoutes from './dashboard/compraDePlan.routes'
import tarjetaDelPlanRoutes from './dashboard/tarjetaDelPlan.routes'
import pagarAhoraRoutes from './dashboard/pagarAhora.routes'
import panelDeNegociosRoutes from './dashboard/panelDeNegocios.routes'
import serviceCourseRoutes from './dashboard/serviceCourse.routes'
import express, { RequestHandler } from 'express'
import { soloConAltaConCodigo } from '../config/altaLandingConCodigo'
import { ipDelCliente, llavePorCorreoOIp } from '../utils/clientIp'
import { z } from 'zod'
import {
  OrdersListQuerySchema,
  OrdersSummaryQuerySchema,
  PaymentsListQuerySchema,
  PaymentsSummaryQuerySchema,
} from '../schemas/dashboard/listSummary.schema'
import multer from 'multer'
import rateLimit from 'express-rate-limit'
import { authenticateTokenMiddleware } from '../middlewares/authenticateToken.middleware' // Verifica esta ruta
import { altaSinCosto, edicionSinCosto, importarSinCosto } from '../middlewares/costoQueNoSeVe.middleware'
import { checkAnyPermission, checkPermission } from '../middlewares/checkPermission.middleware'
import { PERMISOS_PARA_VENTAS_DE_HOY } from '../services/dashboard/ventasDeHoy.service'
import { requireSerializedInventoryVenue } from '../middlewares/requireSerializedInventory.middleware'
import {
  MENSAJE_SIN_PERMISO_DEL_PORTAL,
  permisoDelGuardadoDeLaSucursal,
  verLaSucursal,
} from '../middlewares/permisoDelGuardadoDeLaSucursal.middleware'
import { checkTodosLosPermisos } from '../middlewares/permissionFlag.middleware'
import { venueIdDesdeElSlug } from '../middlewares/resolveVenueBySlug.middleware'
import { marcarPermiso, PERMISO_VER_ESPERADO } from '../middlewares/permissionFlag.middleware'
import { checkFeatureAccess } from '../middlewares/checkFeatureAccess.middleware'
import { requireVenueRole } from '../middlewares/requireVenueRole.middleware'
import { authorizeRole } from '../middlewares/authorizeRole.middleware'
import { chatbotRateLimitMiddleware } from '../middlewares/chatbot-rate-limit.middleware'
import { tokenBudgetMiddleware } from '../middlewares/token-budget.middleware'
import { enLaSucursalDeLaPantalla } from '../middlewares/sucursalDeLaPantalla.middleware'
import { passwordResetRateLimiter } from '../middlewares/password-reset-rate-limit.middleware'
import { limiteIntentosDeCodigo, limiteDiarioDeIntentosDeCodigoEnAlta } from '../middlewares/limitesDeCodigo'
import { requireJsonBodyMiddleware } from '../middlewares/requireJsonBody.middleware'
import { validateRequest } from '../middlewares/validation' // Verifica esta ruta
import * as merchantRoutingDashboardController from '../controllers/dashboard/merchantRouting.dashboard.controller'
import * as upsellDashboardController from '../controllers/dashboard/upsell.dashboard.controller'
import {
  createUpsellRuleSchema,
  updateUpsellRuleSchema,
  setUpsellSurfacesSchema,
  setProductUpsellEnabledSchema,
} from '../schemas/dashboard/upsell.schema'
import {
  deleteMerchantRoutingRuleSchema,
  merchantEligibilityRequestSchema,
  upsertMerchantRoutingRuleSchema,
} from '../schemas/dashboard/merchantRouting.schema'
import { StaffRole } from '../security'

// Importa StaffRole desde @prisma/client si ahí es donde está definido tu enum de Prisma
// o desde donde lo hayas exportado como enum de TS (si es una copia manual)

// Importa el SCHEMA de Zod, no el tipo DTO, para el middleware de validación
import * as assistantController from '../controllers/dashboard/assistant.dashboard.controller'
import * as attendanceController from '../controllers/dashboard/attendance.dashboard.controller'
import * as staffDocumentController from '../controllers/dashboard/staffDocument.controller'
import * as authDashboardController from '../controllers/dashboard/auth.dashboard.controller'
import * as availableBalanceController from '../controllers/dashboard/availableBalance.dashboard.controller'
import * as settlementReportController from '../controllers/dashboard/settlementReport.dashboard.controller'
import {
  settlementReportCountSchema,
  settlementReportExportSchema,
  settlementReportTerminalOptionsSchema,
} from '../schemas/dashboard/settlementReport.schema'
import * as settlementIncidentController from '../controllers/dashboard/settlementIncident.dashboard.controller'
import * as cashCloseoutController from '../controllers/dashboard/cashCloseout.dashboard.controller'
import * as creditOfferController from '../controllers/dashboard/creditOffer.dashboard.controller'
import * as featureController from '../controllers/dashboard/feature.controller'
import * as generalStatsController from '../controllers/dashboard/generalStats.dashboard.controller'
import * as googleOAuthController from '../controllers/dashboard/googleOAuth.controller'
import * as googleIntegrationController from '../controllers/dashboard/googleIntegration.dashboard.controller'
import * as menuController from '../controllers/dashboard/menu.dashboard.controller'
import * as modifierInventoryAnalyticsController from '../controllers/dashboard/modifierInventoryAnalytics.controller'
import * as notificationController from '../controllers/dashboard/notification.dashboard.controller'
import * as announcementReadController from '../controllers/shared/announcement.read.controller'
import * as orderController from '../controllers/dashboard/order.dashboard.controller'
import * as paymentController from '../controllers/dashboard/payment.dashboard.controller'
import * as refundController from '../controllers/dashboard/refund.dashboard.controller'
import * as exchangeController from '../controllers/dashboard/exchange.dashboard.controller'
import { listExchangesSchema, reviewExchangeSchema, getExchangeSchema } from '../schemas/dashboard/exchange.dashboard.schema'
import { cardRefundDelPagoSchema, cerrarReboteSchema } from '../schemas/dashboard/refund.dashboard.schema'
import * as productController from '../controllers/dashboard/product.dashboard.controller'
import { getTimezoneByLocation } from '../controllers/dashboard/zonaHoraria.dashboard.controller'
import * as reviewController from '../controllers/dashboard/review.dashboard.controller'
import * as rolePermissionController from '../controllers/dashboard/rolePermission.controller'
import * as permissionSetController from '../controllers/dashboard/permissionSet.controller'
import * as customerController from '../controllers/dashboard/customer.dashboard.controller'
import * as customerGroupController from '../controllers/dashboard/customerGroup.dashboard.controller'
import * as privacyNoticeController from '../controllers/dashboard/privacyNotice.dashboard.controller'
import * as venueRoleConfigController from '../controllers/dashboard/venueRoleConfig.dashboard.controller'
import * as venueSettingsController from '../controllers/dashboard/venueSettings.dashboard.controller'
import * as loyaltyController from '../controllers/dashboard/loyalty.dashboard.controller'
import * as loyaltyPromotionController from '../controllers/dashboard/loyaltyPromotion.dashboard.controller'
import * as discountController from '../controllers/dashboard/discount.dashboard.controller'
import * as tenderTypeController from '../controllers/dashboard/tenderType.dashboard.controller'
import * as serviceChargeController from '../controllers/dashboard/serviceCharge.dashboard.controller'
import {
  serviceChargeVenueParamsSchema,
  serviceChargeParamsSchema,
  createServiceChargeBodySchema,
  updateServiceChargeBodySchema,
} from '../schemas/dashboard/serviceCharge.schema'
import {
  tenderTypeVenueParamsSchema,
  tenderTypeParamsSchema,
  createTenderTypeBodySchema,
  updateTenderTypeBodySchema,
} from '../schemas/dashboard/tenderType.schema'
import * as promotionDashboardController from '../controllers/dashboard/promotion.dashboard.controller'
import * as couponController from '../controllers/dashboard/coupon.dashboard.controller'
import * as shiftController from '../controllers/dashboard/shift.dashboard.controller'
import * as cashDrawerController from '../controllers/dashboard/cashDrawer.dashboard.controller'
// Máquina de efectivo (fase 1a, R4-4): los «Cobros en duda» se listan y resuelven igual en el panel y en el POS del mostrador.
import * as cashMachineMobileController from '../controllers/mobile/cashMachine.mobile.controller'
import { permisoDeReembolsoSegunElCobro, permisoParaCerrarUnRebote } from '../middlewares/permisoDeReembolso.middleware'
import {
  listarDudasDeLaMaquinaSchema,
  resolverDudaDeLaMaquinaSchema,
  revisarIncidenciaDeLaMaquinaSchema,
} from '../schemas/mobile/cashMachine.schema'
import * as teamController from '../controllers/dashboard/team.dashboard.controller'
import * as testingController from '../controllers/dashboard/testing.dashboard.controller'
import * as textToSqlAssistantController from '../controllers/dashboard/text-to-sql-assistant.controller'
import * as tokenBudgetController from '../controllers/dashboard/token-budget.dashboard.controller'
import * as tpvController from '../controllers/dashboard/tpv.dashboard.controller'
import * as deviceMenusController from '../controllers/dashboard/deviceMenus.dashboard.controller'
import { bindTpvCommandTarget } from '../middlewares/bindTpvCommandTarget.middleware'
import { soloElDuenoBorraDeFabrica } from '../middlewares/soloElDuenoBorraDeFabrica.middleware'
import { checkPermisoDelComando, exigirPermisoDelTipoDeComandoMw } from '../middlewares/permisoDelTipoDeComando.middleware'
import { bindTpvSettingsTarget } from '../middlewares/bindTpvSettingsTarget.middleware'
import * as displayModeRequestController from '../controllers/dashboard/displayModeRequest.dashboard.controller'
import * as tpvCommandController from '../controllers/dashboard/tpv-command.dashboard.controller'
import * as terminalOrderController from '../controllers/dashboard/terminalOrder.controller'
import * as venueController from '../controllers/dashboard/venue.dashboard.controller'
import * as planesLibresController from '../controllers/dashboard/planesLibres.controller'
import * as venueChatDashController from '../controllers/dashboard/venueChat.dashboard.controller'
import * as venueKycController from '../controllers/dashboard/venueKyc.controller'
import * as paymentActivationController from '../controllers/dashboard/paymentActivation.controller'
import * as venueFeatureController from '../controllers/dashboard/venueFeature.dashboard.controller'
import * as saleVerificationController from '../controllers/dashboard/sale-verification.dashboard.controller'
import * as cryptoConfigController from '../controllers/dashboard/cryptoConfig.dashboard.controller'
import * as tpvMessageController from '../controllers/dashboard/tpv-message.dashboard.controller'
import { preserveContext } from '@/observability/preserveContext'
import {
  issueCfdiForOrderController,
  quienFacturaLaVentaController,
  confirmOrderPriceContractController,
  confirmarFormaDePagoController,
  formaDePagoDeLaVentaController,
  listCfdisController,
  extraccionesPendientesController,
  productosSinClaveSatController,
  getCfdiStatusController,
  cancelCfdiController,
  replaceCfdiController,
  emitRefundCreditNoteController,
  getRefundCreditNoteController,
  getFiscalConfigController,
  upsertEmisorController,
  upsertMerchantFiscalConfigController,
  quitarComercioController,
  provisionEmisorController,
  uploadEmisorCsdController,
  syncEmisorLogoController,
  downloadCfdiFileController,
  sendCfdiEmailController,
  getEmisorProviderStatusController,
  triggerGlobalCfdiController,
  listGlobalPeriodosController,
  listGlobalExcluidasController,
  paraElContadorController,
  previewGlobalComplementariaController,
  emitGlobalComplementariaController,
  searchSatCatalogController,
} from '../controllers/dashboard/cfdi.dashboard.controller'
import {
  assistantActionConfirmSchema,
  assistantActionPreviewSchema,
  assistantConversationListSchema,
  assistantConversationParamsSchema,
  assistantCreateConversationSchema,
  assistantQuerySchema,
  feedbackSubmissionSchema,
} from '../schemas/dashboard/assistant.schema'
import {
  StaffTimeSummarySchema,
  VenueIdOnlySchema,
  VenueTimeEntriesQuerySchema,
  AttendanceReportSchema,
  ApproveOvertimeSchema,
  AgregarDescansoSchema,
  CorregirDescansoSchema,
  CorregirSalidaOlvidadaSchema,
  AgregarChecadaSchema,
  QuitarChecadaAgregadaSchema,
  PayrollSummarySchema,
  WorkScheduleParamsSchema,
  ReplaceWorkScheduleSchema,
  WorkShiftTemplatesQuerySchema,
  CreateWorkShiftTemplateSchema,
  UpdateWorkShiftTemplateSchema,
  WorkShiftAssignmentsQuerySchema,
  ReplaceWorkShiftAssignmentsSchema,
  PublishWorkShiftAssignmentsSchema,
} from '../schemas/dashboard/attendance.schema'
import { AddStaffDocumentSchema, StaffDocumentIdParamsSchema, StaffDocumentsParamsSchema } from '../schemas/dashboard/staffDocument.schema'
import {
  dateRangeQuerySchema,
  timelineQuerySchema,
  simulateTransactionSchema,
  balanceProjectionQuerySchema,
} from '../schemas/dashboard/availableBalance.schema'
import {
  incidentListQuerySchema,
  confirmIncidentSchema,
  escalateIncidentSchema,
  bulkConfirmIncidentSchema,
} from '../schemas/dashboard/settlementIncident.schema'
import { createCloseoutSchema, closeoutHistoryQuerySchema } from '../schemas/dashboard/cashCloseout.schema'
import { setCajaDelAparatoSchema, updateTerminalTpvSettingsSchema, updateTpvSchema } from '../schemas/dashboard/tpv.schema'
import { ListDeviceMenuOptionsSchema, ListDeviceMenusSchema, SetTerminalMenusSchema } from '../schemas/dashboard/deviceMenus.schema'
import {
  loginSchema,
  requestEmailCodeSchema,
  verifyEmailCodeSchema,
  requestPasswordResetSchema,
  resetPasswordSchema,
  confirmEmailChangeSchema,
  entrarConBoletoSchema,
  switchVenueSchema,
  updateAccountSchema,
} from '../schemas/dashboard/auth.schema'
import { enhancedCreateVenueSchema } from '../schemas/dashboard/cost-management.schema'
import {
  BasicMetricsDetailsQuerySchema,
  BasicMetricsQuerySchema,
  GeneralStatsQuerySchema,
  VentasPorHoraLaboralQuerySchema,
} from '../schemas/dashboard/generalStats.schema'
import {
  // Assignment schemas
  AssignCategoryToMenuSchema,
  AssignModifierGroupToProductSchema,
  CloneMenuSchema,
  // Menu schemas
  CreateMenuSchema,
  ImportMenuSchema,
  // Modifier schemas
  CreateModifierGroupSchema,
  CreateModifierSchema,
  // Product schemas
  CreateProductSchema,
  GetMenuParamsSchema,
  GetModifierGroupParamsSchema,
  GetModifierParamsSchema,
  SearchLinkableProductsSchema,
  GetProductParamsSchema,
  MenuQuerySchema,
  ModifierGroupQuerySchema,
  RemoveModifierGroupFromProductParamsSchema,
  ReorderMenusSchema,
  ReorderProductsSchema,
  UpdateMenuSchema,
  UpdateModifierGroupSchema,
  UpdateModifierSchema,
  UpdateProductSchema,
} from '../schemas/dashboard/menu.schema'
import {
  CreateMenuCategorySchema,
  GetMenuCategoryParamsSchema, // For listing all under a venue or POST to a venue
  ReorderMenuCategoriesSchema,
  UpdateMenuCategorySchema, // For GET one, DELETE
  VenueIdParamsSchema, // For listing all under a venue or POST to a venue
} from '../schemas/dashboard/menuCategory.schema'
import {
  CreateCustomerSchema,
  UpdateCustomerSchema,
  CustomersQuerySchema,
  CustomerParamsSchema,
  CustomerApprovalDecisionSchema,
  CustomersAwaitingApprovalQuerySchema,
  VenueIdParamsSchema as CustomerVenueIdParamsSchema,
} from '../schemas/dashboard/customer.schema'
import { ImportarClientasSchema, PrevisualizarImportacionSchema } from '../schemas/dashboard/importarClientas.schema'
import { GetPrivacyNoticeSchema, UpsertPrivacyNoticeSchema } from '../schemas/dashboard/privacyNotice.schema'
import { CancelarCuentaSinCobrarSchema, SettleOrderSchema } from '../schemas/dashboard/order.schema'
import { UpdateShiftSchema } from '../schemas/dashboard/shift.schema'
import { CashCountCorrectionSchema } from '../schemas/dashboard/shift.schema'
import {
  CreateCustomerGroupSchema,
  UpdateCustomerGroupSchema,
  CustomerGroupsQuerySchema,
  CustomerGroupParamsSchema,
  AssignCustomersSchema,
  RemoveCustomersSchema,
} from '../schemas/dashboard/customerGroup.schema'
import { UpdateRoleConfigsSchema, RoleConfigParamsSchema } from '../schemas/dashboard/venueRoleConfig.schema'
import {
  CreatePermissionSetSchema,
  UpdatePermissionSetSchema,
  DuplicatePermissionSetSchema,
} from '../schemas/dashboard/permissionSet.schema'
import { exigirEditorDePermisosAlDia } from '../middlewares/editorDePermisosAlDia.middleware'
import { UpdateVenueSettingsSchema, UpdateTpvSettingsSchema } from '../schemas/dashboard/venueSettings.schema'
import { cancelDisplayModeRequestSchema, createDisplayModeRequestSchema } from '../schemas/dashboard/displayModeRequest.schema'
import {
  GetModifierUsageStatsSchema,
  GetModifiersLowStockSchema,
  GetModifierInventorySummarySchema,
  GetModifiersWithInventorySchema,
} from '../schemas/dashboard/modifierInventoryAnalytics.schema'
import {
  UpdateLoGanadoSchema,
  UpdateLoyaltyConfigSchema,
  CalculatePointsSchema,
  CalculateDiscountSchema,
  RedeemPointsSchema,
  AdjustPointsSchema,
  AdjustStampsSchema,
  LoyaltyTransactionsQuerySchema,
  LoyaltyParamsSchema,
  LoyaltyVenueParamsSchema,
  CardDesignUpdateSchema,
  RedeemStampRewardSchema,
} from '../schemas/dashboard/loyalty.schema'
import {
  CreateLoyaltyPromotionSchema,
  ListLoyaltyPromotionsSchema,
  LoyaltyPromotionParamsSchema,
  UpdateLoyaltyPromotionSchema,
} from '../schemas/dashboard/loyaltyPromotion.schema'
import {
  getDiscountsQuerySchema,
  createDiscountBodySchema,
  updateDiscountBodySchema,
  assignDiscountToCustomerBodySchema,
  discountParamsSchema,
  venueParamsSchema as DiscountVenueParamsSchema,
  appliedDiscountsQuerySchema,
} from '../schemas/dashboard/discount.schema'
import {
  createPromotionBodySchema,
  getPromotionsQuerySchema,
  promotionParamsSchema,
  promotionVenueParamsSchema,
  updatePromotionBodySchema,
} from '../schemas/dashboard/promotion.schema'
import {
  getCouponsQuerySchema,
  getRedemptionsQuerySchema,
  createCouponBodySchema,
  updateCouponBodySchema,
  bulkGenerateCouponsBodySchema,
  validateCouponBodySchema,
  recordRedemptionBodySchema,
  couponParamsSchema,
  venueParamsSchema as CouponVenueParamsSchema,
} from '../schemas/dashboard/coupon.schema'
import {
  InvitationParamsSchema,
  InviteTeamMemberSchema,
  QuitarDactilarSchema,
  TeamMemberParamsSchema,
  TeamMembersQuerySchema,
  VenueIdParamsSchema as TeamVenueIdParamsSchema,
  UpdateTeamMemberSchema,
  ReactivateSeatCapSuspendedSchema,
} from '../schemas/dashboard/team.schema'
import { createTestPaymentSchema, getTestPaymentsSchema } from '../schemas/dashboard/testing.schema'
import { generateActivationCodeSchema } from '../schemas/activation.schema'
import { zonaHorariaQuerySchema } from '../schemas/dashboard/zonaHoraria.schema'
import {
  createVenueSchema,
  listVenuesQuerySchema,
  convertDemoVenueSchema,
  addVenueFeaturesSchema,
  updatePaymentMethodSchema,
  createBillingPortalSessionSchema,
  planParamsSchema,
  downgradePreviewSchema,
  toqueCerradoSchema,
  cancelPlanSchema,
  createPlanCheckoutSessionSchema,
  applyRetentionOfferSchema,
  downgradeToFreeSchema,
} from '../schemas/dashboard/venue.schema'
import {
  // Wrapped schemas for route validation (use these with validateRequest)
  sendCommandSchema,
  bulkCommandSchema,
  commandsQuerySchema,
  commandHistoryQuerySchema,
  bulkOperationsQuerySchema,
  createScheduledCommandSchema,
  updateScheduledCommandSchema,
  scheduledCommandsQuerySchema,
  createGeofenceRuleSchema,
  updateGeofenceRuleSchema,
  geofenceRulesQuerySchema,
  terminalAckSchema,
  terminalResultSchema,
} from '../schemas/dashboard/tpv-command.schema'
import { createTerminalOrderSchema } from '../schemas/dashboard/terminalOrder.schema'
import {
  issueCfdiSchema,
  confirmPriceContractSchema,
  formaDePagoComprobadaSchema,
  listCfdisSchema,
  cancelCfdiSchema,
  sendCfdiEmailSchema,
  emitRefundCreditNoteSchema,
  upsertEmisorSchema,
  upsertMerchantConfigSchema,
  uploadCsdSchema,
  satCatalogSchema,
  triggerGlobalCfdiSchema,
  emitGlobalComplementariaSchema,
  listGlobalExcluidasSchema,
  paraElContadorSchema,
} from '../schemas/dashboard/cfdi.schema'
import inventoryRoutes from './dashboard/inventory.routes'
import superadminRoutes from './dashboard/superadmin.routes'
import venuePaymentConfigRoutes from './dashboard/venuePaymentConfig.routes'
import ecommerceMerchantRoutes from './dashboard/ecommerceMerchant.routes'
import {
  venueFinancialConnectionRoutes,
  venueFinancialAccountRoutes,
  financialProviderRoutes,
} from './dashboard/financialConnection.routes'
import paymentLinkRoutes from './dashboard/paymentLink.routes'
import onlineOrderingDashboardRoutes from './dashboard/onlineOrdering.dashboard.routes'
import manualPaymentRoutes from './dashboard/manualPayment.routes'
import activityLogRoutes from './dashboard/activityLog.routes'
import reportsRoutes from './dashboard/reports.routes'
import accountingRoutes from './dashboard/accounting.routes'
import * as bankReconciliationController from '../controllers/dashboard/bankReconciliation.controller'
import commissionRoutes from './dashboard/commission.routes'
import cashOutRoutes from './dashboard/cash-out.routes'
import reservationRoutes from './dashboard/reservation.routes'
import printStationRoutes from './dashboard/printStation.routes'
import floorPlanRoutes from './dashboard/floorPlan.routes'
import productGroupRoutes from './dashboard/productGroup.routes'
import productOptionRoutes from './dashboard/productOption.routes'
import receiptLayoutRoutes from './dashboard/receiptLayout.routes'
import customerDisplayRoutes, { customerDisplayDevicesRoutes } from './dashboard/customerDisplay.routes'
import fiscalProfileRoutes from './dashboard/fiscalProfile.routes'
import areaTicketRoutes from './dashboard/areaTicket.routes'
import * as areaTicketController from '../controllers/dashboard/areaTicket.dashboard.controller'
import { updateAreaSettlementRouteSchema } from '../schemas/dashboard/areaTicket.schema'
import { sendReceiptBodySchema } from '../schemas/tpv.schema'
import classSessionRoutes from './dashboard/classSession.routes'
import staffPayRoutes from './dashboard/staffPay.routes'
import rhRoutes from './dashboard/rh.routes'
import passIntegrationsRoutes from './dashboard/passIntegrations.routes'
import shopifyRoutes from './dashboard/shopify.routes'
import googleCalendarStatusRoutes from './dashboard/googleCalendarStatus.routes'
// @temporary - Serialized inventory demo routes (delete after final implementation)
import serializedInventoryRoutes from './dashboard/serializedInventory.routes'
// Command Center routes for PlayTelecom/White-Label dashboard
import commandCenterRoutes from './dashboard/commandCenter.routes'
// Promoters Audit routes for PlayTelecom/White-Label dashboard
import promotersRoutes from './dashboard/promoters.routes'
// Terminal Location routes (supervisor "where are my terminals" view) for PlayTelecom/White-Label dashboard
import terminalLocationRoutes from './dashboard/terminalLocation.routes'
// Stock Dashboard routes for PlayTelecom/White-Label dashboard
import stockDashboardRoutes from './dashboard/stockDashboard.routes'
// Item Category routes for serialized inventory management
import itemCategoryRoutes from './dashboard/itemCategory.routes'
// Org-level Item Category routes for organization-wide categories
import orgItemCategoryRoutes from './dashboard/orgItemCategory.routes'
// Organization Dashboard routes for PlayTelecom/White-Label dashboard
import organizationDashboardRoutes from './dashboard/organizationDashboard.routes'
import organizationConfigRoutes from './dashboard/organizationConfig.routes'
import organizationStockControlRoutes from './dashboard/organizationStockControl.routes'
import cashOutOrgRoutes from './dashboard/cash-out.org.routes'
import masterCatalogRoutes from './dashboard/masterCatalog.routes'
import masterCatalogVenueRoutes from './dashboard/masterCatalogVenue.routes'
import simCustodyDashboardRoutes from './dashboard/simCustody.dashboard.routes'
import simRegistrationDashboardRoutes from './dashboard/simRegistration.dashboard.routes'
// Org-scoped sale verification routes (PlayTelecom back-office Walmart documentation approval)
import saleVerificationOrgDashboardRoutes from './dashboard/saleVerification.org.dashboard.routes'
// Stores Analysis routes for PlayTelecom/White-Label dashboard (venue-level org data)
import storesAnalysisRoutes from './dashboard/storesAnalysis.routes'
import creditPackRoutes from './dashboard/creditPack.routes'
import creditPackFolioRoutes from './dashboard/creditPackFolio.routes'
import giftCardsRoutes from './dashboard/giftCards.routes'
import workOrdersRoutes from './dashboard/workOrders.routes'
// Campañas de correo a clientes (Fase 1C-A, Task 6)
import marketingCampaignRoutes from './dashboard/marketingCampaign.routes'
import birthdayAutomationRoutes from './dashboard/birthdayAutomation.routes'
// Per-staff, per-venue onboarding UX state (tour banners, checklists, welcome-tour flags)
import staffOnboardingRoutes from './dashboard/staffOnboarding.routes'
import exportsRoutes from './dashboard/exports.routes'
// SUPERADMIN impersonation — view the dashboard as another user/role (read-only)
import impersonationRoutes from './dashboard/impersonation.routes'
// Referral Program routes (Phase C)
import referralsRoutes from './dashboard/referrals.routes'
import { fichaJuntadaEnRuta, fichaJuntadaTrasPermiso } from '../middlewares/fichaJuntada.middleware'
import { descartarContactoVacio } from '../middlewares/veElContacto'

const router = express.Router({ mergeParams: true })
// hz:95925cb6:D13: leer una ficha juntada lleva a la que quedó; cambiarla a mano responde «Ábrela de nuevo» (409).
router.param('customerId', fichaJuntadaEnRuta)

// Rate limiters for security (FAANG best practices)
// More permissive rate limits in development for easier testing
const isDevelopment = process.env.NODE_ENV !== 'production'

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: isDevelopment ? 100 : 10, // Dev: 100/15min, Prod: 10/15min
  // Con `message` en JSON: en texto plano el DASHBOARD enseñaba «Correo o contraseña incorrectos» a quien ya estaba bloqueado
  message: {
    success: false,
    code: 'DEMASIADOS_INTENTOS',
    message: 'Demasiados intentos con este correo. Espera 15 minutos y vuelve a intentarlo.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: llavePorCorreoOIp,
  skipSuccessfulRequests: true, // Don't count successful logins against the limit
})

// Configure multer for document uploads (memory storage, max 10MB)
const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB max
  },
  fileFilter: (_req, file, cb) => {
    // Accept PDF, JPG, JPEG, PNG files
    const allowedMimeTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png']
    if (allowedMimeTypes.includes(file.mimetype)) {
      cb(null, true)
    } else {
      cb(new Error('Only PDF, JPG, JPEG, and PNG files are allowed'))
    }
  },
})

// Imágenes de la credencial del cliente — memoria, 3MB, SÓLO PNG.
// 🔴 Sólo PNG y no "png o jpg": Apple rechaza cualquier otra cosa dentro de un pase,
// y lo hace en silencio. Aceptar un JPG aquí sería aceptar un archivo que garantiza
// que la tarjeta no abra. El tipo declarado igual se vuelve a verificar por bytes en
// el controlador, porque el navegador lo puede decir mal.
const walletImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'image/png') cb(null, true)
    else cb(new Error('La imagen de la tarjeta debe ser un PNG.'))
  },
})

// Bank-statement CSV upload (conciliación bancaria) — memoria, 5MB, solo CSV
const bankStatementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok =
      /\.csv$/i.test(file.originalname) || ['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain'].includes(file.mimetype)
    if (ok) cb(null, true)
    else cb(new Error('Solo se aceptan archivos CSV'))
  },
})

// Superadmin routes - highest priority
router.use('/superadmin', superadminRoutes)

// Impersonation routes — session control endpoints used by the picker/banner.
// Mounted BEFORE other authenticated dashboard routes so its paths are matched
// by the impersonation-guard allowlist regardless of ordering elsewhere.
router.use('/impersonation', impersonationRoutes)

/**
 * @openapi
 * components:
 *   schemas:
 *     Venue:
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
 *         country:
 *           type: string
 *         phone:
 *           type: string
 *         email:
 *           type: string
 *           format: email
 *     MenuCategory:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: cuid
 *         name:
 *           type: string
 *         description:
 *           type: string
 *         displayOrder:
 *           type: integer
 *         active:
 *           type: boolean
 *     Payment:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: cuid
 *         amount:
 *           type: number
 *           format: float
 *         status:
 *           type: string
 *           enum: [PENDING, COMPLETED, FAILED]
 *         createdAt:
 *           type: string
 *           format: date-time
 *     Review:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *           format: cuid
 *         rating:
 *           type: integer
 *           minimum: 1
 *           maximum: 5
 *         comment:
 *           type: string
 *         createdAt:
 *           type: string
 *           format: date-time
 *     LoginRequest:
 *       type: object
 *       required:
 *         - email
 *         - password
 *       properties:
 *         email:
 *           type: string
 *           format: email
 *           example: admin@example.com
 *         password:
 *           type: string
 *           format: password
 *           example: securePassword123
 *     AuthStatusResponse:
 *       type: object
 *       properties:
 *         isAuthenticated:
 *           type: boolean
 *         user:
 *           $ref: '#/components/schemas/User'
 *         currentVenue:
 *           $ref: '#/components/schemas/Venue'
 *         allVenues:
 *           type: array
 *           items:
 *             $ref: '#/components/schemas/Venue'
 *     SwitchVenueRequest:
 *       type: object
 *       required:
 *         - venueId
 *       properties:
 *         venueId:
 *           type: string
 *           format: uuid
 *           example: 123e4567-e89b-12d3-a456-426614174000
 *     ErrorResponse:
 *       type: object
 *       properties:
 *         error:
 *           type: string
 *         message:
 *           type: string
 *     Modifier:
 *       type: object
 *       properties:
 *         id: { type: string, format: cuid }
 *         groupId: { type: string, format: cuid }
 *         name: { type: string }
 *         price: { type: number, format: float }
 *         active: { type: boolean }
 *         maxQuantity: { type: integer, minimum: 1, nullable: true, description: 'Veces que se puede elegir en un grupo que deja repetir' }
 *     ModifierGroup:
 *       type: object
 *       properties:
 *         id: { type: string, format: cuid }
 *         venueId: { type: string, format: cuid }
 *         name: { type: string }
 *         description: { type: string, nullable: true }
 *         required: { type: boolean }
 *         allowMultiple: { type: boolean }
 *         allowRepeat: { type: boolean, description: 'La misma opción se puede elegir varias veces' }
 *         minSelections: { type: integer, minimum: 0 }
 *         maxSelections: { type: integer, minimum: 1, nullable: true }
 *         displayOrder: { type: integer, minimum: 0 }
 *         active: { type: boolean }
 *         createdAt: { type: string, format: date-time }
 *         updatedAt: { type: string, format: date-time }
 *         modifiers:
 *           type: array
 *           items: { $ref: '#/components/schemas/Modifier' }
 *     ProductModifierGroupAssignment:
 *       type: object
 *       properties:
 *         id: { type: string, format: cuid }
 *         productId: { type: string, format: cuid }
 *         groupId: { type: string, format: cuid }
 *         displayOrder: { type: integer, minimum: 0 }
 *   securitySchemes:
 *     bearerAuth:
 *       type: http
 *       scheme: bearer
 *       bearerFormat: JWT
 */

// --- Authentication Routes ---
/**
 * @openapi
 * /api/v1/dashboard/envios/cerrar:
 *   post:
 *     tags: [Authentication]
 *     summary: Ask whether a dashboard save arrived, and close it if it did not
 *     description: |
 *       For a save whose response was lost. The save's number travels in `Idempotency-Key` (`envio_<uuid>`). It never runs anything: if the save
 *       arrived it returns its original response (`X-Envio-Estado: hecho`); otherwise the number is closed and can never run (`cerrado`).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: Idempotency-Key
 *         in: header
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       409:
 *         description: "`X-Envio-Estado` says which: cerrado, en-curso, sin-saber or ajeno"
 */
// Con número contesta `envioUnico`, al final de `authenticateTokenMiddleware`; aquí sólo llega quien no lo trae.
router.post('/envios/cerrar', authenticateTokenMiddleware, (_req, res) => {
  res.status(400).json({ message: 'Falta el número del guardado (Idempotency-Key).' })
})

/**
 * @openapi
 * /api/v1/dashboard/auth/status:
 *   get:
 *     tags: [Authentication]
 *     summary: Get current authentication status
 *     description: Returns the current authentication status and user information
 *     responses:
 *       200:
 *         description: Authentication status retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthStatusResponse'
 *       401:
 *         description: Not authenticated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get(
  '/auth/status',
  // authenticateTokenMiddleware, // Controller handles token presence internally for flexibility
  authDashboardController.getAuthStatus,
)

const emailCodeByIp = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => ipDelCliente(req) || 'desconocida',
  message: { success: false, code: 'DEMASIADOS_INTENTOS', message: 'Espera 15 minutos para volver a intentarlo.' },
})

router.post(
  '/auth/email-code/request',
  requireJsonBodyMiddleware,
  emailCodeByIp,
  validateRequest(requestEmailCodeSchema),
  // La cuota por correo vive en la reserva atómica. Un reintento no gasta otro envío.
  authDashboardController.requestEmailCodeController,
)
router.post(
  '/auth/email-code/verify',
  requireJsonBodyMiddleware,
  emailCodeByIp,
  validateRequest(verifyEmailCodeSchema),
  limiteIntentosDeCodigo,
  limiteDiarioDeIntentosDeCodigoEnAlta,
  authDashboardController.verifyEmailCodeController,
)

/**
 * @openapi
 * /api/v1/dashboard/auth/login:
 *   post:
 *     tags: [Authentication]
 *     summary: Authenticate user and get JWT token
 *     description: Authenticates a user with email and password, returns a JWT token
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/LoginRequest'
 *     responses:
 *       200:
 *         description: Successfully authenticated
 *         headers:
 *           Set-Cookie:
 *             schema:
 *               type: string
 *               example: token=abc123; Path=/; HttpOnly; SameSite=Strict
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthStatusResponse'
 *       400:
 *         description: Invalid input
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Invalid credentials
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post(
  '/auth/login',
  loginRateLimiter, // Rate limit login attempts
  validateRequest(loginSchema), // Validate login request body
  authDashboardController.dashboardLoginController,
)

/**
 * @openapi
 * /api/v1/dashboard/auth/logout:
 *   post:
 *     tags: [Authentication]
 *     summary: Log out the current user
 *     description: Clears the authentication cookie and logs out the user
 *     responses:
 *       200:
 *         description: Successfully logged out
 *         headers:
 *           Set-Cookie:
 *             schema:
 *               type: string
 *               example: token=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: Successfully logged out
 */
router.post(
  '/auth/logout',
  // authenticateTokenMiddleware, // Logout can be called even if token is expired/invalid to clear cookies
  authDashboardController.dashboardLogoutController,
)

/**
 * @openapi
 * /api/v1/dashboard/auth/switch-venue:
 *   post:
 *     tags: [Authentication]
 *     summary: Switch the current venue context
 *     description: Changes the currently active venue for the authenticated user
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/SwitchVenueRequest'
 *     responses:
 *       200:
 *         description: Venue switched successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthStatusResponse'
 *       400:
 *         description: Invalid input or not authorized for venue
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         description: Not authenticated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: Venue not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post(
  '/auth/switch-venue',
  authenticateTokenMiddleware, // Requires a valid token to know who the user is
  validateRequest(switchVenueSchema), // Validate the request body (changed from validateRequestMiddleware)
  authDashboardController.switchVenueController,
)

/**
 * @openapi
 * /api/v1/dashboard/{venueId}/account:
 *   patch:
 *     tags: [Authentication]
 *     summary: Update user account information
 *     description: Update profile information for the authenticated user including name, email, phone, and password
 *     security: [{ bearerAuth: [] }]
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
 *               firstName:
 *                 type: string
 *                 description: User's first name
 *               lastName:
 *                 type: string
 *                 description: User's last name
 *               email:
 *                 type: string
 *                 format: email
 *                 description: User's email address
 *               phone:
 *                 type: string
 *                 description: User's phone number
 *               old_password:
 *                 type: string
 *                 description: Current password (required if changing password)
 *               password:
 *                 type: string
 *                 description: New password
 *     responses:
 *       200:
 *         description: Account updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 user:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     firstName:
 *                       type: string
 *                     lastName:
 *                       type: string
 *                     email:
 *                       type: string
 *                     phone:
 *                       type: string
 *       400:
 *         description: Validation error or incorrect current password
 *       401:
 *         description: Unauthorized
 *       429:
 *         description: The person changed their own PIN too many times in 24 hours; nothing was saved
 */
router.patch(
  '/:venueId/account',
  authenticateTokenMiddleware,
  validateRequest(updateAccountSchema),
  // Sólo el PIN es de la sucursal en pantalla (hz:99e19f75:D25). Nombre, teléfono, correo y contraseña son de la persona: se guardan
  // aunque esa sucursal ya no abra.
  (req, res, next) => (req.body.pin === undefined ? next() : enLaSucursalDeLaPantalla(req, res, next)),
  authDashboardController.updateAccountController,
)

// --- Google OAuth Routes ---
/**
 * @openapi
 * /api/v1/dashboard/auth/google/url:
 *   get:
 *     tags: [Authentication]
 *     summary: Get Google OAuth authorization URL
 *     description: Returns the Google OAuth URL for client-side redirection
 *     responses:
 *       200:
 *         description: Google OAuth URL retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 authUrl:
 *                   type: string
 */
router.get('/auth/google/url', googleOAuthController.getGoogleAuthUrl)

/**
 * @openapi
 * /api/v1/dashboard/auth/google/callback:
 *   post:
 *     tags: [Authentication]
 *     summary: Handle Google OAuth callback
 *     description: Process Google OAuth authorization code or ID token to authenticate user
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               code:
 *                 type: string
 *                 description: Google OAuth authorization code
 *               token:
 *                 type: string
 *                 description: Google ID token (alternative to code)
 *               state:
 *                 type: string
 *                 description: >
 *                   Obligatorio. El `state` que Google devolvió en la URL; tiene que coincidir con la
 *                   cookie `avq_google_oauth_state` que puso GET /auth/google/url en este navegador
 *                   (login CSRF). Se gasta en el intento.
 *               signup:
 *                 type: object
 *                 description: >
 *                   Sólo desde /signup («Continuar con Google»). Con este sobre, un correo sin
 *                   cuenta ni invitación CREA un negocio nuevo (organización + dueño) con la
 *                   campaña del anuncio, los UTM y el consentimiento. Sin él, ese correo recibe 403.
 *                 properties:
 *                   legalVersion: { type: string, maxLength: 40 }
 *                   launchCampaignCode: { type: string, description: Código o slug de la campaña }
 *                   utm: { type: object, additionalProperties: { type: string } }
 *     responses:
 *       200:
 *         description: Successfully authenticated with Google
 *         headers:
 *           Set-Cookie:
 *             schema:
 *               type: string
 *               example: accessToken=abc123; Path=/; HttpOnly; SameSite=Strict
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 user:
 *                   type: object
 *                 isNewUser:
 *                   type: boolean
 *       400:
 *         description: Invalid request or missing parameters
 *       403:
 *         description: >
 *           No invitation found for this email, o `code: GOOGLE_OAUTH_STATE_INVALID` si el `state`
 *           falta, no coincide con la cookie de este navegador o ya se usó.
 *       401:
 *         description: Authentication failed
 */
router.post('/auth/google/callback', googleOAuthController.googleOAuthCallback)

/**
 * @openapi
 * /api/v1/dashboard/auth/google/check-invitation:
 *   get:
 *     tags: [Authentication]
 *     summary: Check if email has pending invitation
 *     description: Checks if the provided email has a pending team invitation
 *     parameters:
 *       - name: email
 *         in: query
 *         required: true
 *         schema:
 *           type: string
 *           format: email
 *     responses:
 *       200:
 *         description: Invitation status retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 hasInvitation:
 *                   type: boolean
 *                 venue:
 *                   type: object
 *                   properties:
 *                     id:
 *                       type: string
 *                     name:
 *                       type: string
 *                     slug:
 *                       type: string
 *                 role:
 *                   type: string
 *                   enum: [ADMIN, MANAGER, WAITER, CASHIER]
 */
router.get('/auth/google/check-invitation', googleOAuthController.checkInvitation)

/**
 * @openapi
 * /api/v1/dashboard/auth/google/one-tap:
 *   post:
 *     tags: [Authentication]
 *     summary: Handle Google One Tap Sign-In
 *     description: Process Google One Tap JWT credential to authenticate user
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
 *                 type: string
 *                 description: Google One Tap JWT credential
 *     responses:
 *       200:
 *         description: Successfully authenticated with Google One Tap
 *         headers:
 *           Set-Cookie:
 *             schema:
 *               type: string
 *               example: accessToken=abc123; Path=/; HttpOnly; SameSite=Strict
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 user:
 *                   type: object
 *                 isNewUser:
 *                   type: boolean
 *       400:
 *         description: Invalid request or missing credential
 *       403:
 *         description: No invitation found for this email
 *       401:
 *         description: Authentication failed
 */
// Sólo JSON: un <form> de otro sitio (urlencoded) podía iniciar sesión a la víctima con el ID token del
// atacante (login CSRF). JSON obliga a pasar por CORS. Prueba: tests/unit/routes/googleOAuth.oneTap.csrf.routes.test.ts
router.post('/auth/google/one-tap', requireJsonBodyMiddleware, googleOAuthController.googleOneTapLogin)

// --- Password Reset Routes (PUBLIC - no auth required) ---

/**
 * @openapi
 * /api/v1/dashboard/auth/request-reset:
 *   post:
 *     tags: [Authentication]
 *     summary: Request a password reset email
 *     description: Sends a password reset email with a secure token. Always returns success to prevent user enumeration.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *                 example: user@example.com
 *     responses:
 *       200:
 *         description: Success message (always returned, even if email doesn't exist)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       429:
 *         description: Too many requests (rate limited)
 */
router.post(
  '/auth/request-reset',
  passwordResetRateLimiter,
  validateRequest(requestPasswordResetSchema),
  authDashboardController.requestPasswordReset,
)

/**
 * @openapi
 * /api/v1/dashboard/auth/validate-reset-token/{token}:
 *   get:
 *     tags: [Authentication]
 *     summary: Validate a password reset token
 *     description: Checks if a password reset token is valid and not expired
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: The password reset token from the email
 *     responses:
 *       200:
 *         description: Token is valid
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 valid:
 *                   type: boolean
 *                 email:
 *                   type: string
 *                   description: Masked email address (e.g., j***n@example.com)
 *       400:
 *         description: Token is invalid or expired
 */
router.get('/auth/validate-reset-token/:token', authDashboardController.validateResetToken)

/**
 * @openapi
 * /api/v1/dashboard/auth/reset-password:
 *   post:
 *     tags: [Authentication]
 *     summary: Reset password with token
 *     description: Sets a new password using a valid reset token
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - token
 *               - newPassword
 *             properties:
 *               token:
 *                 type: string
 *                 description: The password reset token from the email
 *               newPassword:
 *                 type: string
 *                 format: password
 *                 minLength: 8
 *                 description: New password (min 8 chars, must include uppercase, lowercase, number, and special char)
 *     responses:
 *       200:
 *         description: Password reset successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       400:
 *         description: Invalid token or password does not meet requirements
 */
router.post('/auth/reset-password', validateRequest(resetPasswordSchema), authDashboardController.resetPassword)

/**
 * @openapi
 * /api/v1/dashboard/auth/confirm-email-change:
 *   post:
 *     tags: [Dashboard - Auth]
 *     summary: Confirma el cambio de correo con el enlace que llegó al correo NUEVO (público)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token]
 *             properties:
 *               token: { type: string }
 *     responses:
 *       200: { description: Correo actualizado }
 *       400: { description: Enlace inválido, vencido o viejo }
 *       409: { description: El correo ya lo usa otra cuenta }
 */
router.post('/auth/confirm-email-change', validateRequest(confirmEmailChangeSchema), authDashboardController.confirmEmailChange)

// Alta con código: el DASHBOARD canjea el boleto de 5 min (#boleto=) por las cookies de sesión. Detrás del interruptor:
// apagado responde 404, igual que /public/alta/*. El boleto es un JWT firmado de un solo uso; el límite sólo frena ruido.
const boletoRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isDevelopment ? 100 : 20,
  keyGenerator: req => ipDelCliente(req) || 'desconocida', // detrás de Cloudflare req.ip es el borde compartido
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({ success: false, code: 'DEMASIADOS_INTENTOS', message: 'Demasiados intentos. Intenta de nuevo en unos minutos.' })
  },
})
/**
 * @openapi
 * /api/v1/dashboard/auth/entrar-con-boleto:
 *   post:
 *     tags: [Dashboard - Auth]
 *     summary: Canjea el boleto de alta (landing) por la sesión (público, detrás de ALTA_LANDING_CON_CODIGO)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [boleto]
 *             properties:
 *               boleto: { type: string }
 *     responses:
 *       200: { description: Sesión abierta (cookies) }
 *       410: { description: "BOLETO_USADO: ya se usó, venció o no es válido" }
 */
router.post(
  '/auth/entrar-con-boleto',
  soloConAltaConCodigo,
  boletoRateLimiter,
  validateRequest(entrarConBoletoSchema),
  authDashboardController.entrarConBoleto,
)

// --- Menu Category Routes ---

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/menucategories:
 *   get:
 *     tags: [Menu Categories]
 *     summary: List all menu categories for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: A list of menu categories.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/MenuCategory'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/menucategories',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(VenueIdParamsSchema), // Validate venueId from params
  menuController.listMenuCategoriesHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/menucategories:
 *   post:
 *     tags: [Menu Categories]
 *     summary: Create a new menu category
 *     security: [{ bearerAuth: [] }]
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
 *               name: { type: string, example: 'Appetizers' }
 *               description: { type: string, example: 'Starters and small plates' }
 *     responses:
 *       201:
 *         description: The created menu category.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MenuCategory'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/menucategories',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  validateRequest(CreateMenuCategorySchema),
  menuController.createMenuCategoryHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/menucategories/reorder:
 *   post:
 *     tags: [Menu Categories]
 *     summary: Reorder menu categories
 *     security: [{ bearerAuth: [] }]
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
 *             type: array
 *             items:
 *               type: object
 *               properties:
 *                 id: { type: string, format: cuid }
 *                 displayOrder: { type: integer }
 *     responses:
 *       200:
 *         description: Categories reordered successfully.
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/menucategories/reorder',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(ReorderMenuCategoriesSchema),
  menuController.reorderMenuCategoriesHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/menucategories/{categoryId}:
 *   get:
 *     tags: [Menu Categories]
 *     summary: Get a single menu category by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: categoryId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: The requested menu category.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MenuCategory'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/menucategories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetMenuCategoryParamsSchema),
  menuController.getMenuCategoryHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/menucategories/{categoryId}:
 *   patch:
 *     tags: [Menu Categories]
 *     summary: Update a menu category
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: categoryId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/MenuCategory' # Simplified for example
 *     responses:
 *       200:
 *         description: The updated menu category.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/MenuCategory'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.patch(
  '/venues/:venueId/menucategories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateMenuCategorySchema),
  menuController.updateMenuCategoryHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/menucategories/{categoryId}:
 *   delete:
 *     tags: [Menu Categories]
 *     summary: Delete a menu category
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: categoryId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       204:
 *         description: Category deleted successfully.
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/menucategories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  validateRequest(GetMenuCategoryParamsSchema),
  menuController.deleteMenuCategoryHandler,
)

// router.get('/venues/:venueId/menus', getMenusHandler) // This seems to be a duplicate or old route
router.get('/venues/:venueId/menus', authenticateTokenMiddleware, checkPermission('menu:read'), menuController.getMenusHandler)
router.post(
  '/venues/:venueId/menucategories',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  validateRequest(CreateMenuCategorySchema),
  menuController.createMenuCategoryHandler,
)

router.get(
  '/venues/:venueId/menucategories',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(VenueIdParamsSchema), // Validate venueId from params
  menuController.listMenuCategoriesHandler,
)

router.post(
  '/venues/:venueId/menucategories/reorder',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(ReorderMenuCategoriesSchema),
  menuController.reorderMenuCategoriesHandler,
)

router.get(
  '/venues/:venueId/menucategories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetMenuCategoryParamsSchema),
  menuController.getMenuCategoryHandler,
)

router.patch(
  '/venues/:venueId/menucategories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateMenuCategorySchema),
  menuController.updateMenuCategoryHandler,
)

router.delete(
  '/venues/:venueId/menucategories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  validateRequest(GetMenuCategoryParamsSchema),
  menuController.deleteMenuCategoryHandler,
)

// router.get('/venues/:venueId/basic-metrics', getBasicMetrics)
// router.get('/venues/:venueId/products', getProductsData)
// router.get('/venues/:venueId/analytics', getAnalyticsData)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/reviews:
 *   get:
 *     tags: [Reviews]
 *     summary: Get reviews data for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: fromDate, in: query, required: false, schema: { type: string, format: date } }
 *       - { name: toDate, in: query, required: false, schema: { type: string, format: date } }
 *       - { name: page, in: query, required: false, description: "Con page, el rango son días completos del negocio y la respuesta trae la página, pagination y stats; sin él, reviews con todo el rango.", schema: { type: integer, minimum: 1 } }
 *       - { name: pageSize, in: query, required: false, description: "Sólo con page.", schema: { type: integer, minimum: 1, maximum: 100, default: 10 } }
 *       - { name: ratings, in: query, required: false, description: "Sólo con page. Calificaciones separadas por comas, p. ej. 4,5.", schema: { type: string } }
 *       - { name: sentiment, in: query, required: false, description: "Sólo con page.", schema: { type: string, enum: [positive, neutral, negative] } }
 *       - { name: search, in: query, required: false, description: "Sólo con page. En el comentario o el nombre, sin acentos ni mayúsculas.", schema: { type: string } }
 *       - { name: sort, in: query, required: false, description: "Sólo con page.", schema: { type: string, enum: [newest, oldest, highestRated, lowestRated, unresponded], default: newest } }
 *     responses:
 *       200:
 *         description: Las reseñas del rango (sin fechas, los últimos 7 días).
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 reviews:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Review'
 *                 pagination: { type: object }
 *                 stats: { type: object }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get('/venues/:venueId/reviews', authenticateTokenMiddleware, checkPermission('reviews:read'), reviewController.getReviewsData)

router.delete(
  '/venues/:venueId/reviews/:reviewId',
  authenticateTokenMiddleware,
  // ADMIN/OWNER, no sólo SUPERADMIN: entran por el comodín `reviews:*` de sus defaults.
  checkPermission('reviews:delete'),
  reviewController.deleteReview,
)

// Google Business Profile Integration Routes
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/integrations/google/init-oauth:
 *   post:
 *     tags: [Integrations]
 *     summary: Initialize Google Business Profile OAuth flow
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: OAuth authorization URL generated
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/integrations/google/init-oauth',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  googleIntegrationController.initGoogleOAuth,
)

/**
 * @openapi
 * /api/v1/dashboard/integrations/google/callback:
 *   get:
 *     tags: [Integrations]
 *     summary: Handle Google OAuth callback (no auth required, uses state parameter)
 *     parameters:
 *       - in: query
 *         name: code
 *         schema:
 *           type: string
 *       - in: query
 *         name: state
 *         schema:
 *           type: string
 *         description: Contains stateToken:venueId for security and routing
 *     responses:
 *       302:
 *         description: Redirect to dashboard with success/error status
 */
router.get('/integrations/google/callback', googleIntegrationController.handleGoogleCallback)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/integrations/google/status:
 *   get:
 *     tags: [Integrations]
 *     summary: Get Google Business Profile integration status
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Integration status retrieved
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/integrations/google/status',
  authenticateTokenMiddleware,
  checkPermission('venues:read'),
  googleIntegrationController.getGoogleIntegrationStatus,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/integrations/google/sync:
 *   post:
 *     tags: [Integrations]
 *     summary: Manually trigger Google reviews sync
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Reviews synced successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/integrations/google/sync',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  googleIntegrationController.syncGoogleReviews,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/integrations/google/disconnect:
 *   delete:
 *     tags: [Integrations]
 *     summary: Disconnect Google Business Profile integration
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Integration disconnected
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.delete(
  '/venues/:venueId/integrations/google/disconnect',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  googleIntegrationController.disconnectGoogleIntegration,
)

// Review Response Routes
/**
 * @openapi
 * /api/v1/dashboard/reviews/{reviewId}/generate-response:
 *   post:
 *     tags: [Reviews]
 *     summary: Generate AI-powered response draft for a review
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reviewId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: AI response generated successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/reviews/:reviewId/generate-response',
  authenticateTokenMiddleware,
  checkPermission('reviews:respond'),
  reviewController.generateReviewResponse,
)

/**
 * @openapi
 * /api/v1/dashboard/reviews/{reviewId}/submit-response:
 *   post:
 *     tags: [Reviews]
 *     summary: Submit approved review response
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reviewId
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
 *               responseText:
 *                 type: string
 *     responses:
 *       200:
 *         description: Response submitted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/reviews/:reviewId/submit-response',
  authenticateTokenMiddleware,
  checkPermission('reviews:respond'),
  reviewController.submitReviewResponse,
)

/**
 * @openapi
 * /api/v1/dashboard/reviews/{reviewId}/response-feedback:
 *   post:
 *     tags: [Reviews]
 *     summary: Submit feedback on AI-generated response
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: reviewId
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
 *               trainingDataId:
 *                 type: string
 *               feedback:
 *                 type: string
 *                 enum: [positive, negative]
 *               correctionText:
 *                 type: string
 *     responses:
 *       200:
 *         description: Feedback submitted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/reviews/:reviewId/response-feedback',
  authenticateTokenMiddleware,
  checkPermission('reviews:respond'),
  reviewController.submitResponseFeedback,
)

// Rutas de Venue para el Dashboard
/**
 * @openapi
 * /api/v1/dashboard/venues:
 *   post:
 *     tags: [Venues]
 *     summary: Create a new venue
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/Venue' # Simplified for example
 *     responses:
 *       201:
 *         description: The created venue.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Venue'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  validateRequest(createVenueSchema), // Pasas el schema de Zod
  venueController.createVenue, // Llamas al método del controlador
)

/**
 * @openapi
 * /api/v1/dashboard/venues/enhanced:
 *   post:
 *     tags: [Venues]
 *     summary: Create a new venue with enhanced features (payment processing and pricing) — SUPERADMIN only; body.ownerStaffId = an active OWNER of the organization
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - type
 *               - logo
 *               - address
 *               - city
 *               - state
 *               - zipCode
 *               - phone
 *               - email
 *               - ownerStaffId
 *             properties:
 *               ownerStaffId: { type: string, description: "Staff id of an ACTIVE OWNER of the organization; becomes the venue OWNER (the superadmin caller is not added)" }
 *               name: { type: string, description: "Venue name" }
 *               type: { type: string, description: "Venue type" }
 *               logo: { type: string, format: uri, description: "Logo URL" }
 *               address: { type: string, description: "Street address" }
 *               city: { type: string, description: "City" }
 *               state: { type: string, description: "State/Province" }
 *               country: { type: string, default: "MX", description: "Country code" }
 *               zipCode: { type: string, description: "ZIP/Postal code" }
 *               phone: { type: string, description: "Phone number" }
 *               email: { type: string, format: email, description: "Email address" }
 *               website: { type: string, format: uri, description: "Website URL" }
 *               enablePaymentProcessing: { type: boolean, default: true, description: "Enable payment processing setup" }
 *               primaryAccountId: { type: string, description: "Primary payment account ID" }
 *               secondaryAccountId: { type: string, description: "Secondary payment account ID" }
 *               tertiaryAccountId: { type: string, description: "Tertiary payment account ID" }
 *               setupPricingStructure: { type: boolean, default: true, description: "Setup pricing structure" }
 *               pricingTier: { type: string, enum: ["STANDARD", "PREMIUM", "ENTERPRISE", "CUSTOM"], default: "STANDARD", description: "Pricing tier" }
 *               currency: { type: string, default: "MXN", description: "Currency code" }
 *               timezone: { type: string, default: "America/Mexico_City", description: "Timezone" }
 *     responses:
 *       201:
 *         description: Enhanced venue created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     venueId: { type: string }
 *                     venue: { $ref: '#/components/schemas/Venue' }
 *                     paymentProcessing: { type: boolean }
 *                     pricingStructure: { type: boolean }
 *                 message: { type: string }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
// na5adb84 · decisión «A» del founder (17-nov): SÓLO superadmin. Con `venues:manage` un dueño podía ligar la cuenta de cobro de
// otro negocio y fijarse su tarifa desde 0 %. Mismo guardia que las rutas de superadmin (relee el rol; 403 en español).
router.post(
  '/venues/enhanced',
  authenticateTokenMiddleware,
  authorizeRole([StaffRole.SUPERADMIN]),
  validateRequest(enhancedCreateVenueSchema),
  venueController.createEnhancedVenue,
)

/**
 * @openapi
 * /api/v1/dashboard/venues:
 *   get:
 *     tags: [Venues]
 *     summary: The venue of this request (the one checkPermission('venues:read') validated; hz:025bca09:D2), as a one-item list
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: page, in: query, schema: { type: integer, default: 1 } }
 *       - { name: limit, in: query, schema: { type: integer, default: 10 } }
 *       - { name: search, in: query, schema: { type: string } }
 *     responses:
 *       200:
 *         description: A list of venues.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Venue'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues',
  authenticateTokenMiddleware,
  checkPermission('venues:read'),
  validateRequest(listVenuesQuerySchema), // Validar query params
  venueController.listVenues as unknown as RequestHandler, // Type assertion for controller
)

/**
 * @openapi
 * /api/v1/dashboard/venues/slug/{slug}:
 *   get:
 *     tags: [Venues]
 *     summary: Get a venue by slug (for KYC resubmission page)
 *     description: Returns minimal venue data with KYC status fields
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: slug, in: path, required: true, schema: { type: string }, description: Venue slug }
 *     responses:
 *       200:
 *         description: Venue data with KYC status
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
 *                     id: { type: string }
 *                     name: { type: string }
 *                     slug: { type: string }
 *                     kycStatus: { type: string, enum: [PENDING, APPROVED, REJECTED] }
 *                     kycRejectionReason: { type: string, nullable: true }
 *                     entityType: { type: string, enum: [PERSONA_FISICA, PERSONA_MORAL] }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/slug/:slug',
  authenticateTokenMiddleware,
  venueIdDesdeElSlug, // hz:54570a1c:D2: el permiso se revisa en la sucursal del slug, no en la del token
  checkPermission('venues:read'),
  venueController.getVenueBySlug,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}:
 *   get:
 *     tags: [Venues]
 *     summary: Get a single venue by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: The requested venue.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Venue'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
// hz:a3cf9914:D31 (Codex r3 #1): quien tiene «Editar datos de la sucursal» lee ESTA sucursal sin recibir `venues:read`, que además abre
// la lista de todas las sucursales de la organización (GET /venues). Los demás, `venues:read` como siempre.
router.get('/venues/:venueId', authenticateTokenMiddleware, verLaSucursal, venueController.getVenueById)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}:
 *   put:
 *     tags: [Venues]
 *     summary: Update a venue by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateVenue'
 *     responses:
 *       200:
 *         description: Venue updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Venue'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
// hz:a3cf9914:D31 (hz:b82ca1b7:D3): pide el permiso de lo que CAMBIA: los datos de la sucursal, «Editar datos de la sucursal»
// (`venues:edit-info`); lo demás, `venues:manage`. Lo que llega igual a lo guardado no cuenta ni se escribe.
router.put('/venues/:venueId', authenticateTokenMiddleware, permisoDelGuardadoDeLaSucursal, venueController.updateVenue)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}:
 *   delete:
 *     tags: [Venues]
 *     summary: Delete a venue by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Venue deleted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete('/venues/:venueId', authenticateTokenMiddleware, checkPermission('venues:manage'), venueController.deleteVenue)

// ============================================
// VENUE STATUS MANAGEMENT ROUTES
// ============================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/suspend:
 *   post:
 *     tags: [Venues]
 *     summary: Suspend a venue (voluntary)
 *     description: |
 *       Suspends a venue temporarily. The venue owner/admin can request suspension.
 *       This transitions the venue from ACTIVE to SUSPENDED status.
 *       Staff and TPV cannot access a suspended venue.
 *       This is reversible - use the reactivate endpoint to restore access.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 description: Reason for suspension (for audit purposes)
 *                 example: Temporary closure for renovation
 *     responses:
 *       200:
 *         description: Venue suspended successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data: { $ref: '#/components/schemas/Venue' }
 *                 message: { type: string, example: Venue suspendido exitosamente }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post('/venues/:venueId/suspend', authenticateTokenMiddleware, checkPermission('venues:manage'), venueController.suspendVenue)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/close:
 *   post:
 *     tags: [Venues]
 *     summary: Close a venue permanently
 *     description: |
 *       Closes a venue permanently. This is a terminal state - the venue cannot be reactivated.
 *       Data is retained for audit purposes (Mexican regulatory compliance - SAT).
 *       The venue must already be in SUSPENDED or ADMIN_SUSPENDED state.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 description: Reason for permanent closure (for audit purposes)
 *                 example: Business cessation
 *     responses:
 *       200:
 *         description: Venue closed permanently
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data: { $ref: '#/components/schemas/Venue' }
 *                 message: { type: string, example: Venue cerrado permanentemente }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post('/venues/:venueId/close', authenticateTokenMiddleware, checkPermission('venues:manage'), venueController.closeVenue)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/reactivate:
 *   post:
 *     tags: [Venues]
 *     summary: Reactivate a suspended venue
 *     description: |
 *       Reactivates a suspended venue, restoring full access.
 *       Only works for SUSPENDED status (user-initiated suspension).
 *       ADMIN_SUSPENDED venues require superadmin intervention.
 *       CLOSED venues cannot be reactivated.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Venue reactivated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data: { $ref: '#/components/schemas/Venue' }
 *                 message: { type: string, example: Venue reactivado exitosamente }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post('/venues/:venueId/reactivate', authenticateTokenMiddleware, checkPermission('venues:manage'), venueController.reactivateVenue)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/status-history:
 *   get:
 *     tags: [Venues]
 *     summary: Get venue status information
 *     description: |
 *       Returns the current status and related metadata for a venue.
 *       Useful for audit and displaying status information in the dashboard.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Venue status information
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     venueId: { type: string }
 *                     venueName: { type: string }
 *                     currentStatus: { type: string, enum: [ONBOARDING, TRIAL, PENDING_ACTIVATION, ACTIVE, SUSPENDED, ADMIN_SUSPENDED, CLOSED] }
 *                     statusChangedAt: { type: string, format: date-time }
 *                     statusChangedBy: { type: string }
 *                     suspensionReason: { type: string }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/status-history',
  authenticateTokenMiddleware,
  checkPermission('venues:read'),
  venueController.getVenueStatusHistory,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payment-method:
 *   put:
 *     tags: [Venues]
 *     summary: Update venue payment method
 *     description: Updates the Stripe payment method for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [paymentMethodId]
 *             properties:
 *               paymentMethodId:
 *                 type: string
 *                 description: Stripe payment method ID
 *                 example: pm_1234567890abcdef
 *     responses:
 *       200:
 *         description: Payment method updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Payment method updated successfully }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/payment-method',
  authenticateTokenMiddleware,
  // La tarjeta del plan se administra con su propio permiso, como la lista, «Predeterminada» y «Eliminar» (hz:54570a1c:D4).
  checkPermission('billing:payment-methods:manage'),
  validateRequest(updatePaymentMethodSchema) as RequestHandler,
  venueController.updateVenuePaymentMethod,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/billing-portal:
 *   post:
 *     tags: [Venues]
 *     summary: Create Stripe Customer Portal session
 *     description: |
 *       Generates a URL to Stripe's hosted billing portal where customers can:
 *       - View subscription details
 *       - Update payment methods
 *       - View invoices and payment history
 *       - Cancel subscriptions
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
 *               returnUrl:
 *                 type: string
 *                 format: uri
 *                 description: URL to redirect to after customer exits portal
 *                 example: https://dashboard.example.com/settings/billing
 *             required:
 *               - returnUrl
 *     responses:
 *       200:
 *         description: Billing portal session URL generated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 url: { type: string, format: uri, example: https://billing.stripe.com/session/... }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/billing-portal',
  authenticateTokenMiddleware,
  // hz:a3cf9914:D31 (hz:abdd85a0:D1): el portal pone la tarjeta con que se cobra el plan (y el completo deja cancelarlo): pide los dos,
  // leídos juntos del puesto y sin PIN de gerente (Codex r2 #1).
  checkTodosLosPermisos(['billing:subscriptions:manage', 'billing:payment-methods:manage'], MENSAJE_SIN_PERMISO_DEL_PORTAL),
  validateRequest(createBillingPortalSessionSchema) as RequestHandler,
  venueController.createBillingPortalSession,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan:
 *   get:
 *     tags: [Venues]
 *     summary: Get the venue's base-plan (PLAN_PRO) subscription state
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: PlanState }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/plan',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:read'),
  validateRequest(planParamsSchema) as RequestHandler,
  venueController.getVenuePlan,
)

router.use('/venues/:venueId/hybrid-billing', authenticateTokenMiddleware, hybridBillingRoutes)
// Planes libres C4: «Pagar por transferencia», «Ya te pagué» y sus intentos.
router.use('/venues/:venueId/plan/transferencia', authenticateTokenMiddleware, planesLibresRoutes)
// Planes libres E2: «Pagar con tarjeta» un plan v2 (la compra híbrida de hoy con la lista del plan).
router.use('/venues/:venueId/plan/compra', authenticateTokenMiddleware, compraDePlanRoutes)
// Planes libres E4: la tarjeta que se guarda para el día que vence el plan (guardar, confirmar, cambiar el intervalo y quitarla).
router.use('/venues/:venueId/plan/tarjeta', authenticateTokenMiddleware, tarjetaDelPlanRoutes)
// Planes libres E8: «Pagar ahora» en los 3 días después de que el cobro con tarjeta no pasó.
router.use('/venues/:venueId/plan/pagar-ahora', authenticateTokenMiddleware, pagarAhoraRoutes)
// Planes libres D5: alguien tocó una función que su plan no incluye (de ahí sale el «Sube a <plan>» del correo de fin de plan).
router.post(
  '/venues/:venueId/plan/toque-cerrado',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:read'),
  validateRequest(toqueCerradoSchema) as RequestHandler,
  planesLibresController.toqueCerrado,
)

// Minimal plan-tier gating signal ({ tier, grandfathered, exempt }) readable by EVERY venue role.
// The dashboard FeatureGate (useVenueTier) runs this on EVERY page for EVERY role to decide whether
// to paywall — but GET /plan above is ADMIN/OWNER-only (it returns price + Stripe ids). Guarded by
// `home:read` because that is the ONLY read permission held by ALL venue roles — `features:read`
// is missing on HOST/KITCHEN/WAITER/CASHIER, and `teams:read` is missing on KITCHEN, so either would
// 403 those roles and make the gate fall back to fail-open (fragile + leaks premium UI on FREE
// venues). This carries only the non-sensitive gating signal — no price, no Stripe ids.
router.get(
  '/venues/:venueId/plan-tier',
  authenticateTokenMiddleware,
  checkPermission('home:read'),
  validateRequest(planParamsSchema) as RequestHandler,
  venueController.getVenuePlanTier,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/cancel:
 *   post:
 *     tags: [Venues]
 *     summary: Schedule cancellation of the base plan at period end
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Updated PlanState }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 */
router.post(
  '/venues/:venueId/plan/cancel',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  validateRequest(cancelPlanSchema) as RequestHandler,
  venueController.cancelVenuePlan,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/reactivate:
 *   post:
 *     tags: [Venues]
 *     summary: Undo a scheduled base-plan cancellation
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Updated PlanState }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 */
router.post(
  '/venues/:venueId/plan/reactivate',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  validateRequest(planParamsSchema) as RequestHandler,
  venueController.reactivateVenuePlan,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/downgrade-preview:
 *   get:
 *     tags: [Venues]
 *     summary: Preview a Pro→Free downgrade (whether a "choose who stays" selection is required)
 *     description: >-
 *       Returns whether the venue has more active users than the Free seat cap allows
 *       (required=true), the cap, the current active-seat count, and the cap-counting roster the
 *       owner picks from (the OWNER row is flagged isOwner and is always kept).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Downgrade preview }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/plan/downgrade-preview',
  authenticateTokenMiddleware,
  // hz:11b514ad:D1: trae nombre, correo y puesto de cada persona para ELEGIR quién se queda al bajar de plan; sólo la piden los
  // botones de cambiar o cancelar el plan (que ya exigen «Gestionar»). «Ver suscripciones» sólo ve el plan.
  checkPermission('billing:subscriptions:manage'),
  validateRequest(downgradePreviewSchema) as RequestHandler,
  venueController.getVenueDowngradePreview,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/seat-status:
 *   get:
 *     tags: [Venues]
 *     summary: Free-plan seat cap status (used to gate the Invite CTA proactively)
 *     description: >-
 *       Returns the Free-tier seat cap (null = unlimited for paid/exempt venues), the current
 *       active cap-counting seat count, whether another seat may be added, and whether the venue
 *       is grandfathered/exempt from the cap.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Seat status }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
// Seat-cap status ({ cap, current, allowed, exempt } — no price/Stripe) drives the PROACTIVE
// seat-cap upsell on the Teams "Invitar" CTA, which MANAGER (the main team-inviter) reaches. It
// must be readable by every team-managing role, so guard it with `teams:read` (held by all roles
// that reach the Teams page) — NOT billing:subscriptions:read (ADMIN/OWNER only), which 403'd for
// MANAGER and silently hid the Free-plan seat-cap paywall. The backend still enforces the cap on
// the invite itself; this only restores the proactive prompt.
router.get(
  '/venues/:venueId/plan/seat-status',
  authenticateTokenMiddleware,
  checkPermission('teams:read'),
  validateRequest(planParamsSchema) as RequestHandler,
  venueController.getVenueSeatStatus,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/downgrade:
 *   post:
 *     tags: [Venues]
 *     summary: Schedule a Pro→Free downgrade with the "choose who stays" selection
 *     description: >-
 *       Cancels the paid base plan at period end (cancel-at-period-end) and captures which
 *       StaffVenue ids stay active on Free. The selection is executed at period end (non-kept
 *       seats deactivated) by the Stripe webhook; reactivating before period end cancels it.
 *       Validation: every id must be an active, cap-counting StaffVenue of this venue; the OWNER
 *       must be included; at most the Free cap (2). An empty list is allowed only when the venue
 *       is already at/under the cap (skip). Returns the updated PlanState.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               keepStaffVenueIds:
 *                 type: array
 *                 items: { type: string }
 *     responses:
 *       200: { description: Updated PlanState }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/plan/downgrade',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  validateRequest(downgradeToFreeSchema) as RequestHandler,
  venueController.downgradeVenueToFree,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/retention-offer:
 *   post:
 *     tags: [Venues]
 *     summary: Apply a cancellation-retention offer to the base plan
 *     description: >-
 *       Applies the retention discount to the venue's base-plan Stripe subscription so a
 *       merchant about to cancel stays: a 30%-off-3-months coupon (RETENTION_30_3M).
 *       Requires an active base plan billed monthly. Anti-abuse: refused (400) if the subscription already
 *       carries a discount. 'pause' was retired: it answers 400 PAUSE_OFFER_RETIRED.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               offer:
 *                 type: string
 *                 enum: [discount]
 *                 default: discount
 *     responses:
 *       200: { description: Updated PlanState }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/plan/retention-offer',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  validateRequest(applyRetentionOfferSchema) as RequestHandler,
  venueController.applyVenueRetentionOffer,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/plan/checkout:
 *   post:
 *     tags: [Venues]
 *     summary: Create a Stripe Checkout session to self-serve subscribe to PLAN_PRO
 *     description: >-
 *       Returns the URL of a Stripe-hosted Checkout session (mode subscription)
 *       for the venue's PLAN_PRO base plan. The dashboard redirects the browser
 *       to this URL. Fails if the venue is already on an active Pro plan.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               interval:
 *                 type: string
 *                 enum: [monthly, annual]
 *                 default: monthly
 *     responses:
 *       200:
 *         description: Checkout session URL generated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 url: { type: string, format: uri, example: https://checkout.stripe.com/c/pay/... }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/plan/checkout',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  validateRequest(createPlanCheckoutSessionSchema) as RequestHandler,
  venueController.createVenuePlanCheckoutSession,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payment-methods:
 *   get:
 *     tags: [Venues]
 *     summary: List payment methods for a venue
 *     description: Returns all saved payment methods (credit cards) for the venue's Stripe customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: List of payment methods
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string, example: pm_1234567890 }
 *                       card:
 *                         type: object
 *                         properties:
 *                           brand: { type: string, example: visa }
 *                           last4: { type: string, example: "4242" }
 *                           exp_month: { type: number, example: 12 }
 *                           exp_year: { type: number, example: 2025 }
 *                       cobroDelPlan:
 *                         type: object
 *                         nullable: true
 *                         description: Con esta tarjeta se cobra el plan de la sucursal. null = con ésta no; si el campo no viene, no se pudo saber.
 *                         properties:
 *                           fecha: { type: string, format: date-time, nullable: true, description: Próximo cobro; null si no hay una fecha segura }
 *                           siSeElimina:
 *                             type: object
 *                             nullable: true
 *                             description: Con qué otra tarjeta se cobraría si ésta se elimina; null = con ninguna.
 *                             properties:
 *                               brand: { type: string, nullable: true, example: "mastercard" }
 *                               last4: { type: string, nullable: true, example: "4444" }
 *                           seCambiaEnTuPlan: { type: boolean, description: Es la guardada para cuando termine la prueba o la cortesía; se cambia en «Tu plan» }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/payment-methods',
  authenticateTokenMiddleware,
  checkPermission('billing:payment-methods:read'),
  venueController.listVenuePaymentMethods,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payment-methods/{paymentMethodId}:
 *   delete:
 *     tags: [Venues]
 *     summary: Delete a payment method
 *     description: Detaches a payment method from the venue's Stripe customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: paymentMethodId, in: path, required: true, schema: { type: string, example: pm_1234567890 } }
 *     responses:
 *       200:
 *         description: Payment method deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Payment method deleted successfully }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/payment-methods/:paymentMethodId',
  authenticateTokenMiddleware,
  checkPermission('billing:payment-methods:manage'),
  venueController.detachVenuePaymentMethod,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payment-methods/set-default:
 *   put:
 *     tags: [Venues]
 *     summary: Set default payment method
 *     description: Sets a payment method as the default for subscriptions and invoices
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [paymentMethodId]
 *             properties:
 *               paymentMethodId:
 *                 type: string
 *                 example: pm_1234567890
 *     responses:
 *       200:
 *         description: Default payment method set successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Default payment method set successfully }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/payment-methods/set-default',
  authenticateTokenMiddleware,
  checkPermission('billing:payment-methods:manage'),
  venueController.setVenueDefaultPaymentMethod,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/setup-intent:
 *   post:
 *     tags: [Venues]
 *     summary: Create SetupIntent for payment method collection
 *     description: Creates a Stripe SetupIntent to collect payment method details without charging. Returns client secret for Stripe Elements.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: SetupIntent created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 data:
 *                   type: object
 *                   properties:
 *                     clientSecret:
 *                       type: string
 *                       example: seti_1234567890_secret_abcdef
 *                       description: Client secret for Stripe Elements CardElement
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/setup-intent',
  authenticateTokenMiddleware,
  // La tarjeta del plan se administra con su propio permiso, como la lista, «Predeterminada» y «Eliminar» (hz:54570a1c:D4).
  checkPermission('billing:payment-methods:manage'),
  venueController.createVenueSetupIntent,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/convert-from-demo:
 *   post:
 *     tags: [Venues]
 *     summary: Convert demo venue to real venue
 *     description: Converts a demo venue to a real (production) venue by providing tax information
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [rfc, legalName, fiscalRegime]
 *             properties:
 *               rfc:
 *                 type: string
 *                 description: RFC (Tax ID) for Mexico
 *                 pattern: '^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$'
 *                 example: 'XAXX010101000'
 *               legalName:
 *                 type: string
 *                 description: Legal business name
 *                 example: 'Mi Restaurante S.A. de C.V.'
 *               fiscalRegime:
 *                 type: string
 *                 description: Tax regime code
 *                 example: '601'
 *               taxDocumentUrl:
 *                 type: string
 *                 format: uri
 *                 description: URL to uploaded tax document
 *                 nullable: true
 *               idDocumentUrl:
 *                 type: string
 *                 format: uri
 *                 description: URL to uploaded ID document
 *                 nullable: true
 *               actaDocumentUrl:
 *                 type: string
 *                 format: uri
 *                 description: URL to uploaded Acta Constitutiva document
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Venue successfully converted to real
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *                 data: { $ref: '#/components/schemas/Venue' }
 *       400:
 *         description: Venue is not in demo mode or validation failed
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/convert-from-demo',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  validateRequest(convertDemoVenueSchema) as RequestHandler,
  venueController.convertDemoVenue,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features:
 *   get:
 *     tags: [Venue Features]
 *     summary: Get venue feature status
 *     description: Returns active features and available features for the venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Feature status retrieved successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/features',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:read'),
  venueFeatureController.getVenueFeatures,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features:
 *   post:
 *     tags: [Venue Features]
 *     summary: Add features to venue
 *     description: Add features to venue with trial subscriptions
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [featureCodes]
 *             properties:
 *               featureCodes:
 *                 type: array
 *                 items: { type: string }
 *                 example: ['CHATBOT', 'CFDI']
 *               trialPeriodDays:
 *                 type: number
 *                 default: 5
 *     responses:
 *       201:
 *         description: Features added successfully
 *       400:
 *         description: Venue does not have Stripe customer or validation failed
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/features',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  validateRequest(addVenueFeaturesSchema) as RequestHandler,
  venueFeatureController.addVenueFeatures,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features/{featureId}:
 *   delete:
 *     tags: [Venue Features]
 *     summary: Remove feature from venue
 *     description: Remove feature from venue and cancel Stripe subscription
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: featureId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Feature removed successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/features/:featureId',
  authenticateTokenMiddleware,
  checkPermission('billing:subscriptions:manage'),
  venueFeatureController.removeVenueFeature,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/upload-document:
 *   post:
 *     tags: [Venues]
 *     summary: Upload venue document (tax or ID document)
 *     description: |
 *       Upload a document file for venue conversion. File will be auto-renamed based on field name or type parameter:
 *       - Field name contains 'tax', 'csf', or 'fiscal' → CSF.{ext}
 *       - Field name contains 'id' or 'identif' → ID.{ext}
 *       - Query param type=csf → CSF.{ext}
 *       - Query param type=id → ID.{ext}
 *       - Otherwise → Document.{ext}
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: type, in: query, required: false, schema: { type: string, enum: [csf, id] }, description: 'Optional: Document type override. Auto-detected from field name if not provided.' }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: Document file (PDF, JPG, JPEG, or PNG). Use field name 'taxDocument' or 'idDocument' for auto-detection.
 *     responses:
 *       200:
 *         description: Document uploaded successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     buffer: { type: string, description: 'Base64 encoded file data' }
 *                     filename: { type: string, description: 'Clean filename (CSF.pdf, ID.jpg, or Document.pdf)' }
 *                     mimeType: { type: string }
 *                     size: { type: number }
 *       400:
 *         description: No file uploaded or invalid file type
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/upload-document',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  preserveContext(documentUpload.single('file')),
  venueController.uploadVenueDocument,
)

// Venue KYC - Upload single document (auto-save)
router.put(
  '/venues/:venueId/kyc/document/:documentKey',
  authenticateTokenMiddleware,
  preserveContext(documentUpload.single('file')),
  venueKycController.uploadSingleKycDocument,
)

// Venue KYC - Submit for review
router.post('/venues/:venueId/kyc/submit', authenticateTokenMiddleware, venueKycController.submitKycForReview)

/**
 * «Activar cobros» — lo que el alta corta dejó de pedir (spec 2026-09-17 § 4.2).
 *
 * 🔴 `venueAddress` es la ÚNICA captura de la dirección del local que queda en el producto una
 * vez que el alta corta la retira: sin este endpoint, ningún local nacido por el flujo corto
 * tendría dirección jamás.
 *
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payment-activation:
 *   get:
 *     tags: [Dashboard, PaymentActivation]
 *     summary: Estado del checklist para poder cobrar (datos fiscales, documentos, terminal)
 *     description: RFC enmascarado, últimos 4 de la CLABE y la CURP como booleano. Nunca los valores completos.
 *     responses:
 *       200: { description: "{ kycStatus, profile, documents, terminalsCount, onlinePaymentsConnected }" }
 *       403: { description: Sólo OWNER o ADMIN de ese negocio }
 */
router.get('/venues/:venueId/payment-activation', authenticateTokenMiddleware, paymentActivationController.getActivation)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payment-activation/profile:
 *   put:
 *     tags: [Dashboard, PaymentActivation]
 *     summary: Guarda los datos fiscales, la dirección del negocio y la cuenta para depósitos
 *     description: >
 *       Se guarda por SECCIONES y no mueve el puntero del asistente. La CLABE se espeja en el
 *       campo que lee la revisión de KYC. La bitácora registra qué secciones se tocaron, nunca
 *       los valores.
 *     responses:
 *       200: { description: El mismo estado que devuelve el GET, ya actualizado }
 *       400: { description: INVALID_CLABE · INVALID_RFC · INVALID_CURP · INVALID_VENUE_ADDRESS }
 *       403: { description: Sólo OWNER o ADMIN de ese negocio }
 */
router.put('/venues/:venueId/payment-activation/profile', authenticateTokenMiddleware, paymentActivationController.updateProfile)

// Venue KYC Resubmission (after rejection) - LEGACY: kept for backwards compatibility
router.post(
  '/venues/:venueId/kyc/resubmit',
  authenticateTokenMiddleware,
  preserveContext(
    documentUpload.fields([
      { name: 'ineUrl', maxCount: 1 },
      { name: 'rfcDocumentUrl', maxCount: 1 },
      { name: 'comprobanteDomicilioUrl', maxCount: 1 },
      { name: 'caratulaBancariaUrl', maxCount: 1 },
      { name: 'actaDocumentUrl', maxCount: 1 },
      { name: 'poderLegalUrl', maxCount: 1 },
    ]),
  ),
  venueKycController.resubmitKycDocuments,
)

// --- Feature Routes (Step 4 of Onboarding) ---
/**
 * @openapi
 * /api/v1/dashboard/features:
 *   get:
 *     tags: [Features]
 *     summary: Get all available features
 *     description: Returns list of all active features that venues can enable
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: List of available features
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
 *                       name:
 *                         type: string
 *                         description: Display name of the feature
 *                         example: Control de Inventario
 *                       code:
 *                         type: string
 *                         description: Unique feature code
 *                         example: INVENTORY_TRACKING
 *                       description:
 *                         type: string
 *                         description: Feature description
 *                         example: Sistema completo de gestión de inventario
 *                       category:
 *                         type: string
 *                         description: Feature category
 *                         example: OPERATIONS
 *                       active:
 *                         type: boolean
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 */
router.get('/features', authenticateTokenMiddleware, checkPermission('features:read'), featureController.getAvailableFeatures)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features:
 *   get:
 *     tags: [Features]
 *     summary: Get venue's enabled features
 *     description: Returns features enabled for a specific venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: List of venue's enabled features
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
 *                       name:
 *                         type: string
 *                       code:
 *                         type: string
 *                       description:
 *                         type: string
 *                       category:
 *                         type: string
 *                       active:
 *                         type: boolean
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       403:
 *         $ref: '#/components/responses/ForbiddenError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.get('/venues/:venueId/features', authenticateTokenMiddleware, checkPermission('features:read'), featureController.getVenueFeatures)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features:
 *   post:
 *     tags: [Features]
 *     summary: Save selected features for a venue
 *     description: Enables specified features for a venue during onboarding or feature management
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [featureIds]
 *             properties:
 *               featureIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                   format: cuid
 *                 description: Array of feature IDs to enable for the venue
 *                 example: ["cm123abc456", "cm456def789"]
 *     responses:
 *       200:
 *         description: Features saved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                         format: cuid
 *                       name:
 *                         type: string
 *                       code:
 *                         type: string
 *                       description:
 *                         type: string
 *                       category:
 *                         type: string
 *                       active:
 *                         type: boolean
 *       400:
 *         description: Invalid request body
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: false
 *                 error:
 *                   type: string
 *                   example: Invalid or inactive feature IDs
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       403:
 *         $ref: '#/components/responses/ForbiddenError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.post(
  '/venues/:venueId/features',
  authenticateTokenMiddleware,
  checkPermission('features:write'),
  featureController.saveVenueFeatures,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features/{featureId}/proration-preview:
 *   post:
 *     tags: [Features]
 *     summary: Preview proration for subscription change
 *     description: Calculate how much will be charged/credited when changing to a different feature tier
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: featureId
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
 *               newFeatureCode:
 *                 type: string
 *                 example: ANALYTICS_PRO
 *     responses:
 *       200:
 *         description: Proration preview calculated successfully
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.post(
  '/venues/:venueId/features/:featureId/proration-preview',
  authenticateTokenMiddleware,
  checkPermission('features:read'),
  venueFeatureController.previewSubscriptionChange,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/features/{featureId}/subscription:
 *   put:
 *     tags: [Features]
 *     summary: Update subscription to new feature/price
 *     description: Change subscription to a different feature tier with automatic proration
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: featureId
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
 *               newFeatureCode:
 *                 type: string
 *                 example: ANALYTICS_PRO
 *     responses:
 *       200:
 *         description: Subscription updated successfully
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.put(
  '/venues/:venueId/features/:featureId/subscription',
  authenticateTokenMiddleware,
  // 🔴 Cambiar el producto/precio de una suscripción MUEVE DINERO: pide el mismo permiso que
  // darla de alta y cancelarla (`billing:subscriptions:manage`). Con `features:write` un MANAGER
  // —que no puede contratar ni cancelar— sí podía cambiar lo contratado (auditoría 21-sep, #9).
  checkPermission('billing:subscriptions:manage'),
  venueFeatureController.updateSubscription,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/invoices:
 *   get:
 *     tags: [Billing]
 *     summary: Get Stripe invoices for a venue
 *     description: Retrieves all invoices from Stripe for the venue's organization
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: List of invoices retrieved successfully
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
 *                     invoices:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           number:
 *                             type: string
 *                           created:
 *                             type: number
 *                           amount_due:
 *                             type: number
 *                           currency:
 *                             type: string
 *                           status:
 *                             type: string
 *                             enum: [paid, open, draft, uncollectible, void]
 *                           description:
 *                             type: string
 *                           invoice_pdf:
 *                             type: string
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       403:
 *         $ref: '#/components/responses/ForbiddenError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.get(
  '/venues/:venueId/invoices',
  authenticateTokenMiddleware,
  checkPermission('billing:history:read'),
  venueFeatureController.getVenueInvoices,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/invoices/{invoiceId}/download:
 *   get:
 *     tags: [Billing]
 *     summary: Download invoice PDF
 *     description: Redirects to Stripe's hosted PDF for the invoice
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: invoiceId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       302:
 *         description: Redirects to invoice PDF URL
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       403:
 *         $ref: '#/components/responses/ForbiddenError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.get(
  '/venues/:venueId/invoices/:invoiceId/download',
  authenticateTokenMiddleware,
  checkPermission('billing:history:read'),
  venueFeatureController.downloadInvoice,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/invoices/{invoiceId}/retry:
 *   post:
 *     tags: [Invoices]
 *     summary: Retry payment for failed invoice
 *     description: Manually retry payment for a failed invoice using the customer's default payment method
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: invoiceId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Payment retry successful
 *       400:
 *         description: Invoice cannot be paid or no payment method available
 *       401:
 *         $ref: '#/components/responses/UnauthorizedError'
 *       403:
 *         $ref: '#/components/responses/ForbiddenError'
 *       404:
 *         $ref: '#/components/responses/NotFoundError'
 */
router.post(
  '/venues/:venueId/invoices/:invoiceId/retry',
  authenticateTokenMiddleware,
  // hz:11b514ad:D1 (founder, 21-dic): reintentar COBRA la tarjeta guardada; «Ver historial» no basta (como «Pagar ahora» en «Tu plan»).
  checkPermission('billing:subscriptions:manage'),
  venueFeatureController.retryInvoicePayment,
)

//Rutas de Payment para el Dashboard
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payments:
 *   get:
 *     tags: [Payments]
 *     summary: Get payments data for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: page, in: query, schema: { type: integer, default: 1 } }
 *       - { name: limit, in: query, schema: { type: integer, default: 10 } }
 *     responses:
 *       200:
 *         description: A list of payments.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Payment'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/payments',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(PaymentsListQuerySchema), // recorta pageSize al tope (100), nunca rechaza
  paymentController.getPaymentsData,
)

// Summary + filter-options — declared BEFORE the `:paymentId` routes so Express matches them first.
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/payments/summary:
 *   get:
 *     tags: [Payments]
 *     summary: Conteos por estado×tipo y sumas (monto, propina) de los pagos que casan con los filtros del listado
 *     description: Mismos filtros que el listado (fechas, cuentas, métodos, orígenes, personal, búsqueda) más subtotalOp/Value/Value2, tipOp…, totalOp…, international=yes|no y cardBrands, que el listado y sus exportes también aceptan (y además `statusTab`). Devuelve `groups` (sin esos) y `filteredGroups` (con ellos).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200: { description: Resumen agregado }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/payments/summary',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(PaymentsSummaryQuerySchema),
  paymentController.getPaymentsSummary,
)
router.get(
  '/venues/:venueId/payments/filter-options',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  paymentController.getPaymentsFilterOptions,
)

// Export route — must be declared BEFORE the `:paymentId` routes so Express matches it first.
router.get(
  '/venues/:venueId/payments/export',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  paymentController.exportPaymentsData,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/orders:
 *   get:
 *     tags: [Orders]
 *     summary: Get orders data for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: page, in: query, schema: { type: integer, default: 1 } }
 *       - { name: limit, in: query, schema: { type: integer, default: 10 } }
 *     responses:
 *       200:
 *         description: A list of orders.
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Order'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/orders', // Nueva ruta semántica
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(OrdersListQuerySchema), // recorta pageSize al tope (100), nunca rechaza
  orderController.getOrdersData, // Apunta al nuevo controlador
)

// Summary + filter-options — declared BEFORE the `:orderId` routes so Express matches them first.
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/orders/summary:
 *   get:
 *     tags: [Orders]
 *     summary: Conteos por estado y sumas (total, propina) de las órdenes que casan con los filtros del listado
 *     description: Mismos filtros que el listado (statuses, types, tableIds, staffIds, search, fechas) más los que el dashboard aplicaba en el navegador (totalOp/Value/Value2, tipOp…). Devuelve `groups` y `filteredGroups`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200: { description: Resumen agregado }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/orders/summary',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  validateRequest(OrdersSummaryQuerySchema),
  orderController.getOrdersSummary,
)
router.get(
  '/venues/:venueId/orders/filter-options',
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  orderController.getOrdersFilterOptions,
)

// Export route — must be declared BEFORE the `:orderId` routes so Express matches it first.
router.get('/venues/:venueId/orders/export', authenticateTokenMiddleware, checkPermission('orders:read'), orderController.exportOrdersData)

router.get(
  '/venues/:venueId/orders/:orderId', // Nueva ruta semántica
  authenticateTokenMiddleware,
  checkPermission('orders:read'),
  orderController.getOrder, // Apunta al nuevo controlador
)

router.put(
  '/venues/:venueId/orders/:orderId', // Nueva ruta semántica
  authenticateTokenMiddleware,
  checkPermission('orders:update'),
  orderController.updateOrder, // Apunta al nuevo controlador
)

router.delete(
  '/venues/:venueId/orders/:orderId',
  authenticateTokenMiddleware,
  checkPermission('orders:delete'),
  orderController.deleteOrder,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/orders/{orderId}/settle:
 *   post:
 *     summary: Settle a single order's pending balance
 *     description: Marks a pay-later order as paid and creates a payment record
 *     tags:
 *       - Dashboard - Orders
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
 *               notes:
 *                 type: string
 *                 description: Optional notes about the settlement
 *     responses:
 *       200:
 *         description: Order settled successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 orderId:
 *                   type: string
 *                 orderNumber:
 *                   type: string
 *                 settledAmount:
 *                   type: number
 *                 message:
 *                   type: string
 *       404:
 *         description: Order not found
 */
router.post(
  '/venues/:venueId/orders/:orderId/settle',
  authenticateTokenMiddleware,
  checkPermission('orders:update'), // Same permission as updating orders
  validateRequest(SettleOrderSchema),
  orderController.settleOrder,
)

// «Cancelar orden» de Cuentas por cobrar (Amaena, 30-oct): el MISMO permiso acotado del POS (`orders:cancel-unpaid`, sólo
// cuentas sin dinero). Las de mesa y los pedidos en línea se rechazan en el servicio (`cancelarCuentaSinCobrar`).
router.post(
  '/venues/:venueId/orders/:orderId/cancel',
  authenticateTokenMiddleware,
  validateRequest(CancelarCuentaSinCobrarSchema),
  checkPermission('orders:cancel-unpaid'),
  orderController.cancelarCuentaSinCobrar,
)

// ---- UPSELL (PRO): "¿Algo más?" en la pantalla del cliente y la franja del cajero ----
// Orden de middleware por permissions-policy: validar el cuerpo ANTES de los checks
// de feature/permiso, para que un cuerpo malformado no se confunda con un 403.
//
// 🔴 Y el PERMISO antes del CANDADO DE PLAN: al revés, alguien que no pertenece a
// este local recibiría primero la respuesta del plan y se enteraría de qué contrata
// un negocio ajeno antes de que se le diga que no es de ahí. Es la fuga
// "feature-antes-de-permiso" ya identificada en la plataforma; aquí no se agrega otra.
//
// El motor es PRO. Sólo la GENERACIÓN por IA es PREMIUM (`UPSELL_AI`), y esa ruta
// llega con el hijo #8 — sin PREMIUM el motor funciona completo.

router.get(
  '/venues/:venueId/upsell-rules',
  authenticateTokenMiddleware,
  checkPermission('upsells:read'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.listUpsellRules,
)
router.post(
  '/venues/:venueId/upsell-rules',
  authenticateTokenMiddleware,
  validateRequest(createUpsellRuleSchema),
  checkPermission('upsells:create'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.createUpsellRule,
)
router.patch(
  '/venues/:venueId/upsell-rules/:ruleId',
  authenticateTokenMiddleware,
  validateRequest(updateUpsellRuleSchema),
  checkPermission('upsells:update'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.updateUpsellRule,
)
// Aprobar y descartar son `upsells:update`, no permisos aparte.
// 🔴 Ésta es la ÚNICA ruta de upsell gateada por `UPSELL_AI` (PREMIUM). El motor
// completo —capas del dueño, del job nocturno y de promociones— vive en PRO; lo que
// se paga aparte es que la IA escriba las propuestas y los ganchos. Un venue PRO sin
// PREMIUM pierde este botón y NADA más.
router.post(
  '/venues/:venueId/upsell-rules/generate',
  authenticateTokenMiddleware,
  checkPermission('upsells:create'),
  checkFeatureAccess('UPSELL_AI'),
  upsellDashboardController.generateUpsellRulesWithAi,
)

router.post(
  '/venues/:venueId/upsell-rules/:ruleId/approve',
  authenticateTokenMiddleware,
  checkPermission('upsells:update'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.approveUpsellRule,
)
router.post(
  '/venues/:venueId/upsell-rules/:ruleId/dismiss',
  authenticateTokenMiddleware,
  checkPermission('upsells:update'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.dismissUpsellRule,
)
router.delete(
  '/venues/:venueId/upsell-rules/:ruleId',
  authenticateTokenMiddleware,
  checkPermission('upsells:delete'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.deleteUpsellRule,
)

// Las tres perillas por venue (mostrador / mesa-ordenando / mesa-cobrando).
router.get(
  '/venues/:venueId/upsell-surfaces',
  authenticateTokenMiddleware,
  checkPermission('upsells:read'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.getSurfaces,
)
router.put(
  '/venues/:venueId/upsell-surfaces',
  authenticateTokenMiddleware,
  validateRequest(setUpsellSurfacesSchema),
  checkPermission('upsells:update'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.updateSurfaces,
)

// El veto por producto. Acepta varios ids para la acción masiva desde la lista.
router.put(
  '/venues/:venueId/upsell-products',
  authenticateTokenMiddleware,
  validateRequest(setProductUpsellEnabledSchema),
  checkPermission('upsells:update'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.updateProductUpsellEnabled,
)

// Desempeño: ventas atribuidas + aumento medido contra el grupo de control.
router.get(
  '/venues/:venueId/upsell-performance',
  authenticateTokenMiddleware,
  checkPermission('upsells:read'),
  checkFeatureAccess('UPSELL'),
  upsellDashboardController.getUpsellPerformance,
)

// ---- MERCHANT_ROUTING_RULES (PREMIUM): reglas condicionales de merchants en TPV ----
// Middleware order per permissions-policy: validate body BEFORE feature/perm checks.
router.get(
  '/venues/:venueId/merchant-routing-rules',
  authenticateTokenMiddleware,
  checkFeatureAccess('MERCHANT_ROUTING_RULES'),
  checkPermission('payments:routing-read'),
  merchantRoutingDashboardController.listRules,
)
router.put(
  '/venues/:venueId/merchant-routing-rules',
  authenticateTokenMiddleware,
  validateRequest(upsertMerchantRoutingRuleSchema),
  checkFeatureAccess('MERCHANT_ROUTING_RULES'),
  checkPermission('payments:routing-manage'),
  merchantRoutingDashboardController.upsertRule,
)
// Preview ANTES de la ruta con :merchantAccountId para que /preview no matchee como id.
router.post(
  '/venues/:venueId/merchant-routing-rules/preview',
  authenticateTokenMiddleware,
  validateRequest(merchantEligibilityRequestSchema),
  checkFeatureAccess('MERCHANT_ROUTING_RULES'),
  checkPermission('payments:routing-read'),
  merchantRoutingDashboardController.previewEligibility,
)
router.delete(
  '/venues/:venueId/merchant-routing-rules/:merchantAccountId',
  authenticateTokenMiddleware,
  validateRequest(deleteMerchantRoutingRuleSchema),
  checkFeatureAccess('MERCHANT_ROUTING_RULES'),
  checkPermission('payments:routing-manage'),
  merchantRoutingDashboardController.deleteRule,
)

// ---- Facturación CFDI 4.0 — Flow B: staff issues a CFDI for a closed bill ----
// Middleware order per permissions-policy: validate body BEFORE feature/perm checks.
router.post(
  '/venues/:venueId/orders/:orderId/cfdi',
  authenticateTokenMiddleware,
  validateRequest(issueCfdiSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:issue'),
  issueCfdiForOrderController,
)

// D11: antes del formulario de «Facturar», ¿se sabe quién factura esta venta? Misma regla y mismos candados que facturar; sin efectos.
router.get(
  '/venues/:venueId/orders/:orderId/cfdi/quien-factura',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:issue'),
  quienFacturaLaVentaController,
)

// ---- IVA por producto (B3b): confirmar que una venta VIEJA se cobró con el IVA incluido ----
// La pide el diálogo de «Facturar» cuando el 422 trae `priceContract`. Mismo permiso que el MCP
// `confirm_order_price_contract` (`cfdi:configure`: OWNER/ADMIN de fábrica, o quien el dueño lo conceda).
// Validar el cuerpo antes que el plan y el permiso, como la de facturar.
router.post(
  '/venues/:venueId/orders/:orderId/price-contract/confirm',
  authenticateTokenMiddleware,
  validateRequest(confirmPriceContractSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  confirmOrderPriceContractController,
)

// hz:9509ef76:D2: el dueño comprueba con el comprobante del cliente si lo cobrado en una app fue crédito o débito (sólo para la factura).
router.get(
  '/venues/:venueId/orders/:orderId/forma-de-pago-comprobada',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  formaDePagoDeLaVentaController,
)
router.post(
  '/venues/:venueId/orders/:orderId/forma-de-pago-comprobada',
  authenticateTokenMiddleware,
  validateRequest(formaDePagoComprobadaSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  confirmarFormaDePagoController,
)

// ---- CFDI list (paginated) — MUST be registered BEFORE /:cfdiId so bare /cfdi is matched first ----
router.get(
  '/venues/:venueId/cfdi',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  validateRequest(listCfdisSchema),
  listCfdisController,
)
// C3 (ola final, I-1): cuántas ventas se sacaron de la factura global y no tienen factura del cliente (aviso de Facturación). Sólo lectura,
// mismo permiso que la lista. ANTES de /:cfdiId, o `extracciones-pendientes` se leería como un id.
router.get(
  '/venues/:venueId/cfdi/extracciones-pendientes',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  extraccionesPendientesController,
)
// hz:0f68e878:D1 (opción C): los productos del menú que se facturan con la clave genérica 01010101 (aviso de Facturación). Sólo lectura,
// mismo permiso que la lista. ANTES de /:cfdiId, o `productos-sin-clave` se leería como un id.
router.get(
  '/venues/:venueId/cfdi/productos-sin-clave',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  productosSinClaveSatController,
)

// ---- CFDI lifecycle: status read + cancel ----
router.get(
  '/venues/:venueId/cfdi/:cfdiId',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  getCfdiStatusController,
)
// PDF/XML como ADJUNTO (Content-Disposition) para que el navegador lo descargue en vez de abrirlo.
router.get(
  '/venues/:venueId/cfdi/:cfdiId/file',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  (req, res) => downloadCfdiFileController(req, res),
)
router.post(
  '/venues/:venueId/cfdi/:cfdiId/cancel',
  authenticateTokenMiddleware,
  validateRequest(cancelCfdiSchema), // validate body BEFORE feature/perm checks (permissions-policy rule)
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'), // destructive → OWNER/ADMIN only
  cancelCfdiController,
)
// Reenviar por correo una factura timbrada (H24). Mismo permiso que emitirla: quien puede facturar puede reenviarla.
router.post(
  '/venues/:venueId/cfdi/:cfdiId/email',
  authenticateTokenMiddleware,
  validateRequest(sendCfdiEmailSchema), // validate body BEFORE feature/perm checks (permissions-policy rule)
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:issue'),
  sendCfdiEmailController,
)
// Sustituir una factura equivocada (TipoRelacion 04 + cancelación motivo 01). No lleva body:
// el documento corregido se reconstruye de la orden, con las mismas barreras que una emisión nueva.
router.post(
  '/venues/:venueId/cfdi/:cfdiId/replace',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'), // emite un CFDI y cancela otro → OWNER/ADMIN
  replaceCfdiController,
)

// ---- Facturación CFDI 4.0 — Nota de crédito (CFDI de EGRESO) por un reembolso ----
// La venta original NO se modifica y el CFDI de ingreso NO se cancela: el egreso va
// RELACIONADO (TipoRelacion 01, uso G02). Emisión MANUAL con botón — nunca automática.
// Mismo permiso que emitir un CFDI (`cfdi:issue`) + el mismo gate de plan (`CFDI`, PREMIUM).
router.get(
  '/venues/:venueId/refunds/:refundId/credit-note',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  getRefundCreditNoteController,
)
router.post(
  '/venues/:venueId/refunds/:refundId/credit-note',
  authenticateTokenMiddleware,
  validateRequest(emitRefundCreditNoteSchema), // C2 T9: `{ modalidad?, huella? }` — validate body BEFORE feature/perm checks
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:issue'),
  emitRefundCreditNoteController,
)

// ---- Facturación CFDI 4.0 — Fiscal config: emisor metadata + per-merchant toggles ----
router.get(
  '/venues/:venueId/fiscal/config',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  getFiscalConfigController,
)
router.post(
  '/venues/:venueId/fiscal/emisores',
  authenticateTokenMiddleware,
  validateRequest(upsertEmisorSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  upsertEmisorController,
)
router.put(
  '/venues/:venueId/fiscal/emisores/:emisorId',
  authenticateTokenMiddleware,
  validateRequest(upsertEmisorSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  upsertEmisorController,
)
router.put(
  '/venues/:venueId/fiscal/merchant-config',
  authenticateTokenMiddleware,
  validateRequest(upsertMerchantConfigSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  upsertMerchantFiscalConfigController,
)
router.delete(
  '/venues/:venueId/fiscal/merchant-config/:configId',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  quitarComercioController,
)

// ---- Facturación CFDI 4.0 — Emisor onboarding: provision + CSD upload ----
router.post(
  '/venues/:venueId/fiscal/emisores/:emisorId/provision',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  provisionEmisorController,
)
router.post(
  '/venues/:venueId/fiscal/emisores/:emisorId/csd',
  authenticateTokenMiddleware,
  validateRequest(uploadCsdSchema), // validate body BEFORE feature/perm checks (permissions-policy rule)
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  uploadEmisorCsdController,
)
// Sube el logo del venue a la org del PAC (lo que imprime en el PDF de cada factura). Idempotente.
router.post(
  '/venues/:venueId/fiscal/emisores/:emisorId/logo',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  syncEmisorLogoController,
)
// Read-only: onboarding status at the PAC (Carta Manifiesto pendiente, etc.)
router.get(
  '/venues/:venueId/fiscal/emisores/:emisorId/provider-status',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  getEmisorProviderStatusController,
)

// ---- Facturación CFDI 4.0 — Flow C: admin manual-trigger for factura global ----
// Reuses cfdi:configure permission (OWNER/ADMIN). No body required.
router.post(
  '/venues/:venueId/fiscal/emisores/:emisorId/global',
  authenticateTokenMiddleware,
  validateRequest(triggerGlobalCfdiSchema), // C1 (Tarea 8): `desde` opcional (un periodo reciente); sin cuerpo sigue valiendo
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  triggerGlobalCfdiController,
)
// C1 (Tarea 8, C1-P16 = B): los periodos recientes del emisor con el estado de su global principal (sólo lectura).
router.get(
  '/venues/:venueId/fiscal/emisores/:emisorId/global/periodos',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  listGlobalPeriodosController,
)
// C1 (Tarea 12, Codex C1-9/C1-18/C1-32): las ventas de un periodo que no entraron a la global y por qué (sólo lectura). El periodo: el
// GUARDADO de una global que ya existe (`principalId`), uno reciente (`desde`) o, sin nada, el último cerrado.
router.get(
  '/venues/:venueId/fiscal/emisores/:emisorId/global/excluidas',
  authenticateTokenMiddleware,
  validateRequest(listGlobalExcluidasSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  listGlobalExcluidasController,
)
// hz:eebc2dd4:D1: las ventas del mes para el contador que hace la global por fuera, por páginas (sólo lectura).
router.get(
  '/venues/:venueId/fiscal/emisores/:emisorId/global/para-el-contador',
  authenticateTokenMiddleware,
  validateRequest(paraElContadorSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  paraElContadorController,
)
// C1 (Tarea 11, C1-P7/C1-P12): la complementaria de una global principal, por su id: vista previa (cfdi:view) y emisión (cfdi:configure, como
// el disparo). La emite SÓLO una persona; el job nunca (la guarda vive en el motor).
router.get(
  '/venues/:venueId/fiscal/emisores/:emisorId/global/:principalId/complementaria',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  previewGlobalComplementariaController,
)
router.post(
  '/venues/:venueId/fiscal/emisores/:emisorId/global/:principalId/complementaria',
  authenticateTokenMiddleware,
  validateRequest(emitGlobalComplementariaSchema),
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:configure'),
  emitGlobalComplementariaController,
)

// ---- Facturación CFDI 4.0 — SAT catalog lookup (spec §20.3 add-on #2) ----
// Read-only reference data (ClaveProdServ / ClaveUnidad). Reuses cfdi:view permission — no new perm.
// No ActivityLog — this is a pure read of SAT reference data (critical-warnings rule).
router.get(
  '/venues/:venueId/fiscal/sat-catalog',
  authenticateTokenMiddleware,
  checkFeatureAccess('CFDI'),
  checkPermission('cfdi:view'),
  validateRequest(satCatalogSchema),
  searchSatCatalogController,
)

// Manual Payment routes (ADMIN+) — MUST be registered BEFORE /venues/:venueId/payments/:paymentId
// so that `/manual` and `/external-sources` are not captured by the `:paymentId` param.
router.use('/venues/:venueId/payments', authenticateTokenMiddleware, manualPaymentRoutes)

// Activity Log routes (PRO+, OWNER+) — per-venue audit trail read endpoints.
router.use('/venues/:venueId/activity-log', authenticateTokenMiddleware, activityLogRoutes)

router.get(
  '/venues/:venueId/payments/:paymentId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'), // Allows WAITER+ to view payment details (read-only)
  paymentController.getPayment,
)

router.delete(
  '/venues/:venueId/payments/:paymentId',
  authenticateTokenMiddleware,
  // 🔴 ADMIN/OWNER, no sólo SUPERADMIN: entran por el comodín `payments:*`. El literal no
  // aparece en ningún rol, que es lo que hacía creer lo contrario a quien lo grepeara.
  checkPermission('payments:delete'),
  paymentController.deletePayment,
)

router.put(
  '/venues/:venueId/payments/:paymentId',
  authenticateTokenMiddleware,
  // 🔴 ADMIN/OWNER, no sólo SUPERADMIN: mismo comodín `payments:*` que el borrado de arriba.
  checkPermission('payments:update'),
  paymentController.updatePayment,
)

/**
 * @openapi
 * /api/v1/dashboard/payments/{paymentId}/send-receipt:
 *   post:
 *     tags: [Receipts]
 *     summary: Generate and send a digital receipt for a payment
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: paymentId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               recipientEmail:
 *                 type: string
 *                 format: email
 *               recipientCustomerId:
 *                 type: string
 *                 description: Ficha a la que se le manda, en lugar de recipientEmail (hz:e255fb63:D1). Hace falta uno de los dos.
 *     responses:
 *       201:
 *         description: Receipt created and email accepted for delivery
 *       400:
 *         description: Missing or malformed recipientEmail
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404:
 *         description: Payment not found
 *       500:
 *         description: The email could not be sent
 */
router.post(
  '/venues/:venueId/payments/:paymentId/send-receipt',
  authenticateTokenMiddleware,
  // Quien ve el pago manda su ticket, igual que en la tablet; no mueve dinero (founder, 25-dic, hz:828283a6:D2).
  checkPermission('payments:read'),
  validateRequest(sendReceiptBodySchema),
  paymentController.sendPaymentReceipt,
)

router.get(
  '/venues/:venueId/payments/:paymentId/receipts',
  authenticateTokenMiddleware,
  checkPermission('payments:read'), // Allows WAITER+ to view payment receipts (read-only)
  paymentController.getPaymentReceipts,
)

// Refund endpoints (manual cash/dashboard refunds — not the TPV terminal flow)
router.get(
  '/venues/:venueId/exchanges',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(listExchangesSchema),
  exchangeController.listExchanges,
)
router.get(
  '/venues/:venueId/exchanges/:exchangeId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  validateRequest(getExchangeSchema),
  exchangeController.getExchange,
)
router.post(
  '/venues/:venueId/exchanges/:exchangeId/review',
  authenticateTokenMiddleware,
  checkPermission('payments:refund'),
  validateRequest(reviewExchangeSchema),
  exchangeController.reviewExchange,
)

router.post(
  '/venues/:venueId/payments/:paymentId/refund',
  authenticateTokenMiddleware,
  // `payments:refund`; devolver en efectivo una venta de la máquina pide `payments:refund-to-cash` (Codex r1 #14, decisión c).
  permisoDeReembolsoSegunElCobro({ paymentIdDe: req => req.params.paymentId, entrada: 'PANEL' }),
  refundController.issueRefund,
)
router.post(
  '/venues/:venueId/payments/:paymentId/refund/preview',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  refundController.previewRefund,
)
// hz:866db0a4:D5: el de arriba sólo anota; éste le pide a Stripe que regrese el dinero de una liga de pago a la tarjeta.
router.post(
  '/venues/:venueId/payments/:paymentId/card-refund',
  authenticateTokenMiddleware,
  checkPermission('payments:refund'),
  validateRequest(cardRefundDelPagoSchema),
  refundController.refundToCard,
)
router.post(
  '/venues/:venueId/payments/:paymentId/card-refunds/:cardRefundId/resolve',
  authenticateTokenMiddleware,
  permisoParaCerrarUnRebote,
  validateRequest(cerrarReboteSchema),
  refundController.resolveCardRefund,
)
router.get(
  '/venues/:venueId/payments/:paymentId/refunds',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  refundController.listRefunds,
)

/**
 * @openapi
 * /api/v1/dashboard/receipts/{receiptId}:
 *   get:
 *     tags: [Receipts]
 *     summary: Get a digital receipt by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: receiptId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Digital receipt data
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404:
 *         description: Receipt not found
 */
router.get(
  '/venues/:venueId/receipts/:receiptId',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  paymentController.getReceiptById,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/available-balance:
 *   get:
 *     tags: [Available Balance]
 *     summary: Get available balance summary for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: from, in: query, schema: { type: string, format: date-time } }
 *       - { name: to, in: query, schema: { type: string, format: date-time } }
 *     responses:
 *       200:
 *         description: Available balance summary
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/available-balance',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'), // Available Balance is a PRO feature
  validateRequest(dateRangeQuerySchema),
  availableBalanceController.getAvailableBalance,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/available-balance/by-card-type:
 *   get:
 *     tags: [Available Balance]
 *     summary: Get balance breakdown by card type
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: from, in: query, schema: { type: string, format: date-time } }
 *       - { name: to, in: query, schema: { type: string, format: date-time } }
 *     responses:
 *       200:
 *         description: Balance breakdown by card type
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/available-balance/by-card-type',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'), // Available Balance is a PRO feature
  validateRequest(dateRangeQuerySchema),
  availableBalanceController.getBalanceByCardType,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/available-balance/timeline:
 *   get:
 *     tags: [Available Balance]
 *     summary: Get settlement timeline
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: from, in: query, required: true, schema: { type: string, format: date-time } }
 *       - { name: to, in: query, required: true, schema: { type: string, format: date-time } }
 *     responses:
 *       200:
 *         description: Settlement timeline
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/available-balance/timeline',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'), // Available Balance is a PRO feature
  validateRequest(timelineQuerySchema),
  availableBalanceController.getSettlementTimeline,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/available-balance/settlement-calendar:
 *   get:
 *     tags: [Available Balance]
 *     summary: Get settlement calendar - shows exactly how much will be deposited each day
 *     description: Groups transactions by settlement date to show daily deposit amounts
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: from, in: query, required: false, schema: { type: string, format: date-time }, description: "Start date (defaults to today)" }
 *       - { name: to, in: query, required: false, schema: { type: string, format: date-time }, description: "End date (defaults to 30 days from now)" }
 *     responses:
 *       200:
 *         description: Settlement calendar entries
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/available-balance/settlement-calendar',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'), // Available Balance is a PRO feature
  validateRequest(dateRangeQuerySchema),
  availableBalanceController.getSettlementCalendar,
)

// Weekly settlement calendar (Monday–Sunday, by settlement date). Shared by
// Saldo Disponible and the Sales Summary statement. `weekStart=yyyy-MM-dd` optional.
router.get(
  '/venues/:venueId/available-balance/settlement-week',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'),
  availableBalanceController.getSettlementWeek,
)

// Reportes de Transacciones y Dispersiones (spec 2026-10-13): mismo candado que Saldo disponible.
router.get(
  '/venues/:venueId/settlement-reports/count',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'),
  validateRequest(settlementReportCountSchema),
  settlementReportController.countSettlementReport,
)
router.get(
  '/venues/:venueId/settlement-reports/terminal-options',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'),
  validateRequest(settlementReportTerminalOptionsSchema),
  settlementReportController.settlementReportTerminalOptions,
)
router.get(
  '/venues/:venueId/settlement-reports/export',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'),
  validateRequest(settlementReportExportSchema),
  settlementReportController.exportSettlementReport,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/available-balance/simulate:
 *   post:
 *     tags: [Available Balance]
 *     summary: Simulate a transaction to see estimated settlement
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               amount:
 *                 type: number
 *               cardType:
 *                 type: string
 *                 enum: [DEBIT, CREDIT, AMEX, INTERNATIONAL, OTHER]
 *               transactionDate:
 *                 type: string
 *                 format: date-time
 *               transactionTime:
 *                 type: string
 *                 pattern: '^([01]\\d|2[0-3]):([0-5]\\d)$'
 *     responses:
 *       200:
 *         description: Simulation results
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/available-balance/simulate',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'), // Available Balance is a PRO feature
  validateRequest(simulateTransactionSchema),
  availableBalanceController.simulateTransaction,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/available-balance/projection:
 *   get:
 *     tags: [Available Balance]
 *     summary: Project future balance based on historical patterns
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: days, in: query, schema: { type: integer, minimum: 1, maximum: 30, default: 7 } }
 *     responses:
 *       200:
 *         description: Balance projection
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/available-balance/projection',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  checkFeatureAccess('ADVANCED_REPORTS'), // Available Balance is a PRO feature
  validateRequest(balanceProjectionQuerySchema),
  availableBalanceController.getBalanceProjection,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settlement-incidents:
 *   get:
 *     tags: [Settlement Incidents]
 *     summary: Get settlement incidents for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: status, in: query, schema: { type: string, enum: [pending, active, all] } }
 *     responses:
 *       200:
 *         description: List of settlement incidents
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/settlement-incidents',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  validateRequest(incidentListQuerySchema),
  settlementIncidentController.getVenueIncidents,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settlement-incidents/stats:
 *   get:
 *     tags: [Settlement Incidents]
 *     summary: Get incident statistics for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Incident statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/settlement-incidents/stats',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  settlementIncidentController.getVenueIncidentStats,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settlement-incidents/{incidentId}/confirm:
 *   post:
 *     tags: [Settlement Incidents]
 *     summary: Confirm whether a settlement arrived or not
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: incidentId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [settlementArrived]
 *             properties:
 *               settlementArrived: { type: boolean }
 *               actualDate: { type: string, format: date-time }
 *               notes: { type: string, maxLength: 1000 }
 *     responses:
 *       200:
 *         description: Settlement incident confirmed
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/settlement-incidents/:incidentId/confirm',
  authenticateTokenMiddleware,
  checkPermission('settlements:write'),
  validateRequest(confirmIncidentSchema),
  settlementIncidentController.confirmIncident,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settlement-incidents/bulk-confirm:
 *   post:
 *     tags: [Settlement Incidents]
 *     summary: Bulk confirm multiple settlement incidents
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: uuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [incidentIds, settlementArrived]
 *             properties:
 *               incidentIds: { type: array, items: { type: string, format: uuid }, minItems: 1, maxItems: 100 }
 *               settlementArrived: { type: boolean }
 *               actualDate: { type: string, format: date-time }
 *               notes: { type: string, maxLength: 1000 }
 *     responses:
 *       200:
 *         description: Bulk confirmation result
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/settlement-incidents/bulk-confirm',
  authenticateTokenMiddleware,
  checkPermission('settlements:write'),
  validateRequest(bulkConfirmIncidentSchema),
  settlementIncidentController.bulkConfirmIncidents,
)

// ==========================================
// CASH CLOSEOUT (CORTES DE CAJA) ROUTES
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/cash-closeouts/expected:
 *   get:
 *     tags: [Cash Closeout]
 *     summary: Get expected cash amount since last closeout
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Expected cash amount and period info
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/cash-closeouts/expected',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  cashCloseoutController.getExpectedCash,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/cash-closeouts:
 *   post:
 *     tags: [Cash Closeout]
 *     summary: Create a new cash closeout
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [actualAmount, depositMethod]
 *             properties:
 *               actualAmount: { type: number, minimum: 0 }
 *               depositMethod: { type: string, enum: [BANK_DEPOSIT, SAFE, OWNER_WITHDRAWAL, NEXT_SHIFT] }
 *               bankReference: { type: string, maxLength: 100 }
 *               notes: { type: string, maxLength: 1000 }
 *     responses:
 *       201:
 *         description: Cash closeout created successfully
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/cash-closeouts',
  authenticateTokenMiddleware,
  checkPermission('settlements:write'),
  validateRequest(createCloseoutSchema),
  cashCloseoutController.createCloseout,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/cash-closeouts:
 *   get:
 *     tags: [Cash Closeout]
 *     summary: Get closeout history with pagination
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: page, in: query, schema: { type: integer, default: 1 } }
 *       - { name: pageSize, in: query, schema: { type: integer, default: 10 } }
 *     responses:
 *       200:
 *         description: Paginated closeout history
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/cash-closeouts',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  validateRequest(closeoutHistoryQuerySchema),
  cashCloseoutController.getHistory,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/cash-closeouts/{closeoutId}:
 *   get:
 *     tags: [Cash Closeout]
 *     summary: Get a single closeout by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: closeoutId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Closeout details
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/cash-closeouts/:closeoutId',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  cashCloseoutController.getCloseoutById,
)

/**
 * @openapi
 * /api/v1/dashboard/superadmin/settlement-incidents:
 *   get:
 *     tags: [Settlement Incidents]
 *     summary: Get all settlement incidents (SuperAdmin only)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: status, in: query, schema: { type: string, enum: [pending, active, all] } }
 *     responses:
 *       200:
 *         description: List of all settlement incidents
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/superadmin/settlement-incidents',
  authenticateTokenMiddleware,
  checkPermission('system:manage'),
  validateRequest(incidentListQuerySchema),
  settlementIncidentController.getAllIncidents,
)

/**
 * @openapi
 * /api/v1/dashboard/superadmin/settlement-incidents/stats:
 *   get:
 *     tags: [Settlement Incidents]
 *     summary: Get global incident statistics (SuperAdmin only)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Global incident statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/superadmin/settlement-incidents/stats',
  authenticateTokenMiddleware,
  checkPermission('system:manage'),
  settlementIncidentController.getGlobalIncidentStats,
)

/**
 * @openapi
 * /api/v1/dashboard/superadmin/settlement-incidents/{incidentId}/escalate:
 *   post:
 *     tags: [Settlement Incidents]
 *     summary: Escalate an incident (SuperAdmin only)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: incidentId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               notes: { type: string, maxLength: 1000 }
 *     responses:
 *       200:
 *         description: Incident escalated
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/superadmin/settlement-incidents/:incidentId/escalate',
  authenticateTokenMiddleware,
  checkPermission('system:manage'),
  validateRequest(escalateIncidentSchema),
  settlementIncidentController.escalateIncident,
)

// Venue Payment Configuration routes.
// Permissions are enforced PER-ROUTE inside venuePaymentConfigRoutes: config
// mutations + sensitive views stay `system:config` (SUPERADMIN), while the
// read-only settlement views consumed by the Sales Summary report
// (settlement-info, merchant-accounts) are gated `settlements:read` so venue
// ADMIN/OWNER/MANAGER can read them. Do NOT add a blanket checkPermission here.
router.use('/venues/:venueId/payment-config', authenticateTokenMiddleware, venuePaymentConfigRoutes)

// E-commerce Merchant Management routes (OWNER, ADMIN)
// checkPermission('venues:manage') here does double duty: it enforces the
// permission AND (critically) that the caller actually belongs to :venueId — the
// sub-router only verified the merchant belongs to the venue, not that YOU do, so
// without this any authenticated user could read/rotate another venue's payment
// keys. Matches the sibling venue/payment routers. platform-fee keeps its stricter
// system:manage on top of this.
router.use('/venues/:venueId/ecommerce-merchants', authenticateTokenMiddleware, checkPermission('venues:manage'), ecommerceMerchantRoutes)

// Financial Connections (self-connect bank accounts for balance lookup). Permission
// (financialConnections:manage, OWNER-only) + per-resource venue ownership check are
// enforced inside financialConnection.routes.ts / the controller — not here.
router.use('/venues/:venueId/financial-connections', authenticateTokenMiddleware, venueFinancialConnectionRoutes)
router.use('/venues/:venueId/financial-accounts', authenticateTokenMiddleware, venueFinancialAccountRoutes)
router.use('/', authenticateTokenMiddleware, financialProviderRoutes)

// Payment Link Management routes (ADMIN+)
router.use('/venues/:venueId/payment-links', authenticateTokenMiddleware, checkPermission('payment-link:read'), paymentLinkRoutes)
router.use('/venues/:venueId/online-ordering', authenticateTokenMiddleware, onlineOrderingDashboardRoutes)

// Venue Crypto Config routes (OWNER+) - Per-venue B4Bit device management
router.post(
  '/venues/:venueId/crypto/enable',
  authenticateTokenMiddleware,
  checkPermission('venue-crypto:manage'),
  cryptoConfigController.enableCrypto as any,
)
router.put(
  '/venues/:venueId/crypto/setup',
  authenticateTokenMiddleware,
  checkPermission('venue-crypto:manage'),
  cryptoConfigController.setupCrypto as any,
)
router.get(
  '/venues/:venueId/crypto/config',
  authenticateTokenMiddleware,
  checkPermission('venue-crypto:manage'),
  cryptoConfigController.getConfig as any,
)
router.put(
  '/venues/:venueId/crypto/disable',
  authenticateTokenMiddleware,
  checkPermission('venue-crypto:manage'),
  cryptoConfigController.disableCryptoHandler as any,
)
// Inventory Management routes (ADMIN and MANAGER)
router.use('/venues/:venueId/inventory', authenticateTokenMiddleware, inventoryRoutes)
// Accounting Capa A (estado de resultados / "¿cuánto gané?") — incluido, gateado por permiso accounting:read
router.use('/venues/:venueId/accounting', authenticateTokenMiddleware, accountingRoutes)

// Conciliación bancaria (Feature PRO BANK_RECONCILIATION): subir estado de cuenta CSV → conciliar vs depósitos
// Subir es una ESCRITURA (crea BankStatement + líneas, sube archivo, escribe ActivityLog): requiere
// accounting:reconcile, igual que confirmar — NO el accounting:read de solo-lectura (ver/listar).
router.post(
  '/venues/:venueId/bank-reconciliation/statements',
  authenticateTokenMiddleware,
  checkFeatureAccess('BANK_RECONCILIATION'),
  checkPermission('accounting:reconcile'),
  preserveContext(bankStatementUpload.single('file')),
  bankReconciliationController.uploadBankStatement,
)
router.get(
  '/venues/:venueId/bank-reconciliation/statements',
  authenticateTokenMiddleware,
  checkFeatureAccess('BANK_RECONCILIATION'),
  checkPermission('accounting:read'),
  bankReconciliationController.listBankStatements,
)
router.get(
  '/venues/:venueId/bank-reconciliation/statements/:statementId',
  authenticateTokenMiddleware,
  checkFeatureAccess('BANK_RECONCILIATION'),
  checkPermission('accounting:read'),
  bankReconciliationController.getBankStatement,
)
router.post(
  '/venues/:venueId/bank-reconciliation/statements/:statementId/confirm',
  authenticateTokenMiddleware,
  checkFeatureAccess('BANK_RECONCILIATION'),
  checkPermission('accounting:reconcile'),
  bankReconciliationController.confirmBankMatches,
)

// Referral Program routes (program config + capture + reads)
// Plan-tier gate: Pro feature REFERRAL_PROGRAM (grandfathered/demo venues bypass inside the middleware)
router.use('/venues/:venueId/referrals', authenticateTokenMiddleware, checkFeatureAccess('REFERRAL_PROGRAM'), referralsRoutes)

// Reservation / Booking System (permission-gated + plan-tier gated)
// Plan-tier gate: Pro feature RESERVATIONS (grandfathered/demo venues bypass inside the middleware)
router.use('/venues/:venueId/reservations', authenticateTokenMiddleware, checkFeatureAccess('RESERVATIONS'), reservationRoutes)
// PRINT_STATIONS — feature gratis/core (sin checkFeatureAccess); permission-gated dentro del sub-router.
router.use('/venues/:venueId/print-stations', authenticateTokenMiddleware, printStationRoutes)
// PLANO DE MESAS — editor del dashboard (2026-10-08). Permiso y Servicio de mesas dentro del sub-router.
router.use('/venues/:venueId/floor-plan', authenticateTokenMiddleware, floorPlanRoutes)
// VARIANTES DE PRODUCTO (spec 2026-10-14). Permisos y candado PRODUCT_VARIANTS dentro de cada sub-router.
router.use('/venues/:venueId/product-groups', authenticateTokenMiddleware, productGroupRoutes)
router.use('/venues/:venueId/product-options', authenticateTokenMiddleware, productOptionRoutes)
router.use('/venues/:venueId/receipt-layout', authenticateTokenMiddleware, receiptLayoutRoutes)
// CUSTOMER_DISPLAY — la pantalla que ve el cliente en la tablet. Marca, textos y pasos gratis; las promos en reposo
// (PRO) se revisan por CAMPO en el servicio, no por ruta: sin plan el negocio tiene que poder seguir editando su marca y
// apagar lo que ya no puede usar. Permission-gated dentro de los sub-routers (customer-display:read/update).
router.use('/venues/:venueId/terminals/:terminalId/customer-display', authenticateTokenMiddleware, customerDisplayRoutes)
router.use('/venues/:venueId/customer-display', authenticateTokenMiddleware, customerDisplayDevicesRoutes)
// Datos fiscales del venue como RECEPTOR de las facturas de Avoqado — feature gratis/core
// (sin checkFeatureAccess); permission-gated dentro del sub-router (venue-fiscal-profile:manage, OWNER-only).
router.use('/venues/:venueId/fiscal-profile', authenticateTokenMiddleware, fiscalProfileRoutes)
// Configuración explícita y operación de vales/básculas. El servicio aplica
// entitlement al ACTIVAR; consultar permite mostrar por qué está deshabilitado.
router.use('/venues/:venueId/area-tickets', authenticateTokenMiddleware, areaTicketRoutes)
// Ruta de cobro externa de UN área (§caja externa fase 1) — vive fuera del mount de
// arriba a propósito: es el switch canónico que cambia dónde entra el dinero de esa
// área (otro POS cobra en su propia caja), no una preferencia más de "vales por área".
router.patch(
  '/venues/:venueId/fulfillment-areas/:areaId/settlement-route',
  authenticateTokenMiddleware,
  checkPermission('area-tickets:configure'),
  validateRequest(updateAreaSettlementRouteSchema),
  areaTicketController.updateAreaSettlementRoute,
)

// Class Sessions (group classes / workshops) — part of the reservations/appointments product
// (uses reservations:* permissions; attendees ARE reservations), so it shares the RESERVATIONS gate.
router.use('/venues/:venueId/class-sessions', authenticateTokenMiddleware, checkFeatureAccess('RESERVATIONS'), classSessionRoutes)
router.use('/venues/:venueId/staff-pay', authenticateTokenMiddleware, staffPayRoutes)
// RH fase 1a: puestos, asignaciones y «cómo se le paga hoy» (permisos teams:*, gratis; marca blanca ⇒ 403 dentro).
router.use('/venues/:venueId/rh', authenticateTokenMiddleware, rhRoutes)

// Conector de pases (TotalPass/Wellhub): conectar, ligar clases, lugares, check-ins. Gate AGGREGATOR_PASSES (Pro) y
// permisos dentro del sub-router (permiso antes que plan).
router.use('/venues/:venueId/pass-integrations', authenticateTokenMiddleware, passIntegrationsRoutes)

// Conector Shopify (spec 2026-10-07): permiso antes que plan dentro del sub-router; el resumen, las listas, la vista
// previa y desconectar sólo piden permiso (apagado se ve y se explica).
router.use('/venues/:venueId/shopify', authenticateTokenMiddleware, shopifyRoutes)

// Google Calendar Sync — venue-scoped status / ops endpoints (Phase 3)
router.use('/venues/:venueId/google-calendar', authenticateTokenMiddleware, googleCalendarStatusRoutes)

// Credit Packs / Bundles (multi-product packages with credits)
router.use('/venues/:venueId/credit-packs', authenticateTokenMiddleware, creditPackRoutes)
// El paquete vendido en la tienda, en su folio: su estado y la puerta que lo devuelve (hz:433063d4:D18)
router.use('/venues/:venueId/orders/:orderId/credit-packs', authenticateTokenMiddleware, creditPackFolioRoutes)

// Tarjetas de regalo (fase 1a): ajustes, lista, detalle con su libreta, acciones de gerente, cancelar una venta, reportes
// para el contador y exportación de saldos vivos. Permisos `giftCards:*` dentro del sub-router; el plan sólo al prender (R9).
router.use('/venues/:venueId/gift-cards', authenticateTokenMiddleware, giftCardsRoutes)

// Encargos (trabajo a la medida): escondida mientras `seOfrecenEncargos()` diga que no; permisos `work-orders:*` dentro del sub-router.
router.use('/venues/:venueId/work-orders', authenticateTokenMiddleware, workOrdersRoutes)

// @temporary - Serialized Inventory Demo routes (delete after final implementation)
// For PlayTelecom SIM sales visualization demo
router.use('/venues/:venueId/serialized-inventory', authenticateTokenMiddleware, serializedInventoryRoutes)

// Command Center routes for PlayTelecom/White-Label dashboard
// Provides real-time KPIs, activity feeds, and operational insights
router.use('/venues/:venueId/command-center', commandCenterRoutes)

// Promoters Audit routes for PlayTelecom/White-Label dashboard
// Provides promoter tracking, attendance, sales stats, and deposit management
router.use('/venues/:venueId/promoters', promotersRoutes)

// Terminal Location routes for PlayTelecom/White-Label dashboard
// Provides the supervisor "where are my terminals right now" read model
router.use('/venues/:venueId/supervisor', terminalLocationRoutes)

// Stock Dashboard routes for PlayTelecom/White-Label dashboard
// Provides stock metrics, charts, alerts, and bulk upload
router.use('/venues/:venueId/stock', stockDashboardRoutes)

// Item Category routes for serialized inventory management
// CRUD for categories + bulk upload items
router.use('/venues/:venueId/item-categories', itemCategoryRoutes)

// Org-level Item Category routes
// CRUD for organization-wide categories (shared across all venues)
router.use('/venues/:venueId/org-item-categories', orgItemCategoryRoutes)

// Organization Dashboard routes for PlayTelecom/White-Label dashboard
// Provides organization-level aggregate metrics and vision global
// Corporate catalog owns this literal segment; mount it before the generic
// organization dashboard router so no future `/:orgId/:resource` can swallow it.
router.use('/venues/:venueId/master-catalog', masterCatalogVenueRoutes)
router.use('/organizations/:orgId/master-catalog', masterCatalogRoutes)
// Antes que `/organizations`: su `/organizations/:orgId/panel` no debe caer en una ruta de comodín.
router.use(panelDeNegociosRoutes)
router.use('/organizations', organizationDashboardRoutes)
router.use(serviceCourseRoutes)

// Organization Config routes — org-level goals, attendance, TPV defaults, categories
// Receives orgId directly (no venue->org lookup hack)
router.use('/organizations/:orgId', organizationConfigRoutes)

// Organization Stock Control — white-label SIM inventory dashboard at org level
router.use('/organizations/:orgId', organizationStockControlRoutes)

// Cash Out (PlayTelecom) org-level config + org-wide withdrawals/report aggregation
router.use('/organizations/:orgId/cash-out', cashOutOrgRoutes)

// SIM custody chain-of-custody endpoints (plan §1.4)
router.use('/organizations/:orgId', simCustodyDashboardRoutes)

// SIM registration-request approval endpoints (approve/reject/list/count)
router.use('/organizations/:orgId', simRegistrationDashboardRoutes)

// Org-scoped sale verification (back-office Walmart documentation approval flow)
router.use('/organizations/:orgId/sale-verifications', saleVerificationOrgDashboardRoutes)

// Stores Analysis routes for PlayTelecom/White-Label dashboard
// Venue-level routes that fetch organization data with white-label access control
router.use('/venues/:venueId/stores-analysis', storesAnalysisRoutes)

// Per-staff, per-venue onboarding UX state (tour banners, checklists, welcome-tour flags)
router.use('/venues/:venueId', staffOnboardingRoutes)

// Reports routes (ADMIN and OWNER)
router.use('/reports', authenticateTokenMiddleware, reportsRoutes)
// Exportes en segundo plano (cobros y ventas detalladas): pedir, estado, descarga, lista y reintento.
router.use('/venues/:venueId/exports', authenticateTokenMiddleware, exportsRoutes)

// Commission routes (OWNER/ADMIN for config, STAFF for view own)
router.use('/commissions', authenticateTokenMiddleware, commissionRoutes)

// Cash Out (PlayTelecom) — config layer; service gates by SERIALIZED_INVENTORY (on wherever serialized inventory is)
router.use('/cash-out', authenticateTokenMiddleware, cashOutRoutes)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpvs:
 *   get:
 *     tags: [Terminals]
 *     summary: List all terminals (TPVs) for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: page, in: query, schema: { type: integer, default: 1 } }
 *       - { name: pageSize, in: query, schema: { type: integer, default: 10 } }
 *       - { name: status, in: query, schema: { type: string, enum: [ACTIVE, INACTIVE] } }
 *       - { name: type, in: query, schema: { type: string, enum: [TPV_ANDROID, TPV_IOS, PRINTER_RECEIPT, PRINTER_KITCHEN, KDS]  } }
 *     responses:
 *       200:
 *         description: A paginated list of terminals.
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Terminal'
 *                 meta:
 *                   type: object
 *                   properties:
 *                     total:
 *                       type: integer
 *                     page:
 *                       type: integer
 *                     pageSize:
 *                       type: integer
 *                     pageCount:
 *                       type: integer
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get('/venues/:venueId/tpvs', authenticateTokenMiddleware, checkPermission('tpv:read'), tpvController.getTerminals)

// Menú del aparato («Qué muestra cada aparato»). Las dos GET son estáticas y van ANTES de cualquier `tpvs/:algo`; sin candado
// de plan (la página enseña el candado), sólo `tpv:read`.
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpvs/menus:
 *   get:
 *     tags: [Terminals]
 *     summary: Qué muestra cada aparato POS (sus menús y lo que ve su cuadrícula)
 *     description: |
 *       Aparatos POS_* no retirados, por nombre, con los menús elegidos (`[]` = «Todos los menús») y lo que ve su cuadrícula
 *       (`sees`); `everything` es lo que ve «Todos». `pageSize` se topa en 100.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: venueId, required: true, schema: { type: string } }
 *       - { in: query, name: page, schema: { type: integer, minimum: 1, default: 1 } }
 *       - { in: query, name: pageSize, schema: { type: integer, minimum: 1, maximum: 100, default: 50 } }
 *     responses:
 *       200: { description: '{ everything, terminals, total, page, pageSize }' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/tpvs/menus',
  authenticateTokenMiddleware,
  checkPermission('tpv:read'),
  validateRequest(ListDeviceMenusSchema),
  deviceMenusController.listDeviceMenusHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpvs/menus/options:
 *   get:
 *     tags: [Terminals]
 *     summary: Menús que se pueden elegir para un aparato (encendidos y «Aparatos»), en el orden de Mesas
 *     description: No usa GET /menus (pide menu:read y baja el catálogo completo). `search` por nombre, sin importar mayúsculas.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: venueId, required: true, schema: { type: string } }
 *       - { in: query, name: search, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: page, schema: { type: integer, minimum: 1, default: 1 } }
 *       - { in: query, name: pageSize, schema: { type: integer, minimum: 1, maximum: 100, default: 100 } }
 *     responses:
 *       200: { description: '{ menus: [{ id, name, appliesToOnline, categoryCount }], total, page, pageSize }' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/tpvs/menus/options',
  authenticateTokenMiddleware,
  checkPermission('tpv:read'),
  validateRequest(ListDeviceMenuOptionsSchema),
  deviceMenusController.listDeviceMenuOptionsHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpvs/{deviceId}/sessions:
 *   delete:
 *     tags: [Dashboard - Terminals]
 *     summary: Sacar un aparato — cierra las sesiones abiertas en él
 *     description: |
 *       Cierra TODAS las sesiones vivas de ese aparato en ese negocio. El caso real es una tablet
 *       perdida o robada: quien la tenga deja de poder operar al instante.
 *
 *       No es lo mismo que «cerrar sesión en todos mis dispositivos», que es por PERSONA y la
 *       sacaría también de su propio teléfono. Aquí se cierra por APARATO.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: deviceId
 *         required: true
 *         schema: { type: string }
 *         description: El `deviceUid` del aparato (el mismo del registro de aparatos).
 *     responses:
 *       200: { description: Sesiones cerradas; devuelve cuántas }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.delete(
  '/venues/:venueId/tpvs/:deviceId/sessions',
  authenticateTokenMiddleware,
  // Mismo permiso que ya gobierna administrar terminales: sacar un aparato es gestionarlo, y
  // crear un permiso nuevo para esto obligaría a repartirlo en cinco sitios para que fuera
  // otorgable — coste sin ganancia, porque quien administra terminales es justo quien debe poder.
  checkPermission('tpv:update'),
  tpvController.revokeDeviceSessions,
)

// Create TPV (terminal)
router.post('/venues/:venueId/tpvs', authenticateTokenMiddleware, checkPermission('tpv:create'), tpvController.createTpv)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}:
 *   get:
 *     tags: [TPV Management]
 *     summary: Get a specific terminal (TPV) by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID
 *       - name: tpvId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The TPV ID
 *     responses:
 *       200:
 *         description: Terminal retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Terminal'
 *       404:
 *         description: Terminal not found
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 */
router.get('/venues/:venueId/tpv/:tpvId', authenticateTokenMiddleware, checkPermission('tpv:read'), tpvController.getTpvById)

// Intención tipada para invertir la pantalla física de un POS Android. El permiso
// autoriza al actor; el controlador valida por separado el soporte técnico observado.
router.post(
  '/venues/:venueId/terminals/:terminalId/display-mode-request',
  authenticateTokenMiddleware,
  checkPermission('tpv:update'),
  validateRequest(createDisplayModeRequestSchema),
  displayModeRequestController.createRequest,
)

router.delete(
  '/venues/:venueId/terminals/:terminalId/display-mode-request/:requestId',
  authenticateTokenMiddleware,
  checkPermission('tpv:update'),
  validateRequest(cancelDisplayModeRequestSchema),
  displayModeRequestController.cancelRequest,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}:
 *   put:
 *     tags: [TPV Management]
 *     summary: Update a specific terminal (TPV)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID
 *       - name: tpvId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The TPV ID
 *     description: |
 *       Sólo se escriben los campos listados. Cualquier otra llave del cuerpo (por ejemplo `venueId`,
 *       `assignedMerchantIds` o `deviceUid`) se ignora y queda registrada en el log: mover una terminal
 *       de negocio o asignarle comercios se hace desde la consola de superadmin.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *                 description: Nombre de la terminal
 *               serialNumber:
 *                 type: string
 *                 description: Serie del aparato. Si cambia, se normaliza igual que al crear la terminal
 *               type:
 *                 type: string
 *                 enum: [TPV_ANDROID, TPV_IOS, PRINTER_RECEIPT, PRINTER_KITCHEN, KDS, POS_ANDROID, POS_IOS, POS_DESKTOP]
 *                 description: Tipo de terminal. Vacío = sin cambio
 *               status:
 *                 type: string
 *                 enum: [PENDING_ACTIVATION, ACTIVE, INACTIVE, MAINTENANCE, RETIRED]
 *                 description: Estado de la terminal. Vacío = sin cambio
 *               brand:
 *                 type: string
 *                 description: Marca del aparato (se normaliza, p. ej. «nexgo» → «NEXGO»)
 *               model:
 *                 type: string
 *                 description: Modelo del aparato
 *               config:
 *                 oneOf:
 *                   - type: object
 *                   - type: string
 *                 description: Configuración JSON (objeto o texto JSON). Vacío = sin cambio
 *               customerDisplayInverted:
 *                 type: boolean
 *                 description: Compatibilidad con clientes viejos (mostrador invertido)
 *     responses:
 *       200:
 *         description: Terminal updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Terminal'
 *       404:
 *         description: Terminal not found
 *       400:
 *         description: Invalid request data
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 */
router.put(
  '/venues/:venueId/tpv/:tpvId',
  authenticateTokenMiddleware,
  checkPermission('tpv:update'),
  validateRequest(updateTpvSchema),
  tpvController.updateTpv,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}/caja:
 *   put:
 *     tags: [Terminals]
 *     summary: Elegir la caja de un aparato (varias cajas). Aplica desde el siguiente cobro; lo ya cobrado no se mueve.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: venueId, required: true, schema: { type: string } }
 *       - { in: path, name: tpvId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [id]
 *             properties:
 *               id: { type: string, nullable: true, description: 'null = «Caja principal»' }
 *               ninguna: { type: boolean, description: '«Ninguna»: el aparato no maneja efectivo (nunca en una TPV)' }
 *     responses:
 *       200: { description: '{ caja: { id, nombre, ninguna, efectiva }, cambio, efectivoHoyEnLaAnterior: { cents, cajaNombre } | null }' }
 *       400: { description: 'APP_VIEJA_PARA_OTRA_CAJA · CAJA_NINGUNA_NO_EN_TPV · CAJA_DE_OTRA_SUCURSAL · CAJA_ARCHIVADA' }
 *       403: { description: 'Sin cash-registers:manage («Administrar cajas»)' }
 *       409: { description: 'TERMINAL_MOVED: el aparato ya no es de esta sucursal' }
 */
router.put(
  '/venues/:venueId/tpv/:tpvId/caja',
  authenticateTokenMiddleware,
  checkPermission('cash-registers:manage'),
  validateRequest(setCajaDelAparatoSchema),
  tpvController.setCajaDelAparatoHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}/menus:
 *   put:
 *     tags: [Terminals]
 *     summary: Elegir qué menús muestra un aparato POS (`[]` = «Todos los menús»)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: venueId, required: true, schema: { type: string } }
 *       - { in: path, name: tpvId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [menuIds]
 *             properties:
 *               menuIds: { type: array, maxItems: 50, items: { type: string } }
 *     responses:
 *       200: { description: 'La fila del aparato (misma forma que terminals[i] de GET tpvs/menus)' }
 *       400: { description: 'MENU_NO_DISPONIBLE: «Ese menú no existe, está apagado o no es para aparatos.»' }
 *       403: { description: 'Sin tpv:update o sin el plan Pro (DEVICE_MENUS)' }
 *       404: { description: 'TERMINAL_NOT_FOUND: no es del negocio o no es un aparato POS' }
 */
router.put(
  '/venues/:venueId/tpv/:tpvId/menus',
  authenticateTokenMiddleware,
  checkPermission('tpv:update'),
  checkFeatureAccess('DEVICE_MENUS'),
  validateRequest(SetTerminalMenusSchema),
  deviceMenusController.setTerminalMenusHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}:
 *   delete:
 *     tags: [TPV (Terminals)]
 *     summary: Delete a terminal (only if not activated)
 *     description: |
 *       Deletes a terminal from the venue.
 *
 *       **IMPORTANT: Security Restrictions**
 *       - Can ONLY delete terminals that have NOT been activated
 *       - Activated terminals must be marked as RETIRED instead
 *       - This prevents accidental deletion of terminals with historical data
 *
 *       **Use Cases:**
 *       - Remove test/demo terminals before production
 *       - Delete incorrectly created terminals
 *       - Clean up terminals that were never deployed
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *       - in: path
 *         name: tpvId
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal ID to delete
 *     responses:
 *       200:
 *         description: Terminal deleted successfully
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
 *                   example: "Terminal eliminada exitosamente"
 *       400:
 *         description: Cannot delete activated terminal
 *       404:
 *         description: Terminal not found
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 */
router.delete('/venues/:venueId/tpv/:tpvId', authenticateTokenMiddleware, checkPermission('tpv:delete'), tpvController.deleteTpv)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}/deactivate:
 *   patch:
 *     tags: [TPV]
 *     summary: Deactivate terminal (SUPERADMIN only)
 *     description: |
 *       Clears the activatedAt field to deactivate a terminal.
 *       This allows generating a new activation code for the terminal.
 *
 *       **SUPERADMIN ONLY**: Only users with SUPERADMIN role can deactivate terminals.
 *
 *       **Use Cases:**
 *       - Terminal needs to be reassigned to a different device
 *       - Terminal activation was done incorrectly
 *       - Device was lost/stolen and needs reactivation with new device
 *
 *       **Note:** This does NOT delete the terminal or its historical data.
 *       After deactivation, a new activation code can be generated.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *       - in: path
 *         name: tpvId
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal ID to deactivate
 *     responses:
 *       200:
 *         description: Terminal deactivated successfully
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
 *                   example: "Terminal desactivada exitosamente"
 *                 data:
 *                   type: object
 *                   description: Updated terminal object with activatedAt set to null
 *       400:
 *         description: Terminal is not activated
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden - OWNER or SUPERADMIN role required
 *       404:
 *         description: Terminal not found
 */
router.patch(
  '/venues/:venueId/tpv/:tpvId/deactivate',
  authenticateTokenMiddleware,
  authorizeRole([StaffRole.SUPERADMIN]),
  tpvController.deactivateTpv,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{terminalId}/activation-code:
 *   post:
 *     tags: [TPV Activation]
 *     summary: Generate activation code for terminal
 *     description: |
 *       Generates a 6-character alphanumeric activation code for terminal activation.
 *       Similar to Square POS device activation flow.
 *
 *       **Process:**
 *       1. Admin clicks "Generate Code" for a terminal in dashboard
 *       2. System returns the current code while it still works, or a new secure 6-char one (e.g., A3F9K2)
 *       3. Code is good for at least 7 days
 *       4. Admin shares code with staff
 *       5. Staff enters code in Android app to activate terminal
 *
 *       **Security:**
 *       - Requires 'tpv:update' permission
 *       - Codes expire (7 days; 30 for terminals bought online)
 *       - Single-use codes (cleared after activation)
 *       - Cannot generate code for an already activated or a retired terminal
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *         description: Venue ID
 *       - in: path
 *         name: terminalId
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal ID
 *     responses:
 *       200:
 *         description: Activation code generated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 activationCode:
 *                   type: string
 *                   description: 6-character activation code
 *                   example: "A3F9K2"
 *                 expiresAt:
 *                   type: string
 *                   format: date-time
 *                   description: Code expiration timestamp
 *                 expiresIn:
 *                   type: number
 *                   description: Seconds until expiration (604800 = 7 days)
 *                 terminalId:
 *                   type: string
 *                   format: cuid
 *                 serialNumber:
 *                   type: string
 *                   description: Terminal serial number
 *                 venueName:
 *                   type: string
 *                   description: Venue name
 *       400:
 *         description: Bad request (terminal already activated or retired)
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden (missing tpv:update permission)
 *       404:
 *         description: Terminal not found
 */
router.post(
  '/venues/:venueId/tpv/:terminalId/activation-code',
  authenticateTokenMiddleware,
  checkPermission('tpv:update'),
  validateRequest(generateActivationCodeSchema),
  tpvController.generateActivationCode,
)

/**
 * @openapi
 * /api/v1/dashboard/tpv/{tpvId}/settings:
 *   get:
 *     tags: [TPV Settings]
 *     summary: Get TPV settings for a specific terminal
 *     description: |
 *       Retrieves the configuration settings for a terminal's payment flow screens.
 *       Each terminal can have its own configuration (e.g., one terminal with tips, another without).
 *
 *       Returns default settings if none have been customized.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: tpvId
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal ID
 *     responses:
 *       200:
 *         description: Settings retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 showReviewScreen:
 *                   type: boolean
 *                 showTipScreen:
 *                   type: boolean
 *                 showReceiptScreen:
 *                   type: boolean
 *                 defaultTipPercentage:
 *                   type: number
 *                   nullable: true
 *                 tipSuggestions:
 *                   type: array
 *                   items:
 *                     type: number
 *                 requirePinLogin:
 *                   type: boolean
 *       403:
 *         description: Forbidden (missing tpv-settings:read permission)
 *       404:
 *         description: Terminal not found
 */
// 🔴 `bindTpvSettingsTarget` va ANTES de `checkPermission`: amarra la terminal a su venue real
// para que el permiso no se evalúe en el venue del header (IDOR cerrado el 2026-09-16).
router.get(
  '/tpv/:tpvId/settings',
  authenticateTokenMiddleware,
  bindTpvSettingsTarget,
  checkPermission('tpv-settings:read'),
  tpvController.getTpvSettings,
)

/**
 * @openapi
 * /api/v1/dashboard/tpv/{tpvId}/settings:
 *   put:
 *     tags: [TPV Settings]
 *     summary: Update TPV settings for a specific terminal
 *     description: |
 *       Updates the configuration settings for a terminal's payment flow screens.
 *       Performs partial update - only provided fields are updated.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: tpvId
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               showReviewScreen:
 *                 type: boolean
 *               showTipScreen:
 *                 type: boolean
 *               showReceiptScreen:
 *                 type: boolean
 *               defaultTipPercentage:
 *                 type: number
 *                 nullable: true
 *               tipSuggestions:
 *                 type: array
 *                 description: Porcentajes de propina que ofrece el POS (1 a 100, enteros, sin repetir, de 1 a 6)
 *                 minItems: 1
 *                 maxItems: 6
 *                 uniqueItems: true
 *                 items:
 *                   type: integer
 *                   minimum: 1
 *                   maximum: 100
 *               requirePinLogin:
 *                 type: boolean
 *               screenLockEnabled:
 *                 type: boolean
 *                 description: Bloqueo de pantalla con PIN (sólo POS_ANDROID y POS_DESKTOP). Sólo dueño, administrador o superadmin (403 si no)
 *               screenLockMinutes:
 *                 type: integer
 *                 enum: [1, 2, 5, 10]
 *     responses:
 *       200:
 *         description: Settings updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 showReviewScreen:
 *                   type: boolean
 *                 showTipScreen:
 *                   type: boolean
 *                 showReceiptScreen:
 *                   type: boolean
 *                 defaultTipPercentage:
 *                   type: number
 *                   nullable: true
 *                 tipSuggestions:
 *                   type: array
 *                   items:
 *                     type: number
 *                 requirePinLogin:
 *                   type: boolean
 *       400:
 *         description: tipSuggestions con forma inválida (más de 6, vacía, repetidos, fuera de 1-100 o no enteros); no se escribe nada
 *       403:
 *         description: Forbidden (missing tpv-settings:update permission)
 *       404:
 *         description: Terminal not found
 */
router.put(
  '/tpv/:tpvId/settings',
  authenticateTokenMiddleware,
  bindTpvSettingsTarget,
  checkPermission('tpv-settings:update'),
  // F0-B (Task 12): el tope de 6 propinas del POS, DESPUÉS del permiso.
  validateRequest(updateTerminalTpvSettingsSchema),
  tpvController.updateTpvSettings,
)

// ---------------------------------------------------------------------------
// TPV Shop — TerminalOrder endpoints (Plan 1 · Tasks 9 + 10)
// 🔴 checkPermission valida que :venueId sea tuyo (D1, 31-oct): sin él, cualquier staff de cualquier
// negocio leía y creaba pedidos ajenos. Mismos permisos que el dashboard: la pantalla de Aparatos pide
// `tpv:read` y el botón de comprar `tpv:create`; subir el comprobante es parte de comprar.
// ---------------------------------------------------------------------------
router.post(
  '/venues/:venueId/tpv-orders',
  authenticateTokenMiddleware,
  checkPermission('tpv:create'),
  validateRequest(createTerminalOrderSchema),
  terminalOrderController.createOrderHandler,
)
router.get(
  '/venues/:venueId/tpv-orders',
  authenticateTokenMiddleware,
  checkPermission('tpv:read'),
  terminalOrderController.listOrdersHandler,
)
router.get(
  '/venues/:venueId/tpv-orders/:id',
  authenticateTokenMiddleware,
  checkPermission('tpv:read'),
  terminalOrderController.getOrderHandler,
)

// SPEI proof upload (Plan 2 · Task 8) — multipart, field name `proof`.
// Reuses the existing `documentUpload` multer instance (memoryStorage, 10MB,
// PDF/JPG/PNG) defined above. The permission runs BEFORE multer so a stranger
// never gets a 10MB body buffered.
router.post(
  '/venues/:venueId/tpv-orders/:id/upload-proof',
  authenticateTokenMiddleware,
  checkPermission('tpv:create'),
  preserveContext(documentUpload.single('proof')),
  terminalOrderController.uploadProofHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/tpv/{tpvId}/reset-to-defaults:
 *   post:
 *     tags: [TPV Settings]
 *     summary: Reset terminal settings to organization defaults
 *     description: Clears per-terminal overrides and recomputes settings from org defaults.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: tpvId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Settings reset to org defaults
 *       403:
 *         description: Forbidden (missing tpv-settings:update permission)
 *       404:
 *         description: Terminal not found
 */
router.post(
  '/tpv/:tpvId/reset-to-defaults',
  authenticateTokenMiddleware,
  bindTpvSettingsTarget,
  checkPermission('tpv-settings:update'),
  tpvController.resetTpvToDefaults,
)

/**
 * @openapi
 * /api/v1/dashboard/tpv/{tpvId}/merchants:
 *   get:
 *     tags: [TPV Settings]
 *     summary: Get merchants assigned to a terminal
 *     description: |
 *       Returns the list of merchant accounts assigned to this terminal.
 *       Used for kiosk default merchant selection in Dashboard settings.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: tpvId
 *         required: true
 *         schema:
 *           type: string
 *         description: Terminal ID
 *     responses:
 *       200:
 *         description: List of assigned merchants
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       displayName:
 *                         type: string
 *                       active:
 *                         type: boolean
 *       401:
 *         description: Unauthorized (missing or invalid token)
 *       403:
 *         description: Forbidden (missing tpv-settings:read permission)
 *       404:
 *         description: Terminal not found
 */
router.get(
  '/tpv/:tpvId/merchants',
  authenticateTokenMiddleware,
  bindTpvSettingsTarget,
  checkPermission('tpv-settings:read'),
  tpvController.getTerminalMerchants,
)

// Heartbeat endpoint moved to tpv.routes.ts (unauthenticated endpoint for terminal health monitoring)

/**
 * @openapi
 * /api/v1/dashboard/tpv/{terminalId}/command:
 *   post:
 *     tags: [TPV Commands]
 *     summary: Send command to TPV terminal
 *     description: Send remote commands to TPV terminals for maintenance, updates, or control
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: terminalId
 *         required: true
 *         schema:
 *           type: string
 *         description: The ID or serial number of the terminal
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               command:
 *                 type: string
 *                 enum: [SHUTDOWN, RESTART, MAINTENANCE_MODE, UPDATE_STATUS]
 *                 description: Command to send to terminal
 *               payload:
 *                 type: object
 *                 description: Optional command payload
 *             required:
 *               - command
 *     responses:
 *       200:
 *         description: Command sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 timestamp:
 *                   type: string
 *       400:
 *         description: Invalid command data
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Insufficient permissions
 *       404:
 *         description: Terminal not found or offline
 */
// 🔴 `tpv:command` abre los comandos del piso (bloquear, reiniciar…); borrar de fábrica exige además
// `tpv-factory-reset:execute` (dueño). Fijado en tests/unit/routes/tpv-factory-reset.soloElDueno.routes.test.ts.
router.post(
  '/tpv/:terminalId/command',
  authenticateTokenMiddleware,
  bindTpvCommandTarget,
  // Cada tipo pide su casilla («Bloquear», «Reiniciar»…) o, si no tiene, «Enviar comandos remotos» (hz:30cef9bc:D2).
  checkPermisoDelComando(req => req.body?.command),
  soloElDuenoBorraDeFabrica(req => req.body?.command),
  tpvController.sendTpvCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpvs/health:
 *   get:
 *     tags: [TPV Health]
 *     summary: Get health summary for all terminals in venue
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID
 *     responses:
 *       200:
 *         description: Health summary retrieved successfully
 *       403:
 *         description: Forbidden
 */
router.get('/venues/:venueId/tpvs/health', authenticateTokenMiddleware, checkPermission('tpv:read'), tpvController.getVenueTerminalHealth)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}/health:
 *   get:
 *     tags: [TPV Health]
 *     summary: Get detailed health info for specific terminal
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID
 *       - name: tpvId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The terminal ID
 *     responses:
 *       200:
 *         description: Terminal health retrieved successfully
 *       404:
 *         description: Terminal not found
 *       403:
 *         description: Forbidden
 */
router.get('/venues/:venueId/tpv/:tpvId/health', authenticateTokenMiddleware, checkPermission('tpv:read'), tpvController.getTerminalHealth)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv/{tpvId}/command:
 *   post:
 *     tags: [TPV Health]
 *     summary: Send command to TPV terminal
 *     description: Send control commands to TPV terminals (SUPERADMIN, ADMIN, OWNER only)
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID
 *       - name: tpvId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The terminal ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               command:
 *                 type: object
 *                 properties:
 *                   type:
 *                     type: string
 *                     enum: [SHUTDOWN, RESTART, MAINTENANCE_MODE, UPDATE_STATUS]
 *                   payload:
 *                     type: object
 *                     description: Optional command payload
 *     responses:
 *       200:
 *         description: Command sent successfully
 *       403:
 *         description: Forbidden - insufficient permissions
 *       404:
 *         description: Terminal not found or offline
 */
router.post(
  '/venues/:venueId/tpv/:terminalId/command',
  authenticateTokenMiddleware,
  bindTpvCommandTarget,
  // Cada tipo pide su casilla («Bloquear», «Reiniciar»…) o, si no tiene, «Enviar comandos remotos» (hz:30cef9bc:D2).
  checkPermisoDelComando(req => req.body?.command),
  soloElDuenoBorraDeFabrica(req => req.body?.command),
  tpvController.sendTpvCommand,
)

// =====================================================
// TPV COMMAND QUEUE ROUTES (Enterprise Remote Command System)
// =====================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands:
 *   post:
 *     tags: [TPV Remote Commands]
 *     summary: Send a remote command to a TPV terminal
 *     description: |
 *       Queue a command for delivery to a TPV terminal.
 *       Commands are queued if terminal is offline and delivered when it reconnects.
 *       High-risk commands (REMOTE_WIPE, FACTORY_RESET, LOCK) require PIN confirmation.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *         description: The venue ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - terminalId
 *               - commandType
 *             properties:
 *               terminalId:
 *                 type: string
 *                 description: Target terminal ID
 *               commandType:
 *                 type: string
 *                 enum: [RESTART, SHUTDOWN, LOCK, UNLOCK, REMOTE_WIPE, FACTORY_RESET, SYNC_MENU, UPDATE_CONFIG, CLEAR_CACHE, REFRESH_AUTH, PRINT_TEST, SCREENSHOT, LOG_UPLOAD, FORCE_UPDATE, ENTER_MAINTENANCE, EXIT_MAINTENANCE, SET_BRIGHTNESS, MUTE_AUDIO]
 *               priority:
 *                 type: string
 *                 enum: [LOW, NORMAL, HIGH, CRITICAL]
 *                 default: NORMAL
 *               payload:
 *                 type: object
 *                 description: Command-specific payload
 *               confirmationPin:
 *                 type: string
 *                 description: 4-digit PIN for high-risk commands
 *               scheduledFor:
 *                 type: string
 *                 format: date-time
 *                 description: Schedule command for future execution
 *     responses:
 *       201:
 *         description: Command queued successfully
 *       400:
 *         description: Invalid command data or PIN required
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Insufficient permissions
 */
router.post(
  '/venues/:venueId/tpv-commands',
  authenticateTokenMiddleware,
  checkPermission('tpv-commands:write'),
  validateRequest(sendCommandSchema),
  // El `confirmationPin` que exige el esquema para FACTORY_RESET no se valida contra nada: el candado es este permiso.
  soloElDuenoBorraDeFabrica(req => req.body?.commandType),
  exigirPermisoDelTipoDeComandoMw(req => [req.body?.commandType], ['tpv-commands:write']),
  tpvCommandController.sendCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands:
 *   get:
 *     tags: [TPV Remote Commands]
 *     summary: List commands for venue terminals
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: terminalId
 *         in: query
 *         schema:
 *           type: string
 *         description: Filter by terminal ID
 *       - name: status
 *         in: query
 *         schema:
 *           type: string
 *           enum: [PENDING, QUEUED, SENT, RECEIVED, EXECUTING, COMPLETED, FAILED, CANCELLED, EXPIRED]
 *       - name: commandType
 *         in: query
 *         schema:
 *           type: string
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *           default: 1
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *           default: 20
 *     responses:
 *       200:
 *         description: Commands retrieved successfully
 */
// 🔴 Las 3 lecturas del registro (esta, /history y /:commandId) piden `tpv:command`, lo que abre el panel «Comandos remotos»
// en el dashboard (TpvId.tsx). `tpv-commands:read` sólo lo tiene SUPERADMIN: dejaba al OWNER con 403 y el historial girando.
// Candado fijado en tests/unit/routes/tpvCommands.routes.permissions.test.ts.
router.get(
  '/venues/:venueId/tpv-commands',
  authenticateTokenMiddleware,
  checkPermission('tpv:command'),
  validateRequest(commandsQuerySchema),
  tpvCommandController.getCommands as any,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/bulk:
 *   post:
 *     tags: [TPV Remote Commands]
 *     summary: Send bulk command to multiple terminals
 *     description: Execute the same command across multiple terminals simultaneously
 *     security:
 *       - bearerAuth: []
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
 *               - terminalIds
 *               - commandType
 *             properties:
 *               terminalIds:
 *                 type: array
 *                 items:
 *                   type: string
 *                 maxItems: 50
 *               commandType:
 *                 type: string
 *               payload:
 *                 type: object
 *               confirmationPin:
 *                 type: string
 *     responses:
 *       201:
 *         description: Bulk operation created successfully
 *       400:
 *         description: Invalid request (FACTORY_RESET not allowed in bulk)
 */
// Comandos masivos, programados y geovallas (estas rutas, las de /scheduled y las de /geofence) piden el nombre de su casilla
// (`tpv:command:bulk|schedule|geofence`), no `tpv-commands:*`, que ningún conjunto puede guardar (hz:58b9ff48:D1). Y también
// `tpv:command` («Enviar comandos remotos»): en lote, programado o por geovalla nunca se manda más que con un comando suelto.
const sinPermisoDe = (casilla: string) => `Para esto necesitas «${casilla}» y «Enviar comandos remotos». Pídeselo a tu administrador.`
const SIN_PERMISO_COMANDOS_MASIVOS = sinPermisoDe('Enviar comandos masivos')
const SIN_PERMISO_COMANDOS_PROGRAMADOS = sinPermisoDe('Programar comandos')
const SIN_PERMISO_GEOVALLAS = sinPermisoDe('Gestionar geovallas')
router.post(
  '/venues/:venueId/tpv-commands/bulk',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:bulk', 'tpv:command'], SIN_PERMISO_COMANDOS_MASIVOS),
  validateRequest(bulkCommandSchema),
  // En lote, cada tipo pide además su casilla («Bloquear», «Reiniciar»…) y lo de Avoqado sigue siendo de Avoqado (hz:30cef9bc:D2).
  exigirPermisoDelTipoDeComandoMw(req => [req.body?.commandType], ['tpv:command:bulk', 'tpv:command']),
  tpvCommandController.sendBulkCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/bulk-operations:
 *   get:
 *     tags: [TPV Remote Commands]
 *     summary: List bulk command operations
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: status
 *         in: query
 *         schema:
 *           type: string
 *           enum: [PENDING, IN_PROGRESS, COMPLETED, PARTIALLY_COMPLETED, FAILED, CANCELLED]
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Bulk operations retrieved successfully
 */
router.get(
  '/venues/:venueId/tpv-commands/bulk-operations',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:bulk', 'tpv:command'], SIN_PERMISO_COMANDOS_MASIVOS),
  validateRequest(bulkOperationsQuerySchema),
  tpvCommandController.getBulkOperations as any,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/bulk-operations/{operationId}:
 *   get:
 *     tags: [TPV Remote Commands]
 *     summary: Get bulk operation details
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: operationId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Bulk operation details
 *       404:
 *         description: Operation not found
 */
router.get(
  '/venues/:venueId/tpv-commands/bulk-operations/:operationId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:bulk', 'tpv:command'], SIN_PERMISO_COMANDOS_MASIVOS),
  tpvCommandController.getBulkOperationStatus,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/history:
 *   get:
 *     tags: [TPV Remote Commands]
 *     summary: Get command execution history
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: terminalId
 *         in: query
 *         schema:
 *           type: string
 *       - name: fromDate
 *         in: query
 *         schema:
 *           type: string
 *           format: date-time
 *       - name: toDate
 *         in: query
 *         schema:
 *           type: string
 *           format: date-time
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Command history retrieved successfully
 */
router.get(
  '/venues/:venueId/tpv-commands/history',
  authenticateTokenMiddleware,
  checkPermission('tpv:command'), // ídem la lectura de la lista: mismo permiso que el panel
  validateRequest(commandHistoryQuerySchema),
  tpvCommandController.getCommandHistory as any,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/{commandId}/cancel:
 *   post:
 *     tags: [TPV Remote Commands]
 *     summary: Cancel a pending or queued command
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: commandId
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
 *                 description: Optional cancellation reason
 *     responses:
 *       200:
 *         description: Command cancelled successfully
 *       400:
 *         description: Command cannot be cancelled (already completed/executing)
 */
router.post(
  '/venues/:venueId/tpv-commands/:commandId/cancel',
  authenticateTokenMiddleware,
  checkPermission('tpv-commands:write'),
  tpvCommandController.cancelCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/{commandId}/retry:
 *   post:
 *     tags: [TPV Remote Commands]
 *     summary: Retry a failed or expired command
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: commandId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       201:
 *         description: Command retried successfully
 *       400:
 *         description: Command cannot be retried
 */
router.post(
  '/venues/:venueId/tpv-commands/:commandId/retry',
  authenticateTokenMiddleware,
  checkPermission('tpv-commands:write'),
  tpvCommandController.retryCommand,
)

// =====================================================
// SCHEDULED COMMANDS ROUTES
// =====================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/scheduled:
 *   post:
 *     tags: [TPV Remote Commands - Scheduling]
 *     summary: Create a scheduled command
 *     description: Schedule a recurring or one-time command (e.g., restart every night at 3am)
 *     security:
 *       - bearerAuth: []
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
 *               - name
 *               - terminalIds
 *               - commandType
 *               - cronExpression
 *             properties:
 *               name:
 *                 type: string
 *               terminalIds:
 *                 type: array
 *                 items:
 *                   type: string
 *               commandType:
 *                 type: string
 *               cronExpression:
 *                 type: string
 *                 description: Cron expression (e.g., "0 3 * * *" for 3am daily)
 *               timezone:
 *                 type: string
 *                 default: UTC
 *               payload:
 *                 type: object
 *               enabled:
 *                 type: boolean
 *                 default: true
 *     responses:
 *       201:
 *         description: Scheduled command created
 */
router.post(
  '/venues/:venueId/tpv-commands/scheduled',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:schedule', 'tpv:command'], SIN_PERMISO_COMANDOS_PROGRAMADOS),
  validateRequest(createScheduledCommandSchema),
  tpvCommandController.createScheduledCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/scheduled:
 *   get:
 *     tags: [TPV Remote Commands - Scheduling]
 *     summary: List scheduled commands
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: enabled
 *         in: query
 *         schema:
 *           type: boolean
 *       - name: terminalId
 *         in: query
 *         schema:
 *           type: string
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Scheduled commands retrieved
 */
router.get(
  '/venues/:venueId/tpv-commands/scheduled',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:schedule', 'tpv:command'], SIN_PERMISO_COMANDOS_PROGRAMADOS),
  validateRequest(scheduledCommandsQuerySchema),
  tpvCommandController.getScheduledCommands as any,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/scheduled/{scheduleId}:
 *   get:
 *     tags: [TPV Remote Commands - Scheduling]
 *     summary: Get scheduled command details
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: scheduleId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Scheduled command details
 *       404:
 *         description: Schedule not found
 */
router.get(
  '/venues/:venueId/tpv-commands/scheduled/:scheduleId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:schedule', 'tpv:command'], SIN_PERMISO_COMANDOS_PROGRAMADOS),
  tpvCommandController.getScheduledCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/scheduled/{scheduleId}:
 *   put:
 *     tags: [TPV Remote Commands - Scheduling]
 *     summary: Update a scheduled command
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: scheduleId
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
 *             properties:
 *               name:
 *                 type: string
 *               cronExpression:
 *                 type: string
 *               enabled:
 *                 type: boolean
 *               payload:
 *                 type: object
 *     responses:
 *       200:
 *         description: Scheduled command updated
 *       404:
 *         description: Schedule not found
 */
router.put(
  '/venues/:venueId/tpv-commands/scheduled/:scheduleId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:schedule', 'tpv:command'], SIN_PERMISO_COMANDOS_PROGRAMADOS),
  validateRequest(updateScheduledCommandSchema),
  tpvCommandController.updateScheduledCommand,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/scheduled/{scheduleId}:
 *   delete:
 *     tags: [TPV Remote Commands - Scheduling]
 *     summary: Delete a scheduled command
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: scheduleId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Scheduled command deleted
 *       404:
 *         description: Schedule not found
 */
router.delete(
  '/venues/:venueId/tpv-commands/scheduled/:scheduleId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:schedule', 'tpv:command'], SIN_PERMISO_COMANDOS_PROGRAMADOS),
  tpvCommandController.deleteScheduledCommand,
)

// =====================================================
// GEOFENCE RULES ROUTES
// =====================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/geofence:
 *   post:
 *     tags: [TPV Remote Commands - Geofencing]
 *     summary: Create a geofence rule
 *     description: |
 *       Create location-based command rules (e.g., lock terminal if moved outside venue).
 *       Requires terminal GPS location reporting.
 *     security:
 *       - bearerAuth: []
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
 *               - name
 *               - terminalIds
 *               - latitude
 *               - longitude
 *               - radiusMeters
 *               - triggerOn
 *               - commandType
 *             properties:
 *               name:
 *                 type: string
 *               terminalIds:
 *                 type: array
 *                 items:
 *                   type: string
 *               latitude:
 *                 type: number
 *                 format: double
 *               longitude:
 *                 type: number
 *                 format: double
 *               radiusMeters:
 *                 type: integer
 *                 minimum: 10
 *                 maximum: 10000
 *               triggerOn:
 *                 type: string
 *                 enum: [EXIT, ENTER]
 *               commandType:
 *                 type: string
 *     responses:
 *       201:
 *         description: Geofence rule created
 */
router.post(
  '/venues/:venueId/tpv-commands/geofence',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:geofence', 'tpv:command'], SIN_PERMISO_GEOVALLAS),
  validateRequest(createGeofenceRuleSchema),
  tpvCommandController.createGeofenceRule,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/geofence:
 *   get:
 *     tags: [TPV Remote Commands - Geofencing]
 *     summary: List geofence rules
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: enabled
 *         in: query
 *         schema:
 *           type: boolean
 *       - name: terminalId
 *         in: query
 *         schema:
 *           type: string
 *       - name: page
 *         in: query
 *         schema:
 *           type: integer
 *       - name: limit
 *         in: query
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Geofence rules retrieved
 */
router.get(
  '/venues/:venueId/tpv-commands/geofence',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:geofence', 'tpv:command'], SIN_PERMISO_GEOVALLAS),
  validateRequest(geofenceRulesQuerySchema),
  tpvCommandController.getGeofenceRules as any,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/geofence/{ruleId}:
 *   get:
 *     tags: [TPV Remote Commands - Geofencing]
 *     summary: Get geofence rule details
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: ruleId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Geofence rule details
 *       404:
 *         description: Rule not found
 */
router.get(
  '/venues/:venueId/tpv-commands/geofence/:ruleId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:geofence', 'tpv:command'], SIN_PERMISO_GEOVALLAS),
  tpvCommandController.getGeofenceRule,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/geofence/{ruleId}:
 *   put:
 *     tags: [TPV Remote Commands - Geofencing]
 *     summary: Update a geofence rule
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: ruleId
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
 *             properties:
 *               name:
 *                 type: string
 *               radiusMeters:
 *                 type: integer
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Geofence rule updated
 *       404:
 *         description: Rule not found
 */
router.put(
  '/venues/:venueId/tpv-commands/geofence/:ruleId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:geofence', 'tpv:command'], SIN_PERMISO_GEOVALLAS),
  validateRequest(updateGeofenceRuleSchema),
  tpvCommandController.updateGeofenceRule,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/geofence/{ruleId}:
 *   delete:
 *     tags: [TPV Remote Commands - Geofencing]
 *     summary: Delete a geofence rule
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: ruleId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Geofence rule deleted
 *       404:
 *         description: Rule not found
 */
router.delete(
  '/venues/:venueId/tpv-commands/geofence/:ruleId',
  authenticateTokenMiddleware,
  checkTodosLosPermisos(['tpv:command:geofence', 'tpv:command'], SIN_PERMISO_GEOVALLAS),
  tpvCommandController.deleteGeofenceRule,
)

// Va DESPUÉS de /scheduled y /geofence (hz:58b9ff48:D1): antes, «:commandId» se tragaba `scheduled` y `geofence` y sus listas
// contestaban «Command scheduled not found».
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tpv-commands/{commandId}:
 *   get:
 *     tags: [TPV Remote Commands]
 *     summary: Get command status and details
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *       - name: commandId
 *         in: path
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Command details retrieved
 *       404:
 *         description: Command not found
 */
router.get(
  '/venues/:venueId/tpv-commands/:commandId',
  authenticateTokenMiddleware,
  checkPermission('tpv:command'), // ídem la lectura de la lista: mismo permiso que el panel
  tpvCommandController.getCommandStatus,
)

// =====================================================
// TERMINAL ACK/RESULT HANDLERS (Internal use from Socket.IO)
// =====================================================

/**
 * @openapi
 * /api/v1/dashboard/tpv-commands/{commandId}/ack:
 *   post:
 *     tags: [TPV Remote Commands - Terminal Handlers]
 *     summary: Handle command acknowledgment from terminal
 *     description: Internal endpoint called when terminal receives and acknowledges a command
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: commandId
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
 *               - terminalId
 *             properties:
 *               terminalId:
 *                 type: string
 *               receivedAt:
 *                 type: string
 *                 format: date-time
 *     responses:
 *       200:
 *         description: ACK processed
 */
router.post(
  '/tpv-commands/:commandId/ack',
  authenticateTokenMiddleware,
  validateRequest(terminalAckSchema),
  tpvCommandController.handleCommandAck,
)

/**
 * @openapi
 * /api/v1/dashboard/tpv-commands/{commandId}/result:
 *   post:
 *     tags: [TPV Remote Commands - Terminal Handlers]
 *     summary: Handle command execution result from terminal
 *     description: Internal endpoint called when terminal finishes executing a command
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: commandId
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
 *               - terminalId
 *               - resultStatus
 *             properties:
 *               terminalId:
 *                 type: string
 *               resultStatus:
 *                 type: string
 *                 enum: [SUCCESS, FAILED, PARTIAL, TIMEOUT, REJECTED, REQUIRES_PIN]
 *               message:
 *                 type: string
 *               resultData:
 *                 type: object
 *     responses:
 *       200:
 *         description: Result processed
 */
router.post(
  '/tpv-commands/:commandId/result',
  authenticateTokenMiddleware,
  validateRequest(terminalResultSchema),
  tpvCommandController.handleCommandResult,
)

// =====================================================
// END TPV COMMAND QUEUE ROUTES
// =====================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/general-stats:
 *   get:
 *     tags: [Dashboard Analytics]
 *     summary: Get general statistics for venue dashboard
 *     description: Aggregated endpoint that provides payments, reviews, products, and metrics data for the dashboard home page
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: fromDate, in: query, schema: { type: string, format: date-time }, description: "Start date for data filtering (ISO 8601)" }
 *       - { name: toDate, in: query, schema: { type: string, format: date-time }, description: "End date for data filtering (ISO 8601)" }
 *     responses:
 *       200:
 *         description: General statistics data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 payments:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       amount: { type: number }
 *                       method: { type: string }
 *                       createdAt: { type: string, format: date-time }
 *                       tips:
 *                         type: array
 *                         items:
 *                           type: object
 *                           properties:
 *                             amount: { type: number }
 *                 reviews:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       stars: { type: integer, minimum: 1, maximum: 5 }
 *                       createdAt: { type: string, format: date-time }
 *                 products:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       name: { type: string }
 *                       type: { type: string }
 *                       quantity: { type: number }
 *                       price: { type: number }
 *                 extraMetrics:
 *                   type: object
 *                   properties:
 *                     tablePerformance: { type: array }
 *                     staffPerformanceMetrics: { type: array }
 *                     productProfitability: { type: array }
 *                     peakHoursData: { type: array }
 *                     weeklyTrendsData: { type: array }
 *                     prepTimesByCategory: { type: object }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { description: "Venue not found" }
 */
router.get(
  '/venues/:venueId/general-stats',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: GeneralStatsQuerySchema })),
  generalStatsController.getGeneralStats,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/basic-metrics:
 *   get:
 *     tags: [Dashboard Analytics]
 *     summary: Get basic metrics for venue dashboard (priority load)
 *     description: Returns essential metrics for initial dashboard load including sales, reviews, and payment methods
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: fromDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: toDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: responseMode
 *         schema: { type: string, enum: [aggregated-v1] }
 *         description: Opt-in bounded response; KPIs and weekday chart cover the full range while row arrays stay empty.
 *     responses:
 *       200:
 *         description: Basic metrics data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 payments: { type: array }
 *                 reviews: { type: array }
 *                 paymentMethodsData: { type: array }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { description: "Venue not found" }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/basic-metrics/details:
 *   get:
 *     tags: [Dashboard Analytics]
 *     summary: Page basic-metric rows for an explicit export
 *     parameters:
 *       - { in: path, name: venueId, required: true, schema: { type: string } }
 *       - { in: query, name: kind, required: true, schema: { type: string, enum: [payments, reviews] } }
 *       - { in: query, name: cursor, schema: { type: string } }
 *       - { in: query, name: limit, schema: { type: integer, minimum: 1, maximum: 500, default: 500 } }
 *       - { in: query, name: fromDate, schema: { type: string, format: date-time } }
 *       - { in: query, name: toDate, schema: { type: string, format: date-time } }
 *     responses:
 *       200: { description: Bounded page with items and nextCursor }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/basic-metrics/details',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: BasicMetricsDetailsQuerySchema })),
  generalStatsController.getBasicMetricsDetails,
)

// Asana 1221065540549451 (dirección B): el desglose de ventas del Inicio, aparte para que nada lo espere.
router.get(
  '/venues/:venueId/basic-metrics/ventas',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: BasicMetricsQuerySchema })),
  generalStatsController.getVentasDelInicio,
)

// Lo cobrado hoy, sin fechas, para quien no puede ver los demás días (hz:e255fb63:D1, fase 6).
router.get(
  '/venues/:venueId/ventas-de-hoy',
  authenticateTokenMiddleware,
  checkAnyPermission(PERMISOS_PARA_VENTAS_DE_HOY),
  generalStatsController.getVentasDeHoy,
)

router.get(
  '/venues/:venueId/basic-metrics',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: BasicMetricsQuerySchema })),
  generalStatsController.getBasicMetrics,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/charts/{chartType}:
 *   get:
 *     tags: [Dashboard Analytics]
 *     summary: Get specific chart data for progressive loading
 *     description: Returns data for a specific chart type to enable progressive loading
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: chartType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [best-selling-products, tips-over-time, sales-by-payment-method, peak-hours, weekly-trends]
 *       - in: query
 *         name: fromDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: toDate
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Chart data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { description: "Venue or chart type not found" }
 */
router.get(
  '/venues/:venueId/charts/:chartType',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: GeneralStatsQuerySchema })),
  generalStatsController.getChartData,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/metrics/{metricType}:
 *   get:
 *     tags: [Dashboard Analytics]
 *     summary: Get extended metrics data for progressive loading
 *     description: Returns extended metrics for a specific type to enable progressive loading
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: metricType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [table-performance, product-profitability, staff-performance, prep-times]
 *       - in: query
 *         name: fromDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: toDate
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Extended metrics data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { description: "Venue or metric type not found" }
 */
router.get(
  '/venues/:venueId/metrics/:metricType',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: GeneralStatsQuerySchema })),
  generalStatsController.getExtendedMetrics,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/ventas-por-hora-laboral:
 *   get:
 *     tags: [Dashboard Analytics]
 *     summary: Ventas por hora laboral (lo cobrado ÷ horas del checador) en días de negocio
 *     description: |
 *       Lo cobrado (la regla de «Total ventas»: cobros por su hora real, sin propina) y los segundos registrados en el checador,
 *       los dos en la MISMA ventana: los días de negocio `desde`…`hasta`, de 4:00 a. m. a 4:00 a. m. del día siguiente en la zona
 *       del negocio. Trae también el periodo de comparación (`anteriorDesde`…`anteriorHasta`, o los mismos días justo antes; cortado a la misma hora si el actual va a la
 *       mitad, movido lo mismo que el periodo). `ventasPorHora` = lo cobrado ÷ las horas, al centavo. Sin `attendance:read` contesta
 *       `{ sinPermiso: 'attendance:read' }` sin consultar.
 *     parameters:
 *       - { in: path, name: venueId, required: true, schema: { type: string } }
 *       - { in: query, name: desde, required: true, schema: { type: string, format: date }, description: Primer día de negocio }
 *       - { in: query, name: hasta, required: true, schema: { type: string, format: date }, description: Último día de negocio (máximo 366 días) }
 *       - { in: query, name: anteriorDesde, required: false, schema: { type: string, format: date }, description: 'Primer día del periodo de comparación (con anteriorHasta; antes de desde). Sin él, los mismos días justo antes' }
 *       - { in: query, name: anteriorHasta, required: false, schema: { type: string, format: date }, description: Último día del periodo de comparación }
 *       - { in: query, name: mover, required: false, schema: { type: string, example: P1M }, description: 'Cuánto se movió la comparación (ISO 8601). Si el periodo va a la mitad, la comparación se corta a la misma hora movida eso. Sin él, los días entre desde y anteriorDesde' }
 *     responses:
 *       200:
 *         description: 'Los dos periodos, o { sinPermiso }'
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 sinPermiso: { type: string, example: 'attendance:read' }
 *                 checadorApagado: { type: boolean, description: El checador está apagado hoy }
 *                 actual:
 *                   type: object
 *                   description: 'El periodo pedido, o { noEmpieza: true, inicio } si su primer día de negocio todavía no empieza'
 *                   properties:
 *                     inicio: { type: string, format: date-time }
 *                     fin: { type: string, format: date-time, description: Exclusivo; nunca después de ahora }
 *                     enCurso: { type: boolean }
 *                     cobrado: { type: number, description: Pesos }
 *                     segundos: { type: number, description: Segundos registrados en el checador dentro de la ventana }
 *                     checadas: { type: integer }
 *                     porRevisar: { type: integer, description: 'Salidas olvidadas, turnos de más de 24 h y personas con checadas encimadas' }
 *                     noEmpieza: { type: boolean }
 *                     legacyUnavailable: { type: boolean, description: Lo cobrado puede estar incompleto }
 *                     ventasPorHora: { type: number, nullable: true, description: 'Pesos por hora al centavo; null sin horas, con el checador apagado o con cobros por leer' }
 *                 anterior: { type: object, nullable: true, description: 'Misma forma que actual; null si el actual no empieza' }
 *       400: { description: 'Fechas inválidas, al revés o de más de 366 días' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { description: Venue not found }
 */
router.get(
  '/venues/:venueId/ventas-por-hora-laboral',
  authenticateTokenMiddleware,
  checkPermission('analytics:read'),
  validateRequest(z.object({ query: VentasPorHoraLaboralQuerySchema })),
  generalStatsController.getVentasPorHoraLaboral,
)

// ==========================================
// MENU SYSTEM ROUTES
// ==========================================

// --- Menu Routes ---
router.get(
  '/venues/:venueId/menus',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(MenuQuerySchema),
  menuController.getMenusHandler,
)

router.post(
  '/venues/:venueId/menus',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  validateRequest(CreateMenuSchema),
  menuController.createMenuHandler,
)

router.get(
  '/venues/:venueId/menus/:menuId',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetMenuParamsSchema),
  menuController.getMenuHandler,
)

router.patch(
  '/venues/:venueId/menus/:menuId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateMenuSchema),
  menuController.updateMenuHandler,
)

router.delete(
  '/venues/:venueId/menus/:menuId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  validateRequest(GetMenuParamsSchema),
  menuController.deleteMenuHandler,
)

router.post(
  '/venues/:venueId/menus/:menuId/clone',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  validateRequest(CloneMenuSchema),
  menuController.cloneMenuHandler,
)

router.post(
  '/venues/:venueId/menus/reorder',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(ReorderMenusSchema),
  menuController.reorderMenusHandler,
)

router.put(
  '/venues/:venueId/products/reorder',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(ReorderProductsSchema),
  menuController.reorderProductsHandler,
)

router.post(
  '/venues/:venueId/menu/import',
  authenticateTokenMiddleware,
  checkPermission('menu:import'),
  importarSinCosto,
  validateRequest(ImportMenuSchema),
  menuController.importMenuHandler,
)

// Menu-Category assignments
router.post(
  '/venues/:venueId/menus/:menuId/categories',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(AssignCategoryToMenuSchema),
  menuController.assignCategoryToMenuHandler,
)

router.delete(
  '/venues/:venueId/menus/:menuId/categories/:categoryId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(GetMenuParamsSchema),
  menuController.removeCategoryFromMenuHandler,
)

// --- Modifier Groups Routes ---

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups:
 *   get:
 *     tags: [Modifier Groups]
 *     summary: List all modifier groups for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: active
 *         schema: { type: boolean }
 *       - in: query
 *         name: sortBy
 *         schema: { type: string, enum: [name, displayOrder, createdAt, updatedAt] }
 *       - in: query
 *         name: sortOrder
 *         schema: { type: string, enum: [asc, desc] }
 *     responses:
 *       200:
 *         description: A list of modifier groups
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items: { $ref: '#/components/schemas/ModifierGroup' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/modifier-groups',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(ModifierGroupQuerySchema),
  menuController.listModifierGroupsHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups:
 *   post:
 *     tags: [Modifier Groups]
 *     summary: Create a new modifier group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ModifierGroup'
 *     responses:
 *       201:
 *         description: The created modifier group
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ModifierGroup'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/modifier-groups',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  validateRequest(CreateModifierGroupSchema),
  menuController.createModifierGroupHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}:
 *   get:
 *     tags: [Modifier Groups]
 *     summary: Get a modifier group by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: The requested modifier group
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ModifierGroup'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/modifier-groups/:modifierGroupId',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetModifierGroupParamsSchema),
  menuController.getModifierGroupHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}:
 *   patch:
 *     tags: [Modifier Groups]
 *     summary: Update a modifier group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ModifierGroup' # Simplified for example
 *     responses:
 *       200:
 *         description: The updated modifier group
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ModifierGroup'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.patch(
  '/venues/:venueId/modifier-groups/:modifierGroupId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateModifierGroupSchema),
  menuController.updateModifierGroupHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}:
 *   put:
 *     tags: [Modifier Groups]
 *     summary: Update a modifier group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ModifierGroup'
 *     responses:
 *       200:
 *         description: The updated modifier group
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ModifierGroup'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/modifier-groups/:modifierGroupId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateModifierGroupSchema),
  menuController.updateModifierGroupHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}:
 *   delete:
 *     tags: [Modifier Groups]
 *     summary: Delete a modifier group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       204:
 *         description: Modifier group deleted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/modifier-groups/:modifierGroupId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  validateRequest(GetModifierGroupParamsSchema),
  menuController.deleteModifierGroupHandler,
)

// --- Modifiers Routes ---

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}/modifiers:
 *   get:
 *     tags: [Modifiers]
 *     summary: List modifiers in a modifier group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: A list of modifiers for the group
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/Modifier'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-linkable-products:
 *   get:
 *     tags: [Menu - Modifiers]
 *     summary: Buscar el platillo que un extra «es» (página acotada)
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: search, in: query, schema: { type: string } }
 *       - { name: cursor, in: query, schema: { type: string } }
 *       - { name: limit, in: query, schema: { type: integer, maximum: 50 } }
 *     responses:
 *       200: { description: '{ data, total, hasMore, nextCursor }' }
 */
router.get(
  '/venues/:venueId/modifier-linkable-products',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(SearchLinkableProductsSchema),
  menuController.searchLinkableProductsHandler,
)

router.get(
  '/venues/:venueId/modifier-groups/:modifierGroupId/modifiers',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetModifierGroupParamsSchema),
  menuController.listModifiersHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}/modifiers:
 *   post:
 *     tags: [Modifiers]
 *     summary: Create a modifier within a group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/Modifier'
 *     responses:
 *       201:
 *         description: The created modifier
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Modifier'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/modifier-groups/:modifierGroupId/modifiers',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  validateRequest(CreateModifierSchema),
  menuController.createModifierHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}/modifiers/{modifierId}:
 *   get:
 *     tags: [Modifiers]
 *     summary: Get a modifier by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: The requested modifier
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Modifier'
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/modifier-groups/:modifierGroupId/modifiers/:modifierId',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetModifierParamsSchema),
  menuController.getModifierHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}/modifiers/{modifierId}:
 *   patch:
 *     tags: [Modifiers]
 *     summary: Update a modifier
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/Modifier' # Simplified for example
 *     responses:
 *       200:
 *         description: The updated modifier
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Modifier'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.patch(
  '/venues/:venueId/modifier-groups/:modifierGroupId/modifiers/:modifierId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateModifierSchema),
  menuController.updateModifierHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}/modifiers/{modifierId}:
 *   put:
 *     tags: [Modifiers]
 *     summary: Update a modifier
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/Modifier'
 *     responses:
 *       200:
 *         description: The updated modifier
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Modifier'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/modifier-groups/:modifierGroupId/modifiers/:modifierId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(UpdateModifierSchema),
  menuController.updateModifierHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifier-groups/{modifierGroupId}/modifiers/{modifierId}:
 *   delete:
 *     tags: [Modifiers]
 *     summary: Delete a modifier
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       204:
 *         description: Modifier deleted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/modifier-groups/:modifierGroupId/modifiers/:modifierId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  validateRequest(GetModifierParamsSchema),
  menuController.deleteModifierHandler,
)

// --- Product <-> ModifierGroup assignments ---

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/modifier-groups:
 *   post:
 *     tags: [Products]
 *     summary: Assign a modifier group to a product
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: productId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               modifierGroupId: { type: string, format: cuid }
 *               displayOrder: { type: integer, minimum: 0 }
 *     responses:
 *       201:
 *         description: Assignment created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ProductModifierGroupAssignment'
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/products/:productId/modifier-groups',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(AssignModifierGroupToProductSchema),
  menuController.assignModifierGroupToProductHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/modifier-groups/{modifierGroupId}:
 *   delete:
 *     tags: [Products]
 *     summary: Remove a modifier group from a product
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: productId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: modifierGroupId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       204:
 *         description: Assignment removed successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/products/:productId/modifier-groups/:modifierGroupId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(RemoveModifierGroupFromProductParamsSchema),
  menuController.removeModifierGroupFromProductHandler,
)

// ==========================================
// MODIFIER INVENTORY ANALYTICS ROUTES
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifiers/inventory/usage:
 *   get:
 *     tags: [Modifier Inventory]
 *     summary: Get modifier usage statistics
 *     description: Returns usage statistics for modifiers including times used, quantity consumed, and cost impact
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: startDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: modifierGroupId
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 50 }
 *     responses:
 *       200:
 *         description: Modifier usage statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/modifiers/inventory/usage',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:read'),
  validateRequest(GetModifierUsageStatsSchema),
  modifierInventoryAnalyticsController.getModifierUsageStatsHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifiers/inventory/low-stock:
 *   get:
 *     tags: [Modifier Inventory]
 *     summary: Get modifiers with low stock raw materials
 *     description: Returns modifiers whose linked raw materials are at or below reorder point
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     responses:
 *       200:
 *         description: Low stock modifiers
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/modifiers/inventory/low-stock',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:read'),
  validateRequest(GetModifiersLowStockSchema),
  modifierInventoryAnalyticsController.getModifiersLowStockHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifiers/inventory/summary:
 *   get:
 *     tags: [Modifier Inventory]
 *     summary: Get modifier inventory summary
 *     description: Returns comprehensive summary including total modifiers with inventory, low stock count, cost impact
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: startDate
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endDate
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Modifier inventory summary
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/modifiers/inventory/summary',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:read'),
  validateRequest(GetModifierInventorySummarySchema),
  modifierInventoryAnalyticsController.getModifierInventorySummaryHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/modifiers/inventory/list:
 *   get:
 *     tags: [Modifier Inventory]
 *     summary: List all modifiers with inventory configuration
 *     description: Returns all modifiers with their inventory tracking configuration
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: includeInactive
 *         schema: { type: boolean, default: false }
 *       - in: query
 *         name: groupId
 *         schema: { type: string, format: cuid }
 *     responses:
 *       200:
 *         description: List of modifiers with inventory configuration
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/modifiers/inventory/list',
  authenticateTokenMiddleware,
  checkFeatureAccess('INVENTORY_TRACKING'),
  checkPermission('inventory:read'),
  validateRequest(GetModifiersWithInventorySchema),
  modifierInventoryAnalyticsController.getModifiersWithInventoryHandler,
)

// ==========================================
// PRODUCT ROUTES
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products:
 *   get:
 *     tags: [Products]
 *     summary: List all products for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     responses:
 *       200:
 *         description: A list of products
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       name: { type: string }
 *                       description: { type: string }
 *                       price: { type: number }
 *                       type: { type: string }
 *                       imageUrl: { type: string }
 *                       sku: { type: string }
 *                       active: { type: boolean }
 *                       displayOrder: { type: integer }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/products',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(VenueIdParamsSchema),
  productController.getProductsHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products:
 *   post:
 *     tags: [Products]
 *     summary: Create a new product
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateProduct'
 *     responses:
 *       201:
 *         description: The created product
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/products',
  authenticateTokenMiddleware,
  checkPermission('menu:create'),
  altaSinCosto(),
  validateRequest(CreateProductSchema),
  productController.createProductHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/iva-por-producto:
 *   get:
 *     tags: [Products]
 *     summary: Estado del IVA por producto del negocio
 *     description: "Informativo y sin revisión (`revisado: false`). Encendido o apagado, contabilidad y los avisos de aparatos viejos. Los bloqueos del encendido se toman del 409 al guardar el producto."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: "{ data: { encendido, habilitadoAt, contabilidad, bloqueos, avisos, facturasSinSello, revisado } }"
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/iva-por-producto',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(VenueIdParamsSchema),
  productController.getIvaPorProductoHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/product-brands:
 *   get:
 *     tags: [Products]
 *     summary: Marcas de los productos del negocio (hz:5fad4f26:D18)
 *     description: "Para el selector «Marca» de la ficha del producto. Una por marca: las formas que sólo cambian en mayúsculas, acentos o espacios salen juntas, con la que más productos usan."
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: "{ data: [{ name, products }] }"
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/product-brands',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(VenueIdParamsSchema),
  productController.getProductBrandsHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}:
 *   get:
 *     tags: [Products]
 *     summary: Get a product by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: productId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: The requested product
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/products/:productId',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(GetProductParamsSchema),
  productController.getProductHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}:
 *   put:
 *     tags: [Products]
 *     summary: Update a product
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: productId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateProduct'
 *     responses:
 *       200:
 *         description: The updated product
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/products/:productId',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  edicionSinCosto(),
  validateRequest(UpdateProductSchema),
  productController.updateProductHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}:
 *   delete:
 *     tags: [Products]
 *     summary: Delete a product
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: productId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Product deleted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/products/:productId',
  authenticateTokenMiddleware,
  checkPermission('menu:delete'),
  validateRequest(GetProductParamsSchema),
  productController.deleteProductHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/products/{productId}/image:
 *   patch:
 *     tags: [Products]
 *     summary: Remove/clear the image from a product
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: productId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Product image removed successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.patch(
  '/venues/:venueId/products/:productId/image',
  authenticateTokenMiddleware,
  checkPermission('menu:update'),
  validateRequest(GetProductParamsSchema),
  productController.deleteProductImageHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/product-types:
 *   get:
 *     tags: [Products]
 *     summary: Get available product types for a venue (Square-aligned)
 *     description: |
 *       Returns product type configurations filtered by the venue's industry type.
 *       Types are sorted with recommended types first based on the venue's business category.
 *
 *       Square-aligned product types:
 *       - REGULAR: Physical products that can be tracked in inventory
 *       - FOOD_AND_BEV: Food, drinks, and alcoholic beverages (with isAlcoholic toggle)
 *       - APPOINTMENTS_SERVICE: Bookable services with a specific duration
 *       - EVENT: Tickets for events, shows, or workshops
 *       - DIGITAL: Downloadable content, licenses, or subscriptions
 *       - DONATION: Charitable contributions with suggested amounts
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Product types available for this venue
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     types:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           code: { type: string, enum: [REGULAR, FOOD_AND_BEV, APPOINTMENTS_SERVICE, EVENT, DIGITAL, DONATION] }
 *                           label: { type: string }
 *                           labelEs: { type: string }
 *                           description: { type: string }
 *                           descriptionEs: { type: string }
 *                           hasAlcoholToggle: { type: boolean }
 *                           fields: { type: array, items: { type: string } }
 *                           canTrackInventory: { type: boolean }
 *                           icon: { type: string }
 *                     venueType: { type: string }
 *                     recommended: { type: array, items: { type: string } }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/product-types',
  authenticateTokenMiddleware,
  checkPermission('menu:read'),
  validateRequest(VenueIdParamsSchema),
  productController.getProductTypesHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/product-types:
 *   get:
 *     tags: [Products]
 *     summary: Get all product type configurations (reference)
 *     description: |
 *       Returns all available product type configurations for reference.
 *       This is useful for superadmin or documentation purposes.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: All product type configurations
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 data:
 *                   type: object
 *                   properties:
 *                     types:
 *                       type: array
 *                       items:
 *                         type: object
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/product-types', authenticateTokenMiddleware, productController.getAllProductTypesHandler)

// Cada consulta le cuesta a Avoqado (Google): tope por persona, no por IP.
const timezoneRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: req => `timezone:${(req as any).authContext?.userId ?? req.ip ?? 'unknown'}`,
})

/**
 * @openapi
 * /api/v1/dashboard/timezone:
 *   get:
 *     tags: [Venues]
 *     summary: Zona horaria IANA de unas coordenadas (al elegir una dirección)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: latitude, required: true, schema: { type: number, minimum: -90, maximum: 90 } }
 *       - { in: query, name: longitude, required: true, schema: { type: number, minimum: -180, maximum: 180 } }
 *     responses:
 *       200:
 *         description: La zona, o null si no se pudo saber
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 timezone: { type: string, nullable: true, example: America/Tijuana }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/timezone', authenticateTokenMiddleware, timezoneRateLimiter, validateRequest(zonaHorariaQuerySchema), getTimezoneByLocation)

// ==========================================
// TEAM MANAGEMENT ROUTES
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team:
 *   get:
 *     tags: [Team Management]
 *     summary: List all team members for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: pageSize
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 10 }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: A paginated list of team members
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       firstName: { type: string }
 *                       lastName: { type: string }
 *                       email: { type: string }
 *                       role: { type: string, enum: [OWNER, ADMIN, MANAGER, WAITER, CASHIER, KITCHEN, HOST, VIEWER] }
 *                       active: { type: boolean }
 *                       startDate: { type: string, format: date-time }
 *                       endDate: { type: string, format: date-time, nullable: true }
 *                       totalSales: { type: number }
 *                       totalTips: { type: number }
 *                       totalOrders: { type: integer }
 *                       averageRating: { type: number }
 *                 meta:
 *                   type: object
 *                   properties:
 *                     totalCount: { type: integer }
 *                     pageSize: { type: integer }
 *                     currentPage: { type: integer }
 *                     totalPages: { type: integer }
 *                     hasNextPage: { type: boolean }
 *                     hasPrevPage: { type: boolean }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/team',
  authenticateTokenMiddleware,
  checkPermission('teams:read'),
  validateRequest(z.object({ params: TeamVenueIdParamsSchema.shape.params, query: TeamMembersQuerySchema.shape.query })),
  teamController.getTeamMembers,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team:
 *   post:
 *     tags: [Team Management]
 *     summary: Invite a new team member
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - firstName
 *               - lastName
 *               - role
 *             properties:
 *               email: { type: string, format: email }
 *               firstName: { type: string, minLength: 1, maxLength: 50 }
 *               lastName: { type: string, minLength: 1, maxLength: 50 }
 *               role: { type: string, enum: [OWNER, ADMIN, MANAGER, WAITER, CASHIER, KITCHEN, HOST, VIEWER] }
 *               message: { type: string, maxLength: 500 }
 *     responses:
 *       201:
 *         description: Team member invited successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 invitation: { type: object }
 *                 emailSent: { type: boolean }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/team',
  authenticateTokenMiddleware,
  checkPermission('teams:invite'),
  validateRequest(InviteTeamMemberSchema),
  teamController.inviteTeamMember,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/invitations:
 *   get:
 *     tags: [Team Management]
 *     summary: Get pending invitations for venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: List of pending invitations
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/team/invitations',
  authenticateTokenMiddleware,
  checkPermission('teams:read'),
  validateRequest(TeamVenueIdParamsSchema),
  teamController.getPendingInvitations,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/invitations/{invitationId}:
 *   delete:
 *     tags: [Team Management]
 *     summary: Cancel/revoke an invitation
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: invitationId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Invitation cancelled successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/team/invitations/:invitationId',
  authenticateTokenMiddleware,
  checkPermission('teams:delete'),
  validateRequest(InvitationParamsSchema),
  teamController.cancelInvitation,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/invitations/{invitationId}/resend:
 *   post:
 *     tags: [Team Management]
 *     summary: Resend an invitation (extends expiration and sends new email)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: invitationId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Invitation resent successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/team/invitations/:invitationId/resend',
  authenticateTokenMiddleware,
  checkPermission('teams:invite'),
  validateRequest(InvitationParamsSchema),
  teamController.resendInvitation,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/{teamMemberId}:
 *   get:
 *     tags: [Team Management]
 *     summary: Get a specific team member
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: teamMemberId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Team member details
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/team/:teamMemberId',
  authenticateTokenMiddleware,
  checkPermission('teams:read'),
  validateRequest(TeamMemberParamsSchema),
  teamController.getTeamMember,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/{teamMemberId}:
 *   patch:
 *     tags: [Team Management]
 *     summary: Update team member role or status
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: teamMemberId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               role: { type: string, enum: [OWNER, ADMIN, MANAGER, WAITER, CASHIER, KITCHEN, HOST, VIEWER] }
 *               active: { type: boolean }
 *               pin: { type: string, pattern: '^(?!\d{8}$)\d{4,10}$' }
 *     responses:
 *       200:
 *         description: Team member updated successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/seat-cap/reactivate:
 *   post:
 *     tags: [Team Management]
 *     summary: «Volver a activarlas» — prende a quienes el tope de usuarios del plan apagó (hz:4f44541a:D13)
 *     description: >-
 *       Volver a un plan de pago ya no prende a nadie solo. De las personas del aviso (staffVenueIds), prende a las que el
 *       tope apagó y siguen en la organización, de rango no mayor que el de quien pide, hasta el espacio del plan (activos
 *       + invitaciones pendientes). Deja bitácora SEAT_CAP_RESTORED.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [staffVenueIds]
 *             properties:
 *               staffVenueIds: { type: array, items: { type: string }, minItems: 1, maxItems: 100 }
 *     responses:
 *       200: { description: '{ restored, cap, remaining }' }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/team/seat-cap/reactivate',
  authenticateTokenMiddleware,
  checkPermission('teams:update'),
  validateRequest(ReactivateSeatCapSuspendedSchema),
  teamController.reactivateSeatCapSuspended,
)

router.patch(
  '/venues/:venueId/team/:teamMemberId',
  authenticateTokenMiddleware,
  checkPermission('teams:update'),
  validateRequest(UpdateTeamMemberSchema),
  teamController.updateTeamMember,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/{teamMemberId}:
 *   delete:
 *     tags: [Team Management]
 *     summary: Remove team member from venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: teamMemberId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Team member removed successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/team/:teamMemberId',
  authenticateTokenMiddleware,
  checkPermission('teams:delete'),
  validateRequest(TeamMemberParamsSchema),
  teamController.removeTeamMember,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/{teamMemberId}/deactivation-impact:
 *   get:
 *     tags: [Team Management]
 *     summary: Preview the impact of deactivating a team member (does not deactivate)
 *     description: |
 *       Read-only check the "remove team member" screen calls BEFORE the user confirms,
 *       so it can warn (not block) when the person still has serialized inventory
 *       (SIMs / ICCIDs) in custody or unresolved sale verifications. Uses the same
 *       `teams:delete` permission as the delete endpoint — whoever can remove the
 *       member is who needs the warning.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: teamMemberId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200:
 *         description: Deactivation impact preview
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     staffName: { type: string }
 *                     serializedItemsInCustody: { type: integer }
 *                     pendingSaleVerifications: { type: integer }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/team/:teamMemberId/deactivation-impact',
  authenticateTokenMiddleware,
  checkPermission('teams:delete'),
  validateRequest(TeamMemberParamsSchema),
  teamController.getDeactivationImpact,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/team/{teamMemberId}/dactilar:
 *   delete:
 *     tags: [Team Management]
 *     summary: Quitar la huella de una persona (la que se vio en su ficha)
 *     description: |
 *       Huella en lugar del PIN. Quita la huella vigente de la persona sólo si sigue siendo la revisión que viste en la ficha
 *       (`huellaDactilar.revision`); si ya había cambiado o ya no estaba, lo dice y no quita nada. Pide `teams:update`.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: teamMemberId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: revision, in: query, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       200: { description: "{ quitada: true } o { quitada: false, motivo: 'ya-no-estaba' | 'cambio' }" }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       503: { description: HUELLA_REINTENTA (un cruce con otra operación; nada se escribió, se puede reintentar) }
 */
router.delete(
  '/venues/:venueId/team/:teamMemberId/dactilar',
  authenticateTokenMiddleware,
  validateRequest(QuitarDactilarSchema), // antes del permiso: una petición sin `revision` no gasta la autorización de un gerente
  checkPermission('teams:update'),
  teamController.quitarDactilar,
)

router.put(
  '/venues/:venueId/team/:teamMemberId/permission-set',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  teamController.assignPermissionSet,
)

/**
 * @openapi
 * /api/v2/dashboard/{venueId}/team/{teamMemberId}/hard-delete:
 *   delete:
 *     tags: [Team]
 *     summary: Hard delete team member (OWNER and above)
 *     description: |
 *       **OWNER or SUPERADMIN**: Permanently deletes the member's venue access (the staff venue record)
 *       and their commission overrides. Commission money history (calculations, payouts, milestone
 *       achievements), orders, payments and tips are kept.
 *
 *       WARNING: This action is IRREVERSIBLE. Use only for:
 *       - GDPR "right to be forgotten" requests
 *       - Removing test/demo data
 *       - Legal compliance requirements
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: teamMemberId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [confirmDeletion]
 *             properties:
 *               confirmDeletion:
 *                 type: boolean
 *                 description: Must be explicitly set to true to confirm permanent deletion
 *     responses:
 *       200:
 *         description: Team member permanently deleted
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message: { type: string }
 *                 deletedRecords:
 *                   type: object
 *                   description: Count of deleted records per table
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403:
 *         description: Forbidden - SUPERADMIN role required
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/team/:teamMemberId/hard-delete',
  authenticateTokenMiddleware,
  // 🔴 NO `authorizeRole`: ése mira el rol del JWT y dejaba a un OWNER de otro venue borrar
  // aquí con sólo cambiar la URL (auditoría Codex 2026-08-26, P1). Este resuelve el rol
  // contra StaffVenue del venue de la ruta.
  requireVenueRole([StaffRole.OWNER]),
  validateRequest(TeamMemberParamsSchema),
  teamController.hardDeleteTeamMember,
)

// ==========================================
// STAFF DOCUMENTS (EXPEDIENTE) ROUTES
// ==========================================
//
// 🔴 DATOS PERSONALES SENSIBLES: identificación, CURP, número de seguro social, contratos.
// Puerta PROPIA (`staff-documents:*`), no `teams:read` — ese lo tiene MANAGER, y un gerente
// no debe poder abrir la identificación de sus compañeros. Por defecto sólo OWNER y ADMIN.
//
// Dar de baja un documento NO borra la fila: en México hay obligación de conservar ciertos
// documentos laborales después de que la persona se va.

router.get(
  '/venues/:venueId/team/:staffId/documents',
  authenticateTokenMiddleware,
  checkPermission('staff-documents:read'),
  validateRequest(StaffDocumentsParamsSchema),
  staffDocumentController.listDocuments,
)

// El archivo entra por AQUÍ (multer, en memoria) y el servidor lo guarda en el prefijo
// privado. El navegador nunca toca Storage: así el INE no cae en el árbol público donde
// viven los logos y las fotos de la PAX (auditoría Codex 26-ago, P1 — opción B del founder).
const staffDocumentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp'].includes(file.mimetype)) cb(null, true)
    else cb(new Error('Sólo PDF o imagen (JPG, PNG, WebP)'))
  },
})

router.post(
  '/venues/:venueId/team/:staffId/documents',
  authenticateTokenMiddleware,
  checkPermission('staff-documents:write'),
  // preserveContext: multer reanuda la petición fuera del contexto del logger y cada línea
  // de abajo perdería el venue. Hay un guardrail que falla si se omite.
  preserveContext(staffDocumentUpload.single('file')),
  validateRequest(AddStaffDocumentSchema),
  staffDocumentController.addDocument,
)

router.get(
  '/venues/:venueId/staff-documents/:documentId/url',
  authenticateTokenMiddleware,
  checkPermission('staff-documents:read'),
  validateRequest(StaffDocumentIdParamsSchema),
  staffDocumentController.getDocumentUrl,
)

router.delete(
  '/venues/:venueId/staff-documents/:documentId',
  authenticateTokenMiddleware,
  checkPermission('staff-documents:write'),
  validateRequest(StaffDocumentIdParamsSchema),
  staffDocumentController.removeDocument,
)

// ==========================================
// ATTENDANCE (TIME CLOCK) ROUTES
// ==========================================
//
// El checador ya lo consumen la TPV, Android e iOS contra `/tpv` y `/mobile`: la persona
// marca en el aparato del negocio, donde la foto y el GPS significan algo. Aqui se lee, se
// autorizan horas extra y el gerente arregla lo que falto: una «Salida olvidada» o una
// checada que nadie marco (queda «Agregada a mano», con quien y por que; hz:47a60776:D3).
//
// Permiso PROPIO `attendance:read` / `:manage` (OWNER, ADMIN, MANAGER). Antes reusaba
// `tpv-time-entries:*`, y `:write` lo tienen CASHIER y WAITER para checarse a sí mismos:
// eso convertía a cualquier mesero en administrador de la asistencia de sus compañeros
// (auditoría Codex 2026-08-26, P1). Un permiso de piso nunca gobierna administración.

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/time-entries:
 *   get:
 *     tags: [Attendance]
 *     summary: Checadas del negocio, con filtros opcionales
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Lista de checadas }
 *       403: { description: Forbidden - requires tpv-time-entries:read }
 */
router.get(
  '/venues/:venueId/time-entries',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(VenueTimeEntriesQuerySchema),
  attendanceController.getTimeEntries,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/time-entries/active:
 *   get:
 *     tags: [Attendance]
 *     summary: Quien esta dentro en este momento
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Personal con checada abierta }
 */
router.get(
  '/venues/:venueId/time-entries/active',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(VenueIdOnlySchema),
  attendanceController.getActiveStaff,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/time-entries/summary/{staffId}:
 *   get:
 *     tags: [Attendance]
 *     summary: Horas trabajadas por una persona en un rango
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Total de horas y descansos }
 *       404: { description: El empleado no pertenece a este negocio }
 */
router.get(
  '/venues/:venueId/time-entries/summary/:staffId',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(StaffTimeSummarySchema),
  attendanceController.getStaffTimeSummary,
)

// ── Fase 2: el cuadrante y el reporte de puntualidad ──────────────────────────
//
// El cuadrante dice a qué hora DEBÍA entrar cada quien; sin él, el checador sólo puede
// mostrar horas sueltas. Los aparatos NO se enteran de nada: siguen mandando la checada
// cruda y el juicio se hace aquí, contra la zona horaria del negocio.
//
// NO hay ruta de "validar/aprobar" en el dashboard genérico (se quitó el 26-ago): Square no
// aprueba checadas, aprueba solicitudes de corrección del empleado. Validar cada checada es
// la operación de PlayTelecom, que vive en storesAnalysis con gate white-label.

router.get(
  '/venues/:venueId/attendance/report',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(AttendanceReportSchema),
  attendanceController.getReport,
)

// Fase 3 — el puente a nómina: días exigibles, trabajados, retardos, faltas y ausencias POR
// TIPO (vacaciones, permiso con/sin goce, incapacidad, falta justificada) más horas del
// periodo. Mismo permiso que el reporte: quien revisa asistencia arma la nómina.
router.get(
  '/venues/:venueId/attendance/payroll-summary',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(PayrollSummarySchema),
  attendanceController.getPayrollSummary,
)

// Autorizar las horas extra de un día (decisión del founder, 29-ago-2026: se autorizan).
// 🔴 `attendance:manage`, NO `:read`: leer el reporte y firmar lo que se paga son cosas
// distintas. Y `attendance:manage` nunca lo tienen los roles de piso.
router.put(
  '/venues/:venueId/team/:staffVenueId/overtime-approval',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(ApproveOvertimeSchema),
  attendanceController.approveOvertime,
)

// «Salida olvidada · revisar» (hz:f0a89d19:D3): el gerente pone la salida real de un turno que el sistema cerró solo.
// `attendance:manage` (nunca lo tienen los roles de piso); nadie corrige la suya (lo revisa el servicio).
router.put(
  '/venues/:venueId/time-entries/:timeEntryId/salida-olvidada',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(CorregirSalidaOlvidadaSchema),
  attendanceController.corregirSalidaOlvidada,
)

// Corregir o quitar un descanso que la persona olvidó terminar o marcó por error (hz:47a60776:D8). Mismo permiso; nadie el suyo.
router.put(
  '/venues/:venueId/time-entries/:timeEntryId/breaks/:breakId',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(CorregirDescansoSchema),
  attendanceController.corregirDescanso,
)

// Agregar el descanso que la persona nunca marcó (hz:47a60776:D7). Mismo permiso y mismas reglas; nadie el suyo.
router.post(
  '/venues/:venueId/time-entries/:timeEntryId/breaks',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(AgregarDescansoSchema),
  attendanceController.agregarDescanso,
)

// Agregar la checada que faltó, y quitar la que se agregó por error (hz:47a60776:D3). Mismo permiso que corregir una salida
// olvidada; nadie agrega ni quita la suya (lo revisa el servicio).
router.post(
  '/venues/:venueId/time-entries',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(AgregarChecadaSchema),
  attendanceController.agregarChecada,
)
router.delete(
  '/venues/:venueId/time-entries/:timeEntryId',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(QuitarChecadaAgregadaSchema),
  attendanceController.quitarChecadaAgregada,
)

router.get(
  '/venues/:venueId/team/:staffVenueId/work-schedule',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(WorkScheduleParamsSchema),
  attendanceController.getWorkSchedule,
)

router.put(
  '/venues/:venueId/team/:staffVenueId/work-schedule',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(ReplaceWorkScheduleSchema),
  attendanceController.replaceWorkSchedule,
)

/**
 * @openapi
 * components:
 *   parameters:
 *     WorkShiftVenueId:
 *       in: path
 *       name: venueId
 *       required: true
 *       schema: { type: string }
 *     WorkShiftTemplateId:
 *       in: path
 *       name: templateId
 *       required: true
 *       schema: { type: string }
 *   schemas:
 *     WorkShiftTemplateInput:
 *       type: object
 *       required: [name, abbreviation, startTime, endTime]
 *       properties:
 *         name: { type: string, maxLength: 40 }
 *         abbreviation: { type: string, maxLength: 4 }
 *         color: { type: string, example: '#7ADD2C' }
 *         startTime: { type: string, example: '08:00' }
 *         endTime: { type: string, example: '16:00', description: 'endTime <= startTime = cruza la medianoche' }
 *         sortOrder: { type: integer }
 *     WorkShiftAssignment:
 *       type: object
 *       properties:
 *         id: { type: string }
 *         staffVenueId: { type: string }
 *         date: { type: string, example: '2026-08-24' }
 *         templateId: { type: string, nullable: true, description: 'null en un DRAFT = vaciar la celda al publicar' }
 *         templateName: { type: string }
 *         startTime: { type: string }
 *         endTime: { type: string }
 *         status: { type: string, enum: [DRAFT, PUBLISHED] }
 *         updatedAt: { type: string, format: date-time, description: 'revisión; se manda de vuelta al publicar' }
 * /api/v1/dashboard/venues/{venueId}/work-shifts/templates:
 *   get:
 *     summary: Plantillas de turno de trabajo (rotativos) del venue
 *     tags: [Attendance]
 *     parameters:
 *       - $ref: '#/components/parameters/WorkShiftVenueId'
 *       - in: query
 *         name: includeInactive
 *         schema: { type: string, enum: ['true', 'false'] }
 *     responses:
 *       200: { description: Lista de plantillas }
 *   post:
 *     summary: Crear plantilla de turno (attendance:manage)
 *     tags: [Attendance]
 *     parameters:
 *       - $ref: '#/components/parameters/WorkShiftVenueId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/WorkShiftTemplateInput' }
 *     responses:
 *       201: { description: Plantilla creada }
 * /api/v1/dashboard/venues/{venueId}/work-shifts/templates/{templateId}:
 *   put:
 *     summary: Editar o dar de baja (active=false) una plantilla (attendance:manage)
 *     tags: [Attendance]
 *     parameters:
 *       - $ref: '#/components/parameters/WorkShiftVenueId'
 *       - $ref: '#/components/parameters/WorkShiftTemplateId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             allOf:
 *               - $ref: '#/components/schemas/WorkShiftTemplateInput'
 *               - type: object
 *                 properties:
 *                   active: { type: boolean }
 *     responses:
 *       200: { description: Plantilla actualizada }
 *       404: { description: La plantilla no es de este venue }
 * /api/v1/dashboard/venues/{venueId}/work-shifts/assignments:
 *   get:
 *     summary: Asignaciones persona×día en un rango (máx. 31 días), PUBLISHED y DRAFT
 *     tags: [Attendance]
 *     parameters:
 *       - $ref: '#/components/parameters/WorkShiftVenueId'
 *       - in: query
 *         name: from
 *         required: true
 *         schema: { type: string, example: '2026-08-24' }
 *       - in: query
 *         name: to
 *         required: true
 *         schema: { type: string, example: '2026-08-30' }
 *     responses:
 *       200:
 *         description: Lista de asignaciones
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items: { $ref: '#/components/schemas/WorkShiftAssignment' }
 *   put:
 *     summary: Guardar celdas como BORRADOR (fila aparte; no despublica). templateId null = vaciar al publicar (attendance:manage)
 *     tags: [Attendance]
 *     parameters:
 *       - $ref: '#/components/parameters/WorkShiftVenueId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [from, to, items]
 *             properties:
 *               from: { type: string, example: '2026-08-24' }
 *               to: { type: string, example: '2026-08-30' }
 *               items:
 *                 type: array
 *                 maxItems: 600
 *                 items:
 *                   type: object
 *                   required: [staffVenueId, date, templateId]
 *                   properties:
 *                     staffVenueId: { type: string }
 *                     date: { type: string, example: '2026-08-25' }
 *                     templateId: { type: string, nullable: true }
 *     responses:
 *       200: { description: Asignaciones del rango tras guardar }
 *       400: { description: Fecha fuera del rango, inexistente, empleado o plantilla de otro venue }
 * /api/v1/dashboard/venues/{venueId}/work-shifts/assignments/publish:
 *   post:
 *     summary: Publicar los borradores REVISADOS con su revisión — todo o nada (attendance:manage)
 *     tags: [Attendance]
 *     parameters:
 *       - $ref: '#/components/parameters/WorkShiftVenueId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [from, to, drafts]
 *             properties:
 *               from: { type: string }
 *               to: { type: string }
 *               drafts:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [id, updatedAt]
 *                   properties:
 *                     id: { type: string }
 *                     updatedAt: { type: string, format: date-time }
 *     responses:
 *       200: { description: '{ published, cleared, skipped }' }
 *       409: { description: 'WORK_SHIFT_DRAFT_CONFLICT — alguien cambió un borrador; details.conflicts trae las celdas' }
 */
// Turnos ROTATIVOS de trabajo (fase 1 "como Sesame"). Mismos permisos que el cuadrante:
// leer `attendance:read`, escribir `attendance:manage`. El interruptor vive en VenueSettings.
router.get(
  '/venues/:venueId/work-shifts/templates',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(WorkShiftTemplatesQuerySchema),
  attendanceController.listWorkShiftTemplates,
)
router.post(
  '/venues/:venueId/work-shifts/templates',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(CreateWorkShiftTemplateSchema),
  attendanceController.createWorkShiftTemplate,
)
router.put(
  '/venues/:venueId/work-shifts/templates/:templateId',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(UpdateWorkShiftTemplateSchema),
  attendanceController.updateWorkShiftTemplate,
)
router.get(
  '/venues/:venueId/work-shifts/assignments',
  authenticateTokenMiddleware,
  checkPermission('attendance:read'),
  validateRequest(WorkShiftAssignmentsQuerySchema),
  attendanceController.getWorkShiftAssignments,
)
router.put(
  '/venues/:venueId/work-shifts/assignments',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(ReplaceWorkShiftAssignmentsSchema),
  attendanceController.replaceWorkShiftAssignments,
)
router.post(
  '/venues/:venueId/work-shifts/assignments/publish',
  authenticateTokenMiddleware,
  checkPermission('attendance:manage'),
  validateRequest(PublishWorkShiftAssignmentsSchema),
  attendanceController.publishWorkShiftAssignments,
)

// ==========================================
// SHIFTS ROUTES
// ==========================================

/**
 * @openapi
 * /api/v2/dashboard/{venueId}/shifts:
 *   get:
 *     tags: [Shifts]
 *     summary: List all shifts for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: pageSize
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 10 }
 *       - in: query
 *         name: staffId
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: startTime
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endTime
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: search
 *         description: Person's name (accent-insensitive), subtotal or shift ID, across every page
 *         schema: { type: string, maxLength: 100 }
 *     responses:
 *       200:
 *         description: A paginated list of shifts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       venueId: { type: string }
 *                       staffId: { type: string }
 *                       startTime: { type: string, format: date-time }
 *                       endTime: { type: string, format: date-time, nullable: true }
 *                       startingCash: { type: number }
 *                       endingCash: { type: number, nullable: true }
 *                       cashDifference: { type: number, nullable: true }
 *                       totalSales: { type: number }
 *                       totalTips: { type: number }
 *                       totalOrders: { type: integer }
 *                       status: { type: string, enum: [OPEN, CLOSING, CLOSED] }
 *                       staff: { type: object }
 *                       venue: { type: object }
 *                 meta:
 *                   type: object
 *                   properties:
 *                     totalCount: { type: integer }
 *                     pageSize: { type: integer }
 *                     currentPage: { type: integer }
 *                     totalPages: { type: integer }
 *                     hasNextPage: { type: boolean }
 *                     hasPrevPage: { type: boolean }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get('/venues/:venueId/shifts', authenticateTokenMiddleware, checkPermission('shifts:read'), shiftController.getShifts)

/**
 * @openapi
 * /api/v2/dashboard/{venueId}/shifts/summary:
 *   get:
 *     tags: [Shifts]
 *     summary: Get shifts summary with totals and waiter breakdown
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: staffId
 *         schema: { type: string, format: cuid }
 *       - in: query
 *         name: startTime
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: endTime
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Shift summary data
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
// 🔴 MUST stay registered BEFORE '/venues/:venueId/shifts/:shiftId'. Express matches in registration
// order, so a parametric segment declared first swallows the literal 'summary' and this route becomes
// unreachable (it answered 404 "Shift not found" until 2026-08-17).
router.get('/venues/:venueId/shifts/summary', authenticateTokenMiddleware, checkPermission('shifts:read'), shiftController.getShiftsSummary)

/**
 * @openapi
 * /api/v2/dashboard/{venueId}/shifts/{shiftId}:
 *   get:
 *     tags: [Shifts]
 *     summary: Get a shift by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: shiftId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: view, in: query, required: false, schema: { type: string, enum: [detail, state] }, description: "state returns only id, venueId and status; the default detailed response is unchanged" }
 *     responses:
 *       200:
 *         description: The requested shift
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/shifts/:shiftId',
  authenticateTokenMiddleware,
  checkPermission('shifts:read'),
  // El detalle del turno adjunta el arqueo del cajón: mismo conteo ciego que su endpoint.
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  shiftController.getShift,
)

// ── Cajón físico (CashDrawerSession) — SÓLO LECTURA ─────────────────────────────────────
// Fase 1 de la unificación de caja (auditoría 27-ago). El cajón lo escriben Android y la TPV
// (`cashDrawerPosting`) y hasta hoy sólo tenía rutas /mobile: el dueño no podía ver el
// arqueo desde ningún lado. Mismo permiso que el arqueo de la PAX: es el mismo dato.
// `marcarPermiso` NO bloquea: sólo etiqueta si el llamante puede ver el efectivo esperado
// (`cash-drawer:view-expected`, MANAGER+). Entrar sigue siendo `shifts:read`; lo que cambia
// es que un cajero recibe la caja SIN el esperado ni sus sumandos mientras esté abierta.
router.get(
  '/venues/:venueId/cash-drawer/status',
  authenticateTokenMiddleware,
  checkPermission('shifts:read'),
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  cashDrawerController.getDrawerStatus,
)
router.get(
  '/venues/:venueId/cash-drawer/sessions',
  authenticateTokenMiddleware,
  checkPermission('shifts:read'),
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  cashDrawerController.getDrawerSessions,
)
// hz:e255fb63:D1: quién abrió el cajón sin una venta. Es control de la caja, como el esperado: lo ve quien ve el esperado.
router.get(
  '/venues/:venueId/cash-drawer/no-sale-opens',
  authenticateTokenMiddleware,
  checkPermission(PERMISO_VER_ESPERADO),
  cashDrawerController.getNoSaleOpens,
)
// hz:de3ca3e4:D1 (plan v12 §4): «Efectivo sin corte», la misma lista que el POS. Son cobros, no el esperado de una caja: `payments:read`.
router.get(
  '/venues/:venueId/cash-without-drawer',
  authenticateTokenMiddleware,
  checkPermission('payments:read'),
  cashDrawerController.getEfectivoSinCorte,
)

// ── Máquina de efectivo · «Cobros de la máquina en duda» (fase 1a, R4-4) ────────────────────────────────────────────
// La PC de la máquina perdió el cierre de una operación; un gerente la resuelve aquí con SU sesión (`cash-machine:resolve`).
// Las mismas rutas que en /mobile (POS del mostrador): mismo controlador, misma lista acotada (≤ 100, total y cursor).
router.get(
  '/venues/:venueId/cash-machine/doubts',
  authenticateTokenMiddleware,
  validateRequest(listarDudasDeLaMaquinaSchema),
  checkPermission('cash-machine:resolve'),
  cashMachineMobileController.listarDudas,
)
router.post(
  '/venues/:venueId/cash-machine/doubts/:referenceCC/resolve',
  authenticateTokenMiddleware,
  validateRequest(resolverDudaDeLaMaquinaSchema),
  checkPermission('cash-machine:resolve'),
  cashMachineMobileController.resolverDuda,
)
router.post(
  '/venues/:venueId/cash-machine/incidents/:incidentId/review',
  authenticateTokenMiddleware,
  validateRequest(revisarIncidenciaDeLaMaquinaSchema),
  checkPermission('cash-machine:resolve'),
  cashMachineMobileController.revisarIncidencia,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/shifts/{shiftId}:
 *   delete:
 *     tags: [Shifts]
 *     summary: Delete a shift
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: shiftId, in: path, required: true, schema: { type: string, format: cuid } }
 *     responses:
 *       204:
 *         description: Shift deleted successfully
 *       400:
 *         description: Cannot delete open shift
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/shifts/:shiftId',
  authenticateTokenMiddleware,
  // ADMIN/OWNER (vía `shifts:*`), NO el gerente — founder, 3-sep-2026. El borrado es DURO y deja
  // sueltas las órdenes, pagos, comisiones y la gaveta del turno. Fijado en
  // `tests/unit/routes/dashboard.shifts.routes.permissions.test.ts`.
  checkPermission('shifts:delete'),
  shiftController.deleteShift,
)

router.put(
  '/venues/:venueId/shifts/:shiftId',
  authenticateTokenMiddleware,
  // 🔴 Aquí decía que era exclusivo del superadmin, y era FALSO: `shifts:update` lo tiene
  // MANAGER desde hace tiempo (`permissions.ts`, bloque MANAGER), y ADMIN/OWNER por el comodín
  // `shifts:*`. Lo único restringido de verdad era el botón del dashboard, un candado de CLIENTE.
  // Gerente para arriba es la decisión del founder (3-sep-2026); el comentario es lo que estaba mal.
  //
  // La frase literal de esa afirmación NO se escribe aquí a propósito: hay un guard estático
  // (`tests/unit/routes/dashboard.shifts.routes.permissions.test.ts`) que la trata como una promesa
  // sobre el permiso de abajo y la comprueba contra los roles. Es intencionalmente tonto — negarla
  // en prosa no lo convencería, y prefiero que grite de más a que se le escape una mentira.
  checkPermission('shifts:update'),
  // 🔴 CORREGIR UN TURNO NO ES CAMBIARLE EL CICLO DE VIDA (auditoría del 4-sep-2026, P1.1). Esta
  // ruta era de las poquísimas sin `validateRequest`, y el servicio copiaba `status`, `endTime`,
  // `startTime` y `staffId` verbatim: un `PUT {"status":"OPEN"}` sobre un turno cerrado dejaba un
  // OPEN con `endTime` puesto — invisible para las tres lecturas del turno vivo, visible para el
  // único parcial `Shift(venueId) WHERE status='OPEN'` — y el negocio se quedaba con un 409
  // `CASH_SHIFT_ALREADY_OPEN` PERMANENTE al abrir turno o caja. El porqué de cada campo, y por qué
  // se responde 400 en vez de descartarlo en silencio, vive en el esquema.
  validateRequest(UpdateShiftSchema),
  // `marcarPermiso` NO bloquea: etiqueta si quien edita puede ver el efectivo esperado. Sin esa
  // marca, una gaveta todavía ABIERTA no revela su esperado ni siquiera para recalcular el
  // descuadre — el mismo conteo ciego del detalle del turno. Sin él bastaba un rol propio con
  // `shifts:update` a secas y un `PUT {"endingCash":0}` para leer el esperado en `cashDifference`.
  marcarPermiso(PERMISO_VER_ESPERADO, 'puedeVerEsperado'),
  shiftController.updateShift,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/shifts/{shiftId}/cash-count-correction:
 *   post:
 *     tags: [Shifts]
 *     summary: Corregir el conteo de efectivo de un corte cerrado (gerente para arriba)
 *     description: Cambia juntos el conteo del turno y de su caja ligada, recalcula la diferencia y deja bitácora. Con candado optimista (expected*).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string, format: cuid } }
 *       - { name: shiftId, in: path, required: true, schema: { type: string, format: cuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [countedCash, reason, expectedCurrentCount, expectedResultingDifference, expectedCorrectionCount]
 *             properties:
 *               countedCash: { type: number, minimum: 0, description: 'Nuevo conteo en pesos (máx. 2 decimales)' }
 *               reason: { type: string, minLength: 3, maxLength: 300 }
 *               expectedCurrentCount: { type: number }
 *               expectedResultingDifference: { type: number }
 *               expectedCorrectionCount: { type: integer, minimum: 0 }
 *     responses:
 *       200: { description: Conteo corregido }
 *       400: { description: Monto o motivo inválido }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       409: { description: El conteo cambió, el corte no se puede corregir o ya tiene demasiadas correcciones }
 */
router.post(
  '/venues/:venueId/shifts/:shiftId/cash-count-correction',
  authenticateTokenMiddleware,
  checkPermission('shifts:update'),
  validateRequest(CashCountCorrectionSchema),
  shiftController.correctCashCount,
)

// ==========================================
// NOTIFICATIONS ROUTES
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/notifications:
 *   get:
 *     tags: [Notifications]
 *     summary: Get user notifications
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 20 }
 *       - in: query
 *         name: isRead
 *         schema: { type: boolean }
 *       - in: query
 *         name: type
 *         schema: { type: string }
 *       - in: query
 *         name: priority
 *         schema: { type: string, enum: [LOW, NORMAL, HIGH, URGENT] }
 *     responses:
 *       200:
 *         description: List of notifications
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 notifications: { type: array }
 *                 pagination: { type: object }
 *                 unreadCount: { type: integer }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/notifications', authenticateTokenMiddleware, notificationController.getUserNotifications)

// ===== Anuncios de plataforma (aditivo: el buzon de /notifications NO se toca) =====
// 🔴 /banner va ANTES de /:id — si no, Express lee "banner" como un id.
router.get('/announcements/home', authenticateTokenMiddleware, announcementReadController.home)
router.get('/announcements/:id', authenticateTokenMiddleware, announcementReadController.getDetail)
router.post('/announcements/:id/open', authenticateTokenMiddleware, announcementReadController.open)
router.post('/announcements/:id/cta', authenticateTokenMiddleware, announcementReadController.cta)
router.post('/announcements/:id/dismiss', authenticateTokenMiddleware, announcementReadController.dismiss)

/**
 * @openapi
 * /api/v1/dashboard/notifications/unread-count:
 *   get:
 *     tags: [Notifications]
 *     summary: Get unread notifications count
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Unread count
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 count: { type: integer }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/notifications/unread-count', authenticateTokenMiddleware, notificationController.getUnreadCount)

/**
 * @openapi
 * /api/v1/dashboard/notifications/{id}/read:
 *   patch:
 *     tags: [Notifications]
 *     summary: Mark notification as read
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: Notification marked as read
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.patch('/notifications/:id/read', authenticateTokenMiddleware, notificationController.markAsRead)

/**
 * @openapi
 * /api/v1/dashboard/notifications/mark-all-read:
 *   patch:
 *     tags: [Notifications]
 *     summary: Mark all notifications as read
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: All notifications marked as read
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.patch('/notifications/mark-all-read', authenticateTokenMiddleware, notificationController.markAllAsRead)

/**
 * @openapi
 * /api/v1/dashboard/notifications/{id}:
 *   delete:
 *     tags: [Notifications]
 *     summary: Delete notification
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: id, in: path, required: true, schema: { type: string } }
 *     responses:
 *       204:
 *         description: Notification deleted successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
// 🔴 ANTES que `/:id`, si no Express toma la ruta sin id como si fuera un id.
router.delete('/notifications', authenticateTokenMiddleware, notificationController.deleteAllNotifications)
router.delete('/notifications/:id', authenticateTokenMiddleware, notificationController.deleteNotification)

/**
 * @openapi
 * /api/v1/dashboard/notifications/preferences:
 *   get:
 *     tags: [Notifications]
 *     summary: Get notification preferences
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: User notification preferences
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/notifications/preferences/announcement-email',
  authenticateTokenMiddleware,
  notificationController.getAnnouncementEmailPreference,
)
router.put(
  '/notifications/preferences/announcement-email',
  authenticateTokenMiddleware,
  notificationController.updateAnnouncementEmailPreference,
)
router.get('/notifications/preferences', authenticateTokenMiddleware, notificationController.getPreferences)

/**
 * @openapi
 * /api/v1/dashboard/notifications/preferences:
 *   put:
 *     tags: [Notifications]
 *     summary: Update notification preferences
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               type: { type: string }
 *               enabled: { type: boolean }
 *               channels: { type: array, items: { type: string } }
 *               priority: { type: string }
 *               quietStart: { type: string }
 *               quietEnd: { type: string }
 *     responses:
 *       200:
 *         description: Preferences updated successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.put('/notifications/preferences', authenticateTokenMiddleware, notificationController.updatePreferences)

/**
 * @openapi
 * /api/v1/dashboard/notifications/preferences/bulk:
 *   put:
 *     tags: [Notifications]
 *     summary: Atomically update many notification preferences at once
 *     description: Applies all per-type preference changes in a single transaction (all-or-nothing). Backs the dashboard master channel toggle.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               preferences:
 *                 type: array
 *                 items:
 *                   type: object
 *                   properties:
 *                     type: { type: string }
 *                     enabled: { type: boolean }
 *                     channels: { type: array, items: { type: string } }
 *                     priority: { type: string }
 *                     quietStart: { type: string }
 *                     quietEnd: { type: string }
 *     responses:
 *       200:
 *         description: Preferences updated successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.put('/notifications/preferences/bulk', authenticateTokenMiddleware, notificationController.updatePreferencesBulk)

/**
 * @openapi
 * /api/v1/dashboard/notifications/types:
 *   get:
 *     tags: [Notifications]
 *     summary: Get available notification types
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: List of notification types
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/notifications/types', authenticateTokenMiddleware, notificationController.getNotificationTypes)

// Admin-only notification routes
/**
 * @openapi
 * /api/v1/dashboard/notifications:
 *   post:
 *     tags: [Notifications]
 *     summary: Create a notification (admin only)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - recipientId
 *               - type
 *               - title
 *               - message
 *             properties:
 *               recipientId: { type: string }
 *               venueId: { type: string }
 *               type: { type: string }
 *               title: { type: string }
 *               message: { type: string }
 *               actionUrl: { type: string }
 *               actionLabel: { type: string }
 *               priority: { type: string }
 *     responses:
 *       201:
 *         description: Notification created successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post('/notifications', authenticateTokenMiddleware, checkPermission('notifications:send'), notificationController.createNotification)

/**
 * @openapi
 * /api/v1/dashboard/notifications/bulk:
 *   post:
 *     tags: [Notifications]
 *     summary: Send bulk notifications (admin only)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - recipientIds
 *               - type
 *               - title
 *               - message
 *             properties:
 *               recipientIds: { type: array, items: { type: string } }
 *               type: { type: string }
 *               title: { type: string }
 *               message: { type: string }
 *     responses:
 *       201:
 *         description: Bulk notifications sent successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/notifications/bulk',
  authenticateTokenMiddleware,
  checkPermission('notifications:send'),
  notificationController.sendBulkNotification,
)

/**
 * @openapi
 * /api/v1/dashboard/notifications/venue/{venueId}:
 *   post:
 *     tags: [Notifications]
 *     summary: Send notification to all venue staff (admin only)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - type
 *               - title
 *               - message
 *             properties:
 *               type: { type: string }
 *               title: { type: string }
 *               message: { type: string }
 *               roles: { type: array, items: { type: string } }
 *     responses:
 *       201:
 *         description: Venue notifications sent successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/notifications/venue/:venueId',
  authenticateTokenMiddleware,
  checkPermission('notifications:send'),
  notificationController.sendVenueNotification,
)

// ==========================================
// ASSISTANT AI ROUTES
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/assistant/query:
 *   post:
 *     tags: [AI Assistant]
 *     summary: Process a query with the AI assistant
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - message
 *             properties:
 *               message:
 *                 type: string
 *                 minLength: 1
 *                 maxLength: 2000
 *                 description: The query message for the assistant
 *               conversationHistory:
 *                 type: array
 *                 maxItems: 50
 *                 items:
 *                   type: object
 *                   properties:
 *                     role:
 *                       type: string
 *                       enum: [user, assistant]
 *                     content:
 *                       type: string
 *                     timestamp:
 *                       type: string
 *                       format: date-time
 *     responses:
 *       200:
 *         description: Assistant response
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     response: { type: string }
 *                     suggestions:
 *                       type: array
 *                       items: { type: string }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.post(
  '/assistant/query',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  requireJsonBodyMiddleware,
  validateRequest(assistantQuerySchema),
  assistantController.processAssistantQuery,
)

router.get(
  '/assistant/conversations',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  validateRequest(assistantConversationListSchema),
  assistantController.listConversations,
)

router.post(
  '/assistant/conversations',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  requireJsonBodyMiddleware,
  validateRequest(assistantCreateConversationSchema),
  assistantController.createConversation,
)

router.get(
  '/assistant/conversations/:conversationId',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  validateRequest(assistantConversationParamsSchema),
  assistantController.getConversation,
)

router.delete(
  '/assistant/conversations/:conversationId',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  validateRequest(assistantConversationParamsSchema),
  assistantController.deleteConversation,
)

/**
 * @openapi
 * /api/v1/dashboard/assistant/generate-title:
 *   post:
 *     tags: [AI Assistant]
 *     summary: Generate a conversation title using LLM
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - conversationSummary
 *             properties:
 *               conversationSummary:
 *                 type: string
 *                 description: Summary of the conversation messages
 *                 example: "Usuario: ¿Cuáles fueron las ventas de hoy?\nAsistente: Las ventas de hoy fueron $1,250 MXN..."
 *     responses:
 *       200:
 *         description: Title generated successfully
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
 *                     title:
 *                       type: string
 *                       example: "Ventas de hoy"
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.post(
  '/assistant/generate-title',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  requireJsonBodyMiddleware,
  assistantController.generateConversationTitle,
)

/**
 * @openapi
 * /api/v1/dashboard/assistant/text-to-sql:
 *   post:
 *     tags: [AI Assistant]
 *     summary: Process queries using Text-to-SQL AI (dynamic SQL generation)
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               message:
 *                 type: string
 *                 description: Natural language query
 *                 example: "¿Cuántas reseñas de 5 estrellas tengo en los últimos 49 días?"
 *               conversationHistory:
 *                 type: array
 *                 description: Previous conversation context
 *                 items:
 *                   type: object
 *                   properties:
 *                     role:
 *                       type: string
 *                       enum: [user, assistant]
 *                     content:
 *                       type: string
 *                     timestamp:
 *                       type: string
 *                       format: date-time
 *             required: [message]
 *     responses:
 *       200:
 *         description: Successful SQL-generated response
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
 *                     response:
 *                       type: string
 *                       description: Natural language interpretation of results
 *                     suggestions:
 *                       type: array
 *                       items:
 *                         type: string
 *                     metadata:
 *                       type: object
 *                       properties:
 *                         confidence:
 *                           type: number
 *                         queryGenerated:
 *                           type: boolean
 *                         queryExecuted:
 *                           type: boolean
 *                         rowsReturned:
 *                           type: number
 *                         executionTime:
 *                           type: number
 *                         dataSourcesUsed:
 *                           type: array
 *                           items:
 *                             type: string
 *                         sqlQuery:
 *                           type: string
 *                           description: Generated SQL query (development only)
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.post(
  '/assistant/text-to-sql',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  chatbotRateLimitMiddleware, // Configurable per-user/per-venue chatbot rate limit
  tokenBudgetMiddleware, // Track token budget and add headers
  requireJsonBodyMiddleware,
  validateRequest(assistantQuerySchema),
  textToSqlAssistantController.processTextToSqlQuery,
)

router.post(
  '/assistant/actions/preview',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  chatbotRateLimitMiddleware,
  tokenBudgetMiddleware,
  requireJsonBodyMiddleware,
  validateRequest(assistantActionPreviewSchema),
  textToSqlAssistantController.previewAssistantAction,
)

router.post(
  '/assistant/actions/confirm',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  chatbotRateLimitMiddleware,
  tokenBudgetMiddleware,
  requireJsonBodyMiddleware,
  validateRequest(assistantActionConfirmSchema),
  textToSqlAssistantController.confirmAssistantAction,
)

/**
 * @openapi
 * /api/v1/dashboard/assistant/suggestions:
 *   get:
 *     tags: [AI Assistant]
 *     summary: Get predefined suggestions for the assistant
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: List of suggested queries
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     suggestions:
 *                       type: array
 *                       items: { type: string }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/assistant/suggestions',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  assistantController.getAssistantSuggestions,
)

/**
 * @openapi
 * /api/v1/dashboard/assistant/feedback:
 *   post:
 *     tags: [AI Assistant]
 *     summary: Submit user feedback for AI assistant responses
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - trainingDataId
 *               - feedbackType
 *             properties:
 *               trainingDataId:
 *                 type: string
 *                 description: ID of the training data record to provide feedback for
 *               feedbackType:
 *                 type: string
 *                 enum: [CORRECT, INCORRECT, PARTIALLY_CORRECT]
 *                 description: Type of feedback for the AI response
 *               correctedResponse:
 *                 type: string
 *                 description: What the response should have been (optional)
 *               correctedSql:
 *                 type: string
 *                 description: What the SQL should have been (optional)
 *               userNotes:
 *                 type: string
 *                 description: Additional notes from the user (optional)
 *     responses:
 *       200:
 *         description: Feedback submitted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.post(
  '/assistant/feedback',
  authenticateTokenMiddleware,
  checkFeatureAccess('CHATBOT'),
  requireJsonBodyMiddleware,
  validateRequest(feedbackSubmissionSchema),
  assistantController.submitFeedback,
)

// ========================================
// TESTING ROUTES (SUPERADMIN ONLY)
// ========================================

/**
 * @openapi
 * /api/v1/dashboard/testing/payment/fast:
 *   post:
 *     tags: [Testing]
 *     summary: Create a test payment (SUPERADMIN only)
 *     description: Creates a fast payment for testing purposes. This endpoint is only available for SUPERADMIN users.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - venueId
 *               - amount
 *               - method
 *             properties:
 *               venueId:
 *                 type: string
 *                 format: cuid
 *                 description: Venue ID where the test payment will be created
 *               amount:
 *                 type: integer
 *                 minimum: 1
 *                 description: Payment amount in cents (e.g., 50000 = $500.00)
 *               tipAmount:
 *                 type: integer
 *                 minimum: 0
 *                 default: 0
 *                 description: Tip amount in cents (e.g., 5000 = $50.00)
 *               method:
 *                 type: string
 *                 enum: [CASH, CREDIT_CARD, DEBIT_CARD, DIGITAL_WALLET, BANK_TRANSFER, OTHER]
 *                 description: Payment method
 *     responses:
 *       201:
 *         description: Test payment created successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     payment:
 *                       $ref: '#/components/schemas/Payment'
 *                     receiptUrl:
 *                       type: string
 *                       description: URL to the digital receipt
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.post(
  '/testing/payment/fast',
  authenticateTokenMiddleware,
  checkPermission('system:test'),
  validateRequest(createTestPaymentSchema),
  testingController.createTestPayment,
)

/**
 * @openapi
 * /api/v1/dashboard/testing/payments:
 *   get:
 *     tags: [Testing]
 *     summary: Get recent test payments (SUPERADMIN only)
 *     description: Retrieves the most recent test payments, optionally filtered by venue
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: venueId
 *         schema:
 *           type: string
 *           format: cuid
 *         description: Optional venue ID to filter test payments
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 100
 *           default: 10
 *         description: Maximum number of payments to return
 *     responses:
 *       200:
 *         description: Test payments retrieved successfully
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
 *                     $ref: '#/components/schemas/Payment'
 *                 meta:
 *                   type: object
 *                   properties:
 *                     count:
 *                       type: integer
 *                     limit:
 *                       type: integer
 *                     venueId:
 *                       type: string
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.get(
  '/testing/payments',
  authenticateTokenMiddleware,
  checkPermission('system:test'),
  validateRequest(getTestPaymentsSchema),
  testingController.getTestPayments,
)

/**
 * @openapi
 * /api/v1/dashboard/testing/payment/{paymentId}:
 *   delete:
 *     tags: [Testing]
 *     summary: Delete a test payment (SUPERADMIN only)
 *     description: Removes a test payment and its associated order. Only allows deletion of payments marked as test payments.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: paymentId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *         description: Payment ID to delete
 *     responses:
 *       200:
 *         description: Test payment deleted successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 message:
 *                   type: string
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       500: { $ref: '#/components/responses/InternalServerError' }
 */
router.delete(
  '/testing/payment/:paymentId',
  authenticateTokenMiddleware,
  checkPermission('system:test'),
  testingController.deleteTestPayment,
)

// ==========================================
// ROLE PERMISSIONS MANAGEMENT ROUTES
// ==========================================
// Allows OWNER and ADMIN to customize permissions for each role

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-permissions:
 *   get:
 *     tags: [Role Permissions]
 *     summary: Get all role permissions for a venue
 *     description: Returns both custom and default permissions for each role
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *           format: cuid
 *     responses:
 *       200:
 *         description: List of all role permissions
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/role-permissions',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  rolePermissionController.getAllRolePermissions,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-permissions/{role}:
 *   get:
 *     tags: [Role Permissions]
 *     summary: Get permissions for a specific role
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: role
 *         required: true
 *         schema:
 *           type: string
 *           enum: [VIEWER, HOST, KITCHEN, WAITER, CASHIER, MANAGER, ADMIN, OWNER, SUPERADMIN]
 *     responses:
 *       200:
 *         description: Role permissions
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/role-permissions/:role',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  rolePermissionController.getRolePermissions,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-permissions/{role}:
 *   put:
 *     tags: [Role Permissions]
 *     summary: Update permissions for a specific role
 *     description: Includes hierarchy and self-lockout validation
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: role
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             description: Manda `permissions` (lista completa, paneles viejos) o `cambios` (sólo las casillas que se movieron).
 *             properties:
 *               permissions:
 *                 type: array
 *                 items:
 *                   type: string
 *                 example: ["menu:read", "menu:create", "orders:read"]
 *               cambios:
 *                 type: object
 *                 description: «Permisos como Square» (hz:e255fb63:D3). Sólo las casillas que el dueño tocó; se aplican sobre lo guardado y el puesto queda como lista exacta. Va con `version`.
 *                 properties:
 *                   marcar: { type: array, items: { type: string } }
 *                   desmarcar: { type: array, items: { type: string } }
 *                   accesoTotal: { type: boolean, description: 'true prende «Todos los permisos»; false lo apaga conservando lo demás' }
 *               version:
 *                 type: string
 *                 description: La `version` del GET (`updatedAt` de la fila o `fabrica`). Si el puesto cambió desde entonces, 409 EDITOR_DESACTUALIZADO.
 *               apariencia:
 *                 type: object
 *                 description: D12 (rumbo C). La Apariencia del puesto en el MISMO guardado y la misma transacción; sólo los campos que el dueño tocó. Pide `role-config:update` y va con `versionApariencia`.
 *                 properties:
 *                   displayName: { type: string, maxLength: 50 }
 *                   description: { type: string, maxLength: 200, description: 'vacía = sin descripción' }
 *                   color: { type: string, nullable: true, description: '#RRGGBB, o null para quitarlo' }
 *                   showAsSeller: { type: boolean }
 *               editorDePermisos:
 *                 type: integer
 *                 description: 'Con qué editor guarda el panel (4d-1). Menor que el del SERVIDOR, o sin él ⇒ 409 PANEL_DESACTUALIZADO («recarga la página del navegador») y no se escribe nada. También en crear y editar un conjunto.'
 *               versionApariencia:
 *                 type: string
 *                 description: 'La `versionApariencia` del GET (`updatedAt` de su fila o `fabrica`). Si cambió, 409 EDITOR_DESACTUALIZADO y no se escribe nada. También sin `apariencia` (sólo casillas): un cambio ajeno del nombre da 409.'
 *     responses:
 *       200:
 *         description: Permissions updated successfully
 *       409:
 *         description: «Permisos como Square» — PANEL_DESACTUALIZADO (el panel es de antes de un cambio de significado de las casillas), EDITOR_DESACTUALIZADO (el puesto cambió desde que se leyó, el editor no mandó una dependencia, o la migración a lista exacta todavía no corre), o PUESTO_CON_LISTA_EXACTA (un panel viejo intenta reescribir una lista exacta). Un 400 PERMISO_NECESARIO dice qué casilla marcada necesita la que se quitó.
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/venues/:venueId/role-permissions/:role',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  exigirEditorDePermisosAlDia,
  rolePermissionController.updateRolePermissions,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-permissions/{role}:
 *   delete:
 *     tags: [Role Permissions]
 *     summary: Delete custom permissions (revert to defaults)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: role
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: versionApariencia
 *         required: false
 *         schema:
 *           type: string
 *         description: D12 (opcional). La `versionApariencia` que leyó el editor; si otra persona cambió la Apariencia, 409 EDITOR_DESACTUALIZADO.
 *     responses:
 *       200:
 *         description: Reverted to default permissions
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.delete(
  '/venues/:venueId/role-permissions/:role',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  rolePermissionController.deleteRolePermissions,
)

/**
 * @openapi
 * /api/v1/dashboard/role-permissions/hierarchy:
 *   get:
 *     tags: [Role Permissions]
 *     summary: Get role hierarchy information
 *     description: Returns which roles can modify which other roles, critical permissions, etc.
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Role hierarchy information
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/role-permissions/hierarchy',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  rolePermissionController.getRoleHierarchyInfo,
)

// ============================================================================
// PERMISSION SET ROUTES
// ============================================================================

router.get(
  '/venues/:venueId/permission-sets',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  permissionSetController.getAll,
)

router.get(
  '/venues/:venueId/permission-sets/:id',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  permissionSetController.getById,
)

router.post(
  '/venues/:venueId/permission-sets',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  exigirEditorDePermisosAlDia,
  validateRequest(CreatePermissionSetSchema),
  permissionSetController.create,
)

router.put(
  '/venues/:venueId/permission-sets/:id',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  exigirEditorDePermisosAlDia,
  validateRequest(UpdatePermissionSetSchema),
  permissionSetController.update,
)

router.delete(
  '/venues/:venueId/permission-sets/:id',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  permissionSetController.remove,
)

router.post(
  '/venues/:venueId/permission-sets/:id/duplicate',
  authenticateTokenMiddleware,
  checkPermission('settings:manage'),
  validateRequest(DuplicatePermissionSetSchema),
  permissionSetController.duplicate,
)

// ============================================================================
// TOKEN BUDGET ROUTES
// ============================================================================

/**
 * @openapi
 * /api/v1/dashboard/tokens/status:
 *   get:
 *     tags: [Token Budget]
 *     summary: Get token budget status
 *     description: Returns current token budget status including free tokens remaining, extra balance, and usage percentage
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Token budget status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     freeTokensRemaining: { type: number }
 *                     extraTokensBalance: { type: number }
 *                     totalAvailable: { type: number }
 *                     percentageUsed: { type: number }
 *                     isInOverage: { type: boolean }
 *                     overageTokensUsed: { type: number }
 *                     overageCost: { type: number }
 *                     periodEndsAt: { type: string, format: date-time }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/tokens/status', authenticateTokenMiddleware, enLaSucursalDeLaPantalla, tokenBudgetController.getStatus)

/**
 * @openapi
 * /api/v1/dashboard/tokens/purchase:
 *   post:
 *     tags: [Token Budget]
 *     summary: Purchase additional tokens
 *     description: Purchase extra tokens using Stripe. Requires OWNER or ADMIN role.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [tokenAmount]
 *             properties:
 *               tokenAmount:
 *                 type: number
 *                 minimum: 1000
 *                 description: Number of tokens to purchase
 *               paymentMethodId:
 *                 type: string
 *                 description: Optional Stripe payment method ID
 *     responses:
 *       200:
 *         description: Purchase initiated
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/tokens/purchase',
  authenticateTokenMiddleware,
  enLaSucursalDeLaPantalla,
  authorizeRole([StaffRole.OWNER, StaffRole.ADMIN]),
  tokenBudgetController.purchase,
)

/**
 * @openapi
 * /api/v1/dashboard/tokens/auto-recharge:
 *   put:
 *     tags: [Token Budget]
 *     summary: Configure auto-recharge settings
 *     description: Enable/disable automatic token recharge when balance is low. Requires OWNER or ADMIN role.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [enabled]
 *             properties:
 *               enabled:
 *                 type: boolean
 *                 description: Enable or disable auto-recharge
 *               threshold:
 *                 type: number
 *                 minimum: 100
 *                 description: Token balance that triggers auto-recharge
 *               amount:
 *                 type: number
 *                 minimum: 1000
 *                 description: Number of tokens to purchase when triggered
 *     responses:
 *       200:
 *         description: Auto-recharge settings updated
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/tokens/auto-recharge',
  authenticateTokenMiddleware,
  enLaSucursalDeLaPantalla,
  authorizeRole([StaffRole.OWNER, StaffRole.ADMIN]),
  tokenBudgetController.updateAutoRecharge,
)

/**
 * @openapi
 * /api/v1/dashboard/tokens/history:
 *   get:
 *     tags: [Token Budget]
 *     summary: Get token usage and purchase history
 *     description: Returns paginated list of token usage records and purchases. Requires OWNER or ADMIN role.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: page
 *         in: query
 *         schema: { type: number, default: 1 }
 *       - name: limit
 *         in: query
 *         schema: { type: number, default: 20, maximum: 100 }
 *       - name: startDate
 *         in: query
 *         schema: { type: string, format: date-time }
 *       - name: endDate
 *         in: query
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Token history
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/tokens/history',
  authenticateTokenMiddleware,
  enLaSucursalDeLaPantalla,
  authorizeRole([StaffRole.OWNER, StaffRole.ADMIN]),
  tokenBudgetController.getHistory,
)

/**
 * @openapi
 * /api/v1/dashboard/tokens/analytics:
 *   get:
 *     tags: [Token Budget]
 *     summary: Get token usage analytics
 *     description: Returns usage analytics including daily breakdown, query type distribution, and top users. Requires OWNER or ADMIN role.
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: days
 *         in: query
 *         schema: { type: number, default: 30 }
 *         description: Number of days to analyze
 *     responses:
 *       200:
 *         description: Token analytics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/tokens/analytics',
  authenticateTokenMiddleware,
  enLaSucursalDeLaPantalla,
  authorizeRole([StaffRole.OWNER, StaffRole.ADMIN]),
  tokenBudgetController.getAnalytics,
)

// ==========================================
// CUSTOMER MANAGEMENT ROUTES (Phase 1)
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers:
 *   get:
 *     tags: [Customer Management]
 *     summary: List all customers for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: page
 *         in: query
 *         schema: { type: number, default: 1 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: number, default: 20, maximum: 100 }
 *       - name: search
 *         in: query
 *         schema: { type: string }
 *         description: Search by name, email, or phone
 *       - name: customerGroupId
 *         in: query
 *         schema: { type: string }
 *       - name: noGroup
 *         in: query
 *         schema: { type: boolean }
 *         description: Filter customers without a group
 *       - name: tags
 *         in: query
 *         schema: { type: string }
 *         description: Comma-separated tags
 *       - name: sortBy
 *         in: query
 *         schema: { type: string, enum: [createdAt, totalSpent, visitCount, lastVisit] }
 *         description: Field to sort by
 *       - name: sortOrder
 *         in: query
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *         description: Sort order (ascending or descending)
 *       - name: hasPendingBalance
 *         in: query
 *         schema: { type: boolean }
 *         description: Filter customers with pending pay-later orders
 *     responses:
 *       200:
 *         description: A paginated list of customers
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customers',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  validateRequest(z.object({ params: CustomerVenueIdParamsSchema.shape.params, query: CustomersQuerySchema.shape.query })),
  customerController.getCustomers,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/stats:
 *   get:
 *     tags: [Customer Management]
 *     summary: Get customer statistics for dashboard
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customers/stats',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  validateRequest(CustomerVenueIdParamsSchema),
  customerController.getCustomerStats,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/awaiting-approval:
 *   get:
 *     summary: Clientes en espera de aprobación para reservar en línea (Fase 1)
 *     tags: [Customers]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: pageSize
 *         schema: { type: integer, default: 20 }
 *     responses:
 *       200: { description: Lista paginada, del más antiguo al más reciente }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
// 🔴 VA ANTES de `/customers/:customerId` (igual que `/customers/stats`): si se registra
// después, Express casa "awaiting-approval" como un customerId y el schema lo rechaza con
// un 400 incomprensible.
router.get(
  '/venues/:venueId/customers/awaiting-approval',
  authenticateTokenMiddleware,
  // La aprobación de clientes es parte de reservaciones (PRO): si el venue perdió el plan,
  // la bandeja y el botón se apagan con él. Sin esto, un venue degradado seguiría decidiendo
  // sobre una función que ya no tiene — y peor, dejando gente RECHAZADA que quedaría
  // bloqueada el día que vuelva a contratar.
  checkFeatureAccess('RESERVATIONS'),
  checkPermission('customers:approve'),
  validateRequest(CustomersAwaitingApprovalQuerySchema),
  customerController.getCustomersAwaitingApproval,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}:
 *   get:
 *     tags: [Customer Management]
 *     summary: Get a single customer by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer details
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('customers:read'),
  validateRequest(CustomerParamsSchema),
  customerController.getCustomerById,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers:
 *   post:
 *     tags: [Customer Management]
 *     summary: Create a new customer
 *     security: [{ bearerAuth: [] }]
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
 *             properties:
 *               email: { type: string, format: email }
 *               phone: { type: string }
 *               firstName: { type: string }
 *               lastName: { type: string }
 *               birthDate: { type: string, format: date }
 *               gender: { type: string, enum: [MALE, FEMALE, OTHER, PREFER_NOT_TO_SAY] }
 *               customerGroupId: { type: string }
 *               notes: { type: string }
 *               tags: { type: array, items: { type: string } }
 *               marketingConsent: { type: boolean }
 *     responses:
 *       201:
 *         description: Customer created successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers',
  authenticateTokenMiddleware,
  checkPermission('customers:create'),
  validateRequest(CreateCustomerSchema),
  customerController.createCustomer,
)

// hz:c222f6db:D1 · Importar clientas con su paquete vigente (Excel). Un paquete se regala sin cobrarlo: además de crear clientas pide los dos
// permisos de paquetes, y sólo si algún renglón trae uno.
const permisoDePaquetesSiTraen: RequestHandler = (req, res, next) =>
  req.body.rows.some((r: { paquete?: string }) => r.paquete?.trim()) ? permisoDePaquetesAlImportar(req, res, next) : next()
const permisoDePaquetesAlImportar = checkTodosLosPermisos(
  ['creditPacks:sell', 'creditPacks:update'],
  'Para importar paquetes necesitas permiso para venderlos y para editarlos. Sin la columna Paquete sí puedes importar a los clientes.',
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/import/preview:
 *   post:
 *     tags: [Customer Management]
 *     summary: Preview an import of customers with the package they already had (writes nothing)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: What would happen with each row }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers/import/preview',
  authenticateTokenMiddleware,
  checkPermission('customers:create'),
  validateRequest(PrevisualizarImportacionSchema),
  permisoDePaquetesSiTraen,
  customerController.previewCustomerImport,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/import:
 *   post:
 *     tags: [Customer Management]
 *     summary: Import up to 50 previewed rows; repeating the same request is safe
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: Result of each row }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers/import',
  authenticateTokenMiddleware,
  checkPermission('customers:create'),
  validateRequest(ImportarClientasSchema),
  permisoDePaquetesSiTraen,
  customerController.importCustomers,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}:
 *   put:
 *     tags: [Customer Management]
 *     summary: Update an existing customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               email: { type: string, format: email }
 *               phone: { type: string }
 *               firstName: { type: string }
 *               lastName: { type: string }
 *               birthDate: { type: string, format: date }
 *               gender: { type: string, enum: [MALE, FEMALE, OTHER, PREFER_NOT_TO_SAY] }
 *               customerGroupId: { type: string }
 *               notes: { type: string }
 *               tags: { type: array, items: { type: string } }
 *               marketingConsent: { type: boolean }
 *               active: { type: boolean }
 *     responses:
 *       200:
 *         description: Customer updated successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/venues/:venueId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('customers:update'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  descartarContactoVacio,
  validateRequest(UpdateCustomerSchema),
  customerController.updateCustomer,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}:
 *   delete:
 *     tags: [Customer Management]
 *     summary: Soft delete a customer (set active=false)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer deleted successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.delete(
  '/venues/:venueId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('customers:delete'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(CustomerParamsSchema),
  customerController.deleteCustomer,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/deletion-preview:
 *   get:
 *     tags: [Customers]
 *     summary: Lo que pierde un cliente al eliminarlo (puntos, sellos, premios) y lo que todavía frena la eliminación
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: customerId, in: path, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: '{ puntos, sellos, premios, frenos: [{ tipo, texto, monto? }] }' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/customers/:customerId/deletion-preview',
  authenticateTokenMiddleware,
  checkPermission('customers:delete'),
  validateRequest(CustomerParamsSchema),
  customerController.getCustomerDeletionPreview,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/settle-balance:
 *   post:
 *     tags: [Customer Management]
 *     summary: Settle pending balance for a customer
 *     description: |
 *       Marks all pay-later orders for this customer as paid.
 *       Use this when the customer pays their outstanding balance via cash, bank transfer, or deposit.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               notes:
 *                 type: string
 *                 description: Optional notes about the settlement (e.g., "Paid in cash", "Bank transfer received")
 *     responses:
 *       200:
 *         description: Balance settled successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 settledOrderCount:
 *                   type: number
 *                   description: Number of orders that were settled
 *                 settledAmount:
 *                   type: number
 *                   description: Total amount that was settled
 *                 message:
 *                   type: string
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers/:customerId/settle-balance',
  authenticateTokenMiddleware,
  checkPermission('customers:settle-balance'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(CustomerParamsSchema),
  customerController.settleCustomerBalance,
)

// ---------------------------------------------------------------------------
// Fase 1 — aprobación de clientes (el negocio decide quién puede reservar online)
// ---------------------------------------------------------------------------

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/approval:
 *   patch:
 *     summary: Aprobar o rechazar a un cliente para reservar en línea
 *     description: >
 *       Sólo OWNER/ADMIN por default (permiso `customers:approve`). `expectedVersion` es un
 *       write-CAS: si alguien más decidió primero, responde 409 en vez de pisar su decisión.
 *     tags: [Customers]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision, expectedVersion]
 *             properties:
 *               decision: { type: string, enum: [APPROVED, REJECTED] }
 *               reason: { type: string, maxLength: 500 }
 *               expectedVersion: { type: integer, minimum: 0 }
 *     responses:
 *       200: { description: Decisión aplicada (o idempotente si ya estaba decidida igual) }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       409: { description: Alguien más decidió primero }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.patch(
  '/venues/:venueId/customers/:customerId/approval',
  authenticateTokenMiddleware,
  // La aprobación de clientes es parte de reservaciones (PRO): si el venue perdió el plan,
  // la bandeja y el botón se apagan con él. Sin esto, un venue degradado seguiría decidiendo
  // sobre una función que ya no tiene — y peor, dejando gente RECHAZADA que quedaría
  // bloqueada el día que vuelva a contratar.
  checkFeatureAccess('RESERVATIONS'),
  checkPermission('customers:approve'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(CustomerApprovalDecisionSchema),
  customerController.decideCustomerApproval,
)

// ---------------------------------------------------------------------------
// Fase 0 — aviso de privacidad del venue (campañas de correo, LFPDPPP)
// PrivacyNoticeVersion es INMUTABLE: el PUT siempre crea una versión nueva, nunca
// edita una existente. `marketing:send` nace en el catálogo desde ahora (Fase 1 del
// spec de campañas) aunque todavía no tenga ruta propia.
// ---------------------------------------------------------------------------

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/privacy-notice:
 *   get:
 *     summary: Ver el aviso de privacidad vigente del venue
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: 'El aviso vigente, o null si el venue no ha registrado uno' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/privacy-notice',
  authenticateTokenMiddleware,
  checkPermission('marketing:read'),
  validateRequest(GetPrivacyNoticeSchema),
  privacyNoticeController.getPrivacyNotice,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/privacy-notice:
 *   put:
 *     summary: Registrar una versión nueva del aviso de privacidad
 *     description: >
 *       El aviso es INMUTABLE: esta ruta SIEMPRE crea una versión nueva (nunca edita la
 *       anterior), con hash sha256 del contenido. Es la versión que `ConsentEvent` cita
 *       al otorgar consentimiento.
 *     tags: [Marketing]
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [content]
 *             properties:
 *               content: { type: string, maxLength: 50000 }
 *               language: { type: string, enum: [es, en, fr], default: es }
 *     responses:
 *       200: { description: Versión nueva creada }
 *       400: { $ref: '#/components/responses/ValidationError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/venues/:venueId/privacy-notice',
  authenticateTokenMiddleware,
  checkPermission('marketing:manage'),
  validateRequest(UpsertPrivacyNoticeSchema),
  privacyNoticeController.upsertPrivacyNotice,
)

// ---------------------------------------------------------------------------
// Fase 1C-A — campañas de correo a clientes (Task 6). El permiso propio de cada
// verbo vive DENTRO de `marketingCampaignRoutes` (leer/crear/editar/previsualizar
// vs `marketing:send` en publicar); aquí sólo se abre el paso autenticado.
// ---------------------------------------------------------------------------
// 🔴 Gate de PLAN, además del de permiso que vive dentro del sub-router. Sin él, un venue
// en plan GRATIS puede mandar campañas por API: el dashboard lo esconde tras <FeatureGate>,
// pero esconder no es impedir. Y aquí el coste no es sólo de producto — cada correo lo
// pagamos nosotros y consume la reputación del subdominio de marketing, que es compartido
// entre todos los negocios. Mismo montaje que RESERVATIONS (los venues grandfathered y los
// demo pasan por dentro del middleware).
router.use('/venues/:venueId/campaigns', authenticateTokenMiddleware, checkFeatureAccess('CUSTOMER_CAMPAIGNS'), marketingCampaignRoutes)
// Felicitación automática de cumpleaños — misma feature de plan que las campañas puntuales:
// es el mismo producto, sólo que el correo lo dispara el calendario en vez de una persona.
router.use(
  '/venues/:venueId/birthday-automation',
  authenticateTokenMiddleware,
  checkFeatureAccess('CUSTOMER_CAMPAIGNS'),
  birthdayAutomationRoutes,
)

// ============================================================================
// Customer Group Routes (Phase 1: Customer System)
// ============================================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups:
 *   get:
 *     tags: [Customer Management]
 *     summary: Get all customer groups with pagination and search
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: page
 *         in: query
 *         schema: { type: integer, minimum: 1 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: integer, minimum: 1, maximum: 100 }
 *       - name: search
 *         in: query
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: A paginated list of customer groups
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customer-groups',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:read'),
  validateRequest(
    z.object({ params: CustomerGroupParamsSchema.shape.params.pick({ venueId: true }), query: CustomerGroupsQuerySchema.shape.query }),
  ),
  customerGroupController.getCustomerGroups,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups/stats:
 *   get:
 *     tags: [Customer Management]
 *     summary: Get customer group statistics
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer group statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customer-groups/stats',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:read'),
  validateRequest(z.object({ params: CustomerGroupParamsSchema.shape.params.pick({ venueId: true }) })),
  customerGroupController.getCustomerGroupStats,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups/{groupId}:
 *   get:
 *     tags: [Customer Management]
 *     summary: Get a single customer group by ID with detailed stats
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: groupId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer group details with statistics
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customer-groups/:groupId',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:read'),
  validateRequest(CustomerGroupParamsSchema),
  customerGroupController.getCustomerGroupById,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups:
 *   post:
 *     tags: [Customer Management]
 *     summary: Create a new customer group
 *     security: [{ bearerAuth: [] }]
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
 *             required: [name]
 *             properties:
 *               name: { type: string, minLength: 1, maxLength: 100 }
 *               description: { type: string, maxLength: 500 }
 *               color: { type: string, pattern: '^#[0-9A-Fa-f]{6}$' }
 *               autoAssignRules: { type: object }
 *     responses:
 *       201:
 *         description: Customer group created successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customer-groups',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:create'),
  validateRequest(CreateCustomerGroupSchema),
  customerGroupController.createCustomerGroup,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups/{groupId}:
 *   put:
 *     tags: [Customer Management]
 *     summary: Update an existing customer group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: groupId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string, minLength: 1, maxLength: 100 }
 *               description: { type: string, maxLength: 500 }
 *               color: { type: string, pattern: '^#[0-9A-Fa-f]{6}$' }
 *               autoAssignRules: { type: object }
 *               active: { type: boolean }
 *     responses:
 *       200:
 *         description: Customer group updated successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/venues/:venueId/customer-groups/:groupId',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:update'),
  validateRequest(UpdateCustomerGroupSchema),
  customerGroupController.updateCustomerGroup,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups/{groupId}:
 *   delete:
 *     tags: [Customer Management]
 *     summary: Soft delete a customer group (set active=false)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: groupId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer group deleted successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.delete(
  '/venues/:venueId/customer-groups/:groupId',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:delete'),
  validateRequest(CustomerGroupParamsSchema),
  customerGroupController.deleteCustomerGroup,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups/{groupId}/assign:
 *   post:
 *     tags: [Customer Management]
 *     summary: Assign customers to a group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: groupId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customerIds]
 *             properties:
 *               customerIds: { type: array, items: { type: string }, minItems: 1, maxItems: 100 }
 *     responses:
 *       200:
 *         description: Customers assigned to group successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customer-groups/:groupId/assign',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:update'),
  validateRequest(AssignCustomersSchema),
  customerGroupController.assignCustomersToGroup,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customer-groups/{groupId}/remove:
 *   post:
 *     tags: [Customer Management]
 *     summary: Remove customers from a group
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: groupId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customerIds]
 *             properties:
 *               customerIds: { type: array, items: { type: string }, minItems: 1, maxItems: 100 }
 *     responses:
 *       200:
 *         description: Customers removed from group successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customer-groups/:groupId/remove',
  authenticateTokenMiddleware,
  checkPermission('customer-groups:update'),
  validateRequest(RemoveCustomersSchema),
  customerGroupController.removeCustomersFromGroup,
)

// ============================================================================
// Loyalty Program Routes (Phase 1b: Loyalty System)
// ============================================================================

// Lo ganado se respeta (founder, 25-dic, hz:39ee10e9:D2): ver y apagar lo que las clientas ya ganaron NO pide el plan, para que el dueño
// que perdió la lealtad lo pueda cerrar. Van ANTES del candado de abajo a propósito.
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/earned:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Puntos y premios que los clientes ya ganaron, y si se les deja usar (sin candado de plan)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ name: venueId, in: path, required: true, schema: { type: string } }]
 *     responses: { 200: { description: 'pointsActive, stampsActive, customersWithPoints y pendingRewards' } }
 *   put:
 *     tags: [Loyalty Program]
 *     summary: Apagar o prender el uso de lo ya ganado (sin candado de plan)
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ name: venueId, in: path, required: true, schema: { type: string } }]
 *     responses: { 200: { description: 'Lo mismo que el GET, ya actualizado' } }
 */
router.get(
  '/venues/:venueId/loyalty/earned',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  loyaltyController.getLoGanadoHandler,
)
router.put(
  '/venues/:venueId/loyalty/earned',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  validateRequest(UpdateLoGanadoSchema),
  loyaltyController.updateLoGanadoHandler,
)

// Plan-tier gate for the WHOLE loyalty group (both URL shapes): Pro feature LOYALTY_PROGRAM.
// Registered BEFORE the loyalty routes below so every one of them passes through it.
// Grandfathered/demo venues bypass inside the middleware. Auth runs first so the gate has
// authContext (the per-route authenticateTokenMiddleware below is then an idempotent no-op).
router.use('/venues/:venueId/loyalty', authenticateTokenMiddleware, checkFeatureAccess('LOYALTY_PROGRAM'))
router.use('/venues/:venueId/customers/:customerId/loyalty', authenticateTokenMiddleware, checkFeatureAccess('LOYALTY_PROGRAM'))

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/config:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Get loyalty program configuration for venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Loyalty configuration
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/card-design:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Diseño de la credencial del cliente (Apple/Google Wallet)
 *     description: >
 *       Siempre responde 200. Un negocio que nunca lo configuró recibe los colores
 *       por defecto del tema, no un 404 — la pantalla necesita valores con los que
 *       pintar la vista previa desde el primer momento.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: El diseño vigente }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/card-design/image:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Sube el logo o el icono de la credencial
 *     description: >
 *       Campo `image` (PNG, máx 3MB) y `kind` = logo | icon. Valida el archivo por
 *       sus bytes y sus dimensiones antes de guardarlo, y devuelve avisos cuando la
 *       imagen sirve pero no es la ideal.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: URL de la imagen, el diseño actualizado y los avisos }
 *       400: { description: No es PNG, o es demasiado chica }
 */
router.post(
  '/venues/:venueId/loyalty/card-design/image',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  // 🔴 `preserveContext`: multer reanuda el request desde el stream del cuerpo, que
  // es anterior al contexto de ejecución — sin envolverlo, todo lo que se registre
  // debajo pierde de qué negocio era. Hay una prueba que falla si falta.
  preserveContext(walletImageUpload.single('image')),
  loyaltyController.uploadCardImageHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/card-design/strip.png:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: La banda de sellos como imagen, para la vista previa
 *     description: >
 *       Usa el MISMO generador que produce el pase, así que lo que se ve aquí es lo
 *       que el cliente va a recibir. Los colores llegan por query para poder pintar
 *       el borrador antes de guardarlo.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: PNG de 750×246 }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/stamp-rewards/{rewardId}/redeem:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Canjea el premio de una cartilla llena sobre una cuenta abierta
 *     description: >
 *       🔴 DINERO. Quema el premio y crea el descuento en la MISMA transacción, con
 *       un cambio de estado condicional: dos cajeros que canjeen a la vez no pueden
 *       regalar el mismo premio dos veces. No aplica sobre cuentas ya pagadas.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [orderId]
 *             properties:
 *               orderId: { type: string }
 *     responses:
 *       200: { description: El descuento aplicado y la cuenta recalculada }
 *       400: { description: Ya canjeado, vencido, o la cuenta ya está pagada }
 *       404: { description: Premio u orden no encontrados en este negocio }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/customers/{customerId}/stamp-card:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Avance de la cartilla de un cliente y premios sin cobrar
 *     description: >
 *       El número de sellos viene de la CARTILLA, no de la configuración vigente: una
 *       cartilla conserva la regla con la que nació, así que a quien va a la mitad no
 *       le cambia la meta si el negocio la modifica.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Avance y premios por cobrar }
 */
router.get(
  '/venues/:venueId/loyalty/customers/:customerId/stamp-card',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  loyaltyController.getStampCardHandler,
)

router.post(
  '/venues/:venueId/loyalty/stamp-rewards/:rewardId/redeem',
  authenticateTokenMiddleware,
  checkPermission('loyalty:redeem'),
  validateRequest(RedeemStampRewardSchema),
  loyaltyController.redeemStampRewardHandler,
)

router.get(
  '/venues/:venueId/loyalty/card-design/strip.png',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  loyaltyController.cardStripPreviewHandler,
)

router.get(
  '/venues/:venueId/loyalty/card-design',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(LoyaltyVenueParamsSchema),
  loyaltyController.getCardDesignHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/card-design:
 *   put:
 *     tags: [Loyalty Program]
 *     summary: Actualiza el diseño de la credencial
 *     description: >
 *       Parcial: sólo escribe las claves que llegaron. Mandar el objeto completo no
 *       es obligatorio, y un campo ausente NO borra lo que ya estaba guardado.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               logoUrl: { type: string, nullable: true }
 *               iconUrl: { type: string, nullable: true }
 *               backgroundColor: { type: string, example: '#1C1C1E' }
 *               textColor: { type: string, example: '#FFFFFF' }
 *               labelColor: { type: string, example: '#98989D' }
 *               stripColor: { type: string, example: '#2C2C2E' }
 *               stampFilledColor: { type: string, example: '#7ADD2C' }
 *               stampEmptyColor: { type: string, nullable: true }
 *               stampShape: { type: string, enum: [CIRCLE, STAR, HEART, SQUARE] }
 *     responses:
 *       200: { description: El diseño actualizado }
 *       400: { description: Un color mal formado o un campo que no pertenece }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/venues/:venueId/loyalty/card-design',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  validateRequest(CardDesignUpdateSchema),
  loyaltyController.updateCardDesignHandler,
)

router.get(
  '/venues/:venueId/loyalty/config',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(LoyaltyVenueParamsSchema),
  loyaltyController.getLoyaltyConfig,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/config:
 *   put:
 *     tags: [Loyalty Program]
 *     summary: Update loyalty program configuration
 *     security: [{ bearerAuth: [] }]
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
 *             properties:
 *               active: { type: boolean }
 *               pointsPerDollar: { type: number, minimum: 0 }
 *               pointsPerVisit: { type: integer, minimum: 0 }
 *               minPointsRedeem: { type: integer, minimum: 0 }
 *               pointsExpireDays: { type: integer, minimum: 0, nullable: true }
 *               minPurchaseAmount: { type: number, minimum: 0 }
 *               redemptionRate: { type: number, minimum: 0 }
 *               minRedemptionPoints: { type: integer, minimum: 0 }
 *               maxRedemptionPercentage: { type: number, minimum: 0, maximum: 100 }
 *               pointsExpirationDays: { type: integer, minimum: 0 }
 *               enabled: { type: boolean }
 *     responses:
 *       200:
 *         description: Loyalty configuration updated successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.put(
  '/venues/:venueId/loyalty/config',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  validateRequest(UpdateLoyaltyConfigSchema),
  loyaltyController.updateLoyaltyConfig,
)

// Promociones de lealtad («sello doble», «puntos dobles», «+N»): spec 2026-11-12 §4.1. Pasan por el candado de plan
// LOYALTY_PROGRAM del prefijo `/venues/:venueId/loyalty` (arriba). Sin borrar: terminar guarda `endedAt`.
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/promotions:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Lista las promociones de lealtad del negocio
 *     description: >
 *       Paginado (pageSize por default 50, máximo 100: pedir más devuelve 100) con el total. Cada promoción trae su
 *       estado calculado y los nombres actuales de sus productos o categorías. Orden: startsAt desc, id desc.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: status
 *         in: query
 *         schema: { type: string, enum: [ACTIVE, SCHEDULED, ENDED] }
 *       - name: page
 *         in: query
 *         schema: { type: integer, minimum: 1, maximum: 10000 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: integer, minimum: 1 }
 *     responses:
 *       200: { description: '{ items, total, page, pageSize }' }
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { description: Sin permiso, o el negocio no tiene el plan con el programa de lealtad (LOYALTY_PROGRAM) }
 */
router.get(
  '/venues/:venueId/loyalty/promotions',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(ListLoyaltyPromotionsSchema),
  loyaltyPromotionController.listLoyaltyPromotions,
)
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/promotions:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Crea una promoción de lealtad («sello doble», «puntos dobles», «+N»)
 *     description: >
 *       Las fechas son días del negocio. El inicio no puede ser antes de hoy y nunca empieza antes de guardarse
 *       («desde hoy» creada a las 3 pm empieza a las 3 pm). Máximo 10 activas o programadas por negocio.
 *     security: [{ bearerAuth: [] }]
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
 *             properties:
 *               name: { type: string, maxLength: 80, example: 'Buen Fin sello doble' }
 *               kind: { type: string, enum: [MULTIPLY, ADD] }
 *               multiplier: { type: integer, minimum: 2, maximum: 10, nullable: true }
 *               extraStamps: { type: integer, minimum: 1, maximum: 9, nullable: true }
 *               extraPoints: { type: integer, minimum: 1, maximum: 10000, nullable: true }
 *               startDate: { type: string, format: date, example: '2026-11-13' }
 *               endDate: { type: string, format: date, nullable: true, example: '2026-11-17' }
 *               daysOfWeek: { type: array, items: { type: integer, minimum: 0, maximum: 6 } }
 *               timeFrom: { type: string, nullable: true, example: '16:00' }
 *               timeUntil: { type: string, nullable: true, example: '18:00' }
 *               productIds: { type: array, items: { type: string } }
 *               categoryIds: { type: array, items: { type: string } }
 *               minSpend: { type: number, minimum: 0, maximum: 9999999.99, nullable: true }
 *               limit: { type: string, enum: [NONE, ONCE_PER_DAY, ONCE_PER_PROMOTION] }
 *     responses:
 *       201: { description: La promoción creada }
 *       400: { description: Un valor fuera de rango, fechas inválidas o productos de otro negocio }
 *       409: { description: Ya hay 10 promociones activas o programadas }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { description: Sin permiso, o el negocio no tiene el plan con el programa de lealtad (LOYALTY_PROGRAM) }
 */
router.post(
  '/venues/:venueId/loyalty/promotions',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  validateRequest(CreateLoyaltyPromotionSchema),
  loyaltyPromotionController.createLoyaltyPromotion,
)
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/promotions/{id}:
 *   patch:
 *     tags: [Loyalty Program]
 *     summary: Edita una promoción de lealtad
 *     description: >
 *       Programada: cualquier campo (un campo ausente se queda; null o [] lo limpia). Activa: sólo endDate, que no puede
 *       ser antes de hoy. Terminada: no se edita.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: id
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name: { type: string, maxLength: 80, example: 'Buen Fin sello doble' }
 *               kind: { type: string, enum: [MULTIPLY, ADD] }
 *               multiplier: { type: integer, minimum: 2, maximum: 10, nullable: true }
 *               extraStamps: { type: integer, minimum: 1, maximum: 9, nullable: true }
 *               extraPoints: { type: integer, minimum: 1, maximum: 10000, nullable: true }
 *               startDate: { type: string, format: date, example: '2026-11-13' }
 *               endDate: { type: string, format: date, nullable: true, example: '2026-11-17' }
 *               daysOfWeek: { type: array, items: { type: integer, minimum: 0, maximum: 6 } }
 *               timeFrom: { type: string, nullable: true, example: '16:00' }
 *               timeUntil: { type: string, nullable: true, example: '18:00' }
 *               productIds: { type: array, items: { type: string } }
 *               categoryIds: { type: array, items: { type: string } }
 *               minSpend: { type: number, minimum: 0, maximum: 9999999.99, nullable: true }
 *               limit: { type: string, enum: [NONE, ONCE_PER_DAY, ONCE_PER_PROMOTION] }
 *     responses:
 *       200: { description: La promoción actualizada }
 *       400: { description: Un valor fuera de rango o fechas inválidas }
 *       404: { description: Promoción no encontrada en este negocio }
 *       409: { description: La promoción está activa (sólo cambia su fin) o ya terminó }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { description: Sin permiso, o el negocio no tiene el plan con el programa de lealtad (LOYALTY_PROGRAM) }
 */
router.patch(
  '/venues/:venueId/loyalty/promotions/:id',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  validateRequest(UpdateLoyaltyPromotionSchema),
  loyaltyPromotionController.updateLoyaltyPromotion,
)
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/promotions/{id}/end:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Termina una promoción de lealtad ahora
 *     description: >
 *       Guarda la hora en que se terminó (no se borra). Una venta hecha antes de esa hora sí lleva el bono aunque
 *       sincronice después. Terminar una ya terminada la devuelve igual.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: id
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: La promoción terminada }
 *       404: { description: Promoción no encontrada en este negocio }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { description: Sin permiso, o el negocio no tiene el plan con el programa de lealtad (LOYALTY_PROGRAM) }
 */
router.post(
  '/venues/:venueId/loyalty/promotions/:id/end',
  authenticateTokenMiddleware,
  checkPermission('loyalty:update'),
  validateRequest(LoyaltyPromotionParamsSchema),
  loyaltyPromotionController.endLoyaltyPromotion,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/calculate-points:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Calculate points for a purchase amount
 *     security: [{ bearerAuth: [] }]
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
 *             required: [amount]
 *             properties:
 *               amount: { type: number, minimum: 0 }
 *     responses:
 *       200:
 *         description: Points calculated successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/loyalty/calculate-points',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(CalculatePointsSchema),
  loyaltyController.calculatePoints,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/calculate-discount:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Calculate discount value from points
 *     security: [{ bearerAuth: [] }]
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
 *             required: [points, orderTotal]
 *             properties:
 *               points: { type: integer, minimum: 1 }
 *               orderTotal: { type: number, minimum: 0 }
 *     responses:
 *       200:
 *         description: Discount calculated successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/loyalty/calculate-discount',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(CalculateDiscountSchema),
  loyaltyController.calculateDiscount,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/loyalty/balance:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Get customer's loyalty points balance
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Customer loyalty balance
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customers/:customerId/loyalty/balance',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(LoyaltyParamsSchema),
  loyaltyController.getPointsBalance,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/loyalty/redeem:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Redeem loyalty points for discount
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [points, orderId]
 *             properties:
 *               points: { type: integer, minimum: 1 }
 *               orderId: { type: string }
 *     responses:
 *       200:
 *         description: Points redeemed successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers/:customerId/loyalty/redeem',
  authenticateTokenMiddleware,
  checkPermission('loyalty:redeem'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(RedeemPointsSchema),
  loyaltyController.redeemPoints,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/loyalty/adjust:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Manual point adjustment by staff (corrections, bonuses, penalties)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [points, reason]
 *             properties:
 *               points: { type: integer }
 *               reason: { type: string, minLength: 5, maxLength: 500 }
 *     responses:
 *       200:
 *         description: Points adjusted successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers/:customerId/loyalty/adjust',
  authenticateTokenMiddleware,
  checkPermission('loyalty:adjust'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(AdjustPointsSchema),
  loyaltyController.adjustPoints,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/loyalty/stamps/adjust:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Manual stamp adjustment (leaves the open card at stampsEarned)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [stampsEarned, expectedStampCardId, expectedStampsEarned, expectedVersion, expectedStampsRequired, reason]
 *             properties:
 *               stampsEarned: { type: integer, minimum: 0, maximum: 100 }
 *               expectedStampCardId: { type: string, nullable: true }
 *               expectedStampsEarned: { type: integer, minimum: 0 }
 *               expectedVersion: { type: integer, minimum: 0 }
 *               expectedStampsRequired: { type: integer, minimum: 1 }
 *               reason: { type: string, minLength: 5, maxLength: 500 }
 *     responses:
 *       200:
 *         description: Stamps adjusted successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       409:
 *         description: STAMPS_DISABLED or STAMPS_CHANGED (the card changed since the caller read it)
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/customers/:customerId/loyalty/stamps/adjust',
  authenticateTokenMiddleware,
  checkPermission('loyalty:adjust'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(AdjustStampsSchema),
  loyaltyController.adjustStampsHandler,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/loyalty/transactions:
 *   get:
 *     tags: [Loyalty Program]
 *     summary: Get loyalty transaction history for customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: page
 *         in: query
 *         schema: { type: integer, minimum: 1 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: integer, minimum: 1, maximum: 100 }
 *       - name: type
 *         in: query
 *         schema: { type: string, enum: [EARN, REDEEM, EXPIRE, ADJUST] }
 *     responses:
 *       200:
 *         description: A paginated list of loyalty transactions
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.get(
  '/venues/:venueId/customers/:customerId/loyalty/transactions',
  authenticateTokenMiddleware,
  checkPermission('loyalty:read'),
  validateRequest(
    z.object({
      params: LoyaltyParamsSchema.shape.params,
      query: LoyaltyTransactionsQuerySchema.shape.query,
    }),
  ),
  loyaltyController.getLoyaltyTransactions,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/loyalty/expire-old-points:
 *   post:
 *     tags: [Loyalty Program]
 *     summary: Expire old loyalty points (admin/cron job endpoint)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Old points expired successfully
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 */
router.post(
  '/venues/:venueId/loyalty/expire-old-points',
  authenticateTokenMiddleware,
  checkPermission('loyalty:expire'),
  validateRequest(LoyaltyVenueParamsSchema),
  loyaltyController.expireOldPoints,
)

// ============================================================================
// Discount Routes (Phase 2: Discount System)
// ============================================================================

// Plan-tier gate for the WHOLE dashboard discounts group (management/CRUD): Pro feature
// PROMOTIONS (discounts + coupons). Order-flow discount APPLICATION (TPV applying a discount
// to an order) lives in tpv.routes.ts and is deliberately NOT gated here.
// Grandfathered/demo venues bypass inside the middleware.
router.use('/venues/:venueId/discounts', authenticateTokenMiddleware, checkFeatureAccess('PROMOTIONS'))
router.use('/venues/:venueId/customers/:customerId/discounts', authenticateTokenMiddleware, checkFeatureAccess('PROMOTIONS'))

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts:
 *   get:
 *     tags: [Discounts]
 *     summary: Get all discounts for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: page
 *         in: query
 *         schema: { type: integer, default: 1 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: integer, default: 20 }
 *       - name: search
 *         in: query
 *         schema: { type: string }
 *       - name: type
 *         in: query
 *         schema: { type: string, enum: [PERCENTAGE, FIXED_AMOUNT, COMP] }
 *       - name: scope
 *         in: query
 *         schema: { type: string, enum: [ORDER, ITEM, CATEGORY, MODIFIER, MODIFIER_GROUP, CUSTOMER_GROUP, QUANTITY] }
 *       - name: isAutomatic
 *         in: query
 *         schema: { type: boolean }
 *       - name: active
 *         in: query
 *         schema: { type: boolean }
 *     responses:
 *       200:
 *         description: Paginated list of discounts
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/discounts',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(
    z.object({
      params: DiscountVenueParamsSchema,
      query: getDiscountsQuerySchema,
    }),
  ),
  discountController.getDiscounts,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/stats:
 *   get:
 *     tags: [Discounts]
 *     summary: Get discount statistics for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Discount statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/applied:
 *   get:
 *     tags: [Discounts]
 *     summary: Descuentos aplicados en un periodo, agrupados por motivo, con la lista paginada (encargo f998c8)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { name: venueId, in: path, required: true, schema: { type: string } }
 *       - { name: from, in: query, schema: { type: string }, description: 'AAAA-MM-DD (día del negocio). Sin fechas, los últimos 30 días' }
 *       - { name: to, in: query, schema: { type: string } }
 *       - { name: reason, in: query, schema: { type: string }, description: 'Un motivo exacto, __SIN_MOTIVO__ (alguien lo dio sin motivo) o __AUTOMATICO__ (se puso solo)' }
 *       - { name: page, in: query, schema: { type: integer } }
 *       - { name: pageSize, in: query, schema: { type: integer, maximum: 100 } }
 *     responses:
 *       200: { description: 'totales, porMotivo, rows y pagination' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/discounts/applied',
  authenticateTokenMiddleware,
  // Vive en Reportes del DASHBOARD («Descuentos»): el mismo permiso que los demás reportes y que la tool del MCP.
  checkPermission('reports:read'),
  validateRequest(
    z.object({
      params: DiscountVenueParamsSchema,
      query: appliedDiscountsQuerySchema,
    }),
  ),
  discountController.getAppliedDiscounts,
)

router.get(
  '/venues/:venueId/discounts/stats',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(z.object({ params: DiscountVenueParamsSchema })),
  discountController.getDiscountStats,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/automatic:
 *   get:
 *     tags: [Discounts]
 *     summary: Get all active automatic discounts
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of active automatic discounts
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/discounts/automatic',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(z.object({ params: DiscountVenueParamsSchema })),
  discountController.getActiveAutomaticDiscounts,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/pos-devices:
 *   get:
 *     tags: [Discounts]
 *     summary: Qué aparatos del negocio ya ponen solo un descuento marcado para la caja
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: 'supporting (cuántos ya lo hacen) y notSupporting (name, platform, brand, appVersion)' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
// Antes de `/:discountId`: si no, «pos-devices» se lee como el id de un descuento.
router.get(
  '/venues/:venueId/discounts/pos-devices',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(z.object({ params: DiscountVenueParamsSchema })),
  discountController.getDiscountPosDevices,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/{discountId}:
 *   get:
 *     tags: [Discounts]
 *     summary: Get single discount by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: discountId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Discount details
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/discounts/:discountId',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(z.object({ params: discountParamsSchema })),
  discountController.getDiscountById,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts:
 *   post:
 *     tags: [Discounts]
 *     summary: Create a new discount
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/CreateDiscount' }
 *     responses:
 *       201:
 *         description: Discount created successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/discounts',
  authenticateTokenMiddleware,
  checkPermission('discounts:create'),
  validateRequest(
    z.object({
      params: DiscountVenueParamsSchema,
      body: createDiscountBodySchema,
    }),
  ),
  discountController.createDiscount,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/{discountId}:
 *   put:
 *     tags: [Discounts]
 *     summary: Update a discount
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: discountId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/UpdateDiscount' }
 *     responses:
 *       200:
 *         description: Discount updated successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.put(
  '/venues/:venueId/discounts/:discountId',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  validateRequest(
    z.object({
      params: discountParamsSchema,
      body: updateDiscountBodySchema,
    }),
  ),
  discountController.updateDiscount,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/{discountId}:
 *   delete:
 *     tags: [Discounts]
 *     summary: Delete a discount
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: discountId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Discount deleted successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.delete(
  '/venues/:venueId/discounts/:discountId',
  authenticateTokenMiddleware,
  checkPermission('discounts:delete'),
  validateRequest(z.object({ params: discountParamsSchema })),
  discountController.deleteDiscount,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/{discountId}/clone:
 *   post:
 *     tags: [Discounts]
 *     summary: Clone a discount
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: discountId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       201:
 *         description: Discount cloned successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/discounts/:discountId/clone',
  authenticateTokenMiddleware,
  checkPermission('discounts:create'),
  validateRequest(z.object({ params: discountParamsSchema })),
  discountController.cloneDiscount,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/{discountId}/customers:
 *   post:
 *     tags: [Discounts]
 *     summary: Assign a discount to a customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: discountId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [customerId]
 *             properties:
 *               customerId: { type: string }
 *               validFrom: { type: string, format: date-time }
 *               validUntil: { type: string, format: date-time }
 *               maxUses: { type: integer }
 *     responses:
 *       201:
 *         description: Discount assigned to customer
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/discounts/:discountId/customers',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  validateRequest(
    z.object({
      params: discountParamsSchema,
      body: assignDiscountToCustomerBodySchema,
    }),
  ),
  discountController.assignDiscountToCustomer,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/discounts/{discountId}/customers/{customerId}:
 *   delete:
 *     tags: [Discounts]
 *     summary: Remove a discount from a customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: discountId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Discount removed from customer
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.delete(
  '/venues/:venueId/discounts/:discountId/customers/:customerId',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  fichaJuntadaTrasPermiso, // hz:95925cb6:D13: después del permiso (Codex r6 #4)
  validateRequest(
    z.object({
      params: z.object({
        venueId: z.string().min(1),
        discountId: z.string().min(1),
        customerId: z.string().min(1),
      }),
    }),
  ),
  discountController.removeDiscountFromCustomer,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/customers/{customerId}/discounts:
 *   get:
 *     tags: [Discounts]
 *     summary: Get all discounts assigned to a customer
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: customerId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of customer's assigned discounts
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/customers/:customerId/discounts',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(
    z.object({
      params: z.object({
        venueId: z.string().min(1),
        customerId: z.string().min(1),
      }),
    }),
  ),
  discountController.getCustomerDiscounts,
)

// ============================================================================
// Promotion Routes (combos, bundles, 2x1) — tier PRO 'PROMOTIONS'
// El gate de plan va al GRUPO, igual que discounts. checkPermission por ruta
// corre DESPUÉS del auth del use() — el 403 de plan sólo lo ve un miembro.
// ============================================================================
router.use('/venues/:venueId/promotions', authenticateTokenMiddleware, checkFeatureAccess('PROMOTIONS'))

router.get(
  '/venues/:venueId/promotions',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(z.object({ params: promotionVenueParamsSchema, query: getPromotionsQuerySchema })),
  promotionDashboardController.getPromotions,
)

router.post(
  '/venues/:venueId/promotions',
  authenticateTokenMiddleware,
  checkPermission('discounts:create'),
  validateRequest(z.object({ params: promotionVenueParamsSchema, body: createPromotionBodySchema })),
  promotionDashboardController.createPromotion,
)

router.get(
  '/venues/:venueId/promotions/:promotionId',
  authenticateTokenMiddleware,
  checkPermission('discounts:read'),
  validateRequest(z.object({ params: promotionParamsSchema })),
  promotionDashboardController.getPromotionById,
)

router.put(
  '/venues/:venueId/promotions/:promotionId',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  validateRequest(z.object({ params: promotionParamsSchema, body: updatePromotionBodySchema })),
  promotionDashboardController.updatePromotion,
)

router.post(
  '/venues/:venueId/promotions/:promotionId/publish',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  validateRequest(z.object({ params: promotionParamsSchema })),
  promotionDashboardController.publishPromotion,
)

router.post(
  '/venues/:venueId/promotions/:promotionId/archive',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  validateRequest(z.object({ params: promotionParamsSchema })),
  promotionDashboardController.archivePromotion,
)

router.post(
  '/venues/:venueId/promotions/:promotionId/unarchive',
  authenticateTokenMiddleware,
  checkPermission('discounts:update'),
  validateRequest(z.object({ params: promotionParamsSchema })),
  promotionDashboardController.unarchivePromotion,
)

router.delete(
  '/venues/:venueId/promotions/:promotionId',
  authenticateTokenMiddleware,
  checkPermission('discounts:delete'),
  validateRequest(z.object({ params: promotionParamsSchema })),
  promotionDashboardController.deletePromotion,
)

// ============================================================================
// Coupon Routes (Phase 2: Coupon System)
// ============================================================================

// Plan-tier gate for the WHOLE dashboard coupons group (management/CRUD + validate/redeem
// from the dashboard): Pro feature PROMOTIONS — same code as discounts.
// Grandfathered/demo venues bypass inside the middleware.
router.use('/venues/:venueId/coupons', authenticateTokenMiddleware, checkFeatureAccess('PROMOTIONS'))

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons:
 *   get:
 *     tags: [Coupons]
 *     summary: Get all coupon codes for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: page
 *         in: query
 *         schema: { type: integer, default: 1 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: integer, default: 20 }
 *       - name: search
 *         in: query
 *         schema: { type: string }
 *       - name: discountId
 *         in: query
 *         schema: { type: string }
 *       - name: active
 *         in: query
 *         schema: { type: boolean }
 *     responses:
 *       200:
 *         description: Paginated list of coupon codes
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/coupons',
  authenticateTokenMiddleware,
  checkPermission('coupons:read'),
  validateRequest(
    z.object({
      params: CouponVenueParamsSchema,
      query: getCouponsQuerySchema,
    }),
  ),
  couponController.getCouponCodes,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/stats:
 *   get:
 *     tags: [Coupons]
 *     summary: Get coupon statistics for a venue
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Coupon statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/coupons/stats',
  authenticateTokenMiddleware,
  checkPermission('coupons:read'),
  validateRequest(z.object({ params: CouponVenueParamsSchema })),
  couponController.getCouponStats,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/redemptions:
 *   get:
 *     tags: [Coupons]
 *     summary: Get coupon redemption history
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: page
 *         in: query
 *         schema: { type: integer, default: 1 }
 *       - name: pageSize
 *         in: query
 *         schema: { type: integer, default: 20 }
 *       - name: couponId
 *         in: query
 *         schema: { type: string }
 *       - name: customerId
 *         in: query
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Paginated list of redemptions
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/coupons/redemptions',
  authenticateTokenMiddleware,
  checkPermission('coupons:read'),
  validateRequest(
    z.object({
      params: CouponVenueParamsSchema,
      query: getRedemptionsQuerySchema,
    }),
  ),
  couponController.getCouponRedemptions,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/validate:
 *   post:
 *     tags: [Coupons]
 *     summary: Validate a coupon code
 *     security: [{ bearerAuth: [] }]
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
 *             required: [code]
 *             properties:
 *               code: { type: string }
 *               orderTotal: { type: number }
 *               customerId: { type: string }
 *     responses:
 *       200:
 *         description: Coupon validation result
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/coupons/validate',
  authenticateTokenMiddleware,
  checkPermission('coupons:read'),
  validateRequest(
    z.object({
      params: CouponVenueParamsSchema,
      body: validateCouponBodySchema,
    }),
  ),
  couponController.validateCouponCode,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/bulk-generate:
 *   post:
 *     tags: [Coupons]
 *     summary: Bulk generate coupon codes
 *     security: [{ bearerAuth: [] }]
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
 *             required: [discountId, quantity]
 *             properties:
 *               discountId: { type: string }
 *               prefix: { type: string }
 *               quantity: { type: integer, minimum: 1, maximum: 1000 }
 *               codeLength: { type: integer, minimum: 4, maximum: 20 }
 *               maxUsesPerCode: { type: integer }
 *               maxUsesPerCustomer: { type: integer }
 *               validFrom: { type: string, format: date-time }
 *               validUntil: { type: string, format: date-time }
 *     responses:
 *       201:
 *         description: Coupon codes generated successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/coupons/bulk-generate',
  authenticateTokenMiddleware,
  checkPermission('coupons:create'),
  validateRequest(
    z.object({
      params: CouponVenueParamsSchema,
      body: bulkGenerateCouponsBodySchema,
    }),
  ),
  couponController.bulkGenerateCoupons,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/{couponId}:
 *   get:
 *     tags: [Coupons]
 *     summary: Get single coupon code by ID
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: couponId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Coupon code details
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/coupons/:couponId',
  authenticateTokenMiddleware,
  checkPermission('coupons:read'),
  validateRequest(z.object({ params: couponParamsSchema })),
  couponController.getCouponCodeById,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons:
 *   post:
 *     tags: [Coupons]
 *     summary: Create a new coupon code
 *     security: [{ bearerAuth: [] }]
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
 *             required: [discountId, code]
 *             properties:
 *               discountId: { type: string }
 *               code: { type: string }
 *               maxUses: { type: integer }
 *               maxUsesPerCustomer: { type: integer }
 *               minPurchaseAmount: { type: number }
 *               validFrom: { type: string, format: date-time }
 *               validUntil: { type: string, format: date-time }
 *               active: { type: boolean }
 *     responses:
 *       201:
 *         description: Coupon code created successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/coupons',
  authenticateTokenMiddleware,
  checkPermission('coupons:create'),
  validateRequest(
    z.object({
      params: CouponVenueParamsSchema,
      body: createCouponBodySchema,
    }),
  ),
  couponController.createCouponCode,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/{couponId}:
 *   put:
 *     tags: [Coupons]
 *     summary: Update a coupon code
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: couponId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               code: { type: string }
 *               maxUses: { type: integer }
 *               maxUsesPerCustomer: { type: integer }
 *               minPurchaseAmount: { type: number }
 *               validFrom: { type: string, format: date-time }
 *               validUntil: { type: string, format: date-time }
 *               active: { type: boolean }
 *     responses:
 *       200:
 *         description: Coupon code updated successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.put(
  '/venues/:venueId/coupons/:couponId',
  authenticateTokenMiddleware,
  checkPermission('coupons:update'),
  validateRequest(
    z.object({
      params: couponParamsSchema,
      body: updateCouponBodySchema,
    }),
  ),
  couponController.updateCouponCode,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/{couponId}:
 *   delete:
 *     tags: [Coupons]
 *     summary: Delete a coupon code
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: couponId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       204:
 *         description: Coupon code deleted successfully
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.delete(
  '/venues/:venueId/coupons/:couponId',
  authenticateTokenMiddleware,
  checkPermission('coupons:delete'),
  validateRequest(z.object({ params: couponParamsSchema })),
  couponController.deleteCouponCode,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/coupons/{couponId}/redeem:
 *   post:
 *     tags: [Coupons]
 *     summary: Record a coupon redemption
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *       - name: couponId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [orderId, amountSaved]
 *             properties:
 *               orderId: { type: string }
 *               amountSaved: { type: number }
 *               customerId: { type: string }
 *     responses:
 *       201:
 *         description: Redemption recorded successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/coupons/:couponId/redeem',
  authenticateTokenMiddleware,
  checkPermission('coupons:redeem'),
  validateRequest(
    z.object({
      params: couponParamsSchema,
      body: recordRedemptionBodySchema,
    }),
  ),
  couponController.recordRedemption,
)

// ============================================================================
// Venue Role Config Routes (Custom Role Display Names)
// ============================================================================
// Allows venues to customize role display names while keeping
// the internal StaffRole enum for type safety.
// Example: CASHIER -> "Promotor" for events businesses
// ============================================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-config:
 *   get:
 *     tags: [Venue Settings]
 *     summary: Get all role configs for a venue (with defaults for unconfigured roles)
 *     description: |
 *       Returns ALL roles with custom display names if configured, or defaults if not.
 *       Useful for displaying role names in UI (e.g., CASHIER -> "Promotor").
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of role configs for all roles
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 configs:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       role: { type: string, enum: [SUPERADMIN, OWNER, ADMIN, MANAGER, CASHIER, WAITER, KITCHEN, HOST, VIEWER] }
 *                       displayName: { type: string }
 *                       description: { type: string, nullable: true }
 *                       icon: { type: string, nullable: true }
 *                       color: { type: string, nullable: true }
 *                       isActive: { type: boolean }
 *                       sortOrder: { type: integer }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/role-config',
  authenticateTokenMiddleware,
  checkPermission('role-config:read'),
  validateRequest(RoleConfigParamsSchema),
  venueRoleConfigController.getRoleConfigs,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-config:
 *   put:
 *     tags: [Venue Settings]
 *     summary: Update role configs for a venue (bulk upsert)
 *     description: |
 *       Creates new role configs or updates existing ones.
 *       SUPERADMIN role cannot be renamed (will be skipped).
 *     security: [{ bearerAuth: [] }]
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
 *             required: [configs]
 *             properties:
 *               configs:
 *                 type: array
 *                 items:
 *                   type: object
 *                   required: [role, displayName]
 *                   properties:
 *                     role: { type: string, enum: [OWNER, ADMIN, MANAGER, CASHIER, WAITER, KITCHEN, HOST, VIEWER] }
 *                     displayName: { type: string, minLength: 1, maxLength: 50 }
 *                     description: { type: string, maxLength: 200 }
 *                     icon: { type: string, maxLength: 50 }
 *                     color: { type: string, pattern: '^#[0-9A-Fa-f]{6}$' }
 *                     isActive: { type: boolean }
 *                     sortOrder: { type: integer, minimum: 0, maximum: 100 }
 *                     showAsSeller: { type: boolean, description: "¿Este rol aparece como vendedor en el POS? Default true" }
 *     responses:
 *       200:
 *         description: Role configs updated successfully
 *       400: { $ref: '#/components/responses/BadRequestError' }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/role-config',
  authenticateTokenMiddleware,
  checkPermission('role-config:update'),
  validateRequest(
    z.object({
      params: RoleConfigParamsSchema.shape.params,
      body: UpdateRoleConfigsSchema.shape.body,
    }),
  ),
  venueRoleConfigController.updateRoleConfigs,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/role-config:
 *   delete:
 *     tags: [Venue Settings]
 *     summary: Reset all role configs to defaults for a venue
 *     description: |
 *       Deletes all custom role configs for the venue.
 *       All roles will return to their default display names.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - name: venueId
 *         in: path
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Role configs reset to defaults
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.delete(
  '/venues/:venueId/role-config',
  authenticateTokenMiddleware,
  checkPermission('role-config:update'),
  validateRequest(RoleConfigParamsSchema),
  venueRoleConfigController.resetRoleConfigs,
)

// ============================================================================
// VENUE SETTINGS ENDPOINTS
// Configure venue operational settings (TPV screens, inventory, payments, etc.)
// ============================================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settings:
 *   get:
 *     tags: [Venue Settings]
 *     summary: Get all venue settings
 *     description: Returns all venue settings including operations, inventory, payment, and TPV configuration.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Venue settings
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/settings',
  authenticateTokenMiddleware,
  checkPermission('venues:read'),
  venueSettingsController.getVenueSettings,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settings:
 *   put:
 *     tags: [Venue Settings]
 *     summary: Update venue settings
 *     description: Updates venue settings. Only provided fields are updated.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               tpvShowReviewScreen: { type: boolean, description: Show review screen after payment }
 *               tpvShowTipScreen: { type: boolean, description: Show tip selection screen }
 *               tpvShowReceiptScreen: { type: boolean, description: Show receipt options screen }
 *               tpvDefaultTipPercentage: { type: integer, nullable: true, description: Pre-select tip percentage }
 *     responses:
 *       200:
 *         description: Updated venue settings
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/settings',
  authenticateTokenMiddleware,
  checkPermission('venues:update'),
  validateRequest(UpdateVenueSettingsSchema),
  venueSettingsController.updateVenueSettings,
)

/**
 * GET /api/v1/dashboard/venues/{venueId}/settings/cash-rounding-preview
 * Redondeo de efectivo: la vista previa con las ventas del negocio (últimos 30 días, aproximada). Sólo lectura, una agregación
 * acotada. Mismo permiso que editar los ajustes: la ve quien puede cambiar el modo.
 */
router.get(
  '/venues/:venueId/settings/cash-rounding-preview',
  authenticateTokenMiddleware,
  checkPermission('venues:update'),
  venueSettingsController.getCashRoundingPreview,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settings/tpv:
 *   get:
 *     tags: [Venue Settings]
 *     summary: Get TPV-specific settings
 *     description: Returns only TPV-related settings for the Android terminal app.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: TPV settings
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 showReviewScreen: { type: boolean }
 *                 showTipScreen: { type: boolean }
 *                 showReceiptScreen: { type: boolean }
 *                 defaultTipPercentage: { type: integer, nullable: true }
 *                 tipSuggestions: { type: array, items: { type: integer } }
 *                 requirePinLogin: { type: boolean }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.get(
  '/venues/:venueId/settings/tpv',
  authenticateTokenMiddleware,
  checkPermission('venues:read'),
  venueSettingsController.getTpvSettings,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/settings/tpv:
 *   put:
 *     tags: [Venue Settings]
 *     summary: Update TPV-specific settings
 *     description: Updates only TPV-related settings (review screen, tip screen, etc.)
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               showReviewScreen: { type: boolean, description: Show review screen after payment }
 *               showTipScreen: { type: boolean, description: Show tip selection screen }
 *               showReceiptScreen: { type: boolean, description: Show receipt options screen }
 *               defaultTipPercentage: { type: integer, nullable: true, description: Pre-select tip percentage (0-100) }
 *     responses:
 *       200:
 *         description: Updated TPV settings
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { $ref: '#/components/responses/ForbiddenError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.put(
  '/venues/:venueId/settings/tpv',
  authenticateTokenMiddleware,
  checkPermission('venues:update'),
  validateRequest(UpdateTpvSettingsSchema),
  venueSettingsController.updateTpvSettings,
)

// ============================================================
// CREDIT OFFER ROUTES (Client-facing)
// ============================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/credit-offer:
 *   get:
 *     tags: [Credit Offers]
 *     summary: Get pending credit offer for venue
 *     description: Returns any pending credit offer for the venue. Does NOT expose credit scores.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Credit offer status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 hasOffer: { type: boolean }
 *                 offer:
 *                   type: object
 *                   nullable: true
 *                   properties:
 *                     id: { type: string }
 *                     offerAmount: { type: number }
 *                     factorRate: { type: number }
 *                     totalRepayment: { type: number }
 *                     repaymentPercent: { type: number }
 *                     estimatedTermDays: { type: integer }
 *                     expiresAt: { type: string, format: date-time }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/credit-offer',
  authenticateTokenMiddleware,
  checkPermission('settlements:read'),
  creditOfferController.getPendingOffer,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/credit-offer/{offerId}/interest:
 *   post:
 *     tags: [Credit Offers]
 *     summary: Express interest in credit offer
 *     description: Registers venue's interest in the credit offer. Triggers follow-up process.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: offerId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Interest registered
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/credit-offer/:offerId/interest',
  authenticateTokenMiddleware,
  checkPermission('settlements:write'),
  creditOfferController.expressInterest,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/credit-offer/{offerId}/decline:
 *   post:
 *     tags: [Credit Offers]
 *     summary: Decline credit offer
 *     description: Declines the credit offer. Venue can receive new offers in the future.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: offerId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason: { type: string, description: Optional reason for declining }
 *     responses:
 *       200:
 *         description: Offer declined
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { $ref: '#/components/responses/NotFoundError' }
 */
router.post(
  '/venues/:venueId/credit-offer/:offerId/decline',
  authenticateTokenMiddleware,
  checkPermission('settlements:write'),
  creditOfferController.declineOffer,
)

// ============================================================
// SALE VERIFICATION ROUTES (Dashboard - Sales Report)
// ============================================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/sale-verifications:
 *   get:
 *     tags: [Sale Verifications]
 *     summary: List sale verifications with staff and payment details
 *     description: Returns paginated list of sale verifications for the Sales Report dashboard
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: pageSize
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: pageNumber
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [PENDING, COMPLETED, FAILED] }
 *       - in: query
 *         name: staffId
 *         schema: { type: string }
 *       - in: query
 *         name: fromDate
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: toDate
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: List of sale verifications
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/sale-verifications',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('payments:read'),
  saleVerificationController.listSaleVerifications,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/sale-verifications/summary:
 *   get:
 *     tags: [Sale Verifications]
 *     summary: Get sale verifications summary statistics
 *     description: Returns summary metrics for the Sales Report dashboard cards
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: fromDate
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: toDate
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: Summary statistics
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/sale-verifications/summary',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('payments:read'),
  saleVerificationController.getSaleVerificationsSummary,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/sale-verifications/daily:
 *   get:
 *     tags: [Sale Verifications]
 *     summary: Get daily sales data for charts
 *     description: Returns daily aggregated sales data for revenue/volume charts
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: fromDate
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: toDate
 *         schema: { type: string, format: date }
 *     responses:
 *       200:
 *         description: Daily sales data
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/sale-verifications/daily',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('payments:read'),
  saleVerificationController.getDailySalesData,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/sale-verifications/staff:
 *   get:
 *     tags: [Sale Verifications]
 *     summary: Get staff list with verification counts
 *     description: Returns staff members who have sale verifications for filter dropdown
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Staff list with verification counts
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/sale-verifications/staff',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('payments:read'),
  saleVerificationController.getStaffWithVerifications,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/sale-verifications/{id}/review:
 *   patch:
 *     tags: [Sale Verifications]
 *     summary: Approve or reject a sale verification (back-office documentation review)
 *     description: |
 *       Used by PlayTelecom back-office to confirm Walmart documentation (vinculación + portabilidad).
 *       Emits `sale-verification.reviewed` socket event to the promoter so their TPV refreshes.
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision]
 *             properties:
 *               decision:
 *                 type: string
 *                 enum: [APPROVE, REJECT]
 *               rejectionReasons:
 *                 type: array
 *                 items:
 *                   type: string
 *                   enum: [REVIEW_PORTABILIDAD, REVIEW_DUPLICATE_VINCULACION, OTHER]
 *               reviewNotes:
 *                 type: string
 *     responses:
 *       200: { description: Verification reviewed }
 *       400: { description: Invalid decision or missing rejection reason }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       403: { description: Verification belongs to another venue }
 *       404: { description: Verification not found }
 *       409: { description: Verification already reviewed }
 */
router.patch(
  '/venues/:venueId/sale-verifications/:id/review',
  authenticateTokenMiddleware,
  requireSerializedInventoryVenue,
  checkPermission('sale-verifications:review'),
  saleVerificationController.reviewSaleVerification,
)

// ==========================================
// TPV MESSAGES - Dashboard → Terminal messaging
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/messages:
 *   post:
 *     tags: [TPV Messages]
 *     summary: Create and send a message to TPV terminals
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [type, title, body, targetType]
 *             properties:
 *               type: { type: string, enum: [ANNOUNCEMENT, SURVEY, ACTION] }
 *               title: { type: string }
 *               body: { type: string }
 *               priority: { type: string, enum: [LOW, NORMAL, HIGH, URGENT] }
 *               requiresAck: { type: boolean }
 *               surveyOptions: { type: array, items: { type: string } }
 *               surveyMultiSelect: { type: boolean }
 *               actionLabel: { type: string }
 *               actionType: { type: string }
 *               targetType: { type: string, enum: [ALL_TERMINALS, SPECIFIC_TERMINALS] }
 *               targetTerminalIds: { type: array, items: { type: string } }
 *               expiresAt: { type: string, format: date-time }
 *     responses:
 *       201: { description: Message created and sent }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.post(
  '/venues/:venueId/messages',
  authenticateTokenMiddleware,
  checkPermission('tpv-messages:send'),
  tpvMessageController.createMessage,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/messages:
 *   get:
 *     tags: [TPV Messages]
 *     summary: List messages for a venue (paginated)
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [ACTIVE, EXPIRED, CANCELLED] }
 *       - in: query
 *         name: type
 *         schema: { type: string, enum: [ANNOUNCEMENT, SURVEY, ACTION] }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: offset
 *         schema: { type: integer, default: 0 }
 *     responses:
 *       200: { description: Paginated message list }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get('/venues/:venueId/messages', authenticateTokenMiddleware, checkPermission('tpv-messages:read'), tpvMessageController.getMessages)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/messages/{messageId}:
 *   get:
 *     tags: [TPV Messages]
 *     summary: Get a message with delivery status details
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Message with delivery details }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { description: Message not found }
 */
router.get(
  '/venues/:venueId/messages/:messageId',
  authenticateTokenMiddleware,
  checkPermission('tpv-messages:read'),
  tpvMessageController.getMessage,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/messages/{messageId}/responses:
 *   get:
 *     tags: [TPV Messages]
 *     summary: Get survey responses for a message
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Survey responses }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { description: Message not found }
 */
router.get(
  '/venues/:venueId/messages/:messageId/responses',
  authenticateTokenMiddleware,
  checkPermission('tpv-messages:read'),
  tpvMessageController.getMessageResponses,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/messages/{messageId}:
 *   delete:
 *     tags: [TPV Messages]
 *     summary: Cancel an active message
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: venueId
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: messageId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Message cancelled }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 *       404: { description: Message not found }
 */
router.delete(
  '/venues/:venueId/messages/:messageId',
  authenticateTokenMiddleware,
  checkPermission('tpv-messages:send'),
  tpvMessageController.cancelMessage,
)

// ---- Venue Chat (WhatsApp relay) admin endpoints ----
// venues:manage gates the same admin actions as suspend/close/update — these
// are venue-config mutations, not casual reads. Status read uses venues:read.
router.post(
  '/venues/:venueId/chat/activation',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  venueChatDashController.postActivation,
)
router.get(
  '/venues/:venueId/chat/status',
  authenticateTokenMiddleware,
  checkPermission('venues:read'),
  venueChatDashController.getChatStatus,
)
router.post(
  '/venues/:venueId/chat/deactivate',
  authenticateTokenMiddleware,
  checkPermission('venues:manage'),
  venueChatDashController.deactivate,
)

// ==========================================
// TENDER TYPES (tipos de pago personalizados — VenueTenderType catalog, slice A1)
// NOT /payment-methods: that path already means Stripe billing cards.
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tender-types:
 *   get:
 *     tags: [TenderTypes]
 *     summary: List the venue tender-type catalog (system + custom, incl. disabled)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Tender type catalog }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/tender-types',
  authenticateTokenMiddleware,
  checkPermission('tender-types:read'),
  validateRequest(z.object({ params: tenderTypeVenueParamsSchema })),
  tenderTypeController.listTenderTypes,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tender-types/commissions:
 *   get:
 *     tags: [Dashboard - Tender Types]
 *     summary: Comisiones pagadas por tipo de pago
 *     description: >
 *       Suma la comisión CONGELADA en cada cobro (nunca recalcula con el porcentaje de hoy).
 *       Rango opcional from/to en formato YYYY-MM-DD, interpretado en la zona del negocio.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Reporte de comisiones por tipo }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/tender-types/commissions',
  authenticateTokenMiddleware,
  checkPermission('tender-types:read'),
  validateRequest(z.object({ params: tenderTypeVenueParamsSchema })),
  tenderTypeController.getTenderCommissions,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tender-types:
 *   post:
 *     tags: [TenderTypes]
 *     summary: Create a custom tender type (baseMethod is always OTHER, server-enforced)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Created tender type }
 *       409: { description: Duplicate name in this venue }
 */
router.post(
  '/venues/:venueId/tender-types',
  authenticateTokenMiddleware,
  checkPermission('tender-types:manage'),
  validateRequest(z.object({ params: tenderTypeVenueParamsSchema, body: createTenderTypeBodySchema })),
  tenderTypeController.createTenderType,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/tender-types/{tenderTypeId}:
 *   patch:
 *     tags: [TenderTypes]
 *     summary: Update a tender type (optimistic via expectedRevision; 409 on stale editor)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Updated tender type }
 *       409: { description: Revision changed underneath the editor }
 */
router.patch(
  '/venues/:venueId/tender-types/:tenderTypeId',
  authenticateTokenMiddleware,
  checkPermission('tender-types:manage'),
  validateRequest(z.object({ params: tenderTypeParamsSchema, body: updateTenderTypeBodySchema })),
  tenderTypeController.updateTenderType,
)

// ==========================================
// COBROS POR SERVICIO (hz:bbceb700:D9): el catálogo. Va con Servicio de mesas (founder, 23-dic: «a»).
// La lista no pide el plan: quien bajó de plan sigue viendo lo suyo.
// ==========================================

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/service-charges:
 *   get:
 *     tags: [ServiceCharges]
 *     summary: Cobros por servicio de la sucursal, encendidos y apagados
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Catálogo }
 *       401: { $ref: '#/components/responses/UnauthorizedError' }
 */
router.get(
  '/venues/:venueId/service-charges',
  authenticateTokenMiddleware,
  checkPermission('service-charges:read'),
  validateRequest(z.object({ params: serviceChargeVenueParamsSchema })),
  serviceChargeController.listServiceCharges,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/service-charges:
 *   post:
 *     tags: [ServiceCharges]
 *     summary: Dar de alta un cobro por servicio
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Creado }
 *       409: { description: Ya hay uno encendido con ese nombre }
 */
router.post(
  '/venues/:venueId/service-charges',
  authenticateTokenMiddleware,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('service-charges:manage'),
  validateRequest(z.object({ params: serviceChargeVenueParamsSchema, body: createServiceChargeBodySchema })),
  serviceChargeController.createServiceCharge,
)

/**
 * @openapi
 * /api/v1/dashboard/venues/{venueId}/service-charges/{serviceChargeId}:
 *   patch:
 *     tags: [ServiceCharges]
 *     summary: Cambiar, encender o apagar un cobro por servicio (409 si alguien más lo cambió)
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Actualizado }
 *       409: { description: Alguien más lo cambió, o el nombre ya está en uso }
 */
router.patch(
  '/venues/:venueId/service-charges/:serviceChargeId',
  authenticateTokenMiddleware,
  checkFeatureAccess('TABLE_SERVICE'),
  checkPermission('service-charges:manage'),
  validateRequest(z.object({ params: serviceChargeParamsSchema, body: updateServiceChargeBodySchema })),
  serviceChargeController.updateServiceCharge,
)

export default router
