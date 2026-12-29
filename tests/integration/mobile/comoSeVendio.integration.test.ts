/**
 * 🔴 DINERO — hz:2790c379:D3. Una venta en efectivo hecha sin internet entra por pieza o por kilo COMO SE VENDIÓ, aunque el dueño haya
 * cambiado la forma de venta del producto antes de que suba. Antes se rechazaba («se vende por peso: captura los kilos») con el dinero ya
 * en el cajón. Postgres REAL, por las dos puertas de la cola: la venta de Cobrar y la ronda de Mesas.
 *
 * En línea no cambia nada: ahí todavía no se cobra y la caja puede corregir.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems, payCashOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `csv-${randomUUID().slice(0, 8)}`
let venueId: string
let organizationId: string
let staffId: string
let categoryId: string
let seq = 0

type Producto = { id: string; catalogAt: string }
/** Lo que la caja bajó antes de quedarse sin internet. */
async function producto(price: number, soldByWeight: boolean): Promise<Producto> {
  const { id } = await prisma.product.create({
    data: {
      venueId,
      categoryId,
      name: `Queso ${randomUUID().slice(0, 6)}`,
      sku: randomUUID(),
      price,
      soldByWeight,
      unit: soldByWeight ? 'KILOGRAM' : 'UNIT',
    },
  })
  await new Promise(r => setTimeout(r, 15)) // el historial de precios se fecha en milisegundos
  return { id, catalogAt: new Date().toISOString() }
}
/** El dueño le cambia la forma de venta y el precio en el panel, con la venta todavía sin subir. */
const cambia = (id: string, price: number, soldByWeight: boolean) =>
  prisma.product.update({ where: { id }, data: { price, soldByWeight, unit: soldByWeight ? 'KILOGRAM' : 'UNIT' } })

const venta = (items: any[], sinRed: boolean, hora = Date.now()) =>
  createOrderWithItems(venueId, {
    items,
    staffId,
    source: 'AVOQADO_ANDROID',
    externalId: `venta-${randomUUID()}`,
    ...(sinRed ? { isOfflineReplay: true, createdAtLocal: hora } : {}),
  } as any)
const guardada = async (orderId: string) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true } })
  return {
    total: Number(o.total),
    paymentStatus: o.paymentStatus,
    renglones: o.items.map(i => ({
      piezas: i.quantity,
      precio: Number(i.unitPrice),
      kilos: i.weightQuantity === null ? null : Number(i.weightQuantity),
      unidad: i.weightUnit,
      total: Number(i.total),
    })),
  }
}
const pagar = (orderId: string, centavos: number) =>
  payCashOrder(venueId, orderId, { amount: centavos, tip: 0, staffId, idempotencyKey: `cobro-${randomUUID()}` })

