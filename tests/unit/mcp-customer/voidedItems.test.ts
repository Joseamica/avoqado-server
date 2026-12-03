/**
 * `voided_items` (MCP de clientes): las cuentas ABIERTAS en el periodo con al menos un producto anulado (hz:e9a77248:A).
 * El WHERE sale de `buildOrdersWhereClause(…, { withVoids: true })`, el mismo que el listado del DASHBOARD; aquí se prueba el
 * contrato de la herramienta: alcance por sucursal y permiso, fechas del negocio, paginación estable y el tope por cuenta.
 */
import { registerVoidedItemsTools } from '../../../src/mcp/tools/voidedItems'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import type { McpScope } from '../../../src/mcp/scope'

const mockVenueFind = jest.fn()
const mockCount = jest.fn()
const mockFindMany = jest.fn()
const mockBuildWhere = jest.fn()
const mockHasPermission = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return v ? { venueId: { in: [v] } } : { venueId: { in: ['v1', 'v2'] } }
    },
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (...a: unknown[]) => mockHasPermission(...(a as [])),
  getUserAccess: jest.fn(),
  createAccessCache: jest.fn(() => ({})),
}))
jest.mock('@/services/dashboard/order.dashboard.service', () => ({
  buildOrdersWhereClause: (...a: unknown[]) => mockBuildWhere(...(a as [])),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: (...a: unknown[]) => mockVenueFind(...(a as [])) },
    order: {
      count: (...a: unknown[]) => mockCount(...(a as [])),
      findMany: (...a: unknown[]) => mockFindMany(...(a as [])),
    },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1', 'v2'],
  perVenueAccess: new Map([
    ['v1', { role: 'OWNER' }],
    ['v2', { role: 'OWNER' }],
  ]),
} as unknown as McpScope
const call = (args: Record<string, unknown>) => handlers.get('voided_items')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const anulacion = (n: number, metadata: unknown = { itemNames: [`Producto ${n}`] }) => ({
  reason: `Motivo ${n}`,
  metadata,
  createdAt: new Date(Date.UTC(2026, 11, 1, 18, n)), // 12:0n hora de México
  performedBy: { firstName: 'Ana', lastName: 'Pérez' },
})

beforeAll(() => {
  registerVoidedItemsTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.resetAllMocks()
  mockHasPermission.mockReturnValue(true)
  mockBuildWhere.mockImplementation((venueId: string, filters: unknown) => ({ venueId, filtros: filters }))
})

describe('voided_items', () => {
  it('rechaza una sucursal fuera del alcance — sin leer la base (aislamiento entre negocios)', async () => {
    await expect(call({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    expect(mockCount).not.toHaveBeenCalled()
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it('sin permiso orders:read en ninguna sucursal: vacío y sin leer la base', async () => {
    mockHasPermission.mockReturnValue(false)
    const out = parse(await call({}))
    expect(out).toMatchObject({ cuentas: 0, ordenes: [] })
    expect(mockCount).not.toHaveBeenCalled()
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it('lista con nombres, motivo, quién y hora del negocio, y los campos de paginación', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(31)
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'o9',
        orderNumber: 'ORD-9',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-01T17:30:00Z'),
        venue: { name: 'Centro' },
        _count: { actions: 2 },
        actions: [anulacion(2, { itemNames: ['Taco', 'Refresco'], itemCount: 2, voidAmount: 80 }), anulacion(1)],
      },
    ])

    const out = parse(await call({ venueId: 'v1', fromDate: '2026-11-30', toDate: '2026-12-01', page: 2 }))

    // El WHERE lo arma la función compartida con el DASHBOARD, con el día del negocio (no el del servidor).
    expect(mockBuildWhere).toHaveBeenCalledWith('v1', {
      withVoids: true,
      startDate: '2026-11-30T06:00:00.000Z',
      endDate: '2026-12-02T05:59:59.999Z',
    })
    const args = mockFindMany.mock.calls[0][0]
    expect(args.where).toEqual({ venueId: { in: ['v1'] }, filtros: expect.objectContaining({ withVoids: true }) })
    expect(mockCount).toHaveBeenCalledWith({ where: args.where }) // el total cuenta lo mismo que la lista

    // Página 2 de 25, con desempate único (si no, una cuenta se pierde o se repite entre páginas).
    expect(args.skip).toBe(25)
    expect(args.take).toBe(25)
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    // Anulaciones acotadas por cuenta y en la misma consulta (sin N+1).
    expect(args.select.actions.take).toBe(20)
    expect(args.select.actions.where).toEqual({ actionType: 'VOID' })
    expect(args.select.actions.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])

    expect(out).toMatchObject({
      cuentas: 31,
      pagina: 2,
      porPagina: 25,
      periodo: { desde: '2026-11-30', hasta: '2026-12-01' },
      zonaHoraria: 'America/Mexico_City',
    })
    expect(out.ordenes).toEqual([
      {
        numero: 'ORD-9',
        estado: 'COMPLETED',
        sucursal: 'Centro',
        hora: '2026-12-01 11:30',
        anulaciones: [
          { productos: ['Taco', 'Refresco'], motivo: 'Motivo 2', quien: 'Ana Pérez', hora: '2026-12-01 12:02' },
          { productos: ['Producto 1'], motivo: 'Motivo 1', quien: 'Ana Pérez', hora: '2026-12-01 12:01' },
        ],
      },
    ])
  })

  it('periodo vacío: cuentas 0 y lista vacía (no es un error)', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(0)
    mockFindMany.mockResolvedValueOnce([])
    const out = parse(await call({ venueId: 'v1', fromDate: '2026-12-01', toDate: '2026-12-01' }))
    expect(out).toMatchObject({ cuentas: 0, pagina: 1, porPagina: 25, ordenes: [], periodo: { desde: '2026-12-01', hasta: '2026-12-01' } })
    expect(mockFindMany.mock.calls[0][0].skip).toBe(0)
  })

  it('con más de 20 anulaciones en una cuenta muestra 20 y dice cuántas faltan (masAnulaciones)', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(2)
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'o1',
        orderNumber: 'ORD-1',
        status: 'PENDING',
        createdAt: new Date('2026-12-01T17:30:00Z'),
        venue: { name: 'Centro' },
        _count: { actions: 27 },
        actions: Array.from({ length: 20 }, (_, i) => anulacion(i)),
      },
      {
        id: 'o2',
        orderNumber: 'ORD-2',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-01T16:30:00Z'),
        venue: { name: 'Centro' },
        _count: { actions: 1 },
        actions: [anulacion(1)],
      },
    ])
    const out = parse(await call({ venueId: 'v1', fromDate: '2026-12-01', toDate: '2026-12-01' }))
    expect(out.ordenes[0].anulaciones).toHaveLength(20)
    expect(out.ordenes[0].masAnulaciones).toBe(7)
    expect(out.ordenes[1]).not.toHaveProperty('masAnulaciones')
  })

  it('una anulación vieja sin nombres guardados sale con productos [] y sin autor no truena', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(1)
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'o1',
        orderNumber: 'ORD-1',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-01T17:30:00Z'),
        venue: { name: 'Centro' },
        _count: { actions: 2 },
        actions: [
          { ...anulacion(1, null), reason: null, performedBy: null },
          anulacion(2, { itemNames: ['', 'Café'] }), // un nombre vacío no es producto
        ],
      },
    ])
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.ordenes[0].anulaciones[0]).toMatchObject({ productos: [], motivo: null, quien: null })
    expect(out.ordenes[0].anulaciones[1].productos).toEqual(['Café'])
  })

  it('sin fechas usa los últimos 7 días del negocio, y sin sucursal lee todas las que puede leer', async () => {
    jest.useFakeTimers({
      now: new Date('2026-12-02T18:00:00Z'),
      doNotFake: [
        'nextTick',
        'queueMicrotask',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
      ],
    })
    try {
      mockCount.mockResolvedValueOnce(0)
      mockFindMany.mockResolvedValueOnce([])
      const out = parse(await call({}))
      expect(out.periodo).toEqual({ desde: '2026-11-25', hasta: '2026-12-02' })
      expect(mockVenueFind).not.toHaveBeenCalled() // varias sucursales: zona por defecto, como search_orders
      expect(mockFindMany.mock.calls[0][0].where.venueId).toEqual({ in: ['v1', 'v2'] })
    } finally {
      jest.useRealTimers()
    }
  })

  it('es de sólo lectura en el catálogo', () => {
    expect(TOOL_EFFECTS.voided_items).toBe('read')
  })
})
