/**
 * Integración (base REAL) · hz:3a184f5b:D6: las clases de un paquete no cambian de lugar al redimir una.
 *
 * Sin orden explícito, Postgres regresa al final la fila recién actualizada: la lista se movía debajo del dedo y el segundo
 * «Redimir» en el mismo lugar caía en otra clase.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getCustomerPurchases, redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { lookupCustomerCredits } from '@/services/dashboard/creditPack.public.service'
import { getCustomerCreditsById } from '@/services/mobile/creditPack.mobile.service'
import { getCustomerPortal } from '@/services/public/customerPortal.public.service'

const RUN = Date.now()

describe('hz:3a184f5b:D6 · el orden de las clases de un paquete (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let puestoId: string
  let clienta: string

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Orden Saldos', email: `itest-orden-saldos-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Orden Saldos',
        slug: `itest-orden-saldos-${RUN}`,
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
    staffId = (
      await prisma.staff.create({ data: { email: `itest-orden-saldos-${RUN}@staff.com`, firstName: 'Lupita', lastName: 'Prueba' } })
    ).id
    // `CreditTransaction.createdById` apunta al puesto (StaffVenue), no a la persona.
    puestoId = (await prisma.staffVenue.create({ data: { staffId, venueId: venue.id, role: 'MANAGER' } })).id
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Clases', slug: `clases-orden-${RUN}` } })
    const productos: string[] = []
    for (const name of ['Yoga', 'Pilates', 'Barre']) {
      const p = await prisma.product.create({
        data: {
          venueId: venue.id,
          sku: `ORDEN-${name}-${RUN}`,
          name,
          type: 'CLASS',
          categoryId: category.id,
          price: new Prisma.Decimal(200),
          allowCreditRedemption: true,
        },
      })
      productos.push(p.id)
    }
    clienta = (await prisma.customer.create({ data: { venueId: venue.id, firstName: 'Ana' } })).id
    const pack = await prisma.creditPack.create({ data: { venueId: venue.id, name: 'Mixto', price: new Prisma.Decimal(1500) } })
    await prisma.creditPackPurchase.create({
      data: {
        venueId: venue.id,
        customerId: clienta,
        creditPackId: pack.id,
        amountPaid: new Prisma.Decimal(1500),
        itemBalances: { create: productos.map(productId => ({ productId, originalQuantity: 5, remainingQuantity: 5 })) },
      },
    })
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      const v = venueId
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId: v } } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.product.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.staffVenue.deleteMany({ where: { venueId: v } }))
      await step(() => prisma.venue.deleteMany({ where: { id: v } }))
    }
    if (staffId) await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('redimir la primera clase no la mueve en ninguna de las listas: un segundo «Redimir» en el mismo lugar cae en la misma clase', async () => {
    const listas = async () => ({
      panel: (await getCustomerPurchases(venueId!, { customerId: clienta })).purchases[0].itemBalances.map(b => b.id),
      pos: (await getCustomerCreditsById(venueId!, clienta)).purchases[0].itemBalances.map(b => b.id),
      reservas: (await lookupCustomerCredits(venueId!, clienta)).purchases[0].itemBalances.map(b => b.id),
      miCuenta: (await getCustomerPortal(venueId!, clienta)).credits.purchases[0].itemBalances.map((b: { id: string }) => b.id),
    })

    const antes = await listas()
    expect(antes.panel).toHaveLength(3)
    const primera = antes.panel[0]

    await redeemItemManually(venueId!, primera, puestoId, 'prueba')
    expect(await listas()).toEqual(antes)

    await redeemItemManually(venueId!, (await listas()).panel[0], puestoId, 'prueba')
    const saldos = await prisma.creditItemBalance.findMany({ where: { id: { in: antes.panel } } })
    expect(Object.fromEntries(saldos.map(s => [s.id, s.remainingQuantity]))).toEqual({
      [primera]: 3,
      [antes.panel[1]]: 5,
      [antes.panel[2]]: 5,
    })
  })
})
