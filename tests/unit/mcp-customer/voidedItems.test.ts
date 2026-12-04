/**
 * `voided_items` (MCP de clientes): las cuentas ABIERTAS en el periodo con al menos un producto anulado (hz:e9a77248:A).
 * El WHERE sale de `buildOrdersWhereClause(…, { withVoids: true })`, el mismo que el listado del DASHBOARD; aquí se prueba el
 * contrato de la herramienta: alcance por sucursal y permiso, fechas del negocio, paginación estable y el tope por cuenta
 * (20 en la lista; 100 al pedir una cuenta por su número, que es como se sigue una cuenta con `masAnulaciones`).
 */
import { z } from 'zod'
import { registerVoidedItemsTools } from '../../../src/mcp/tools/voidedItems'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import type { McpScope } from '../../../src/mcp/scope'

const mockVenueFind = jest.fn()
const mockVenueFindMany = jest.fn()
const mockCount = jest.fn()
const mockFindMany = jest.fn()
const mockGroupBy = jest.fn()
const mockBuildWhere = jest.fn()
const mockHasPermission = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: (scope: unknown) => ({
    venueFilter: (v?: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return v ? { venueId: { in: [v] } } : { venueId: { in: ['v1', 'v2'] } }
    },
    // El permiso es el de verdad (con `hasPermission` simulado abajo): una sola sucursal sin `orders:read` se rechaza.
    requirePermission: (...a: unknown[]) =>
      (jest.requireActual('@/mcp/guard') as typeof import('@/mcp/guard'))
        .createGuard(scope as never)
        .requirePermission(...(a as [string, string])),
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
    venue: {
      findUnique: (...a: unknown[]) => mockVenueFind(...(a as [])),
      findMany: (...a: unknown[]) => mockVenueFindMany(...(a as [])),
    },
    order: {
      count: (...a: unknown[]) => mockCount(...(a as [])),
      findMany: (...a: unknown[]) => mockFindMany(...(a as [])),
    },
    orderAction: { groupBy: (...a: unknown[]) => mockGroupBy(...(a as [])) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const schemas = new Map<string, z.ZodRawShape>()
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
  registerVoidedItemsTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        schemas.set(a[0] as string, a[2] as z.ZodRawShape)
      },
    } as never,
    scope,
  )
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
        actions: [anulacion(2, { itemNames: ['Taco', 'Refresco'], itemCount: 2, voidAmount: 80 }), anulacion(1)],
      },
    ])
    mockGroupBy.mockResolvedValueOnce([{ orderId: 'o9', _count: 2 }])

    const out = parse(await call({ venueId: 'v1', fromDate: '2026-11-30', toDate: '2026-12-01', page: 2 }))

    // El WHERE lo arma la función compartida con el DASHBOARD, y el periodo es el DÍA DE NEGOCIO del negocio (4:00 a 3:59:59.999,
    // no el del servidor ni la medianoche): hz:117e7d39:D6.
    expect(mockBuildWhere).toHaveBeenCalledWith('v1', { withVoids: true })
    const args = mockFindMany.mock.calls[0][0]
    expect(args.where).toEqual({
      venueId: { in: ['v1'] },
      filtros: expect.objectContaining({ withVoids: true }),
      createdAt: { gte: new Date('2026-11-30T10:00:00.000Z'), lte: new Date('2026-12-02T09:59:59.999Z') },
    })
    expect(mockCount).toHaveBeenCalledWith({ where: args.where }) // el total cuenta lo mismo que la lista

    // Página 2 de 25, con desempate único (si no, una cuenta se pierde o se repite entre páginas).
    expect(args.skip).toBe(25)
    expect(args.take).toBe(25)
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    // Anulaciones acotadas por cuenta y en la misma consulta (sin N+1).
    expect(args.select.actions.take).toBe(20)
    expect(args.select.actions.where).toEqual({ actionType: 'VOID' })
    expect(args.select.actions.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    // El total de anulaciones sale de UN groupBy por cuenta de la página (no del `_count` relacional dentro del findMany).
    expect(args.select).not.toHaveProperty('_count')
    expect(mockGroupBy).toHaveBeenCalledTimes(1)
    expect(mockGroupBy).toHaveBeenCalledWith({ by: ['orderId'], where: { orderId: { in: ['o9'] }, actionType: 'VOID' }, _count: true })

    expect(out).toMatchObject({
      cuentas: 31,
      pagina: 2,
      porPagina: 25,
      periodo: { desde: '2026-11-30', hasta: '2026-12-01' },
      zonaHoraria: 'America/Mexico_City',
    })
    expect(out.ordenes).toEqual([
      {
        id: 'o9',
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
    expect(mockGroupBy).not.toHaveBeenCalled() // sin cuentas en la página no hay nada que contar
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
        actions: Array.from({ length: 20 }, (_, i) => anulacion(i)),
      },
      {
        id: 'o2',
        orderNumber: 'ORD-2',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-01T16:30:00Z'),
        venue: { name: 'Centro' },
        actions: [anulacion(1)],
      },
    ])
    mockGroupBy.mockResolvedValueOnce([
      { orderId: 'o1', _count: 27 },
      { orderId: 'o2', _count: 1 },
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
        actions: [
          { ...anulacion(1, null), reason: null, performedBy: null },
          anulacion(2, { itemNames: ['', 'Café'] }), // un nombre vacío no es producto
        ],
      },
    ])
    mockGroupBy.mockResolvedValueOnce([{ orderId: 'o1', _count: 2 }])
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
      mockVenueFindMany.mockResolvedValueOnce([
        { id: 'v1', timezone: 'America/Mexico_City' },
        { id: 'v2', timezone: 'America/Mexico_City' },
      ])
      mockCount.mockResolvedValueOnce(0)
      mockFindMany.mockResolvedValueOnce([])
      const out = parse(await call({}))
      expect(out.periodo).toEqual({ desde: '2026-11-25', hasta: '2026-12-02' })
      expect(mockVenueFind).not.toHaveBeenCalled() // varias sucursales: una sola lectura de todas, no una por sucursal
      expect(mockFindMany.mock.calls[0][0].where.venueId).toEqual({ in: ['v1', 'v2'] })
    } finally {
      jest.useRealTimers()
    }
  })

  it('varias sucursales en zonas distintas: un rango por sucursal, con el día de negocio de CADA una (hallazgo #4)', async () => {
    mockVenueFindMany.mockResolvedValueOnce([
      { id: 'v1', timezone: 'America/Mexico_City' }, // UTC-6
      { id: 'v2', timezone: 'America/Tijuana' }, // UTC-8 en diciembre
    ])
    mockCount.mockResolvedValueOnce(0)
    mockFindMany.mockResolvedValueOnce([])
    const out = parse(await call({ fromDate: '2026-12-05', toDate: '2026-12-05' }))
    // Con zonas distintas no hay UNA zona que presumir: cada hora ya sale en la zona de su sucursal (revisión de la Task 3).
    expect(out.zonaHoraria).toBeNull()
    expect(mockVenueFind).not.toHaveBeenCalled()
    expect(mockVenueFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['v1', 'v2'] } }, take: 2 }))
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.venueId).toEqual({ in: ['v1', 'v2'] })
    expect(where).not.toHaveProperty('createdAt')
    expect(where.OR).toEqual([
      { venueId: { in: ['v1'] }, createdAt: { gte: new Date('2026-12-05T10:00:00.000Z'), lte: new Date('2026-12-06T09:59:59.999Z') } },
      { venueId: { in: ['v2'] }, createdAt: { gte: new Date('2026-12-05T12:00:00.000Z'), lte: new Date('2026-12-06T11:59:59.999Z') } },
    ])
    expect(mockCount).toHaveBeenCalledWith({ where }) // el total cuenta lo mismo que la lista
  })

  it('varias sucursales de la MISMA zona comparten un solo rango, con la zona del negocio y no la de siempre', async () => {
    mockVenueFindMany.mockResolvedValueOnce([
      { id: 'v1', timezone: 'America/Tijuana' },
      { id: 'v2', timezone: 'America/Tijuana' },
    ])
    mockCount.mockResolvedValueOnce(0)
    mockFindMany.mockResolvedValueOnce([])
    const out = parse(await call({ fromDate: '2026-12-05', toDate: '2026-12-05' }))
    const where = mockFindMany.mock.calls[0][0].where
    expect(where.createdAt).toEqual({ gte: new Date('2026-12-05T12:00:00.000Z'), lte: new Date('2026-12-06T11:59:59.999Z') })
    expect(where).not.toHaveProperty('OR')
    expect(out).toMatchObject({ zonaHoraria: 'America/Tijuana', periodo: { desde: '2026-12-05', hasta: '2026-12-05' } })
  })

  it('una cuenta de la 1:30 a. m. del 6 cae en el rango del día 5 de negocio, y su hora sale en la zona de SU sucursal', async () => {
    mockVenueFindMany.mockResolvedValueOnce([
      { id: 'v1', timezone: 'America/Mexico_City' },
      { id: 'v2', timezone: 'America/Tijuana' },
    ])
    mockCount.mockResolvedValueOnce(1)
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'o1',
        venueId: 'v2',
        orderNumber: 'ORD-1',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-06T09:30:00Z'), // 1:30 a. m. del 6 en Tijuana
        venue: { name: 'Playa' },
        actions: [{ ...anulacion(1), createdAt: new Date('2026-12-06T09:45:00Z') }],
      },
    ])
    mockGroupBy.mockResolvedValueOnce([{ orderId: 'o1', _count: 1 }])
    const out = parse(await call({ fromDate: '2026-12-05', toDate: '2026-12-05' }))
    const rangoDeTijuana = mockFindMany.mock.calls[0][0].where.OR[1].createdAt
    const c = new Date('2026-12-06T09:30:00Z')
    expect(c >= rangoDeTijuana.gte && c <= rangoDeTijuana.lte).toBe(true)
    expect(out.ordenes[0].hora).toBe('2026-12-06 01:30')
    expect(out.ordenes[0].anulaciones[0].hora).toBe('2026-12-06 01:45')
  })

  it('una sola sucursal sin orders:read se rechaza — sin leer la base', async () => {
    mockHasPermission.mockReturnValue(false)
    await expect(call({ venueId: 'v1' })).rejects.toThrow('Missing permission orders:read for venue v1')
    expect(mockVenueFind).not.toHaveBeenCalled()
    expect(mockCount).not.toHaveBeenCalled()
    expect(mockFindMany).not.toHaveBeenCalled()
    expect(mockGroupBy).not.toHaveBeenCalled()
  })

  it('`page` tiene tope (400 páginas = 10,000 cuentas): saltar millones de filas no es una petición válida', () => {
    const entrada = z.object(schemas.get('voided_items')!)
    expect(entrada.safeParse({ page: 400 }).success).toBe(true)
    expect(entrada.safeParse({ page: 401 }).success).toBe(false)
    expect(entrada.safeParse({ page: 100000 }).success).toBe(false)
    expect(entrada.safeParse({ page: 0 }).success).toBe(false)
  })

  it('con `numero` devuelve esa cuenta con hasta 100 anulaciones y dice cuántas faltan, sin recortar al periodo por defecto', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(1)
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'o9',
        orderNumber: 'ORD-9',
        status: 'PENDING',
        createdAt: new Date('2026-10-01T17:30:00Z'), // más vieja que los 7 días por defecto
        venue: { name: 'Centro' },
        actions: Array.from({ length: 100 }, (_, i) => anulacion(i % 60)),
      },
    ])
    mockGroupBy.mockResolvedValueOnce([{ orderId: 'o9', _count: 130 }])

    const out = parse(await call({ venueId: 'v1', numero: 'ORD-9' }))

    // Sin fechas pedidas, `numero` no filtra por periodo; el número se compara exacto y dentro del alcance de sucursales.
    expect(mockBuildWhere).toHaveBeenCalledWith('v1', { withVoids: true })
    const args = mockFindMany.mock.calls[0][0]
    expect(args.where).toEqual({ venueId: { in: ['v1'] }, filtros: { withVoids: true }, orderNumber: 'ORD-9' })
    expect(mockCount).toHaveBeenCalledWith({ where: args.where })
    expect(args.skip).toBe(0)
    expect(args.take).toBe(25)
    expect(args.select.actions.take).toBe(100)
    expect(args.select.actions.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])

    expect(out.periodo).toBeNull()
    expect(out.cuentas).toBe(1)
    expect(out.ordenes).toHaveLength(1)
    expect(out.ordenes[0]).toMatchObject({ id: 'o9', numero: 'ORD-9', estado: 'PENDING', masAnulaciones: 30 })
    expect(out.ordenes[0].anulaciones).toHaveLength(100)
  })

  it('con `numero` y fechas pedidas, las fechas sí acotan la búsqueda', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(0)
    mockFindMany.mockResolvedValueOnce([])
    const out = parse(await call({ venueId: 'v1', numero: 'ORD-9', fromDate: '2026-11-30', toDate: '2026-12-01' }))
    expect(mockBuildWhere).toHaveBeenCalledWith('v1', { withVoids: true })
    expect(mockFindMany.mock.calls[0][0].where).toMatchObject({
      orderNumber: 'ORD-9',
      createdAt: { gte: new Date('2026-11-30T10:00:00.000Z'), lte: new Date('2026-12-02T09:59:59.999Z') },
    })
    expect(out.periodo).toEqual({ desde: '2026-11-30', hasta: '2026-12-01' })
  })

  it('con `numero`, dos cuentas de la sucursal con ese mismo número salen las dos, cada una con su id', async () => {
    // `Order.orderNumber` no es único (los folios de integraciones se guardan tal cual): el número puede dar más de una cuenta.
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(2)
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'o2',
        orderNumber: 'ORD-9',
        status: 'COMPLETED',
        createdAt: new Date('2026-12-01T17:30:00Z'),
        venue: { name: 'Centro' },
        actions: [anulacion(2)],
      },
      {
        id: 'o1',
        orderNumber: 'ORD-9',
        status: 'PENDING',
        createdAt: new Date('2026-11-20T17:30:00Z'),
        venue: { name: 'Centro' },
        actions: [anulacion(1), anulacion(3)],
      },
    ])
    mockGroupBy.mockResolvedValueOnce([
      { orderId: 'o2', _count: 1 },
      { orderId: 'o1', _count: 2 },
    ])

    const out = parse(await call({ venueId: 'v1', numero: 'ORD-9' }))

    expect(out.cuentas).toBe(2)
    expect(out.ordenes.map((o: { id: string }) => o.id)).toEqual(['o2', 'o1'])
    expect(out.ordenes.every((o: { numero: string }) => o.numero === 'ORD-9')).toBe(true)
    expect(out.ordenes[0].anulaciones).toHaveLength(1)
    expect(out.ordenes[1].anulaciones).toHaveLength(2)
    expect(mockGroupBy).toHaveBeenCalledWith({
      by: ['orderId'],
      where: { orderId: { in: ['o2', 'o1'] }, actionType: 'VOID' },
      _count: true,
    })
  })

  it('la descripción de `numero` dice que devuelve las cuentas con ese número (puede haber más de una)', () => {
    const descripcion = z.object(schemas.get('voided_items')!).shape.numero.description ?? ''
    expect(descripcion).toMatch(/orders with that number/i)
    expect(descripcion).toMatch(/more than one/i)
  })

  it('sin `numero` el tope por cuenta sigue siendo 20 y la lista nunca lleva el filtro de número', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockCount.mockResolvedValueOnce(0)
    mockFindMany.mockResolvedValueOnce([])
    await call({ venueId: 'v1' })
    const args = mockFindMany.mock.calls[0][0]
    expect(args.select.actions.take).toBe(20)
    expect(args.where).not.toHaveProperty('orderNumber')
  })

  it('es de sólo lectura en el catálogo', () => {
    expect(TOOL_EFFECTS.voided_items).toBe('read')
  })
})
