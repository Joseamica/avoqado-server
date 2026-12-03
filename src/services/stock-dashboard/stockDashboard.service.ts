/**
 * Stock Dashboard Service
 * Provides stock metrics, charts, alerts, and bulk upload for
 * the PlayTelecom/White-Label dashboard.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { venueStartOfDay, venueStartOfDayOffset, zonaValida } from '../../utils/datetime'
import { addCivilDays, firstInstantOfDay, venueDayKey } from '../../utils/venueDateKeys'
import { utcTs } from '../../utils/sqlDates'
import { normalizeSerial } from '../serialized-inventory/serializedInventory.service'

// Types for the service responses
export interface StockMetrics {
  totalPieces: number
  totalValue: number
  availablePieces: number
  soldToday: number
  soldThisWeek: number
}

export interface CategoryStockInfo {
  id: string
  name: string
  color: string | null
  available: number
  sold7d: number
  suggestedPrice: number | null
  coverage: number | null // Days of stock based on 7-day sales average
  alertLevel: 'CRITICAL' | 'WARNING' | 'OK'
  minimumStock: number | null
}

export interface StockVsSalesPoint {
  date: string
  stockLevel: number
  salesCount: number
}

export interface StockAlert {
  categoryId: string
  categoryName: string
  categoryColor: string | null
  currentStock: number
  minimumStock: number
  alertLevel: 'CRITICAL' | 'WARNING'
}

export interface BulkUploadResult {
  success: boolean
  created: number
  duplicates: string[]
  errors: string[]
  total: number
}

type ResponsibleStaff = {
  id: string
  firstName: string
  lastName: string
}

export type StockMovementResponsible =
  | { kind: 'promoter'; staffId: string; firstName: string; lastName: string }
  | { kind: 'supervisor'; staffId: string; firstName: string; lastName: string }
  | { kind: 'admin_held' }
  | { kind: 'sold'; staffId: string; firstName: string; lastName: string; via: 'promoter' | 'supervisor' }
  | null

function deriveResponsible(
  item: {
    custodyState: string | null
    assignedPromoterId: string | null
    assignedSupervisorId: string | null
  },
  staffById: Map<string, ResponsibleStaff>,
): StockMovementResponsible {
  const promoter = item.assignedPromoterId ? staffById.get(item.assignedPromoterId) : undefined
  const supervisor = item.assignedSupervisorId ? staffById.get(item.assignedSupervisorId) : undefined

  switch (item.custodyState) {
    case 'PROMOTER_HELD':
    case 'PROMOTER_PENDING':
    case 'PROMOTER_REJECTED':
      return promoter ? { kind: 'promoter', staffId: promoter.id, firstName: promoter.firstName, lastName: promoter.lastName } : null
    case 'SUPERVISOR_HELD':
      return supervisor
        ? { kind: 'supervisor', staffId: supervisor.id, firstName: supervisor.firstName, lastName: supervisor.lastName }
        : null
    case 'ADMIN_HELD':
      return { kind: 'admin_held' }
    case 'SOLD':
      if (promoter)
        return { kind: 'sold', via: 'promoter', staffId: promoter.id, firstName: promoter.firstName, lastName: promoter.lastName }
      if (supervisor)
        return { kind: 'sold', via: 'supervisor', staffId: supervisor.id, firstName: supervisor.firstName, lastName: supervisor.lastName }
      return null
    default:
      return null
  }
}

class StockDashboardService {
  /**
   * Build Prisma where clauses that cover both venue-specific items AND
   * org-level items (uploaded with venueId: null, organizationId: set).
   * This ensures "Registrar a nivel organización" uploads are visible in
   * every venue of the organization.
   *
   * D6: también regresa la zona del negocio (`tz`): «hoy», «7 días» y la gráfica se cortan en SU zona, no en la de CDMX.
   */
  private async getItemScope(venueId: string) {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true, timezone: true },
    })
    const orgId = venue?.organizationId ?? null
    const scopeFilter: Record<string, any> = orgId ? { OR: [{ venueId }, { organizationId: orgId, venueId: null }] } : { venueId }
    return { orgId, tz: zonaValida(venue?.timezone), itemWhere: scopeFilter, categoryWhere: scopeFilter }
  }

  /**
   * Get stock metrics summary for a venue
   */
  async getStockMetrics(venueId: string): Promise<StockMetrics> {
    const { tz, itemWhere, categoryWhere } = await this.getItemScope(venueId)
    const todayStart = venueStartOfDay(tz)
    const weekStart = venueStartOfDayOffset(tz, -7)

    // Count totals — includes org-level items (venueId: null) via itemWhere OR clause
    const [totalPieces, availablePieces, soldToday, soldThisWeek] = await Promise.all([
      prisma.serializedItem.count({ where: { ...itemWhere } }),
      prisma.serializedItem.count({ where: { ...itemWhere, status: 'AVAILABLE' } }),
      prisma.serializedItem.count({
        where: { ...itemWhere, status: 'SOLD', soldAt: { gte: todayStart } },
      }),
      prisma.serializedItem.count({
        where: { ...itemWhere, status: 'SOLD', soldAt: { gte: weekStart } },
      }),
    ])

    // Calculate total value (sum of suggested prices for available items)
    const categories = await prisma.itemCategory.findMany({
      where: { ...categoryWhere, active: true },
      select: { id: true, suggestedPrice: true },
    })

    let totalValue = 0
    for (const cat of categories) {
      if (cat.suggestedPrice) {
        const count = await prisma.serializedItem.count({
          where: { ...itemWhere, categoryId: cat.id, status: 'AVAILABLE' },
        })
        totalValue += count * Number(cat.suggestedPrice)
      }
    }

    return {
      totalPieces,
      totalValue: Math.round(totalValue * 100) / 100,
      availablePieces,
      soldToday,
      soldThisWeek,
    }
  }

  /**
   * Get stock info by category with coverage estimation
   */
  async getCategoryStock(venueId: string): Promise<CategoryStockInfo[]> {
    const { tz, itemWhere, categoryWhere } = await this.getItemScope(venueId)
    const weekStart = venueStartOfDayOffset(tz, -7)

    // Get categories with their alert configs — includes org-level categories
    const categories = await prisma.itemCategory.findMany({
      where: { ...categoryWhere, active: true },
      orderBy: { sortOrder: 'asc' },
    })

    // Get alert configs
    const alertConfigs = await prisma.stockAlertConfig.findMany({
      where: { venueId },
    })
    const alertMap = new Map(alertConfigs.map(a => [a.categoryId, a]))

    const results: CategoryStockInfo[] = []

    for (const category of categories) {
      // Count available and sold in last 7 days — includes org-level items
      const [available, sold7d] = await Promise.all([
        prisma.serializedItem.count({
          where: { ...itemWhere, categoryId: category.id, status: 'AVAILABLE' },
        }),
        prisma.serializedItem.count({
          where: {
            ...itemWhere,
            categoryId: category.id,
            status: 'SOLD',
            soldAt: { gte: weekStart },
          },
        }),
      ])

      // Calculate coverage (days of stock at current sales rate)
      const dailySales = sold7d / 7
      const coverage = dailySales > 0 ? Math.round(available / dailySales) : null

      // Determine alert level
      const alertConfig = alertMap.get(category.id)
      let alertLevel: 'CRITICAL' | 'WARNING' | 'OK' = 'OK'
      if (alertConfig && alertConfig.alertEnabled) {
        if (available === 0) {
          alertLevel = 'CRITICAL'
        } else if (available <= alertConfig.minimumStock) {
          alertLevel = 'WARNING'
        }
      } else if (available === 0) {
        alertLevel = 'CRITICAL'
      } else if (coverage !== null && coverage < 3) {
        alertLevel = 'WARNING'
      }

      results.push({
        id: category.id,
        name: category.name,
        color: category.color,
        available,
        sold7d,
        suggestedPrice: category.suggestedPrice ? Number(category.suggestedPrice) : null,
        coverage,
        alertLevel,
        minimumStock: alertConfig?.minimumStock ?? null,
      })
    }

    return results
  }

  /**
   * Get stock vs sales trend for charts
   */
  async getStockVsSales(venueId: string, days: number = 14): Promise<StockVsSalesPoint[]> {
    const data: StockVsSalesPoint[] = []
    const { tz, itemWhere } = await this.getItemScope(venueId)
    // Los días son fechas de calendario del negocio (sin `setDate`, que cuenta en la zona del proceso): cada uno va de su
    // medianoche a la del siguiente, aunque dure 23 o 25 h, y los días se tocan sin hueco ni encime.
    const today = venueDayKey(new Date(), tz)

    for (let i = days - 1; i >= 0; i--) {
      const day = addCivilDays(today, -i)
      const date = new Date(firstInstantOfDay(day, tz))
      const nextDate = new Date(firstInstantOfDay(addCivilDays(day, 1), tz))

      // Count sales for this day — includes org-level items
      const salesCount = await prisma.serializedItem.count({
        where: {
          ...itemWhere,
          status: 'SOLD',
          soldAt: {
            gte: date,
            lt: nextDate,
          },
        },
      })

      // Get stock level at end of day — includes org-level items
      const stockLevel = await prisma.serializedItem.count({
        where: {
          ...itemWhere,
          status: 'AVAILABLE',
          createdAt: { lt: nextDate },
        },
      })

      data.push({
        date: day,
        stockLevel,
        salesCount,
      })
    }

    return data
  }

  /**
   * Get all low stock alerts
   */
  async getLowStockAlerts(venueId: string): Promise<StockAlert[]> {
    const alerts: StockAlert[] = []
    const { itemWhere, categoryWhere } = await this.getItemScope(venueId)

    // Get categories with alert configs — includes org-level categories
    const categories = await prisma.itemCategory.findMany({
      where: { ...categoryWhere, active: true },
    })

    const alertConfigs = await prisma.stockAlertConfig.findMany({
      where: { venueId, alertEnabled: true },
    })
    const alertMap = new Map(alertConfigs.map(a => [a.categoryId, a]))

    for (const category of categories) {
      const available = await prisma.serializedItem.count({
        where: { ...itemWhere, categoryId: category.id, status: 'AVAILABLE' },
      })

      const config = alertMap.get(category.id)
      if (config && available <= config.minimumStock) {
        alerts.push({
          categoryId: category.id,
          categoryName: category.name,
          categoryColor: category.color,
          currentStock: available,
          minimumStock: config.minimumStock,
          alertLevel: available === 0 ? 'CRITICAL' : 'WARNING',
        })
      }
    }

    // Sort by severity (critical first)
    alerts.sort((a, b) => {
      if (a.alertLevel === 'CRITICAL' && b.alertLevel !== 'CRITICAL') return -1
      if (a.alertLevel !== 'CRITICAL' && b.alertLevel === 'CRITICAL') return 1
      return a.currentStock - b.currentStock
    })

    return alerts
  }

  /**
   * Configure stock alert for a category
   */
  async configureStockAlert(
    venueId: string,
    categoryId: string,
    minimumStock: number,
    alertEnabled: boolean,
  ): Promise<{ success: boolean }> {
    await prisma.stockAlertConfig.upsert({
      where: {
        venueId_categoryId: {
          venueId,
          categoryId,
        },
      },
      create: {
        venueId,
        categoryId,
        minimumStock,
        alertEnabled,
      },
      update: {
        minimumStock,
        alertEnabled,
      },
    })

    return { success: true }
  }

  /**
   * Process CSV upload for bulk item registration
   * Expected format: serialNumber (one per line, or comma-separated)
   */
  async processBulkUpload(venueId: string, categoryId: string, csvContent: string, createdBy: string): Promise<BulkUploadResult> {
    // Parse CSV content
    // normalizeSerial = trim + UPPERCASE. ICCIDs are case-insensitive by spec and
    // the TPV scan looks them up upper-cased, so storing lowercase made SIMs
    // unsellable ("SIM no registrado"). Normalizing here also makes the dedup
    // check below case-consistent. (Asana 1215767957979215, 2026-06-16.)
    const lines = csvContent
      .split(/[\r\n,]+/)
      .map(l => normalizeSerial(l))
      .filter(l => l.length > 0)

    if (lines.length === 0) {
      return {
        success: false,
        created: 0,
        duplicates: [],
        errors: ['No serial numbers found in upload'],
        total: 0,
      }
    }

    // Validate category exists and belongs to venue or its org
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    })

    const category = await prisma.itemCategory.findFirst({
      where: {
        id: categoryId,
        OR: [{ venueId }, { organizationId: venue?.organizationId, venueId: null }],
      },
    })

    if (!category) {
      return {
        success: false,
        created: 0,
        duplicates: [],
        errors: ['Invalid category'],
        total: lines.length,
      }
    }

    const duplicates: string[] = []
    const errors: string[] = []
    let created = 0

    // Pre-validate serial numbers
    const validSerials: string[] = []
    for (const serialNumber of lines) {
      if (serialNumber.length < 3 || serialNumber.length > 100) {
        errors.push(`Invalid serial number: ${serialNumber}`)
      } else {
        validSerials.push(serialNumber)
      }
    }

    // Batch duplicate check outside transaction (chunked for large volumes)
    const existingSet = new Set<string>()
    const chunkSize = 1000
    for (let i = 0; i < validSerials.length; i += chunkSize) {
      const chunk = validSerials.slice(i, i + chunkSize)
      const found = await prisma.serializedItem.findMany({
        where: { venueId, serialNumber: { in: chunk } },
        select: { serialNumber: true },
      })
      for (const f of found) existingSet.add(f.serialNumber)
    }
    const toCreate: string[] = []
    for (const sn of validSerials) {
      if (existingSet.has(sn)) {
        duplicates.push(sn)
      } else {
        toCreate.push(sn)
      }
    }

    // Insert in batches with createMany
    const batchSize = 500
    for (let i = 0; i < toCreate.length; i += batchSize) {
      const batch = toCreate.slice(i, i + batchSize)
      await prisma.serializedItem.createMany({
        data: batch.map(serialNumber => ({
          venueId,
          categoryId,
          serialNumber,
          createdBy,
          status: 'AVAILABLE' as const,
        })),
        skipDuplicates: true,
      })
      created += batch.length
    }

    return {
      success: created > 0 || (errors.length === 0 && duplicates.length === lines.length),
      created,
      duplicates,
      errors,
      total: lines.length,
    }
  }

  /**
   * Get recent stock movements (registrations and sales)
   *
   * Date filtering: when `dateFrom`/`dateTo` are provided, we narrow the
   * underlying items query by `createdAt` (registrations) OR `soldAt` (sales,
   * returns, damaged). This lets the UI show older windows without having to
   * pull 500+ rows at once. Both dates are optional for backwards compat with
   * the TPV, which only sends `limit`.
   */
  async getRecentMovements(
    venueId: string,
    limit: number = 20,
    options: { dateFrom?: Date; dateTo?: Date; responsibleStaffId?: string; page?: number } = {},
  ) {
    const safeLimit = Math.min(100, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 20))
    return (await this.buildRecentMovementsPage(venueId, safeLimit, options)).movements.slice(0, safeLimit)
  }

  async getRecentMovementsPage(
    venueId: string,
    limit: number = 20,
    options: { dateFrom?: Date; dateTo?: Date; responsibleStaffId?: string; page?: number } = {},
  ) {
    return this.buildRecentMovementsPage(venueId, limit, options)
  }

  private async buildRecentMovementsPage(
    venueId: string,
    limit: number = 20,
    options: { dateFrom?: Date; dateTo?: Date; responsibleStaffId?: string; page?: number } = {},
  ): Promise<{
    movements: Array<{
      id: string
      serialNumber: string
      categoryName: string
      type: 'REGISTERED' | 'SOLD' | 'RETURNED' | 'DAMAGED' | 'BULK_UPLOAD'
      timestamp: Date
      venueName: string | null
      userName: string | null
      itemCount?: number
      registeredFromVenueName?: string | null
      serialNumbers?: string[]
      soldByName?: string | null
      soldAtVenueName?: string | null
      responsible: StockMovementResponsible
    }>
    hasMore: boolean
  }> {
    const safeLimit = Math.min(100, Math.max(1, Number.isFinite(limit) ? Math.floor(limit) : 20))
    const page = Math.max(1, Number.isFinite(options.page) ? Math.floor(options.page!) : 1)
    const { orgId } = await this.getItemScope(venueId)
    const { dateFrom, dateTo, responsibleStaffId } = options

    let responsiblePredicate = Prisma.empty
    if (responsibleStaffId === '__admin_held__') {
      responsiblePredicate = Prisma.sql`AND si."custodyState" = 'ADMIN_HELD'`
    } else if (responsibleStaffId) {
      const staffVenue = await prisma.staffVenue.findFirst({
        where: { staffId: responsibleStaffId, venueId },
        select: { role: true },
      })
      if (!staffVenue) return { movements: [], hasMore: false }

      switch (staffVenue.role) {
        case 'WAITER':
          responsiblePredicate = Prisma.sql`AND si."assignedPromoterId" = ${responsibleStaffId}`
          break
        case 'MANAGER':
          responsiblePredicate = Prisma.sql`AND si."assignedSupervisorId" = ${responsibleStaffId}`
          break
        default:
          responsiblePredicate = Prisma.sql`AND (si."assignedPromoterId" = ${responsibleStaffId} OR si."assignedSupervisorId" = ${responsibleStaffId})`
      }
    }

    const scopePredicate = orgId
      ? Prisma.sql`(si."venueId" = ${venueId} OR (si."organizationId" = ${orgId} AND si."venueId" IS NULL))`
      : Prisma.sql`si."venueId" = ${venueId}`
    const offset = (page - 1) * safeLimit
    type EventKey = { itemId: string; eventType: 'REGISTERED' | 'SOLD' | 'RETURNED' | 'DAMAGED'; timestamp: Date }
    const eventKeysWithLookahead = await prisma.$queryRaw<EventKey[]>(Prisma.sql`
      WITH events AS (
        SELECT si."id" AS "itemId", 'REGISTERED'::text AS "eventType", si."createdAt" AS "timestamp"
        FROM "SerializedItem" si
        WHERE ${scopePredicate} ${responsiblePredicate}
        UNION ALL
        SELECT si."id" AS "itemId",
               CASE
                 WHEN si."status" = 'SOLD' THEN 'SOLD'
                 WHEN si."status" = 'RETURNED' THEN 'RETURNED'
                 ELSE 'DAMAGED'
               END::text AS "eventType",
               COALESCE(si."soldAt", si."createdAt") AS "timestamp"
        FROM "SerializedItem" si
        WHERE ${scopePredicate} ${responsiblePredicate}
          AND (
            (si."status" = 'SOLD' AND si."soldAt" IS NOT NULL)
            OR si."status" IN ('RETURNED', 'DAMAGED')
          )
      )
      SELECT e."itemId", e."eventType", e."timestamp"
      FROM events e
      WHERE TRUE
        ${dateFrom ? Prisma.sql`AND e."timestamp" >= ${utcTs(dateFrom)}` : Prisma.empty}
        ${dateTo ? Prisma.sql`AND e."timestamp" <= ${utcTs(dateTo)}` : Prisma.empty}
      ORDER BY e."timestamp" DESC, e."itemId" DESC, e."eventType" DESC
      LIMIT ${safeLimit + 1}
      OFFSET ${offset}
    `)
    const hasMore = eventKeysWithLookahead.length > safeLimit
    const eventKeys = eventKeysWithLookahead.slice(0, safeLimit)
    const itemIds = Array.from(new Set(eventKeys.map(event => event.itemId)))

    const recentItems =
      itemIds.length === 0
        ? []
        : await prisma.serializedItem.findMany({
            where: { id: { in: itemIds } },
            include: {
              category: true,
              venue: { select: { name: true } },
              sellingVenue: { select: { name: true } },
              registeredFromVenue: { select: { name: true } },
              orderItem: {
                select: {
                  order: {
                    select: {
                      createdBy: { select: { id: true, firstName: true, lastName: true } },
                      venue: { select: { name: true } },
                    },
                  },
                },
              },
            },
            take: safeLimit,
          })
    const selectedEvents = new Map<string, Set<EventKey['eventType']>>()
    for (const event of eventKeys) {
      const types = selectedEvents.get(event.itemId) ?? new Set<EventKey['eventType']>()
      types.add(event.eventType)
      selectedEvents.set(event.itemId, types)
    }

    // Resolve staff names
    const staffIdSet = new Set<string>()
    for (const item of recentItems) {
      if (item.createdBy) staffIdSet.add(item.createdBy)
      if (item.assignedPromoterId) staffIdSet.add(item.assignedPromoterId)
      if (item.assignedSupervisorId) staffIdSet.add(item.assignedSupervisorId)
    }
    const staffIds = Array.from(staffIdSet)
    const staffMap = new Map<string, string>()
    const staffById = new Map<string, ResponsibleStaff>()
    if (staffIds.length > 0) {
      const staffRecords = await prisma.staff.findMany({
        where: { id: { in: staffIds } },
        select: { id: true, firstName: true, lastName: true },
      })
      for (const s of staffRecords) {
        staffMap.set(s.id, `${s.firstName} ${s.lastName}`.trim())
        staffById.set(s.id, s)
      }
    }

    type Movement = {
      id: string
      serialNumber: string
      categoryName: string
      type: 'REGISTERED' | 'SOLD' | 'RETURNED' | 'DAMAGED' | 'BULK_UPLOAD'
      timestamp: Date
      venueName: string | null
      userName: string | null
      itemCount?: number
      registeredFromVenueName?: string | null
      serialNumbers?: string[]
      soldByName?: string | null
      soldAtVenueName?: string | null
      responsible: StockMovementResponsible
    }

    const movements: Movement[] = []

    // ── Group registrations to detect bulk uploads ──
    // Items created within a 2-minute window by the same person in the same
    // category are collapsed into a single BULK_UPLOAD event.
    const BULK_WINDOW_MS = 2 * 60 * 1000
    const regGroups = new Map<string, typeof recentItems>()

    for (const item of recentItems) {
      if (!selectedEvents.get(item.id)?.has('REGISTERED')) continue
      const bucket = Math.floor(item.createdAt.getTime() / BULK_WINDOW_MS)
      const key = `${item.createdBy}|${item.categoryId}|${item.registeredFromVenueId || ''}|${bucket}`
      const group = regGroups.get(key) || []
      group.push(item)
      regGroups.set(key, group)
    }

    // Emit grouped registration events
    regGroups.forEach(group => {
      const first = group[0]
      const registeredByName = staffMap.get(first.createdBy) || null
      const itemVenueName = first.venueId ? first.venue?.name || null : 'Todas las tiendas'
      const regFromVenue = first.registeredFromVenue?.name || null
      const responsible = deriveResponsible(first, staffById)

      if (group.length > 1) {
        // Bulk upload — single row with serial numbers for drill-down
        movements.push({
          id: `bulk-${first.id}`,
          serialNumber: `${group.length} seriales`,
          categoryName: first.category.name,
          type: 'BULK_UPLOAD',
          timestamp: first.createdAt,
          venueName: itemVenueName,
          userName: registeredByName,
          itemCount: group.length,
          registeredFromVenueName: regFromVenue,
          serialNumbers: group.map(i => i.serialNumber),
          responsible,
        })
      } else {
        // Single registration
        movements.push({
          id: `reg-${first.id}`,
          serialNumber: first.serialNumber,
          categoryName: first.category.name,
          type: 'REGISTERED',
          timestamp: first.createdAt,
          venueName: itemVenueName,
          userName: registeredByName,
          registeredFromVenueName: regFromVenue,
          responsible,
        })
      }
    })

    // ── Individual sale / return / damage events ──
    for (const item of recentItems) {
      const itemEvents = selectedEvents.get(item.id)
      const registeredByName = staffMap.get(item.createdBy) || null
      const itemVenueName = item.venueId ? item.venue?.name || null : 'Todas las tiendas'

      if (itemEvents?.has('SOLD') && item.status === 'SOLD' && item.soldAt) {
        const orderStaff = item.orderItem?.order?.createdBy
        const soldByName = orderStaff ? `${orderStaff.firstName} ${orderStaff.lastName}`.trim() : null
        const soldAtVenue = item.orderItem?.order?.venue?.name || item.sellingVenue?.name || null
        movements.push({
          id: `sold-${item.id}`,
          serialNumber: item.serialNumber,
          categoryName: item.category.name,
          type: 'SOLD',
          timestamp: item.soldAt,
          venueName: item.sellingVenue?.name || itemVenueName,
          userName: registeredByName,
          soldByName,
          soldAtVenueName: soldAtVenue,
          responsible: deriveResponsible(item, staffById),
        })
      }

      if ((item.status === 'RETURNED' || item.status === 'DAMAGED') && itemEvents?.has(item.status)) {
        movements.push({
          id: `${item.status.toLowerCase()}-${item.id}`,
          serialNumber: item.serialNumber,
          categoryName: item.category.name,
          type: item.status as 'RETURNED' | 'DAMAGED',
          timestamp: item.soldAt || item.createdAt,
          venueName: item.sellingVenue?.name || itemVenueName,
          userName: registeredByName,
          responsible: deriveResponsible(item, staffById),
        })
      }
    }

    // Filter emitted movements by the window (a single item can produce a
    // REGISTERED event + a SOLD event at different times — we only want the
    // events whose own timestamp lands inside the range).
    // A single item can emit both REGISTERED and SOLD. Return every event from
    // this bounded item page so pagination never makes the second event
    // unreachable. The legacy non-paginated method above still honors its
    // historical event-count limit for MCP/older callers.
    return {
      movements: movements.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime()),
      hasMore,
    }
  }

  async getStockResponsibles(venueId: string): Promise<{
    adminHeld: { simsCount: number }
    supervisors: Array<{ staffId: string; firstName: string; lastName: string; ownSimsCount: number; teamSimsCount: number }>
    promoters: Array<{ staffId: string; firstName: string; lastName: string; simsCount: number }>
  }> {
    const { itemWhere } = await this.getItemScope(venueId)

    const [adminHeldCount, supervisorRows, promoterRows] = await Promise.all([
      prisma.serializedItem.count({
        where: { ...itemWhere, custodyState: 'ADMIN_HELD' },
      }),
      prisma.serializedItem.groupBy({
        by: ['assignedSupervisorId', 'custodyState'],
        where: {
          ...itemWhere,
          assignedSupervisorId: { not: null },
          custodyState: { in: ['SUPERVISOR_HELD', 'PROMOTER_HELD', 'PROMOTER_PENDING', 'PROMOTER_REJECTED'] },
        },
        _count: { _all: true },
      }),
      prisma.serializedItem.groupBy({
        by: ['assignedPromoterId', 'custodyState'],
        where: {
          ...itemWhere,
          assignedPromoterId: { not: null },
          custodyState: { in: ['PROMOTER_HELD', 'PROMOTER_PENDING', 'PROMOTER_REJECTED'] },
        },
        _count: { _all: true },
      }),
    ])

    const staffIds = new Set<string>()
    for (const row of supervisorRows) {
      if (row.assignedSupervisorId) staffIds.add(row.assignedSupervisorId)
    }
    for (const row of promoterRows) {
      if (row.assignedPromoterId) staffIds.add(row.assignedPromoterId)
    }

    const staffRecords =
      staffIds.size > 0
        ? await prisma.staff.findMany({
            where: { id: { in: Array.from(staffIds) } },
            select: { id: true, firstName: true, lastName: true },
          })
        : []
    const staffById = new Map(staffRecords.map(staff => [staff.id, staff]))

    const supervisorCounts = new Map<string, { ownSimsCount: number; teamSimsCount: number }>()
    for (const row of supervisorRows) {
      if (!row.assignedSupervisorId) continue
      const counts = supervisorCounts.get(row.assignedSupervisorId) ?? { ownSimsCount: 0, teamSimsCount: 0 }
      if (row.custodyState === 'SUPERVISOR_HELD') counts.ownSimsCount += row._count._all
      else counts.teamSimsCount += row._count._all
      supervisorCounts.set(row.assignedSupervisorId, counts)
    }

    const supervisors = Array.from(supervisorCounts.entries())
      .flatMap(([staffId, counts]) => {
        const staff = staffById.get(staffId)
        return staff ? [{ staffId, firstName: staff.firstName, lastName: staff.lastName, ...counts }] : []
      })
      .sort((a, b) => b.ownSimsCount + b.teamSimsCount - (a.ownSimsCount + a.teamSimsCount))

    const promoterCounts = new Map<string, number>()
    for (const row of promoterRows) {
      if (!row.assignedPromoterId) continue
      promoterCounts.set(row.assignedPromoterId, (promoterCounts.get(row.assignedPromoterId) ?? 0) + row._count._all)
    }

    const promoters = Array.from(promoterCounts.entries())
      .flatMap(([staffId, simsCount]) => {
        const staff = staffById.get(staffId)
        return staff ? [{ staffId, firstName: staff.firstName, lastName: staff.lastName, simsCount }] : []
      })
      .sort((a, b) => b.simsCount - a.simsCount)

    return {
      adminHeld: { simsCount: adminHeldCount },
      supervisors,
      promoters,
    }
  }

  /**
   * Process CSV upload for org-level bulk item registration
   */
  async processBulkUploadOrg(venueId: string, categoryId: string, csvContent: string, createdBy: string): Promise<BulkUploadResult> {
    // Get org ID from venue
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    })

    if (!venue) {
      return { success: false, created: 0, duplicates: [], errors: ['Venue not found'], total: 0 }
    }

    const organizationId = venue.organizationId

    // Validate category is org-level
    const category = await prisma.itemCategory.findFirst({
      where: { id: categoryId, organizationId, venueId: null },
    })

    if (!category) {
      return { success: false, created: 0, duplicates: [], errors: ['Invalid org-level category'], total: 0 }
    }

    // Parse CSV content
    // normalizeSerial = trim + UPPERCASE. ICCIDs are case-insensitive by spec and
    // the TPV scan looks them up upper-cased, so storing lowercase made SIMs
    // unsellable ("SIM no registrado"). Normalizing here also makes the dedup
    // check below case-consistent. (Asana 1215767957979215, 2026-06-16.)
    const lines = csvContent
      .split(/[\r\n,]+/)
      .map(l => normalizeSerial(l))
      .filter(l => l.length > 0)

    if (lines.length === 0) {
      return { success: false, created: 0, duplicates: [], errors: ['No serial numbers found'], total: 0 }
    }

    const duplicates: string[] = []
    const errors: string[] = []
    let created = 0

    // Pre-validate serial numbers
    const validSerials: string[] = []
    for (const serialNumber of lines) {
      if (serialNumber.length < 3 || serialNumber.length > 100) {
        errors.push(`Invalid serial number: ${serialNumber}`)
      } else {
        validSerials.push(serialNumber)
      }
    }

    // Batch duplicate check outside transaction (chunked for large volumes)
    const existingSet = new Set<string>()
    const chunkSize = 1000
    for (let i = 0; i < validSerials.length; i += chunkSize) {
      const chunk = validSerials.slice(i, i + chunkSize)
      const found = await prisma.serializedItem.findMany({
        where: {
          serialNumber: { in: chunk },
          OR: [{ organizationId }, { venue: { organizationId } }],
        },
        select: { serialNumber: true },
      })
      for (const f of found) existingSet.add(f.serialNumber)
    }
    const toCreate: string[] = []
    for (const sn of validSerials) {
      if (existingSet.has(sn)) {
        duplicates.push(sn)
      } else {
        toCreate.push(sn)
      }
    }

    // Insert in batches with createMany
    const batchSize = 500
    for (let i = 0; i < toCreate.length; i += batchSize) {
      const batch = toCreate.slice(i, i + batchSize)
      await prisma.serializedItem.createMany({
        data: batch.map(serialNumber => ({
          organizationId,
          venueId: null,
          categoryId,
          serialNumber,
          createdBy,
          registeredFromVenueId: venueId,
          status: 'AVAILABLE' as const,
        })),
        skipDuplicates: true,
      })
      created += batch.length
    }

    return {
      success: created > 0 || (errors.length === 0 && duplicates.length === lines.length),
      created,
      duplicates,
      errors,
      total: lines.length,
    }
  }
}

export const stockDashboardService = new StockDashboardService()
