import { prismaMock } from '@tests/__helpers__/setup'
import {
  getRevenueTrends,
  getOrganizationOverview,
  getEnhancedOrganizationOverview,
  getVenueBenchmarks,
  getOrganizationVenues,
  getOrganizationTeam,
  updateOrganization,
} from '@/services/organization/organization.service'
import { NotFoundError } from '@/errors/AppError'
import { Prisma } from '@prisma/client'

// Helper: Prisma Decimal mock with .toNumber()
const dec = (value: number) => ({
  toNumber: () => value,
  toString: () => String(value),
})

// Reusable fixtures
const ORG_ID = 'org-1'
const MOCK_ORG = { id: ORG_ID, name: 'Avoqado Corp', email: 'org@test.com', phone: '555-0000' }
const VENUE_A = { id: 'v-a', name: 'Venue A', slug: 'venue-a', logo: null, city: 'CDMX', status: 'ACTIVE' }
const VENUE_B = { id: 'v-b', name: 'Venue B', slug: 'venue-b', logo: 'logo.png', city: 'GDL', status: 'ACTIVE' }
const VENUE_C = { id: 'v-c', name: 'Venue C', slug: 'venue-c', logo: null, city: 'MTY', status: 'ACTIVE' }

const DATE_FILTER = {
  from: new Date('2025-01-01'),
  to: new Date('2025-01-31'),
}

