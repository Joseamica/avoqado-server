import type { NextFunction, Request, Response } from 'express'

import { BadRequestError } from '@/errors/AppError'
import { resolveRequestVenueId } from '@/middlewares/checkPermission.middleware'
import { leerAsistenciaAClases } from '@/services/dashboard/asistenciaAClases.service'
import { pideDiaDeNegocio } from '@/utils/diaDeNegocio'

/** Un parámetro repetido (`?productId=a&productId=b`) llega como arreglo: cuenta como si no viniera. */
const texto = (valor: unknown) => (typeof valor === 'string' && valor ? valor : undefined)

/** Asistencia a clases (hz:99e19f75:D4). Los topes (página, un año) los pone el servicio: también lo llama el MCP. */
export async function classAttendanceReport(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveRequestVenueId(req, req.authContext!)
    if (!venueId) throw new BadRequestError('Falta indicar el negocio.')

    const { from, to, page, pageSize, productId, staffId } = req.query
    const data = await leerAsistenciaAClases(venueId, {
      from: texto(from),
      to: texto(to),
      diaDeNegocio: pideDiaDeNegocio(req.query),
      page: Number(page),
      pageSize: Number(pageSize),
      productId: texto(productId),
      staffId: texto(staffId),
    })
    res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}
