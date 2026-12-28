import { NextFunction, Request, Response } from 'express'
import * as printStationService from '../../services/dashboard/printStation.dashboard.service'
import { getKitchenPendingAlerts } from '../../services/printing/kitchenPending.service'
import { PANTALLA_ABIERTA_A_CLIENTES } from '../../services/kds/kitchenDisplayRelease'

const actor = (req: Request): string | undefined => (req as any).authContext?.userId

// ── Printers ──
export async function listPrinters(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.listPrinters(req.params.venueId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function createPrinter(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.createPrinter(req.params.venueId, req.body, actor(req))
    res.status(201).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function updatePrinter(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.updatePrinter(req.params.venueId, req.params.printerId, req.body, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function deletePrinter(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.deletePrinter(req.params.venueId, req.params.printerId, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

// ── Impresoras que no imprimen ──
export async function getKitchenPending(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await getKitchenPendingAlerts(req.params.venueId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

// ── Stations ──
export async function listStations(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.listStations(req.params.venueId)
    // `kitchenDisplayOpenToClients`: el dashboard enseña la casilla al dueño sólo cuando la etapa 3 se lanzó.
    res.status(200).json({ success: true, data, kitchenDisplayOpenToClients: PANTALLA_ABIERTA_A_CLIENTES })
  } catch (error) {
    next(error)
  }
}

export async function createStation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.createStation(req.params.venueId, req.body, actor(req))
    res.status(201).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function updateStation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.updateStation(req.params.venueId, req.params.stationId, req.body, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * Casilla «pantalla de cocina» de una estación — la ruta pide `printers:manage`; prender pasa además por la puerta de
 * lanzamiento (`PANTALLA_ABIERTA_A_CLIENTES`) y el plan, en el servicio. Apagar siempre se puede.
 */
export async function setKitchenDisplay(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.setKitchenDisplay(req.params.venueId, req.params.stationId, req.body.enabled, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function deleteStation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.deleteStation(req.params.venueId, req.params.stationId, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

// ── Gateway ──
export async function getGateway(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.getGateway(req.params.venueId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function upsertGateway(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.upsertGateway(req.params.venueId, req.body, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

// ── Routing ──
export async function getRouting(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.getRouting(req.params.venueId, req.query)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function assignRouting(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.assignRouting(req.params.venueId, req.body, actor(req))
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

export async function previewRouting(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const data = await printStationService.previewRouting(req.params.venueId, req.body)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}
