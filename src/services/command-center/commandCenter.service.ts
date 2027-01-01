/**
 * Command Center Service
 * Provides real-time KPIs, activity feeds, and operational insights
 * for the PlayTelecom/White-Label dashboard.
 */
import { OrderStatus, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { venueStartOfDay, venueStartOfMonth, venueStartOfDayOffset, parseDbDateRange, zonaValida } from '../../utils/datetime'
import { fromZonedTime, toZonedTime } from 'date-fns-tz'
import { addCivilDays, venueDayKey } from '../../utils/venueDateKeys'
import { localWallClock } from '../../utils/sqlDates'
import { dondeHoraRealEntre, sqlHoraReal, sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'

/**
 * Get the timezone configured for a venue, falling back to Mexico City.
 */
async function getVenueTimezone(venueId: string): Promise<string> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { timezone: true },
  })
  return zonaValida(venue?.timezone) // D19: an invalid zone falls back to Mexico City instead of breaking the report
}

// Types for the service responses - aligned with frontend expectations
export interface CommandCenterSummary {
  todaySales: number
  todayUnits: number
  avgTicket: number
  weekSales: number
  weekUnits: number
  monthSales: number
  monthUnits: number
  activePromoters: number
  totalPromoters: number
  activeStores: number
  totalStores: number
  topSellers: TopSeller[]
  categoryBreakdown: CategoryBreakdown[]
}

export interface ActivityItem {
  id: string
  type: 'SALE' | 'CHECK_IN' | 'CHECK_OUT' | 'DEPOSIT' | 'ALERT'
  timestamp: Date
  description: string
  metadata: Record<string, any>
}

export interface Insight {
  id: string
  type: 'WARNING' | 'CRITICAL' | 'INFO'
  title: string
  description: string
  actionRequired: boolean
}

export interface TopSeller {
  id: string
  name: string
  photoUrl: string | null
  sales: number
  units: number
  rank: number
}

export interface CategoryBreakdown {
  id: string
  name: string
  sales: number
  units: number
  percentage: number
}

export interface SalesTrendPoint {
  date: string
  sales: number
  units: number
  transactions: number
}

export interface SalesTrendResponse {
  trend: SalesTrendPoint[]
  comparison: {
    salesChange: number
    unitsChange: number
    transactionsChange: number
  }
}

