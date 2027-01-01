import { prismaMock } from '@tests/__helpers__/setup'
import { organizationDashboardService } from '@/services/organization-dashboard/organizationDashboard.service'

// Mock datetime utilities to return predictable dates
jest.mock('@/utils/datetime', () => {
  const todayStart = new Date('2026-02-13T00:00:00.000Z')
  const weekStart = new Date('2026-02-06T00:00:00.000Z')
  const prevWeekStart = new Date('2026-01-30T00:00:00.000Z')
  const monthStart = new Date('2026-02-01T00:00:00.000Z')
  return {
    DEFAULT_TIMEZONE: 'America/Mexico_City',
    venueStartOfDay: jest.fn(() => todayStart),
    venueStartOfDayOffset: jest.fn((tz: string, days: number) => {
      if (days === -7) return weekStart
      if (days === -14) return prevWeekStart
      const d = new Date(todayStart)
      d.setDate(d.getDate() + days)
      return d
    }),
    venueStartOfMonth: jest.fn(() => monthStart),
    venueEndOfDay: jest.fn(() => new Date('2026-02-13T23:59:59.999Z')),
    parseDbDateRange: jest.fn((start: string, end: string) => ({
      from: new Date(start),
      to: new Date(end),
    })),
  }
})

// Mock date-fns-tz — return a date with local hours = 15 so NO_CHECKINS logic fires
jest.mock('date-fns-tz', () => ({
  toZonedTime: jest.fn(() => {
    const d = new Date()
    d.setHours(15, 0, 0, 0)
    return d
  }),
  fromZonedTime: jest.fn((date: Date) => date),
}))

const orgId = 'org-1'

