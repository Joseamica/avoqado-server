import { Router } from 'express'
import { confirmacionDePosicionesSchema } from '../../services/shared/candadoDePosiciones'
import * as superadminController from '../../controllers/dashboard/superadmin.controller'
import * as costManagementController from '../../controllers/dashboard/cost-management.controller'
import * as venuePaymentReadinessController from '../../controllers/dashboard/venuePaymentReadiness.controller'
import * as venuesSuperadminController from '../../controllers/dashboard/venues.superadmin.controller'
import * as serverMetricsController from '../../controllers/dashboard/serverMetrics.controller'
import * as platformSettingsController from '../../controllers/superadmin/platformSettings.controller'
import * as ecommerceMerchantsSuperadminController from '../../controllers/superadmin/ecommerceMerchants.superadmin.controller'

import { validateRequest } from '../../middlewares/validation'
import { zTimezoneBase } from '../../utils/sanitizeTimezone'

import { z } from 'zod'
import { VenueType, FeeType, TerminalType, EntityType, SettlementDayType, StaffRole } from '@prisma/client'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { authorizeRole } from '@/middlewares/authorizeRole.middleware'

// Import payment provider routes
import paymentProviderRoutes from '../superadmin/paymentProvider.routes'
import merchantAccountRoutes from '../superadmin/merchantAccount.routes'
import providerCostStructureRoutes from '../superadmin/providerCostStructure.routes'
import venuePricingRoutes from '../superadmin/venuePricing.routes'
import paymentAnalyticsRoutes from '../superadmin/paymentAnalytics.routes'
import webhookRoutes from '../superadmin/webhook.routes'
import kycReviewRoutes from '../superadmin/kycReview.routes'
import settlementConfigRoutes from '../superadmin/settlementConfiguration.routes'
import terminalRoutes from '../superadmin/terminal.routes'
import moduleRoutes from '../superadmin/module.routes'
import organizationRoutes from '../superadmin/organization.routes'
import pushNotificationsRoutes from '../superadmin/pushNotifications.routes'
import marketingRoutes from '../superadmin/marketing.routes'
import staffRoutes from '../superadmin/staff.routes'
import trainingRoutes from '../superadmin/training.routes'
import aggregatorRoutes from '../superadmin/aggregator.routes'
import balanceProviderRoutes from '../superadmin/balanceProvider.routes'
import merchantRevenueShareRoutes from '../superadmin/merchantRevenueShare.routes'
import venueCommissionRoutes from '../superadmin/venueCommission.routes'

// Import cost management validation schemas
import {
  profitMetricsQuerySchema,
  monthlyProfitsQuerySchema,
  transactionCostsQuerySchema,
  recalculateProfitsSchema,
  providerCostStructureSchema,
  venuePricingStructureSchema,
  updateMonthlyProfitStatusSchema,
  exportProfitDataQuerySchema,
  providerCostStructuresQuerySchema,
  venuePricingStructuresQuerySchema,
  merchantAccountsQuerySchema,
} from '../../schemas/dashboard/cost-management.schema'

const router = Router()

// All superadmin routes require authentication
router.use(authenticateTokenMiddleware)
// And must have system:manage permission (SUPERADMIN only en los permisos por default; se puede prestar, por eso el rol abajo)
router.use(checkPermission('system:manage'))
// 🔴 Y el ROL SUPERADMIN, leído de la base (`rolVigente`). `system:manage` es un PERMISO que se puede prestar (una fila de
// `VenueRolePermission`, o copiada al duplicar un negocio): con él solo, una dueña entraba a todo este montaje de plataforma.
// Igual que el montaje nuevo `/api/v1/superadmin/*` (Codex, 21-nov; encargo fc9c53).
router.use(authorizeRole([StaffRole.SUPERADMIN]))

// Schema for venue status change
const changeVenueStatusSchema = z.object({
  body: z.object({
    status: z.enum(['LIVE_DEMO', 'TRIAL', 'ONBOARDING', 'PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED']),
    reason: z.string().optional(),
  }),
})

// Schema for venue suspension
const suspendVenueSchema = z.object({
  body: z.object({
    reason: z.string().min(10, 'El motivo de la suspensión debe tener al menos 10 caracteres'),
  }),
})

