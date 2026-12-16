/**
 * hz:ffa5d034:D6 — la caja le pregunta al SERVIDOR qué renglones de una comanda pendiente ya se cancelaron. Postgres REAL, con los
 * servicios de verdad. Lo que no puede pasar: contestar «cancelado» por un producto que el cliente sigue esperando.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { llavesCanceladas } from '@/services/mobile/comandaCancelada.mobile.service'
import { cancelOrder, mergeOrders, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { voidOrderItem } from '@/services/mobile/void-item.mobile.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { assignTable } from '@/services/tpv/table.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `d6c-${randomUUID().slice(0, 8)}`
let venueId: string
let otroVenueId: string
let mesera: string
let taco: string

async function negocio(nombre: string) {
  const org = await prisma.organization.create({ data: { name: nombre, email: `${nombre}@example.test`, phone: '' } })
  const id = (
    await prisma.venue.create({ data: { organizationId: org.id, name: nombre, slug: nombre, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId: id, enableShifts: false, requirePinLogin: false } })
  return id
}

/** Una mesa con una ronda de dos tacos en dos renglones: sus llaves y sus ids. */
async function ronda() {
  const t = (await prisma.table.create({ data: { venueId, number: randomUUID().slice(0, 6), capacity: 4, qrCode: randomUUID() } })).id
  const orderId = (await assignTable(venueId, t, mesera, 2)).order.id
  const r = randomUUID()
  const llaves = [`sync:${r}:0`, `sync:${r}:1`]
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
  await addItemsToOrder(venueId, orderId, llaves.map(externalId => ({ productId: taco, quantity: 1, externalId })) as any, version, true)
  const filas = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true, externalId: true } })
  return { orderId, llaves, ids: llaves.map(llave => filas.find(f => f.externalId === llave)!.id) }
}

beforeAll(async () => {
  venueId = await negocio(fixture)
  otroVenueId = await negocio(`${fixture}-b`)
  mesera = (await prisma.staff.create({ data: { email: `m-${fixture}@staff.test`, firstName: 'Mesera', lastName: 'Uno', active: true } }))
    .id
  await prisma.staffVenue.create({ data: { venueId, staffId: mesera, role: 'OWNER' } })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Tacos', slug: `tacos-${fixture}` } })
  taco = (await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Taco', sku: `T-${fixture}`, price: 25 } })).id
})
afterAll(async () => {
  await prisma.$disconnect()
})

describe('D6 · lo cancelado de una comanda pendiente', () => {
  it('sin cancelar nada, nada', async () => {
    const { llaves } = await ronda()
    expect(await llavesCanceladas(venueId, llaves)).toEqual([])
  })

  it('un producto cancelado: sólo su renglón', async () => {
    const { orderId, llaves, ids } = await ronda()
    await voidOrderItem({ venueId, orderId, itemId: ids[0], reason: 'Cambió de parecer', actorId: mesera })
    expect(await llavesCanceladas(venueId, llaves)).toEqual([llaves[0]])
  })

  it('la cuenta cancelada: toda la ronda', async () => {
    const { orderId, llaves } = await ronda()
    await cancelOrder(venueId, orderId, 'Se fueron', mesera)
    expect((await llavesCanceladas(venueId, llaves)).sort()).toEqual(llaves)
  })

  it('separado a otra cuenta y cancelada la original: el separado sigue pedido', async () => {
    const { orderId, llaves, ids } = await ronda()
    await splitOrderItems(venueId, orderId, [ids[1]], mesera)
    await cancelOrder(venueId, orderId, 'Se fueron', mesera)
    expect(await llavesCanceladas(venueId, llaves)).toEqual([llaves[0]])
  })

  it('separado y cancelado en la otra cuenta: cancelado', async () => {
    const { orderId, llaves, ids } = await ronda()
    const otra = (await splitOrderItems(venueId, orderId, [ids[1]], mesera)).created.id
    await cancelOrder(venueId, otra, 'Se fueron', mesera)
    expect(await llavesCanceladas(venueId, llaves)).toEqual([llaves[1]])
  })

  it('juntar cuentas cancela la de origen, pero sus productos siguen pedidos', async () => {
    const origen = await ronda()
    const destino = await ronda()
    await mergeOrders(venueId, destino.orderId, origen.orderId, mesera)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: origen.orderId } })).status).toBe('CANCELLED')
    expect(await llavesCanceladas(venueId, origen.llaves)).toEqual([])
  })

  it('la pieza de un combo se busca con su llave completa: por su marca y por su cuenta', async () => {
    const { orderId, llaves, ids } = await ronda()
    const piezas = llaves.map(llave => `${llave}:g:grupo1`)
    for (const [i, id] of ids.entries()) await prisma.orderItem.update({ where: { id }, data: { externalId: piezas[i] } })
    await voidOrderItem({ venueId, orderId, itemId: ids[0], reason: 'Cambió de parecer', actorId: mesera })
    expect(await llavesCanceladas(venueId, piezas)).toEqual([piezas[0]])
    await cancelOrder(venueId, orderId, 'Se fueron', mesera)
    expect((await llavesCanceladas(venueId, piezas)).sort()).toEqual(piezas)
  })

  it('contesta con una sola foto: una consulta, para que no se mezclen dos momentos de la cuenta', async () => {
    const { orderId, llaves, ids } = await ronda()
    await voidOrderItem({ venueId, orderId, itemId: ids[0], reason: 'Cambió de parecer', actorId: mesera })
    await cancelOrder(venueId, orderId, 'Se fueron', mesera)
    const consultas = jest.spyOn(prisma, '$queryRaw')
    try {
      expect((await llavesCanceladas(venueId, llaves)).sort()).toEqual(llaves)
      expect(consultas).toHaveBeenCalledTimes(1)
    } finally {
      consultas.mockRestore()
    }
  })

  it('una llave que el servidor no conoce, la de un UUID y la de otro negocio: nunca canceladas', async () => {
    const { orderId, llaves } = await ronda()
    await cancelOrder(venueId, orderId, 'Se fueron', mesera)
    expect(await llavesCanceladas(venueId, [`sync:${randomUUID()}:0`, randomUUID()])).toEqual([])
    expect(await llavesCanceladas(otroVenueId, llaves)).toEqual([])
  })
})