describe('OrganizationDashboardService', () => {
  // ─── getStorePerformance ──────────────────────────────────────

  describe('getStorePerformance', () => {
    const venues = [
      { id: 'v1', name: 'Store A', slug: 'store-a', logo: null, status: 'ACTIVE' },
      { id: 'v2', name: 'Store B', slug: 'store-b', logo: 'logo.png', status: 'ACTIVE' },
    ]

    it('should use bulk queries and return correct performance data', async () => {
      prismaMock.venue.findMany.mockResolvedValue(venues)
      prismaMock.module.findUnique.mockResolvedValue(null) // no serialized inventory module
      prismaMock.organizationSalesGoalConfig.findMany.mockResolvedValue([])

      // Bulk query mocks
      prismaMock.order.groupBy
        .mockResolvedValueOnce([
          // todaySalesByVenue
          { venueId: 'v1', _sum: { total: 500 } },
          { venueId: 'v2', _sum: { total: 300 } },
        ])
        .mockResolvedValueOnce([
          // weekSalesByVenue
          { venueId: 'v1', _sum: { total: 3000 } },
          { venueId: 'v2', _sum: { total: 2000 } },
        ])
        .mockResolvedValueOnce([
          // prevWeekSalesByVenue
          { venueId: 'v1', _sum: { total: 2500 } },
          { venueId: 'v2', _sum: { total: 2500 } },
        ])

      // todayUnitsByVenue (raw SQL)
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { venueId: 'v1', unitsSold: 25 },
        { venueId: 'v2', unitsSold: 15 },
      ])

      // staffCountsByVenue
      prismaMock.staffVenue.groupBy.mockResolvedValue([
        { venueId: 'v1', _count: 5 },
        { venueId: 'v2', _count: 3 },
      ])

      // activePromoters por tienda (raw SQL: COUNT(DISTINCT staffId) GROUP BY venueId — 2026-09-01)
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { venueId: 'v1', n: 2 },
        { venueId: 'v2', n: 1 },
      ])

      const result = await organizationDashboardService.getStorePerformance(orgId, 10)

      // Should return 2 venues ranked by weekSales
      expect(result).toHaveLength(2)
      expect(result[0].name).toBe('Store A') // 3000 > 2000
      expect(result[0].rank).toBe(1)
      expect(result[0].todaySales).toBe(500)
      expect(result[0].unitsSold).toBe(25)
      expect(result[0].weekSales).toBe(3000)
      expect(result[0].promoterCount).toBe(5)
      expect(result[0].activePromoters).toBe(2)

      expect(result[1].name).toBe('Store B')
      expect(result[1].rank).toBe(2)
      expect(result[1].todaySales).toBe(300)
      expect(result[1].unitsSold).toBe(15)
      expect(result[1].promoterCount).toBe(3)
      expect(result[1].activePromoters).toBe(1)

      // Trend: v1 weekSales=3000 vs prevWeek=2500 → +20% → 'up'
      expect(result[0].trend).toBe('up')
      // Trend: v2 weekSales=2000 vs prevWeek=2500 → -20% → 'down'
      expect(result[1].trend).toBe('down')
    })

    it('should return empty array when no venues exist', async () => {
      prismaMock.venue.findMany.mockResolvedValue([])
      prismaMock.module.findUnique.mockResolvedValue(null)
      prismaMock.organizationSalesGoalConfig.findMany.mockResolvedValue([])

      const result = await organizationDashboardService.getStorePerformance(orgId, 10)

      expect(result).toEqual([])
    })

    it('should handle venues with no sales data', async () => {
      prismaMock.venue.findMany.mockResolvedValue([venues[0]])
      prismaMock.module.findUnique.mockResolvedValue(null)
      prismaMock.organizationSalesGoalConfig.findMany.mockResolvedValue([])

      prismaMock.order.groupBy
        .mockResolvedValueOnce([]) // no today sales
        .mockResolvedValueOnce([]) // no week sales
        .mockResolvedValueOnce([]) // no prev week sales
      prismaMock.$queryRaw.mockResolvedValueOnce([]) // no units
      prismaMock.staffVenue.groupBy.mockResolvedValue([])
      prismaMock.$queryRaw.mockResolvedValueOnce([]) // no active promoters (raw SQL)

      const result = await organizationDashboardService.getStorePerformance(orgId, 10)

      expect(result).toHaveLength(1)
      expect(result[0].todaySales).toBe(0)
      expect(result[0].unitsSold).toBe(0)
      expect(result[0].weekSales).toBe(0)
      expect(result[0].trend).toBe('stable')
      expect(result[0].promoterCount).toBe(0)
      expect(result[0].activePromoters).toBe(0)
    })
  })

  // ─── getCrossStoreAnomalies ───────────────────────────────────

  describe('getCrossStoreAnomalies', () => {
    const venues = [
      { id: 'v1', name: 'Store A', latitude: null, longitude: null },
      { id: 'v2', name: 'Store B', latitude: 19.4326, longitude: -99.1332 },
    ]

    it('should detect no-checkins, pending deposits, and low stock in bulk', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.venue.findMany.mockResolvedValue(venues)

      // checkInsByVenue: v1 has 0 check-ins (not in result), v2 has 3
      prismaMock.timeEntry.groupBy.mockResolvedValue([{ venueId: 'v2', _count: 3 }])

      // pendingDepositsByVenue: v1 has 8 pending
      prismaMock.cashDeposit.groupBy.mockResolvedValue([{ venueId: 'v1', _count: 8 }])

      // allAlertConfigs: v1 has one config with minStock=10
      prismaMock.stockAlertConfig.findMany.mockResolvedValue([
        { venueId: 'v1', categoryId: 'cat-1', minimumStock: 10, category: { name: 'Chips' } },
      ])

      // stockLevels: v1:cat-1 has 5 available (below minimum of 10)
      prismaMock.serializedItem.groupBy.mockResolvedValue([{ venueId: 'v1', categoryId: 'cat-1', _count: 5 }])

      // GPS entries: v2 has one entry far away
      prismaMock.timeEntry.findMany.mockResolvedValue([
        {
          id: 'te-1',
          venueId: 'v2',
          clockInLatitude: 20.5, // far from venue
          clockInLongitude: -100.5,
          staff: { firstName: 'Pedro', lastName: 'Garcia' },
        },
      ])

      const result = await organizationDashboardService.getCrossStoreAnomalies(orgId)

      // v1 should have: NO_CHECKINS + PENDING_DEPOSITS + LOW_STOCK
      const v1Anomalies = result.filter(a => a.storeId === 'v1')
      expect(v1Anomalies.some(a => a.type === 'NO_CHECKINS')).toBe(true)
      expect(v1Anomalies.some(a => a.type === 'PENDING_DEPOSITS')).toBe(true)
      expect(v1Anomalies.some(a => a.type === 'LOW_STOCK')).toBe(true)

      // v2 should have: GPS_VIOLATION
      const v2Anomalies = result.filter(a => a.storeId === 'v2')
      expect(v2Anomalies.some(a => a.type === 'GPS_VIOLATION')).toBe(true)

      // Should be sorted by severity (CRITICAL first)
      const severities = result.map(a => a.severity)
      const criticalIdx = severities.indexOf('CRITICAL')
      const warningIdx = severities.indexOf('WARNING')
      if (criticalIdx !== -1 && warningIdx !== -1) {
        expect(criticalIdx).toBeLessThan(warningIdx)
      }
    })

    it('should return empty array when no anomalies exist', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.venue.findMany.mockResolvedValue([{ id: 'v1', name: 'Good Store', latitude: null, longitude: null }])

      // All check-ins present, no pending deposits, no stock alerts
      prismaMock.timeEntry.groupBy.mockResolvedValue([{ venueId: 'v1', _count: 5 }])
      prismaMock.cashDeposit.groupBy.mockResolvedValue([]) // no pending deposits
      prismaMock.stockAlertConfig.findMany.mockResolvedValue([]) // no alert configs
      prismaMock.serializedItem.groupBy.mockResolvedValue([])
      prismaMock.timeEntry.findMany.mockResolvedValue([]) // no GPS entries (no lat/lng)

      const result = await organizationDashboardService.getCrossStoreAnomalies(orgId)

      expect(result).toEqual([])
    })
  })

  // ─── getOnlineStaff ───────────────────────────────────────────

  describe('getOnlineStaff', () => {
    it('should return online staff with bulk venue counts', async () => {
      prismaMock.venue.findMany.mockResolvedValue([
        { id: 'v1', name: 'Store A' },
        { id: 'v2', name: 'Store B' },
      ])

      // Active time entries (clocked in, not out)
      prismaMock.timeEntry.findMany.mockResolvedValue([
        {
          staffId: 's1',
          venueId: 'v1',
          clockInTime: new Date('2026-02-13T09:00:00Z'),
          jobRole: 'CASHIER',
          staff: { id: 's1', firstName: 'Juan', lastName: 'Perez', venues: [{ venueId: 'v1' }] },
          venue: { id: 'v1', name: 'Store A' },
        },
        {
          staffId: 's2',
          venueId: 'v1',
          clockInTime: new Date('2026-02-13T09:30:00Z'),
          jobRole: 'WAITER',
          staff: { id: 's2', firstName: 'Ana', lastName: 'Lopez', venues: [{ venueId: 'v1' }] },
          venue: { id: 'v1', name: 'Store A' },
        },
        {
          staffId: 's3',
          venueId: 'v2',
          clockInTime: new Date('2026-02-13T10:00:00Z'),
          jobRole: null,
          staff: { id: 's3', firstName: 'Pedro', lastName: 'Garcia', venues: [{ venueId: 'v2' }] },
          venue: { id: 'v2', name: 'Store B' },
        },
      ])

      // Total staff count across all venues
      prismaMock.staff.count.mockResolvedValue(8)

      // Bulk staff counts per venue (groupBy)
      prismaMock.staffVenue.groupBy.mockResolvedValue([
        { venueId: 'v1', _count: 5 },
        { venueId: 'v2', _count: 3 },
      ])

      const result = await organizationDashboardService.getOnlineStaff(orgId)

      expect(result.onlineCount).toBe(3)
      expect(result.totalCount).toBe(8)
      expect(result.percentageOnline).toBe(38) // Math.round(3/8 * 100)

      // Online staff list
      expect(result.onlineStaff).toHaveLength(3)
      expect(result.onlineStaff[0].staffName).toBe('Juan Perez')
      expect(result.onlineStaff[2].role).toBe('Staff') // null jobRole defaults to 'Staff'

      // By venue breakdown
      expect(result.byVenue).toHaveLength(2)
      const storeA = result.byVenue.find(v => v.venueId === 'v1')!
      expect(storeA.onlineCount).toBe(2)
      expect(storeA.totalCount).toBe(5)

      const storeB = result.byVenue.find(v => v.venueId === 'v2')!
      expect(storeB.onlineCount).toBe(1)
      expect(storeB.totalCount).toBe(3)
    })

    it('should return zeros when no venues exist', async () => {
      prismaMock.venue.findMany.mockResolvedValue([])

      const result = await organizationDashboardService.getOnlineStaff(orgId)

      expect(result.onlineCount).toBe(0)
      expect(result.totalCount).toBe(0)
      expect(result.percentageOnline).toBe(0)
      expect(result.byVenue).toEqual([])
      expect(result.onlineStaff).toEqual([])
    })
  })

  // ─── Org TPV Defaults ──────────────────────────────────────

  describe('getOrgTpvDefaults', () => {
    it('should return null when no org config exists', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)

      const result = await organizationDashboardService.getOrgTpvDefaults(orgId)

      expect(result).toBeNull()
      expect(prismaMock.organizationAttendanceConfig.findUnique).toHaveBeenCalledWith({
        where: { organizationId: orgId },
        select: { settings: true },
      })
    })

    it('should return settings JSON when org config exists', async () => {
      const mockSettings = { showTipScreen: false, requirePinLogin: true }
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
        settings: mockSettings,
      } as any)

      const result = await organizationDashboardService.getOrgTpvDefaults(orgId)

      expect(result).toEqual(mockSettings)
    })

    it('should return null when config exists but settings is null', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
        settings: null,
      } as any)

      const result = await organizationDashboardService.getOrgTpvDefaults(orgId)

      expect(result).toBeNull()
    })
  })

  describe('upsertOrgTpvDefaults', () => {
    it('should save settings JSON and sync individual columns', async () => {
      // No existing config
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)
      // No terminals to push to
      prismaMock.terminal.findMany.mockResolvedValue([])

      const settings = {
        showTipScreen: false,
        attendanceTracking: true,
        enableCashPayments: false,
      }

      const result = await organizationDashboardService.upsertOrgTpvDefaults(orgId, settings)

      // Should upsert with merged settings
      expect(prismaMock.organizationAttendanceConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId },
          create: expect.objectContaining({
            organizationId: orgId,
            settings: expect.objectContaining({
              showTipScreen: false,
              attendanceTracking: true,
              enableCashPayments: false,
              // attendanceTracking syncs to requireClockInPhoto + requireClockInToLogin
              requireClockInPhoto: true,
              requireClockInToLogin: true,
            }),
            // Individual columns synced
            attendanceTracking: true,
            enableCashPayments: false,
          }),
        }),
      )

      expect(result.terminalsUpdated).toBe(0)
    })

    it('should merge with existing settings (not overwrite)', async () => {
      // Existing config has some settings
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
        settings: { showTipScreen: true, showReviewScreen: false, requirePinLogin: true },
      } as any)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)
      prismaMock.terminal.findMany.mockResolvedValue([])

      // Only updating showTipScreen
      await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

      const upsertCall = prismaMock.organizationAttendanceConfig.upsert.mock.calls[0][0]
      const savedSettings = upsertCall.create.settings

      // showTipScreen should be updated
      expect(savedSettings.showTipScreen).toBe(false)
      // showReviewScreen should be preserved from existing
      expect(savedSettings.showReviewScreen).toBe(false)
      // requirePinLogin should be preserved from existing
      expect(savedSettings.requirePinLogin).toBe(true)
    })

    it('should push settings to ALL terminals in the org', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)

      // 3 terminals across 2 venues
      const terminals = [
        { id: 't1', config: { settings: { showTipScreen: true } } },
        { id: 't2', config: { settings: { showTipScreen: true } } },
        { id: 't3', config: { settings: { showTipScreen: true, kioskDefaultMerchantId: 'merchant-123' } } },
      ]
      prismaMock.terminal.findMany.mockResolvedValue(terminals as any)
      // El primer lote lleva también el upsert de la configuración de la organización (4ª auditoría de Codex, C2).
      prismaMock.$transaction.mockResolvedValue([{}, { count: 1 }, { count: 1 }, { count: 1 }])

      const result = await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

      expect(result.terminalsUpdated).toBe(3)
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)

      // Verify the transaction calls: the org config upsert + the three terminals
      const transactionArg = prismaMock.$transaction.mock.calls[0][0]
      expect(transactionArg).toHaveLength(4)
    })

    it('should preserve kioskDefaultMerchantId per-terminal when pushing', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)

      const terminals = [{ id: 't1', config: { settings: { kioskDefaultMerchantId: 'merchant-abc' } } }]
      prismaMock.terminal.findMany.mockResolvedValue(terminals as any)

      // Mock terminal.updateMany to capture what gets written
      let capturedUpdate: any = null
      prismaMock.terminal.updateMany.mockImplementation((args: any) => {
        capturedUpdate = args
        return Promise.resolve({} as any)
      })
      prismaMock.$transaction.mockImplementation(async (updates: any) => {
        // Execute each update to capture the calls
        for (const u of updates) await u
        return []
      })

      await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

      // kioskDefaultMerchantId should be preserved from the terminal's existing settings
      expect(capturedUpdate.data.config.settings.kioskDefaultMerchantId).toBe('merchant-abc')
      // New org setting should be applied
      expect(capturedUpdate.data.config.settings.showTipScreen).toBe(false)
    })

    it('should batch terminals in groups of 50', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)

      // Create 120 terminals
      const terminals = Array.from({ length: 120 }, (_, i) => ({
        id: `t${i}`,
        config: { settings: {} },
      }))
      prismaMock.terminal.findMany.mockResolvedValue(terminals as any)
      prismaMock.$transaction.mockResolvedValue([])

      await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

      // Should be 3 batches: 50 + 50 + 20
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(3)
    })

    it('should sync attendanceTracking → requireClockInPhoto + requireClockInToLogin', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)
      prismaMock.terminal.findMany.mockResolvedValue([])

      await organizationDashboardService.upsertOrgTpvDefaults(orgId, { attendanceTracking: true })

      const upsertCall = prismaMock.organizationAttendanceConfig.upsert.mock.calls[0][0]
      const savedSettings = upsertCall.create.settings

      expect(savedSettings.attendanceTracking).toBe(true)
      expect(savedSettings.requireClockInPhoto).toBe(true)
      expect(savedSettings.requireClockInToLogin).toBe(true)
    })
  })

  describe('getOrgTpvStats', () => {
    it('should return terminal counts per venue', async () => {
      prismaMock.venue.findMany.mockResolvedValue([
        { id: 'v1', name: 'Store A', slug: 'store-a', _count: { terminals: 3 } },
        { id: 'v2', name: 'Store B', slug: 'store-b', _count: { terminals: 1 } },
      ] as any)

      const result = await organizationDashboardService.getOrgTpvStats(orgId)

      expect(result.totalTerminals).toBe(4)
      expect(result.venues).toHaveLength(2)
      expect(result.venues[0]).toEqual({
        id: 'v1',
        name: 'Store A',
        slug: 'store-a',
        terminalCount: 3,
      })
    })

    it('should return zero when org has no venues', async () => {
      prismaMock.venue.findMany.mockResolvedValue([])

      const result = await organizationDashboardService.getOrgTpvStats(orgId)

      expect(result.totalTerminals).toBe(0)
      expect(result.venues).toEqual([])
    })
  })

  // ─── upsertOrgAttendanceConfig (backward compat sync) ──────

  describe('upsertOrgAttendanceConfig — settings JSON sync', () => {
    it('should sync individual columns to settings JSON', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)

      await organizationDashboardService.upsertOrgAttendanceConfig(orgId, {
        attendanceTracking: true,
        enableCashPayments: false,
      })

      const upsertCall = prismaMock.organizationAttendanceConfig.upsert.mock.calls[0][0]

      // Individual columns should be set
      expect(upsertCall.create.attendanceTracking).toBe(true)
      expect(upsertCall.create.enableCashPayments).toBe(false)

      // Settings JSON should also be synced
      expect(upsertCall.create.settings.attendanceTracking).toBe(true)
      expect(upsertCall.create.settings.enableCashPayments).toBe(false)
      // attendanceTracking syncs to requireClockInPhoto/requireClockInToLogin
      expect(upsertCall.create.settings.requireClockInPhoto).toBe(true)
      expect(upsertCall.create.settings.requireClockInToLogin).toBe(true)
    })

    it('should merge with existing settings JSON (not overwrite)', async () => {
      prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
        settings: { showTipScreen: false, enableCashPayments: true },
      } as any)
      prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)

      await organizationDashboardService.upsertOrgAttendanceConfig(orgId, {
        enableBarcodeScanner: false,
      })

      const upsertCall = prismaMock.organizationAttendanceConfig.upsert.mock.calls[0][0]
      const savedSettings = upsertCall.create.settings

      // New field should be added
      expect(savedSettings.enableBarcodeScanner).toBe(false)
      // Existing fields should be preserved
      expect(savedSettings.showTipScreen).toBe(false)
      expect(savedSettings.enableCashPayments).toBe(true)
    })
  })
})