async function mesaAbierta() {
  const { id: tableId } = await prisma.table.create({ data: { venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
  return tableId
}
const intent = (type: string, payload: Record<string, unknown>) => ({
  id: randomUUID(),
  seq: ++seq,
  type,
  payload,
  createdAtLocal: Date.now(),
})
const cola = (intents: any[]) =>
  processIntents({ venueId, staffId, deviceId: `caja-${fixture}`, intents, authorizeIntent: () => true } as any)

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.com`, phone: '5555555555' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: fixture, slug: fixture, seatCapExempt: true } })).id
  staffId = (await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Caja', lastName: 'Uno' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Quesos', slug: fixture } })).id
})
afterAll(async () => {
  if (!venueId) return
  await prisma.venue.update({ where: { id: venueId }, data: { active: false } }).catch(() => undefined)
})

describe('Cobrar: la venta de la cola entra como se vendió', () => {
  it('🔴 vendida por pieza y hoy es por kilo: entra por pieza, al precio que se vio, y queda pagada', async () => {
    const queso = await producto(20, false)
    await cambia(queso.id, 180, true)

    const orden = await venta([{ productId: queso.id, quantity: 3, displayedUnitPrice: 2000, catalogAt: queso.catalogAt }], true)
    await pagar(orden.id, 6000)

    expect(await guardada(orden.id)).toEqual({
      total: 60,
      paymentStatus: 'PAID',
      renglones: [{ piezas: 3, precio: 20, kilos: null, unidad: null, total: 60 }],
    })
  })

  it('🔴 vendida por kilo y hoy es por pieza (más barata): entra con sus kilos y al precio por kilo que se vio, no a medio precio de pieza', async () => {
    const queso = await producto(180, true)
    await cambia(queso.id, 20, false)

    const orden = await venta(
      [{ productId: queso.id, quantity: 1, weightQuantity: 0.5, displayedUnitPrice: 18000, catalogAt: queso.catalogAt }],
      true,
    )
    await pagar(orden.id, 9000)

    expect(await guardada(orden.id)).toEqual({
      total: 90,
      paymentStatus: 'PAID',
      renglones: [{ piezas: 1, precio: 180, kilos: 0.5, unidad: 'KILOGRAM', total: 90 }],
    })
  })

  it('🔴 sin precio visto (app vieja): al precio que tenía a la hora de la venta, y queda pagada; el de un kilo no es el de una pieza', async () => {
    const queso = await producto(20, false)
    const hora = Date.now()
    await cambia(queso.id, 180, true)
    const orden = await venta([{ productId: queso.id, quantity: 1 }], true, hora)
    await pagar(orden.id, 2000)
    expect(await guardada(orden.id)).toMatchObject({
      total: 20,
      paymentStatus: 'PAID',
      renglones: [{ piezas: 1, precio: 20, kilos: null }],
    })
  })

  it('🔴 y al revés: medio kilo sin precio visto no se cobra como media pieza', async () => {
    const queso = await producto(180, true)
    const hora = Date.now()
    await cambia(queso.id, 20, false)
    const orden = await venta([{ productId: queso.id, quantity: 1, weightQuantity: 0.5 }], true, hora)
    await pagar(orden.id, 9000)
    expect(await guardada(orden.id)).toMatchObject({ total: 90, paymentStatus: 'PAID', renglones: [{ precio: 180, kilos: 0.5 }] })
  })

  it('🔴 el kilo de hoy cuesta en número lo mismo que la pieza que se vio: vale la pieza que se vio, no una subida que la caja no conocía', async () => {
    const queso = await producto(20, false)
    await cambia(queso.id, 25, false)
    const hora = Date.now()
    await cambia(queso.id, 20, true)
    const orden: any = await venta([{ productId: queso.id, quantity: 1, displayedUnitPrice: 2000, catalogAt: queso.catalogAt }], true, hora)
    await pagar(orden.id, 2000)
    expect(await guardada(orden.id)).toMatchObject({
      total: 20,
      paymentStatus: 'PAID',
      renglones: [{ piezas: 1, precio: 20, kilos: null }],
    })
    expect(orden.priceChanges ?? []).toEqual([])
  })

  it('un precio por kilo que nunca fue real no se cobra: el que tenía a esa hora, y se avisa ése', async () => {
    const queso = await producto(180, true)
    const hora = Date.now()
    await cambia(queso.id, 20, false)
    const orden: any = await venta(
      [{ productId: queso.id, quantity: 1, weightQuantity: 0.5, displayedUnitPrice: 99900, catalogAt: queso.catalogAt }],
      true,
      hora,
    )
    expect((await guardada(orden.id)).total).toBe(90)
    expect(orden.priceChanges).toMatchObject([{ displayedUnitPriceCents: 99900, unitPriceCents: 18000 }])
  })

  it('sin historial de esa hora (el producto se dio de alta después, con el reloj de la caja atrasado): el de hoy, nunca se rechaza', async () => {
    const queso = await producto(20, false)
    await cambia(queso.id, 180, true)
    const orden = await venta([{ productId: queso.id, quantity: 1 }], true, Date.parse('2026-01-01T00:00:00Z'))
    expect((await guardada(orden.id)).renglones).toMatchObject([{ piezas: 1, precio: 180, kilos: null }])
  })

  it('en línea sigue pidiendo los kilos (o quitarlos): todavía no se ha cobrado', async () => {
    const porKilo = await producto(180, true)
    const porPieza = await producto(20, false)
    await expect(venta([{ productId: porKilo.id, quantity: 1 }], false)).rejects.toThrow('captura los kilos')
    await expect(venta([{ productId: porPieza.id, quantity: 1, weightQuantity: 0.5 }], false)).rejects.toThrow('no se vende por peso')
  })

  it('un producto que no cambió de forma de venta se cobra como siempre: el más bajo', async () => {
    const queso = await producto(20, false)
    await cambia(queso.id, 15, false)
    const orden = await venta([{ productId: queso.id, quantity: 2, displayedUnitPrice: 2000, catalogAt: queso.catalogAt }], true)
    expect((await guardada(orden.id)).total).toBe(30)
  })
})

describe('Inventario: los extras salen de lo que se vendió, no de cómo se vende hoy (Codex D3 r1 #6)', () => {
  it.each([
    ['2 piezas con un extra cada una, y hoy va por kilo: salen 2 extras', false, { quantity: 2 }, 20, 4000, 2],
    ['medio kilo con un extra, y hoy va por pieza: sale 1 extra, no medio', true, { quantity: 1, weightQuantity: 0.5 }, 180, 9000, 1],
  ])('🔴 %s', async (_, porKilo, cuanto, precio, centavos, extras) => {
    const queso = await producto(precio, porKilo)
    const salsa = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Salsa ${randomUUID().slice(0, 6)}`,
        sku: randomUUID(),
        price: 0,
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        inventory: { create: { venueId, currentStock: 10, minimumStock: 0 } },
      },
    })
    const grupo = await prisma.modifierGroup.create({
      data: { venueId, name: 'Salsas', modifiers: { create: { name: 'Salsa', price: 0, linkedProductId: salsa.id } } },
      include: { modifiers: true },
    })
    await prisma.productModifierGroup.create({ data: { productId: queso.id, groupId: grupo.id } })
    const hora = Date.now()
    await cambia(queso.id, porKilo ? 20 : 180, !porKilo)

    const orden = await venta([{ productId: queso.id, ...cuanto, modifierIds: [grupo.modifiers[0].id] }], true, hora)
    await pagar(orden.id, centavos)

    const existencias = async () =>
      Number((await prisma.inventory.findFirstOrThrow({ where: { productId: salsa.id }, select: { currentStock: true } })).currentStock)
    for (let i = 0; i < 50 && (await existencias()) === 10; i++) await new Promise(r => setTimeout(r, 100)) // sale después del cobro
    expect(10 - (await existencias())).toBe(extras)
  })
})

