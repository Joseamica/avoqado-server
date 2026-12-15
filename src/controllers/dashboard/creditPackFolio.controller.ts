import type { NextFunction, Request, Response } from 'express'
import { permisosEnElVenue } from '../../middlewares/permissionFlag.middleware'
import { devolverPaquete, estadoDelPaqueteEnElFolio } from '../../services/creditPacks/puertaDelPaquete'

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

/** «Devolver paquete» y «Devolver más». El cuerpo ya viene validado (`refundPackInFolioSchema`); se arma campo por campo. */
export async function refundPackInFolio(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId, orderItemId } = req.params
    const { idempotencyKey, paymentId, amountCents, destino, clasesVistas, movimientosVistos, devolucionesDelFolioVistas } = req.body
    const resultado = await devolverPaquete({
      venueId,
      orderId,
      orderItemId,
      staffId: (req as any).authContext.userId,
      puede: await permisosEnElVenue(req, venueId),
      idempotencyKey,
      paymentId,
      amountCents,
      destino,
      clasesVistas,
      movimientosVistos,
      devolucionesDelFolioVistas,
    })
    res.status(201).json(resultado)
  } catch (error) {
    next(error)
  }
}
