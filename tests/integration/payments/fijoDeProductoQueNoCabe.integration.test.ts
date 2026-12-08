/**
 * hz:2a215c44:D1, contra PostgreSQL real: un descuento FIJO de producto o categoría del motor guarda lo que le cabe a sus productos
 * (como un %, D5) y se recalcula dentro de su ámbito hasta su valor: al liberar lugar vuelve a lo suyo. Antes guardaba su importe
 * aunque sus productos ya estuvieran rebajados: la cuenta se veía más baja y su reparto quedaba incompleto (la factura no cuadra).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { addItemsToOrder, createOrderWithItems as crearEnTerminal, voidItems } from '@/services/tpv/order.tpv.service'
import { applyAutomaticDiscounts, applyDiscountToOrder, removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'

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

const venueId = `d1fijo-${randomUUID()}`
let staffId: string, staffVenueId: string, categoriaX: string, aId: string, bId: string, cId: string, dId: string

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'D1' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  categoriaX = (await prisma.menuCategory.create({ data: { venueId, name: 'X', slug: `x-${venueId}` } })).id
  const y = (await prisma.menuCategory.create({ data: { venueId, name: 'Y', slug: `y-${venueId}` } })).id
  const producto = async (categoryId: string, sku: string) =>
    (await prisma.product.create({ data: { venueId, categoryId, name: sku, sku, price: 100 } })).id
  aId = await producto(categoriaX, 'D1F-A')
  bId = await producto(categoriaX, 'D1F-B')
  cId = await producto(y, 'D1F-C')
  dId = await producto(y, 'D1F-D')
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderAction.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

/** Una cuenta abierta en la terminal con un renglón de $100 por producto. */
async function cuenta(productos: string[]) {
  const o = await crearEnTerminal(venueId, {
    items: productos.map(productId => ({ productId, quantity: 1, unitPrice: 100 })),
    staffId,
    taxAmount: 0,
    subtotal: 100 * productos.length,
    total: 100 * productos.length,
    tip: 0,
  } as any)
  return o.id
}
const descuento = (
  type: 'PERCENTAGE' | 'FIXED_AMOUNT',
  value: number,
  a: { producto?: string; categoria?: string },
  extra: Record<string, unknown> = {},
) =>
  prisma.discount.create({
    data: {
      venueId,
      name: `${type === 'PERCENTAGE' ? `${value} %` : `$${value}`} ${randomUUID().slice(0, 6)}`,
      type,
      value,
      scope: a.producto ? 'ITEM' : 'CATEGORY',
      targetItemIds: a.producto ? [a.producto] : [],
      targetCategoryIds: a.categoria ? [a.categoria] : [],
      isStackable: true,
      ...extra,
    },
  })
const aplicar = (orderId: string, discountId: string) => applyDiscountToOrder(orderId, discountId, staffVenueId, undefined, venueId)
const filaDe = (orderId: string, discountId: string) => prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId } })
const importe = async (orderId: string, discountId: string) => Number((await filaDe(orderId, discountId)).amount)
/** Lo que la fila de verdad pone en sus renglones (lo que lee la factura), en pesos. */
const repartido = async (orderId: string, discountId: string) => {
  const r = (await filaDe(orderId, discountId)).reparto as { renglones: Record<string, number> }
  return Object.values(r.renglones).reduce((s, c) => s + c, 0) / 100
}
const renglonDe = (orderId: string, productId: string) => prisma.orderItem.findFirstOrThrow({ where: { orderId, productId } })
const version = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version
const cabecera = async (orderId: string) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  return { subtotal: Number(o.subtotal), descuento: Number(o.discountAmount), total: Number(o.total) }
}
const ronda = async (orderId: string, productId: string) =>
  addItemsToOrder(venueId, orderId, [{ productId, quantity: 1 }], await version(orderId))
const quitar = async (orderId: string, discountId: string) =>
  removeDiscountFromOrder(orderId, (await filaDe(orderId, discountId)).id, staffId, venueId)