describe('Mesas: la ronda de la cola entra como se vendió', () => {
  const ronda = async (item: Record<string, unknown>) => {
    const tableId = await mesaAbierta()
    const localOrderId = randomUUID()
    const acuses = await cola([
      intent('OPEN_TABLE', { tableId, localOrderId, covers: 2 }),
      intent('ADD_ITEMS', { localOrderId, items: [item] }),
    ])
    const orden = await prisma.order.findFirst({ where: { venueId, tableId }, select: { id: true } })
    return { acuses, orden: orden && (await guardada(orden.id)) }
  }

  it('🔴 pedida por pieza y hoy es por kilo: la ronda entra', async () => {
    const queso = await producto(20, false)
    await cambia(queso.id, 180, true)
    const { acuses, orden } = await ronda({ productId: queso.id, quantity: 2, displayedUnitPrice: 2000, catalogAt: queso.catalogAt })
    expect(JSON.stringify(acuses)).not.toContain('REJECTED')
    expect(orden!.renglones).toEqual([{ piezas: 2, precio: 20, kilos: null, unidad: null, total: 40 }])
  })

  it('🔴 pedida por kilo y hoy es por pieza: la ronda entra con sus kilos', async () => {
    const queso = await producto(180, true)
    await cambia(queso.id, 20, false)
    const { acuses, orden } = await ronda({
      productId: queso.id,
      quantity: 1,
      weightQuantity: 0.25,
      displayedUnitPrice: 18000,
      catalogAt: queso.catalogAt,
    })
    expect(JSON.stringify(acuses)).not.toContain('REJECTED')
    expect(orden!.renglones).toEqual([{ piezas: 1, precio: 180, kilos: 0.25, unidad: 'KILOGRAM', total: 45 }])
  })

  it('con internet la ronda sigue pidiendo los kilos', async () => {
    const queso = await producto(180, true)
    const tableId = await mesaAbierta()
    const orden = await prisma.order.create({
      data: { venueId, tableId, orderNumber: randomUUID(), subtotal: 0, total: 0, taxAmount: 0, remainingBalance: 0, createdById: staffId },
    })
    await expect(addItemsToOrder(venueId, orden.id, [{ productId: queso.id, quantity: 1 }] as any, orden.version)).rejects.toThrow(
      'captura los kilos',
    )
  })
})
