import type { NextFunction, Request, Response } from 'express'
import { permisosEnElVenue } from '../../middlewares/permissionFlag.middleware'
import { registrarDevolucionPorFuera } from '../../services/creditPacks/devolucionPorFuera'
import {
  PERMISOS_DEL_FOLIO,
  absorberFaltante,
  devolverPaquete,
  estadoDelPaqueteEnElFolio,
  quitarAvisoDelFolio,
  retirarPaquete,
  type PermisoDelFolio,
} from '../../services/creditPacks/puertaDelPaquete'

/**
 * «¿Tiene este?» con los permisos de la puerta, leídos juntos: los que ya leyó la ruta (`checkTodosLosPermisos`), para que su candado y lo que
 * se pregunta después (el permiso de devolver en efectivo) salgan de la MISMA foto del puesto; si la ruta no los leyó, se leen aquí.
 */
async function permisosDelFolio(req: Request, venueId: string) {
  const tiene: Record<string, boolean> = (req as any).permisosLeidos ?? (await permisosEnElVenue(req, venueId, PERMISOS_DEL_FOLIO))
  return (permiso: PermisoDelFolio) => tiene[permiso] === true
}

/**
 * El paquete de clases en el folio (hz:433063d4:D18). Responde el objeto sin envoltura, como `creditPack.dashboard.controller.ts`.
 * La sucursal es la de la URL, la que autorizó `checkPermission`.
 */
export async function getCreditPackFolio(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    res.json(await estadoDelPaqueteEnElFolio({ venueId, orderId, puede: await permisosDelFolio(req, venueId) }))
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
      puede: await permisosDelFolio(req, venueId),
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

/** «Ya se devolvió por fuera». El cuerpo ya viene validado (`externalRefundInFolioSchema`); se arma campo por campo. */
export async function recordExternalRefundInFolio(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    const { idempotencyKey, paymentId, devolucionesDelFolioVistas, receiptNumber, description, paquetes, loDemasCents, propinaCents } =
      req.body
    const captura = await registrarDevolucionPorFuera({
      venueId,
      orderId,
      staffId: (req as any).authContext.userId,
      idempotencyKey,
      paymentId,
      devolucionesDelFolioVistas,
      receiptNumber,
      description,
      paquetes,
      loDemasCents,
      propinaCents,
    })
    res.status(201).json(captura)
  } catch (error) {
    next(error)
  }
}

/** «Retirar el paquete», desde su renglón o desde el caso. El cuerpo ya viene validado (`retirePackInFolioSchema`). */
export async function retirePackInFolio(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId, orderItemId } = req.params
    const { idempotencyKey, clasesVistas, movimientosVistos, faltanteVistoCents } = req.body
    res.json(
      await retirarPaquete({
        venueId,
        orderId,
        orderItemId,
        staffId: (req as any).authContext.userId,
        puede: await permisosDelFolio(req, venueId),
        idempotencyKey,
        clasesVistas,
        movimientosVistos,
        faltanteVistoCents,
      }),
    )
  } catch (error) {
    next(error)
  }
}

/** «El negocio absorbe». El cuerpo ya viene validado (`absorbPackShortfallSchema`). */
export async function absorbPackShortfall(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId } = req.params
    const { idempotencyKey, faltanteVistoCents } = req.body
    const puede = await permisosDelFolio(req, venueId)
    res.json(
      await absorberFaltante({ venueId, orderId, staffId: (req as any).authContext.userId, puede, idempotencyKey, faltanteVistoCents }),
    )
  } catch (error) {
    next(error)
  }
}

/** «Entendido» sobre el aviso de una devolución de la terminal. */
export async function dismissPackNotice(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, orderId, noticeId } = req.params
    await quitarAvisoDelFolio({ venueId, orderId, noticeId, staffId: (req as any).authContext.userId })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
}
