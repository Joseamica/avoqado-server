import { formatInTimeZone } from 'date-fns-tz'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import prisma from '@/utils/prismaClient'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'
import { diaDeNegocioDe, hoyDeNegocio } from '@/utils/diaDeNegocio'

/** Código estable cuando un venue sin ADVANCED_REPORTS pide más que «hoy» del resumen de ventas. */
export const PLAN_LIMIT_RANGE_CODE = 'PLAN_LIMIT_RANGE'

export const RESPUESTA_RANGO_FUERA_DEL_PLAN = {
  error: 'Plan limit',
  message: 'El histórico de ventas requiere el plan Pro. El plan Gratis incluye el resumen de ventas de hoy.',
  code: PLAN_LIMIT_RANGE_CODE,
  featureCode: 'ADVANCED_REPORTS',
  subscriptionRequired: true,
} as const

/**
 * true ⇒ el plan del venue no le deja ese rango (sólo «hoy» en su zona). Fechas inválidas ⇒ false: las rechaza quien valida (400).
 * La usan el middleware del GET viejo y el exportador de ventas detalladas: el mismo candado en los dos caminos.
 * «Hoy» es el de calendario (un panel viejo) O el día de negocio de hoy (hz:117e7d39:D6): a la 1:30 a. m. el «Hoy» del panel nuevo va de
 * las 4:00 de ayer a las 3:59:59.999 de hoy, y no se bloquea.
 */
export async function rangoBloqueadoPorPlan(venueId: string, startDate: string, endDate: string): Promise<boolean> {
  if (await venueHasFeatureAccess(venueId, 'ADVANCED_REPORTS')) return false
  const start = new Date(startDate)
  const end = new Date(endDate)
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return false
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  // «GMT-6» guardado (altas viejas) no es IANA y `formatInTimeZone` tronaba con 500 (hz:fefa11b6:D15): la misma zona del cálculo que
  // el resumen y su exporte.
  const timezone = zonaDelCalculo(venue?.timezone)
  const hoy = formatInTimeZone(new Date(), timezone, 'yyyy-MM-dd')
  if (formatInTimeZone(start, timezone, 'yyyy-MM-dd') === hoy && formatInTimeZone(end, timezone, 'yyyy-MM-dd') === hoy) return false
  const hoyNegocio = hoyDeNegocio(timezone)
  return !(diaDeNegocioDe(start, timezone) === hoyNegocio && diaDeNegocioDe(end, timezone) === hoyNegocio)
}

/**
 * Carril F2: comparar con otro periodo es de Pro (`ADVANCED_REPORTS`, el mismo resolutor del candado de rango: concesiones, exentos y
 * demo incluidos). Se revisa antes de leer el periodo comparado; aunque los dos rangos fueran de hoy, sin el plan no se compara.
 */
export async function comparacionBloqueadaPorPlan(venueId: string): Promise<boolean> {
  return !(await venueHasFeatureAccess(venueId, 'ADVANCED_REPORTS'))
}