class CommandCenterService {
  /**
   * Get summary stats for a venue (today's sales, units sold, etc.)
   * Returns all data needed for the Command Center dashboard in one call
   */
  async getSummary(venueId: string): Promise<CommandCenterSummary> {
    const timezone = await getVenueTimezone(venueId)
    const todayStart = venueStartOfDay(timezone)
    // D4c (Codex 4c r1 #4): la semana son 7 días con hoy, los mismos que la gráfica de 7 días que la acompaña en TIENDAS
    // (`getStockVsSales`, `days = 7`). Con -7 eran 8 días y una venta sin internet de hace 7 días quedaba en la tarjeta y no en la gráfica.
    const weekStart = venueStartOfDayOffset(timezone, -6)
    const monthStart = venueStartOfMonth(timezone)

    // Get today's orders with lean item data (for category breakdown) and creator info
    const todayOrders = await prisma.order.findMany({
      where: dondeHoraRealEntre({ venueId, status: OrderStatus.COMPLETED }, todayStart, null),
      select: {
        total: true,
        createdBy: {
          select: { id: true, firstName: true, lastName: true, photoUrl: true },
        },
        items: {
          select: { categoryName: true, productId: true, quantity: true, total: true },
        },
      },
    })

    const todaySales = todayOrders.reduce((sum, order) => sum + Number(order.total || 0), 0)
    const todayUnits = todayOrders.reduce((sum, order) => sum + order.items.reduce((s, i) => s + i.quantity, 0), 0)
    const avgTicket = todayOrders.length > 0 ? todaySales / todayOrders.length : 0

    // Week/month: use aggregate for sales + SUM(quantity) for real unit counts
    const weekOrders = dondeHoraRealEntre({ venueId, status: OrderStatus.COMPLETED }, weekStart, null)
    const monthOrders = dondeHoraRealEntre({ venueId, status: OrderStatus.COMPLETED }, monthStart, null)
    const [weekAgg, weekUnitsAgg, monthAgg, monthUnitsAgg] = await Promise.all([
      prisma.order.aggregate({
        where: weekOrders,
        _sum: { total: true },
      }),
      prisma.orderItem.aggregate({
        where: { order: weekOrders },
        _sum: { quantity: true },
      }),
      prisma.order.aggregate({
        where: monthOrders,
        _sum: { total: true },
      }),
      prisma.orderItem.aggregate({
        where: { order: monthOrders },
        _sum: { quantity: true },
      }),
    ])

    const weekSales = Number(weekAgg._sum.total) || 0
    const weekUnits = Number(weekUnitsAgg._sum.quantity) || 0
    const monthSales = Number(monthAgg._sum.total) || 0
    const monthUnits = Number(monthUnitsAgg._sum.quantity) || 0

    // Get active promoters (checked in today) - using TimeEntry model
    const activePromotersRecords = await prisma.timeEntry.findMany({
      where: {
        venueId,
        clockInTime: { gte: todayStart },
        status: 'CLOCKED_IN',
        // Los mismos puestos que `totalPromoters`: un gerente que checó no es promotor (hz:20588f57:D2).
        staff: { venues: { some: { venueId, active: true, role: { in: ['CASHIER', 'WAITER'] } } } },
      },
      distinct: ['staffId'],
    })

    // Get total promoters (staff with promoter-like roles assigned to this venue)
    const totalPromoters = await prisma.staffVenue.count({
      where: {
        venueId,
        active: true,
        role: { in: ['CASHIER', 'WAITER'] },
      },
    })

    // Calculate top sellers from today's orders
    const sellerStats = new Map<string, { id: string; name: string; photoUrl: string | null; sales: number; units: number }>()
    for (const order of todayOrders) {
      if (!order.createdBy) continue
      const sellerId = order.createdBy.id
      const existing = sellerStats.get(sellerId) || {
        id: sellerId,
        name: `${order.createdBy.firstName} ${order.createdBy.lastName}`.trim(),
        photoUrl: order.createdBy.photoUrl || null,
        sales: 0,
        units: 0,
      }
      existing.sales += Number(order.total || 0)
      existing.units += order.items.reduce((s, i) => s + i.quantity, 0)
      sellerStats.set(sellerId, existing)
    }
    const topSellers: TopSeller[] = Array.from(sellerStats.values())
      .sort((a, b) => b.sales - a.sales)
      .slice(0, 5)
      .map((seller, index) => ({
        ...seller,
        rank: index + 1,
        sales: Math.round(seller.sales * 100) / 100,
      }))

    // Get category breakdown from today's order items using denormalized categoryName
    const categoryStats = new Map<string, { id: string; name: string; sales: number; units: number }>()

    for (const order of todayOrders) {
      for (const item of order.items) {
        // Use denormalized categoryName from OrderItem, or "Sin categoría" as fallback
        const catName = item.categoryName || 'Sin categoría'
        const catId = item.productId || catName // Use productId as key or categoryName if no product

        const existing = categoryStats.get(catId) || {
          id: catId,
          name: catName,
          sales: 0,
          units: 0,
        }
        existing.units += item.quantity
        existing.sales += Number(item.total || 0)
        categoryStats.set(catId, existing)
      }
    }

    // Calculate percentages
    const totalCategoryUnits = Array.from(categoryStats.values()).reduce((sum, cat) => sum + cat.units, 0)
    const categoryBreakdown: CategoryBreakdown[] = Array.from(categoryStats.values())
      .sort((a, b) => b.units - a.units)
      .slice(0, 5)
      .map(cat => ({
        ...cat,
        sales: Math.round(cat.sales * 100) / 100,
        percentage: totalCategoryUnits > 0 ? Math.round((cat.units / totalCategoryUnits) * 100) : 0,
      }))

    return {
      todaySales: Math.round(todaySales * 100) / 100,
      todayUnits,
      avgTicket: Math.round(avgTicket * 100) / 100,
      weekSales: Math.round(weekSales * 100) / 100,
      weekUnits,
      monthSales: Math.round(monthSales * 100) / 100,
      monthUnits,
      activePromoters: activePromotersRecords.length,
      totalPromoters,
      activeStores: 1,
      totalStores: 1, // Single venue context
      topSellers,
      categoryBreakdown,
    }
  }