// Schema for granting DB-only trial
const grantTrialSchema = z.object({
  body: z.object({
    trialDays: z.number().int().min(1, 'La prueba debe ser de al menos 1 día').max(365, 'La prueba no puede exceder los 365 días'),
  }),
})

// ───── Plan-admin schemas (superadmin plan actions — Spanish messages surface to users)

// Schema for toggling a venue's GRANDFATHERED status
const setPlanGrandfatheredSchema = z.object({
  body: z.object({
    grandfathered: z.boolean({
      required_error: 'El campo "grandfathered" es requerido',
      invalid_type_error: 'El campo "grandfathered" debe ser un booleano (true o false)',
    }),
  }),
})

// Schema for assigning a COMP base plan (FREE removes the plan)
const assignCompPlanSchema = z.object({
  body: z.object({
    tier: z.enum(['FREE', 'PRO', 'PREMIUM'], {
      required_error: 'El campo "tier" es requerido',
      invalid_type_error: 'El tier debe ser uno de: FREE, PRO o PREMIUM',
      message: 'El tier debe ser uno de: FREE, PRO o PREMIUM',
    }),
  }),
})

// Schema for extending a base-plan TRIAL (only PRO/PREMIUM carry a trial)
const extendPlanTrialSchema = z.object({
  body: z.object({
    tier: z.enum(['PRO', 'PREMIUM'], {
      required_error: 'El campo "tier" es requerido',
      invalid_type_error: 'El tier debe ser PRO o PREMIUM',
      message: 'El tier debe ser PRO o PREMIUM',
    }),
    days: z
      .number({
        required_error: 'El campo "days" es requerido',
        invalid_type_error: 'Los días deben ser un número',
      })
      .int('Los días deben ser un número entero')
      .min(1, 'La prueba debe ser de al menos 1 día')
      .max(365, 'La prueba no puede exceder los 365 días'),
  }),
})

// Schema for feature creation
const createFeatureSchema = z.object({
  body: z.object({
    name: z.string().min(3, 'El nombre de la función debe tener al menos 3 caracteres'),
    code: z
      .string()
      .min(3, 'El código de la función debe tener al menos 3 caracteres')
      .regex(/^[a-z_]+$/, 'El código de la función sólo admite minúsculas y guiones bajos'),
    description: z.string().min(10, 'La descripción debe tener al menos 10 caracteres'),
    category: z.enum(['AI', 'ANALYTICS', 'CORE', 'INTEGRATIONS', 'PREMIUM']),
    pricingModel: z.enum(['FREE', 'FIXED', 'USAGE_BASED', 'TIERED']),
    basePrice: z.number().optional(),
    usagePrice: z.number().optional(),
    usageUnit: z.string().optional(),
    isCore: z.boolean().optional(),
  }),
})

// Schema for venue creation (superadmin)
const createVenueSchema = z.object({
  body: z.object({
    organizationId: z.string().cuid('ID de organización inválido'),
    name: z.string().min(1, 'El nombre del negocio es obligatorio'),
    type: z
      .enum([
        'RESTAURANT',
        'BAR',
        'CAFE',
        'BAKERY',
        'FOOD_TRUCK',
        'FAST_FOOD',
        'CATERING',
        'CLOUD_KITCHEN',
        'RETAIL_STORE',
        'JEWELRY',
        'CLOTHING',
        'ELECTRONICS',
        'CONVENIENCE_STORE',
        'SUPERMARKET',
        'PHARMACY',
        'PET_STORE',
        'BOOKSTORE',
        'HARDWARE_STORE',
        'BEAUTY_SUPPLY',
        'SALON',
        'SPA',
        'GYM',
        'YOGA_STUDIO',
        'CONSULTING',
        'COWORKING',
        'HOTEL',
        'HOSTEL',
        'RESORT',
        'NIGHTCLUB',
        'CINEMA',
        'ARCADE',
        'THEME_PARK',
        'CLINIC',
        'DENTAL',
        'VETERINARY',
        'OPTICAL',
        'TELECOM',
        'AUTO_SHOP',
        'LAUNDRY',
        'OTHER',
      ])
      .optional(),
    timezone: zTimezoneBase.optional(),
    currency: z.string().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
  }),
})

