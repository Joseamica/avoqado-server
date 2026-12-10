/**
 * hz:b269897f:D16 (8-dic-2026): la TPV mide la «Compra mínima» de un descuento contra lo que QUEDA de la cuenta después de los
 * descuentos ya puestos, igual que Mesas del POS (#913). Base decidida por el founder el 6-dic («la base se queda DESPUÉS de los
 * otros descuentos», `docs/decisiones-de-producto/precedentes.md` del workspace). Antes la TPV medía contra el subtotal: una cuenta
 * de $500 con $100 de otro descuento recibía uno de $50 con mínimo $500 y quedaba en $350; Mesas lo rechazaba. Contra PostgreSQL
 * real, por las puertas de caja de la TPV: la lista, «aplicar predefinido», el lote automático y el cupón.
 * Promesa: `docs/audit/2026-12-08-d16-compra-minima-tpv/promesa.md` (workspace).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import {
  applyAutomaticDiscounts,
  applyCouponCode,
  applyManualDiscount,
  applyPredefinedDiscount,
  getAvailableDiscounts,
} from '@/services/tpv/discount.tpv.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const venueId = `compra-minima-tpv-${randomUUID()}`
let staffVenueId: string, productId: string
const ids: Record<string, string> = {}

const cuentaDe = (pesos: number) =>
  prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      subtotal: pesos,
      taxAmount: 0,
      total: pesos,
      remainingBalance: pesos,
      items: { create: { productId, productName: 'Café', quantity: 1, unitPrice: pesos, total: pesos, taxAmount: 0 } },
    },
  })

/** La cuenta con $100 de otro descuento ya puesto, por la misma puerta que usa la CAJERA (descuento manual de la TPV). */
async function cuentaConOtroDescuento(pesos: number) {
  const orden = await cuentaDe(pesos)
  expect(await applyManualDiscount(venueId, orden.id, 'FIXED_AMOUNT', 100, 'Otro descuento', staffVenueId)).toMatchObject({ success: true })
  return orden
}

async function descuento(clave: string, datos: Record<string, unknown>) {
  const d = await prisma.discount.create({
    data: { venueId, name: clave, type: 'FIXED_AMOUNT', value: 50, scope: 'ORDER', active: true, isStackable: true, ...datos },
  })
  ids[clave] = d.id
}

const nombres = (lista: Array<{ name: string }>) => lista.map(d => d.name)
const cuenta = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } })

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({
    data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId, timezone: 'America/Mexico_City' },
  })
  const staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Minimo' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Café', slug: `cafe-${venueId}` } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Café', sku: 'MIN-CAFE', price: 100 } })).id

  await descuento('MINIMO_500', { minPurchaseAmount: 500 })
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 200 })).map(o => o.id)
  await prisma.couponRedemption.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { email: `${venueId}@staff.test` } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