// 🔴 Auditoría de Codex del spec «pantalla del cliente», 3ª ronda (2026-09-16): la cascada de
// defaults escoge las terminales de la organización y luego escribía por `{ id }` a secas. Una
// terminal que se muda a otra organización a media operación recibía los ajustes del dueño anterior.
describe('upsertOrgTpvDefaults — cada terminal se escribe dentro de su organización', () => {
  beforeEach(() => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
    prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)
    prismaMock.terminal.findMany.mockResolvedValue([
      { id: 't1', config: { settings: {} }, configOverrides: null },
      { id: 't2', config: { settings: {} }, configOverrides: null },
    ] as any)
    prismaMock.terminal.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.$transaction.mockImplementation(((ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(prismaMock))) as any)
  })

  it('acota cada escritura por la organización que escogió las terminales', async () => {
    await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

    expect(prismaMock.terminal.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 't1', venue: { organizationId: orgId } } }),
    )
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('la configuración de la organización viaja en la misma transacción que el primer lote', async () => {
    const upsertOp = Promise.resolve({})
    prismaMock.organizationAttendanceConfig.upsert.mockReturnValue(upsertOp as any)

    await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction.mock.calls[0][0]).toContain(upsertOp)
  })

  it('una terminal que pasó a otra organización se omite y no cuenta como actualizada', async () => {
    prismaMock.terminal.updateMany.mockResolvedValueOnce({ count: 1 } as any).mockResolvedValueOnce({ count: 0 } as any)

    const result = await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

    expect(result.terminalsUpdated).toBe(1)
  })

  // 🔴 Tarjeta na86c206 (Codex r2, 18-nov-2026): las terminales se escriben en el MISMO orden que toman los demás (por id:
  // guardar los ajustes de un negocio, copiar el diseño, la limpieza de demos). En el orden en que las devolviera la base,
  // con dos terminales cada uno podía quedarse con una y esperar la otra (`deadlock detected`, y el lote falla).
  it('🔴 lee las terminales ordenadas por id, para escribirlas en el orden de los demás', async () => {
    await organizationDashboardService.upsertOrgTpvDefaults(orgId, { showTipScreen: false })

    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { id: 'asc' } }))
  })
})

