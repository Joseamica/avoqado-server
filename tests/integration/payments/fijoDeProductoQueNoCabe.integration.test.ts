/**
 * hz:2a215c44:D1, contra PostgreSQL real: un descuento FIJO de producto o categoría del motor guarda lo que el reparto le pone (lo que
 * les cabe a sus productos), nunca más, y así se queda (no se re-deriva). Antes guardaba su importe aunque sus productos ya estuvieran
 * rebajados: la cuenta se veía más baja y su reparto quedaba incompleto (la factura no cuadra).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { addItemsToOrder, createOrderWithItems as crearEnTerminal, voidItems } from '@/services/tpv/order.tpv.service'
import { applyAutomaticDiscounts, applyDiscountToOrder, removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'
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
// Una ronda de Mesas (`asNewRound`): cada envío crea sus propias filas (sin él, la misma línea se fusiona reemplazando la cantidad).
const ronda = async (orderId: string, productId: string) =>
  addItemsToOrder(venueId, orderId, [{ productId, quantity: 1 }], await version(orderId), true)
const quitar = async (orderId: string, discountId: string) =>
  removeDiscountFromOrder(orderId, (await filaDe(orderId, discountId)).id, staffId, venueId)

describe('🔴 hz:2a215c44:D1 — un fijo de producto guarda lo que le cabe, nunca más', () => {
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

  it('cabe una parte: 70 % a A y $50 fijo a A ⇒ el fijo guarda y reparte $30 (hoy $50); una ronda no lo mueve; quitar el 70 % no lo agranda', async () => {
    const orderId = await cuenta([aId, cId])
    const setenta = await descuento('PERCENTAGE', 70, { producto: aId })
    const fijo = await descuento('FIXED_AMOUNT', 50, { producto: aId })
    await aplicar(orderId, setenta.id)

    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 30 })
    expect(await importe(orderId, fijo.id)).toBe(30)
    expect(await repartido(orderId, fijo.id)).toBe(30)
    expect((await prisma.discount.findUniqueOrThrow({ where: { id: fijo.id } })).currentUses).toBe(1)
    expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })

    await ronda(orderId, dId)
    expect(await importe(orderId, fijo.id)).toBe(30)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })

    // Un fijo no se re-deriva: se queda en lo que le cupo (para los $50 la cajera lo quita y lo vuelve a poner).
    await quitar(orderId, setenta.id)
    expect(await importe(orderId, fijo.id)).toBe(30)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 30, total: 270 })
  })

  it('control — un fijo que cabe entero guarda lo mismo que hoy, también tras otra ronda de su producto', async () => {
    const orderId = await cuenta([aId, cId])
    const fijo = await descuento('FIXED_AMOUNT', 150, { producto: aId })
    // Una sola A de $100: un fijo de $150 rebaja $100, como hoy.
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 100 })
    await ronda(orderId, aId)
    expect(await importe(orderId, fijo.id)).toBe(100)
    expect(await repartido(orderId, fijo.id)).toBe(100)
    expect(await cabecera(orderId)).toEqual({ subtotal: 300, descuento: 100, total: 200 })
  })

  it('de categoría y al anular: $150 fijo a X con 100 % a A ⇒ guarda los $100 de B (hoy $150); anular A no lo toca', async () => {
    const orderId = await cuenta([aId, bId, cId])
    const cien = await descuento('PERCENTAGE', 100, { producto: aId })
    const fijo = await descuento('FIXED_AMOUNT', 150, { categoria: categoriaX })
    await aplicar(orderId, cien.id)
    // A y B valen $200, pero A ya está regalada: sólo caben los $100 de B (hoy guardaba $150 y la cuenta se veía en $50).
    expect(await aplicar(orderId, fijo.id)).toMatchObject({ success: true, amount: 100 })
    expect(await repartido(orderId, fijo.id)).toBe(100)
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

  // Codex r1 #1 (contra el diseño que re-derivaba el fijo): anular B no debe dejar al 2×1 sin lugar. Con el fijo congelado, como hoy.
  it('control — $100 fijo a X (A y B) y «compra C, A al 50 %»; anular B ⇒ fijo $50 y 2×1 $50, cuenta $200 (como hoy)', async () => {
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
  })

  // Codex r3 #1 (control con D4): el DUEÑO mueve A a la categoría de un 100 % con la mesa abierta. Desde D4 el 100 % guardó qué renglones
  // eran suyos al aplicarse (`ambitoPorRenglon`), así que no se extiende a A: el fijo de $80 a A cabe entero. El caso de r3/r4 (un % de
  // antes de D4 que sí se extiende) se prueba en `discount.atomic.test.ts`.
  it('Codex r3 #1 (con D4): 100 % a X (sólo B), el DUEÑO mueve A a X y luego $80 fijo a A ⇒ cabe entero y lo reparte', async () => {
    const y = (await prisma.menuCategory.create({ data: { venueId, name: 'Y3', slug: `y3-${venueId}` } })).id
    const producto = async (categoryId: string, sku: string, price: number) =>
      (await prisma.product.create({ data: { venueId, categoryId, name: sku, sku, price } })).id
    const [a, b, c, d] = [
      await producto(y, 'R3-A', 100),
      await producto(categoriaX, 'R3-B', 100),
      await producto(y, 'R3-C', 30),
      await producto(y, 'R3-D', 20),
    ]
    const o = await crearEnTerminal(venueId, {
      items: [
        { productId: a, quantity: 1, unitPrice: 100 },
        { productId: b, quantity: 1, unitPrice: 100 },
        { productId: c, quantity: 1, unitPrice: 30 },
        { productId: d, quantity: 1, unitPrice: 20 },
      ],
      staffId,
      taxAmount: 0,
      subtotal: 250,
      total: 250,
      tip: 0,
    } as any)
    const cien = await descuento('PERCENTAGE', 100, { categoria: categoriaX })
    expect(await aplicar(o.id, cien.id)).toMatchObject({ success: true, amount: 100 })
    await prisma.product.update({ where: { id: a }, data: { categoryId: categoriaX } })
    const fijo = await descuento('FIXED_AMOUNT', 80, { producto: a })

    expect(await aplicar(o.id, fijo.id)).toMatchObject({ success: true, amount: 80 })
    expect(await importe(o.id, fijo.id)).toBe(80)
    expect(await repartido(o.id, fijo.id)).toBe(80)
    expect(await cabecera(o.id)).toEqual({ subtotal: 250, descuento: 180, total: 70 })
  })

  it('lote automático: 100 % a A y $50 fijo a A automáticos ⇒ el fijo no se pone (no rebaja nada, sin uso) y la cuenta queda en $100', async () => {
    const orderId = await cuenta([aId, cId])
    const auto = { isAutomatic: true, isStackable: true }
    const cien = await descuento('PERCENTAGE', 100, { producto: aId }, { priority: 2, ...auto })
    const fijo = await descuento('FIXED_AMOUNT', 50, { producto: aId }, { priority: 1, ...auto })
    try {
      await applyAutomaticDiscounts(orderId, staffVenueId, venueId)
      expect(await importe(orderId, cien.id)).toBe(100)
      expect(await prisma.orderDiscount.count({ where: { orderId, discountId: fijo.id } })).toBe(0)
      expect((await prisma.discount.findUniqueOrThrow({ where: { id: fijo.id } })).currentUses).toBe(0)
      expect(await cabecera(orderId)).toEqual({ subtotal: 200, descuento: 100, total: 100 })
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [cien.id, fijo.id] } }, data: { active: false } })
    }
  })
})

// hz:2a215c44:D6 (Codex r7 #1 de D1): el fijo guardó lo que le cupo, pero una ronda le da un centavo más al % que se sirve antes y el
// fijo ya no puede repartir todo su importe. Antes la cabecera conservaba ese centavo y la factura con IVA mezclado se bloqueaba.
describe('🔴 hz:2a215c44:D6 — una ronda que le quita un centavo al fijo no bloquea la factura', () => {
  it('A $100.04 y B $100; 10 % a la categoría de A y $100 fijos a A; ronda de C $100.03 (IVA 0 %) ⇒ el fijo baja a $90.03 y la factura cuadra', async () => {
    // El negocio factura con IVA por producto (C va con tasa 0 %): sin esto la base no deja crear C.
    await prisma.venueIvaPorProducto.create({ data: { venueId } })
    const x = (await prisma.menuCategory.create({ data: { venueId, name: 'X6', slug: `x6-${venueId}` } })).id
    const y = (await prisma.menuCategory.create({ data: { venueId, name: 'Y6', slug: `y6-${venueId}` } })).id
    const producto = async (categoryId: string, sku: string, price: number, ivaTratamiento: 'IVA_16' | 'IVA_0') =>
      (await prisma.product.create({ data: { venueId, categoryId, name: sku, sku, price, ivaTratamiento } })).id
    const a = await producto(x, 'D6-A', 100.04, 'IVA_16')
    const b = await producto(y, 'D6-B', 100, 'IVA_16')
    const c = await producto(x, 'D6-C', 100.03, 'IVA_0')
    // CAJERA · TPV SOLA → MESAS.
    const o = await crearEnTerminal(venueId, {
      items: [
        { productId: a, quantity: 1, unitPrice: 100.04 },
        { productId: b, quantity: 1, unitPrice: 100 },
      ],
      staffId,
      taxAmount: 0,
      subtotal: 200.04,
      total: 200.04,
      tip: 0,
    } as any)
    const diez = await descuento('PERCENTAGE', 10, { categoria: x })
    const fijo = await descuento('FIXED_AMOUNT', 100, { producto: a })
    expect(await aplicar(o.id, diez.id)).toMatchObject({ success: true, amount: 10 })
    expect(await aplicar(o.id, fijo.id)).toMatchObject({ success: true, amount: 90.04 })
    expect((await filaDe(o.id, fijo.id)).reparto).toMatchObject({ alcance: 'DIRIGIDO', guardaLoQueCabe: true })
    expect(await cabecera(o.id)).toEqual({ subtotal: 200.04, descuento: 100.04, total: 100 })

    // MESERO agrega C: el 10 % pasa a $20.01 y le pone $10.01 a A (antes $10.00); al fijo le quedan $90.03 en A.
    await ronda(o.id, c)
    expect(await importe(o.id, diez.id)).toBe(20.01)
    expect(await importe(o.id, fijo.id)).toBe(90.03)
    expect(await repartido(o.id, fijo.id)).toBe(90.03)
    expect(await cabecera(o.id)).toEqual({ subtotal: 300.07, descuento: 110.04, total: 190.03 })

    // Lo que lee la factura: la cabecera, cada renglón con su IVA y cada fila con su reparto.
    const orden = await prisma.order.findUniqueOrThrow({
      where: { id: o.id },
      include: { items: { include: { product: { select: { ivaTratamiento: true } } } }, orderDiscounts: true },
    })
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
    expect(Object.values(factura.porLlave).reduce((s, n) => s + n, 0)).toBe(11004)
  })
})
