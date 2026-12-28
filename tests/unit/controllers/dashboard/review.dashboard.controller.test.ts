/** Lo que llega por la URL de «Reseñas» (hz:6297cec3:D3): controlador y servicio reales, sólo sin base. */
import { getReviewsData } from '@/controllers/dashboard/review.dashboard.controller'
import prisma from '@/utils/prismaClient'

const p = prisma as any
const AHORA = new Date('2026-12-23T21:30:00.000Z')
const RESENAS = [{ id: 'r2' }, { id: 'r1' }]

async function pedir(query: Record<string, unknown>) {
  p.venue.findUnique.mockReset().mockResolvedValue({ id: 'venue-1', timezone: 'America/Mexico_City' })
  // La base no promete el orden de un `id IN (…)`: aquí llegan al revés de como los ordenó la consulta.
  p.review.findMany.mockReset().mockResolvedValue([...RESENAS].reverse())
  p.$queryRaw.mockReset().mockResolvedValue([
    {
      ids: ['r2', 'r1'],
      total: 45,
      totalInRange: 115,
      averageRating: 4.2,
      ratingCounts: { 1: 5, 2: 0, 3: 0, 4: 10, 5: 30 },
      sentiment: { positive: 40, neutral: 0, negative: 5 },
      ultimaSemana: null,
      semanaAnterior: 4,
    },
  ])
  const json = jest.fn()
  const next = jest.fn()
  await getReviewsData({ params: { venueId: 'venue-1' }, query } as any, { status: () => ({ json }) } as any, next)
  return { cuerpo: json.mock.calls[0]?.[0], error: next.mock.calls[0]?.[0] }
}

beforeEach(() => jest.useFakeTimers({ now: AHORA }))
afterEach(() => jest.useRealTimers())

describe('sin `page`: lo de siempre (un panel que aún no se recarga)', () => {
  it.each([
    ['sin nada, los últimos 7 días', {}, new Date('2026-12-16T21:30:00.000Z'), AHORA],
    [
      'con fechas, esos instantes tal cual',
      { fromDate: '2026-12-01T06:00:00.000Z', toDate: '2026-12-02T05:59:59.999Z' },
      new Date('2026-12-01T06:00:00.000Z'),
      new Date('2026-12-02T05:59:59.999Z'),
    ],
  ])('%s', async (_caso, query, gte, lte) => {
    const { cuerpo } = await pedir(query)
    expect(cuerpo).toEqual({ reviews: [{ id: 'r1' }, { id: 'r2' }] })
    expect(p.review.findMany).toHaveBeenCalledWith({
      where: { venueId: 'venue-1', createdAt: { gte, lte } },
      orderBy: { createdAt: 'desc' },
    })
    expect(p.$queryRaw).not.toHaveBeenCalled()
  })
})

describe('con `page`: la página y los números ya contados', () => {
  it('en el orden que pidió, y sólo las de ese negocio', async () => {
    const { cuerpo } = await pedir({ page: '2', pageSize: '20' })
    expect(cuerpo).toEqual({
      reviews: RESENAS,
      pagination: { page: 2, pageSize: 20, total: 45, totalPages: 3 },
      stats: {
        totalInRange: 115,
        averageRating: 4.2,
        ratingCounts: { 1: 5, 2: 0, 3: 0, 4: 10, 5: 30 },
        sentiment: { positive: 40, neutral: 0, negative: 5 },
        trend: 0,
      },
    })
    expect(p.review.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'venue-1', id: { in: ['r2', 'r1'] } }, take: 2 }),
    )
  })

  it.each([
    [
      { page: 'abc', pageSize: '9999' },
      { page: 1, pageSize: 100 },
    ],
    [
      { page: '-3', pageSize: '0' },
      { page: 1, pageSize: 10 },
    ],
    [{ page: '99999999999999999999' }, { page: 1_000_000 }],
  ])('el tope lo pone el servidor: %j', async (query, pagina) => {
    const { cuerpo, error } = await pedir(query)
    expect(error).toBeUndefined()
    expect(cuerpo.pagination).toMatchObject(pagina)
  })

  it.each([
    { ratings: '9' },
    { ratings: 'cinco' },
    { sentiment: 'feliz' },
    { sort: 'precio' },
    { search: ['a', 'b'] },
    { fromDate: '2026-13-40' },
    { fromDate: ['2026-12-01', '2026-12-02'] },
  ])('un filtro que no se entiende es un 400, no la lista entera: %j', async query => {
    const { cuerpo, error } = await pedir({ page: '1', ...query })
    expect(error).toMatchObject({ statusCode: 400 })
    expect(cuerpo).toBeUndefined()
    expect(p.$queryRaw).not.toHaveBeenCalled()
  })

  it('un negocio que no existe: 404', async () => {
    p.venue.findUnique.mockResolvedValue(null)
    const next = jest.fn()
    await getReviewsData({ params: { venueId: 'nadie' }, query: { page: '1' } } as any, {} as any, next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 404 }))
  })
})
