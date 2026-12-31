import type { NextFunction, Request, Response } from 'express'
import logger from '@/config/logger'
import { ForbiddenError } from '@/errors/AppError'
import { costosSePuedenOcultar, PERMISO_VER_COSTOS, taparCostos } from '@/lib/costosOcultos'
import { tienePermisoEnVenue } from './permissionFlag.middleware'

/**
 * Contabilidad se ve con su propio permiso (`accounting:read`), el catálogo maestro de la organización con el puesto en ella (founder, 30-dic) y lo
 * que cuesta UN encargo con `work-orders:view-costs`, que tapa su propia vista.
 */
const CON_SU_PROPIO_PERMISO = /\/accounting(\/|$)|\/venues\/[^/]+\/work-orders(\/|$)|\/organizations\/[^/]+\/master-catalog(\/|$)/

const preguntas = new WeakMap<object, Map<string, Promise<boolean>>>()

/** ¿Quien pide ve costos en este negocio? Mientras nada se oculta contesta que sí sin leer nada. Falla CERRADO. Una lectura por petición. */
export async function veLosCostos(req: Request<any, any, any, any>): Promise<boolean> {
  if (!costosSePuedenOcultar()) return true
  const venueId = String(req.params?.venueId ?? '')
  const yaPreguntado = preguntas.get(req) ?? new Map<string, Promise<boolean>>()
  preguntas.set(req, yaPreguntado)
  let respuesta = yaPreguntado.get(venueId)
  if (!respuesta) {
    respuesta = tienePermisoEnVenue(req as Request, PERMISO_VER_COSTOS).catch(error => {
      logger.error('No se pudo leer si ve costos: se trata como que no', { error })
      return false
    })
    yaPreguntado.set(venueId, respuesta)
  }
  return respuesta
}

/**
 * «Ver costos y márgenes» (hz:e255fb63:D1): la ÚNICA salida JSON donde se tapan. Va antes de los routers del personal, así que una ruta nueva
 * queda cubierta sin acordarse de ella. Primero se tapa y luego se pregunta: sin costos en la respuesta no se consulta nada.
 */
export function ocultarCostos(req: Request, res: Response, next: NextFunction): void {
  if (!costosSePuedenOcultar()) return next()
  const ruta = req.originalUrl.split('?')[0]
  if (CON_SU_PROPIO_PERMISO.test(ruta)) return next()

  const json = res.json.bind(res)
  res.json = (cuerpo: unknown) => {
    const tapado = taparCostos(cuerpo, ruta)
    if (tapado === cuerpo) return json(cuerpo)
    void veLosCostos(req)
      .then(losVe => {
        if (res.headersSent) return
        // El panel corrige con esto un permiso que le acaban de quitar, antes de pintar «$0.00» (`costosAlDia.ts` del DASHBOARD).
        if (!losVe) res.setHeader('X-Costos-Ocultos', '1')
        json(losVe ? cuerpo : tapado)
      })
      .catch(next)
    return res
  }
  next()
}

/** Lo que es sólo dinero, o pone un precio de compra: sin la casilla no hay nada útil que contestar. */
export async function exigirVerCostos(req: Request<any, any, any, any>, _res: Response, next: NextFunction): Promise<void> {
  next(
    (await veLosCostos(req)) ? undefined : new ForbiddenError('Para esto necesitas ver costos. Pídeselo a un gerente.', 'COSTOS_OCULTOS'),
  )
}
