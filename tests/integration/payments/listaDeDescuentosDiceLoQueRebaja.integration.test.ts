/**
 * D3 (hz:2a215c44), contra PostgreSQL real: la lista «Descuentos» de la terminal dice lo que de verdad va a rebajar.
 * Antes calculaba sobre toda la cuenta: «80 % A −$160.00» con sólo $100 de A.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems as crearEnTerminal } from '@/services/tpv/order.tpv.service'
import { applyAutomaticDiscounts, getAvailableDiscounts } from '@/services/tpv/discount.tpv.service'
import { applyDiscountToOrder } from '@/services/dashboard/discountEngine.service'
import { applyOrderDiscount } from '@/services/mobile/order.mobile.service'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'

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

const descuento = (name: string, data: Record<string, unknown>) =>
  prisma.discount.create({ data: { venueId, name, isStackable: true, ...data } as any })

describe('🔴 D3: la lista «Descuentos» dice lo que va a rebajar', () => {
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    const deA = { scope: 'ITEM', targetItemIds: [aId] }
    const crear: [string, Record<string, unknown>][] = [
      ['80 A primero', { type: 'PERCENTAGE', value: 80, ...deA }],
      ['80 A', { type: 'PERCENTAGE', value: 80, ...deA }],
      ['100 A', { type: 'PERCENTAGE', value: 100, ...deA }],
      ['Fijo 50 A', { type: 'FIXED_AMOUNT', value: 50, ...deA }],
      ['Cortesía A', { type: 'COMP', value: 100, ...deA }],
      ['Otra cortesía A', { type: 'COMP', value: 100, ...deA }],
      ['Ausente', { type: 'PERCENTAGE', value: 50, scope: 'ITEM', targetItemIds: [ausenteId] }],
      ['Cuenta 90', { type: 'PERCENTAGE', value: 90, scope: 'ORDER' }],
      ['Cuenta 50', { type: 'PERCENTAGE', value: 50, scope: 'ORDER' }],
    ]
    for (const [name, data] of crear) ids[name] = (await descuento(name, data)).id
  })

  const aplicar = (orderId: string, discountId: string) => applyDiscountToOrder(orderId, discountId, staffVenueId, undefined, venueId, true)
  const descontado = async (orderId: string) =>
    Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { discountAmount: true } })).discountAmount)

  /** Una cuenta con A $100 y C $100, con esos descuentos ya puestos. */
  const cuenta = async (previos: string[]) => {
    const { id } = await crearEnTerminal(venueId, {
      items: [aId, cId].map(productId => ({ productId, quantity: 1, unitPrice: 100 })),
      staffId,
      taxAmount: 0,
      subtotal: 200,
      total: 200,
      tip: 0,
    } as any)
    for (const nombre of previos) await aplicar(id, ids[nombre])
    return id
  }

  /** Lo que dice la lista y, descuento por descuento en una cuenta igual, lo que de verdad baja al tocarlo. */
  const listaYRealidad = async (previos: string[]) => {
    const dice: Record<string, number> = {}
    const baja: Record<string, number> = {}
    for (const d of await getAvailableDiscounts(venueId, await cuenta(previos))) {
      const orderId = await cuenta(previos)
      const antes = await descontado(orderId)
      await aplicar(orderId, d.id).catch(() => null) // el que no se puede aplicar no baja nada
      dice[d.name] = d.estimatedSavings!
      baja[d.name] = Math.round(((await descontado(orderId)) - antes) * 100) / 100
    }
    return { dice, baja }
  }

  it('cuenta limpia: sobre su producto, no sobre toda la cuenta', async () => {
    const { dice, baja } = await listaYRealidad([])
    expect(dice).toMatchObject({ '80 A': 80, '100 A': 100, 'Fijo 50 A': 50, 'Cortesía A': 100, Ausente: 0, 'Cuenta 90': 180 })
    expect(dice).toEqual(baja)
  })

  it.each([
    ['con 80 % de ese producto ya puesto', ['80 A primero']],
    ['con un % de toda la cuenta ya puesto', ['Cuenta 50']],
    ['con el producto ya en cortesía', ['Cortesía A']],
  ])('%s: lo que dice es lo que baja', async (_caso, previos) => {
    const { dice, baja } = await listaYRealidad(previos)
    expect(dice).toEqual(baja)
  })

  // 🔴 hz:feb65e93:D1 (founder: D6 27-oct, 6-dic): el % de TODA la cuenta va sobre lo ya rebajado. Antes, 80 % de A + 50 % de la cuenta
  // pedía $100 sobre los $200 y el tope de la cuenta lo dejaba en lo que quedaba: la cuenta salía en $0 y C, gratis.
  it('🔴 hz:feb65e93:D1: 80 % de A y 50 % de la cuenta ⇒ el 50 % va sobre $20 + $100 (−$60) y la cuenta cobra $60, en los dos órdenes', async () => {
    const primeroA = await cuenta(['80 A primero'])
    expect((await getAvailableDiscounts(venueId, primeroA)).find(d => d.name === 'Cuenta 50')?.estimatedSavings).toBe(60)
    await aplicar(primeroA, ids['Cuenta 50'])
    const primeroLaCuenta = await cuenta(['Cuenta 50'])
    await aplicar(primeroLaCuenta, ids['80 A'])
    // El POS (ANDROID/WINDOWS) en una mesa: el mismo 50 % del catálogo por su ruta, sobre la cuenta con el 80 % de A.
    const delPos = await cuenta(['80 A primero'])
    await applyOrderDiscount(venueId, delPos, ids['Cuenta 50'], staffId)
    for (const orderId of [primeroA, primeroLaCuenta, delPos]) {
      const orden = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { discountAmount: true, total: true, orderDiscounts: { select: { discountId: true, amount: true } } },
      })
      expect({ orderId, descuento: Number(orden.discountAmount), total: Number(orden.total) }).toEqual({
        orderId,
        descuento: 140,
        total: 60,
      })
      expect(Number(orden.orderDiscounts.find(f => f.discountId === ids['Cuenta 50'])!.amount)).toBe(60)
    }
  })

  // hz:feb65e93:D1, en cascada (founder, 9-dic): dos % de toda la cuenta van uno sobre lo que dejó el otro, y la lista dice ese número.
  it('🔴 cascada: con 50 % de la cuenta ya puesto, la lista dice que el 90 % baja $90 (sobre los $100 que quedan) y la cuenta cobra $10', async () => {
    const orderId = await cuenta(['Cuenta 50'])
    expect((await getAvailableDiscounts(venueId, orderId)).find(d => d.name === 'Cuenta 90')?.estimatedSavings).toBe(90)
    await aplicar(orderId, ids['Cuenta 90'])
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { discountAmount: true, total: true } })
    expect([Number(orden.discountAmount), Number(orden.total)]).toEqual([190, 10])
  })

  // Codex r1 #1 (hz:feb65e93:D1): una cuenta abierta al publicar trae su % de cuenta calculado con la base de antes (fila sin la marca).
  // Si el siguiente recálculo la pasara a la base nueva, agregarle OTRO descuento subiría lo que se debe ($50 → $60).
  it('🔴 Codex r1 #1: la fila de cuenta de ANTES conserva su base y un 10 % nuevo la BAJA $5, en cascada (no la sube a $60)', async () => {
    const mitadA = (await descuento('50 A', { type: 'PERCENTAGE', value: 50, scope: 'ITEM', targetItemIds: [aId] })).id
    const diez = (await descuento('Cuenta 10', { type: 'PERCENTAGE', value: 10, scope: 'ORDER' })).id
    try {
      const orderId = await cuenta([])
      await aplicar(orderId, mitadA)
      await aplicar(orderId, ids['Cuenta 50'])
      // Así la dejó el servidor de antes: sin la marca. El recálculo la lleva a su base de entonces: 50 % de $200 = $100.
      await prisma.$executeRaw`UPDATE "OrderDiscount" SET reparto = reparto - 'sobreLoRebajado' WHERE "orderId" = ${orderId} AND "discountId" = ${ids['Cuenta 50']}`
      await prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))
      expect(await descontado(orderId)).toBe(150)
      expect((await getAvailableDiscounts(venueId, orderId)).find(d => d.id === diez)?.estimatedSavings).toBe(5)
      await aplicar(orderId, diez)
      expect(await descontado(orderId)).toBe(155)
      const viejo = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, discountId: ids['Cuenta 50'] } })
      expect(Number(viejo.amount)).toBe(100)
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [mitadA, diez] } }, data: { active: false } })
    }
  })

  // Codex r3 #1 (hz:feb65e93:D1): el lote de automáticos guarda la cascada; su respuesta dice lo guardado, no lo evaluado antes de aplicar.
  it('🔴 Codex r3 #1: automáticos de 50 % y 20 % de la cuenta ⇒ responde que ahorró $120 (lo guardado), no $140', async () => {
    const orderId = await cuenta([]) // la cuenta nace antes que los automáticos: todavía no los trae puestos
    const cincuenta = await descuento('Auto 50', { type: 'PERCENTAGE', value: 50, scope: 'ORDER', isAutomatic: true, priority: 20 })
    const veinte = await descuento('Auto 20', { type: 'PERCENTAGE', value: 20, scope: 'ORDER', isAutomatic: true, priority: 10 })
    try {
      const r = await applyAutomaticDiscounts(venueId, orderId, staffVenueId)
      const desglose = r.discounts.reduce((s, d) => s + d.amount, 0)
      const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { discountAmount: true, total: true } })
      expect({
        aplicados: r.applied,
        dice: r.totalSavings,
        desglose,
        guardado: Number(orden.discountAmount),
        total: Number(orden.total),
      }).toEqual({
        aplicados: 2,
        dice: 120,
        desglose: 120,
        guardado: 120,
        total: 80,
      })
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [cincuenta.id, veinte.id] } }, data: { active: false } })
    }
  })

  // Codex r2: aplicar evalúa primero los automáticos de más prioridad, y uno «no acumulable» que llega después no entra.
  it('el que no se junta con un automático pendiente dice $0 y no se aplica', async () => {
    const orderId = await cuenta([]) // la cuenta nace antes que el automático: todavía no lo trae puesto
    const auto = await descuento('Auto', { type: 'PERCENTAGE', value: 10, scope: 'ORDER', isAutomatic: true, priority: 10 })
    const solo = await descuento('Solo 50', { type: 'PERCENTAGE', value: 50, scope: 'ORDER', isStackable: false })
    try {
      const lista = await getAvailableDiscounts(venueId, orderId)
      expect(lista.find(d => d.id === solo.id)?.estimatedSavings).toBe(0)
      await expect(aplicar(orderId, solo.id)).rejects.toThrow()
      expect(await descontado(orderId)).toBe(0)
    } finally {
      await prisma.discount.updateMany({ where: { id: { in: [auto.id, solo.id] } }, data: { active: false } })
    }
  })
})
