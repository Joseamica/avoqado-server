import { formatInTimeZone } from 'date-fns-tz'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import prisma from '@/utils/prismaClient'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'
import { diaDeNegocioDe, hoyDeNegocio } from '@/utils/diaDeNegocio'
import { fraseDelCandado } from '@/mcp/planGate'
import { nombreDeGratis, vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'

/** Código estable cuando un venue sin ADVANCED_REPORTS pide más que «hoy» del resumen de ventas. */
export const PLAN_LIMIT_RANGE_CODE = 'PLAN_LIMIT_RANGE'

const hoyEnGratis = (gratis: string) => `El plan ${gratis} incluye el resumen de ventas de hoy.`
const requiere = (plan: string, hoy: string) => `El histórico de ventas requiere el plan ${plan}. ${hoy}`

/**
 * El cuerpo de develop menos su texto (con la v1 o apagado, `respuestaRangoFueraDelPlan` arma el mismo). Ola r8 (H): sin `message` aquí,
 * el módulo no llama a otro al cargar (calcular `nombreDeGratis(null)` al cargar tumbaba las rutas del panel donde ese módulo se simula).
 */
export const RESPUESTA_RANGO_FUERA_DEL_PLAN = {
  error: 'Plan limit',
  code: PLAN_LIMIT_RANGE_CODE,
  featureCode: 'ADVANCED_REPORTS',
  subscriptionRequired: true,
} as const

/**
 * Ola r6 (seguimiento): con planes libres, el plan que la compra le vendería a ese negocio y el nombre publicado de Gratis; apagado o
 * con la v1, el cuerpo de develop byte por byte (ni lee la oferta apagado).
 */
export async function respuestaRangoFueraDelPlan(venueId: string): Promise<typeof RESPUESTA_RANGO_FUERA_DEL_PLAN & { message: string }> {
  const hoy = hoyEnGratis(nombreDeGratis(PLANES_LIBRES_LISTOS ? await vigenteV2ParaMostrar() : null))
  const message = await fraseDelCandado('ADVANCED_REPORTS', venueId, {
    conPlan: plan => requiere(plan, hoy),
    retirada: `El histórico de ventas ya no se incluye en los planes. ${hoy}`,
    escribenos: `El histórico de ventas no viene en tu plan. Escríbenos para agregarlo. ${hoy}`,
  })
  // El orden de los campos de develop: `error`, `message` y luego el resto.
  const { error, ...resto } = RESPUESTA_RANGO_FUERA_DEL_PLAN
  return { error, message, ...resto }
}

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
