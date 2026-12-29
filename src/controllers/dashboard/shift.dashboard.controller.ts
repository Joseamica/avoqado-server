import { NextFunction, Request, Response } from 'express'
import * as shiftDashboardService from '../../services/dashboard/shift.dashboard.service'
import * as cashCountCorrectionService from '../../services/dashboard/cashCountCorrection.service'

export async function getShifts(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId

    const page = Number(req.query.page || '1')
    const pageSize = Number(req.query.pageSize || '10')

    if (isNaN(page) || isNaN(pageSize) || page <= 0 || pageSize <= 0) {
      res.status(400).json({
        error: 'Invalid pagination parameters. page and pageSize must be positive numbers',
      })
      return
    }

    const filters = {
      staffId: req.query.staffId as string,
      startTime: req.query.startTime as string,
      endTime: req.query.endTime as string,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
    }

    const result = await shiftDashboardService.getShifts(venueId, page, pageSize, filters)

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

export async function getShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const shiftId: string = req.params.shiftId

    const incluirEsperado = (req as any).puedeVerEsperado === true
    const result =
      req.query.view === 'state'
        ? await shiftDashboardService.getShiftById(venueId, shiftId, incluirEsperado, 'state')
        : await shiftDashboardService.getShiftById(venueId, shiftId, incluirEsperado)

    if (!result) {
      res.status(404).json({
        error: 'Shift not found',
      })
      return
    }

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

export async function getShiftsSummary(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId

    const filters = {
      staffId: req.query.staffId as string,
      startTime: req.query.startTime as string,
      endTime: req.query.endTime as string,
    }

    const result = await shiftDashboardService.getShiftsSummary(venueId, filters)

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

export async function deleteShift(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const shiftId: string = req.params.shiftId
    // QUIÉN borró. Mismo motivo que en `updateShift`: el servicio no ve el `authContext`, y sin
    // el actor la bitácora —única evidencia que sobrevive a un borrado duro— quedaría anónima.
    const performedBy: string | undefined = (req as any).authContext?.userId

    const deleted = await shiftDashboardService.deleteShift(venueId, shiftId, performedBy)

    if (!deleted) {
      res.status(404).json({
        error: 'Shift not found',
      })
      return
    }

    res.status(204).send() // 204 No Content for successful deletion
  } catch (error) {
    next(error)
  }
}

export async function updateShift(
  req: Request<{ venueId: string; shiftId: string }, {}, shiftDashboardService.UpdateShiftData>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const venueId: string = req.params.venueId
    const shiftId: string = req.params.shiftId
    const updateData = req.body
    // QUIÉN editó. El servicio no ve el `authContext`, así que el actor se le pasa: sin él la
    // bitácora diría "alguien sin identificar" sobre una edición que puede mover el descuadre.
    // `puedeVerEsperado` lo marca `marcarPermiso` en la ruta, igual que en el detalle del turno:
    // sin él, una gaveta ABIERTA no revela su esperado ni siquiera para recalcular.
    const result = await shiftDashboardService.updateShift(venueId, shiftId, updateData, {
      performedBy: (req as any).authContext?.userId,
      puedeVerEsperado: (req as any).puedeVerEsperado === true,
    })

    if (!result) {
      res.status(404).json({
        error: 'Shift not found',
      })
      return
    }

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/** POST …/shifts/:shiftId/cash-count-correction — el gerente corrige el conteo de un corte cerrado. */
export async function correctCashCount(
  req: Request<{ venueId: string; shiftId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { countedCash, reason, expectedCurrentCount, expectedResultingDifference, expectedCorrectionCount } = req.body
    const result = await cashCountCorrectionService.correctCashCount({
      venueId: req.params.venueId,
      shiftId: req.params.shiftId,
      countedCash,
      reason,
      expectedCurrentCount,
      expectedResultingDifference,
      expectedCorrectionCount,
      // Sin actor la fila de bitácora quedaría sin autor; detrás de la autenticación siempre hay uno, y aquí no se inventa.
      staffId: (req as any).authContext?.userId,
      source: 'DASHBOARD',
    })
    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}
