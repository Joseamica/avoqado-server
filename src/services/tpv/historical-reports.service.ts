/**
 * Historical Reports Service
 *
 * Provides aggregated sales data grouped by time periods (day/week/month/quarter/year)
 * with period-over-period comparisons for trend analysis.
 *
 * **World-Class Pattern (Toast POS + Square + Stripe)**:
 * - Efficient SQL aggregation with DATE_TRUNC
 * - Automatic previous period calculation
 * - Timezone-aware grouping
 * - Cursor-based pagination
 *
 * @see /docs/DATETIME_SYNC.md - Date synchronization architecture
 */

import {
  endOfDay,
  endOfISOWeek,
  endOfMonth,
  endOfQuarter,
  endOfYear,
  startOfDay,
  startOfISOWeek,
  startOfMonth,
  startOfQuarter,
  startOfYear,
} from 'date-fns'
import { fromZonedTime, toZonedTime } from 'date-fns-tz'
import { ajusteDeEncargos, encargosPorCubeta } from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import { sqlOrdenSinTarjetas } from '@/services/giftCards/giftCardMarks'
import { sqlHoraReal, sqlRangoHoraRealSql } from '@/services/shared/horaRealDelAparato'
import prisma from '@/utils/prismaClient'
import { localInstantRaw, localWallClockRaw } from '@/utils/sqlDates'
import { sanitizeTimezone } from '@/utils/sanitizeTimezone'
import { BadRequestError } from '@/errors/AppError'
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

/**
 * Time grouping options for historical data
 */
export enum HistoricalGrouping {
  DAILY = 'DAILY',
  WEEKLY = 'WEEKLY',
  MONTHLY = 'MONTHLY',
  QUARTERLY = 'QUARTERLY',
  YEARLY = 'YEARLY',
}

/**
 * Single historical period with metrics and comparison
 */
export interface HistoricalPeriod {
  periodStart: Date
  periodEnd: Date
  grouping: HistoricalGrouping
  label: string // "15 Enero 2025"
  subtitle: string // "Martes" or "Semana 3"
  totalSales: number
  totalOrders: number
  totalProducts: number
  averageOrderValue: number
  // Comparison vs previous period; null while the period is still in progress, or without a positive base
  salesChange: number | null // +12.5 (percentage)
  ordersChange: number | null // -3.2 (percentage)
}

/**
 * Paginated historical data response
 */
export interface PaginatedHistoricalData {
  periods: HistoricalPeriod[]
  pagination: {
    nextCursor: string | null
    hasMore: boolean
  }
}

/**
 * Get DATE_TRUNC expression based on grouping type
 */
function getTruncateExpression(grouping: HistoricalGrouping, timezone: string, alias: 'o' | 'p'): string {
  // SECURITY: Sanitize timezone to prevent SQL injection
  const safeTz = sanitizeTimezone(timezone)

  // Venue wall clock of the UTC column. A single `AT TIME ZONE tz` read the stored UTC value
  // as if it were local time and put a 20:00 sale on the next day. The period is returned as
  // the INSTANT it starts (midnight on the venue clock): the TPV formats `periodStart` itself.
  const wall = localWallClockRaw(safeTz, sqlHoraReal(alias)) // D4: la hora real de la orden (`o`) o del cobro (`p`)

  switch (grouping) {
    case HistoricalGrouping.DAILY:
      return localInstantRaw(safeTz, `DATE_TRUNC('day', ${wall})`)
    case HistoricalGrouping.WEEKLY:
      return localInstantRaw(safeTz, `DATE_TRUNC('week', ${wall})`)
    case HistoricalGrouping.MONTHLY:
      return localInstantRaw(safeTz, `DATE_TRUNC('month', ${wall})`)
    case HistoricalGrouping.QUARTERLY:
      return localInstantRaw(safeTz, `DATE_TRUNC('quarter', ${wall})`)
    case HistoricalGrouping.YEARLY:
      return localInstantRaw(safeTz, `DATE_TRUNC('year', ${wall})`)
  }
}

const EDGES: Record<HistoricalGrouping, [(d: Date) => Date, (d: Date) => Date]> = {
  [HistoricalGrouping.DAILY]: [startOfDay, endOfDay],
  [HistoricalGrouping.WEEKLY]: [startOfISOWeek, endOfISOWeek], // Monday, like DATE_TRUNC('week')
  [HistoricalGrouping.MONTHLY]: [startOfMonth, endOfMonth],
  [HistoricalGrouping.QUARTERLY]: [startOfQuarter, endOfQuarter],
  [HistoricalGrouping.YEARLY]: [startOfYear, endOfYear],
}

