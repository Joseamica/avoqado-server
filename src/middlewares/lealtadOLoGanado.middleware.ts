import type { NextFunction, Request, RequestHandler, Response } from 'express'
import { tieneLealtadGanada } from '@/services/loyalty/loGanado.service'
import { checkFeatureAccess } from './checkFeatureAccess.middleware'

const pedirElPlan = checkFeatureAccess('LOYALTY_PROGRAM')

/**
 * El candado de lealtad de la CAJA para USAR lo ganado (founder, 25-dic, hz:39ee10e9:D2): pasa la clienta que ya ganó algo en este
 * negocio aunque su plan ya no traiga lealtad; quien nunca ganó recibe el mismo 403 de siempre. Sólo para leer y canjear: ajustar o
 * configurar lleva `checkFeatureAccess`.
 */
export function lealtadOLoGanado(leerClienta: (req: Request) => unknown): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const clienta = leerClienta(req)
      const conSesion = Boolean((req as any).authContext?.userId)
      if (conSesion && typeof clienta === 'string' && clienta && (await tieneLealtadGanada(req.params.venueId, clienta))) return next()
      return await pedirElPlan(req, res, next)
    } catch (error) {
      return next(error)
    }
  }
}
