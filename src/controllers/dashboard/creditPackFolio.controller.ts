import type { NextFunction, Request, Response } from 'express'
import { permisosEnElVenue } from '../../middlewares/permissionFlag.middleware'
import { estadoDelPaqueteEnElFolio } from '../../services/creditPacks/puertaDelPaquete'

/**
 * El paquete de clases en el folio (hz:433063d4:D18). Responde el objeto sin envoltura, como `creditPack.dashboard.controller.ts`.
 * La sucursal es la de la URL, la que autorizó `checkPermission`.
 */
export async function getCreditPackFolio(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    res.json(await estadoDelPaqueteEnElFolio({ venueId, orderId, puede: await permisosEnElVenue(req, venueId) }))
  } catch (error) {
    next(error)
  }
}