describe('D16: la TPV mide el mínimo contra lo que queda de la cuenta', () => {
  it('$500 con $100 de otro descuento (quedan $400): la lista no lo ofrece y elegirlo se rechaza sin tocar la cuenta', async () => {
    const orden = await cuentaConOtroDescuento(500)
    expect(nombres(await getAvailableDiscounts(venueId, orden.id))).not.toContain('MINIMO_500')

    await expect(applyPredefinedDiscount(venueId, orden.id, ids.MINIMO_500, staffVenueId)).rejects.toMatchObject({ statusCode: 400 })
    expect(await prisma.orderDiscount.count({ where: { orderId: orden.id, discountId: ids.MINIMO_500 } })).toBe(0)
    expect(Number((await cuenta(orden.id)).total)).toBe(400)
  })

  it('$600 con $100 de otro descuento (quedan $500, justo el mínimo): sí se ofrece y se aplica', async () => {
    const orden = await cuentaConOtroDescuento(600)
    expect(nombres(await getAvailableDiscounts(venueId, orden.id))).toContain('MINIMO_500')
    expect(await applyPredefinedDiscount(venueId, orden.id, ids.MINIMO_500, staffVenueId)).toMatchObject({ success: true, amount: 50 })
    expect(Number((await cuenta(orden.id)).total)).toBe(450)
  })

  it('regresión: $500 sin otro descuento sigue ofreciéndose y aplicándose', async () => {
    const orden = await cuentaDe(500)
    expect(nombres(await getAvailableDiscounts(venueId, orden.id))).toContain('MINIMO_500')
    expect(await applyPredefinedDiscount(venueId, orden.id, ids.MINIMO_500, staffVenueId)).toMatchObject({ success: true, amount: 50 })
  })

  it('cupón con mínimo $500 en una cuenta de $500 con $100 de otro descuento: no se aplica y la cuenta queda igual', async () => {
    const codigo = `MIN${venueId.slice(-8).toUpperCase()}`
    await descuento('CUPON_500', {})
    await prisma.couponCode.create({ data: { discountId: ids.CUPON_500, code: codigo, minPurchaseAmount: 500 } })
    try {
      const orden = await cuentaConOtroDescuento(500)
      const r = await applyCouponCode(venueId, orden.id, codigo, staffVenueId)
      expect(r.success).toBe(false)
      expect(await prisma.orderDiscount.count({ where: { orderId: orden.id, discountId: ids.CUPON_500 } })).toBe(0)
      expect(Number((await cuenta(orden.id)).total)).toBe(400)

      // regresión: sin otro descuento, el mismo cupón sí entra
      const limpia = await cuentaDe(500)
      expect(await applyCouponCode(venueId, limpia.id, codigo, staffVenueId)).toMatchObject({ success: true, amount: 50 })
      // Codex r1 #4: la CAJERA pierde la respuesta y lo vuelve a teclear: el aviso de hoy («ya está aplicado»), no el del mínimo
      // (el cupón no se mide contra sí mismo), y sigue puesto una sola vez.
      expect(await applyCouponCode(venueId, limpia.id, codigo, staffVenueId)).toMatchObject({
        success: false,
        error: 'Este cupón ya está en la cuenta.',
      })
      expect(await prisma.orderDiscount.count({ where: { orderId: limpia.id, discountId: ids.CUPON_500 } })).toBe(1)
      // Codex r2 #4: entre los dos toques OTRA CAJERA puso $25 (la cuenta ya no llega a $500 sin el cupón): el aviso sigue siendo
      // «ya está aplicado», no el del mínimo.
      expect(await applyManualDiscount(venueId, limpia.id, 'FIXED_AMOUNT', 25, 'Otra cajera', staffVenueId)).toMatchObject({
        success: true,
      })
      expect(await applyCouponCode(venueId, limpia.id, codigo, staffVenueId)).toMatchObject({
        success: false,
        error: 'Este cupón ya está en la cuenta.',
      })
      expect(await prisma.orderDiscount.count({ where: { orderId: limpia.id, discountId: ids.CUPON_500 } })).toBe(1)
      // hz:9520ac8a:D2 (Codex r1 #9): entre los dos toques la cuenta quedó pagada: el segundo toque sigue diciendo que el cupón ya
      // entró (antes decía «ya está pagada», y el MESERO creía que su cupón no se había puesto).
      await prisma.order.update({ where: { id: limpia.id }, data: { paymentStatus: 'PAID' } })
      expect(await applyCouponCode(venueId, limpia.id, codigo, staffVenueId)).toMatchObject({
        success: false,
        error: 'Este cupón ya está en la cuenta.',
      })
    } finally {
      await prisma.discount.update({ where: { id: ids.CUPON_500 }, data: { active: false } })
    }
  })

  // Va al final: los automáticos valen para toda cuenta del negocio; se apagan al terminar.
  it('lote automático: el de mínimo $500 se mide después del que el lote ya puso antes (prioridad mayor)', async () => {
    await descuento('AUTO_10_PRIMERO', { type: 'PERCENTAGE', value: 10, isAutomatic: true, priority: 10 })
    await descuento('AUTO_MINIMO_500', { isAutomatic: true, priority: 1, minPurchaseAmount: 500 })
    try {
      const orden = await cuentaDe(500)
      const r = await applyAutomaticDiscounts(venueId, orden.id, staffVenueId)
      // El 10 % deja la cuenta en $450: el de mínimo $500 ya no llega.
      expect(r.discounts.map(d => d.name)).toEqual(['AUTO_10_PRIMERO'])
      expect(Number((await cuenta(orden.id)).total)).toBe(450)

      // regresión: con $600, el 10 % la deja en $540 y el de mínimo $500 también entra.
      const grande = await cuentaDe(600)
      const r2 = await applyAutomaticDiscounts(venueId, grande.id, staffVenueId)
      expect(r2.discounts.map(d => d.name).sort()).toEqual(['AUTO_10_PRIMERO', 'AUTO_MINIMO_500'])
      expect(Number((await cuenta(grande.id)).total)).toBe(490)
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [ids.AUTO_10_PRIMERO, ids.AUTO_MINIMO_500] } }, data: { active: false } })
    }
  })
})