/**
 * The requested range, widened to WHOLE periods on the venue clock. The TPV always asks for "30 days ago … now": taken literally, the
 * card that says «noviembre» only added up its last days, and was then compared against the whole month before it.
 */
function toWholePeriods(startDate: Date, endDate: Date, grouping: HistoricalGrouping, timezone: string): { from: Date; to: Date } {
  const tz = sanitizeTimezone(timezone)
  const [startOf, endOf] = EDGES[grouping]
  return { from: fromZonedTime(startOf(toZonedTime(startDate, tz)), tz), to: fromZonedTime(endOf(toZonedTime(endDate, tz)), tz) }
}

/**
 * Calculate period end based on period start and grouping
 */
function getPeriodEnd(periodStart: Date, grouping: HistoricalGrouping): Date {
  const end = new Date(periodStart)

  switch (grouping) {
    case HistoricalGrouping.DAILY:
      end.setDate(end.getDate() + 1)
      break
    case HistoricalGrouping.WEEKLY:
      end.setDate(end.getDate() + 7)
      break
    case HistoricalGrouping.MONTHLY:
      end.setMonth(end.getMonth() + 1)
      break
    case HistoricalGrouping.QUARTERLY:
      end.setMonth(end.getMonth() + 3)
      break
    case HistoricalGrouping.YEARLY:
      end.setFullYear(end.getFullYear() + 1)
      break
  }

  end.setMilliseconds(-1) // End of period
  return end
}

/**
 * Format period label based on grouping (Spanish)
 */
function formatPeriodLabel(periodStart: Date, grouping: HistoricalGrouping, locale: string = 'es-ES'): string {
  const options: Intl.DateTimeFormatOptions = { timeZone: 'UTC' }

  switch (grouping) {
    case HistoricalGrouping.DAILY:
      return periodStart.toLocaleDateString(locale, { ...options, day: 'numeric', month: 'long', year: 'numeric' })
    case HistoricalGrouping.WEEKLY:
      const weekNumber = getWeekNumber(periodStart)
      const monthName = periodStart.toLocaleDateString(locale, { ...options, month: 'long' })
      return `Semana ${weekNumber}, ${monthName} ${periodStart.getFullYear()}`
    case HistoricalGrouping.MONTHLY:
      return periodStart.toLocaleDateString(locale, { ...options, month: 'long', year: 'numeric' })
    case HistoricalGrouping.QUARTERLY:
      const quarter = Math.floor(periodStart.getMonth() / 3) + 1
      return `Q${quarter} ${periodStart.getFullYear()}`
    case HistoricalGrouping.YEARLY:
      return `${periodStart.getFullYear()}`
  }
}

/**
 * Format period subtitle (day of week or week number)
 */
function formatPeriodSubtitle(periodStart: Date, grouping: HistoricalGrouping, locale: string = 'es-ES'): string {
  if (grouping === HistoricalGrouping.DAILY) {
    return periodStart.toLocaleDateString(locale, { weekday: 'long', timeZone: 'UTC' })
  }
  return ''
}

/**
 * Get ISO week number (1-53)
 */
function getWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
}

/**
 * Calculate percentage change between current and previous values
 */
function calculatePercentageChange(current: number, previous: number): number | null {
  if (previous <= 0) return null // un periodo con sólo reembolsos queda en negativo: no hay contra qué comparar
  return ((current - previous) / previous) * 100
}

/**
 * Calculate the start date of the previous period (pure function, no DB call)
 */
function calculatePreviousStart(periodStart: Date, grouping: HistoricalGrouping): Date {
  const previousStart = new Date(periodStart)

  switch (grouping) {
    case HistoricalGrouping.DAILY:
      previousStart.setDate(previousStart.getDate() - 1)
      break
    case HistoricalGrouping.WEEKLY:
      previousStart.setDate(previousStart.getDate() - 7)
      break
    case HistoricalGrouping.MONTHLY:
      previousStart.setMonth(previousStart.getMonth() - 1)
      break
    case HistoricalGrouping.QUARTERLY:
      previousStart.setMonth(previousStart.getMonth() - 3)
      break
    case HistoricalGrouping.YEARLY:
      previousStart.setFullYear(previousStart.getFullYear() - 1)
      break
  }

  return previousStart
}