// 🔴 17-oct: el asiento ORG_TPV_DEFAULTS_UPDATED salía sin autor, sin organización y sin sucursal — ninguna
// pantalla de auditoría lo mostraba (la de la org filtra por `organizationId`, la de la tienda por `venueId`), y
// sólo decía QUÉ llaves llegaron (el panel manda las 35 siempre), no cuáles cambiaron.
describe('upsertOrgTpvDefaults — la bitácora dice quién, dónde y qué cambió', () => {
  const { logAction } = jest.requireMock('@/services/dashboard/activity-log.service') as { logAction: jest.Mock }

  beforeEach(() => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
      settings: { enableCardPayments: true, showTipScreen: true, requireAvoqadoServerForCardPayment: true },
    } as any)
    prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({} as any)
    prismaMock.terminal.findMany.mockResolvedValue([
      { id: 't1', config: { settings: {} }, configOverrides: null },
      { id: 't2', config: { settings: {} }, configOverrides: null },
    ] as any)
    prismaMock.terminal.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.$transaction.mockImplementation(((ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(prismaMock))) as any)
  })

  const AJUSTES = { enableCardPayments: false, showTipScreen: true, requireAvoqadoServerForCardPayment: false }

  it('desde la sucursal: autor, org, sucursal, la org como entidad, sólo lo que cambió y cuántas terminales', async () => {
    await organizationDashboardService.upsertOrgTpvDefaults(orgId, AJUSTES, 'staff-dueno', 'venue-a')

    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith({
      staffId: 'staff-dueno',
      organizationId: orgId,
      venueId: 'venue-a',
      action: 'ORG_TPV_DEFAULTS_UPDATED',
      entity: 'Organization',
      entityId: orgId,
      data: {
        changes: {
          enableCardPayments: { from: true, to: false },
          requireAvoqadoServerForCardPayment: { from: true, to: false },
        },
        terminalsUpdated: 2,
      },
    })
  })

  it('desde la org: sin sucursal (la bitácora de la org la encuentra por organizationId)', async () => {
    await organizationDashboardService.upsertOrgTpvDefaults(orgId, AJUSTES, 'staff-dueno')

    const asiento = logAction.mock.calls[0][0]
    expect(asiento).toMatchObject({ staffId: 'staff-dueno', organizationId: orgId, entity: 'Organization', entityId: orgId })
    expect(asiento.venueId).toBeUndefined()
  })

  it('se escribe DESPUÉS de las transacciones, sin esperarla (no puede deshacer ni frenar el guardado)', async () => {
    logAction.mockReturnValueOnce(new Promise(() => {})) // una bitácora que nunca contesta
    const resultado = await organizationDashboardService.upsertOrgTpvDefaults(orgId, AJUSTES, 'staff-dueno', 'venue-a')

    expect(resultado.terminalsUpdated).toBe(2)
    expect(prismaMock.$transaction.mock.invocationCallOrder[0]).toBeLessThan(logAction.mock.invocationCallOrder[0])
  })
})

