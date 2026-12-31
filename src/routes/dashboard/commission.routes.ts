/**
 * Commission Dashboard Routes
 *
 * Routes for managing staff commissions including:
 * - Commission configs (OWNER/ADMIN)
 * - Staff overrides (OWNER/ADMIN)
 * - Tiers and milestones (OWNER/ADMIN)
 * - Summaries: de consulta. Aprobar, disputar y deducir se retiraron (fase 3 de pago por servicio): responden 410
 * - Payouts: sólo el historial. Las escrituras responden 410: las comisiones se pagan en el recibo de Pago al personal
 * - Staff self-service (view own commissions)
 */

import express, { Request, Response, NextFunction } from 'express'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { checkFeatureAccess } from '@/middlewares/checkFeatureAccess.middleware'
import { conClave } from '@/middlewares/simCustodyIdempotency.middleware'
import { venueHasCommissionsAccess } from '@/services/access/basePlan.service'
import * as controller from '@/controllers/dashboard/commission.dashboard.controller'
import * as commissionResolution from '@/services/dashboard/commission/commission-resolution.service'
import * as payoutResolution from '@/services/dashboard/commission/payout-resolution.service'

const router = express.Router()

/**
 * Escrituras del flujo viejo de pagos de comisiones, retiradas en la fase 3 de pago por servicio (spec §8): las
 * comisiones se pagan en el recibo de Pago al personal. Durante una versión responden 410 con un código estable para
 * que un cliente viejo diga qué pasó; detrás no queda nada del motor viejo. Se conserva el `checkPermission` de cada
 * ruta: quien no tenía el permiso sigue recibiendo 403.
 */
function movidoAPagoAlPersonal(_req: Request, res: Response) {
  res.status(410).json({ code: 'MOVIDO_A_PAGO_AL_PERSONAL', message: 'Las comisiones ahora se pagan en el recibo de Pago al personal' })
}

// ==========================================
// PLAN GATE — whole commission namespace
// ==========================================
// COMMISSIONS is a PREMIUM-only differentiator, DUAL-GRANTED (venueHasCommissionsAccess):
// module grant (VenueModule/OrganizationModule — legacy + white-label orgs like PlayTelecom)
// OR tier access (grandfathered/demo → own VenueFeature → PLAN_PREMIUM). Every route below
// hangs off /venues/:venueId, so this single gate covers the namespace. Venues not
// dual-granted fall through to the standard checkFeatureAccess middleware so denials keep
// the canonical 403 shape ({ featureCode, subscriptionRequired: true }) and superadmins
// keep their bypass.
router.use('/venues/:venueId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (await venueHasCommissionsAccess(req.params.venueId)) return next()
  } catch {
    // Resolver error → let checkFeatureAccess own the error handling below.
  }
  return checkFeatureAccess('COMMISSIONS')(req, res, next)
})

// ==========================================
// COMMISSION CONFIGS
// Routes: /api/v1/dashboard/commissions/venues/:venueId/configs
// ==========================================

/**
 * GET /venues/:venueId/configs
 * List all commission configs for a venue
 * @permission commissions:read
 */
router.get('/venues/:venueId/configs', checkPermission('commissions:read'), controller.getConfigs)

/**
 * GET /venues/:venueId/configs/:configId
 * Get single commission config
 * @permission commissions:read
 */
router.get('/venues/:venueId/configs/:configId', checkPermission('commissions:read'), controller.getConfigById)

/**
 * POST /venues/:venueId/configs
 * Create commission config
 * @permission commissions:create
 */
router.post('/venues/:venueId/configs', checkPermission('commissions:create'), conClave, controller.createConfig)

/**
 * PUT /venues/:venueId/configs/:configId
 * Update commission config
 * @permission commissions:update
 */
router.put('/venues/:venueId/configs/:configId', checkPermission('commissions:update'), controller.updateConfig)

/**
 * DELETE /venues/:venueId/configs/:configId
 * Soft delete commission config
 * @permission commissions:delete
 */
