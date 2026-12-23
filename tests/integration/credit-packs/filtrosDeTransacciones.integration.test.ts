/**
 * Integración (base REAL) · hz:bc31488e:D1: en Paquetes › Transacciones, con dos tipos marcados salían TODOS los movimientos y «Buscar»
 * sólo miraba los de la página abierta. Ahora los dos los resuelve el SERVIDOR, sobre todos los movimientos del negocio.
 */
import { CreditTransactionType, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getTransactionHistory } from '@/services/dashboard/creditPack.dashboard.service'

const RUN = Date.now()

describe('hz:bc31488e:D1 · filtros de los movimientos de paquetes (integración, base real)', () => {
  let orgId: string | undefined
  const venues: string[] = []
  let joseId: string
  const nombre = (t: { customer: { firstName: string | null } }) => t.customer.firstName

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Movimientos', email: `itest-movimientos-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    // El segundo negocio tiene las mismas personas: nada suyo puede salir en el primero.
    for (const n of [0, 1]) {
      const { id: venueId } = await prisma.venue.create({
        data: {
          name: `ITEST Movimientos ${n}`,
          slug: `itest-movimientos-${n}-${RUN}`,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
          status: 'TRIAL',
        },
      })
      venues.push(venueId)
      const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${n}-${RUN}` } })
      const clase = await prisma.product.create({
        data: { venueId, categoryId: categoria.id, sku: `YOGA-${n}-${RUN}`, name: 'Yoga', price: new Prisma.Decimal(100) },
      })
      const pack = await prisma.creditPack.create({ data: { venueId, name: '5 clases', price: new Prisma.Decimal(500) } })
      const conMovimientos = async (
        ficha: Partial<Prisma.CustomerUncheckedCreateInput>,
        tipos: CreditTransactionType[],
        haceDias: number,
      ) => {
        const { id: customerId } = await prisma.customer.create({ data: { venueId, ...ficha } })
        const compra = await prisma.creditPackPurchase.create({
          data: {
            venueId,
            customerId,
            creditPackId: pack.id,
            amountPaid: new Prisma.Decimal(500),
            itemBalances: { create: { productId: clase.id, originalQuantity: 5, remainingQuantity: 5 } },
          },
          include: { itemBalances: true },
        })
        await prisma.creditTransaction.createMany({
          data: tipos.map((type, i) => ({
            venueId,
            customerId,
            creditPackPurchaseId: compra.id,
            creditItemBalanceId: compra.itemBalances[0].id,
            type,
            quantity: 1,
            createdAt: new Date(RUN - haceDias * 86_400_000 + i * 1000),
          })),
        })
        return customerId
      }
      // José se movió hace mucho: cae en la segunda página de 3.
      const jose = { firstName: 'José', lastName: 'Ibáñez', email: `jose${n}@itest.mx`, phone: '+52 55 4345 3965' }
      const id = await conMovimientos(jose, ['PURCHASE', 'REDEEM', 'ADJUST'], 90)
      if (n === 0) joseId = id
      await conMovimientos({ firstName: 'Lucía', active: false }, ['EXPIRE'], 80)
      await conMovimientos({ firstName: 'Ana' }, ['PURCHASE', 'REDEEM', 'REFUND'], 1)
    }
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    for (const venueId of venues) {
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it.each<[CreditTransactionType[] | undefined, number]>([
    [undefined, 7],
    [['REDEEM'], 2],
    [['REDEEM', 'ADJUST'], 3],
    [['EXPIRE', 'REFUND'], 2],
  ])('tipos %j', async (type, cuantos) => {
    const r = await getTransactionHistory(venues[0], { type })
    expect(r.transactions.length).toBe(cuantos)
    expect(r.total).toBe(cuantos)
    expect(r.transactions.every(t => t.venueId === venues[0] && (!type || type.includes(t.type)))).toBe(true)
  })

  it('encuentra a quien no está en la primera página, y el total es el de la búsqueda', async () => {
    const sinBuscar = await getTransactionHistory(venues[0], { limit: 3 })
    expect(sinBuscar.transactions.map(nombre)).toEqual(['Ana', 'Ana', 'Ana'])
    const r = await getTransactionHistory(venues[0], { limit: 3, search: 'jose' })
    expect(r.transactions.map(nombre)).toEqual(['José', 'José', 'José'])
    expect(r).toMatchObject({ total: 3, totalPages: 1 })
  })

  it.each([
    ['nombre y apellido sin acentos', 'jose ibanez', 3],
    ['correo', 'jose0@itest', 3],
    ['teléfono escrito con espacios', '55 4345', 3],
    ['ficha dada de baja', 'lucia', 1],
    ['nadie', 'zzz', 0],
    ['sólo espacios: sin búsqueda', '   ', 7],
  ])('%s', async (_, search, cuantos) => {
    const r = await getTransactionHistory(venues[0], { search })
    expect(r.transactions.length).toBe(cuantos)
    expect(r.total).toBe(cuantos)
    expect(r.transactions.every(t => t.venueId === venues[0])).toBe(true)
  })

  it('la búsqueda se cruza con el tipo, con el cliente y con la página', async () => {
    const tipos = await getTransactionHistory(venues[0], { search: 'jose', type: ['REDEEM', 'REFUND'] })
    expect(tipos.transactions.map(t => t.type)).toEqual(['REDEEM'])
    expect((await getTransactionHistory(venues[0], { search: 'ana', customerId: joseId })).total).toBe(0)
    const pagina2 = await getTransactionHistory(venues[0], { search: 'ana', page: 2, limit: 2 })
    expect(pagina2.transactions.map(t => t.type)).toEqual(['PURCHASE'])
    expect(pagina2).toMatchObject({ total: 3, totalPages: 2 })
  })
})