// Ronda 2 (17-oct): la config de checador de la org — su bitácora tampoco tenía autor, org ni sucursal (en prod los 7
// asientos ORG_ATTENDANCE_CONFIG_UPDATED salen así), y la puerta de la org le pasaba el cuerpo CRUDO al upsert.
describe('upsertOrgAttendanceConfig / deleteOrgAttendanceConfig — bitácora y campos', () => {
  const { logAction } = jest.requireMock('@/services/dashboard/activity-log.service') as { logAction: jest.Mock }

  beforeEach(() => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
      settings: { enableCardPayments: true },
      attendanceTracking: false,
      enableCardPayments: true,
      expectedCheckInTime: '09:00',
    } as any)
    prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({ id: 'cfg-1' } as any)
  })

  it('el asiento lleva autor, org, sucursal y sólo lo que cambió (de → a)', async () => {
    await organizationDashboardService.upsertOrgAttendanceConfig(
      orgId,
      { attendanceTracking: true, enableCardPayments: true, expectedCheckInTime: '10:00' },
      'staff-dueno',
      'venue-a',
    )

    expect(logAction).toHaveBeenCalledWith({
      staffId: 'staff-dueno',
      organizationId: orgId,
      venueId: 'venue-a',
      action: 'ORG_ATTENDANCE_CONFIG_UPDATED',
      entity: 'OrganizationAttendanceConfig',
      entityId: 'cfg-1',
      data: {
        changes: {
          attendanceTracking: { from: false, to: true },
          expectedCheckInTime: { from: '09:00', to: '10:00' },
          // Ronda 3: también lo que el servidor derivó y guardó en `settings` (las terminales lo leen de ahí).
          requireClockInPhoto: { from: null, to: true },
          requireClockInToLogin: { from: null, to: true },
        },
      },
    })
  })

  it('🔴 un campo que no es de la config (organizationId, id, settings) no llega al upsert: no se escribe la config de OTRA org', async () => {
    await organizationDashboardService.upsertOrgAttendanceConfig(
      orgId,
      { attendanceTracking: true, organizationId: 'org-ajena', id: 'cfg-ajena', settings: { enableCardPayments: false } } as any,
      'staff-dueno',
    )

    const { create, update } = prismaMock.organizationAttendanceConfig.upsert.mock.calls[0][0] as any
    expect(create.organizationId).toBe(orgId)
    expect(create.id).toBeUndefined()
    expect(update.organizationId).toBeUndefined()
    expect(update.id).toBeUndefined()
    expect(update.attendanceTracking).toBe(true)
    // `settings` sólo lo arma el servicio a partir de los campos conocidos: el cuerpo no lo pisa.
    expect(update.settings.enableCardPayments).toBe(true)
  })

  it('borrar deja asiento con autor, org y sucursal', async () => {
    prismaMock.$transaction.mockResolvedValueOnce([{ count: 1 }, { count: 2 }] as any)

    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, 'staff-dueno', 'venue-a')

    expect(logAction).toHaveBeenCalledWith({
      staffId: 'staff-dueno',
      organizationId: orgId,
      venueId: 'venue-a',
      action: 'ORG_ATTENDANCE_CONFIG_DELETED',
      entity: 'OrganizationAttendanceConfig',
      entityId: orgId,
      data: { deleted: 1, sucursalesRestablecidas: 2 },
    })
  })

  it('borrar lo que no existe no deja asiento (no-op)', async () => {
    prismaMock.$transaction.mockResolvedValueOnce([{ count: 0 }, { count: 0 }] as any)

    await organizationDashboardService.deleteOrgAttendanceConfig(orgId, 'staff-dueno')

    expect(logAction).not.toHaveBeenCalled()
  })
})