router.delete('/venues/:venueId/configs/:configId', checkPermission('commissions:delete'), controller.deleteConfig)

/**
 * POST /venues/:venueId/configs/:configId/copy
 * Copy commission config
 * @permission commissions:create
 */
router.post('/venues/:venueId/configs/:configId/copy', checkPermission('commissions:create'), conClave, controller.copyConfig)

// ==========================================
// COMMISSION OVERRIDES
// Routes: /api/v1/dashboard/commissions/venues/:venueId/...
// ==========================================

/**
 * GET /venues/:venueId/configs/:configId/overrides
 * List overrides for a config
 * @permission commissions:read
 */
router.get('/venues/:venueId/configs/:configId/overrides', checkPermission('commissions:read'), controller.getOverrides)

/**
 * POST /venues/:venueId/configs/:configId/overrides
 * Create override for staff
 * @permission commissions:create
 */
router.post('/venues/:venueId/configs/:configId/overrides', checkPermission('commissions:create'), conClave, controller.createOverride)

/**
 * POST /venues/:venueId/configs/:configId/bulk-exclude
 * Bulk exclude staff from commission
 * @permission commissions:update
 */
router.post('/venues/:venueId/configs/:configId/bulk-exclude', checkPermission('commissions:update'), controller.bulkExcludeStaff)

/**
 * GET /venues/:venueId/staff/:staffId/overrides
 * List overrides for a staff member
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/overrides', checkPermission('commissions:read'), controller.getStaffOverrides)

/**
 * GET /venues/:venueId/overrides/:overrideId
 * Get single override
 * @permission commissions:read
 */
router.get('/venues/:venueId/overrides/:overrideId', checkPermission('commissions:read'), controller.getOverrideById)

/**
 * PUT /venues/:venueId/overrides/:overrideId
 * Update override
 * @permission commissions:update
 */
router.put('/venues/:venueId/overrides/:overrideId', checkPermission('commissions:update'), conClave, controller.updateOverride)

/**
 * DELETE /venues/:venueId/overrides/:overrideId
 * Delete override
 * @permission commissions:delete
 */
router.delete('/venues/:venueId/overrides/:overrideId', checkPermission('commissions:delete'), controller.deleteOverride)

// ==========================================
// COMMISSION TIERS
// Routes: /api/v1/dashboard/commissions/venues/:venueId/...
// ==========================================

/**
 * GET /venues/:venueId/configs/:configId/tiers
 * List tiers for a config
 * @permission commissions:read
 */
router.get('/venues/:venueId/configs/:configId/tiers', checkPermission('commissions:read'), controller.getTiers)

/**
 * POST /venues/:venueId/configs/:configId/tiers
 * Create tier
 * @permission commissions:create
 */
router.post('/venues/:venueId/configs/:configId/tiers', checkPermission('commissions:create'), conClave, controller.createTier)

/**
 * POST /venues/:venueId/configs/:configId/tiers/batch
 * Create multiple tiers
 * @permission commissions:create
 */
router.post('/venues/:venueId/configs/:configId/tiers/batch', checkPermission('commissions:create'), conClave, controller.createTiersBatch)

/**
 * PUT /venues/:venueId/tiers/:tierId
 * Update tier
 * @permission commissions:update
 */
router.put('/venues/:venueId/tiers/:tierId', checkPermission('commissions:update'), conClave, controller.updateTier)

/**
 * DELETE /venues/:venueId/tiers/:tierId
 * Delete tier
 * @permission commissions:delete
 */
router.delete('/venues/:venueId/tiers/:tierId', checkPermission('commissions:delete'), controller.deleteTier)

/**
 * GET /venues/:venueId/staff/:staffId/tier-progress
 * Get staff tier progress
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/tier-progress', checkPermission('commissions:read'), controller.getStaffTierProgress)

// ==========================================
// MILESTONES
// Routes: /api/v1/dashboard/commissions/venues/:venueId/...
// ==========================================

/**
 * GET /venues/:venueId/configs/:configId/milestones
 * List milestones for a config
 * @permission commissions:read
 */
