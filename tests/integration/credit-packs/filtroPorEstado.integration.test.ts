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
