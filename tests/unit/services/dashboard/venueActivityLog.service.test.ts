// Override the global setup mock so we test the real implementation.
jest.unmock('@/services/dashboard/activity-log.service')

import { personSearchWhere } from '../../../../src/mcp/personSearch'
import { buildVenueActivityLogWhere, queryVenueActivityLogs } from '../../../../src/services/dashboard/activity-log.service'
import prisma from '../../../../src/utils/prismaClient'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    activityLog: { count: jest.fn(), findMany: jest.fn() },
    venue: { findUnique: jest.fn() },
    staffVenue: { findMany: jest.fn() },
    customer: { findMany: jest.fn() },
  },
}))

const mockPrisma = prisma as unknown as {
  activityLog: { count: jest.Mock; findMany: jest.Mock }
  venue: { findUnique: jest.Mock }
  staffVenue: { findMany: jest.Mock }
  customer: { findMany: jest.Mock }
}

describe('queryVenueActivityLogs', () => {
  beforeEach(() => jest.clearAllMocks())

  it('scopes the query to exactly one venueId and paginates', async () => {
    mockPrisma.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Sucursal Centro' })
    mockPrisma.activityLog.count.mockResolvedValue(1)
    mockPrisma.activityLog.findMany.mockResolvedValue([
      {
        id: 'a1',
        action: 'ITEM_VOIDED',
        entity: 'Order',
        entityId: 'o1',
        data: {},
        ipAddress: null,
        createdAt: new Date(),
        staff: null,
        venueId: 'v1',
      },
    ])

    const result = await queryVenueActivityLogs({ venueId: 'v1', page: 1, pageSize: 25 })

    const whereArg = mockPrisma.activityLog.findMany.mock.calls[0][0].where
    expect(whereArg.venueId).toBe('v1')
    expect(result.logs[0].venueName).toBe('Sucursal Centro')
    expect(result.pagination.total).toBe(1)
  })

  it('applies action + date filters when provided', async () => {
    mockPrisma.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'X' })
    mockPrisma.activityLog.count.mockResolvedValue(0)
    mockPrisma.activityLog.findMany.mockResolvedValue([])

    await queryVenueActivityLogs({ venueId: 'v1', action: 'PAYMENT_COMPLETED', startDate: '2026-06-01', endDate: '2026-06-15' })

    const whereArg = mockPrisma.activityLog.findMany.mock.calls[0][0].where
    expect(whereArg.action).toBe('PAYMENT_COMPLETED')
    expect(whereArg.createdAt.gte).toBeInstanceOf(Date)
    expect(whereArg.createdAt.lte).toBeInstanceOf(Date)
  })

  // hz:a9657299:D5: la pantalla enseña «Precio anterior respetado» y el nombre de la persona; la búsqueda sólo miraba las claves en inglés.
  it('busca también por las acciones que la pantalla reconoció y por la persona, sin salirse de la sucursal', async () => {
    mockPrisma.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'X' })
    mockPrisma.activityLog.count.mockResolvedValue(0)
    mockPrisma.activityLog.findMany.mockResolvedValue([])

    await queryVenueActivityLogs({ venueId: 'v1', search: 'ana ruiz', searchActions: 'ORDER_PREVIOUS_PRICE_HONORED,PRODUCT_UPDATED' })

    const where = mockPrisma.activityLog.findMany.mock.calls[0][0].where
    expect(where.venueId).toBe('v1')
    expect(where.OR).toEqual([
      { action: { contains: 'ana ruiz', mode: 'insensitive' } },
      { entity: { contains: 'ana ruiz', mode: 'insensitive' } },
      { entityId: { contains: 'ana ruiz', mode: 'insensitive' } },
      { staff: personSearchWhere('ana ruiz') },
      { action: { in: ['ORDER_PREVIOUS_PRICE_HONORED', 'PRODUCT_UPDATED'] } },
    ])
    expect(mockPrisma.activityLog.count.mock.calls[0][0].where).toEqual(where)
  })

  it('el exporte usa el mismo filtro que la pantalla', () => {
    const where = buildVenueActivityLogWhere({ venueId: 'v1', search: 'precio', searchActions: 'A' }) as { OR: unknown[] }
    expect(where.OR).toContainEqual({ action: { in: ['A'] } })
  })

  it('searchActions sin texto buscado no filtra nada, y un parámetro repetido o vacío no truena', () => {
    expect(buildVenueActivityLogWhere({ venueId: 'v1', searchActions: 'A' })).toEqual({ venueId: 'v1' })
    for (const raro of ['', ',', ['A', 'B'] as unknown as string]) {
      const where = buildVenueActivityLogWhere({ venueId: 'v1', search: 'x', searchActions: raro }) as { OR: unknown[] }
      expect(where.OR).toHaveLength(4)
    }
  })

  it('returns empty result when the venue does not exist', async () => {
    mockPrisma.venue.findUnique.mockResolvedValue(null)
    const result = await queryVenueActivityLogs({ venueId: 'nope' })
    expect(result.logs).toEqual([])
    expect(result.personas).toEqual({})
    expect(result.pagination.total).toBe(0)
  })
})

