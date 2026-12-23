import { registerTableTools } from '../../../src/mcp/tools/tables'
import type { McpScope } from '../../../src/mcp/scope'

const mockTableFind = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    table: { findMany: (...a: unknown[]) => mockTableFind(...(a as [])) },
    // Propiedad de mesa: tables_status ahora expone enforceTableOwnership.
    venueSettings: { findUnique: jest.fn().mockResolvedValue({ enforceTableOwnership: false }) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('tables_status')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerTableTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => jest.clearAllMocks())

describe('tables_status', () => {
  it('rejects a venue outside the caller scope — no DB read (cross-tenant guard)', async () => {
    await expect(call({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    expect(mockTableFind).not.toHaveBeenCalled()
  })

  it('counts tables by status and attaches the live order to occupied ones', async () => {
    mockTableFind.mockResolvedValueOnce([
      {
        number: '12',
        capacity: 4,
        status: 'OCCUPIED',
        area: { name: 'Terraza' },
        orders: [{ id: 'order-1001' }],
        currentOrder: {
          orderNumber: 'A-1001',
          total: 480,
          paidAmount: 0,
          remainingBalance: 480,
          paymentStatus: 'PENDING',
          createdAt: new Date('2026-06-06T18:00:00Z'),
        },
      },
      { number: '13', capacity: 2, status: 'AVAILABLE', area: { name: 'Terraza' }, orders: [], currentOrder: null },
      { number: '14', capacity: 6, status: 'CLEANING', area: null, orders: [], currentOrder: null },
    ])
    const out = parse(await call({ venueId: 'v1' }))

    expect(out.total).toBe(3)
    expect(out.byStatus).toEqual({ OCCUPIED: 1, AVAILABLE: 1, CLEANING: 1 })
    expect(out.tables[0]).toMatchObject({
      number: '12',
      area: 'Terraza',
      status: 'OCCUPIED',
      order: { orderNumber: 'A-1001', balance: 480 },
    })
    expect(out.tables[1].order).toBeNull()
    expect(out.tables[2].area).toBeNull()
    // default: active tables, plus an archived one only while it holds a live check (cuentas fuera del plano, 23-oct)
    expect((mockTableFind.mock.calls[0][0] as { where: Record<string, unknown> }).where).toMatchObject({
      venueId: { in: ['v1'] },
      OR: [{ active: true }, { orders: { some: { status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] } } } }],
    })
    expect(out.tables[0].archived).toBeUndefined()
  })

  it('an archived table that still holds a live check is listed and flagged archived', async () => {
    mockTableFind.mockResolvedValueOnce([
      { number: '7', capacity: 4, status: 'OCCUPIED', active: false, area: null, orders: [{ id: 'o-viva' }], currentOrder: null },
    ])
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.byStatus).toEqual({ OCCUPIED: 1 })
    expect(out.tables[0]).toMatchObject({ number: '7', status: 'OCCUPIED', archived: true })
  })

  it('includeInactive keeps listing every table, unfiltered by active', async () => {
    mockTableFind.mockResolvedValueOnce([])
    await call({ venueId: 'v1', includeInactive: true })
    const where = (mockTableFind.mock.calls[0][0] as { where: Record<string, unknown> }).where
    expect(where).not.toHaveProperty('OR')
    expect(where).not.toHaveProperty('active')
  })

  it('reports AVAILABLE when the stored status is a stale OCCUPIED with no live order (phantom-table fix)', async () => {
    mockTableFind.mockResolvedValueOnce([
      // Table.status never got released (e.g. currentOrderId belonged to a since-closed
      // parent of a SPLIT_ORDER) but there is no open check left on it anymore.
      { number: '9', capacity: 4, status: 'OCCUPIED', area: null, orders: [], currentOrder: null },
    ])
    const out = parse(await call({ venueId: 'v1' }))

    expect(out.byStatus).toEqual({ AVAILABLE: 1 })
    expect(out.tables[0]).toMatchObject({ status: 'AVAILABLE', storedStatus: 'OCCUPIED', order: null })
  })

  it('reports OCCUPIED from a live split-order check even without currentOrder set', async () => {
    mockTableFind.mockResolvedValueOnce([
      // The child order from a SPLIT_ORDER never populates Table.currentOrderId, but it
      // is still an open check and must count as occupied.
      { number: '10', capacity: 4, status: 'AVAILABLE', area: null, orders: [{ id: 'split-child-1' }], currentOrder: null },
    ])
    const out = parse(await call({ venueId: 'v1' }))

    expect(out.byStatus).toEqual({ OCCUPIED: 1 })
    expect(out.tables[0]).toMatchObject({ status: 'OCCUPIED', storedStatus: 'AVAILABLE', order: null })
  })

  it('filters by area when provided', async () => {
    mockTableFind.mockResolvedValueOnce([])
    await call({ venueId: 'v1', area: 'barra' })
    const where = (mockTableFind.mock.calls[0][0] as { where: Record<string, unknown> }).where
    expect(where).toMatchObject({ area: { name: { contains: 'barra', mode: 'insensitive' } } })
  })
})

describe('tables_status y las fichas de barra (isTabSlot)', () => {
  it('las fichas no cuentan como mesas; sus cuentas vivas salen como «cuentas sin mesa»', async () => {
    mockTableFind.mockResolvedValueOnce([
      { number: '12', capacity: 4, status: 'AVAILABLE', area: null, orders: [], currentOrder: null, isTabSlot: false },
      {
        number: 'Barra 1',
        capacity: 1,
        status: 'OCCUPIED',
        area: null,
        orders: [{ id: 'o1' }, { id: 'o2' }],
        currentOrder: null,
        isTabSlot: true,
      },
      { number: 'Barra 2', capacity: 1, status: 'AVAILABLE', area: null, orders: [], currentOrder: null, isTabSlot: true },
    ])
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.total).toBe(1)
    expect(out.byStatus).toEqual({ AVAILABLE: 1 })
    expect(out.tables.map((t: { number: string }) => t.number)).toEqual(['12'])
    expect(out.cuentasSinMesa).toBe(2)
  })

  it('con el filtro de área no se manda «cuentasSinMesa» (las fichas no tienen área)', async () => {
    mockTableFind.mockResolvedValueOnce([
      { number: '12', capacity: 4, status: 'AVAILABLE', area: { name: 'Terraza' }, orders: [], currentOrder: null, isTabSlot: false },
    ])
    const out = parse(await call({ venueId: 'v1', area: 'terraza' }))
    expect(out).not.toHaveProperty('cuentasSinMesa')
  })
})
