/**
 * Encargos, la página del cliente: leer su cotización y aprobarla desde la liga, sin sesión. Las rutas, su CORS y sus límites viven en
 * `public.routes.ts`.
 *
 * La llave de la liga nunca llega a un log: la URL sale tapada (`SECRET_SEGMENT_AFTER`) y los errores pasan por `sinLaLlave`.
 */
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, RequestParamHandler, Response } from 'express'
import AppError from '@/errors/AppError'
import { enrichContext } from '@/observability/executionContext'
import { getVenueName } from '@/observability/venueNames'
import { encargoNoEncontrado } from '@/services/workOrders/candado'
import { aprobarPorLiga } from '@/services/workOrders/cotizacion.service'
import { leerEncargoPublico, negocioDeLaLiga } from '@/services/workOrders/publico.service'
import { ipDelCliente } from '@/utils/clientIp'

type ConLiga = Request<{ workOrderToken: string }>

/** Va antes que todo lo demás: así también lo llevan los errores, el límite y el preflight. */
export const sinGuardarNiIndexar: RequestHandler = (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' })
  next()
}

/** Un error de la base copia en su texto lo que se buscaba: sale uno igual, sin la llave. */
function sinLaLlave(error: unknown, token: string): unknown {
  if (error instanceof AppError) return error
  const { name, message, stack } = error instanceof Error ? error : new Error(String(error))
  const tapar = (texto: string) => texto.split(token).join('[redactado]')
  return Object.assign(new Error(tapar(message)), { name, stack: tapar(stack ?? '') })
}

/**
 * En cuanto la ruta trae la liga: de qué negocio es, para el log y el candado de los demos, y si abre. La que no abre contesta aquí su
 * 404, siempre el mismo, sin mirar el cuerpo.
 */
export const negocioDelEncargo: RequestParamHandler = async (_req, _res, next, token: string) => {
  try {
    const venueId = await negocioDeLaLiga(token)
    if (!venueId) return next(encargoNoEncontrado())
    enrichContext({ venueId, venueName: getVenueName(venueId) })
  } catch (error) {
    return next(sinLaLlave(error, token))
  }
  next()
}

async function encargoDe(token: string) {
  const data = await leerEncargoPublico(token)
  if (!data) throw encargoNoEncontrado() // le hicieron otra liga en este momento
  return data
}

export async function getEncargo(req: ConLiga, res: Response, next: NextFunction): Promise<void> {
  const token = req.params.workOrderToken
  try {
    res.json({ success: true, data: await encargoDe(token) })
  } catch (error) {
    next(sinLaLlave(error, token))
  }
}

/** `approvedNumber` es la versión por la que se preguntó; `data`, el encargo como quedó. */
export async function aprobarEncargo(req: ConLiga, res: Response, next: NextFunction): Promise<void> {
  const token = req.params.workOrderToken
  try {
    const { approvedNumber } = await aprobarPorLiga(token, req.body, { ip: ipDelCliente(req) ?? '' })
    res.json({ success: true, approvedNumber, data: await encargoDe(token) })
  } catch (error) {
    next(sinLaLlave(error, token))
  }
}

/** Lo demás bajo `/work-orders`: el mismo 404, y nunca el CORS abierto del resto de lo público. */
export const nadaMas: RequestHandler = (_req, _res, next) => next(encargoNoEncontrado())

/** Una liga con un `%` suelto: Express truena al leer la ruta, con la llave en el mensaje. Contesta como cualquier liga que no abre. */
export const ligaIlegible: ErrorRequestHandler = (error, _req, _res, next) =>
  next(error instanceof URIError ? encargoNoEncontrado() : error)
