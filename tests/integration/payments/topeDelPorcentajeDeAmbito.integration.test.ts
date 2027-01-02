/**
 * D5 y D6 (hz:518a5782), contra PostgreSQL real.
 * D5: un % de producto o categoría guarda lo que le cabe a SUS renglones (la regla del recálculo, D1), no lo que le cabe a la cuenta;
 *     si cabe $0 se guarda en $0 y crece al liberar lugar; al anular un renglón sobrevive mientras su ámbito siga lleno y le quede otro.
 * D6: un cupón de producto o categoría sobre una cuenta abierta de la TPV se rechaza como en la venta nueva y la tienda.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { addItemsToOrder, createOrderWithItems as crearEnTerminal, voidItems } from '@/services/tpv/order.tpv.service'
import { applyCouponCode } from '@/services/tpv/discount.tpv.service'
import { applyAutomaticDiscounts, applyDiscountToOrder, removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'
import { CUPON_DIRIGIDO_EN_CAJA } from '@/services/shared/cuponDeLaVenta'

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

const venueId = `d5d6-${randomUUID()}`
let staffId: string, staffVenueId: string, categoriaX: string, aId: string, bId: string, cId: string, dId: string

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'D5' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  categoriaX = (await prisma.menuCategory.create({ data: { venueId, name: 'X', slug: `x-${venueId}` } })).id
  const y = (await prisma.menuCategory.create({ data: { venueId, name: 'Y', slug: `y-${venueId}` } })).id
  const producto = async (categoryId: string, sku: string) =>
    (await prisma.product.create({ data: { venueId, categoryId, name: sku, sku, price: 100 } })).id
  aId = await producto(categoriaX, 'D5-A')
  bId = await producto(categoriaX, 'D5-B')
  cId = await producto(y, 'D5-C')
  dId = await producto(y, 'D5-D')
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderAction.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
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
const porcentaje = (value: number, a: { producto?: string; categoria?: string }, extra: Record<string, unknown> = {}) =>
  prisma.discount.create({
    data: {
      venueId,
      name: `${value} % ${randomUUID().slice(0, 6)}`,
      type: 'PERCENTAGE',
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
const renglonDe = (orderId: string, productId: string) => prisma.orderItem.findFirstOrThrow({ where: { orderId, productId } })
const version = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })).version
const cabecera = async (orderId: string) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  return { subtotal: Number(o.subtotal), descuento: Number(o.discountAmount), total: Number(o.total) }
}
const anular = async (orderId: string, productId: string) =>
  voidItems(venueId, orderId, {
    itemIds: [(await renglonDe(orderId, productId)).id],
    reason: 'Error de captura',
    staffId,
    expectedVersion: await version(orderId),
  })
const ronda = async (orderId: string, productId: string) =>
  addItemsToOrder(venueId, orderId, [{ productId, quantity: 1 }], await version(orderId))

describe('🔴 D5: un % de ámbito guarda lo que le cabe a sus renglones', () => {
  it('la ficha: A y C de $100, 80 % a A y otro 80 % de su categoría ⇒ el segundo guarda $20 y la cuenta queda en $100 (hoy $80 y $40)', async () => {
    const orderId = await cuenta([aId, cId])
    const ochentaA = await porcentaje(80, { producto: aId })
    const ochentaX = await porcentaje(80, { categoria: categoriaX })
    expect(await aplicar(orderId, ochentaA.id)).toMatchObject({ success: true, amount: 80 })

    expect(await aplicar(orderId, ochentaX.id)).toMatchObject({ success: true, amount: 20 })
    const a = await renglonDe(orderId, aId)
    expect(Number((await filaDe(orderId, ochentaX.id)).amount)).toBe(20)
    expect((await filaDe(orderId, ochentaX.id)).reparto).toMatchObject({ renglones: { [a.id]: 2000 } })
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })

    // La siguiente ronda (otro producto fuera de los dos ámbitos) ya no la mueve.
    await ronda(orderId, dId)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })
  })

  // Codex r1 #2: una fila de $0 nacida a mano, con la respuesta perdida, salía «rechazada» en la cola aunque había gastado su uso.
  it('a mano, cabe $0: 100 % a A y luego 80 % a A ⇒ se rechaza como en el POS (D18), sin fila ni uso; la cuenta no cambia', async () => {
    const orderId = await cuenta([aId, cId])
    const cien = await porcentaje(100, { producto: aId })
    const ochenta = await porcentaje(80, { producto: aId })
    await aplicar(orderId, cien.id)

    expect(await aplicar(orderId, ochenta.id)).toMatchObject({
      success: false,
      error: `El descuento "${ochenta.name}" no rebaja nada en esta cuenta, así que no se aplicó`,
    })
    expect(await prisma.orderDiscount.count({ where: { orderId, discountId: ochenta.id } })).toBe(0)
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: ochenta.id } })).currentUses).toBe(0)
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })
  })

  // Codex r2 #1 de D4: con el tope, anular B borraba el 80 % entero aunque seguía valiendo para A.
  it.each([
    ['sin ronda en medio', false, { anular: 100, quitar: 120 }],
    ['con una ronda en medio (hoy en develop también se perdía)', true, { anular: 200, quitar: 220 }],
  ])('anular B (%s): el 80 % de A y B sobrevive en $0 y vuelve sobre A al quitar el 100 %', async (_caso, conRonda, esperado) => {
    const orderId = await cuenta([aId, bId, cId])
    const cien = await porcentaje(100, { producto: aId })
    const ochentaX = await porcentaje(80, { categoria: categoriaX })
    await aplicar(orderId, cien.id)
    // A y B: $160 de 80 %, pero A ya está regalada: sólo caben los $100 de B (hoy guardaba $160 y la cuenta se veía en $40).
    expect(await aplicar(orderId, ochentaX.id)).toMatchObject({ success: true, amount: 100 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 200, total: 100 })
    if (conRonda) await ronda(orderId, dId)

    await anular(orderId, bId)
    expect((await cabecera(orderId)).total).toBe(esperado.anular)
    expect(Number((await filaDe(orderId, ochentaX.id)).amount)).toBe(0)

    await removeDiscountFromOrder(orderId, (await filaDe(orderId, cien.id)).id, staffId, venueId)
    expect(Number((await filaDe(orderId, ochentaX.id)).amount)).toBe(80)
    expect((await cabecera(orderId)).total).toBe(esperado.quitar)
  })

  // Codex r2 #2 de D4 (la tienda con premio), por el mismo mecanismo: el lote automático no descarta un % que hoy no cabe.
  it('lote automático: fijo $20 a A, 80 % de A y B, 5 % a A ⇒ el 5 % nace en $0 ($120; hoy $115) y al quitar el fijo vale $5 ($135)', async () => {
    const orderId = await cuenta([aId, bId, cId])
    const auto = { isAutomatic: true, isStackable: true }
    const fijo = await prisma.discount.create({
      data: { venueId, name: 'Fijo A', type: 'FIXED_AMOUNT', value: 20, scope: 'ITEM', targetItemIds: [aId], priority: 3, ...auto },
    })
    const ochenta = await porcentaje(80, { categoria: categoriaX }, { priority: 2, ...auto })
    const cinco = await porcentaje(5, { producto: aId }, { priority: 1, ...auto })
    try {
      // El ahorro que responde el lote sigue sumando lo evaluado (decisión ya tomada, `discountMoney.atomic`); lo guardado es lo que manda.
      await applyAutomaticDiscounts(orderId, staffVenueId, venueId)
      expect(Number((await filaDe(orderId, fijo.id)).amount)).toBe(20)
      expect(Number((await filaDe(orderId, ochenta.id)).amount)).toBe(160)
      expect(Number((await filaDe(orderId, cinco.id)).amount)).toBe(0)
      expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 180, total: 120 })

      await removeDiscountFromOrder(orderId, (await filaDe(orderId, fijo.id)).id, staffId, venueId)
      expect(Number((await filaDe(orderId, cinco.id)).amount)).toBe(5)
      expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 165, total: 135 })
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [fijo.id, ochenta.id, cinco.id] } }, data: { active: false } })
    }
  })

  // Codex r5: al aplicar, las filas viejas se reparten con sus centavos guardados; la ronda las reparte desde el precio de cada renglón y
  // podía mover un centavo (el 50 % bajaba de $65.00 a $64.99 al agregar un producto ajeno). Se guarda lo que la ronda le dará.
  it('Codex r5: A y B de $100 y C de $99.90 con 95 % a B, 25 % de los tres y 50 % de A y B ⇒ una ronda ajena no cambia ningún descuento', async () => {
    const w = (await prisma.menuCategory.create({ data: { venueId, name: 'W', slug: `w-${venueId}` } })).id
    const producto = async (sku: string, price: number) =>
      (await prisma.product.create({ data: { venueId, categoryId: w, name: sku, sku, price } })).id
    const [a, b, c] = [await producto('R5-A', 100), await producto('R5-B', 100), await producto('R5-C', 99.9)]
    const o = await crearEnTerminal(venueId, {
      items: [
        { productId: a, quantity: 1, unitPrice: 100 },
        { productId: b, quantity: 1, unitPrice: 100 },
        { productId: c, quantity: 1, unitPrice: 99.9 },
      ],
      staffId,
      taxAmount: 0,
      subtotal: 299.9,
      total: 299.9,
      tip: 0,
    } as any)
    const noventaYCincoB = await porcentaje(95, { producto: b })
    const veinticinco = await porcentaje(25, { categoria: w })
    const cincuentaAB = await prisma.discount.create({
      data: { venueId, name: '50 % A y B', type: 'PERCENTAGE', value: 50, scope: 'ITEM', targetItemIds: [a, b], isStackable: true },
    })
    for (const d of [noventaYCincoB, veinticinco, cincuentaAB]) expect(await aplicar(o.id, d.id)).toMatchObject({ success: true })
    const importes = async () =>
      (await prisma.orderDiscount.findMany({ where: { orderId: o.id }, orderBy: { id: 'asc' } })).map(f => Number(f.amount))
    const antes = { importes: await importes(), total: (await cabecera(o.id)).total }
    // Cada fila reparte exactamente lo que guarda (no queda dinero sin repartir).
    for (const f of await prisma.orderDiscount.findMany({ where: { orderId: o.id } })) {
      const repartido = Object.values((f.reparto as { renglones: Record<string, number> }).renglones).reduce((x, y) => x + y, 0)
      expect(repartido).toBe(Math.round(Number(f.amount) * 100))
    }

    await ronda(o.id, dId) // $100 fuera de los tres descuentos

    expect(await importes()).toEqual(antes.importes)
    expect((await cabecera(o.id)).total).toBe(Math.round((antes.total + 100) * 100) / 100)
  })

  // D4 r3 (pedido de «518a5782»): con el ámbito congelado de D4, el primer 80 % conserva a A aunque el DUEÑO la mueva de categoría; el
  // segundo 80 % (de la categoría nueva) nace con lo que le cabe ($20) y la cuenta se ve en $100 desde el primer toque (antes $40).
  it('D4 r3: 80 % de X a A + fijo $10; el DUEÑO mueve A a Z; quitar el fijo y aplicar 80 % de Z ⇒ el segundo guarda $20 y la cuenta $100', async () => {
    const z = (await prisma.menuCategory.create({ data: { venueId, name: 'Z', slug: `z-${venueId}` } })).id
    const a2 = (await prisma.product.create({ data: { venueId, categoryId: categoriaX, name: 'D4-A', sku: 'D4-A', price: 100 } })).id
    const orderId = await cuenta([a2, cId])
    const ochentaX = await porcentaje(80, { categoria: categoriaX })
    const fijo = await prisma.discount.create({
      data: { venueId, name: 'Fijo $10', type: 'FIXED_AMOUNT', value: 10, scope: 'ORDER', isStackable: true },
    })
    expect(await aplicar(orderId, ochentaX.id)).toMatchObject({ success: true, amount: 80 })
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 10 })
    expect((await cabecera(orderId)).total).toBe(110)

    await prisma.product.update({ where: { id: a2 }, data: { categoryId: z } }) // el DUEÑO la mueve en el panel
    await removeDiscountFromOrder(orderId, (await filaDe(orderId, fijo.id)).id, staffId, venueId)
    expect(Number((await filaDe(orderId, ochentaX.id)).amount)).toBe(80) // D4: conserva su ámbito
    const ochentaZ = await porcentaje(80, { categoria: z })
    expect(await aplicar(orderId, ochentaZ.id)).toMatchObject({ success: true, amount: 20 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })

    await ronda(orderId, dId) // y la ronda no la mueve
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })
  })

  it('control — un % de ámbito con lugar de sobra guarda lo suyo, como hoy', async () => {
    const orderId = await cuenta([aId, bId, cId])
    const diez = await porcentaje(10, { categoria: categoriaX })
    expect(await aplicar(orderId, diez.id)).toMatchObject({ success: true, amount: 20 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 20, total: 280 })
  })
})

describe('🔴 D6: un cupón de producto o categoría por la API de la TPV se rechaza como en la venta nueva', () => {
  const cupon = async (scope: 'CATEGORY' | 'ORDER') => {
    const d = await prisma.discount.create({
      data: {
        venueId,
        name: `Cupón ${scope}`,
        type: 'PERCENTAGE',
        value: 80,
        scope,
        targetCategoryIds: scope === 'CATEGORY' ? [categoriaX] : [],
      },
    })
    const code = `D6-${randomUUID().slice(0, 8)}`.toUpperCase()
    await prisma.couponCode.create({ data: { discountId: d.id, code } })
    return code
  }

  it('cupón de 80 % a la categoría de A sobre A y C ⇒ rechazado con el texto de la caja; la cuenta no cambia (hoy $40)', async () => {
    const orderId = await cuenta([aId, cId])
    expect(await applyCouponCode(venueId, orderId, await cupon('CATEGORY'), staffVenueId)).toMatchObject({
      success: false,
      error: CUPON_DIRIGIDO_EN_CAJA,
    })
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBe(0)
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 0, total: 200 })
  })

  // El de un grupo de clientes, con su regla de para quién vale: `cuponDeGrupo.integration.test.ts` (hz:2d85d6fc:D22).
  it('control — un cupón de toda la cuenta sigue igual (Codex r3 #2)', async () => {
    const orderId = await cuenta([aId, cId])
    expect(await applyCouponCode(venueId, orderId, await cupon('ORDER'), staffVenueId)).toMatchObject({ success: true, amount: 160 })
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 160, total: 40 })
  })
})
