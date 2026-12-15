/**
 * Integración (base REAL desechable) — hz:433063d4:D18, Task 10: los descuentos y las cortesías de la caja no tocan el paquete.
 *
 * Un folio de la tienda con un shake de $100 y un paquete de $1,000 (el renglón del paquete: sin producto, con `creditPackId`, a su
 * precio y sin descuento) llega a la caja. Por las puertas reales del POS (`compWholeOrder`, `compOrderItem`, `applyOrderDiscount`), de
 * la TPV (`compItems`, `applyDiscount`, el cupón, el manual y la lista del motor) y del motor de descuentos: lo de toda la cuenta se
 * calcula y se guarda sobre lo que no es paquete; sobre el renglón del paquete se rechaza con `PACK_LINE_LOCKED`. Quitar el renglón
 * antes de cobrar sí se puede, y una cuenta sin paquete da lo mismo que hoy.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { compItems, applyDiscount, removeOrderItem } from '@/services/tpv/order.tpv.service'
import {
  applyAutomaticDiscounts,
  applyCouponCode,
  applyManualDiscount,
  applyPredefinedDiscount,
  getAvailableDiscounts,
} from '@/services/tpv/discount.tpv.service'
import { compOrderItem, compWholeOrder, recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { applyOrderDiscount } from '@/services/mobile/order.mobile.service'
import { leerReparto } from '@/services/shared/repartoDescuento'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

jest.setTimeout(120_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const venueId = `paquete-caja-${randomUUID()}`
let staffId: string
let staffVenueId: string
let shakeProductId: string
let packId: string

const PACK_LINE_LOCKED = { statusCode: 400, code: 'PACK_LINE_LOCKED', message: 'El paquete se cobra a su precio: no lleva descuento.' }

/** El folio como lo deja la tienda: shake $100 y, si se pide, el renglón del paquete de $1,000. */
async function folio(conPaquete = true, shakes = 1) {
  const shake = 100 * shakes
  const total = shake + (conPaquete ? 1000 : 0)
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `PQC-${randomUUID().slice(0, 8)}`,
      type: 'PICKUP',
      source: 'WEB',
      originSystem: 'AVOQADO',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: new Prisma.Decimal(total),
      discountAmount: new Prisma.Decimal(0),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(total),
      paidAmount: new Prisma.Decimal(0),
      remainingBalance: new Prisma.Decimal(total),
    },
    select: { id: true },
  })
  const shakeLine = await prisma.orderItem.create({
    data: {
      orderId: order.id,
      productId: shakeProductId,
      productName: 'Shake',
      quantity: shakes,
      unitPrice: new Prisma.Decimal(100),
      total: new Prisma.Decimal(shake),
      taxAmount: new Prisma.Decimal(0),
    },
    select: { id: true },
  })
  const paquete = conPaquete
    ? await prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: null,
          creditPackId: packId,
          productName: '10 clases',
          quantity: 1,
          unitPrice: new Prisma.Decimal(1000),
          total: new Prisma.Decimal(1000),
          discountAmount: new Prisma.Decimal(0),
          taxAmount: new Prisma.Decimal(0),
        },
        select: { id: true },
      })
    : null
  return { orderId: order.id, shakeId: shakeLine.id, paqueteId: paquete?.id ?? '' }
}

const cuenta = (orderId: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    select: { subtotal: true, discountAmount: true, total: true, remainingBalance: true, version: true },
  })
