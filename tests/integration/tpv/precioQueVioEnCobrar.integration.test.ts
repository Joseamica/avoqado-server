/**
 * 🔴 DINERO — hz:2790c379:D3. «Se cobra el precio que vio el cliente» en Cobrar de la terminal, con internet. Postgres REAL.
 *
 * La cajera ya tenía el café en la cuenta cuando el dueño le cambió el precio en el panel. Antes salía «La cuenta no cuadra con la terminal…
 * Vuelve a armarla» y no se podía cobrar. Ahora, si subió, el cliente paga el que vio (regla del founder, 17-oct); si bajó, el SERVIDOR
 * contesta 409 con el precio nuevo, sin crear nada, y la terminal lo pone en la cuenta antes de cobrar.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItemsSchema } from '@/schemas/tpv.schema'
import { candadoDeLaLlave } from '@/services/mobile/pagarDespuesLlave'
import { createOrderWithItems } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.unmock('@/services/dashboard/activity-log.service')
jest.setTimeout(60_000)

const fixture = `pvc-${randomUUID().slice(0, 8)}`
let venueId: string
let staffId: string
let categoryId: string
const respiro = () => new Promise(r => setTimeout(r, 15)) // el historial se fecha en milisegundos

type Menu = { cafe: string; avena: string; catalogAt: string }
/** Lo que la terminal bajó: un café de $69 y una leche de avena de $10. */
async function menu(): Promise<Menu> {
  const cafe = await prisma.product.create({ data: { venueId, categoryId, name: 'Café', sku: randomUUID(), price: 69 } })
  const grupo = await prisma.modifierGroup.create({ data: { venueId, name: `Leches ${randomUUID().slice(0, 6)}` } })
  const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Leche de avena', price: 10 } })
  await respiro()
  return { cafe: cafe.id, avena: avena.id, catalogAt: new Date().toISOString() }
}
const cambia = async (m: Menu, cafe: number, avena = 10) => {
  await prisma.product.update({ where: { id: m.cafe }, data: { price: cafe } })
  await prisma.modifier.update({ where: { id: m.avena }, data: { price: avena } })
  await respiro()
}
/** «Cobrar» con un café: lo que ve la cajera en pantalla. Pasa por el esquema de la ruta, como de verdad. */
function pedido(m: Menu, visto: { cafe: number; avena?: number }, mas: Record<string, unknown> = {}, vieja = false) {
  const extras = visto.avena === undefined ? [] : [m.avena]
  const total = visto.cafe + (visto.avena ?? 0)
  const { body } = createOrderWithItemsSchema.parse({
    params: { venueId },
    body: {
      staffId,
      items: [
        {
          productId: m.cafe,
          quantity: 1,
          modifierIds: extras,
          ...(vieja
            ? {}
            : {
                displayedUnitPrice: visto.cafe * 100,
                catalogAt: m.catalogAt,
                ...(extras.length ? { displayedModifierPrices: { [m.avena]: visto.avena! * 100 } } : {}),
              }),
        },
      ],
      taxAmount: 0,
      subtotal: total,
      total,
      externalId: randomUUID(),
      ...mas,
    },
  })
  return createOrderWithItems(venueId, { ...body, performedBy: staffId } as any)
}
const guardada = async (id: string) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id }, include: { items: { include: { modifiers: true } } } })
  return {
    total: Number(o.total),
    debe: Number(o.remainingBalance),
    cafe: Number(o.items[0].unitPrice),
    extras: o.items[0].modifiers.map(x => Number(x.price)),
  }
}
const cuantas = () => prisma.order.count({ where: { venueId } })

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.com`, phone: '5555555555' } })
  venueId = (await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, seatCapExempt: true } })).id
  staffId = (await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Caja', lastName: 'Uno' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: fixture } })).id
})

describe('Cobrar en la terminal con el precio cambiado', () => {
  it('🔴 el dueño lo subió de $69 a $80: se cobran los $69 que vio el cliente, y queda dicho en la bitácora', async () => {
    const m = await menu()
    await cambia(m, 80)
    const orden = await pedido(m, { cafe: 69 })
    expect(await guardada(orden.id)).toEqual({ total: 69, debe: 69, cafe: 69, extras: [] })
    const rastro = await prisma.activityLog.findFirstOrThrow({ where: { entityId: orden.id, action: 'ORDER_PREVIOUS_PRICE_HONORED' } })
    expect(rastro).toMatchObject({ staffId, venueId })
    expect(rastro.data).toMatchObject({ enLaCola: false, lineas: [{ productId: m.cafe, precioRespetado: 69, precioActual: 80 }] })
  })

  it('🔴 también el extra que subió', async () => {
    const m = await menu()
    await cambia(m, 69, 15)
    const orden = await pedido(m, { cafe: 69, avena: 10 })
    expect(await guardada(orden.id)).toEqual({ total: 79, debe: 79, cafe: 69, extras: [10] })
  })

  it('🔴 el descuento a mano se resta del precio que vio', async () => {
    const m = await menu()
    await cambia(m, 80)
    const orden = await pedido(m, { cafe: 69 }, { discount: 9, total: 60 })
    expect(await guardada(orden.id)).toMatchObject({ total: 60, debe: 60 })
  })

  it('🔴 el dueño lo bajó de $69 a $50: no crea nada y contesta el precio nuevo, para que la cajera lo vea antes de cobrar', async () => {
    const m = await menu()
    await cambia(m, 50)
    const antes = await cuantas()
    await expect(pedido(m, { cafe: 69 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_PRICE_CHANGED',
      details: { priceChanges: [{ productId: m.cafe, displayedUnitPriceCents: 6900, unitPriceCents: 5000 }] },
    })
    expect(await cuantas()).toBe(antes)
    // La terminal lo puso en la cuenta: ahora sí.
    const orden = await pedido(m, { cafe: 50 })
    expect(await guardada(orden.id)).toMatchObject({ total: 50 })
  })

  it('un precio que nunca fue real no se cobra: 409 con el de hoy', async () => {
    const m = await menu()
    await cambia(m, 80)
    await expect(pedido(m, { cafe: 1 })).rejects.toMatchObject({ statusCode: 409, code: 'ORDER_PRICE_CHANGED' })
  })

  it('si ahora se vende por kilo se dice eso, no que cambió de precio', async () => {
    const m = await menu()
    await prisma.product.update({ where: { id: m.cafe }, data: { price: 180, soldByWeight: true, unit: 'KILOGRAM' } })
    await expect(pedido(m, { cafe: 69 })).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('se vende por peso') })
  })

  it('una terminal vieja (no manda lo que mostró) recibe lo de siempre', async () => {
    const m = await menu()
    await cambia(m, 80)
    await expect(pedido(m, { cafe: 69 }, {}, true)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('no cuadra'),
    })
  })

  it('sin cambio de precio, nada cambia y no hay rastro', async () => {
    const m = await menu()
    const orden = await pedido(m, { cafe: 69, avena: 10 })
    expect(await guardada(orden.id)).toEqual({ total: 79, debe: 79, cafe: 69, extras: [10] })
    expect(await prisma.activityLog.count({ where: { entityId: orden.id, action: 'ORDER_PREVIOUS_PRICE_HONORED' } })).toBe(0)
  })

  it('🔴 el reintento de una venta que sí se creó recibe ESA venta, aunque el precio haya bajado mientras tanto', async () => {
    const m = await menu()
    const externalId = randomUUID()
    const primera = await pedido(m, { cafe: 69 }, { externalId })
    await cambia(m, 50)
    expect((await pedido(m, { cafe: 69 }, { externalId })).id).toBe(primera.id)
  })

  it('🔴 y si el primer intento sigue guardándose, lo espera en vez de contestar 409 (serían dos ventas)', async () => {
    const m = await menu()
    const externalId = randomUUID()
    let soltar!: () => void
    const puede = new Promise<void>(r => (soltar = r))
    let listo!: () => void
    const tomado = new Promise<void>(r => (listo = r))
    // El primer intento: tiene el candado de su llave y todavía no confirma.
    const primero = prisma.$transaction(
      async tx => {
        await tx.$queryRaw(candadoDeLaLlave(venueId, externalId))
        const o = await tx.order.create({
          data: {
            venueId,
            externalId,
            orderNumber: randomUUID(),
            subtotal: 69,
            total: 69,
            taxAmount: 0,
            remainingBalance: 69,
            createdById: staffId,
          },
        })
        listo()
        await puede
        return o.id
      },
      { timeout: 20_000 },
    )
    await tomado
    await cambia(m, 50)
    const reintento = pedido(m, { cafe: 69 }, { externalId })
    setTimeout(soltar, 500)
    expect((await reintento).id).toBe(await primero)
  })
})