// Ronda 3 (Codex, 17-oct): (1) si la config ya quedó guardada y la propagación falla a medias, el asiento se escribía
// NUNCA (sólo al final); (2) el detalle se armaba con el cuerpo recibido, no con lo que de verdad quedó guardado
// (`attendanceTracking` arrastra a `requireClockInPhoto` y `requireClockInToLogin`).
describe('ajustes de la org — nunca un cambio guardado sin asiento, y el asiento dice lo guardado', () => {
  const { logAction } = jest.requireMock('@/services/dashboard/activity-log.service') as { logAction: jest.Mock }
  const asientos = (action: string) => logAction.mock.calls.map(([p]) => p).filter(p => p?.action === action)

  beforeEach(() => {
    logAction.mockReset()
    prismaMock.organizationAttendanceConfig.upsert.mockResolvedValue({ id: 'cfg-1' } as any)
  })

  it('🔴 TPV con 51 terminales: el primer lote se confirma y el segundo falla → asiento con lo guardado y propagación incompleta', async () => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({ settings: { enableCardPayments: true } } as any)
    prismaMock.terminal.findMany.mockResolvedValue(
      Array.from({ length: 51 }, (_, i) => ({ id: `t${i}`, config: { settings: {} }, configOverrides: null })) as any,
    )
    prismaMock.$transaction
      .mockResolvedValueOnce([{}, ...Array.from({ length: 50 }, () => ({ count: 1 }))] as any)
      .mockRejectedValueOnce(new Error('se cayó el lote 2'))

    await expect(organizationDashboardService.upsertOrgTpvDefaults(orgId, { enableCardPayments: false }, 'staff-dueno')).rejects.toThrow(
      'se cayó el lote 2',
    )

    expect(asientos('ORG_TPV_DEFAULTS_UPDATED')).toEqual([
      expect.objectContaining({
        staffId: 'staff-dueno',
        organizationId: orgId,
        data: {
          changes: { enableCardPayments: { from: true, to: false } },
          terminalsUpdated: 50,
          propagacionIncompleta: true,
        },
      }),
    ])
  })

  it('regresión: si el PRIMER lote falla no se guardó nada (va en la misma transacción) y no hay asiento', async () => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
    prismaMock.terminal.findMany.mockResolvedValue([{ id: 't1', config: { settings: {} }, configOverrides: null }] as any)
    prismaMock.$transaction.mockRejectedValueOnce(new Error('se cayó el lote 1'))

    await expect(organizationDashboardService.upsertOrgTpvDefaults(orgId, { enableCardPayments: false }, 'staff-dueno')).rejects.toThrow()

    expect(asientos('ORG_TPV_DEFAULTS_UPDATED')).toEqual([])
  })

  it('🔴 checador: se guarda trackPromoterLocation y falla la propagación a VenueSettings → asiento con propagación incompleta', async () => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({ trackPromoterLocation: false, settings: {} } as any)
    prismaMock.venue.findMany.mockResolvedValue([{ id: 'v1' }, { id: 'v2' }] as any)
    prismaMock.venueSettings.updateMany.mockRejectedValueOnce(new Error('se cayó la propagación'))

    await expect(
      organizationDashboardService.upsertOrgAttendanceConfig(orgId, { trackPromoterLocation: true }, 'staff-dueno', 'venue-a'),
    ).rejects.toThrow('se cayó la propagación')

    expect(asientos('ORG_ATTENDANCE_CONFIG_UPDATED')).toEqual([
      expect.objectContaining({
        staffId: 'staff-dueno',
        organizationId: orgId,
        venueId: 'venue-a',
        data: { changes: { trackPromoterLocation: { from: false, to: true } }, propagacionIncompleta: true },
      }),
    ])
  })

  it('🔴 el cuerpo de Codex: el detalle dice los TRES que quedaron en false, no sólo el que se mandó distinto', async () => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
      settings: { attendanceTracking: true, requireClockInPhoto: true, requireClockInToLogin: true },
    } as any)
    prismaMock.terminal.findMany.mockResolvedValue([])

    await organizationDashboardService.upsertOrgTpvDefaults(
      orgId,
      { attendanceTracking: false, requireClockInPhoto: true, requireClockInToLogin: true },
      'staff-dueno',
    )

    expect(asientos('ORG_TPV_DEFAULTS_UPDATED')[0].data.changes).toEqual({
      attendanceTracking: { from: true, to: false },
      requireClockInPhoto: { from: true, to: false },
      requireClockInToLogin: { from: true, to: false },
    })
  })

  it('🔴 las llaves que el servidor deriva salen aunque el cuerpo ni las mencione', async () => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue({
      settings: { attendanceTracking: true, requireClockInPhoto: true, requireClockInToLogin: true },
    } as any)
    prismaMock.terminal.findMany.mockResolvedValue([])

    await organizationDashboardService.upsertOrgTpvDefaults(orgId, { attendanceTracking: false }, 'staff-dueno')

    expect(Object.keys(asientos('ORG_TPV_DEFAULTS_UPDATED')[0].data.changes).sort()).toEqual([
      'attendanceTracking',
      'requireClockInPhoto',
      'requireClockInToLogin',
    ])
  })
})