/** Permisos 4e-3 (hz:1c2e2347:D7): el DUEÑO lee qué gerente autorizó. El nombre se busca al leer; lo guardado no se toca. */
describe('queryVenueActivityLogs · personas (quién autorizó)', () => {
  const id = (letra: string) => `c${letra.repeat(24)}`
  const GERENTE = id('g')

  beforeEach(() => jest.clearAllMocks())

  /** Una página con un renglón por cada `data`; `nombres` = lo que hay en la base de las membresías buscadas. */
  function leer(data: unknown[], nombres: Record<string, [string, string]> = { [GERENTE]: ['Gerente', 'Prueba'] }, de = {}) {
    mockPrisma.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Sucursal Centro' })
    mockPrisma.activityLog.count.mockResolvedValue(data.length)
    mockPrisma.activityLog.findMany.mockResolvedValue(
      data.map((d, i) => ({
        id: `a${i}`,
        action: 'GIFT_CARD_SALE_CREATED',
        entity: 'Order',
        entityId: 'o1',
        data: d,
        ipAddress: null,
        createdAt: new Date(),
        staff: null,
        venueId: 'v1',
        ...de,
      })),
    )
    mockPrisma.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
      (where.id.in as string[])
        .filter(sv => nombres[sv])
        .map(sv => ({ id: sv, staff: { firstName: nombres[sv][0], lastName: nombres[sv][1] } })),
    )
    return queryVenueActivityLogs({ venueId: 'v1' })
  }
  const buscados = () => mockPrisma.staffVenue.findMany.mock.calls.map(([q]) => q.where.id.in)

  it('la bitácora de la sucursal trae personas con el nombre de quien autorizó y data sin cambiar', async () => {
    // Un renglón por cada nombre con que hoy se guarda la membresía de quien autorizó (y de quien puso el descuento).
    const data = [
      { amount: 80.5, aplicadoPor: id('c'), autorizadoPor: id('a') },
      { totalCents: 99900, aprobadoPor: id('b') },
      { motivo: 'PRINT', overrideAuthorizedBy: id('d') },
      { permission: 'orders:comp', authorizedByStaffVenueId: id('e') },
      { autorizadoPorStaffVenueId: id('f'), autorizadoPor: 'Gerente F' },
      { autorizoStaffVenueId: id('h'), otraVez: false },
      { reason: 'cliente recurrente', managerStaffVenueId: id('i') },
    ]
    const result = await leer(data, {
      [id('a')]: ['Gerente', 'A'],
      [id('b')]: ['Gerente', 'B'],
      [id('c')]: ['Cajera', 'C'],
      [id('d')]: ['Gerente', 'D'],
      [id('e')]: ['Gerente', 'E'],
      [id('f')]: ['Gerente', 'F'],
      [id('h')]: ['Gerente', 'H'],
      [id('i')]: ['Gerente', 'I'],
    })

    expect(result.personas).toEqual({
      [id('a')]: 'Gerente A',
      [id('b')]: 'Gerente B',
      [id('c')]: 'Cajera C',
      [id('d')]: 'Gerente D',
      [id('e')]: 'Gerente E',
      [id('f')]: 'Gerente F',
      [id('h')]: 'Gerente H',
      [id('i')]: 'Gerente I',
    })
    expect(result.logs.map(l => l.data)).toEqual(data)
  })

  it('sin ids no consulta personas', async () => {
    const result = await leer([
      { reason: 'empaque dañado' },
      null,
      'texto suelto',
      [GERENTE],
      // Un id que no es de quién autorizó, o que no está en el primer nivel.
      { productId: GERENTE, meta: { autorizadoPor: GERENTE } },
      { autorizadoPor: null },
    ])

    expect(result.personas).toEqual({})
    expect(mockPrisma.staffVenue.findMany).not.toHaveBeenCalled()
  })

  it('un id que no es de persona (orderId, discountId) no se manda a la consulta', async () => {
    await leer([{ orderId: id('o'), discountId: id('k'), aplicadoPor: id('c'), autorizadoPor: GERENTE }])

    expect(buscados()).toEqual([[id('c'), GERENTE]])
  })

  it('dos renglones del mismo gerente: una consulta con un solo id', async () => {
    const result = await leer([{ autorizadoPor: GERENTE }, { overrideAuthorizedBy: GERENTE }])

    expect(buscados()).toEqual([[GERENTE]])
    expect(result.personas).toEqual({ [GERENTE]: 'Gerente Prueba' })
  })

  it('el nombre guardado en autorizadoPor (corte de la TPV) no se busca', async () => {
    await leer([{ autorizadoPorStaffVenueId: GERENTE, autorizadoPor: 'Gerente Prueba' }, { autorizadoPor: 'Gerente' }])

    expect(buscados()).toEqual([[GERENTE]])
  })

  it('la consulta va acotada a esa sucursal', async () => {
    await leer([{ autorizadoPor: GERENTE }])

    // Ni un filtro más: un gerente dado de baja sigue saliendo con su nombre.
    expect(mockPrisma.staffVenue.findMany.mock.calls.map(([q]) => q.where)).toEqual([{ id: { in: [GERENTE] }, venueId: 'v1' }])
  })

  describe('clientes (hz:2d85d6fc:D16)', () => {
    const ROSA = id('r')
    const ANA = id('n')
    const clientes = (...filas: Array<[string, string | null, string | null]>) =>
      mockPrisma.customer.findMany.mockResolvedValue(filas.map(([x, firstName, lastName]) => ({ id: x, firstName, lastName })))

    it('🔴 el cliente de un renglón y los de un lote salen con su nombre, buscados sólo en esa sucursal', async () => {
      clientes([ROSA, 'Rosa', 'Lirio'], [ANA, 'Ana', null])
      const { personas } = await leer([{ customerId: ROSA }, { customerIds: [ROSA, ANA] }, { orderId: id('o') }])

      expect(personas).toEqual({ [ROSA]: 'Rosa Lirio', [ANA]: 'Ana' })
      expect(mockPrisma.customer.findMany.mock.calls.map(([q]: any) => q.where)).toEqual([{ id: { in: [ROSA, ANA] }, venueId: 'v1' }])
    })

    it('🔴 la ficha de la que habla el renglón también, aunque no venga en sus datos', async () => {
      clientes([ROSA, 'Rosa', 'Lirio'])
      expect((await leer([null], {}, { entity: 'Customer', entityId: ROSA })).personas).toEqual({ [ROSA]: 'Rosa Lirio' })
    })

    it('🔴 un teléfono o un correo puesto como nombre no sale por aquí: quien lee puede no tener permiso de verlo', async () => {
      clientes([ROSA, '55 4410 2263', null], [ANA, 'ana@ejemplo.mx', 'Ruiz'])
      expect((await leer([{ customerIds: [ROSA, ANA] }])).personas).toEqual({})
    })
  })

  it('una persona sin nombre no entra en personas', async () => {
    expect((await leer([{ autorizadoPor: GERENTE }], { [GERENTE]: ['', ' '] })).personas).toEqual({})
  })
})

