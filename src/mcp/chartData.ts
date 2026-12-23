import prisma from '@/utils/prismaClient'
import { getCategoryMixConDato, getChartData } from '@/services/dashboard/generalStats.dashboard.service'
import { finDelDiaDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'

/**
 * MCP wrapper for getChartData that fixes the venue-local date window.
 *
 * getChartData → parseDateRange parses a bare `YYYY-MM-DD` as UTC midnight and
 * uses it as the START of `to` (not end-of-day), with NO timezone conversion. So
 * a bare `toDate: "2026-06-15"` silently (a) drops the whole last day and (b)
 * shifts the window ~6h early for a UTC-6 venue — the operator's "today" vanishes
 * and totals undercount. (The dashboard avoids this by sending precise
 * timestamps, which is why the two disagreed.)
 *
 * Here we convert the operator's venue-LOCAL dates to real UTC instants of the BUSINESS day (hz:117e7d39:D6): fromDate → its
 * 4:00 a. m., toDate → 1 ms before 4:00 a. m. of the next day, and the chart buckets by business day too (`diaDeNegocio`), never
 * a 4:00 window with midnight bars. Omitted dates fall through to getChartData's own default (last 7 × 24 h .. now), which is
 * instant-based and has no day boundary.
 */
export async function getVenueChartData(
  venueId: string,
  chartType: string,
  range: { fromDate?: string; toDate?: string },
): Promise<unknown> {
  return getChartData(venueId, chartType, await ventanaDelNegocio(venueId, range), { diaDeNegocio: true })
}

/** El mix por categoría en esa misma ventana, con el DATO de la categoría (`null` = ventas sin categoría) en vez de su etiqueta. */
export async function getVenueCategoryMix(venueId: string, range: { fromDate?: string; toDate?: string }) {
  return getCategoryMixConDato(venueId, await ventanaDelNegocio(venueId, range))
}

async function ventanaDelNegocio(venueId: string, range: { fromDate?: string; toDate?: string }) {
  const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
  const fromDate = range.fromDate ? inicioDelDiaDeNegocio(range.fromDate, tz).toISOString() : undefined
  const toDate = range.toDate ? finDelDiaDeNegocio(range.toDate, tz).toISOString() : undefined
  return { fromDate, toDate }
}