router.get('/venues/:venueId/configs/:configId/milestones', checkPermission('commissions:read'), controller.getMilestones)

/**
 * POST /venues/:venueId/configs/:configId/milestones
 * Create milestone
 * @permission commissions:create
 */
router.post('/venues/:venueId/configs/:configId/milestones', checkPermission('commissions:create'), conClave, controller.createMilestone)

/**
 * GET /venues/:venueId/milestones/:milestoneId
 * Get single milestone
 * @permission commissions:read
 */
router.get('/venues/:venueId/milestones/:milestoneId', checkPermission('commissions:read'), controller.getMilestoneById)

/**
 * PUT /venues/:venueId/milestones/:milestoneId
 * Update milestone
 * @permission commissions:update
 */
router.put('/venues/:venueId/milestones/:milestoneId', checkPermission('commissions:update'), controller.updateMilestone)

/**
 * DELETE /venues/:venueId/milestones/:milestoneId
 * Deactivate milestone
 * @permission commissions:delete
 */
router.delete('/venues/:venueId/milestones/:milestoneId', checkPermission('commissions:delete'), controller.deleteMilestone)

/**
 * GET /venues/:venueId/staff/:staffId/milestone-progress
 * Get staff milestone progress
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/milestone-progress', checkPermission('commissions:read'), controller.getStaffMilestoneProgress)

/**
 * GET /venues/:venueId/staff/:staffId/achievements
 * Get staff achievements
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/achievements', checkPermission('commissions:read'), controller.getStaffAchievements)

// ==========================================
// COMMISSION CALCULATIONS (ADMIN VIEW)
// Routes: /api/v1/dashboard/commissions/venues/:venueId/...
// ==========================================

/**
 * GET /venues/:venueId/staff/:staffId/commissions
 * Get staff commissions
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/commissions', checkPermission('commissions:read'), controller.getStaffCommissions)

/**
 * GET /venues/:venueId/staff/:staffId/commission-stats
 * Get staff commission stats
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/commission-stats', checkPermission('commissions:read'), controller.getStaffCommissionStats)

/**
 * POST /venues/:venueId/calculations/:calculationId/void
 * Void a commission calculation
 * @permission commissions:update
 */
router.post('/venues/:venueId/calculations/:calculationId/void', checkPermission('commissions:update'), controller.voidCalculation)

/**
 * POST /venues/:venueId/calculations/manual
 * Create manual commission calculation
 * @permission commissions:create
 */
router.post('/venues/:venueId/calculations/manual', checkPermission('commissions:create'), conClave, controller.createManualCommission)

/**
 * POST /venues/:venueId/payments/commissions/batch
 * Get commissions for multiple payments in a single request
 * @permission commissions:read
 */
router.post('/venues/:venueId/payments/commissions/batch', checkPermission('commissions:read'), controller.getCommissionsByPaymentsBatch)

/**
 * GET /venues/:venueId/payments/:paymentId/commission
 * Get commission calculation for a specific payment
 * @permission commissions:read
 */
router.get('/venues/:venueId/payments/:paymentId/commission', checkPermission('commissions:read'), controller.getCommissionByPayment)

// ==========================================
// SELF-SERVICE (view own commissions)
// Routes: /api/v1/dashboard/commissions/venues/:venueId/my-*
// ==========================================

/**
 * GET /venues/:venueId/my-commissions
 * Get current user's commissions
 * @permission commissions:view_own
 */
router.get('/venues/:venueId/my-commissions', checkPermission('commissions:view_own'), controller.getMyCommissions)

/**
 * GET /venues/:venueId/my-commission-stats
 * Get current user's commission stats
 * @permission commissions:view_own
 */
router.get('/venues/:venueId/my-commission-stats', checkPermission('commissions:view_own'), controller.getMyCommissionStats)

// ==========================================
// VENUE COMMISSION STATS
// Routes: /api/v1/dashboard/commissions/venues/:venueId/stats
// ==========================================

