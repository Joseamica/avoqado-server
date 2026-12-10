/**
 * Mobile Inventory Transfer Controller
 *
 * Handles inventory transfer management for POS mobile apps.
 */

import { NextFunction, Request, Response } from 'express'
import * as transferService from '../../services/mobile/transfer.mobile.service'

/**
 * List transfers
 * @route GET /api/v1/mobile/venues/:venueId/transfers
 */
export const listTransfers = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const page = parseInt(req.query.page as string) || 1
    const pageSize = Math.min(parseInt(req.query.pageSize as string) || 20, 50)

    const result = await transferService.listTransfers(venueId, page, pageSize)

    return res.json({ success: true, ...result })
  } catch (error) {
    next(error)
  }
}

/**
 * Get transfer detail
 * @route GET /api/v1/mobile/venues/:venueId/transfers/:id
 */
export const getTransfer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params

    const result = await transferService.getTransfer(id, venueId)

    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * Create transfer
 * @route POST /api/v1/mobile/venues/:venueId/transfers
 */
export const createTransfer = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const staffId = req.authContext?.userId || ''
    const { fromLocationName, toLocationName, items, notes } = req.body

    if (!fromLocationName || !toLocationName) {
      return res.status(400).json({ success: false, message: 'fromLocationName y toLocationName son requeridos' })
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'Se requiere al menos un producto (items)' })
    }

    const result = await transferService.createTransfer({
      venueId,
      staffId,
      fromLocationName,
      toLocationName,
      items,
      notes,
    })

    // Las apps del POS instaladas leen la transferencia en la raíz; `data` se queda (hz:8a5afd58:D1)
    return res.status(201).json({ success: true, ...result, data: result })
  } catch (error) {
    next(error)
  }
}

/**
 * Update transfer status
 * @route PUT /api/v1/mobile/venues/:venueId/transfers/:id/status
 */
export const updateStatus = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId, id } = req.params
    const staffId = req.authContext?.userId || ''
    const { status, fromStatus } = req.body

    if (!status) {
      return res.status(400).json({ success: false, message: 'status es requerido' })
    }

    // fromStatus: el estado que la tablet vio (opcional; las apps viejas no lo mandan) (hz:a96be2f0:D2)
    const visto = typeof fromStatus === 'string' ? fromStatus : undefined
    const result = await transferService.updateStatus(id, venueId, status, staffId, visto)

    return res.json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}