interface PeriodRow {
  period_start: Date
  total_sales: Decimal
  total_orders: bigint
  // SUM over a subquery returns `numeric`, which Prisma hands back as a Decimal, not a bigint.
  total_products: Decimal
}

/**
 * Lo vendido por periodo, con la MISMA cuenta que el «Resumen» de la terminal (`getShiftsSummary`), para que no digan dos cifras del mismo día.
 *
 * - `total_sales`: lo COBRADO en el periodo, sin propina (founder, 27-sep: docs/proyectos/reporte-de-ventas-base-de-caja-sin-cobrar.md, fase 5).
 *   Entran los abonos y lo que se abrió otro día, y los reembolsos restan solos. 🔴 Nunca `SUM(o.total)`: en unas órdenes trae la propina.
 * - `total_orders` y `total_products`: las órdenes COMPLETED que se ABRIERON en el periodo.
 *
 * Se agregan por separado y se juntan por periodo: unidas fila a fila, una orden con varios cobros o renglones multiplicaría el dinero. El
 * FULL JOIN conserva el día que sólo tuvo cobros y el que sólo tuvo órdenes.
 */
function queryPeriods(
  venueId: string,
  grouping: HistoricalGrouping,
  timezone: string,
  from: Date,
  to: Date,
  page?: { before?: Date; take: number }, // without it (the comparison): every period, and no products, which nobody reads there
): Promise<PeriodRow[]> {
  return prisma.$queryRaw<PeriodRow[]>`
    WITH cobros AS (
      SELECT ${Prisma.raw(getTruncateExpression(grouping, timezone, 'p'))} AS period_start, SUM(p.amount) AS total_sales
      FROM "Payment" p
      WHERE p."venueId" = ${venueId}
        AND ${sqlRangoHoraRealSql('p', from, to)}
        AND p.status = 'COMPLETED'
        AND ${sqlOrdenSinTarjetas('p."orderId"')}
      GROUP BY 1
    ), ordenes AS (
      SELECT
        ${Prisma.raw(getTruncateExpression(grouping, timezone, 'o'))} AS period_start,
        COUNT(*) AS total_orders,
        ${
          page ? Prisma.sql`SUM((SELECT COALESCE(SUM(oi.quantity), 0) FROM "OrderItem" oi WHERE oi."orderId" = o.id))` : Prisma.sql`0`
        } AS total_products
      FROM "Order" o
      WHERE o."venueId" = ${venueId}
        AND ${sqlRangoHoraRealSql('o', from, to)}
        AND o.status = 'COMPLETED'
        AND ${sqlOrdenSinTarjetas('o.id')}
      GROUP BY 1
    )
    SELECT
      period_start,
      COALESCE(cobros.total_sales, 0) AS total_sales,
      COALESCE(ordenes.total_orders, 0) AS total_orders,
      COALESCE(ordenes.total_products, 0) AS total_products
    FROM cobros FULL JOIN ordenes USING (period_start)
    ${page?.before ? Prisma.sql`WHERE period_start < ${page.before}` : Prisma.empty}
    ORDER BY period_start DESC
    ${page ? Prisma.sql`LIMIT ${page.take}` : Prisma.empty}
  `
}

/**
 * Bulk-calculate previous period metrics for all periods in a single query.
 * Replaces N individual queries with 1 aggregated query using DATE_TRUNC grouping.
 */
async function calculatePreviousPeriodsBulk(
  venueId: string,
  periods: Array<{ period_start: Date }>,
  grouping: HistoricalGrouping,
  timezone: string,
): Promise<Map<string, { total_sales: number; total_orders: number }>> {
  if (periods.length === 0) {
    return new Map()
  }

  // Calculate the date range covering all previous periods
  let earliestPrevStart: Date | null = null
  let latestPrevEnd: Date | null = null

  for (const period of periods) {
    const prevStart = calculatePreviousStart(period.period_start, grouping)
    const prevEnd = getPeriodEnd(prevStart, grouping)

    if (!earliestPrevStart || prevStart < earliestPrevStart) {
      earliestPrevStart = prevStart
    }
    if (!latestPrevEnd || prevEnd > latestPrevEnd) {
      latestPrevEnd = prevEnd
    }
  }

  if (!earliestPrevStart || !latestPrevEnd) {
    return new Map()
  }

  // D4: `latestPrevEnd` ya es el último milisegundo del periodo (getPeriodEnd), así que el rango es inclusivo.
  const rows = await queryPeriods(venueId, grouping, timezone, earliestPrevStart, latestPrevEnd)

  // Build lookup map keyed by period_start date string (YYYY-MM-DD)
  const map = new Map<string, { total_sales: number; total_orders: number }>()
  for (const row of rows) {
    const key = row.period_start.toISOString().split('T')[0]
    map.set(key, {
      total_sales: new Decimal(row.total_sales).toNumber(),
      total_orders: Number(row.total_orders),
    })
  }

  return map
}

