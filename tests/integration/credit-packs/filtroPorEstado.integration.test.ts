/**
 * Integración (base REAL) · hz:c222f6db:D4: en Paquetes › Compras, «Expirado» enseña las compras vencidas y «Activo» ya no.
 *
 * Una compra vencida se queda ACTIVE en la base (nadie escribe EXPIRED: así, cambiarle el vencimiento la revive), y el filtro
 * comparaba esa columna tal cual: «Expirado» salía siempre vacío.
 */
import { CreditPurchaseStatus, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getCustomerPurchases } from '@/services/dashboard/creditPack.dashboard.service'

const RUN = Date.now()
const AYER = new Date(RUN - 86_400_000)
const EN_UN_MES = new Date(RUN + 30 * 86_400_000)

describe('hz:c222f6db:D4 · el filtro «Estado» de las compras de paquetes (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let clienta: string
  const nombrePorId = new Map<string, string>()

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Filtro Estado', email: `itest-filtro-estado-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Filtro Estado',
        slug: `itest-filtro-estado-${RUN}`,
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
    venueId = venue.id
    clienta = (await prisma.customer.create({ data: { venueId: venue.id, firstName: 'Ana' } })).id
    const pack = await prisma.creditPack.create({ data: { venueId: venue.id, name: '5 clases', price: new Prisma.Decimal(500) } })
    const compras: [string, CreditPurchaseStatus, Date | null][] = [
      ['vigente', 'ACTIVE', EN_UN_MES],
      ['sin vencimiento', 'ACTIVE', null],
      ['vencida', 'ACTIVE', AYER],
      ['vencida con la marca', 'EXPIRED', AYER],
      ['agotada y con la fecha pasada', 'EXHAUSTED', AYER],
      ['reembolsada y con la fecha pasada', 'REFUNDED', AYER],
    ]
    for (const [nombre, status, expiresAt] of compras) {
      const compra = await prisma.creditPackPurchase.create({
        data: { venueId: venue.id, customerId: clienta, creditPackId: pack.id, amountPaid: new Prisma.Decimal(500), status, expiresAt },
      })
      nombrePorId.set(compra.id, nombre)
    }
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const v = venueId
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.venue.deleteMany({ where: { id: v } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it.each<[string, CreditPurchaseStatus | undefined, string[]]>([
    ['Activo', 'ACTIVE', ['sin vencimiento', 'vigente']],
    ['Expirado', 'EXPIRED', ['vencida', 'vencida con la marca']],
    ['Agotado', 'EXHAUSTED', ['agotada y con la fecha pasada']],
    ['Reembolsado', 'REFUNDED', ['reembolsada y con la fecha pasada']],
    [
      'sin filtro',
      undefined,
      [
        'agotada y con la fecha pasada',
        'reembolsada y con la fecha pasada',
        'sin vencimiento',
        'vencida',
        'vencida con la marca',
        'vigente',
      ],
    ],
  ])('%s', async (_, status, esperadas) => {
    const { purchases, total } = await getCustomerPurchases(venueId!, { status, customerId: clienta })
    expect(purchases.map(p => nombrePorId.get(p.id)).sort()).toEqual(esperadas)
    expect(total).toBe(esperadas.length)
  })

  // hz:c417f868:D1: con dos estados marcados, el panel no mandaba ninguno y salían TODAS las compras.
  it.each<[CreditPurchaseStatus[], string[]]>([
    [['EXPIRED'], ['vencida', 'vencida con la marca']],
    [
      ['ACTIVE', 'EXPIRED'],
      ['sin vencimiento', 'vencida', 'vencida con la marca', 'vigente'],
    ],
    [
      ['EXHAUSTED', 'EXPIRED'],
      ['agotada y con la fecha pasada', 'vencida', 'vencida con la marca'],
    ],
  ])('varios estados a la vez: %j', async (status, esperadas) => {
    const { purchases, total } = await getCustomerPurchases(venueId!, { status, customerId: clienta })
    expect(purchases.map(p => nombrePorId.get(p.id)).sort()).toEqual(esperadas)
    expect(total).toBe(esperadas.length)
  })

  it('cada compra trae el estado que se enseña; `status` no cambia: las apps y «Cambiar vencimiento» dependen de esa columna', async () => {
    const { purchases } = await getCustomerPurchases(venueId!, {})
    expect(Object.fromEntries(purchases.map(p => [nombrePorId.get(p.id), [p.status, p.displayStatus]]))).toEqual({
      vigente: ['ACTIVE', 'ACTIVE'],
      'sin vencimiento': ['ACTIVE', 'ACTIVE'],
      vencida: ['ACTIVE', 'EXPIRED'],
      'vencida con la marca': ['EXPIRED', 'EXPIRED'],
      'agotada y con la fecha pasada': ['EXHAUSTED', 'EXHAUSTED'],
      'reembolsada y con la fecha pasada': ['REFUNDED', 'REFUNDED'],
    })
  })
})

/**
 * hz:c417f868:D1: «Buscar» sólo miraba las 20 compras de la página abierta. Ahora busca el SERVIDOR, con la regla de la lista de
 * Clientes: sin acentos ni mayúsculas, y el teléfono por sus dígitos.
 */
describe('hz:c417f868:D1 · «Buscar» en las compras de paquetes (integración, base real)', () => {
  let orgId: string | undefined
  const venues: string[] = []
  const nombre = (p: { customer: { firstName: string | null } }) => p.customer.firstName

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Buscar Compras', email: `itest-buscar-compras-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    for (const n of [0, 1]) {
      const v = await prisma.venue.create({
        data: {
          name: `ITEST Buscar Compras ${n}`,
          slug: `itest-buscar-compras-${n}-${RUN}`,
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
      venues.push(v.id)
      const pack = await prisma.creditPack.create({ data: { venueId: v.id, name: '5 clases', price: new Prisma.Decimal(500) } })
      const compra = (customerId: string, status: CreditPurchaseStatus, haceDias: number) =>
        prisma.creditPackPurchase.create({
          data: {
            venueId: v.id,
            customerId,
            creditPackId: pack.id,
            amountPaid: new Prisma.Decimal(500),
            status,
            purchasedAt: new Date(RUN - haceDias * 86_400_000),
          },
        })
      // José compró hace mucho (dos veces): sus compras caen en la segunda página de 3.
      const jose = await prisma.customer.create({
        data: { venueId: v.id, firstName: 'José', lastName: 'Ibáñez', email: `jose${n}@itest.mx`, phone: '+52 55 4345 3965' },
      })
      await compra(jose.id, 'ACTIVE', 90)
      await compra(jose.id, 'REFUNDED', 91)
      // Una ficha dada de baja: sus compras siguen en la lista, así que también se encuentran.
      const baja = await prisma.customer.create({ data: { venueId: v.id, firstName: 'Lucía', active: false } })
      await compra(baja.id, 'ACTIVE', 80)
      for (const i of [1, 2, 3]) {
        const c = await prisma.customer.create({ data: { venueId: v.id, firstName: `Ana ${i}` } })
        await compra(c.id, 'ACTIVE', i)
      }
    }
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    for (const v of venues) {
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.venue.deleteMany({ where: { id: v } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('encuentra a quien no está en la primera página, y el total es el de la búsqueda', async () => {
    const sinBuscar = await getCustomerPurchases(venues[0], { limit: 3 })
    expect(sinBuscar.purchases.map(nombre)).toEqual(['Ana 1', 'Ana 2', 'Ana 3'])
    expect(sinBuscar.total).toBe(6)
    const r = await getCustomerPurchases(venues[0], { limit: 3, search: 'jose' })
    expect(r.purchases.map(nombre)).toEqual(['José', 'José'])
    expect(r).toMatchObject({ total: 2, totalPages: 1 })
  })

  it.each([
    ['nombre y apellido sin acentos', 'jose ibanez', 2],
    ['en mayúsculas', 'JOSÉ', 2],
    ['correo', 'jose0@itest', 2],
    ['teléfono escrito con espacios', '55 4345', 2],
    ['teléfono con lada', '+525543453965', 2],
    ['ficha dada de baja', 'lucia', 1],
    ['«%» es una letra, no un comodín', '%', 0],
    ['nadie', 'zzz', 0],
    ['sólo espacios: sin búsqueda', '   ', 6],
  ])('%s', async (_, search, cuantas) => {
    const r = await getCustomerPurchases(venues[0], { search })
    expect(r.purchases).toHaveLength(cuantas)
    expect(r.total).toBe(cuantas)
    expect(r.purchases.every(p => p.venueId === venues[0])).toBe(true)
  })

  it('se cruza con el estado y con la página', async () => {
    const r = await getCustomerPurchases(venues[0], { search: 'jose', status: ['REFUNDED', 'EXHAUSTED'] })
    expect(r.purchases.map(p => p.status)).toEqual(['REFUNDED'])
    const pagina2 = await getCustomerPurchases(venues[0], { search: 'ana', page: 2, limit: 2 })
    expect(pagina2.purchases.map(nombre)).toEqual(['Ana 3'])
    expect(pagina2).toMatchObject({ total: 3, totalPages: 2 })
  })
})
