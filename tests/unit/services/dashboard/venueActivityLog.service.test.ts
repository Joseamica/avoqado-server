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
  },
}))

const mockPrisma = prisma as unknown as {
  activityLog: { count: jest.Mock; findMany: jest.Mock }
  venue: { findUnique: jest.Mock }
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
    expect(result.pagination.total).toBe(0)
  })
})