describe('Organization Service', () => {
  // ─── getRevenueTrends ─────────────────────────────────────────

  describe('getRevenueTrends', () => {
    it('should return trend data with revenue + orders for 2 venues', async () => {
      prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID })
      prismaMock.venue.findMany.mockResolvedValue([VENUE_A, VENUE_B])

      // Current revenue by date
      prismaMock.$queryRaw
        .mockResolvedValueOnce([
          { date: '2025-01-15', revenue: 500 },
          { date: '2025-01-16', revenue: 700 },
        ])
        // Current orders by date
        .mockResolvedValueOnce([
          { date: '2025-01-15', count: BigInt(5) },
          { date: '2025-01-16', count: BigInt(8) },
        ])
        // Previous revenue by date
        .mockResolvedValueOnce([{ date: '2024-12-15', revenue: 400 }])
        // Previous orders by date
        .mockResolvedValueOnce([{ date: '2024-12-15', count: BigInt(4) }])

      const result = await getRevenueTrends(ORG_ID, DATE_FILTER)

      // Current period
      // 30 días (1 al 30 de enero en México): los dos con ventas y el resto en $0.
      expect(result.currentPeriod.dataPoints).toHaveLength(30)
      expect(result.currentPeriod.dataPoints.find(p => p.date === '2025-01-15')).toEqual({ date: '2025-01-15', revenue: 500, orders: 5 })
      expect(result.currentPeriod.totals.revenue).toBe(1200)
      expect(result.currentPeriod.totals.orders).toBe(13)

      // Previous period
      expect(result.previousPeriod.dataPoints.filter(p => p.revenue > 0).map(p => p.date)).toEqual(['2024-12-15'])
      expect(result.previousPeriod.totals.revenue).toBe(400)

      // Comparison
      expect(result.comparison.revenueChange).toBeGreaterThan(0)
      expect(result.comparison.ordersChange).toBeGreaterThan(0)
    })

    it('should early-return with empty structure when organization has 0 venues', async () => {
      prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID })
      prismaMock.venue.findMany.mockResolvedValue([])

      const result = await getRevenueTrends(ORG_ID, DATE_FILTER)

      expect(result.currentPeriod.dataPoints).toEqual([])
      expect(result.currentPeriod.totals).toEqual({ revenue: 0, orders: 0 })
      expect(result.previousPeriod.dataPoints).toEqual([])
      expect(result.comparison).toEqual({ revenueChange: 0, ordersChange: 0 })

      // $queryRaw should NOT have been called (early return)
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError when organization does not exist', async () => {
      prismaMock.organization.findUnique.mockResolvedValue(null)

      await expect(getRevenueTrends('nonexistent')).rejects.toThrow(NotFoundError)
    })

    // hz:0fa69c17:D11 — un día sin ventas es un punto en $0, no un hueco que la gráfica salta.
    describe('días sin ventas', () => {
      const conVentas = (cobros: Array<{ date: string; revenue: number }>) => {
        prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID })
        prismaMock.venue.findMany.mockResolvedValue([{ id: 'v-a', timezone: 'America/Mexico_City' }])
        prismaMock.$queryRaw.mockResolvedValueOnce(cobros).mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      }
      const serie = async (timeRange: '7d' | 'all') => (await getRevenueTrends(ORG_ID, { timeRange })).currentPeriod
      afterEach(() => jest.useRealTimers())

      it('rellena en $0 los días del periodo sin ventas, sin mover los totales', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-08T18:00:00Z')) // mediodía del 8 en México
        conVentas([
          { date: '2026-03-03', revenue: 100 },
          { date: '2026-03-06', revenue: 50 },
        ])

        const periodo = await serie('7d')

        expect(periodo.dataPoints.map(p => [p.date, p.revenue])).toEqual([
          ['2026-03-02', 0],
          ['2026-03-03', 100],
          ['2026-03-04', 0],
          ['2026-03-05', 0],
          ['2026-03-06', 50],
          ['2026-03-07', 0],
          ['2026-03-08', 0],
        ])
        expect(periodo.totals).toEqual({ revenue: 150, orders: 0 })
      })

      it('no pinta en $0 el día en que el periodo empieza a media tarde: lo vendido antes no entra y no fue cero', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-08T22:00:00Z'))
        conVentas([{ date: '2026-03-04', revenue: 100 }])

        expect((await serie('7d')).dataPoints[0].date).toBe('2026-03-02')
      })

      it('si ese primer día a medias sí tiene ventas dentro del periodo, sale', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-08T22:00:00Z'))
        conVentas([{ date: '2026-03-01', revenue: 30 }])

        expect((await serie('7d')).dataPoints[0]).toEqual({ date: '2026-03-01', revenue: 30, orders: 0 })
      })

      it('de noche en México no pinta «mañana» en $0', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-09T02:00:00Z')) // 8 p. m. del 8 en México
        conVentas([{ date: '2026-03-07', revenue: 100 }])

        const fechas = (await serie('7d')).dataPoints.map(p => p.date)

        expect(fechas.slice(-2)).toEqual(['2026-03-07', '2026-03-08'])
      })

      it('una venta de esa noche (ya «mañana» en UTC) sigue saliendo', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-09T02:00:00Z'))
        conVentas([{ date: '2026-03-09', revenue: 20 }])

        const puntos = (await serie('7d')).dataPoints

        expect(puntos[puntos.length - 1]).toEqual({ date: '2026-03-09', revenue: 20, orders: 0 })
      })

      it('«Todo» empieza en la primera venta, no en 2020', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-08T18:00:00Z'))
        conVentas([{ date: '2026-03-05', revenue: 100 }])

        const fechas = (await serie('all')).dataPoints.map(p => p.date)

        expect(fechas).toEqual(['2026-03-05', '2026-03-06', '2026-03-07', '2026-03-08'])
      })

      it('una sucursal con la zona horaria mal escrita no tumba la gráfica de toda la organización', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-03-08T18:00:00Z'))
        conVentas([{ date: '2026-03-07', revenue: 100 }])
        prismaMock.venue.findMany.mockResolvedValue([{ id: 'v-a', timezone: 'America/Mexico City' }])

        const fechas = (await serie('7d')).dataPoints.map(p => p.date)

        expect(fechas.slice(-2)).toEqual(['2026-03-07', '2026-03-08'])
      })

      it('sin ninguna venta la serie sigue vacía (la gráfica dice que no hay datos)', async () => {
        conVentas([])

        expect((await serie('7d')).dataPoints).toEqual([])
      })
    })

    it('should handle BigInt count values from $queryRaw without error', async () => {
      prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID })
      prismaMock.venue.findMany.mockResolvedValue([VENUE_A])

      prismaMock.$queryRaw
        .mockResolvedValueOnce([{ date: '2025-01-10', revenue: 999 }])
        .mockResolvedValueOnce([{ date: '2025-01-10', count: BigInt(42) }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])

      const result = await getRevenueTrends(ORG_ID, DATE_FILTER)

      const dia = result.currentPeriod.dataPoints.find(p => p.date === '2025-01-10')
      expect(dia?.orders).toBe(42)
      expect(typeof dia?.orders).toBe('number')
    })
  })

  // ─── getOrganizationOverview ──────────────────────────────────

  describe('getOrganizationOverview', () => {
    it('should return overview with aggregated metrics for 3 venues', async () => {
      prismaMock.organization.findUnique.mockResolvedValue(MOCK_ORG)
      prismaMock.venue.findMany.mockResolvedValue([VENUE_A, VENUE_B, VENUE_C])

      // Global aggregates
      prismaMock.payment.aggregate.mockResolvedValue({
        _sum: { amount: dec(10000) },
        _count: 50,
      })
      prismaMock.order.aggregate.mockResolvedValue({ _count: 120 })
      prismaMock.staff.count.mockResolvedValue(15)

      // Per-venue groupBy
      prismaMock.payment.groupBy.mockResolvedValue([
        { venueId: 'v-a', _sum: { amount: dec(5000) }, _count: 25 },
        { venueId: 'v-b', _sum: { amount: dec(3000) }, _count: 15 },
        { venueId: 'v-c', _sum: { amount: dec(2000) }, _count: 10 },
      ])
      prismaMock.order.groupBy.mockResolvedValue([
        { venueId: 'v-a', _count: 60 },
        { venueId: 'v-b', _count: 40 },
        { venueId: 'v-c', _count: 20 },
      ])
      prismaMock.staffVenue.groupBy.mockResolvedValue([
        { venueId: 'v-a', _count: 5 },
        { venueId: 'v-b', _count: 6 },
        { venueId: 'v-c', _count: 4 },
      ])

      const result = await getOrganizationOverview(ORG_ID, DATE_FILTER)

      expect(result.totalRevenue).toBe(10000)
      expect(result.totalOrders).toBe(120)
      expect(result.totalPayments).toBe(50)
      expect(result.totalStaff).toBe(15)
      expect(result.venueCount).toBe(3)
      expect(result.venues).toHaveLength(3)

      const venueA = result.venues.find(v => v.id === 'v-a')!
      expect(venueA.revenue).toBe(5000)
      expect(venueA.orderCount).toBe(60)
      expect(venueA.paymentCount).toBe(25)
      expect(venueA.staffCount).toBe(5)
    })

    it('should throw NotFoundError when organization does not exist', async () => {
      prismaMock.organization.findUnique.mockResolvedValue(null)

      await expect(getOrganizationOverview('nonexistent')).rejects.toThrow(NotFoundError)
    })

    it('should default venue metrics to 0 when venue has no data in groupBy results', async () => {
      prismaMock.organization.findUnique.mockResolvedValue(MOCK_ORG)
      prismaMock.venue.findMany.mockResolvedValue([VENUE_A])

      prismaMock.payment.aggregate.mockResolvedValue({
        _sum: { amount: null },
        _count: 0,
      })
      prismaMock.order.aggregate.mockResolvedValue({ _count: 0 })
      prismaMock.staff.count.mockResolvedValue(0)

      // Empty groupBy results - venue not present in any group
      prismaMock.payment.groupBy.mockResolvedValue([])
      prismaMock.order.groupBy.mockResolvedValue([])
      prismaMock.staffVenue.groupBy.mockResolvedValue([])

      const result = await getOrganizationOverview(ORG_ID, DATE_FILTER)

      expect(result.totalRevenue).toBe(0)
      const venueA = result.venues.find(v => v.id === 'v-a')!
      expect(venueA.revenue).toBe(0)
      expect(venueA.orderCount).toBe(0)
      expect(venueA.paymentCount).toBe(0)
      expect(venueA.staffCount).toBe(0)
    })
  })

  // ─── getOrganizationVenues ────────────────────────────────────

  describe('getOrganizationVenues', () => {
    const venueRow = (id: string, name: string) => ({
      id,
      name,
      slug: name.toLowerCase().replace(/\s/g, '-'),
      logo: null,
      address: '123 Main St',
      city: 'CDMX',
      state: 'CDMX',
      status: 'ACTIVE',
      createdAt: new Date('2024-06-01'),
    })

    it('should return venues with correct metrics and growth', async () => {
      prismaMock.venue.findMany.mockResolvedValue([venueRow('v-1', 'Cafe Norte'), venueRow('v-2', 'Cafe Sur')])

      prismaMock.payment.groupBy
        // Current period
        .mockResolvedValueOnce([
          { venueId: 'v-1', _sum: { amount: dec(1500) }, _count: 30 },
          { venueId: 'v-2', _sum: { amount: dec(800) }, _count: 20 },
        ])
        // Previous period
        .mockResolvedValueOnce([
          { venueId: 'v-1', _sum: { amount: dec(1000) } },
          { venueId: 'v-2', _sum: { amount: dec(800) } },
        ])

      prismaMock.order.groupBy.mockResolvedValue([
        { venueId: 'v-1', _count: 45 },
        { venueId: 'v-2', _count: 25 },
      ])
      prismaMock.staffVenue.groupBy.mockResolvedValue([
        { venueId: 'v-1', _count: 5 },
        { venueId: 'v-2', _count: 3 },
      ])

      const result = await getOrganizationVenues(ORG_ID, DATE_FILTER)

      expect(result).toHaveLength(2)
      const v1 = result.find(v => v.id === 'v-1')!
      expect(v1.metrics.revenue).toBe(1500)
      expect(v1.metrics.orderCount).toBe(45)
      expect(v1.metrics.staffCount).toBe(5)

      // Growth: (1500-1000)/1000 * 100 = 50%
      expect(v1.metrics.growth).toBe(50)

      // Venue B: no growth (800 → 800) = 0%
      const v2 = result.find(v => v.id === 'v-2')!
      expect(v2.metrics.growth).toBe(0)
    })

    it('CEDIS (Codex r3 #5, hz:ddfcd1d0:D5): la lista conserva el almacén para navegar y trae su rol para que «Visión Global» no lo cuente', async () => {
      prismaMock.venue.findMany.mockResolvedValue([
        { ...venueRow('v-1', 'Cafe Norte'), operationalRole: 'STORE', salesEnabled: true },
        { ...venueRow('v-2', 'Almacen'), operationalRole: 'CEDIS', salesEnabled: false },
      ])
      prismaMock.payment.groupBy.mockResolvedValueOnce([]).mockResolvedValueOnce([])
      prismaMock.order.groupBy.mockResolvedValue([])
      prismaMock.staffVenue.groupBy.mockResolvedValue([])

      const result = await getOrganizationVenues(ORG_ID, DATE_FILTER)

      expect(prismaMock.venue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ operationalRole: true, salesEnabled: true }) }),
      )
      expect(result.map(v => [v.id, v.operationalRole, v.salesEnabled])).toEqual([
        ['v-1', 'STORE', true],
        ['v-2', 'CEDIS', false],
      ])
    })

    it('should calculate 50% growth for 100→150 revenue', async () => {
      prismaMock.venue.findMany.mockResolvedValue([venueRow('v-1', 'Test')])

      prismaMock.payment.groupBy
        .mockResolvedValueOnce([{ venueId: 'v-1', _sum: { amount: dec(150) }, _count: 5 }])
        .mockResolvedValueOnce([{ venueId: 'v-1', _sum: { amount: dec(100) } }])
      prismaMock.order.groupBy.mockResolvedValue([{ venueId: 'v-1', _count: 10 }])
      prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: 'v-1', _count: 2 }])

      const result = await getOrganizationVenues(ORG_ID, DATE_FILTER)

      // (150-100)/100 * 100 = 50
      expect(result[0].metrics.growth).toBe(50)
    })

    it('should return 100% growth when previous revenue is 0 but current > 0', async () => {
      prismaMock.venue.findMany.mockResolvedValue([venueRow('v-1', 'New Venue')])

      prismaMock.payment.groupBy
        .mockResolvedValueOnce([{ venueId: 'v-1', _sum: { amount: dec(500) }, _count: 10 }])
        .mockResolvedValueOnce([]) // No previous period data
      prismaMock.order.groupBy.mockResolvedValue([{ venueId: 'v-1', _count: 15 }])
      prismaMock.staffVenue.groupBy.mockResolvedValue([{ venueId: 'v-1', _count: 3 }])

      const result = await getOrganizationVenues(ORG_ID, DATE_FILTER)

      expect(result[0].metrics.growth).toBe(100)
    })
  })

  // ─── getVenueBenchmarks ───────────────────────────────────────

  describe('getVenueBenchmarks', () => {
    it('should return averages, benchmarks, and rankings for 3 venues', async () => {
      prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID })
      prismaMock.venue.findMany.mockResolvedValue([
        { id: 'v-a', name: 'Venue A', slug: 'venue-a', logo: null },
        { id: 'v-b', name: 'Venue B', slug: 'venue-b', logo: null },
        { id: 'v-c', name: 'Venue C', slug: 'venue-c', logo: null },
      ])

      prismaMock.payment.groupBy.mockResolvedValue([
        { venueId: 'v-a', _sum: { amount: dec(3000) }, _count: 30 },
        { venueId: 'v-b', _sum: { amount: dec(2000) }, _count: 20 },
        { venueId: 'v-c', _sum: { amount: dec(1000) }, _count: 10 },
      ])
      prismaMock.order.groupBy.mockResolvedValue([
        { venueId: 'v-a', _count: 60 },
        { venueId: 'v-b', _count: 40 },
        { venueId: 'v-c', _count: 20 },
      ])

      const result = await getVenueBenchmarks(ORG_ID, DATE_FILTER)

      // Averages: revenue = (3000+2000+1000)/3 = 2000
      expect(result.averages.revenue).toBe(2000)
      // Averages: orders = (60+40+20)/3 = 40
      expect(result.averages.orders).toBeCloseTo(40, 0)

      expect(result.venues).toHaveLength(3)

      // Venue A is ranked #1 by revenue (highest)
      const venueA = result.venues.find(v => v.id === 'v-a')!
      expect(venueA.rank.byRevenue).toBe(1)
      // Venue A is above average: (3000-2000)/2000 * 100 = 50%
      expect(venueA.benchmarks.revenueVsAverage).toBe(50)

      // Venue C is ranked #3 by revenue (lowest)
      const venueC = result.venues.find(v => v.id === 'v-c')!
      expect(venueC.rank.byRevenue).toBe(3)
      // Venue C is below average: (1000-2000)/2000 * 100 = -50%
      expect(venueC.benchmarks.revenueVsAverage).toBe(-50)
    })
  })

  // ─── getOrganizationTeam ──────────────────────────────────────
  // Regression: soft-deleted ex-collaborators (StaffOrganization.isActive=false)
  // kept appearing in the org "Usuarios" list because the query matched any org
  // membership regardless of isActive. See Asana 1215884464715725.

  describe('getOrganizationTeam', () => {
    const MEMBER = {
      id: 'staff-1',
      firstName: 'Active',
      lastName: 'Member',
      email: 'active@test.com',
      phone: '555-1111',
      employeeCode: 'PT-001',
      createdAt: new Date('2025-01-01'),
      venues: [{ venueId: 'v-a', role: 'CASHIER', venue: { name: 'Venue A', slug: 'venue-a' } }],
    }

    it('only queries CURRENT members (StaffOrganization.isActive = true)', async () => {
      prismaMock.staff.findMany.mockResolvedValue([MEMBER])

      await getOrganizationTeam(ORG_ID)

      // The active-membership filter is the fix: without `isActive: true`, removed
      // users (isActive=false) leak back into the team list.
      expect(prismaMock.staff.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizations: { some: { organizationId: ORG_ID, isActive: true } } },
        }),
      )
    })

    it('🔴 sólo trae las sucursales de ESTA organización (no las de otra donde la persona también trabaja)', async () => {
      prismaMock.staff.findMany.mockResolvedValue([MEMBER])

      await getOrganizationTeam(ORG_ID)

      expect(prismaMock.staff.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            venues: expect.objectContaining({ where: { venue: { organizationId: ORG_ID } } }),
          }),
        }),
      )
    })

    it('maps members with their venues', async () => {
      prismaMock.staff.findMany.mockResolvedValue([MEMBER])

      const result = await getOrganizationTeam(ORG_ID)

      expect(result).toHaveLength(1)
      expect(result[0]).toMatchObject({
        id: 'staff-1',
        firstName: 'Active',
        lastName: 'Member',
        employeeCode: 'PT-001',
        venues: [{ venueId: 'v-a', venueName: 'Venue A', venueSlug: 'venue-a', role: 'CASHIER' }],
      })
    })
  })
})

