/**
 * D3 (hz:2a215c44), contra PostgreSQL real: la lista «Descuentos» de la terminal dice lo que de verdad va a rebajar.
 * Antes calculaba sobre toda la cuenta: «80 % A −$160.00» con sólo $100 de A.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems as crearEnTerminal } from '@/services/tpv/order.tpv.service'
import { getAvailableDiscounts } from '@/services/tpv/discount.tpv.service'
import { applyDiscountToOrder } from '@/services/dashboard/discountEngine.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test_…), nunca av-db-25.')
}

const venueId = `d3lista-${randomUUID()}`
let staffId: string, staffVenueId: string, aId: string, cId: string, ausenteId: string

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'D3' } })).id
  staffVenueId = (await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'X', slug: `x-${venueId}` } })).id
  const producto = async (sku: string) => (await prisma.product.create({ data: { venueId, categoryId, name: sku, sku, price: 100 } })).id
  aId = await producto('D3-A')
  cId = await producto('D3-C')
  ausenteId = await producto('D3-AUSENTE')
})

afterAll(async () => {
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 50 })).map(o => o.id)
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

const descuento = (name: string, data: Record<string, unknown>) =>
  prisma.discount.create({ data: { venueId, name, isStackable: true, ...data } as any })

describe('🔴 D3: la lista «Descuentos» dice lo que va a rebajar', () => {
  it('sobre su producto y sobre lo que a ese producto le queda; lo que dice es lo que se aplica', async () => {
    const deA = { scope: 'ITEM', targetItemIds: [aId] }
    const primero = await descuento('80 A primero', { type: 'PERCENTAGE', value: 80, ...deA })
    const ochenta = await descuento('80 A', { type: 'PERCENTAGE', value: 80, ...deA })
    await descuento('100 A', { type: 'PERCENTAGE', value: 100, ...deA })
    await descuento('Fijo 50 A', { type: 'FIXED_AMOUNT', value: 50, ...deA })
    await descuento('Ausente', { type: 'PERCENTAGE', value: 50, scope: 'ITEM', targetItemIds: [ausenteId] })
    await descuento('Cuenta 90', { type: 'PERCENTAGE', value: 90, scope: 'ORDER' })
    const { id: orderId } = await crearEnTerminal(venueId, {
      items: [aId, cId].map(productId => ({ productId, quantity: 1, unitPrice: 100 })),
      staffId,
      taxAmount: 0,
      subtotal: 200,
      total: 200,
      tip: 0,
    } as any)
    const lista = async () => Object.fromEntries((await getAvailableDiscounts(venueId, orderId)).map(d => [d.name, d.estimatedSavings]))

    // Cuenta limpia: de un producto de $100, no de los $200 de la cuenta; el de un producto que no está, nada.
    expect(await lista()).toEqual({ '80 A primero': 80, '80 A': 80, '100 A': 100, 'Fijo 50 A': 50, Ausente: 0, 'Cuenta 90': 180 })

    await applyDiscountToOrder(orderId, primero.id, staffVenueId, undefined, venueId)
    // A A le quedan $20 y a la cuenta $120.
    expect(await lista()).toEqual({ '80 A': 20, '100 A': 20, 'Fijo 50 A': 20, Ausente: 0, 'Cuenta 90': 120 })

    expect(await applyDiscountToOrder(orderId, ochenta.id, staffVenueId, undefined, venueId)).toMatchObject({ success: true, amount: 20 })
    expect(await lista()).toEqual({ '100 A': 0, 'Fijo 50 A': 0, Ausente: 0, 'Cuenta 90': 100 })
  })
})
