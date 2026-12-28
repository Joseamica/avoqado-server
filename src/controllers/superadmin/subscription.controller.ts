import { Request, Response, NextFunction } from 'express'
import type { z } from 'zod'
import type { listSubscriptionsSchema } from '@/routes/superadmin/subscription.schemas'
import {
  activateVenuePlan,
  deactivateVenuePlan,
  grantVenuePlanTrial,
  getSubscriptionOverview,
  getSubscriptionsForSuperadmin,
  getVenueSubscription,
  adjustVenuePlanEndDate,
} from '@/services/superadmin/subscription.service'
import { NotFoundError } from '@/errors/AppError'

/** GET /api/v1/superadmin/subscriptions/overview */
export async function overview(_req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getSubscriptionOverview()
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** GET /api/v1/superadmin/subscriptions/venues?state=&q=&sort=&dir=&page=&pageSize= */
export async function venues(req: Request, res: Response, next: NextFunction) {
  try {
    // Ya validado y convertido por `listSubscriptionsSchema`.
    const { query } = req as unknown as z.infer<typeof listSubscriptionsSchema>
    const result = await getSubscriptionsForSuperadmin(query)
    res.json({ success: true, data: result.items, meta: { total: result.total, page: result.page, pageSize: result.pageSize } })
  } catch (error) {
    next(error)
  }
}

/** GET /api/v1/superadmin/subscriptions/venues/:venueId — the same row the list shows, by exact id («Corregir fin» re-reads it). */
export async function venue(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await getVenueSubscription(req.params.venueId)
    if (!data) throw new NotFoundError('No encontramos esa sucursal.')
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** POST /api/v1/superadmin/subscriptions/venues/:venueId/activate — turn the venue's PLAN_PRO on. */
export async function activate(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { userId } = (req as any).authContext
    const data = await activateVenuePlan(venueId, userId)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** POST /api/v1/superadmin/subscriptions/venues/:venueId/deactivate — turn the venue's PLAN_PRO off. */
export async function deactivate(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { userId } = (req as any).authContext
    const data = await deactivateVenuePlan(venueId, userId)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** POST /api/v1/superadmin/subscriptions/venues/:venueId/grant-trial — grant a DB-only PLAN_PRO trial of `days`. */
export async function grantTrial(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { days } = req.body as { days: number }
    const { userId } = (req as any).authContext
    const data = await grantVenuePlanTrial(venueId, days, userId)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** POST /api/v1/superadmin/subscriptions/venues/:venueId/adjust-end-date — shift the PLAN_PRO end date by `deltaDays`. */
export async function adjustEndDate(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const { deltaDays } = req.body as { deltaDays: number }
    const { userId } = (req as any).authContext
    const data = await adjustVenuePlanEndDate(venueId, deltaDays, userId)
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}
