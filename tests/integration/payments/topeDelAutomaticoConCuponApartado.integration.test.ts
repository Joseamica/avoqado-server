/**
 * hz:6d7988af:D9: una promoción automática con «sólo N usos» cuenta también los usos que un cupón del MISMO descuento ya apartó en una
 * venta sin pagar, como ya lo hacen el cupón (`apartarCupon`) y Mesas (`apartarUsoDeMesaEnTx`). Antes el motor sólo miraba
 * `currentUses`: B apartaba el último uso con el cupón, A recibía el automático y, al pagar B, el negocio había dado dos rebajas con tope 1.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems as crearEnMovil, payCashOrder } from '@/services/mobile/order.mobile.service'
import { applyAutomaticDiscounts, getCustomerDiscounts, getEligibleDiscounts } from '@/services/dashboard/discountEngine.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

const venueId = `d9-${randomUUID()}`
let staffId: string, cafeId: string, discountId: string, code: string, clientaId: string

const venta = (extra: Record<string, unknown> = {}) =>
  crearEnMovil(venueId, {
    staffId,
    source: 'AVOQADO_ANDROID',
    orderType: 'TAKEOUT',
    items: [{ productId: cafeId, quantity: 1 }],
    ...extra,
  } as any)

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'D9' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Café', slug: `cafe-${venueId}` } })
  cafeId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Café', sku: 'D9-CAFE', price: 100 } })).id
  discountId = (
    await prisma.discount.create({
      data: { venueId, name: 'Diez', type: 'PERCENTAGE', value: 10, scope: 'ORDER', active: true, isAutomatic: true, maxTotalUses: 1 },
    })
  ).id
  code = (await prisma.couponCode.create({ data: { discountId, code: `D9${randomUUID().slice(0, 6).toUpperCase()}` } })).code
  // Codex r1 #1: la misma promoción asignada a una clienta no debe volver a entrar por la ruta del asignado.
  clientaId = (await prisma.customer.create({ data: { venueId, firstName: 'Clienta', phone: '5511111111' } })).id
  await prisma.customerDiscount.create({ data: { customerId: clientaId, discountId } })
})

afterAll(async () => {
  // Todo por el negocio de esta suite (o por su id ya creado): si la preparación falló a medias, nunca un `deleteMany` con `undefined`.
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 50 })).map(o => o.id)
  await prisma.couponRedemption.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderCustomer.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.paymentAllocation.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.payment.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.customerDiscount.deleteMany({ where: { discount: { venueId } } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

it('B aparta el último uso con el cupón → A no recibe el automático; si B se cancela, A sí', async () => {
  const b = await venta({ couponCode: code })
  expect(Number(b.total)).toBe(90)

  const a = await venta()
  expect((await getEligibleDiscounts(venueId)).map(d => d.id)).not.toContain(discountId)
  expect(await applyAutomaticDiscounts(a.id, undefined, venueId)).toEqual({ applied: [], total: 0 })
  expect((await getCustomerDiscounts(venueId, clientaId)).map(d => d.id)).not.toContain(discountId)

  // B paga: el tope queda en su uso, sin una segunda rebaja.
  await payCashOrder(venueId, b.id, { amount: 9000, tip: 0, staffId, idempotencyKey: `d9-${b.id}` })
  expect((await prisma.discount.findUniqueOrThrow({ where: { id: discountId } })).currentUses).toBe(1)
  expect(await prisma.orderDiscount.count({ where: { discountId } })).toBe(1)

  // Control: sin nada apartado ni usado, el automático sí entra (la prueba no pasa por otra razón).
  await prisma.discount.update({ where: { id: discountId }, data: { currentUses: 0 } })
  await prisma.couponRedemption.deleteMany({ where: { orderId: b.id } })
  await prisma.order.update({ where: { id: b.id }, data: { status: 'CANCELLED' } })
  const r = await applyAutomaticDiscounts(a.id, undefined, venueId)
  expect(r.applied.map(d => d.discountId)).toEqual([discountId])
  // Y el asignado vuelve a ofrecerse a la clienta (con el uso ya libre: se resetea lo que A acaba de tomar).
  await prisma.discount.update({ where: { id: discountId }, data: { currentUses: 0 } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: a.id } })
  expect((await getCustomerDiscounts(venueId, clientaId)).map(d => d.id)).toContain(discountId)
})
