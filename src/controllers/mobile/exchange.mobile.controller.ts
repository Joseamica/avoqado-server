import type { Request, Response, NextFunction } from 'express'
import { marcarCobroDeLaPeticion } from '../../services/shared/cajaDelCobro'
import * as exchangeService from '../../services/exchanges/exchange.service'
import { esPosSinSoloSaldo } from '../../services/storeCredit/posSinSoloSaldo'

export async function cancelExchange(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const exchange = await exchangeService.cancelExchange({
      venueId: req.params.venueId,
      exchangeId: req.params.exchangeId,
      actorStaffId: req.authContext!.userId,
      origin: 'POS',
      reason: req.body.reason,
    })
    res.status(200).json({ success: true, data: { exchange } })
  } catch (error) {
    next(error)
  }
}

export async function completeExchange(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const exchange = await exchangeService.completeExchange({
      venueId: req.params.venueId,
      exchangeId: req.params.exchangeId,
      actorStaffId: req.authContext!.userId,
    })
    res.status(200).json({ success: true, data: { exchange } })
  } catch (error) {
    next(error)
  }
}

export async function createExchange(req: Request, res: Response, next: NextFunction): Promise<void> {
  marcarCobroDeLaPeticion({
    cajaDelCobro: req.body?.cajaDelCobro,
    deLaCola: req.body?.isOfflineReplay === true,
    createdAtLocal: req.body?.createdAtLocal,
  }) // varias cajas (D-M4)
  try {
    const { exchange, replay } = await exchangeService.createExchange({
      venueId: req.params.venueId,
      actorStaffId: req.authContext!.userId,
      body: req.body,
      posSinSoloSaldo: esPosSinSoloSaldo(req.headers),
    })
    res.status(replay ? 200 : 201).json({ success: true, data: { exchange } })
  } catch (error) {
    next(error)
  }
}
