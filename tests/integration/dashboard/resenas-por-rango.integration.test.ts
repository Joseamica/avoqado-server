/**
 * «Reseñas» del panel contra Postgres de verdad (hz:6297cec3:D3): lo que entra en el rango son días completos del negocio, los números
 * cuentan todo el rango aunque la lista llegue por páginas, y nada es de otro negocio.
 */
import { ReviewSource } from '@prisma/client'
import { getReviewsData } from '@/controllers/dashboard/review.dashboard.controller'
import prisma from '@/utils/prismaClient'

const SUF = `resenas-${Date.now()}`
// Ni la zona del servidor (UTC) ni la de por omisión (Ciudad de México): en diciembre, Tijuana va dos horas detrás de México.
const TZ = 'America/Tijuana'
const DIA = 86_400_000

let orgId: string
const venues: string[] = []
let venueId: string

type Sembrada = { overallRating: number; createdAt: Date; comment?: string; customerName?: string; responseText?: string }

async function negocio(resenas: Sembrada[]): Promise<string> {
  const nombre = `${SUF}-${venues.length}`
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, status: 'ACTIVE', timezone: TZ },
  })
  venues.push(id)
  await prisma.review.createMany({ data: resenas.map(r => ({ venueId: id, source: ReviewSource.AVOQADO, ...r })) })
  return id
}

/** Lo mismo que contesta la ruta. */
async function pedir(query: Record<string, string>, id = venueId): Promise<any> {
  const json = jest.fn()
  const next = jest.fn()
  await getReviewsData({ params: { venueId: id }, query } as any, { status: () => ({ json }) } as any, next)
  if (next.mock.calls.length) throw next.mock.calls[0][0]
  return JSON.parse(JSON.stringify(json.mock.calls[0][0]))
}

const comentarios = (cuerpo: any) => cuerpo.reviews.map((r: any) => r.comment)

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' }, select: { id: true } })
  ).id
})

afterAll(async () => {
  if (!venues.length) return
  await prisma.review.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('el rango son días completos del negocio', () => {
  beforeAll(async () => {
    venueId = await negocio([
      { overallRating: 1, comment: 'noche del 30-nov', createdAt: new Date('2026-12-01T07:59:59.999Z') },
      { overallRating: 5, comment: 'primer instante del 1', createdAt: new Date('2026-12-01T08:00:00.000Z') },
      { overallRating: 4, comment: 'último instante del 2', createdAt: new Date('2026-12-03T07:59:59.999Z') },
      { overallRating: 1, comment: 'primer instante del 3', createdAt: new Date('2026-12-03T08:00:00.000Z') },
    ])
  })

  it.each([
    ['los instantes que manda el panel', '2026-12-01T08:00:00.000Z', '2026-12-03T07:59:59.999Z'],
    ['los días sueltos', '2026-12-01', '2026-12-02'],
    ['una hora cualquiera de esos días', '2026-12-01T20:00:00.000Z', '2026-12-02T20:00:00.000Z'],
  ])('%s', async (_caso, fromDate, toDate) => {
    const cuerpo = await pedir({ page: '1', fromDate, toDate })
    expect(comentarios(cuerpo)).toEqual(['último instante del 2', 'primer instante del 1'])
    expect(cuerpo.pagination.total).toBe(2)
    expect(cuerpo.stats).toMatchObject({
      totalInRange: 2,
      averageRating: 4.5,
      ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 },
      sentiment: { positive: 2, neutral: 0, negative: 0 },
    })
  })

  it('un rango sin reseñas: ceros, no un error', async () => {
    const cuerpo = await pedir({ page: '1', fromDate: '2026-01-01', toDate: '2026-01-31' })
    expect(cuerpo).toEqual({
      reviews: [],
      pagination: { page: 1, pageSize: 10, total: 0, totalPages: 1 },
      stats: {
        totalInRange: 0,
        averageRating: 0,
        ratingCounts: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 },
        sentiment: { positive: 0, neutral: 0, negative: 0 },
        trend: 0,
        questions: [],
      },
    })
  })
})