  /**
   * Get recent activity feed (sales, check-ins, deposits)
   */
  async getActivity(venueId: string, limit: number = 20): Promise<ActivityItem[]> {
    const activities: ActivityItem[] = []

    // Get recent sales with creator info
    const recentSales = await prisma.order.findMany({
      where: {
        venueId,
        status: 'COMPLETED',
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        createdBy: {
          select: { firstName: true, lastName: true },
        },
      },
    })

    for (const sale of recentSales) {
      const sellerName = sale.createdBy ? `${sale.createdBy.firstName} ${sale.createdBy.lastName}`.trim() : 'Unknown'
      activities.push({
        id: `sale-${sale.id}`,
        type: 'SALE',
        timestamp: sale.createdAt,
        description: `Venta de $${Number(sale.total).toFixed(2)}`,
        metadata: {
          orderId: sale.id,
          total: Number(sale.total),
          seller: sellerName,
        },
      })
    }

    // Get recent time entries (check-ins/check-outs) - using TimeEntry model
    const recentTimeEntries = await prisma.timeEntry.findMany({
      where: {
        venueId,
      },
      orderBy: { clockInTime: 'desc' },
      take: limit,
      include: {
        staff: {
          select: { firstName: true, lastName: true },
        },
      },
    })

    for (const entry of recentTimeEntries) {
      // Add check-in activity
      activities.push({
        id: `checkin-${entry.id}`,
        type: 'CHECK_IN' as const,
        timestamp: entry.clockInTime,
        description: `${entry.staff.firstName} ${entry.staff.lastName} - Entrada`,
        metadata: {
          staffId: entry.staffId,
          method: 'GPS_PHOTO',
          verified: true,
        },
      })
      // Add check-out activity if exists
      if (entry.clockOutTime) {
        activities.push({
          id: `checkout-${entry.id}`,
          type: 'CHECK_OUT' as const,
          timestamp: entry.clockOutTime,
          description: `${entry.staff.firstName} ${entry.staff.lastName} - Salida`,
          metadata: {
            staffId: entry.staffId,
            method: 'GPS_PHOTO',
            verified: true,
          },
        })
      }
    }

    // Get recent deposits
    const recentDeposits = await prisma.cashDeposit.findMany({
      where: { venueId },
      orderBy: { timestamp: 'desc' },
      take: limit,
      include: {
        staff: {
          select: { firstName: true, lastName: true },
        },
      },
    })

    for (const deposit of recentDeposits) {
      activities.push({
        id: `deposit-${deposit.id}`,
        type: 'DEPOSIT',
        timestamp: deposit.timestamp,
        description: `Depósito de $${Number(deposit.amount).toFixed(2)} - ${deposit.status}`,
        metadata: {
          depositId: deposit.id,
          amount: Number(deposit.amount),
          status: deposit.status,
          staff: `${deposit.staff.firstName} ${deposit.staff.lastName}`.trim(),
        },
      })
    }

    // Sort all activities by timestamp descending and return top N
    return activities.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime()).slice(0, limit)
  }

  /**
   * Get operational insights (alerts requiring attention)
   */
  async getInsights(venueId: string): Promise<Insight[]> {
    const insights: Insight[] = []

    // Check for pending deposits
    const pendingDeposits = await prisma.cashDeposit.count({
      where: {
        venueId,
        status: 'PENDING',
      },
    })

    if (pendingDeposits > 0) {
      insights.push({
        id: 'pending-deposits',
        type: pendingDeposits > 5 ? 'CRITICAL' : 'WARNING',
        title: 'Depósitos Pendientes',
        description: `${pendingDeposits} depósito(s) esperando aprobación`,
        actionRequired: true,
      })
    }

    // Check for low stock alerts
    const stockAlerts = await prisma.stockAlertConfig.findMany({
      where: {
        venueId,
        alertEnabled: true,
      },
      include: {
        category: true,
      },
    })

    for (const alert of stockAlerts) {
      const availableCount = await prisma.serializedItem.count({
        where: {
          venueId,
          categoryId: alert.categoryId,
          status: 'AVAILABLE',
        },
      })

      if (availableCount <= alert.minimumStock) {
        insights.push({
          id: `low-stock-${alert.categoryId}`,
          type: availableCount === 0 ? 'CRITICAL' : 'WARNING',
          title: 'Stock Bajo',
          description: `${alert.category.name}: ${availableCount} unidades (mínimo: ${alert.minimumStock})`,
          actionRequired: true,
        })
      }
    }

    // Check for missing check-ins today
    const timezone = await getVenueTimezone(venueId)
    const todayStart = venueStartOfDay(timezone)

    const scheduledStaff = await prisma.staffVenue.count({
      where: {
        venueId,
        active: true,
        role: { in: ['CASHIER', 'WAITER'] },
      },
    })

    const checkedInToday = await prisma.timeEntry.findMany({
      where: {
        venueId,
        clockInTime: { gte: todayStart },
      },
      distinct: ['staffId'],
    })

    const venueNow = toZonedTime(new Date(), timezone)
    const missingCheckIns = scheduledStaff - checkedInToday.length
    if (missingCheckIns > 0 && venueNow.getHours() >= 10) {
      // After 10 AM in venue timezone
      insights.push({
        id: 'missing-checkins',
        type: 'WARNING',
        title: 'Check-ins Faltantes',
        description: `${missingCheckIns} promotor(es) no han registrado entrada`,
        actionRequired: false,
      })
    }

    return insights
  }

  /**
   * Get top sellers for today
   */
  async getTopSellers(venueId: string, limit: number = 5): Promise<TopSeller[]> {
    const timezone = await getVenueTimezone(venueId)
    const todayStart = venueStartOfDay(timezone)

    // Get orders grouped by creator
    const orders = await prisma.order.findMany({
      where: dondeHoraRealEntre({ venueId, status: OrderStatus.COMPLETED }, todayStart, null),
      include: {
        createdBy: {
          select: { id: true, firstName: true, lastName: true, photoUrl: true },
        },
        items: true,
      },
    })

    // Aggregate by seller
    const sellerStats = new Map<string, { id: string; name: string; photoUrl: string | null; sales: number; units: number }>()

    for (const order of orders) {
      if (!order.createdBy) continue

      const sellerId = order.createdBy.id
      const existing = sellerStats.get(sellerId) || {
        id: sellerId,
        name: `${order.createdBy.firstName} ${order.createdBy.lastName}`.trim(),
        photoUrl: order.createdBy.photoUrl || null,
        sales: 0,
        units: 0,
      }

      existing.sales += Number(order.total || 0)
      existing.units += order.items.reduce((s, i) => s + i.quantity, 0)
      sellerStats.set(sellerId, existing)
    }

    // Sort by sales and return top N
    return Array.from(sellerStats.values())
      .sort((a, b) => b.sales - a.sales)
      .slice(0, limit)
      .map((seller, index) => ({
        ...seller,
        rank: index + 1,
        sales: Math.round(seller.sales * 100) / 100,
      }))
  }

  /**
   * Get sales breakdown by category
   */
  async getCategoryBreakdown(venueId: string): Promise<CategoryBreakdown[]> {
    const timezone = await getVenueTimezone(venueId)
    const todayStart = venueStartOfDay(timezone)

    // Get sold items grouped by category
    const soldItems = await prisma.serializedItem.findMany({
      where: {
        venueId,
        status: 'SOLD',
        soldAt: { gte: todayStart },
      },
      include: {
        category: true,
        orderItem: true,
      },
    })

    // Aggregate by category
    const categoryStats = new Map<string, { id: string; name: string; sales: number; units: number }>()

    for (const item of soldItems) {
      const categoryId = item.categoryId
      const existing = categoryStats.get(categoryId) || {
        id: categoryId,
        name: item.category.name,
        sales: 0,
        units: 0,
      }

      existing.sales += Number(item.orderItem?.unitPrice || 0)
      existing.units += 1
      categoryStats.set(categoryId, existing)
    }

    // Calculate total for percentages
    const totalSales = Array.from(categoryStats.values()).reduce((sum, cat) => sum + cat.sales, 0)

    // Return with percentages
    return Array.from(categoryStats.values())
      .sort((a, b) => b.sales - a.sales)
      .map(cat => ({
        ...cat,
        sales: Math.round(cat.sales * 100) / 100,
        percentage: totalSales > 0 ? Math.round((cat.sales / totalSales) * 100) : 0,
      }))
  }

  /**
   * Get sales trend for charts with comparison to previous period
   * @param days - Number of days for the current period (default: 7)
   * @param startDate - Custom start date (overrides days if provided with endDate)
   * @param endDate - Custom end date (overrides days if provided with startDate)
   */
  async getStockVsSales(
    venueId: string,
    options: { days?: number; startDate?: string; endDate?: string } = {},
  ): Promise<SalesTrendResponse> {
    const { days = 7, startDate, endDate } = options
    const timezone = await getVenueTimezone(venueId)

    // D19: every bound and every day of the chart comes from venue CIVIL dates (`YYYY-MM-DD`) and one clock read, so neither
    // the process zone (UTC in production) nor a DST day (25 h in Tijuana) moves them. The DASHBOARD sends bare `YYYY-MM-DD`
    // venue days: `new Date('2026-11-15')` was UTC midnight (18:00 of the 14th in Mexico City) and the chart showed the day
    // before. parseDbDateRange validates the input and reads a bare day in the venue's zone; only its civil day is kept.
    let startKey: string
    let endKey: string
    if (startDate && endDate) {
      const range = parseDbDateRange(startDate, endDate, timezone)
      startKey = venueDayKey(range.from, timezone)
      endKey = venueDayKey(range.to, timezone)
    } else {
      endKey = venueDayKey(new Date(), timezone)
      startKey = addCivilDays(endKey, -(days - 1))
    }
    const dayKeys: string[] = []
    for (let key = startKey; key <= endKey; key = addCivilDays(key, 1)) dayKeys.push(key)

    const midnight = (key: string) => fromZonedTime(`${key}T00:00:00.000`, timezone)
    const currentPeriodStart = midnight(startKey)
    const currentPeriodEnd = new Date(midnight(addCivilDays(endKey, 1)).getTime() - 1)
    // Previous period: the same number of calendar days, immediately before.
    const previousPeriodStart = midnight(addCivilDays(startKey, -dayKeys.length))
    const previousPeriodEnd = new Date(currentPeriodStart.getTime() - 1)

    const previousOrders = dondeHoraRealEntre({ venueId, status: OrderStatus.COMPLETED }, previousPeriodStart, previousPeriodEnd)

    // Aggregate current period per day in SQL (avoids loading all orders+items into memory)
    const [dailyData, prevAgg, prevUnitsAgg] = await Promise.all([
      // Current period: sales + transactions + units per day via subquery
      // Inner query groups by order to get correct total + unit sum per order,
      // outer query aggregates per day
      // Use venue timezone for DATE grouping so sales at 11PM Mexico don't land on next UTC day
      prisma.$queryRaw<Array<{ date_key: Date; sales: any; transactions: any; units: any }>>`
        SELECT
          sub.date_key,
          SUM(sub.total) as sales,
          COUNT(*) as transactions,
          SUM(sub.units) as units
        FROM (
          SELECT
            DATE(${localWallClock(timezone, Prisma.raw(sqlHoraReal('o')))}) as date_key,
            o.total,
            COALESCE(SUM(oi.quantity), 0) as units
          FROM "Order" o
          LEFT JOIN "OrderItem" oi ON oi."orderId" = o.id
          WHERE o."venueId" = ${venueId}
            AND o.status = 'COMPLETED'
            AND ${sqlRangoHoraRealSql('o', currentPeriodStart, currentPeriodEnd)}
          GROUP BY o.id, 1, o.total
        ) sub
        GROUP BY sub.date_key
        ORDER BY sub.date_key
      `,
      // Previous period totals
      prisma.order.aggregate({
        where: previousOrders,
        _sum: { total: true },
        _count: true,
      }),
      prisma.orderItem.aggregate({
        where: { order: previousOrders },
        _sum: { quantity: true },
      }),
    ])

    // Build daily data lookup (date_key from SQL is already a venue-local date)
    const dailyMap = new Map<string, { sales: number; units: number; transactions: number }>()
    for (const row of dailyData) {
      // date_key is a DATE type from SQL — extract YYYY-MM-DD
      const key = row.date_key.toISOString().split('T')[0]
      dailyMap.set(key, {
        sales: Number(row.sales) || 0,
        units: Number(row.units) || 0,
        transactions: Number(row.transactions) || 0,
      })
    }

    // Build trend data for all days in range (including days with zero)
    const trend: SalesTrendPoint[] = dayKeys.map(dateKey => {
      const dayData = dailyMap.get(dateKey) || { sales: 0, units: 0, transactions: 0 }
      return {
        // Noon UTC of the civil date, printed in UTC: the label is that date in any process zone.
        date: new Date(`${dateKey}T12:00:00.000Z`).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', timeZone: 'UTC' }),
        sales: Math.round(dayData.sales * 100) / 100,
        units: dayData.units,
        transactions: dayData.transactions,
      }
    })

    // Calculate totals from daily aggregates (no in-memory order iteration)
    let currentTotalSales = 0
    let currentTotalUnits = 0
    let currentTotalTransactions = 0
    for (const day of dailyMap.values()) {
      currentTotalSales += day.sales
      currentTotalUnits += day.units
      currentTotalTransactions += day.transactions
    }

    const previousTotalSales = Number(prevAgg._sum.total) || 0
    const previousTotalUnits = Number(prevUnitsAgg._sum.quantity) || 0
    const previousTotalTransactions = prevAgg._count

    // Calculate percentage changes
    const salesChange = previousTotalSales > 0 ? ((currentTotalSales - previousTotalSales) / previousTotalSales) * 100 : 0

    const unitsChange = previousTotalUnits > 0 ? ((currentTotalUnits - previousTotalUnits) / previousTotalUnits) * 100 : 0

    const transactionsChange =
      previousTotalTransactions > 0 ? ((currentTotalTransactions - previousTotalTransactions) / previousTotalTransactions) * 100 : 0

    return {
      trend,
      comparison: {
        salesChange: Math.round(salesChange * 10) / 10,
        unitsChange: Math.round(unitsChange * 10) / 10,
        transactionsChange: Math.round(transactionsChange * 10) / 10,
      },
    }
  }
}

export const commandCenterService = new CommandCenterService()