/**
 * GET /venues/:venueId/stats
 * Get venue-wide commission statistics
 * @permission commissions:read
 */
router.get('/venues/:venueId/stats', checkPermission('commissions:read'), controller.getVenueStats)

// ==========================================
// COMMISSION SUMMARIES
// Routes: /api/v1/dashboard/commissions/venues/:venueId/summaries
// ==========================================

/**
 * GET /venues/:venueId/summaries
 * Get all commission summaries
 * @permission commissions:read
 */
router.get('/venues/:venueId/summaries', checkPermission('commissions:read'), controller.getSummaries)

/**
 * GET /venues/:venueId/summaries/:summaryId
 * Get single summary
 * @permission commissions:read
 */
router.get('/venues/:venueId/summaries/:summaryId', checkPermission('commissions:read'), controller.getSummaryById)

/**
 * POST /venues/:venueId/summaries/:summaryId/approve
 * Approve a summary
 * @permission commissions:approve
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/summaries/:summaryId/approve', checkPermission('commissions:approve'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/summaries/:summaryId/dispute
 * Dispute a summary
 * @permission commissions:view_own
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/summaries/:summaryId/dispute', checkPermission('commissions:view_own'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/summaries/:summaryId/recalculate
 * Recalculate a summary
 * @permission commissions:update
 */
router.post('/venues/:venueId/summaries/:summaryId/recalculate', checkPermission('commissions:update'), controller.recalculateSummary)

/**
 * POST /venues/:venueId/summaries/:summaryId/deduction
 * Apply deduction to summary
 * @permission commissions:update
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/summaries/:summaryId/deduction', checkPermission('commissions:update'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/summaries/bulk-approve
 * Bulk approve summaries
 * @permission commissions:approve
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/summaries/bulk-approve', checkPermission('commissions:approve'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/aggregate
 * Trigger manual aggregation
 * @permission commissions:update
 */
router.post('/venues/:venueId/aggregate', checkPermission('commissions:update'), controller.triggerAggregation)

// ==========================================
// COMMISSION PAYOUTS (OWNER ONLY)
// Routes: /api/v1/dashboard/commissions/venues/:venueId/payouts
// ==========================================

/**
 * GET /venues/:venueId/payouts
 * Get all payouts
 * @permission commissions:payout
 */
router.get('/venues/:venueId/payouts', checkPermission('commissions:payout'), controller.getPayouts)

/**
 * GET /venues/:venueId/payouts/stats
 * Get payout statistics
 * @permission commissions:payout
 */
router.get('/venues/:venueId/payouts/stats', checkPermission('commissions:payout'), controller.getPayoutStats)

/**
 * GET /venues/:venueId/payouts/:payoutId
 * Get single payout
 * @permission commissions:payout
 */
router.get('/venues/:venueId/payouts/:payoutId', checkPermission('commissions:payout'), controller.getPayoutById)

/**
 * GET /venues/:venueId/staff/:staffId/payouts
 * Get staff payouts
 * @permission commissions:payout
 */
router.get('/venues/:venueId/staff/:staffId/payouts', checkPermission('commissions:payout'), controller.getStaffPayouts)

/**
 * POST /venues/:venueId/payouts
 * Create payout
 * @permission commissions:payout
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/payouts', checkPermission('commissions:payout'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/payouts/:payoutId/approve
 * Approve payout
 * @permission commissions:payout
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/payouts/:payoutId/approve', checkPermission('commissions:payout'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/payouts/:payoutId/process
 * Start processing payout
 * @permission commissions:payout
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/payouts/:payoutId/process', checkPermission('commissions:payout'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/payouts/:payoutId/complete
 * Complete payout
 * @permission commissions:payout
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/payouts/:payoutId/complete', checkPermission('commissions:payout'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/payouts/:payoutId/fail
 * Mark payout as failed
 * @permission commissions:payout
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/payouts/:payoutId/fail', checkPermission('commissions:payout'), movidoAPagoAlPersonal)

/**
 * POST /venues/:venueId/payouts/:payoutId/cancel
 * Cancel payout
 * @permission commissions:payout
 * @retirada 410 MOVIDO_A_PAGO_AL_PERSONAL (fase 3 de pago por servicio)
 */
