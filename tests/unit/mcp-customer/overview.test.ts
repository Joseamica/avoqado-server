import { registerOverviewTools } from '../../../src/mcp/tools/overview'
import { dondeHoraRealEntre } from '@/services/shared/horaRealDelAparato'
import type { McpScope } from '../../../src/mcp/scope'

const mockVenueFind = jest.fn()
const mockPaymentAgg = jest.fn()
const mockOrderAgg = jest.fn()
const mockInventoryCount = jest.fn()
const mockShiftCount = jest.fn()
const mockReservationCount = jest.fn()
const mockReservationFirst = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: jest.fn(),
    tienePermiso: jest.fn().mockReturnValue(true),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $queryRawUnsafe: async () => [], // sin encargos
    venue: { findUnique: (...a: unknown[]) => mockVenueFind(...(a as [])) },
    payment: { aggregate: (...a: unknown[]) => mockPaymentAgg(...(a as [])) },
    order: { aggregate: (...a: unknown[]) => mockOrderAgg(...(a as [])) },
    inventory: { count: (...a: unknown[]) => mockInventoryCount(...(a as [])), fields: { minimumStock: 'minimumStock' } },
    shift: { count: (...a: unknown[]) => mockShiftCount(...(a as [])) },
    reservation: {
      count: (...a: unknown[]) => mockReservationCount(...(a as [])),
      findFirst: (...a: unknown[]) => mockReservationFirst(...(a as [])),
    },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('today_overview')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerOverviewTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => jest.clearAllMocks())

describe('today_overview', () => {
  it('rejects a venue outside the caller scope — no DB read (cross-tenant guard)', async () => {
    await expect(call({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    expect(mockPaymentAgg).not.toHaveBeenCalled()
  })

  it('composes today sales, open tabs, low-stock (database count), shifts and reservations into one snapshot', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City', name: 'Centro' })
    mockPaymentAgg.mockResolvedValueOnce({ _sum: { amount: 12500.5, tipAmount: 980 }, _count: { _all: 42 } })
    mockOrderAgg.mockResolvedValueOnce({ _sum: { remainingBalance: 1340 }, _count: { _all: 3 } })
    mockInventoryCount.mockResolvedValueOnce(2)
    mockShiftCount.mockResolvedValueOnce(1)
    mockReservationCount.mockResolvedValueOnce(4)
    mockReservationFirst.mockResolvedValueOnce({
      startsAt: new Date('2026-06-06T20:00:00Z'),
      partySize: 2,
      guestName: 'Ana',
      confirmationCode: 'XYZ9',
    })

    const out = parse(await call({ venueId: 'v1' }))

    expect(out.venue).toBe('Centro')
    expect(out.salesToday).toEqual({ gross: 12500.5, tips: 980, payments: 42 })
    expect(out.openTabs).toEqual({ count: 3, owed: 1340 })
    expect(mockInventoryCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          venueId: { in: ['v1'] },
          minimumStock: { gt: 0 },
          currentStock: { lte: 'minimumStock' },
          // hz:7dc9092c:D13: la fila que conserva un producto que pasó a receta no cuenta (las filas sin método, como siempre).
          product: { OR: [{ inventoryMethod: null }, { inventoryMethod: { not: 'RECIPE' } }] },
        },
      }),
    )
    expect(out.lowStockItems).toBe(2) // only the two at/below minimum
    expect(out.openShifts).toBe(1)
    expect(out.reservationsToday.count).toBe(4)
    expect(out.reservationsToday.next).toMatchObject({ partySize: 2, guest: 'Ana', code: 'XYZ9' })
    // hz:ea4f509b:D2: el folio que se cambió de clase no cuenta ni sale como «la siguiente»; la alumna cuenta una vez.
    expect(mockReservationCount.mock.calls[0][0].where).toMatchObject({ changedToReservationId: null })
    expect(mockReservationFirst.mock.calls[0][0].where).toMatchObject({ changedToReservationId: null })
  })

  it('handles an empty venue (no sales, no tabs, no next reservation) without NaN/null crashes', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City', name: 'Nuevo' })
    mockPaymentAgg.mockResolvedValueOnce({ _sum: { amount: null, tipAmount: null }, _count: { _all: 0 } })
    mockOrderAgg.mockResolvedValueOnce({ _sum: { remainingBalance: null }, _count: { _all: 0 } })
    mockInventoryCount.mockResolvedValueOnce(0)
    mockShiftCount.mockResolvedValueOnce(0)
    mockReservationCount.mockResolvedValueOnce(0)
    mockReservationFirst.mockResolvedValueOnce(null)

    const out = parse(await call({ venueId: 'v1' }))
    expect(out.salesToday).toEqual({ gross: 0, tips: 0, payments: 0 })
    expect(out.openTabs).toEqual({ count: 0, owed: 0 })
    expect(out.lowStockItems).toBe(0)
    expect(out.reservationsToday.next).toBeNull()
  })

  it('🔴 a la 1:30 a. m. del 6 (CDMX): las ventas son del día de negocio del 5; las reservas (conteo y próxima) siguen en el 6 de calendario (hz:117e7d39:D6)', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T07:30:00.000Z'), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
    try {
      mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City', name: 'Centro' })
      mockPaymentAgg.mockResolvedValueOnce({ _sum: { amount: 450, tipAmount: 40 }, _count: { _all: 1 } })
      mockOrderAgg.mockResolvedValueOnce({ _sum: { remainingBalance: 0 }, _count: { _all: 0 } })
      mockInventoryCount.mockResolvedValueOnce(0)
      mockShiftCount.mockResolvedValueOnce(0)
      mockReservationCount.mockResolvedValueOnce(2)
      mockReservationFirst.mockResolvedValueOnce(null)

      const out = parse(await call({ venueId: 'v1' }))

      // Ventas: de las 4:00 a. m. del 5 a las 3:59:59.999 del 6 (el cobro de la 1:30 a. m. del 6 cuenta en el 5).
      expect(mockPaymentAgg.mock.calls[0][0].where).toEqual(
        dondeHoraRealEntre(
          { venueId: { in: ['v1'] }, status: 'COMPLETED', order: expect.anything() },
          new Date('2026-12-05T10:00:00.000Z'),
          new Date('2026-12-06T09:59:59.999Z'),
        ),
      )
      expect(out.diaDeNegocio).toBe('De 4:00 a. m. a 4:00 a. m. del día siguiente')
      // Reservas: el 6 de calendario (las que vienen hoy), de 00:00 a 23:59:59.999 del 6.
      expect(mockReservationCount.mock.calls[0][0].where.startsAt).toEqual({
        gte: new Date('2026-12-06T06:00:00.000Z'),
        lte: new Date('2026-12-07T05:59:59.999Z'),
      })
      expect(mockReservationFirst.mock.calls[0][0].where.startsAt).toEqual({
        gte: new Date('2026-12-06T07:30:00.000Z'),
        lte: new Date('2026-12-07T05:59:59.999Z'),
      })
      expect(out.reservationsToday.count).toBe(2)
    } finally {
      jest.useRealTimers()
    }
  })
})
