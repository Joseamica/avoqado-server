import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { DateTime } from 'luxon'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { NOMBRE_DEL_CANAL, type SalesBreakdownRow } from '@/services/dashboard/salesSummaryCanales'
import { AVISO_PUENTE_QR_CAIDO } from '@/services/legacy/qrPayments.legacy.service'
import { rangoBloqueadoPorPlan, respuestaRangoFueraDelPlan } from '@/services/dashboard/salesSummaryPlanRange'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'

/** El nombre que ve el dueño en el panel (Reportes › Resumen de ventas › Ventas por canal); vive con la regla del canal. */
export { NOMBRE_DEL_CANAL }

export const NOMBRE_DEL_TIPO: Record<string, string> = {
  DINE_IN: 'En el local',
  TAKEOUT: 'Para llevar',
  DELIVERY: 'Entrega',
  PICKUP: 'Recoger',
  MANUAL_ENTRY: 'Registro directo',
  QUICK_PAYMENT: 'Cobro de un monto',
  QR_LEGACY: 'QR (sistema anterior), sin tipo',
  OTHER: 'Otro tipo',
}

const conNombre = (filas: SalesBreakdownRow[] | undefined, nombres: Record<string, string>) =>
  (filas ?? []).map(f => ({ ...f, label: nombres[f.key] ?? f.key }))

/**
 * El rango en días de NEGOCIO (hz:117e7d39:D6: de las 4:00 a. m. a 1 ms antes de las 4:00 del día siguiente), igual que el panel: sin
 * fechas, hoy de negocio y los seis días anteriores (`getLast7Days` del DASHBOARD; Codex r2 #7); a la 1:30 a. m. «hoy» todavía es ayer.
 * Una fecha que no existe (2026-02-30) o al revés se rechaza en vez de moverse sola.
 */
export function rangoDelNegocio(
  tz: string,
  fromDate?: string,
  toDate?: string,
): { startDate: string; endDate: string } | { error: string } {
  // Sólo vale un día que existe tal cual en la zona del negocio: Luxon movería un día saltado (Samoa, 30-dic-2011) al siguiente
  // (Codex r10 #2).
  const existe = (s: string) => {
    const d = DateTime.fromFormat(s, 'yyyy-MM-dd', { zone: tz })
    return d.isValid && d.toFormat('yyyy-MM-dd') === s
  }
  // Omitida es `undefined`; una fecha vacía ("") se rechaza como inválida, no se toma como omitida (Codex r9 #1).
  const hasta = toDate !== undefined ? toDate : hoyDeNegocio(tz)
  // Sin inicio, los siete días que terminan en el fin (hoy, si tampoco hay fin): sólo con un fin antiguo no sale un rango al revés
  // (Codex r8 #1).
  const desde = fromDate !== undefined ? fromDate : existe(hasta) ? addCivilDays(hasta, -6) : hasta
  if (!existe(desde) || !existe(hasta)) return { error: 'Las fechas van como AAAA-MM-DD y tienen que existir (por ejemplo 2026-11-01).' }
  if (desde > hasta) return { error: 'La fecha de inicio va antes que la de fin.' }
  return { startDate: inicioDelDiaDeNegocio(desde, tz).toISOString(), endDate: finDelDiaDeNegocio(hasta, tz).toISOString() }
}

/**
 * Carril G (hz:fefa11b6:D4 y D5): las ventas del Resumen de ventas repartidas por canal y por tipo de pedido, y lo cobrado por
 * adelantado que no es venta. Mismo permiso (`reports:read`) y mismo candado de rango que la pantalla, en TODOS los planes (decisión
 * del founder del 22-nov).
 */
