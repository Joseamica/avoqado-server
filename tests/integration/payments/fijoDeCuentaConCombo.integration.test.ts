/**
 * hz:39c8d06e:D5 (founder, 11-dic: «B»), contra PostgreSQL real: un descuento FIJO de toda la cuenta (del catálogo, o el cupón fijo de la
 * TPV y de Mesas del POS) rebaja también el combo, como el POS y Square: nace «con promociones» y sin base, así que su reparto cuadra con lo
 * que guarda y la factura con IVA mezclado sale. Antes nacía «sin promociones» pero se topaba contra TODA la cuenta.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { addItemsToOrder, createOrderWithItems as crearEnTerminal, voidItems } from '@/services/tpv/order.tpv.service'
import { applyDiscountToOrder } from '@/services/dashboard/discountEngine.service'
import { applyCouponCode } from '@/services/tpv/discount.tpv.service'
import { descuentoDeCuentaPorRenglon } from '@/services/fiscal/descuentoPorRenglon'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_(?:[a-z0-9]+|cambio_r5)_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test_…), nunca av-db-25.')
}

const venueId = `d5combo-${randomUUID()}`
let staffId: string, staffVenueId: string, aId: string, bId: string, k1Id: string, k2Id: string

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'D5' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  // El negocio factura con IVA por producto (K2 va con tasa 0 %): sin esto la base no deja crear K2.
  await prisma.venueIvaPorProducto.create({ data: { venueId } })
  const categoria = (await prisma.menuCategory.create({ data: { venueId, name: 'X', slug: `x-${venueId}` } })).id
  const producto = async (sku: string, price: number, ivaTratamiento: 'IVA_16' | 'IVA_0') =>
    (await prisma.product.create({ data: { venueId, categoryId: categoria, name: sku, sku, price, ivaTratamiento } })).id
  aId = await producto('D5-A', 100, 'IVA_16')
  bId = await producto('D5-B', 100, 'IVA_16')
  // Las dos partes del combo, con IVA distinto: con eso la factura no puede repartir lo que un descuento no dejó constancia.
  k1Id = await producto('D5-K1', 50, 'IVA_16')
  k2Id = await producto('D5-K2', 50, 'IVA_0')
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderAction.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderPromotion.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.promotion.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.venueIvaPorProducto.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

/** MESERO · TPV SOLA → MESAS: A y B de $100 y, si `conCombo`, un combo de $100 (K1 $50 con IVA 16 %, K2 $50 con IVA 0 %). */
async function cuenta(conCombo = true) {
  const items = [
    { productId: aId, quantity: 1, unitPrice: 100 },
    { productId: bId, quantity: 1, unitPrice: 100 },
    ...(conCombo
      ? [
          { productId: k1Id, quantity: 1, unitPrice: 50 },
          { productId: k2Id, quantity: 1, unitPrice: 50 },
        ]
      : []),
  ]
  const total = items.reduce((s, i) => s + i.unitPrice, 0)
  const o = await crearEnTerminal(venueId, { items, staffId, taxAmount: 0, subtotal: total, total, tip: 0 } as any)
  if (conCombo) {
    const promo = await prisma.promotion.create({ data: { venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' } })
    const op = await prisma.orderPromotion.create({
      data: {
        orderId: o.id,
        promotionId: promo.id,
        instanceId: randomUUID(),
        snapshotJson: { name: 'Combo' },
        grossCents: 10000,
        discountCents: 0,
        netCents: 10000,
      },
    })
    await prisma.orderItem.updateMany({ where: { orderId: o.id, productId: { in: [k1Id, k2Id] } }, data: { orderPromotionId: op.id } })
  }
  return o.id
}
const deCuenta = (type: 'PERCENTAGE' | 'FIXED_AMOUNT', value: number) =>
  prisma.discount.create({
    data: {
      venueId,
      name: `${type === 'PERCENTAGE' ? `${value} %` : `$${value}`} ${randomUUID().slice(0, 6)}`,
      type,
      value,
      scope: 'ORDER',
      isStackable: true,
    },
  })
const aA = (value: number) =>
  prisma.discount.create({
    data: {
      venueId,
      name: `${value} % A ${randomUUID().slice(0, 6)}`,
      type: 'PERCENTAGE',
      value,
      scope: 'ITEM',
      targetItemIds: [aId],
      isStackable: true,
    },
  })
const aplicar = (orderId: string, discountId: string) => applyDiscountToOrder(orderId, discountId, staffVenueId, undefined, venueId)
const filaDe = (orderId: string, discountId: string) => prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId } })
const cabecera = async (orderId: string) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  return { subtotal: Number(o.subtotal), descuento: Number(o.discountAmount), total: Number(o.total) }
}

