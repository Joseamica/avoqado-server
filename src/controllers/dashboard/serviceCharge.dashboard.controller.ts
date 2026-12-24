import { NextFunction, Request, Response } from 'express'
import * as serviceChargeService from '@/services/dashboard/serviceCharge.dashboard.service'
import { createServiceChargeBodySchema, updateServiceChargeBodySchema } from '@/schemas/dashboard/serviceCharge.schema'

/** GET /api/v1/dashboard/venues/:venueId/service-charges — encendidos y apagados. */
export async function listServiceCharges(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ serviceCharges: await serviceChargeService.listServiceChargeCatalog(req.params.venueId) })
  } catch (error) {
    next(error)
  }
}

/** POST /api/v1/dashboard/venues/:venueId/service-charges */
export async function createServiceCharge(req: Request, res: Response, next: NextFunction) {
  try {
    const body = createServiceChargeBodySchema.parse(req.body)
    const { userId } = (req as any).authContext
    res.status(201).json({ serviceCharge: await serviceChargeService.createServiceCharge(req.params.venueId, body, userId) })
  } catch (error) {
    next(error)
  }
}

/** PATCH /api/v1/dashboard/venues/:venueId/service-charges/:serviceChargeId */
export async function updateServiceCharge(req: Request, res: Response, next: NextFunction) {
  try {
    const { expectedUpdatedAt, ...cambios } = updateServiceChargeBodySchema.parse(req.body)
    const { venueId, serviceChargeId } = req.params
    const { userId } = (req as any).authContext
    res.json({
      serviceCharge: await serviceChargeService.updateServiceCharge(venueId, serviceChargeId, new Date(expectedUpdatedAt), cambios, userId),
    })
  } catch (error) {
    next(error)
  }
}