const renglon = (id: string) => prisma.orderItem.findUniqueOrThrow({ where: { id } })
const filas = (orderId: string) => prisma.orderDiscount.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })
const version = async (orderId: string) => (await cuenta(orderId)).version
/** El renglón del paquete sigue cobrándose a su precio: $1,000, sin descuento ni cortesía. */
async function paqueteIntacto(paqueteId: string) {
  const p = await renglon(paqueteId)
  expect(Number(p.total)).toBe(1000)
  expect(Number(p.discountAmount)).toBe(0)
  expect(p.isCortesia).toBe(false)
}
/** Ninguna fila de descuento le reparte nada al paquete. */
async function nadaAlPaquete(orderId: string, paqueteId: string) {
  for (const f of await filas(orderId)) expect(leerReparto(f.reparto)?.renglones?.[paqueteId] ?? 0).toBe(0)
}

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({
    data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId, timezone: 'America/Mexico_City' },
  })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Paquete' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${venueId}` } })).id
  shakeProductId = (await prisma.product.create({ data: { venueId, categoryId, name: 'Shake', sku: 'PQC-SHAKE', price: 100 } })).id
  const clase = await prisma.product.create({
    data: { venueId, categoryId, name: 'Yoga', sku: 'PQC-YOGA', type: 'CLASS', price: 200 },
    select: { id: true },
  })
  packId = (
    await prisma.creditPack.create({
      data: { venueId, name: '10 clases', price: 1000, validityDays: 30, items: { create: [{ productId: clase.id, quantity: 10 }] } },
      select: { id: true },
    })
  ).id
})

afterAll(async () => {
  const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 500 })).map(o => o.id)
  await step(() => prisma.couponRedemption.deleteMany({ where: { orderId: { in: ordenes } } }))
  await step(() => prisma.orderAction.deleteMany({ where: { orderId: { in: ordenes } } }))
  await step(() => prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } }))
  // Antes que el paquete: el renglón lo referencia con RESTRICT.
  await step(() => prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } }))
  await step(() => prisma.order.deleteMany({ where: { id: { in: ordenes } } }))
  await step(() => prisma.couponCode.deleteMany({ where: { discount: { venueId } } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.discount.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.organization.deleteMany({ where: { id: venueId } }))
})

const descuento = (name: string, data: Record<string, unknown>) =>
  prisma.discount.create({ data: { venueId, name, scope: 'ORDER', active: true, isStackable: true, ...data } as any })

