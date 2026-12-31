/**
 * Dashboard Reports Routes
 *
 * Financial and operational reports for venue management.
 *
 * Plan-tier gating (Pro feature ADVANCED_REPORTS — grandfathered/demo venues bypass):
 *   - sales-by-item & refunds: fully gated with checkFeatureAccess('ADVANCED_REPORTS').
 *   - sales-summary: NOT 403'd — the Free plan includes a basic TODAY-only summary, so a
 *     non-entitled venue is range-clamped to "today" in the venue's timezone instead
 *     (403 code PLAN_LIMIT_RANGE for any other range).
 *   - pay-later-aging: own permission, NOT part of ADVANCED_REPORTS — left ungated.
 */

import express, { Request, Response, NextFunction } from 'express'

import { payLaterAgingReport } from '@/controllers/dashboard/reports.dashboard.controller'
import { salesSummaryReport, salesSummaryExport } from '@/controllers/dashboard/sales-summary.dashboard.controller'
import { salesByItemReport } from '@/controllers/dashboard/sales-by-item.dashboard.controller'
import { promotionSalesReport } from '@/controllers/dashboard/promotion-sales.dashboard.controller'
import { refundsReport } from '@/controllers/dashboard/refunds.dashboard.controller'
import { classAttendanceReport } from '@/controllers/dashboard/class-attendance.dashboard.controller'
import { kitchenHistoryReport } from '@/controllers/dashboard/kitchen-history.dashboard.controller'
import { checkPermission, resolveRequestVenueId } from '@/middlewares/checkPermission.middleware'
import { checkFeatureAccess, requestIsSuperAdmin } from '@/middlewares/checkFeatureAccess.middleware'
import { rangoBloqueadoPorPlan, respuestaRangoFueraDelPlan } from '@/services/dashboard/salesSummaryPlanRange'

const router = express.Router()

/**
 * `?venueId=` NO selecciona el venue de un reporte — se indica en la ruta (`/venues/:venueId/…`)
 * o en el header `x-venue-id`, y de ahí lo toma `resolveRequestVenueId` (params → header →
 * token). Antes un `?venueId=` de OTRO venue se ignoraba en silencio: el 200 traía datos del
 * venue del token y quien lo mandó (un integrador, el MCP) creía estar viendo el venue X.
 * Hallazgo de /full-testing 2026-08-18. Un `?venueId=` igual al resuelto no estorba.
 */
export function rejectForeignVenueInQuery(req: Request, res: Response, next: NextFunction) {
  const fromQuery = req.query?.venueId
  if (typeof fromQuery !== 'string' || fromQuery.length === 0) return next()
  const resolved = resolveRequestVenueId(req, (req as any).authContext ?? {})
  if (resolved && fromQuery === resolved) return next()
  return res.status(400).json({
    error: 'Bad Request',
    message:
      'Este reporte no acepta ?venueId=: indica la sucursal en la ruta (/venues/:venueId/…) o en el header x-venue-id. ' +
      'Sin eso se usa la sucursal de tu sesión.',
  })
}
router.use(rejectForeignVenueInQuery)

/** Stable error code when a Free venue requests a sales-summary range beyond "today". */
export { PLAN_LIMIT_RANGE_CODE } from '@/services/dashboard/salesSummaryPlanRange'

/**
 * Range clamp for the Free-tier basic sales summary.
 *
 * Entitled venues (ADVANCED_REPORTS via tier blanket / own grant / grandfathered / demo —
 * resolved by venueHasFeatureAccess) pass through untouched, any range allowed.
 * Non-entitled venues may ONLY query "today" in the venue's timezone: both startDate and
 * endDate must fall on today's calendar date there (the dashboard sends start/end-of-day
 * instants for that same date). Anything else → 403 with stable code PLAN_LIMIT_RANGE
 * (SEAT_CAP_REACHED-style) and a user-facing Spanish message.
 *
 * Missing/invalid dates fall through to the controller/service, which already 400 on them.
 */
