/**
 * Integración (base REAL desechable) — hz:3a184f5b:D5: un paquete con una clase que no acepta paquetes (o borrada) no se ofrece
 * ni se vende en la caja, las reservas ni el kiosco. Lo ya cobrado (foto firmada de la caja) se entrega igual.
 *
 * Lo que un mock no ve: que el filtro «todas las clases» de Prisma (`every`) de verdad deja fuera el paquete con UNA clase apagada.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getAvailablePacks } from '@/services/dashboard/creditPack.public.service'
import { getCreditPacks } from '@/services/dashboard/creditPack.dashboard.service'
import { clasesQueNoAceptanPaquetes } from '@/services/credits/paqueteVendible'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { firmarFotoDelPaquete, leerFotoDelPaquete } from '@/services/shared/creditPacksOnPaidOrder'

const RUN = Date.now()

describe('D5 · paquete con una clase que no acepta paquetes (integración, base real)', () => {
  let orgId: string | undefined
  let venueId: string
  let staffId: string
  let staffVenueId: string
  let clienta: { id: string }
  let yoga: { id: string }
  let spinning: { id: string }
  let pack: { id: string }
  let n = 0

  const enLista = async () => (await getAvailablePacks(venueId)).map(p => p.id)
  const yogaAcepta = (si: boolean) => prisma.product.update({ where: { id: yoga.id }, data: { allowCreditRedemption: si } })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D5 paquete', email: `itest-d5-paquete-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST D5 paquete',
        slug: `itest-d5-paquete-${RUN}`,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
        status: 'TRIAL' as any,
      },
      select: { id: true },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-d5-${RUN}` } })
    const clase = (name: string) =>
      prisma.product.create({
        data: { venueId, sku: `D5-${name}-${RUN}`, name, type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
        select: { id: true },
      })
    yoga = await clase('Yoga')
    spinning = await clase('Spinning')
    const staff = await prisma.staff.create({
      data: { email: `itest-d5-paquete-${RUN}@test.com`, firstName: 'Ana', lastName: 'Caja' },
      select: { id: true },
    })
    staffId = staff.id
    staffVenueId = (await prisma.staffVenue.create({ data: { staffId, venueId, role: 'CASHIER' as any }, select: { id: true } })).id
    clienta = await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })
  })

  beforeEach(async () => {
    n += 1
    await prisma.product.updateMany({ where: { venueId }, data: { allowCreditRedemption: true, deletedAt: null, active: true } })
    pack = await prisma.creditPack.create({
      data: {
        venueId,
        name: `Yoga y Spinning ${n}`,
        price: new Prisma.Decimal(1500),
        validityDays: 30,
        items: {
          create: [
            { productId: yoga.id, quantity: 5 },
            { productId: spinning.id, quantity: 10 },
          ],
        },
      },
      select: { id: true },
    })
  })

  afterAll(async () => {
    if (!venueId) return
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
    await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await step(() => prisma.customer.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
    await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  it('con todas las clases aceptando paquetes, el paquete sale en la lista (regresión)', async () => {
    expect(await enLista()).toContain(pack.id)
  })

  it('🔴 con UNA clase que no acepta paquetes, la lista de la caja y de reservas no lo trae; al prenderla vuelve', async () => {
    await yogaAcepta(false)
    expect(await enLista()).not.toContain(pack.id)

    await yogaAcepta(true)
    expect(await enLista()).toContain(pack.id)
  })

  it('🔴 con una clase borrada, tampoco se ofrece', async () => {
    await prisma.product.update({ where: { id: yoga.id }, data: { deletedAt: new Date() } })
    expect(await enLista()).not.toContain(pack.id)
  })

  it('una clase desactivada («Disponible» apagado) no se vende EN LÍNEA, pero en la caja sí (se canjea en mostrador)', async () => {
    await prisma.product.update({ where: { id: yoga.id }, data: { active: false } })
    expect(await enLista()).not.toContain(pack.id) // Codex D5 r2 #2: la reserva en línea exige la clase activa
    const enCaja = (await getCreditPacks(venueId)).find(p => p.id === pack.id)!
    expect(clasesQueNoAceptanPaquetes(enCaja.items)).toEqual([]) // Codex D5 r1 #5
  })

  it('en la caja, la lista dice qué clase impide venderlo', async () => {
    await yogaAcepta(false)
    const enCaja = (await getCreditPacks(venueId)).find(p => p.id === pack.id)!
    expect(clasesQueNoAceptanPaquetes(enCaja.items)).toEqual([yoga.name])
  })

  it('🔴 la entrega SIN foto (caja vieja que ya cobró) se entrega igual: nunca se rechaza después de cobrar (Codex D5 r1 #1)', async () => {
    await yogaAcepta(false)
    const entregada = await sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId, { deliveryKey: `sin-foto-${n}` })
    expect((entregada as any).itemBalances).toHaveLength(2)
  })

  it('🔴 ya cobrado en una cuenta del carrito (sin foto, app vieja): se entrega, no se rechaza después de cobrar', async () => {
    await yogaAcepta(false)
    const entregada = await sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId, {
      deliveryKey: `en-orden-${n}`,
      cobradoEnOrden: true,
    })
    expect((entregada as any).itemBalances).toHaveLength(2)
  })

  it('🔴 lo ya cobrado con la foto firmada (caja sin red) se entrega aunque después apagaran la clase', async () => {
    const hoy = await prisma.creditPack.findUniqueOrThrow({ where: { id: pack.id }, include: { items: true } })
    const foto = leerFotoDelPaquete(firmarFotoDelPaquete(hoy))
    await yogaAcepta(false)

    const entregada = await sellPackInPerson(venueId, pack.id, clienta.id, staffVenueId, { deliveryKey: `foto-${n}`, foto })

    expect(Number(entregada.amountPaid)).toBe(1500)
    expect((entregada as any).itemBalances).toHaveLength(2)
  })
})