// hz:fefe1a4f:D11: el aviso cuenta por día de negocio (4:00 a 3:59 del día siguiente); Actividad tiene que enseñar lo mismo.
describe('buildVenueActivityLogWhere · businessDay', () => {
  // 2026-12-04 es viernes: 1:00 a. m. del sábado en cada zona.
  it.each([
    ['America/Mexico_City', '2026-12-05T07:00:00.000Z', '2026-12-04T10:00:00.000Z', '2026-12-05T09:59:59.999Z'],
    ['America/Tijuana', '2026-12-05T09:00:00.000Z', '2026-12-04T12:00:00.000Z', '2026-12-05T11:59:59.999Z'],
  ])('%s: la 1:00 a. m. del sábado es del viernes, no del sábado', (zona, cancelacion, desde, hasta) => {
    const rango = (businessDay: string) =>
      buildVenueActivityLogWhere({ venueId: 'v1', businessDay }, zona).createdAt as { gte: Date; lte: Date }
    const t = new Date(cancelacion)

    expect(rango('2026-12-04')).toEqual({ gte: new Date(desde), lte: new Date(hasta) })
    expect(t >= rango('2026-12-04').gte && t <= rango('2026-12-04').lte).toBe(true)
    expect(t >= rango('2026-12-05').gte).toBe(false)
  })

  it('gana a startDate y endDate', () => {
    const solo = buildVenueActivityLogWhere({ venueId: 'v1', businessDay: '2026-12-04' }, 'America/Mexico_City')
    const junto = buildVenueActivityLogWhere(
      { venueId: 'v1', businessDay: '2026-12-04', startDate: '2026-01-01', endDate: '2026-01-31' },
      'America/Mexico_City',
    )
    expect(junto).toEqual(solo)
  })

  // El último: `?businessDay[]=…` en la descarga, que no pasa por Zod, entrega un arreglo y la expresión lo aceptaba.
  it.each(['ayer', '2026-02-30', '2026-12-04T00:00:00Z', [['2026-12-04']] as unknown as string])(
    '«%s» no es un día: 400 en español',
    businessDay => {
      expect(() => buildVenueActivityLogWhere({ venueId: 'v1', businessDay }, 'America/Mexico_City')).toThrow(
        expect.objectContaining({ statusCode: 400, message: expect.stringContaining('Fecha inválida') }),
      )
    },
  )

  it('sin businessDay, el día sigue cortando a medianoche', () => {
    expect(
      buildVenueActivityLogWhere({ venueId: 'v1', startDate: '2026-12-04', endDate: '2026-12-04' }, 'America/Mexico_City').createdAt,
    ).toEqual({ gte: new Date('2026-12-04T06:00:00.000Z'), lte: new Date('2026-12-05T05:59:59.999Z') })
  })
})
