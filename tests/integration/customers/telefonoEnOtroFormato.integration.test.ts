/**
 * hz:95925cb6:D9, contra Postgres REAL: «5512345678», «52 55 1234 5678» y «+525512345678» son la MISMA persona. El alta y la edición
 * del personal (POS, panel y MCP) ya no hacen otra ficha porque el número venga escrito de otra forma, y el aviso dice cómo está
 * guardado para que la encuentren al buscar.
 */
import prisma from '@/utils/prismaClient'
import { createCustomer, getCustomers, updateCustomer } from '@/services/dashboard/customer.dashboard.service'

jest.setTimeout(60000)

const RUN = `${Date.now()}-${process.pid}`
let orgId: string
let venueId: string
let otroVenueId: string

const ficha = (phone: string, firstName: string, enVenue = venueId) =>
  prisma.customer.create({ data: { venueId: enVenue, phone, firstName } })
const cuantas = () => prisma.customer.count({ where: { venueId } })

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  orgId = (await prisma.organization.create({ data: { name: `D9 tel ${RUN}`, email: `d9-tel-${RUN}@example.test`, phone: '5550000000' } }))
    .id
  const venue = (n: number) =>
    prisma.venue.create({
      data: {
        name: `D9 tel ${n} ${RUN}`,
        slug: `d9-tel-${n}-${RUN}`,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
  venueId = (await venue(1)).id
  otroVenueId = (await venue(2)).id
})

afterEach(() => prisma.customer.deleteMany({ where: { venueId: { in: [venueId, otroVenueId] } } }))

afterAll(async () => {
  if (!venueId || !orgId) return
  await prisma.activityLog.deleteMany({ where: { venueId: { in: [venueId, otroVenueId] } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otroVenueId] } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('alta', () => {
  it.each([
    ['5512345678', '+525512345678'],
    ['+525512345678', '5512345678'],
    ['+525512345678', '55 1234 5678'],
    ['(55) 1234-5678', '525512345678'],
    ['+5512345678', '+5215512345678'],
    ['5512345678', '00525512345678'],
    ['5512345678', '0445512345678'],
  ])('🔴 guardado «%s», llega «%s»: no hace otra ficha, y buscar ese mismo número la encuentra', async (guardado, llega) => {
    await ficha(guardado, 'Rosa')
    await expect(createCustomer(venueId, { phone: llega, firstName: 'Rosa' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'CUSTOMER_PHONE_TAKEN',
      message: `Ya existe un cliente con el teléfono ${llega} en este negocio`,
    })
    expect(await cuantas()).toBe(1)
    expect((await getCustomers(venueId, 1, 20, llega)).data.map(c => c.phone)).toEqual([guardado])
  })

  it('otro país con los mismos 10 dígitos no es la misma persona', async () => {
    await ficha('+12125550123', 'Ann')
    await createCustomer(venueId, { phone: '+522125550123', firstName: 'Rosa' })
    expect(await cuantas()).toBe(2)
  })

  it('en otro negocio sí se puede', async () => {
    await ficha('5512345678', 'Rosa', otroVenueId)
    await createCustomer(venueId, { phone: '+525512345678', firstName: 'Rosa' })
    expect(await cuantas()).toBe(1)
  })

  it('un número que no se entiende sigue comparándose tal cual', async () => {
    await ficha('12345', 'Rosa')
    await expect(createCustomer(venueId, { phone: '12345' })).rejects.toMatchObject({ code: 'CUSTOMER_PHONE_TAKEN' })
    await createCustomer(venueId, { phone: '912345' })
    expect(await cuantas()).toBe(2)
  })
})

describe('edición', () => {
  it('🔴 ponerle a una ficha el teléfono de otra, escrito de otra forma, se rechaza', async () => {
    await ficha('5512345678', 'Rosa')
    const ana = await ficha('5599998888', 'Ana')
    await expect(updateCustomer(venueId, ana.id, { phone: '+525512345678' })).rejects.toMatchObject({
      code: 'CUSTOMER_PHONE_TAKEN',
      message: 'Ya existe un cliente con el teléfono +525512345678 en este negocio',
    })
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: ana.id } })).phone).toBe('5599998888')
  })

  it('reescribir el propio número con lada sí se puede', async () => {
    const rosa = await ficha('5512345678', 'Rosa')
    expect((await updateCustomer(venueId, rosa.id, { phone: '+525512345678' })).phone).toBe('+525512345678')
  })

  it('las fichas que ya estaban dobles se siguen pudiendo editar, también si el panel reescribe el número', async () => {
    const vieja = await ficha('5512345678', 'Rosa')
    await ficha('+525512345678', 'Rosa')
    expect((await updateCustomer(venueId, vieja.id, { firstName: 'Rosa M', phone: '5512345678' })).firstName).toBe('Rosa M')
    expect((await updateCustomer(venueId, vieja.id, { firstName: 'Rosa N', phone: '525512345678' })).firstName).toBe('Rosa N')
  })
})
