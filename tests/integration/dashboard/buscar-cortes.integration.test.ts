/**
 * «Buscar» en Cortes de caja del panel, contra Postgres de verdad (hz:fefe1a4f:D8): busca en todos los cortes del negocio y no sólo en
 * la página que se ve, sin fijarse en acentos, y nunca enseña cortes de otro negocio.
 */
import { getShifts } from '@/controllers/dashboard/shift.dashboard.controller'
import prisma from '@/utils/prismaClient'

const SUF = `cortes-${Date.now()}`
let orgId: string
let venueId: string
let otroId: string
let lupita: string
const personas: string[] = []

const persona = async (firstName: string, lastName: string) => {
  const { id } = await prisma.staff.create({ data: { firstName, lastName, email: `${SUF}-${personas.length}@example.test` } })
  personas.push(id)
  return id
}
const corte = (venue: string, staffId: string, dia: number, totalSales = 100, id?: string) =>
  prisma.shift.create({
    data: {
      id,
      venueId: venue,
      staffId,
      status: 'CLOSED',
      startTime: new Date(Date.UTC(2026, 0, dia, 15)),
      endTime: new Date(Date.UTC(2026, 0, dia, 23)),
      totalSales,
    },
  })

/** Lo mismo que contesta la ruta. */
async function pedir(query: Record<string, unknown>): Promise<{ data: any[]; meta: any }> {
  const json = jest.fn()
  const next = jest.fn()
  await getShifts({ params: { venueId }, query } as any, { status: () => ({ json }) } as any, next)
  if (next.mock.calls.length) throw next.mock.calls[0][0]
  return json.mock.calls[0][0]
}
const total = async (search: unknown) => (await pedir({ page: '1', pageSize: '20', search })).meta.totalCount

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' } })).id
  const venue = (n: string) =>
    prisma.venue.create({ data: { organizationId: orgId, name: `${SUF}-${n}`, slug: `${SUF}-${n}`, status: 'ACTIVE' } })
  venueId = (await venue('a')).id
  otroId = (await venue('b')).id
  lupita = await persona('Guadalupe', 'Peña Núñez')
  const beto = await persona('Beto', '100%_Real')
  const ajena = await persona('Ajena', 'Zamora')
  // Los 2 de Guadalupe son los más viejos: con 25 de Beto encima, quedan en la página 2.
  await corte(venueId, lupita, 1, 1234.56)
  await corte(venueId, lupita, 2, 1500)
  for (let dia = 3; dia < 27; dia++) await corte(venueId, beto, dia)
  // Un importe tecleado también puede venir adentro del ID de otro corte: no es el que se busca.
  await corte(venueId, beto, 27, 100, `c1500${Date.now().toString(36).padStart(20, '0')}`)
  await corte(otroId, lupita, 5, 1500)
  await corte(otroId, ajena, 6)
})

afterAll(async () => {
  await prisma.shift.deleteMany({ where: { venueId: { in: [venueId, otroId] } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otroId] } } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('encuentra los cortes de una persona que no están en la primera página, y el total es el de la búsqueda', async () => {
  expect((await pedir({ page: '1', pageSize: '20' })).data.some(s => s.staffId === lupita)).toBe(false)
  const { data, meta } = await pedir({ page: '1', pageSize: '20', search: 'guadalupe' })
  expect(data.map(s => [s.staffId, s.venueId])).toEqual([
    [lupita, venueId],
    [lupita, venueId],
  ])
  expect(meta).toMatchObject({ totalCount: 2, totalPages: 1, hasNextPage: false })
})

it.each([
  ['sin acentos ni mayúsculas', 'PENA nunez', 2],
  ['nombre y apellido, en cualquier orden', 'peña guada', 2],
  ['espacios de más', '  guadalupe   peña ', 2],
  ['alguien que sólo tiene cortes en otro negocio', 'zamora', 0],
  ['«%» es un signo, no un comodín', '%', 25],
  ['«_» es un signo, no un comodín', '_', 25],
  ['nadie', 'xqz', 0],
  ['vacío es como no buscar', '   ', 27],
  ['un parámetro repetido es como no buscar', ['a', 'b'], 27],
  ['el byte nulo no truena', 'guada\u0000lupe', 2],
  ['un acento suelto es como no buscar', '\u0301', 27],
])('%s', async (_caso, search, esperado) => {
  expect(await total(search)).toBe(esperado)
})

it.each([
  ['1500', 1],
  ['$1,500.00', 1],
  ['1234', 1], // sin centavos encuentra también los suyos
  ['1234.56', 1],
  ['1234.57', 0],
  ['100', 25], // el importe, y no «cualquiera que contenga 100»
])('importe %s', async (search, esperado) => {
  expect(await total(search)).toBe(esperado)
})

it('un corte sin cerrar se busca por el subtotal que se ve (sus cobros), no por el acumulado guardado', async () => {
  const abierto = await prisma.shift.create({
    data: { venueId, staffId: lupita, status: 'OPEN', startTime: new Date(Date.UTC(2026, 1, 1, 15)), totalSales: 700 },
  })
  try {
    const orden = await prisma.order.create({
      data: { venueId, orderNumber: `${SUF}-1`, subtotal: 200, taxAmount: 0, total: 200, shiftId: abierto.id },
    })
    await prisma.payment.create({
      data: {
        venueId,
        orderId: orden.id,
        shiftId: abierto.id,
        amount: 200,
        tipAmount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 200,
      },
    })
    const { data } = await pedir({ page: '1', pageSize: '20', search: '200' })
    expect(data.map(s => [s.id, s.totalSales])).toEqual([[abierto.id, 200]])
    expect(await total('700')).toBe(0)
  } finally {
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.shift.delete({ where: { id: abierto.id } })
  }
})

it('por el ID del corte: completo o los 8 caracteres que enseña la lista, y no el de otro negocio', async () => {
  const [mio] = await prisma.shift.findMany({ where: { venueId, staffId: lupita }, take: 1 })
  const [ajeno] = await prisma.shift.findMany({ where: { venueId: otroId }, take: 1 })
  for (const search of [mio.id, mio.id.slice(-8), mio.id.slice(-8).toUpperCase()]) {
    expect((await pedir({ page: '1', pageSize: '20', search })).data.map(s => s.id)).toEqual([mio.id])
  }
  expect(await total(ajeno.id)).toBe(0)
})

it('se combina con los demás filtros', async () => {
  const { data } = await pedir({ page: '1', pageSize: '20', search: 'guadalupe', startTime: '2026-01-02T00:00:00.000Z' })
  expect(data.map(s => s.totalSales)).toEqual([1500])
})
