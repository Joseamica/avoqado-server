import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { DateTime } from 'luxon'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { getVentasPorHoraLaboral } from '@/services/dashboard/ventasPorHoraLaboral.service'
import { businessDayStart } from '@/services/shared/cashDrawerAutoClose'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'

const conLaCifra = (p: Record<string, unknown> | null) => {
  if (!p || !('segundos' in p)) return p
  const segundos = p.segundos as number
  return {
    ...p,
    horas: Math.round((segundos / 3600) * 100) / 100,
    ventasPorHora: segundos > 0 ? Math.round(((p.cobrado as number) / (segundos / 3600)) * 100) / 100 : null,
  }
}

/**
 * «Ventas por hora laboral» (hz:117e7d39:D5): la misma tarjeta de Reportes › Gráficas (Home), con los MISMOS permisos que la web
 * (`analytics:read` y `attendance:read`, Codex r1 #9). Catálogo libre (no está en el certificado).
 */
export function registerSalesPerLaborHourTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'sales_per_labor_hour',
    'Sales per labor hour of a venue you can access, the same card as the dashboard (Reports › Charts (Home)): money collected (the "Total sales" rule: completed charges by their real time, without tips) divided by the hours recorded on the time clock, both in the SAME window of business days. A business day runs from 4:00 a.m. to 4:00 a.m. of the next day in the venue time zone, so a night shift stays in one day; "today" before 4:00 a.m. is still yesterday\'s business day. Hours are exact to the second, clipped to the window and to 24 h per time entry, without breaks or rejected entries; an open entry counts until now. Returns the period and the previous one of the same length (cut at the same time if the current one is in progress), each with collected (pesos), seconds, hours, salesPerLaborHour as ventasPorHora (null when there are no hours), time entries and "porRevisar" (forgotten clock-outs, shifts over 24 h and people with overlapping entries, to review in Attendance). checadorApagado = the time clock is turned off. Dates are venue-local business days YYYY-MM-DD; default the current business day; up to 366 days.',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('First business day YYYY-MM-DD (default: toDate)'),
      toDate: z.string().optional().describe('Last business day YYYY-MM-DD (default: the current business day)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // the dashboard card
      guard.requirePermission('attendance:read', venueId) // the hours are Attendance data

      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = zonaDelCalculo(venue?.timezone)
      const hoy = DateTime.fromJSDate(businessDayStart(new Date(), tz)).setZone(tz).toFormat('yyyy-MM-dd')
      const hasta = toDate ?? hoy
      const r = await getVentasPorHoraLaboral(venueId, fromDate ?? hasta, hasta)
      return text({
        venueId,
        timezone: tz,
        checadorApagado: r.checadorApagado,
        actual: conLaCifra(r.actual as Record<string, unknown>),
        anterior: conLaCifra(r.anterior as Record<string, unknown> | null),
      })
    },
  )
}