// 🔴 Ronda 3 (Codex, 17-oct): `updateOrganization` le pasaba a Prisma lo que llegara. La lista blanca vive también aquí,
// para que ningún llamador nuevo pueda volver a mandar escrituras anidadas (`attendanceConfig.delete`, `venues.deleteMany`…).
describe('updateOrganization — sólo escalares de la lista blanca, y asiento con autor', () => {
  const { logAction } = jest.requireMock('@/services/dashboard/activity-log.service') as { logAction: jest.Mock }
  const ANTES = {
    id: ORG_ID,
    name: 'Avoqado Corp',
    email: 'org@test.com',
    phone: '555-0000',
    taxId: null,
    billingEmail: null,
    billingAddress: null,
  }

  beforeEach(() => {
    prismaMock.organization.findUnique.mockResolvedValue(ANTES as any)
    prismaMock.organization.update.mockImplementation((({ data }: any) => Promise.resolve({ ...ANTES, ...data })) as any)
  })

  it('🔴 lo que no es un campo editable no llega a Prisma, aunque el llamador lo mande', async () => {
    await updateOrganization(
      ORG_ID,
      { name: 'Nueva', attendanceConfig: { delete: true }, venues: { deleteMany: {} } } as any,
      'staff-dueno',
    )

    expect(prismaMock.organization.update).toHaveBeenCalledWith({ where: { id: ORG_ID }, data: { name: 'Nueva' } })
  })

  it('vaciar la dirección de facturación (null) le llega a Prisma como DbNull, y el asiento dice de → null', async () => {
    prismaMock.organization.findUnique.mockResolvedValue({ ...ANTES, billingAddress: { calle: 'Reforma 1' } } as any)

    await updateOrganization(ORG_ID, { billingAddress: null }, 'staff-dueno')

    expect(prismaMock.organization.update).toHaveBeenCalledWith({ where: { id: ORG_ID }, data: { billingAddress: Prisma.DbNull } })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ data: { changes: { billingAddress: { from: { calle: 'Reforma 1' }, to: null } } } }),
    )
  })

  it('sin cambios reales no deja asiento (no-op)', async () => {
    await updateOrganization(ORG_ID, { name: 'Avoqado Corp', phone: '555-0000' }, 'staff-dueno')

    expect(logAction).not.toHaveBeenCalled()
  })
})

