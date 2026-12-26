/**
 * Tarjeta de sellos, fase 1 (spec 2026-12-02 §5.1-5.2), contra Postgres real: «qué da sello» (una venta sella una vez si trae al menos
 * un renglón de la lista; sin lista, como siempre) y el premio que nace congela su parte (`StampReward.parts`) con la foto de la
 * categoría. El Cambio sigue sin sello.
 */
import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'

// El aviso al pase y el correo del primer sello son fire-and-forget hacia afuera: aquí no aportan y dejarían trabajo vivo.
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
// earnPoints exige el plan con lealtad; aquí sólo importa el sello.
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(async () => true),
}))

import { grantStamp } from '@/services/wallet/stampLedger.service'
import { earnPoints } from '@/services/dashboard/loyalty.dashboard.service'
import { leerPartes } from '@/services/wallet/partesDelPremio'

const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
let orgId: string | undefined
const venueIds: string[] = []
let n = 0

async function categoria(venueId: string, nombre: string) {
  return prisma.menuCategory.create({ data: { venueId, name: nombre, slug: `${nombre.toLowerCase()}-${sello}-${++n}` } })
}

async function producto(venueId: string, categoryId: string, nombre: string) {
  return prisma.product.create({
    data: { venueId, sku: `SKU-${sello}-${++n}`, name: nombre, categoryId, price: new Prisma.Decimal(50) },
  })
}

/** Un negocio con Café (Americano, Latte) y Pan (Concha), su programa de sellos y una clienta. */
async function negocio(programa: Partial<Prisma.LoyaltyConfigUncheckedCreateInput> = {}) {
  const v = await prisma.venue.create({
    data: {
      name: `itest-selloregla-${sello}-${++n}`,
      slug: `itest-selloregla-${sello}-${n}`,
      organizationId: orgId!,
      timezone: 'America/Mexico_City',
    },
  })
  venueIds.push(v.id)
  const cafe = await categoria(v.id, 'Café')
  const pan = await categoria(v.id, 'Pan')
  const americano = await producto(v.id, cafe.id, 'Americano')
  const latte = await producto(v.id, cafe.id, 'Latte')
  const concha = await producto(v.id, pan.id, 'Concha')
  await prisma.loyaltyConfig.create({
    data: {
      venueId: v.id,
      active: false, // sólo sellos: los puntos no escriben nada
      stampsEnabled: true,
      stampsRequired: 8,
      maxStampsPerDay: 0,
      stampRewardLabel: 'Un café gratis',
      ...programa,
    },
  })
  const c = await prisma.customer.create({ data: { venueId: v.id, firstName: `Regla ${n}` } })
  return { venueId: v.id, customerId: c.id, cafe, pan, americano, latte, concha }
}

/** Regla «una categoría da sello»: la lista y su foto, como la guarda la configuración. */
const reglaDeCafe = (cafeId: string, foto: string[]) => ({ stampEarnCategoryIds: [cafeId], stampEarnCategoryProductIds: foto })

async function venta(venueId: string, renglones: { productId: string; categoryName: string; quantity?: number }[]): Promise<string> {
  const o = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `ORD-SELLOREGLA-${sello}-${++n}`,
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      items: {
        create: renglones.map(r => {
          const quantity = r.quantity ?? 1
          return { productId: r.productId, categoryName: r.categoryName, quantity, unitPrice: 50, total: 50 * quantity, taxAmount: 0 }
        }),
      },
    },
  })
  return o.id
}