export async function clampSalesSummaryRangeToToday(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const authContext = (req as any).authContext
    const venueId = resolveRequestVenueId(req, authContext || {})
    if (!venueId) return next() // controller surfaces its own missing-venue error
    const { startDate, endDate } = req.query
    if (typeof startDate !== 'string' || typeof endDate !== 'string') return next() // controller 400s
    // El superadmin de Avoqado pasa, como en `checkFeatureAccess` (hz:0a8a6dbd:D4). Se pregunta sólo si el plan ya dijo que no.
    if ((await rangoBloqueadoPorPlan(venueId, startDate, endDate)) && !(authContext && (await requestIsSuperAdmin(authContext)))) {
      res.status(403).json(await respuestaRangoFueraDelPlan(venueId))
      return
    }
    next()
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/dashboard/reports/pay-later-aging
 *
 * Pay-Later Aging Report
 * Shows all pay-later orders grouped by age (0-30, 31-60, 61-90, 90+ days)
 *
 * @permission tpv-reports:pay-later-aging
 */
router.get('/pay-later-aging', checkPermission('tpv-reports:pay-later-aging'), payLaterAgingReport)
router.get('/venues/:venueId/pay-later-aging', checkPermission('tpv-reports:pay-later-aging'), payLaterAgingReport)

/**
 * GET /api/v1/dashboard/reports/sales-summary
 *
 * Sales Summary Report
 * Comprehensive sales metrics including gross/net sales, discounts, refunds, taxes, tips
 *
 * Query params:
 * - startDate: ISO date string (required)
 * - endDate: ISO date string (required)
 * - groupBy: 'none' | 'paymentMethod' (optional)
 *
 * Free venues are clamped to a today-only range (see clampSalesSummaryRangeToToday);
 * ADVANCED_REPORTS-entitled venues query any range.
 *
 * @permission reports:read
 */
router.get('/sales-summary', checkPermission('reports:read'), clampSalesSummaryRangeToToday, salesSummaryReport)

/**
 * GET /api/v1/dashboard/reports/sales-summary/export
 * Streams CSV/XLSX/PDF. mode=summary (Free=today via clamp) | mode=detailed (PREMIUM TRANSACTION_EXPORT).
 * @permission reports:read
 */
router.get('/sales-summary/export', checkPermission('reports:read'), clampSalesSummaryRangeToToday, salesSummaryExport)
router.get('/venues/:venueId/sales-summary/export', checkPermission('reports:read'), clampSalesSummaryRangeToToday, salesSummaryExport)

/**
 * GET /api/v1/dashboard/reports/sales-by-item
 *
 * Sales by Item Report
 * Item-level sales metrics including quantity sold, gross sales, discounts
 *
 * Query params:
 * - startDate: ISO date string (required)
 * - endDate: ISO date string (required)
 * - reportType: 'summary' | 'hours' | 'days' | 'weeks' | 'months' | 'hourlySum' | 'dailySum' (optional)
 * - groupBy: 'none' | 'category' | 'channel' | ... (optional)
 *
 * @permission reports:read
 * @feature ADVANCED_REPORTS (Pro) — also serves the Sales-by-Category report (groupBy=category)
 */
router.get('/sales-by-item', checkFeatureAccess('ADVANCED_REPORTS'), checkPermission('reports:read'), salesByItemReport)

/**
 * GET /api/v1/dashboard/reports/promotions
 *
 * Reporte de promociones — el COMBO COMO RENGLÓN, con su nombre tal como se cobró:
 * veces vendida, bruto, descuento otorgado, neto, y desglose por período.
 * Complemento deliberado del mix de productos (`sales-by-item`), que muestra los
 * COMPONENTES marcados "dentro de «Combo X»" — las dos vistas, sin switch.
 *
 * Query params:
 * - startDate: ISO date string (required)
 * - endDate: ISO date string (required)
 * - reportType: 'summary' | 'hours' | 'days' | 'weeks' | 'months' (optional)
 *
 * @permission reports:read
 * @feature PROMOTIONS (Pro) — el mismo código que gatea el motor de promociones. NO
 *          `ADVANCED_REPORTS`: un venue sin promociones no tiene qué ver aquí, y así el
 *          mensaje de upsell habla de promociones y no de reportes. Ambos son PRO, así
 *          que ningún tier gana ni pierde acceso por esta elección.
 */
router.get('/promotions', checkFeatureAccess('PROMOTIONS'), checkPermission('reports:read'), promotionSalesReport)
router.get('/venues/:venueId/promotions', checkFeatureAccess('PROMOTIONS'), checkPermission('reports:read'), promotionSalesReport)

/**
 * GET /api/v1/dashboard/reports/refunds
 *
 * Refunds Report
 * Every refund issued for a venue over a date range (amount, tip, method, reason,
 * note, original order, who processed it) plus totals and a breakdown by reason.
 *
 * Query params:
 * - startDate: ISO date string (required)
 * - endDate: ISO date string (required)
 *
 * @permission reports:read
 * @feature ADVANCED_REPORTS (Pro)
 */
router.get('/refunds', checkFeatureAccess('ADVANCED_REPORTS'), checkPermission('reports:read'), refundsReport)

/**
 * GET /api/v1/dashboard/reports/venues/:venueId/kitchen-history
 *
 * Historial de comandas de cocina: a qué hora entró cada comanda, a qué hora quedó listo cada producto y cuánto tardó, con los
 * números del periodo. Cuenta lo que entró con una pantalla de cocina prendida (`conPantalla: false` = nunca ha prendido una).
 *
 * Query params:
 * - from, to: YYYY-MM-DD (opcionales; por omisión los últimos 7 días; máximo 92 días)
 * - diaDeNegocio: '1' = cada día va de 4:00 a 4:00 (opcional)
 * - page, pageSize: por omisión 1 y 50; máximo 100 por página (opcionales)
 * - stationId: sólo las comandas de esa estación (opcional)
 * - q: mesa, cliente o folio (opcional)
 *
 * @permission reports:read
 * @feature KITCHEN_DISPLAY (Pro)
 */
router.get('/venues/:venueId/kitchen-history', checkFeatureAccess('KITCHEN_DISPLAY'), checkPermission('reports:read'), kitchenHistoryReport)

/**
 * GET /api/v1/dashboard/reports/venues/:venueId/class-attendance
 *
 * Asistencia a clases (hz:99e19f75:D4): por cada clase que ya empezó, cuántas personas estaban inscritas, llegaron, no se presentaron o se
 * quedaron sin marcar, con los totales del periodo (`conClases: false` = nunca ha tenido una clase).
 *
 * Query params:
 * - from, to: YYYY-MM-DD (opcionales; por omisión los últimos 7 días; máximo 366 días)
 * - diaDeNegocio: '1' = cada día va de 4:00 a 4:00 (opcional)
 * - page, pageSize: por omisión 1 y 50; máximo 100 por página (opcionales)
 * - productId, staffId: sólo esa clase, sólo quien la da (opcionales)
 *
 * @permission reports:read
 * @feature RESERVATIONS (Pro), el plan que ya trae las clases
 */
router.get('/venues/:venueId/class-attendance', checkFeatureAccess('RESERVATIONS'), checkPermission('reports:read'), classAttendanceReport)

export default router