describe('más reseñas que una página', () => {
  // 115 en un año; cada trece llegan en el mismo instante: así, en los cinco órdenes, algún corte de página cae en medio de un empate.
  const RANGO = { fromDate: '2025-12-23', toDate: '2026-12-22' }
  const resenas = Array.from({ length: 115 }, (_, i) => ({
    overallRating: (i % 5) + 1,
    comment: `n${i}`,
    createdAt: new Date(Date.parse('2026-12-20T18:00:00.000Z') - Math.floor(i / 13) * 40 * DIA),
  }))

  beforeAll(async () => {
    venueId = await negocio(resenas)
    await negocio([{ overallRating: 1, comment: 'de otro negocio', createdAt: new Date('2026-12-20T18:00:00.000Z') }])
  })

  it.each(['newest', 'oldest', 'highestRated', 'lowestRated', 'unresponded'])(
    'página por página salen las 115, sin repetir ni saltarse ninguna (%s)',
    async sort => {
      const paginas = []
      for (let page = 1; page <= 6; page++) paginas.push(await pedir({ ...RANGO, page: String(page), pageSize: '20', sort }))
      expect(paginas.map(x => x.reviews.length)).toEqual([20, 20, 20, 20, 20, 15])
      expect(new Set(paginas.flatMap(x => x.reviews.map((r: any) => r.id))).size).toBe(115)
      for (const { pagination, stats } of paginas) {
        expect(pagination).toMatchObject({ pageSize: 20, total: 115, totalPages: 6 })
        expect(stats).toMatchObject({
          totalInRange: 115,
          averageRating: 3,
          ratingCounts: { 1: 23, 2: 23, 3: 23, 4: 23, 5: 23 },
          sentiment: { positive: 46, neutral: 23, negative: 46 },
        })
      }
    },
  )

  it('pedir de más se queda en 100 y dice que hay 115', async () => {
    const cuerpo = await pedir({ ...RANGO, page: '1', pageSize: '10000' })
    expect(cuerpo.reviews).toHaveLength(100)
    expect(cuerpo.pagination).toEqual({ page: 1, pageSize: 100, total: 115, totalPages: 2 })
  })

  it('los filtros se cuentan sobre todo el rango, no sobre la página', async () => {
    const cuerpo = await pedir({ ...RANGO, page: '1', pageSize: '20', ratings: '4,2', sentiment: 'negative' })
    expect(cuerpo.pagination).toMatchObject({ total: 23, totalPages: 2 })
    expect(cuerpo.stats).toMatchObject({ totalInRange: 115, averageRating: 2, sentiment: { positive: 0, neutral: 0, negative: 23 } })
    expect(cuerpo.reviews.every((r: any) => r.overallRating === 2)).toBe(true)
  })

  it('sin `page`, la respuesta de siempre: todo el rango pedido y nada más', async () => {
    const cuerpo = await pedir({ fromDate: '2025-12-23T08:00:00.000Z', toDate: '2026-12-23T07:59:59.999Z' })
    expect(Object.keys(cuerpo)).toEqual(['reviews'])
    expect(cuerpo.reviews).toHaveLength(115)
  })
})

describe('búsqueda y orden', () => {
  const FECHAS = { page: '1', fromDate: '2026-11-01', toDate: '2026-11-30' }

  beforeAll(async () => {
    venueId = await negocio([
      { overallRating: 5, comment: 'Riquísimo CAFÉ', createdAt: new Date('2026-11-01T20:00:00Z'), responseText: 'Gracias' },
      { overallRating: 2, comment: 'Frío', customerName: 'José Ñandú', createdAt: new Date('2026-11-02T20:00:00Z'), responseText: '' },
      { overallRating: 3, comment: '100% recomendable', createdAt: new Date('2026-11-03T20:00:00Z'), responseText: 'Gracias' },
      { overallRating: 4, createdAt: new Date('2026-11-04T20:00:00Z') },
    ])
  })

  it.each([
    ['cafe', ['Riquísimo CAFÉ']],
    // Un byte nulo: Postgres no lo acepta en un texto. Escrito así para que el título de la prueba no lo imprima.
    ['ca\\0fe', ['Riquísimo CAFÉ']],
    ['JOSE ñandu', ['Frío']],
    ['0%', ['100% recomendable']],
    ['_', []],
    ['   ', [null, '100% recomendable', 'Frío', 'Riquísimo CAFÉ']],
  ])('«%s»', async (search, esperados) => {
    const cuerpo = await pedir({ ...FECHAS, search: search.replace('\\0', '\u0000') })
    expect(comentarios(cuerpo)).toEqual(esperados)
    expect(cuerpo.pagination.total).toBe(esperados.length)
    expect(cuerpo.stats.totalInRange).toBe(4)
  })

  it.each([
    ['oldest', ['Riquísimo CAFÉ', 'Frío', '100% recomendable', null]],
    ['highestRated', ['Riquísimo CAFÉ', null, '100% recomendable', 'Frío']],
    ['lowestRated', ['Frío', '100% recomendable', null, 'Riquísimo CAFÉ']],
    ['unresponded', [null, 'Frío', '100% recomendable', 'Riquísimo CAFÉ']],
  ])('orden %s', async (sort, esperados) => {
    expect(comentarios(await pedir({ ...FECHAS, sort }))).toEqual(esperados)
  })
})

describe('«vs semana pasada»', () => {
  const hace = (dias: number) => new Date(Date.now() - dias * DIA)
  // Sin fechas: los últimos 7 días. Aquí hacen falta las dos semanas.
  const MES = () => ({ page: '1', fromDate: hace(30).toISOString(), toDate: new Date().toISOString() })

  it('compara el promedio de los últimos 7 días con el de los 7 anteriores', async () => {
    const id = await negocio([
      { overallRating: 5, createdAt: hace(1) },
      { overallRating: 4, createdAt: hace(8) },
      { overallRating: 1, createdAt: hace(20) },
    ])
    expect((await pedir(MES(), id)).stats.trend).toBeCloseTo(25)
  })

  // Con «Semana pasada» comparaba la segunda mitad de esa semana con la primera, y decía que bajó cuando subió.
  it.each([
    ['empieza después', 12, 0],
    ['termina antes', 30, 3],
  ])('un rango que no trae completas las dos semanas no compara nada (%s)', async (_caso, desde, hasta) => {
    const id = await negocio([1, 5, 9, 11].map(dias => ({ overallRating: dias < 7 ? 5 : 4, createdAt: hace(dias) })))
    const cuerpo = await pedir({ page: '1', fromDate: hace(desde).toISOString(), toDate: hace(hasta).toISOString() }, id)
    expect(cuerpo.stats.trend).toBe(0)
  })

  it('sin reseñas en una de las dos semanas no hay comparación (nada de «−100 %»)', async () => {
    const id = await negocio([{ overallRating: 4, createdAt: hace(8) }])
    expect((await pedir(MES(), id)).stats.trend).toBe(0)
  })
})