const asientos = (venueId: string, orderId: string) =>
  prisma.stampEvent.findMany({
    where: { venueId, orderId, type: 'EARN' },
    orderBy: { part: 'asc' },
    select: { part: true, quantity: true },
    take: 20,
  })

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST SelloRegla ${sello}`, email: `itest-selloregla-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA: un filtro vacío borraría tablas enteras.
  if (!orgId) return
  for (const venueId of venueIds) {
    if (!venueId) continue
    await prisma.walletPassOutbox.deleteMany({ where: { venueId } })
    await prisma.loyaltyPromotionUse.deleteMany({ where: { venueId } })
    await prisma.stampReward.deleteMany({ where: { venueId } })
    await prisma.stampEvent.deleteMany({ where: { venueId } })
    await prisma.stampCard.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('qué da sello (Postgres real)', () => {
  it('con regla de una categoría, una venta sólo de pan no sella', async () => {
    const t = await negocio()
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: reglaDeCafe(t.cafe.id, [t.americano.id, t.latte.id]) })
    const orderId = await venta(t.venueId, [{ productId: t.concha.id, categoryName: 'Pan', quantity: 2 }])

    const r = await grantStamp(t.venueId, t.customerId, orderId)

    expect(r).toEqual({ granted: false, reason: 'NOT_QUALIFYING' })
    expect(await asientos(t.venueId, orderId)).toHaveLength(0)
    expect(await prisma.stampCard.count({ where: { venueId: t.venueId, customerId: t.customerId } })).toBe(0)
  })

  it('una venta con dos cafés sella una vez', async () => {
    const t = await negocio()
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: reglaDeCafe(t.cafe.id, [t.americano.id, t.latte.id]) })
    const orderId = await venta(t.venueId, [
      { productId: t.americano.id, categoryName: 'Café' },
      { productId: t.latte.id, categoryName: 'Café' },
      { productId: t.concha.id, categoryName: 'Pan' },
    ])

    const r = await grantStamp(t.venueId, t.customerId, orderId)

    expect(r).toMatchObject({ granted: true, stampsAdded: 1, stampsEarned: 1, stampsRequired: 8 })
    expect(await asientos(t.venueId, orderId)).toEqual([{ part: 0, quantity: 1 }])
  })

  it('🔴 hz:dffff673:D1: un café por peso con 100 % de descuento no sella aunque se pague otra cosa; vendido, sí', async () => {
    const t = await negocio()
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: reglaDeCafe(t.cafe.id, [t.americano.id, t.latte.id]) })
    const orderId = await venta(t.venueId, [
      { productId: t.americano.id, categoryName: 'Café' },
      { productId: t.concha.id, categoryName: 'Pan' },
    ])
    const cafe = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: t.americano.id } })
    const porPeso = (discountAmount: number) =>
      prisma.orderItem.update({ where: { id: cafe.id }, data: { unitPrice: 100.01, weightQuantity: 0.333, total: 33.3, discountAmount } })

    await porPeso(33.3)
    expect(await grantStamp(t.venueId, t.customerId, orderId)).toEqual({ granted: false, reason: 'NOT_QUALIFYING' })
    await porPeso(0)
    expect(await grantStamp(t.venueId, t.customerId, orderId)).toMatchObject({ granted: true, stampsAdded: 1 })
  })

  it('sin regla todo da sello como hoy', async () => {
    const t = await negocio()
    const orderId = await venta(t.venueId, [{ productId: t.concha.id, categoryName: 'Pan' }])

    expect(await grantStamp(t.venueId, t.customerId, orderId)).toMatchObject({ granted: true, stampsAdded: 1 })
    expect(await asientos(t.venueId, orderId)).toEqual([{ part: 0, quantity: 1 }])
  })

  it('el premio que nace congela su parte con la foto', async () => {
    const t = await negocio({ stampRewardType: 'FREE_PRODUCT' })
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: { stampRewardCategoryId: t.cafe.id } })
    await prisma.stampCard.create({ data: { venueId: t.venueId, customerId: t.customerId, cycle: 1, stampsEarned: 7, stampsRequired: 8 } })
    const orderId = await venta(t.venueId, [{ productId: t.concha.id, categoryName: 'Pan' }])

    const r = await grantStamp(t.venueId, t.customerId, orderId)

    expect(r).toMatchObject({ granted: true, completed: true })
    const premio = await prisma.stampReward.findUniqueOrThrow({ where: { id: r.rewardId! } })
    const partes = leerPartes(premio.parts)
    expect(partes).toEqual([{ tipo: 'CATEGORIA', categoryId: t.cafe.id, nombre: 'Café', productIds: expect.any(Array) }])
    // La foto: los productos que HOY están en la categoría (sin el pan).
    const foto = partes![0].tipo === 'CATEGORIA' ? partes![0].productIds : []
    expect([...foto].sort()).toEqual([t.americano.id, t.latte.id].sort())
    // Cambiar la configuración después no toca el premio que ya nació.
    await prisma.product.update({ where: { id: t.latte.id }, data: { categoryId: t.pan.id } })
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: { stampRewardCategoryId: null } })
    expect((await prisma.stampReward.findUniqueOrThrow({ where: { id: r.rewardId! } })).parts).toEqual(premio.parts)
  })

  it('por el cobro real (earnPoints, con la configuración que ya trae): la venta que no califica da 0 sellos y la que sí, 1', async () => {
    const t = await negocio()
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: reglaDeCafe(t.cafe.id, [t.americano.id, t.latte.id]) })
    const soloPan = await venta(t.venueId, [{ productId: t.concha.id, categoryName: 'Pan', quantity: 2 }])
    const conCafe = await venta(t.venueId, [
      { productId: t.americano.id, categoryName: 'Café' },
      { productId: t.concha.id, categoryName: 'Pan' },
    ])

    await earnPoints(t.venueId, t.customerId, 100, soloPan)
    expect(await asientos(t.venueId, soloPan)).toHaveLength(0)
    expect(await prisma.stampCard.count({ where: { venueId: t.venueId, customerId: t.customerId } })).toBe(0)

    // La misma clienta, el mismo negocio y la misma regla: la venta con café sí sella (la prueba no puede pasar en vacío).
    await earnPoints(t.venueId, t.customerId, 100, conCafe)
    expect(await asientos(t.venueId, conCafe)).toEqual([{ part: 0, quantity: 1 }])
    expect(await asientos(t.venueId, soloPan)).toHaveLength(0)
  })

  it('el Cambio sigue sin sello', async () => {
    const t = await negocio()
    await prisma.loyaltyConfig.update({ where: { venueId: t.venueId }, data: reglaDeCafe(t.cafe.id, [t.americano.id, t.latte.id]) })
    const cambio = await venta(t.venueId, [{ productId: t.americano.id, categoryName: 'Café' }])
    const normal = await venta(t.venueId, [{ productId: t.americano.id, categoryName: 'Café' }])

    // La venta nueva de un cambio pide `skipStamp`: aunque traiga café, no sella.
    await earnPoints(t.venueId, t.customerId, 100, cambio, undefined, { skipStamp: true })
    expect(await asientos(t.venueId, cambio)).toHaveLength(0)

    // La misma venta sin ser un cambio, sí.
    await earnPoints(t.venueId, t.customerId, 100, normal)
    expect(await asientos(t.venueId, normal)).toEqual([{ part: 0, quantity: 1 }])
  })
})