/** Lo que lee la factura: la cabecera, cada renglón con su IVA y cada fila con su reparto. Y que cada fila reparta lo que guarda. */
async function revisarFactura(orderId: string) {
  const orden = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { include: { product: { select: { ivaTratamiento: true } } } }, orderDiscounts: true },
  })
  for (const f of orden.orderDiscounts) {
    const r = f.reparto as { renglones: Record<string, number> }
    expect([f.name, Object.values(r.renglones).reduce((s, c) => s + c, 0)]).toEqual([f.name, Math.round(Number(f.amount) * 100)])
  }
  const factura = descuentoDeCuentaPorRenglon({
    cabeceraCents: Math.round(Number(orden.discountAmount) * 100),
    renglones: orden.items.map(i => ({
      llave: i.id,
      propioEnCabeceraCents: 0,
      vivo: { grupoIva: i.product!.ivaTratamiento, disponibleCents: Math.round(Number(i.total) * 100) },
    })),
    filas: orden.orderDiscounts.map(f => ({ amount: f.amount, reparto: f.reparto })),
  })
  expect(factura.motivos).toEqual([])
}

const fijoAl = (productId: string, value: number) =>
  prisma.discount.create({
    data: {
      venueId,
      name: `$${value} producto ${randomUUID().slice(0, 6)}`,
      type: 'FIXED_AMOUNT',
      value,
      scope: 'ITEM',
      targetItemIds: [productId],
      isStackable: true,
    },
  })
const importe = async (orderId: string, discountId: string) => Number((await filaDe(orderId, discountId)).amount)
const version = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version

describe('🔴 hz:39c8d06e:D5 «B» (founder, 11-dic) — un fijo de toda la cuenta rebaja también el combo y cuadra con su reparto', () => {
  it('la ficha: 50 % y $170 fijos ⇒ el fijo guarda $170 también sobre el combo y la mesa cobra $30; con 80 % a A cede el 80 % y queda en $0', async () => {
    const orderId = await cuenta()
    const cincuenta = await deCuenta('PERCENTAGE', 50)
    const fijo = await deCuenta('FIXED_AMOUNT', 170)
    const ochenta = await aA(80)
    expect(await aplicar(orderId, cincuenta.id)).toMatchObject({ success: true, amount: 100 })

    // Hoy: −$170 y la mesa cobra $30, pero el reparto sólo pone $100 (en A y B) y la factura no sale. Ahora $85 caen en el combo.
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 170 })
    expect((await filaDe(orderId, fijo.id)).reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: true, guardaLoQueCabe: true })
    expect(await importe(orderId, cincuenta.id)).toBe(100)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 270, total: 30 })
    await revisarFactura(orderId)

    // Hoy: la mesa quedaba en $0 con el combo sin rebaja en el reparto. Ahora cede el 80 % (el más nuevo) y todo cuadra.
    expect(await aplicar(orderId, ochenta.id)).toMatchObject({ success: true })
    expect(await importe(orderId, fijo.id)).toBe(170)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 300, total: 0 })
    await revisarFactura(orderId)
  })

  it('anular el platillo que cubría: el fijo baja a lo que de verdad reparte (el combo) y la factura sale', async () => {
    const orderId = await cuenta()
    expect(await aplicar(orderId, (await fijoAl(aId, 100)).id)).toMatchObject({ success: true, amount: 100 })
    const fijo = await deCuenta('FIXED_AMOUNT', 170)
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 170 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 270, total: 30 })

    const renglonB = await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId: bId } })
    await voidItems(venueId, orderId, {
      itemIds: [renglonB.id],
      reason: 'Error de captura',
      staffId,
      expectedVersion: await version(orderId),
    })
    expect(await importe(orderId, fijo.id)).toBe(100)
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 200, total: 0 })
    await revisarFactura(orderId)
  })

  it('una ronda nueva: el fijo conserva sus $170 y el 50 % se vuelve a calcular; todo cuadra', async () => {
    const orderId = await cuenta()
    const cincuenta = await deCuenta('PERCENTAGE', 50)
    await aplicar(orderId, cincuenta.id)
    const fijo = await deCuenta('FIXED_AMOUNT', 170)
    await aplicar(orderId, fijo.id)
    await addItemsToOrder(venueId, orderId, [{ productId: bId, quantity: 1 }], await version(orderId), true)
    expect(await importe(orderId, fijo.id)).toBe(170)
    expect(await importe(orderId, cincuenta.id)).toBe(150)
    expect(await cabecera(orderId)).toEqual({ subtotal: 400, descuento: 320, total: 80 })
    await revisarFactura(orderId)
  })

  it('regresión: sin combo en la cuenta, un fijo de $170 que cabe guarda $170', async () => {
    const orderId = await cuenta(false)
    const fijo = await deCuenta('FIXED_AMOUNT', 170)
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 170 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 170, total: 30 })
    await revisarFactura(orderId)
  })

  it('el cupón fijo (TPV y Mesas del POS) hace lo mismo: 50 % y luego el cupón de $170 ⇒ guarda $170 también sobre el combo y cobra $30', async () => {
    const orderId = await cuenta()
    await aplicar(orderId, (await deCuenta('PERCENTAGE', 50)).id)
    const cupon = await deCuenta('FIXED_AMOUNT', 170)
    const codigo = `D5${randomUUID().slice(0, 6).toUpperCase()}`
    await prisma.couponCode.create({ data: { discountId: cupon.id, code: codigo } })

    expect(await applyCouponCode(venueId, orderId, codigo, staffVenueId)).toMatchObject({ success: true, amount: 170, newOrderTotal: 30 })
    expect((await filaDe(orderId, cupon.id)).reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: true, guardaLoQueCabe: true })
    await revisarFactura(orderId)
  })
})