// Schema for venue transfer
const transferVenueSchema = z.object({
  params: z.object({
    venueId: z.string().cuid('ID de negocio inválido'),
  }),
  body: z.object({
    targetOrganizationId: z.string().cuid('ID de organización destino inválido'),
    positionConfirmations: confirmacionDePosicionesSchema,
  }),
})

// Schema for bulk venue creation
const venueSettingsSchema = z
  .object({
    paymentTiming: z.enum(['PAY_BEFORE', 'PAY_AFTER'], { message: 'Valor inválido para paymentTiming' }).optional(),
    inventoryDeduction: z.enum(['ON_ORDER_CREATE', 'ON_PAYMENT'], { message: 'Valor inválido para inventoryDeduction' }).optional(),
    trackInventory: z.boolean().optional(),
    enableShifts: z.boolean().optional(),
    acceptCash: z.boolean().optional(),
    acceptCard: z.boolean().optional(),
    acceptDigitalWallet: z.boolean().optional(),
  })
  .strict()

const terminalItemSchema = z.object({
  serialNumber: z.string().min(1, 'El número de serie es requerido'),
  name: z.string().min(1, 'El nombre del terminal es requerido'),
  type: z.nativeEnum(TerminalType, { message: 'Tipo de terminal inválido' }),
  brand: z.string().optional(),
  model: z.string().optional(),
})

const pricingSchema = z
  .object({
    debitRate: z.number().min(0, 'La tasa no puede ser negativa').max(1, 'La tasa no puede ser mayor a 1'),
    creditRate: z.number().min(0, 'La tasa no puede ser negativa').max(1, 'La tasa no puede ser mayor a 1'),
    amexRate: z.number().min(0, 'La tasa no puede ser negativa').max(1, 'La tasa no puede ser mayor a 1'),
    internationalRate: z.number().min(0, 'La tasa no puede ser negativa').max(1, 'La tasa no puede ser mayor a 1'),
    fixedFeePerTransaction: z.number().min(0, 'La cuota fija no puede ser negativa').optional(),
    monthlyServiceFee: z.number().min(0, 'La cuota mensual no puede ser negativa').optional(),
  })
  .strict()

const settlementSchema = z
  .object({
    debitDays: z.number().int().min(0, 'Los días no pueden ser negativos'),
    creditDays: z.number().int().min(0, 'Los días no pueden ser negativos'),
    amexDays: z.number().int().min(0, 'Los días no pueden ser negativos'),
    internationalDays: z.number().int().min(0, 'Los días no pueden ser negativos'),
    otherDays: z.number().int().min(0, 'Los días no pueden ser negativos'),
    dayType: z.nativeEnum(SettlementDayType, { message: 'Tipo de día inválido' }),
    cutoffTime: z.string().optional(),
    cutoffTimezone: z.string().optional(),
  })
  .strict()

const venueItemSchema = z.object({
  name: z.string().min(1, 'El nombre de la sucursal es requerido'),
  type: z.nativeEnum(VenueType, { message: 'Tipo de sucursal inválido' }).optional(),
  address: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),
  zipCode: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().email('Email inválido').optional(),
  timezone: zTimezoneBase.optional(),
  currency: z.string().optional(),
  feeType: z.nativeEnum(FeeType, { message: 'Tipo de fee inválido' }).optional(),
  feeValue: z.number().min(0, 'El fee no puede ser negativo').max(1, 'El fee no puede ser mayor a 1').optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  entityType: z.nativeEnum(EntityType, { message: 'Tipo de entidad inválido' }).optional(),
  rfc: z.string().optional(),
  legalName: z.string().optional(),
  website: z.string().optional(),
  settings: venueSettingsSchema.optional(),
  terminals: z.array(terminalItemSchema).optional(),
  merchantAccountId: z.string().cuid('ID de cuenta de comerciante inválido').optional(),
  pricing: pricingSchema.optional(),
  settlement: settlementSchema.optional(),
  // Superadmin override: when true, the venue is marked as KYC-VERIFIED at
  // creation so it skips the operational lock and the user can use TPV/orders/
  // payments immediately. Mirrors the kycReview.service.ts approval write-set.
  kycApproved: z.boolean().optional(),
})