/**
 * Get historical sales summaries grouped by time period
 *
 * @param venueId - Venue ID (tenant isolation)
 * @param grouping - Time grouping (DAILY, WEEKLY, MONTHLY, QUARTERLY, YEARLY)
 * @param startDate - Start of historical range
 * @param endDate - End of historical range
 * @param cursor - Pagination cursor (timestamp-based)
 * @param limit - Number of periods to fetch (default 20)
 * @returns Paginated list of historical summaries with comparisons
 */
export async function getHistoricalSummaries(
  venueId: string,
  grouping: HistoricalGrouping,
  startDate: Date,
  endDate: Date,
  cursor?: string,
  limit: number = 20,
): Promise<PaginatedHistoricalData> {
  // 1. Get venue timezone
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { timezone: true },
  })

  if (!venue) {
    throw new Error('Venue not found')
  }

  const timezone = venue.timezone || 'America/Mexico_City'

  // 2. Cursor (pagination): the start of the last period already served
  const before = cursor ? new Date(cursor) : undefined
  if (before && isNaN(before.getTime())) {
    throw new BadRequestError('Invalid cursor format. Must be a valid ISO 8601 timestamp.')
  }

  // 3. Query aggregated data by period
  const { from, to } = toWholePeriods(startDate, endDate, grouping, timezone)
  const periodsRaw = await queryPeriods(venueId, grouping, timezone, from, to, { before, take: limit + 1 })

  // Determine if there are more results
  const hasMore = periodsRaw.length > limit
  const periods = hasMore ? periodsRaw.slice(0, limit) : periodsRaw

  // 4. Bulk-fetch all previous period metrics in ONE query (instead of N)
  const prevMap = await calculatePreviousPeriodsBulk(venueId, periods, grouping, timezone)

  // La venta promedio es de VENTAS: `totalSales` es lo cobrado, con abonos de encargos que todavía no lo son.
  const inicio = (alias: 'o' | 'p') => `EXTRACT(EPOCH FROM ${getTruncateExpression(grouping, timezone, alias)})::bigint::text`
  const encargos = await encargosPorCubeta([venueId], timezone, from, to, inicio)
  const ajustes = new Map(encargos.map(e => [Number(e.cubeta) * 1000, ajusteDeEncargos(e).importe]))

  // El periodo en curso (en la zona del negocio) no lleva porcentaje: a media mañana, «hoy» contra ayer completo siempre decía que las ventas
  // cayeron (hz:3f3a16d1:D6). El avance contra la misma hora lo da el Resumen.
  const ahora = new Date()
  const { from: inicioDelPeriodoEnCurso } = toWholePeriods(ahora, ahora, grouping, timezone)

  const periodsWithComparison = periods.map(period => {
    const prevKey = calculatePreviousStart(period.period_start, grouping).toISOString().split('T')[0]
    const previousPeriod = prevMap.get(prevKey) || { total_sales: 0, total_orders: 0 }

    const totalSales = new Decimal(period.total_sales).toNumber()
    const totalOrders = Number(period.total_orders)
    const totalProducts = Number(period.total_products)
    const averageOrderValue = totalOrders > 0 ? (totalSales + (ajustes.get(+period.period_start) ?? 0)) / totalOrders : 0
    const enCurso = period.period_start >= inicioDelPeriodoEnCurso

    return {
      periodStart: period.period_start,
      periodEnd: getPeriodEnd(period.period_start, grouping),
      grouping,
      label: formatPeriodLabel(period.period_start, grouping),
      subtitle: formatPeriodSubtitle(period.period_start, grouping),
      totalSales,
      totalOrders,
      totalProducts,
      averageOrderValue,
      salesChange: enCurso ? null : calculatePercentageChange(totalSales, previousPeriod.total_sales),
      ordersChange: enCurso ? null : calculatePercentageChange(totalOrders, previousPeriod.total_orders),
    }
  })

  // 5. Build pagination cursor (last period start timestamp)
  const nextCursor = hasMore && periods.length > 0 ? periods[periods.length - 1].period_start.toISOString() : null

  return {
    periods: periodsWithComparison,
    pagination: {
      nextCursor,
      hasMore,
    },
  }
}