describe('🔴 hz:2a215c44:D1 — un fijo de producto guarda lo que le cabe y vuelve a lo suyo al liberar lugar', () => {
  it('la ficha: A y C de $100, 100 % a A y luego $50 fijo a A ⇒ se rechaza sin fila ni uso y la cuenta queda en $100 (hoy $50)', async () => {
    const orderId = await cuenta([aId, cId])
    const cien = await descuento('PERCENTAGE', 100, { producto: aId })
    const fijo = await descuento('FIXED_AMOUNT', 50, { producto: aId })
    expect(await aplicar(orderId, cien.id)).toMatchObject({ success: true, amount: 100 })

    expect(await aplicar(orderId, fijo.id)).toMatchObject({
      success: false,
      error: `El descuento "${fijo.name}" no rebaja nada en esta cuenta, así que no se aplicó`,
    })
    expect(await prisma.orderDiscount.count({ where: { orderId, discountId: fijo.id } })).toBe(0)
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: fijo.id } })).currentUses).toBe(0)
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })
  })

  it('cabe una parte: 70 % a A y $50 fijo a A ⇒ el fijo guarda $30 y lo reparte; una ronda no lo mueve; quitar el 70 % ⇒ vuelve a $50', async () => {
    const orderId = await cuenta([aId, cId])
    const setenta = await descuento('PERCENTAGE', 70, { producto: aId })
    const fijo = await descuento('FIXED_AMOUNT', 50, { producto: aId })
    await aplicar(orderId, setenta.id)

    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 30 })
    expect(await importe(orderId, fijo.id)).toBe(30)
    expect(await repartido(orderId, fijo.id)).toBe(30)
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })

    await ronda(orderId, dId)
    expect(await importe(orderId, fijo.id)).toBe(30)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })

    await quitar(orderId, setenta.id)
    expect(await importe(orderId, fijo.id)).toBe(50)
    expect(await repartido(orderId, fijo.id)).toBe(50)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 50, total: 250 })
  })

  it('control — un fijo que cabe entero guarda lo mismo que hoy, y otra pieza del producto no lo pasa de su valor', async () => {
    const orderId = await cuenta([aId, cId])
    const fijo = await descuento('FIXED_AMOUNT', 150, { producto: aId })
    // Una sola A de $100: un fijo de $150 rebaja $100 (como hoy). Con otra A llega a su valor, $150, nunca más.
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 100 })
    await ronda(orderId, aId)
    expect(await importe(orderId, fijo.id)).toBe(150)
    expect(await repartido(orderId, fijo.id)).toBe(150)
    await ronda(orderId, aId)
    expect(await importe(orderId, fijo.id)).toBe(150)
    expect(await cabecera(orderId)).toEqual({ subtotal: 400, descuento: 150, total: 250 })
  })

  it('el tope del catálogo vale también al recalcular: fijo $150 con tope $120 en dos A ⇒ $120', async () => {
    const orderId = await cuenta([aId, aId])
    const fijo = await descuento('FIXED_AMOUNT', 150, { producto: aId }, { maxDiscountAmount: 120 })
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 120 })
    await ronda(orderId, aId)
    expect(await importe(orderId, fijo.id)).toBe(120)
  })

  it('de categoría y al anular: $50 fijo a X con 100 % a A; anular A no lo borra y queda sobre B', async () => {
    const orderId = await cuenta([aId, bId, cId])
    const cien = await descuento('PERCENTAGE', 100, { producto: aId })
    const fijo = await descuento('FIXED_AMOUNT', 150, { categoria: categoriaX })
    await aplicar(orderId, cien.id)
    // A y B valen $200, pero A ya está regalada: sólo caben los $100 de B (hoy guardaba $150 y la cuenta se veía en $50).
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 100 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 200, total: 100 })

    await voidItems(venueId, orderId, {
      itemIds: [(await renglonDe(orderId, aId)).id],
      reason: 'Error de captura',
      staffId,
      expectedVersion: await version(orderId),
    })
    expect(await importe(orderId, fijo.id)).toBe(100)
    expect(await repartido(orderId, fijo.id)).toBe(100)
    expect((await cabecera(orderId)).total).toBe(100)
  })

  // Codex r1 #1: al anular B el fijo volvía a crecer sobre A y le quitaba el lugar al 2×1 (congelado, más nuevo): la cuenta quedaba en $150
  // y la factura veía $50 sin renglón. Lo congelado se sirve primero; el fijo se acomoda en lo que queda.
  it('Codex r1 #1: $100 fijo a X (A y B) y «compra C, A al 50 %»; anular B ⇒ el fijo baja a $50 y la cuenta queda en $200', async () => {
    const orderId = await cuenta([aId, bId, cId, dId])
    const fijo = await descuento('FIXED_AMOUNT', 100, { categoria: categoriaX })
    const dosPorUno = await prisma.discount.create({
      data: {
        venueId,
        name: `C y A al 50 % ${randomUUID().slice(0, 6)}`,
        type: 'PERCENTAGE',
        value: 50,
        scope: 'QUANTITY',
        buyQuantity: 1,
        getQuantity: 1,
        getDiscountPercent: 50,
        buyItemIds: [cId],
        getItemIds: [aId],
        isStackable: true,
      },
    })
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 100 })
    expect(await aplicar(orderId, dosPorUno.id)).toMatchObject({ success: true, amount: 50 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 400, descuento: 150, total: 250 })

    await voidItems(venueId, orderId, {
      itemIds: [(await renglonDe(orderId, bId)).id],
      reason: 'Error de captura',
      staffId,
      expectedVersion: await version(orderId),
    })
    expect(await importe(orderId, dosPorUno.id)).toBe(50)
    expect(await repartido(orderId, dosPorUno.id)).toBe(50)
    expect(await importe(orderId, fijo.id)).toBe(50)
    expect(await repartido(orderId, fijo.id)).toBe(50)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })

    // Sin el 2×1, el fijo vuelve a sus $100 sobre A.
    await quitar(orderId, dosPorUno.id)
    expect(await importe(orderId, fijo.id)).toBe(100)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })
  })

  it('lote automático: 100 % a A y $50 fijo a A automáticos ⇒ el fijo nace en $0 (cuenta $100) y al quitar el 100 % vale $50', async () => {
    const orderId = await cuenta([aId, cId])
    const auto = { isAutomatic: true, isStackable: true }
    const cien = await descuento('PERCENTAGE', 100, { producto: aId }, { priority: 2, ...auto })
    const fijo = await descuento('FIXED_AMOUNT', 50, { producto: aId }, { priority: 1, ...auto })
    try {
      await applyAutomaticDiscounts(orderId, staffVenueId, venueId)
      expect(await importe(orderId, cien.id)).toBe(100)
      expect(await importe(orderId, fijo.id)).toBe(0)
      expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })

      await quitar(orderId, cien.id)
      expect(await importe(orderId, fijo.id)).toBe(50)
      expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 50, total: 150 })
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [cien.id, fijo.id] } }, data: { active: false } })
    }
  })
})