const bulkCreateVenuesSchema = z.object({
  body: z
    .object({
      organizationId: z.string().cuid('ID de organización inválido').optional(),
      organizationSlug: z.string().min(1, 'Slug de organización requerido').optional(),
      defaults: z
        .object({
          type: z.nativeEnum(VenueType, { message: 'Tipo de sucursal inválido' }).optional(),
          timezone: zTimezoneBase.optional(),
          currency: z.string().optional(),
          country: z.string().optional(),
          feeType: z.nativeEnum(FeeType, { message: 'Tipo de fee inválido' }).optional(),
          feeValue: z.number().min(0, 'El fee no puede ser negativo').max(1, 'El fee no puede ser mayor a 1').optional(),
          entityType: z.nativeEnum(EntityType, { message: 'Tipo de entidad inválido' }).optional(),
          settings: venueSettingsSchema.optional(),
        })
        .optional(),
      defaultMerchantAccountId: z.string().cuid('ID de cuenta de comerciante inválido').optional(),
      defaultPricing: pricingSchema.optional(),
      defaultSettlement: settlementSchema.optional(),
      venues: z.array(venueItemSchema).min(1, 'Se requiere al menos 1 sucursal').max(100, 'Máximo 100 sucursales por lote'),
    })
    .refine(data => data.organizationId || data.organizationSlug, {
      message: 'Se requiere organizationId o organizationSlug',
    }),
})

// Dashboard overview
router.get('/dashboard', superadminController.getDashboardData)

// Venue management routes
router.get('/venues', superadminController.getAllVenues)
router.get('/venues/list', superadminController.getVenuesListSimple) // Must be before :venueId route
router.get('/venues/:venueId', superadminController.getVenueDetails)
router.post('/venues/:venueId/approve', superadminController.approveVenue)
router.post('/venues/:venueId/suspend', validateRequest(suspendVenueSchema), superadminController.suspendVenue)
router.patch('/venues/:venueId/status', validateRequest(changeVenueStatusSchema), superadminController.changeVenueStatus)
router.post('/venues/bulk', validateRequest(bulkCreateVenuesSchema), venuesSuperadminController.bulkCreateVenues)
router.post('/venues', validateRequest(createVenueSchema), venuesSuperadminController.createVenue)
router.patch('/venues/:venueId/transfer', validateRequest(transferVenueSchema), venuesSuperadminController.transferVenue)

// Feature management routes
router.get('/features', superadminController.getAllFeatures)
router.post('/features', validateRequest(createFeatureSchema), superadminController.createFeature)
router.post('/venues/:venueId/features/:featureCode/enable', superadminController.enableFeatureForVenue)
router.delete('/venues/:venueId/features/:featureCode/disable', superadminController.disableFeatureForVenue)
router.post(
  '/venues/:venueId/features/:featureCode/grant-trial',
  validateRequest(grantTrialSchema),
  superadminController.grantTrialForVenue,
)

// ───── Plan-admin routes (grandfather toggle, comp plan, trial extension)
// Each returns the fresh PlanState for the venue.
router.post(
  '/venues/:venueId/plan/grandfathered',
  validateRequest(setPlanGrandfatheredSchema),
  superadminController.setVenuePlanGrandfathered,
)
router.post('/venues/:venueId/plan/comp', validateRequest(assignCompPlanSchema), superadminController.assignVenueCompPlan)
router.post('/venues/:venueId/plan/trial', validateRequest(extendPlanTrialSchema), superadminController.extendVenuePlanTrial)

// Revenue tracking routes
router.get('/revenue/metrics', superadminController.getRevenueMetrics)
router.get('/revenue/breakdown', superadminController.getRevenueBreakdown)

// Cost Management & Profit Analytics routes
router.get('/profit/metrics', validateRequest(profitMetricsQuerySchema), costManagementController.getProfitMetrics)
router.get('/profit/monthly', validateRequest(monthlyProfitsQuerySchema), costManagementController.getMonthlyProfits)
router.post('/profit/recalculate', validateRequest(recalculateProfitsSchema), costManagementController.recalculateProfits)
router.get('/cost-structures/analysis', costManagementController.getCostStructureAnalysis)
router.get('/transaction-costs', validateRequest(transactionCostsQuerySchema), costManagementController.getTransactionCosts)

// Provider Cost Structure Management
router.get(
  '/cost-structures/provider',
  validateRequest(providerCostStructuresQuerySchema),
  costManagementController.getProviderCostStructures,
)
router.post('/cost-structures/provider', validateRequest(providerCostStructureSchema), costManagementController.upsertProviderCostStructure)