// hz:ddfcd1d0:D5 · CEDIS fase 0 (S5-S9): el almacén no compite en lo comercial (ranking, metas, promedios, «Sin Check-ins»),
// pero sus avisos de inventario y de asistencia siguen llegando (Codex r1 #8 y #9).
describe('CEDIS fase 0: el tablero de la organización no trata al almacén como tienda sin ventas', () => {
  const ALTO = new Error('alto: sólo se revisa la consulta de sucursales')
  const SIN_CEDIS = { not: 'CEDIS' }

  it('🔴 visión global: la lista y el conteo de tiendas se saltan los almacenes', async () => {
    prismaMock.venue.findMany.mockResolvedValueOnce([])
    prismaMock.venue.count.mockResolvedValueOnce(3)

    const r = await organizationDashboardService.getVisionGlobalSummary(orgId, 'America/Mexico_City', undefined, undefined, 'v1')

    expect(prismaMock.venue.findMany.mock.calls[0][0]!.where).toMatchObject({ organizationId: orgId, operationalRole: SIN_CEDIS })
    expect(prismaMock.venue.count.mock.calls[0][0]!.where).toMatchObject({ organizationId: orgId, operationalRole: SIN_CEDIS })
    // Codex r3 #6: consultar el almacén no borra las 3 tiendas del negocio.
    expect(r.totalStores).toBe(3)
  })

  it('🔴 Codex r3 #4: el selector de sucursales (asistencia, inventario) sí lista el almacén', async () => {
    prismaMock.venue.findMany.mockRejectedValueOnce(ALTO)

    await expect(organizationDashboardService.getStorePerformance(orgId, 100, undefined, undefined, undefined, true)).rejects.toBe(ALTO)

    expect(prismaMock.venue.findMany.mock.calls[0][0]!.where).not.toHaveProperty('operationalRole')
  })

  it.each([
    ['getRevenueVsTarget', (v?: string) => organizationDashboardService.getRevenueVsTarget(orgId, v)],
    ['getVolumeVsTarget', (v?: string) => organizationDashboardService.getVolumeVsTarget(orgId, v)],
  ])('🔴 Codex r3 #6 · %s: consultar el almacén no le pone la meta de la organización; una tienda la conserva', async (_n, llamar) => {
    const metas = jest.spyOn(organizationDashboardService, 'getOrCreateWeeklyGoals').mockResolvedValue({
      find: () => ({ salesTarget: 1000, volumeTarget: 5 }),
    } as any)
    try {
      prismaMock.order.aggregate.mockResolvedValue({ _sum: { total: 0 } } as any)
      prismaMock.order.count.mockResolvedValue(0)

      prismaMock.venue.findMany.mockResolvedValueOnce([]) // el almacén no sale de la consulta comercial
      expect((await llamar('cedis')).weekTotal.target).toBe(0)

      prismaMock.venue.findMany.mockResolvedValueOnce([{ id: 'v1' }] as any)
      expect((await llamar('v1')).weekTotal.target).toBeGreaterThan(0)
    } finally {
      metas.mockRestore()
    }
  })

  it.each([
    ['getStorePerformance', () => organizationDashboardService.getStorePerformance(orgId, 10)],
    ['getRevenueVsTarget', () => organizationDashboardService.getRevenueVsTarget(orgId)],
    ['getVolumeVsTarget', () => organizationDashboardService.getVolumeVsTarget(orgId)],
  ])('🔴 %s pide las sucursales sin los almacenes', async (_nombre, llamar) => {
    prismaMock.venue.findMany.mockRejectedValueOnce(ALTO)

    await expect(llamar()).rejects.toBe(ALTO)

    expect(prismaMock.venue.findMany.mock.calls[0][0]!.where).toMatchObject({ organizationId: orgId, operationalRole: SIN_CEDIS })
  })

  it('🔴 tablero del gerente: sus tiendas, sin los almacenes', async () => {
    prismaMock.staff.findFirst.mockResolvedValueOnce({ id: 'gerente', firstName: 'G', lastName: 'G', email: 'g@x.mx', phone: null } as any)
    prismaMock.staffVenue.findMany.mockRejectedValueOnce(ALTO)

    await expect(organizationDashboardService.getManagerDashboard(orgId, 'gerente')).rejects.toBe(ALTO)

    expect(prismaMock.staffVenue.findMany.mock.calls[0][0]!.where).toMatchObject({
      venue: { organizationId: orgId, operationalRole: SIN_CEDIS },
    })
  })

  it('🔴 anomalías: el almacén sin checadas no sale «Sin Check-ins», pero su «Stock Bajo» sí; la tienda sigue igual', async () => {
    prismaMock.organizationAttendanceConfig.findUnique.mockResolvedValue(null)
    prismaMock.venue.findMany.mockResolvedValue([
      { id: 'cedis', name: 'Almacén', latitude: null, longitude: null, operationalRole: 'CEDIS' },
      { id: 'v1', name: 'Store A', latitude: null, longitude: null, operationalRole: 'STORE' },
    ] as any)
    prismaMock.timeEntry.groupBy.mockResolvedValue([]) // nadie checó hoy
    prismaMock.cashDeposit.groupBy.mockResolvedValue([])
    prismaMock.stockAlertConfig.findMany.mockResolvedValue([
      { venueId: 'cedis', categoryId: 'cat-1', minimumStock: 10, category: { name: 'Chips' } },
    ] as any)
    prismaMock.serializedItem.groupBy.mockResolvedValue([{ venueId: 'cedis', categoryId: 'cat-1', _count: 5 }] as any)
    prismaMock.timeEntry.findMany.mockResolvedValue([])

    const result = await organizationDashboardService.getCrossStoreAnomalies(orgId)

    expect(result.filter(a => a.storeId === 'cedis').map(a => a.type)).toEqual(['LOW_STOCK'])
    expect(result.filter(a => a.storeId === 'v1').map(a => a.type)).toEqual(['NO_CHECKINS'])
    // El almacén sigue en la consulta: sus avisos de inventario no se pierden.
    const consulta = prismaMock.venue.findMany.mock.calls[0][0]!
    expect(consulta.where).not.toHaveProperty('operationalRole')
    expect(consulta.select).toMatchObject({ operationalRole: true })
  })
})

