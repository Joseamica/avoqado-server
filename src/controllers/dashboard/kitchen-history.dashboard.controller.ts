import type { NextFunction, Request, Response } from 'express'

import { BadRequestError } from '@/errors/AppError'
import { resolveRequestVenueId } from '@/middlewares/checkPermission.middleware'
import { leerHistorialDeCocina } from '@/services/dashboard/historialDeCocina.service'
import { pideDiaDeNegocio } from '@/utils/diaDeNegocio'

/** Un parámetro repetido (`?q=a&q=b`) llega como arreglo: cuenta como si no viniera. */
const texto = (valor: unknown) => (typeof valor === 'string' ? valor : undefined)

/** Historial de comandas de cocina (hz:nube0000:na45839e). Los topes (página, 92 días) los pone el servicio: también lo llama el MCP. */
export async function kitchenHistoryReport(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveRequestVenueId(req, req.authContext!)
    if (!venueId) throw new BadRequestError('Falta indicar el negocio.')

    const { from, to, page, pageSize, stationId, q } = req.query
    const data = await leerHistorialDeCocina(venueId, {
      from: texto(from),
      to: texto(to),
      diaDeNegocio: pideDiaDeNegocio(req.query),
      page: Number(page),
      pageSize: Number(pageSize),
      stationId: texto(stationId),
      q: texto(q),
    })
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}