// hz:ddfcd1d0:D5 · CEDIS fase 0 (S2-S4): el almacén no compite en lo comercial. Se salta por su marca de almacén
// (`operationalRole = CEDIS`), no por «ventas apagadas» (Codex r1 #1).
describe('CEDIS fase 0: los reportes que comparan ventas no cuentan el almacén', () => {
  const ALTO = new Error('alto: sólo se revisa la consulta de sucursales')

  it.each([
    ['getOrganizationOverview', () => getOrganizationOverview(ORG_ID, DATE_FILTER)],
    ['getEnhancedOrganizationOverview', () => getEnhancedOrganizationOverview(ORG_ID, DATE_FILTER)],
    ['getVenueBenchmarks', () => getVenueBenchmarks(ORG_ID, DATE_FILTER)],
  ])('🔴 %s pide las sucursales sin los almacenes', async (_nombre, llamar) => {
    prismaMock.organization.findUnique.mockResolvedValue(MOCK_ORG)
    prismaMock.venue.findMany.mockRejectedValueOnce(ALTO)

    await expect(llamar()).rejects.toBe(ALTO)

    expect(prismaMock.venue.findMany.mock.calls[0][0]!.where).toEqual({
      organizationId: ORG_ID,
      operationalRole: { not: 'CEDIS' },
    })
  })

  it('«Sucursales» (getOrganizationVenues) sigue trayendo el almacén: ahí el DUEÑO navega a él', async () => {
    prismaMock.venue.findMany.mockRejectedValueOnce(ALTO)

    await expect(getOrganizationVenues(ORG_ID, DATE_FILTER)).rejects.toBe(ALTO)

    expect(prismaMock.venue.findMany.mock.calls[0][0]!.where).not.toHaveProperty('operationalRole')
  })
})

