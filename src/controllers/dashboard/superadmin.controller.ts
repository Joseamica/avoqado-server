import type { Request, Response, NextFunction } from 'express'
import * as superadminService from '../../services/dashboard/superadmin.service'
import logger from '../../config/logger'
import { taparLoEscrito } from '@/observability/contactosTapados'

/**
 * Get superadmin dashboard overview data
 */
export async function getDashboardData(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.info('Getting superadmin dashboard data', { userId: req.authContext?.userId })

    const dashboardData = await superadminService.getSuperadminDashboardData()

    res.json({ success: true, data: dashboardData, message: 'Dashboard data retrieved successfully' })
  } catch (error) {
    logger.error('Error getting superadmin dashboard data', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get all venues with detailed management information
 * Query params:
 * - includeDemos: boolean (default: false) - Include LIVE_DEMO and TRIAL venues
 */
export async function getAllVenues(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const includeDemos = req.query.includeDemos === 'true'
    logger.info('Getting all venues for superadmin', { userId: req.authContext?.userId, includeDemos })

    const venues = await superadminService.getAllVenuesForSuperadmin(includeDemos)

    res.json({ success: true, data: venues, message: 'Venues retrieved successfully' })
  } catch (error) {
    logger.error('Error getting venues for superadmin', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get all platform features
 */
export async function getAllFeatures(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.info('Getting all platform features', { userId: req.authContext?.userId })

    const features = await superadminService.getAllPlatformFeatures()

    res.json({ success: true, data: features, message: 'Features retrieved successfully' })
  } catch (error) {
    logger.error('Error getting platform features', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Approve a venue for platform access
 */
export async function approveVenue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const nota = typeof req.body?.reason === 'string' ? req.body.reason.trim() : ''
    logger.info('Approving venue', { venueId, userId: req.authContext?.userId })

    await superadminService.approveVenue(venueId, req.authContext!.userId, nota || undefined)

    logger.info('Venue approved successfully', { venueId, approvedBy: req.authContext!.userId })
    res.json({ success: true, data: { venueId }, message: 'Venue approved successfully' })
  } catch (error) {
    logger.error('Error approving venue', {
      venueId: req.params.venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Change venue status
 */
export async function changeVenueStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { status, reason } = req.body
    logger.info('Changing venue status', { venueId, status, userId: req.authContext?.userId })

    await superadminService.changeVenueStatus(venueId, status, reason, req.authContext!.userId)

    logger.info('Venue status changed successfully', { venueId, newStatus: status, changedBy: req.authContext!.userId })
    res.json({ success: true, data: { venueId, status }, message: 'Venue status changed successfully' })
  } catch (error) {
    logger.error('Error changing venue status', {
      venueId: req.params.venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Create a new platform feature
 */
export async function createFeature(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { name, code, description, category, pricingModel, basePrice, isCore } = req.body
    logger.info('Creating new platform feature', { code, name, userId: req.authContext?.userId })

    // Validate required fields
    if (!name || !code || !description || !category || !pricingModel) {
      res.status(400).json({ success: false, message: 'Missing required fields' })
      return
    }

    // TODO: Implement feature creation logic
    const newFeature = {
      id: Date.now().toString(), // Temporary ID generation
      code,
      name,
      description,
      category,
      pricingModel,
      basePrice: basePrice || 0,
      isCore: isCore || false,
      status: 'ACTIVE',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    logger.info('Feature created successfully', { featureId: newFeature.id, code, createdBy: req.authContext!.userId })
    res.status(201).json({ success: true, data: newFeature, message: 'Feature created successfully' })
  } catch (error) {
    logger.error('Error creating feature', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get detailed information for a specific venue
 */
export async function getVenueDetails(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    logger.info('Getting venue details', { venueId, userId: req.authContext?.userId })

    const venue = await superadminService.getVenueDetails(venueId)
    if (!venue) {
      res.status(404).json({ success: false, message: 'Venue not found' })
      return
    }

    res.json({ success: true, data: venue, message: 'Venue details retrieved successfully' })
  } catch (error) {
    logger.error('Error getting venue details', {
      venueId: req.params.venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Suspend a venue
 */
export async function suspendVenue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { reason } = req.body
    logger.info('Suspending venue', { venueId, reason: taparLoEscrito(reason), userId: req.authContext?.userId })

    await superadminService.suspendVenue(venueId, reason, req.authContext!.userId)
    res.json({ success: true, data: { venueId }, message: 'Venue suspended successfully' })
  } catch (error) {
    logger.error('Error suspending venue', {
      venueId: req.params.venueId,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Enable a feature for a venue
 */
export async function enableFeatureForVenue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, featureCode } = req.params
    logger.info('Enabling feature for venue', { venueId, featureCode, userId: req.authContext?.userId })

    await superadminService.enableFeatureForVenue(venueId, featureCode, req.authContext?.userId)
    res.json({ success: true, data: { venueId, featureCode }, message: 'Feature enabled successfully' })
  } catch (error) {
    logger.error('Error enabling feature for venue', {
      venueId: req.params.venueId,
      featureCode: req.params.featureCode,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Disable a feature for a venue
 */
export async function disableFeatureForVenue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, featureCode } = req.params
    logger.info('Disabling feature for venue', { venueId, featureCode, userId: req.authContext?.userId })

    await superadminService.disableFeatureForVenue(venueId, featureCode, req.authContext?.userId)
    // No content response is appropriate for successful DELETE
    res.status(204).send()
  } catch (error) {
    logger.error('Error disabling feature for venue', {
      venueId: req.params.venueId,
      featureCode: req.params.featureCode,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Grant a DB-only trial for a venue (no Stripe subscription)
 * Validation handled by Zod schema in routes (grantTrialSchema)
 */
export async function grantTrialForVenue(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, featureCode } = req.params
    const { trialDays } = req.body // Validated by Zod: number, 1-365

    logger.info('Granting DB-only trial for venue', {
      venueId,
      featureCode,
      trialDays,
      userId: req.authContext?.userId,
    })

    const result = await superadminService.grantTrialForVenue(venueId, featureCode, trialDays, req.authContext?.userId)

    res.json({
      success: true,
      data: {
        venueId,
        featureCode,
        trialDays,
        endDate: result.endDate,
      },
      message: `Trial granted successfully. Feature will expire on ${result.endDate.toISOString()}`,
    })
  } catch (error) {
    logger.error('Error granting trial for venue', {
      venueId: req.params.venueId,
      featureCode: req.params.featureCode,
      trialDays: req.body.trialDays,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Toggle a venue's GRANDFATHERED status (Venue.seatCapExempt — exempt from BOTH the Free seat
 * cap AND every feature paywall). Body `{ grandfathered: boolean }` validated by Zod in routes.
 * Returns the fresh PlanState.
 */
export async function setVenuePlanGrandfathered(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { grandfathered } = req.body // Validated by Zod: boolean

    logger.info('Setting venue grandfathered status', {
      venueId,
      grandfathered,
      userId: req.authContext?.userId,
    })

    const planState = await superadminService.setVenueGrandfathered(venueId, grandfathered)

    res.json({ success: true, data: planState, message: 'Venue grandfathered status updated successfully' })
  } catch (error) {
    logger.error('Error setting venue grandfathered status', {
      venueId: req.params.venueId,
      grandfathered: req.body?.grandfathered,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Assign a COMP (complimentary) base plan to a venue — NO Stripe subscription, NO expiry.
 * Body `{ tier: 'FREE'|'PRO'|'PREMIUM' }` validated by Zod in routes. FREE drops to Free
 * (removes the plan). Returns the fresh PlanState.
 */
export async function assignVenueCompPlan(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { tier } = req.body // Validated by Zod: 'FREE' | 'PRO' | 'PREMIUM'

    logger.info('Assigning comp plan to venue', {
      venueId,
      tier,
      userId: req.authContext?.userId,
    })

    const planState = await superadminService.assignCompPlan(venueId, tier, req.authContext?.userId)

    res.json({ success: true, data: planState, message: 'Comp plan assigned successfully' })
  } catch (error) {
    logger.error('Error assigning comp plan to venue', {
      venueId: req.params.venueId,
      tier: req.body?.tier,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Extend (or set) a base-plan TRIAL for a venue — DB-only (no Stripe), endDate = now + days.
 * Body `{ tier: 'PRO'|'PREMIUM', days: number }` validated by Zod in routes (days 1..365).
 * Returns the fresh PlanState.
 */
export async function extendVenuePlanTrial(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { tier, days } = req.body // Validated by Zod: tier 'PRO'|'PREMIUM', days 1-365

    logger.info('Extending venue plan trial', {
      venueId,
      tier,
      days,
      userId: req.authContext?.userId,
    })

    const planState = await superadminService.extendPlanTrial(venueId, tier, days, req.authContext?.userId)

    res.json({ success: true, data: planState, message: 'Plan trial extended successfully' })
  } catch (error) {
    logger.error('Error extending venue plan trial', {
      venueId: req.params.venueId,
      tier: req.body?.tier,
      days: req.body?.days,
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get revenue metrics for a date range
 */
export async function getRevenueMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { startDate, endDate } = req.query

    const start = startDate ? new Date(startDate as string) : undefined
    const end = endDate ? new Date(endDate as string) : undefined

    const metrics = await superadminService.getRevenueMetrics(start, end)

    logger.info('Revenue metrics retrieved successfully', {
      startDate: start?.toISOString(),
      endDate: end?.toISOString(),
      totalRevenue: metrics.totalRevenue,
      userId: req.authContext?.userId,
    })

    res.json({
      success: true,
      data: metrics,
      message: 'Revenue metrics retrieved successfully',
    })
  } catch (error) {
    logger.error('Error getting revenue metrics', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get detailed revenue breakdown
 */
export async function getRevenueBreakdown(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { startDate, endDate } = req.query

    const start = startDate ? new Date(startDate as string) : undefined
    const end = endDate ? new Date(endDate as string) : undefined

    const breakdown = await superadminService.getRevenueBreakdown(start, end)

    logger.info('Revenue breakdown retrieved successfully', {
      startDate: start?.toISOString(),
      endDate: end?.toISOString(),
      venueCount: breakdown.byVenue.length,
      userId: req.authContext?.userId,
    })

    res.json({
      success: true,
      data: breakdown,
      message: 'Revenue breakdown retrieved successfully',
    })
  } catch (error) {
    logger.error('Error getting revenue breakdown', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get list of all payment providers
 */
export async function getProvidersList(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.info('Getting providers list', { userId: req.authContext?.userId })

    const providers = await superadminService.getPaymentProvidersList()

    res.json({
      success: true,
      data: providers,
      message: 'Payment providers retrieved successfully',
    })
  } catch (error) {
    logger.error('Error getting providers list', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get list of merchant accounts
 */
export async function getMerchantAccountsList(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { providerId } = req.query

    logger.info('Getting merchant accounts list', {
      userId: req.authContext?.userId,
      providerId,
    })

    const merchantAccounts = await superadminService.getMerchantAccountsList(providerId as string)

    res.json({
      success: true,
      data: merchantAccounts,
      message: 'Merchant accounts retrieved successfully',
    })
  } catch (error) {
    logger.error('Error getting merchant accounts list', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get simplified venues list for dropdowns
 */
export async function getVenuesListSimple(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.info('Getting venues list (simple)', { userId: req.authContext?.userId })

    const venues = await superadminService.getVenuesListSimple()

    res.json({
      success: true,
      data: venues,
      message: 'Venues list retrieved successfully',
    })
  } catch (error) {
    logger.error('Error getting venues list', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}

/**
 * Get Master TOTP setup data for Google Authenticator
 *
 * Returns the otpauth:// URI that can be rendered as a QR code
 * in the dashboard for superadmins to scan with Google Authenticator.
 *
 * Security: Only accessible to SUPERADMIN role (via checkPermission middleware)
 */
export async function getMasterTotpSetup(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.warn('🔑 [MASTER TOTP] Setup data requested', { userId: req.authContext?.userId })

    const totpSecret = process.env.TOTP_MASTER_SECRET
    if (!totpSecret) {
      logger.error('🔑 [MASTER TOTP] TOTP_MASTER_SECRET not configured')
      res.status(500).json({
        success: false,
        message: 'TOTP Master not configured. Add TOTP_MASTER_SECRET to environment.',
      })
      return
    }

    // Generate otpauth:// URI for Google Authenticator
    // Format: otpauth://totp/LABEL?secret=SECRET&issuer=ISSUER&digits=8&period=60
    // Include environment (DEV/PROD) to differentiate in Google Authenticator
    const env = process.env.NODE_ENV === 'production' ? 'PROD' : 'DEV'
    const issuer = `Avoqado MasterKey (${env})`
    const label = 'MasterAdmin'
    const uri = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(label)}?secret=${totpSecret}&issuer=${encodeURIComponent(issuer)}&digits=8&period=60&algorithm=SHA1`

    res.json({
      success: true,
      data: {
        uri,
        issuer,
        label,
        digits: 8,
        period: 60,
        algorithm: 'SHA1',
      },
      message: 'TOTP setup data retrieved successfully',
    })
  } catch (error) {
    logger.error('Error getting TOTP setup', {
      error: error instanceof Error ? error.message : 'Unknown error',
      userId: req.authContext?.userId,
    })
    next(error)
  }
}