router.post('/venues/:venueId/payouts/:payoutId/cancel', checkPermission('commissions:payout'), movidoAPagoAlPersonal)

// ==========================================
// CLAWBACKS
// Routes: /api/v1/dashboard/commissions/venues/:venueId/clawbacks
// ==========================================

/**
 * GET /venues/:venueId/clawbacks
 * Get all clawbacks
 * @permission commissions:read
 */
router.get('/venues/:venueId/clawbacks', checkPermission('commissions:read'), controller.getClawbacks)

/**
 * GET /venues/:venueId/clawbacks/stats
 * Get clawback stats
 * @permission commissions:read
 */
router.get('/venues/:venueId/clawbacks/stats', checkPermission('commissions:read'), controller.getClawbackStats)

/**
 * GET /venues/:venueId/clawbacks/:clawbackId
 * Get single clawback
 * @permission commissions:read
 */
router.get('/venues/:venueId/clawbacks/:clawbackId', checkPermission('commissions:read'), controller.getClawbackById)

/**
 * GET /venues/:venueId/staff/:staffId/pending-clawbacks
 * Get pending clawbacks for staff
 * @permission commissions:read
 */
router.get('/venues/:venueId/staff/:staffId/pending-clawbacks', checkPermission('commissions:read'), controller.getPendingClawbacksForStaff)

/**
 * POST /venues/:venueId/calculations/:calculationId/clawback
 * Create clawback
 * @permission commissions:update
 */
router.post(
  '/venues/:venueId/calculations/:calculationId/clawback',
  checkPermission('commissions:update'),
  conClave,
  controller.createClawback,
)

/**
 * DELETE /venues/:venueId/clawbacks/:clawbackId
 * Void clawback
 * @permission commissions:update
 */
router.delete('/venues/:venueId/clawbacks/:clawbackId', checkPermission('commissions:update'), controller.voidClawback)

// ==========================================
// AGGREGATION JOB (OWNER ONLY)
// Routes: /api/v1/dashboard/commissions/venues/:venueId/job
// ==========================================

/**
 * GET /venues/:venueId/job-status
 * Get aggregation job status
 * @permission commissions:payout
 */
router.get('/venues/:venueId/job-status', checkPermission('commissions:payout'), controller.getJobStatus)

/**
 * POST /venues/:venueId/run-job
 * Manually trigger aggregation job
 * @permission commissions:payout
 */
router.post('/venues/:venueId/run-job', checkPermission('commissions:payout'), controller.runAggregationJob)

// ==========================================
// SALES GOALS
// Routes: /api/v1/dashboard/commissions/venues/:venueId/goals
// ==========================================

/**
 * GET /venues/:venueId/goals
 * List all sales goals for a venue
 * @permission commissions:read
 */
router.get('/venues/:venueId/goals', checkPermission('commissions:read'), controller.getSalesGoals)

/**
 * GET /venues/:venueId/goals/:goalId
 * Get single sales goal
 * @permission commissions:read
 */
router.get('/venues/:venueId/goals/:goalId', checkPermission('commissions:read'), controller.getSalesGoalById)

/**
 * POST /venues/:venueId/goals
 * Create a new sales goal
 * @permission commissions:create
 */
router.post('/venues/:venueId/goals', checkPermission('commissions:create'), conClave, controller.createSalesGoal)

/**
 * PATCH /venues/:venueId/goals/:goalId
 * Update a sales goal
 * @permission commissions:update
 */
router.patch('/venues/:venueId/goals/:goalId', checkPermission('commissions:update'), controller.updateSalesGoal)

/**
 * DELETE /venues/:venueId/goals/:goalId
 * Delete a sales goal
 * @permission commissions:delete
 */