export function registerSalesByChannelTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'sales_by_channel',
    'Sales of a venue you can access split by channel (where the sale came in: counter, tables, self-service kiosk, customer QR, online store, online payments, payment links, phone, recorded in the dashboard, Rappi, Uber Eats, DiDi Food, other delivery apps) and by order type (in the venue, takeout, delivery, pickup, direct record, amount-only charge), over a date range (venue-local days; default today and the 6 previous days, like the dashboard; on a venue without the Pro plan only today, and the default becomes today). Same numbers as the dashboard Sales Summary: each table adds up to its headline to the cent (gross sales, discounts, refunds, net sales, tips, Avoqado fees, third-party fees, net collected, transactions, refunds count; orders per row). Money in pesos. Also returns what was collected in advance and is NOT a sale (class packages bought online, in pesos and any other currency listed apart; reservation deposits net of refunds). Pass venueId; optionally fromDate/toDate (YYYY-MM-DD).',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z
        .string()
        .optional()
        .describe(
          'Start date YYYY-MM-DD, venue-local (default: 6 days before toDate, so 7 days ending on toDate; toDate defaults to today)',
        ),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('reports:read', venueId) // the same as the dashboard Sales Summary

      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      let window = rangoDelNegocio(tz, fromDate, toDate)
      if ('error' in window) return text({ ok: false, error: window.error })
      // El mismo candado de rango que el panel (la ruta del reporte lo aplica a todos, superadmin incluido): en un negocio Gratis
      // sólo «hoy». Sin fecha de inicio y con el fin en hoy (o sin fin) se le da «hoy» en vez de rechazarlo (Codex r7 #1); un
      // histórico pedido a propósito recibe el aviso del panel.
      if (await rangoBloqueadoPorPlan(venueId, window.startDate, window.endDate)) {
        const hoy = hoyDeNegocio(tz)
        if (fromDate || (toDate && toDate !== hoy))
          return text({ ok: false, planRequired: true, error: (await respuestaRangoFueraDelPlan(venueId)).message })
        window = rangoDelNegocio(tz, hoy, hoy) as { startDate: string; endDate: string }
      }

      const report = await getSalesSummary(venueId, {
        ...window,
        reportType: 'summary',
        timezone: tz,
        includeChannelBreakdown: true,
        includePrepaid: true,
        skipStaffCommissions: true,
      })
      const s = report.summary
      return text({
        venueId,
        window,
        timezone: tz,
        // D15: con el puente de cobros QR del sistema anterior caído (un solo negocio lo usa), lo de esa fuente puede estar incompleto.
        ...(report.legacyUnavailable ? { legacyUnavailable: true as const, aviso: AVISO_PUENTE_QR_CAIDO } : {}),
        // Las tablas se leyeron un instante después de la cabecera y alguna cifra cambió (entró una venta): hay que volver a preguntar.
        ...(report.channelBreakdownOutOfSync
          ? {
              outOfSync: true as const,
              avisoDeLectura: 'A sale came in while reading: the tables may not add up to the headline. Ask again.',
            }
          : {}),
        headline: {
          grossSales: s.grossSales,
          discounts: s.discounts,
          refunds: s.refunds,
          netSales: s.netSales,
          tips: s.tips,
          platformFees: s.platformFees,
          tenderCommissions: s.tenderCommissions ?? 0,
          // Lo que ya se había recibido de los encargos que hoy son venta: es parte de las ventas y no de lo cobrado.
          ...(s.workOrderPaymentsApplied ? { workOrderPaymentsApplied: s.workOrderPaymentsApplied } : {}),
          totalCollected: s.totalCollected,
          transactionCount: s.transactionCount,
          refundCount: s.refundCount ?? 0,
        },
        byChannel: conNombre(report.byChannel, NOMBRE_DEL_CANAL),
        byOrderType: conNombre(report.byOrderType, NOMBRE_DEL_TIPO),
        collectedInAdvanceNotSales: {
          note: 'Not in sales nor in net collected, like gift cards loaded. Dated when Avoqado got the payment confirmation (usually seconds after the charge).',
          packagesSoldOnline: { amount: s.packagesSoldOnline ?? 0, count: s.packagesSoldOnlineCount ?? 0, currency: 'MXN' },
          // Paquetes cobrados en otra moneda: aparte, nunca sumados a los pesos.
          ...(s.packagesSoldOnlineOtherCurrencies?.length
            ? { packagesSoldOnlineOtherCurrencies: s.packagesSoldOnlineOtherCurrencies }
            : {}),
          reservationDeposits: {
            amount: s.reservationDeposits ?? 0,
            count: s.reservationDepositsCount ?? 0,
            refunded: s.reservationDepositsRefunded ?? 0,
          },
          // Lo que entró de un encargo antes de quedar pagado: es venta ese día.
          ...(s.workOrderPaymentsCount || s.workOrderPaymentsRefunded
            ? {
                workOrderPayments: {
                  amount: s.workOrderPayments ?? 0,
                  count: s.workOrderPaymentsCount ?? 0,
                  refunded: s.workOrderPaymentsRefunded ?? 0,
                },
              }
            : {}),
        },
      })
    },
  )
}