describe('Paquete en el folio: los descuentos y las cortesías de la caja no tocan el paquete (integración, base real)', () => {
  it('«Cortesía en la cuenta» (POS y TPV) en shake $100 + paquete $1,000: el shake queda en $0 y el folio sigue debiendo $1,000', async () => {
    // POS: «Cortesía en la cuenta» (`compWholeOrder`, lo mismo que COMP_ORDER de la cola y la cortesía del catálogo sin tope).
    const pos = await folio()
    await compWholeOrder({ venueId, orderId: pos.orderId, reason: 'Amigos y familia', staffId })
    expect((await renglon(pos.shakeId)).isCortesia).toBe(true)
    await paqueteIntacto(pos.paqueteId)
    const c1 = await cuenta(pos.orderId)
    expect(Number(c1.total)).toBe(1000)
    expect(Number(c1.remainingBalance)).toBe(1000)

    // TPV: cortesía de toda la cuenta (`compItems` sin renglones).
    const tpv = await folio()
    await compItems(venueId, tpv.orderId, { itemIds: [], reason: 'Amigos y familia', staffId })
    const shake = await renglon(tpv.shakeId)
    expect(shake.isCortesia).toBe(true)
    expect(Number(shake.discountAmount)).toBe(100)
    await paqueteIntacto(tpv.paqueteId)
    await nadaAlPaquete(tpv.orderId, tpv.paqueteId)
    const c2 = await cuenta(tpv.orderId)
    expect(Number(c2.discountAmount)).toBe(100)
    expect(Number(c2.total)).toBe(1000)
    expect(Number(c2.remainingBalance)).toBe(1000)
  })

  it('descuento manual del 10 % de la TPV: $10 y la cabecera dice $10', async () => {
    const f = await folio()
    await applyDiscount(venueId, f.orderId, { type: 'PERCENTAGE', value: 10, staffId, expectedVersion: await version(f.orderId) })
    const [fila] = await filas(f.orderId)
    expect(Number(fila.amount)).toBe(10)
    expect(leerReparto(fila.reparto)?.renglones).toEqual({ [f.shakeId]: 1000 })
    const c = await cuenta(f.orderId)
    expect(Number(c.discountAmount)).toBe(10)
    expect(Number(c.total)).toBe(1090)
    // Y la siguiente ronda no la mueve: cabecera y renglones ya decían lo mismo.
    const ronda = await prisma.$transaction(tx => recalculateOrderTotals(f.orderId, 0, 0, tx))
    expect(ronda.discountAmount).toBe(10)
    await paqueteIntacto(f.paqueteId)

    // Un fijo de $500 sobre lo que no es paquete: a lo más $100 (y deja el shake en $0: pide el permiso de cortesía).
    const g = await folio()
    await applyDiscount(venueId, g.orderId, {
      type: 'FIXED_AMOUNT',
      value: 500,
      staffId,
      expectedVersion: await version(g.orderId),
      puedeRegalar: true,
    })
    const cg = await cuenta(g.orderId)
    expect(Number(cg.discountAmount)).toBe(100)
    expect(Number(cg.total)).toBe(1000)
    expect(Number((await filas(g.orderId))[0].amount)).toBe(100)
    const h = await folio()
    await expect(
      applyDiscount(venueId, h.orderId, { type: 'PERCENTAGE', value: 100, staffId, expectedVersion: await version(h.orderId) }),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('cupón de la TPV: sobre $100', async () => {
    const d = await descuento('Cupón 10', { type: 'PERCENTAGE', value: 10 })
    const codigo = `PQC${randomUUID().slice(0, 6).toUpperCase()}`
    await prisma.couponCode.create({ data: { discountId: d.id, code: codigo } })
    const f = await folio()
    expect(await applyCouponCode(venueId, f.orderId, codigo, staffVenueId)).toMatchObject({ success: true, amount: 10 })
    const c = await cuenta(f.orderId)
    expect(Number(c.discountAmount)).toBe(10)
    expect(Number(c.total)).toBe(1090)
    await nadaAlPaquete(f.orderId, f.paqueteId)
    await paqueteIntacto(f.paqueteId)
  })

  it('motor de descuentos manual y su cortesía: sobre $100', async () => {
    // 10 % por el manual de la TPV (`discount.tpv.service` → motor).
    const a = await folio()
    expect(await applyManualDiscount(venueId, a.orderId, 'PERCENTAGE', 10, 'Diez', staffVenueId)).toMatchObject({
      success: true,
      amount: 10,
      newOrderTotal: 1090,
    })
    expect(Number((await cuenta(a.orderId)).discountAmount)).toBe(10)

    // Un fijo de $500: $100 (y como deja el shake en $0, es cortesía: pide el permiso).
    const b = await folio()
    await expect(applyManualDiscount(venueId, b.orderId, 'FIXED_AMOUNT', 500, 'Quinientos', staffVenueId)).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(await applyManualDiscount(venueId, b.orderId, 'FIXED_AMOUNT', 500, 'Quinientos', staffVenueId, undefined, {})).toMatchObject({
      success: true,
      amount: 100,
      newOrderTotal: 1000,
    })
    expect(Number((await filas(b.orderId))[0].amount)).toBe(100)

    // La cortesía del motor regala el shake y el folio sigue debiendo $1,000.
    const c = await folio()
    expect(await applyManualDiscount(venueId, c.orderId, 'COMP', 100, 'Cortesía', staffVenueId, undefined, {})).toMatchObject({
      success: true,
      amount: 100,
      newOrderTotal: 1000,
    })
    const cc = await cuenta(c.orderId)
    expect(Number(cc.discountAmount)).toBe(100)
    expect(Number(cc.total)).toBe(1000)
    await nadaAlPaquete(c.orderId, c.paqueteId)
    await paqueteIntacto(c.paqueteId)
  })

  it('lo automático no guarda una fila de $0 ni gasta un uso si lo que no es paquete ya está en $0, igual que una cuenta sin paquete', async () => {
    const shakeGratis = await descuento('Shake gratis', {
      type: 'PERCENTAGE',
      value: 100,
      scope: 'ITEM',
      targetItemIds: [shakeProductId],
      isAutomatic: true,
      priority: 10,
    })
    const diez = await descuento('Diez automático', { type: 'PERCENTAGE', value: 10, isAutomatic: true })
    const usos = async (id: string) => (await prisma.discount.findUniqueOrThrow({ where: { id } })).currentUses
    try {
      for (const conPaquete of [false, true]) {
        // El primero del lote deja el shake en $0: al segundo ya no le queda nada que rebajar.
        const enElLote = await folio(conPaquete)
        const antes = [await usos(shakeGratis.id), await usos(diez.id)]
        expect((await applyAutomaticDiscounts(venueId, enElLote.orderId, staffVenueId)).applied).toBe(1)
        expect((await filas(enElLote.orderId)).map(f => [f.name, Number(f.amount)])).toEqual([['Shake gratis', 100]])

        // Y con el shake ya regalado a mano antes del lote: ninguna fila nueva.
        const yaRegalado = await folio(conPaquete)
        await compOrderItem({ venueId, orderId: yaRegalado.orderId, itemId: yaRegalado.shakeId, reason: 'Amigos y familia', staffId })
        expect((await applyAutomaticDiscounts(venueId, yaRegalado.orderId, staffVenueId)).applied).toBe(0)
        expect(await filas(yaRegalado.orderId)).toEqual([])

        expect([await usos(shakeGratis.id), await usos(diez.id)]).toEqual([antes[0] + 1, antes[1]])
        for (const f of [enElLote, yaRegalado]) expect(Number((await cuenta(f.orderId)).total)).toBe(conPaquete ? 1000 : 0)
      }
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [shakeGratis.id, diez.id] } }, data: { active: false } })
    }
  })

  it('compra mínima de $500 del catálogo no se alcanza con el paquete (POS, también tras el recálculo)', async () => {
    const pct = await descuento('Mínimo 500 %', { type: 'PERCENTAGE', value: 10, minPurchaseAmount: 500 })
    const comp = await descuento('Mínimo 500 cortesía', { type: 'COMP', value: 100, minPurchaseAmount: 500 })

    // POS, el % del catálogo: lo mide la validación final, después del recálculo.
    const f = await folio()
    await expect(applyOrderDiscount(venueId, f.orderId, pct.id, staffId)).rejects.toMatchObject({ code: 'DESCUENTO_COMPRA_MINIMA' })
    // POS, la cortesía del catálogo sin tope: se mide antes de regalar.
    await expect(applyOrderDiscount(venueId, f.orderId, comp.id, staffId, true)).rejects.toMatchObject({ code: 'DESCUENTO_COMPRA_MINIMA' })
    expect(await prisma.orderDiscount.count({ where: { orderId: f.orderId } })).toBe(0)
    expect(Number((await cuenta(f.orderId)).total)).toBe(1100)

    // La lista y el «predefinido» de la TPV (motor): tampoco cuentan el paquete.
    const nombres = (await getAvailableDiscounts(venueId, f.orderId)).map(d => d.name)
    expect(nombres).not.toContain('Mínimo 500 %')
    await expect(applyPredefinedDiscount(venueId, f.orderId, pct.id, staffVenueId)).rejects.toMatchObject({ statusCode: 400 })
    expect(Number((await cuenta(f.orderId)).total)).toBe(1100)

    // Regresión: seis shakes ($600) sin paquete sí llegan.
    const g = await folio(false, 6)
    expect(await applyOrderDiscount(venueId, g.orderId, pct.id, staffId)).toMatchObject({ amount: 60, total: 540 })
  })

  it('descuento, cortesía o precio a mano sobre el renglón del paquete (POS, TPV) → PACK_LINE_LOCKED', async () => {
    const f = await folio()
    // POS: cortesía de un producto.
    await expect(
      compOrderItem({ venueId, orderId: f.orderId, itemId: f.paqueteId, reason: 'Amigos y familia', staffId }),
    ).rejects.toMatchObject(PACK_LINE_LOCKED)
    // TPV: cortesía de renglones y descuento por renglón.
    await expect(compItems(venueId, f.orderId, { itemIds: [f.paqueteId], reason: 'Amigos y familia', staffId })).rejects.toMatchObject(
      PACK_LINE_LOCKED,
    )
    await expect(
      applyDiscount(venueId, f.orderId, {
        type: 'FIXED_AMOUNT',
        value: 50,
        staffId,
        itemIds: [f.paqueteId],
        expectedVersion: await version(f.orderId),
        puedeRegalar: true,
      }),
    ).rejects.toMatchObject(PACK_LINE_LOCKED)
    // Nada cambió.
    await paqueteIntacto(f.paqueteId)
    expect(await prisma.orderDiscount.count({ where: { orderId: f.orderId } })).toBe(0)
    expect(Number((await cuenta(f.orderId)).total)).toBe(1100)
    // El shake sí se puede regalar solo.
    await compOrderItem({ venueId, orderId: f.orderId, itemId: f.shakeId, reason: 'Amigos y familia', staffId })
    await paqueteIntacto(f.paqueteId)
    expect(Number((await cuenta(f.orderId)).total)).toBe(1000)
  })

  it('quitar el renglón del paquete antes de cobrar se puede', async () => {
    const f = await folio()
    await removeOrderItem(venueId, f.orderId, f.paqueteId, await version(f.orderId))
    expect(await prisma.orderItem.count({ where: { id: f.paqueteId } })).toBe(0)
    const c = await cuenta(f.orderId)
    expect(Number(c.subtotal)).toBe(100)
    expect(Number(c.total)).toBe(100)
    // Ya sin paquete, la cortesía de cuenta regala todo, como hoy.
    await compWholeOrder({ venueId, orderId: f.orderId, reason: 'Amigos y familia', staffId })
    expect(Number((await cuenta(f.orderId)).total)).toBe(0)
  })

  it('una cuenta sin paquete: descuentos y cortesías como hoy', async () => {
    const a = await folio(false)
    await applyDiscount(venueId, a.orderId, { type: 'PERCENTAGE', value: 10, staffId, expectedVersion: await version(a.orderId) })
    expect(Number((await cuenta(a.orderId)).discountAmount)).toBe(10)
    expect(Number((await cuenta(a.orderId)).total)).toBe(90)

    const b = await folio(false)
    expect(await applyManualDiscount(venueId, b.orderId, 'PERCENTAGE', 10, 'Diez', staffVenueId)).toMatchObject({
      amount: 10,
      newOrderTotal: 90,
    })
    const c = await folio(false)
    expect(await applyManualDiscount(venueId, c.orderId, 'COMP', 100, 'Cortesía', staffVenueId, undefined, {})).toMatchObject({
      amount: 100,
      newOrderTotal: 0,
    })
    const d = await folio(false)
    await compItems(venueId, d.orderId, { itemIds: [], reason: 'Amigos y familia', staffId })
    expect(Number((await cuenta(d.orderId)).total)).toBe(0)
    const e = await folio(false)
    await compWholeOrder({ venueId, orderId: e.orderId, reason: 'Amigos y familia', staffId })
    expect(Number((await cuenta(e.orderId)).total)).toBe(0)
    const g = await folio(false)
    await applyOrderDiscount(venueId, g.orderId, { type: 'PERCENTAGE', value: 10, name: 'Diez', llave: randomUUID() }, staffId)
    expect(Number((await cuenta(g.orderId)).total)).toBe(90)
    // Un % manual del 100 % sin el permiso de cortesía se rechaza, como hoy.
    await expect(
      applyOrderDiscount(
        venueId,
        (await folio(false)).orderId,
        { type: 'PERCENTAGE', value: 100, name: 'Todo', llave: randomUUID() },
        staffId,
      ),
    ).rejects.toMatchObject({ statusCode: 403 })
  })

  it('POS: el descuento manual de la caja va sobre lo que no es paquete, y dejar el shake en $0 es cortesía', async () => {
    const f = await folio()
    const r = await applyOrderDiscount(venueId, f.orderId, { type: 'PERCENTAGE', value: 10, name: 'Diez', llave: randomUUID() }, staffId)
    expect(r).toMatchObject({ amount: 10, discountAmount: 10, total: 1090 })
    await nadaAlPaquete(f.orderId, f.paqueteId)
    // 100 % del shake sin permiso de cortesía: 403 (deja en $0 lo que se puede descontar).
    const g = await folio()
    await expect(
      applyOrderDiscount(venueId, g.orderId, { type: 'PERCENTAGE', value: 100, name: 'Todo', llave: randomUUID() }, staffId),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(Number((await cuenta(g.orderId)).total)).toBe(1100)
  })
})