// hz:ddfcd1d0:D5 · CEDIS fase 0, Codex r2 #7: dos comparativas más que contaban el almacén como tienda sin ventas.
describe('CEDIS fase 0: mapa de calor de ventas y lista de gerentes', () => {
  const ALTO = new Error('alto: sólo se revisa la consulta')

  it('🔴 mapa de calor de VENTAS: sin filas del personal del almacén', async () => {
    prismaMock.venue.findMany.mockResolvedValueOnce([{ id: 'v1' }, { id: 'cedis' }] as any)
    prismaMock.staffVenue.findMany.mockRejectedValueOnce(ALTO)

    await expect(organizationDashboardService.getSalesHeatmap(orgId, '2026-02-01', '2026-02-07', 'OWNER', 'dueno')).rejects.toBe(ALTO)

    expect(prismaMock.staffVenue.findMany.mock.calls[0][0]!.where).toMatchObject({ venue: { operationalRole: { not: 'CEDIS' } } })
  })

  it('mapa de calor de ASISTENCIA: el almacén sigue (sus checadas importan)', async () => {
    prismaMock.venue.findMany.mockResolvedValueOnce([{ id: 'v1' }, { id: 'cedis' }] as any)
    prismaMock.staffVenue.findMany.mockRejectedValueOnce(ALTO)

    await expect(organizationDashboardService.getAttendanceHeatmap(orgId, '2026-02-01', '2026-02-07', 'OWNER', 'dueno')).rejects.toBe(ALTO)

    expect(prismaMock.staffVenue.findMany.mock.calls[0][0]!.where).not.toHaveProperty('venue')
  })

  it('🔴 gerentes: el almacén no cuenta como tienda (ni en «tiendas» ni en «activas»)', async () => {
    prismaMock.staffVenue.findMany.mockResolvedValueOnce([
      {
        staffId: 'g1',
        venueId: 'v1',
        staff: { id: 'g1', firstName: 'Gerente', lastName: 'Uno', email: null },
        venue: { id: 'v1', operationalRole: 'STORE' },
      },
      {
        staffId: 'g1',
        venueId: 'cedis',
        staff: { id: 'g1', firstName: 'Gerente', lastName: 'Uno', email: null },
        venue: { id: 'cedis', operationalRole: 'CEDIS' },
      },
    ] as any)
    prismaMock.order.groupBy.mockResolvedValueOnce([{ venueId: 'v1', _sum: { total: 100 } }] as any)

    const [gerente] = await organizationDashboardService.getOrgManagers(orgId)

    expect(gerente).toMatchObject({ id: 'g1', storeCount: 1, activeStores: 1, todaySales: 100, stores: [{ id: 'v1', todaySales: 100 }] })
    expect(prismaMock.staffVenue.findMany.mock.calls[0][0]!.include.venue.select).toMatchObject({ operationalRole: true })
  })

  it('🔴 gerentes: cada uno trae SUS tiendas con su venta, para no contar dos veces la que comparten (hz:20588f57:D2)', async () => {
    const ficha = (staffId: string, venueId: string) => ({
      staffId,
      venueId,
      staff: { id: staffId, firstName: staffId, lastName: '', email: null },
      venue: { id: venueId, operationalRole: 'STORE' },
    })
    prismaMock.staffVenue.findMany.mockResolvedValueOnce([ficha('g1', 'v1'), ficha('g1', 'v2'), ficha('g2', 'v1')] as any)
    prismaMock.order.groupBy.mockResolvedValueOnce([{ venueId: 'v1', _sum: { total: 100.1 } }] as any)

    const gerentes = await organizationDashboardService.getOrgManagers(orgId)

    expect(gerentes.find(g => g.id === 'g1')!.stores).toEqual([
      { id: 'v1', todaySales: 100.1 },
      { id: 'v2', todaySales: 0 },
    ])
    expect(gerentes.find(g => g.id === 'g2')!.stores).toEqual([{ id: 'v1', todaySales: 100.1 }])
  })
})
