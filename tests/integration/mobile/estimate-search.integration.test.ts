import prisma from '@/utils/prismaClient'
import { listEstimates } from '@/services/mobile/estimate.mobile.service'

/** hz:0ee8cafa:D4: «Buscar» de Presupuestos en el POS encuentra cualquiera del negocio, escrito como sea, y ninguno de otro. */
describe('Buscar presupuestos', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []
  let venueId = ''

  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `Buscar cot ${sufijo}`, email: `buscar-cot-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `Buscar cot ${sufijo}`,
        slug: `buscar-cot-${sufijo}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
      },
    })
    venueIds.push(venue.id)
    return venue.id
  }

  const crear = (deQuien: string, estimateNumber: string, total: number, datos: Record<string, unknown> = {}) =>
    prisma.estimate.create({ data: { venueId: deQuien, estimateNumber, subtotal: total, total, createdByName: 'Cajera', ...datos } })

  const folios = async (search: string, filtros = {}) =>
    (await listEstimates(venueId, 1, 50, { search, ...filtros })).estimates.map((e: any) => e.number)

  beforeAll(async () => {
    venueId = await negocio()
    await crear(venueId, 'EST-20260101-001', 1500, { customerName: 'José Pérez', createdAt: new Date('2026-01-01T18:00:00Z') })
    await crear(venueId, 'EST-20260102-001', 1500.5, { customerEmail: 'Compras@Ejemplo.test', createdAt: new Date('2026-01-02T18:00:00Z') })
    await crear(venueId, 'EST-20260103-001', 1501, {
      notes: 'Entregar en la BODEGA, 100%',
      status: 'SENT',
      createdAt: new Date('2026-01-03T18:00:00Z'),
    })
    // Centavos que un número de JS no guarda exactos: mandados como número, no se encontraban.
    await crear(venueId, 'COT-9990', 99.9, { createdAt: new Date('2025-01-02T18:00:00Z') })
    await crear(venueId, 'COT-9991', 99.91, { createdAt: new Date('2025-01-02T18:00:00Z') })
    await crear(venueId, 'COT-950020', 9500.2, { createdAt: new Date('2025-01-01T18:00:00Z') })
    await crear(await negocio(), 'EST-20260101-001', 1500, { customerName: 'José Pérez' })
  })

  afterAll(async () => {
    if (venueIds.length > 0) {
      await prisma.estimate.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    }
    await prisma.$disconnect()
  })

  it.each([
    ['est-20260101-001 ', ['EST-20260101-001']],
    ['jose perez', ['EST-20260101-001']],
    ['JOSÉ', ['EST-20260101-001']],
    ['compras@', ['EST-20260102-001']],
    ['bodega', ['EST-20260103-001']],
    ['100%', ['EST-20260103-001']],
    ['%', ['EST-20260103-001']],
    ['$1,500', ['EST-20260102-001', 'EST-20260101-001']],
    ['1500.00', ['EST-20260101-001']],
    ['1,500.50', ['EST-20260102-001']],
    ['$99.90', ['COT-9990']],
    ['9,500.20', ['COT-950020']],
    ['nadie', []],
  ])('«%s»', async (texto, esperados) => {
    expect(await folios(texto)).toEqual(esperados)
  })

  it('se combina con el estado, y pagina con el total de lo encontrado', async () => {
    expect(await folios('EST-', { status: 'SENT' })).toEqual(['EST-20260103-001'])
    const segunda = await listEstimates(venueId, 2, 2, { search: 'EST-' })
    expect(segunda.estimates.map((e: any) => e.number)).toEqual(['EST-20260101-001'])
    expect(segunda.pagination).toEqual({ page: 2, pageSize: 2, total: 3, totalPages: 2 })
  })
})