router.delete('/venues/:venueId/goals/:goalId', checkPermission('commissions:delete'), controller.deleteSalesGoal)

// ==========================================
// ORG-LEVEL COMMISSION CONFIGS
// Routes: /api/v1/dashboard/commissions/venues/:venueId/org-configs
// Requires commissions:org-manage permission (OWNER by default via commissions:*)
// ==========================================

/**
 * GET /venues/:venueId/org-configs
 * List all org-level commission configs
 */
router.get(
  '/venues/:venueId/org-configs',
  checkPermission('commissions:org-manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      const configs = await commissionResolution.getOrgCommissionConfigs(venueId)
      res.json({ data: configs })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /venues/:venueId/effective-configs
 * Get effective configs (resolved: venue or org fallback) with source
 */
router.get(
  '/venues/:venueId/effective-configs',
  checkPermission('commissions:read'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      const resolved = await commissionResolution.getEffectiveCommissionConfigs(venueId)
      res.json({ data: resolved })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * POST /venues/:venueId/org-configs
 * Create org-level commission config
 */
router.post(
  '/venues/:venueId/org-configs',
  checkPermission('commissions:org-manage'),
  conClave,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      const authContext = (req as any).authContext
      const config = await commissionResolution.createOrgCommissionConfig(venueId, req.body, authContext?.userId)
      res.status(201).json({ data: config })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PUT /venues/:venueId/org-configs/:configId
 * Update org-level commission config
 */
router.put(
  '/venues/:venueId/org-configs/:configId',
  checkPermission('commissions:org-manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId, configId } = req.params
      const config = await commissionResolution.updateOrgCommissionConfig(venueId, configId, req.body, (req as any).authContext?.userId)
      res.json({ data: config })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * DELETE /venues/:venueId/org-configs/:configId
 * Soft-delete org-level commission config
 */
router.delete(
  '/venues/:venueId/org-configs/:configId',
  checkPermission('commissions:org-manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId, configId } = req.params
      const authContext = (req as any).authContext
      await commissionResolution.deleteOrgCommissionConfig(venueId, configId, authContext?.userId)
      res.json({ success: true, message: 'Org commission config deleted' })
    } catch (error) {
      next(error)
    }
  },
)

// ==========================================
// ORG-LEVEL PAYOUT CONFIG
// Routes: /api/v1/dashboard/commissions/venues/:venueId/org-payout-config
// ==========================================

/**
 * GET /venues/:venueId/org-payout-config
 * Get the org-level payout configuration
 * @permission commissions:org-manage
 */
router.get(
  '/venues/:venueId/org-payout-config',
  checkPermission('commissions:org-manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      const config = await payoutResolution.getOrgPayoutConfig(venueId)
      res.json({ data: config })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * GET /venues/:venueId/effective-payout-config
 * Get the effective payout config (resolved: venue or org fallback)
 * @permission commissions:read
 */
router.get(
  '/venues/:venueId/effective-payout-config',
  checkPermission('commissions:read'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      const resolved = await payoutResolution.getEffectivePayoutConfig(venueId)
      res.json({ data: resolved })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * PUT /venues/:venueId/org-payout-config
 * Create or update the org-level payout configuration (upsert)
 * @permission commissions:org-manage
 */
router.put(
  '/venues/:venueId/org-payout-config',
  checkPermission('commissions:org-manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      const config = await payoutResolution.upsertOrgPayoutConfig(venueId, req.body)
      res.json({ data: config })
    } catch (error) {
      next(error)
    }
  },
)

/**
 * DELETE /venues/:venueId/org-payout-config
 * Delete the org-level payout configuration
 * @permission commissions:org-manage
 */
router.delete(
  '/venues/:venueId/org-payout-config',
  checkPermission('commissions:org-manage'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { venueId } = req.params
      await payoutResolution.deleteOrgPayoutConfig(venueId)
      res.json({ success: true, message: 'Org payout config deleted' })
    } catch (error) {
      next(error)
    }
  },
)

export default router