// Venue Pricing Structure Management
router.get(
  '/pricing-structures/venue',
  validateRequest(venuePricingStructuresQuerySchema),
  costManagementController.getVenuePricingStructures,
)
router.post('/pricing-structures/venue', validateRequest(venuePricingStructureSchema), costManagementController.upsertVenuePricingStructure)

// Monthly Profit Management
router.patch(
  '/profit/monthly/:monthlyProfitId/status',
  validateRequest(updateMonthlyProfitStatusSchema),
  costManagementController.updateMonthlyProfitStatus,
)

// Data Export
router.get('/profit/export', validateRequest(exportProfitDataQuerySchema), costManagementController.exportProfitData)

// Support endpoints for dropdowns and selection
router.get('/providers', superadminController.getProvidersList)
router.get('/merchant-accounts/list', validateRequest(merchantAccountsQuerySchema), superadminController.getMerchantAccountsList)

// ───── Platform Settings (global Avoqado config — singleton)
router.get('/platform-settings', platformSettingsController.getPlatformSettings)
router.patch('/platform-settings', platformSettingsController.updatePlatformSettings)

// ───── E-commerce Merchants (cross-venue view, fee management)
router.get('/ecommerce-merchants', ecommerceMerchantsSuperadminController.listAllEcommerceMerchants)
router.get('/ecommerce-merchants/:id/fee-history', ecommerceMerchantsSuperadminController.getMerchantFeeHistory)
router.delete('/ecommerce-merchants/:id', ecommerceMerchantsSuperadminController.deleteEcommerceMerchant)

// Payment Provider Management
router.use('/payment-providers', paymentProviderRoutes)

// Merchant Account Management (Full CRUD)
router.use('/merchant-accounts', merchantAccountRoutes)

// Provider Cost Structure Management
router.use('/provider-cost-structures', providerCostStructureRoutes)

// Venue Pricing Management (Payment Config + Pricing Structures)
router.use('/venue-pricing', venuePricingRoutes)

// Payment Analytics (Revenue & Profit Reporting)
router.use('/payment-analytics', paymentAnalyticsRoutes)

// Webhook Monitoring & Debugging
router.use('/webhooks', webhookRoutes)

// KYC Review & Approval Workflow
router.use('/kyc', kycReviewRoutes)

// Settlement Configuration Management
router.use('/settlement-configurations', settlementConfigRoutes)

// Terminal Management (Create, Update, Assign Merchants)
router.use('/terminals', terminalRoutes)

// Module Management (Enable/Disable modules for venues)
router.use('/modules', moduleRoutes)

// Organization Management (CRUD + Module Assignment)
router.use('/organizations', organizationRoutes)

// Push Notifications Testing & Management
router.use('/push-notifications', pushNotificationsRoutes)

// Marketing Campaigns (Mass Email)
router.use('/marketing', marketingRoutes)

// Staff Management (CRUD + Org/Venue Assignment)
// 🔴 Exige el ROL, no sólo `system:manage` (delegable): con el permiso solo, quien lo tuviera se asignaba SUPERADMIN aquí.
router.use('/staff', authorizeRole([StaffRole.SUPERADMIN]), staffRoutes)

// Training / LMS Management
router.use('/trainings', trainingRoutes)

// Aggregator Management
router.use('/aggregators', aggregatorRoutes)
router.use('/balance-providers', balanceProviderRoutes)

// Revenue-share configurable por merchant (Plan 2026-05-22)
router.use('/merchant-revenue-shares', merchantRevenueShareRoutes)

// Venue Commission Management (per-venue rates + splits)
router.use('/venue-commissions', venueCommissionRoutes)

// Payment Readiness Check (for superadmin dashboard)
router.get('/payment-readiness', venuePaymentReadinessController.getMultipleVenuesPaymentReadiness)

// Server Metrics (health monitoring)
router.get('/server-metrics', serverMetricsController.getServerMetrics)

// Master TOTP Setup (QR code for Google Authenticator)
router.get('/master-totp/setup', superadminController.getMasterTotpSetup)

// Note: App Updates routes are mounted early in app.ts at /api/v1/superadmin/app-updates
// with 100MB body limit for APK uploads

export default router
