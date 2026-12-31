import { NextFunction, Request, Response } from 'express'
import * as generalStatsService from '../../services/dashboard/generalStats.dashboard.service'
import { ventasDeHoy } from '../../services/dashboard/ventasDeHoy.service'
import * as ventasPorHoraLaboralService from '../../services/dashboard/ventasPorHoraLaboral.service'
import { tienePermisoEnVenue } from '../../middlewares/permissionFlag.middleware'
import { BasicMetricsDetailsQuery, BasicMetricsQuery, GeneralStatsQuery } from '../../schemas/dashboard/generalStats.schema'
import { ForbiddenError } from '../../errors/AppError'
import { pideDiaDeNegocio } from '../../utils/diaDeNegocio'

/**
 * Controller para obtener estadísticas generales del dashboard
 * Ruta: GET /api/v1/dashboard/venues/:venueId/general-stats
 */
export async function getGeneralStats(
  req: Request<{ venueId: string }, {}, {}, GeneralStatsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const filters = req.query

    const generalStats = await generalStatsService.getGeneralStatsData(venueId, filters)

    res.status(200).json(generalStats)
  } catch (error) {
    next(error)
  }
}

/**
 * Controller para obtener métricas básicas del dashboard (carga prioritaria)
 * Ruta: GET /api/v1/dashboard/venues/:venueId/basic-metrics
 */
export async function getBasicMetrics(
  req: Request<{ venueId: string }, {}, {}, BasicMetricsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const filters = req.query

    // hz:117e7d39:D6: el día de la semana con el día de negocio sólo si el panel manda la marca.
    const basicMetrics = await generalStatsService.getBasicMetricsData(venueId, filters, { diaDeNegocio: pideDiaDeNegocio(req.query) })

    res.status(200).json(basicMetrics)
  } catch (error) {
    next(error)
  }
}

/**
 * «Ventas netas», brutas, descuentos y devoluciones del Inicio, iguales al Resumen de ventas (Asana 1221065540549451).
 * Ruta: GET /api/v1/dashboard/venues/:venueId/basic-metrics/ventas
 */
export async function getVentasDelInicio(
  req: Request<{ venueId: string }, {}, {}, BasicMetricsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    res.status(200).json(await generalStatsService.getVentasDelInicio(req.params.venueId, req.query))
  } catch (error) {
    next(error)
  }
}

/** Rutas: GET /api/v1/{dashboard,mobile}/venues/:venueId/ventas-de-hoy. Ignora cualquier fecha que llegue. */
export async function getVentasDeHoy(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    res.status(200).json({ success: true, data: await ventasDeHoy(req.params.venueId) })
  } catch (error) {
    next(error)
  }
}

/**
 * Página acotada de filas para una exportación explícita del dashboard.
 * Ruta: GET /api/v1/dashboard/venues/:venueId/basic-metrics/details
 */
export async function getBasicMetricsDetails(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    // validateRequest parsed/coerced this query before the controller. Express'
    // generic still exposes ParsedQs at route-registration time, so narrow here.
    const filters = req.query as unknown as BasicMetricsDetailsQuery
    const page = await generalStatsService.getBasicMetricsDetailsPage(req.params.venueId, filters)
    res.status(200).json(page)
  } catch (error) {
    next(error)
  }
}

/**
 * Controller para obtener datos de charts específicos
 * Ruta: GET /api/v1/dashboard/venues/:venueId/charts/:chartType
 */
export async function getChartData(
  req: Request<{ venueId: string; chartType: string }, {}, {}, GeneralStatsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, chartType } = req.params
    const filters = req.query

    // La gráfica de reservas trae los números de Reservaciones: sólo con el permiso de esa pantalla (hz:117e7d39:D3).
    if (chartType === 'reservation-overview' && !(await tienePermisoEnVenue(req, 'reservations:read'))) {
      throw new ForbiddenError('Necesitas permiso de Reservaciones para ver esta gráfica')
    }

    const chartData = await generalStatsService.getChartData(venueId, chartType, filters, { diaDeNegocio: pideDiaDeNegocio(req.query) })

    res.status(200).json(chartData)
  } catch (error) {
    next(error)
  }
}

/**
 * Controller para obtener métricas extendidas específicas
 * Ruta: GET /api/v1/dashboard/venues/:venueId/metrics/:metricType
 */
export async function getExtendedMetrics(
  req: Request<{ venueId: string; metricType: string }, {}, {}, GeneralStatsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, metricType } = req.params
    const filters = req.query

    // Las reservas de «Gráficas (Home)» son de Reservaciones: sólo con el permiso de esa pantalla (hz:117e7d39:D1, Codex r2 #3).
    const conReservas = metricType === 'indicadores' && (await tienePermisoEnVenue(req, 'reservations:read'))
    const metricsData = await generalStatsService.getExtendedMetrics(venueId, metricType, filters, { conReservas })

    res.status(200).json(metricsData)
  } catch (error) {
    next(error)
  }
}

/**
 * «Ventas por hora laboral» (hz:117e7d39:D5): lo cobrado y las horas del checador en el día de negocio.
 * Las horas son de Asistencia: sin `attendance:read` se contesta `{ sinPermiso }` SIN consultar nada (la tarjeta pinta «—»).
 * Ruta: GET /api/v1/dashboard/venues/:venueId/ventas-por-hora-laboral?desde=AAAA-MM-DD&hasta=AAAA-MM-DD
 */
export async function getVentasPorHoraLaboral(
  req: Request<
    { venueId: string },
    {},
    {},
    { desde: string; hasta: string; anteriorDesde?: string; anteriorHasta?: string; mover?: string }
  >,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    if (!(await tienePermisoEnVenue(req, 'attendance:read'))) {
      res.status(200).json({ sinPermiso: 'attendance:read' })
      return
    }
    const { desde, hasta, anteriorDesde, anteriorHasta, mover } = req.query
    const comparar = anteriorDesde && anteriorHasta ? { desde: anteriorDesde, hasta: anteriorHasta, mover } : undefined
    res.status(200).json(await ventasPorHoraLaboralService.getVentasPorHoraLaboral(req.params.venueId, desde, hasta, new Date(), comparar))
  } catch (error) {
    next(error)
  }
}