describe('getOrganizationStats — módulos prendidos en alguna sucursal VIVA de la org (hz:f65dda20:D4)', () => {
  // Un catálogo chico en memoria: cada doble contesta según su `where`, con la regla de `isModuleEnabled` por tienda.
  type Mod = { id: string; code: string; active: boolean; scope: string }
  let modulos: Mod[]
  let deLaOrg: string[] // moduleId prendidos en OrganizationModule
  let asignaciones: Array<{ venueId: string; moduleId: string; enabled: boolean }>
  let tiendas: Array<{ id: string; active: boolean }>

  beforeEach(() => {
    modulos = [
      { id: 'm-si', code: 'SERIALIZED_INVENTORY', active: true, scope: 'BOTH' },
      { id: 'm-wl', code: 'WHITE_LABEL_DASHBOARD', active: true, scope: 'BOTH' },
      { id: 'm-viejo', code: 'MODULO_RETIRADO', active: false, scope: 'BOTH' },
    ]
    deLaOrg = []
    asignaciones = []
    tiendas = [
      { id: 'v1', active: true },
      { id: 'v2', active: true },
      { id: 'v-cerrada', active: false },
    ]
    prismaMock.staff.count.mockResolvedValue(5)
    prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID, name: 'Avoqado Corp' })
    prismaMock.module.findMany.mockImplementation((async ({ where }: any) =>
      modulos
        .filter(m => (where.active === undefined || m.active === where.active) && where.scope.in.includes(m.scope))
        .filter(m =>
          where.venueModules
            ? asignaciones.some(a => a.moduleId === m.id && a.enabled && tiendas.find(t => t.id === a.venueId)?.active)
            : deLaOrg.includes(m.id),
        )
        .map(m => ({ id: m.id, code: m.code }))) as any)
    prismaMock.venue.count.mockImplementation((async ({ where }: any) => {
      if (!where.venueModules) return tiendas.length
      const sinAsignacion = (t: { id: string }) =>
        !asignaciones.some(a => a.venueId === t.id && a.moduleId === where.venueModules.none.moduleId)
      return tiendas.filter(t => t.active === where.active && sinAsignacion(t)).length
    }) as any)
  })

  const codigos = async () => {
    const { getOrganizationStats } = await import('@/services/organization/organization.service')
    return (await getOrganizationStats(ORG_ID)).moduleCodes
  }

  it('prendido en una sucursal viva aunque la persona no tenga ficha ahí', async () => {
    asignaciones = [{ venueId: 'v2', moduleId: 'm-si', enabled: true }]
    expect(await codigos()).toEqual(['SERIALIZED_INVENTORY'])
  })
  it('heredado de la organización por una sucursal sin asignación propia', async () => {
    deLaOrg = ['m-wl']
    asignaciones = [{ venueId: 'v1', moduleId: 'm-wl', enabled: false }]
    expect(await codigos()).toEqual(['WHITE_LABEL_DASHBOARD'])
  })
  it('🔴 heredado de la org pero apagado tienda por tienda en todas las vivas: no cuenta (Codex r8 #7)', async () => {
    deLaOrg = ['m-wl']
    asignaciones = [
      { venueId: 'v1', moduleId: 'm-wl', enabled: false },
      { venueId: 'v2', moduleId: 'm-wl', enabled: false },
    ]
    expect(await codigos()).toEqual([])
  })
  it('🔴 prendido sólo en una sucursal cerrada: no cuenta (Codex r7 #7)', async () => {
    asignaciones = [{ venueId: 'v-cerrada', moduleId: 'm-si', enabled: true }]
    expect(await codigos()).toEqual([])
  })
  it('🔴 un módulo apagado en el catálogo no cuenta (Codex r8 #7)', async () => {
    deLaOrg = ['m-viejo']
    asignaciones = [{ venueId: 'v1', moduleId: 'm-viejo', enabled: true }]
    expect(await codigos()).toEqual([])
  })
})
