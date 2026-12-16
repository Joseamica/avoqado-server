/**
 * 🔴 DINERO, contra Postgres REAL y con los servicios reales · hz:e0a0a18d:D2.
 *
 * La llegada de una reserva con extras abre una cuenta cuyo renglón guardaba sólo el servicio; los extras iban nada más en la cabecera.
 * En cuanto alguien agregaba, quitaba o regalaba algo, la cabecera se rehacía sumando los renglones y los extras dejaban de cobrarse.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration --testPathPattern reserva-con-extras --ci
 */
import prisma from '@/utils/prismaClient'
import { conceptosDesdeRenglon, importeConceptoCents } from '@/services/fiscal/cfdi.service'
import { compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { createOrderFromReservation } from '@/services/reservation/createOrderFromReservation'
import { addItemsToOrder, applyDiscount, compItems, removeOrderItem, voidItems } from '@/services/tpv/order.tpv.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  crearMundoComisiones,
  type MundoComisiones,
} from '../commission/_mundoComisiones'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

let m: MundoComisiones
let corte: string
let bebida: string

beforeAll(asegurarBaseDePrueba)
beforeEach(async () => {
  m = await crearMundoComisiones('reserva-extras')
  const categoryId = await categoria(m)
  const producto = async (name: string, price: number) =>
    (await prisma.product.create({ data: { venueId: m.venueId, categoryId, name, sku: `${m.key}-${name}`, price } })).id
  corte = await producto('Corte', 100)
  bebida = await producto('Bebida', 50)
})
afterEach(() => borrarMundoComisiones(m))

/** RECEPCIÓN marca la llegada: corte de $100 con un extra de $15 por persona. */
async function llega(lugares: number): Promise<string> {
  const enUnaHora = new Date(Date.now() + 3600_000)
  const { id: reservationId } = await prisma.reservation.create({
    data: {
      venueId: m.venueId,
      confirmationCode: m.key,
      startsAt: enUnaHora,
      endsAt: enUnaHora,
      blockedEndsAt: enUnaHora,
      duration: 60,
      status: 'CHECKED_IN',
      productId: corte,
      partySize: lugares,
      guestName: 'Ana',
      modifiers: { create: { productId: corte, name: 'Esmalte', quantity: 1, price: 15 } },
    },
  })
  return (await prisma.$transaction(tx => createOrderFromReservation(tx, { reservationId, venueId: m.venueId })))!.orderId
}
const cuenta = (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { createdAt: 'asc' }, include: { modifiers: true } } } })
async function debe(orderId: string): Promise<string> {
  return (await cuenta(orderId)).remainingBalance.toFixed(2)
}
async function agregaBebida(orderId: string): Promise<string> {
  const { version } = await cuenta(orderId)
  await addItemsToOrder(m.venueId, orderId, [{ productId: bebida, quantity: 1 }], version)
  return (await cuenta(orderId)).items.find(i => i.productId === bebida)!.id
}

describe('la cuenta de una reserva con extras los sigue cobrando (hz:e0a0a18d:D2)', () => {
  it.each([
    [1, '115.00', '165.00'],
    [2, '230.00', '280.00'],
  ])('%i lugar(es): nace en $%s y con una bebida de $50 debe $%s', async (lugares, nace, conBebida) => {
    const orderId = await llega(lugares)
    expect(await debe(orderId)).toBe(nace)
    const { items } = await cuenta(orderId)
    expect(items.map(i => i.total.toFixed(2))).toEqual([nace])
    await agregaBebida(orderId)
    expect(await debe(orderId)).toBe(conBebida)
  })

  it('agregar la bebida y luego quitarla o anularla deja la cuenta como nació', async () => {
    const orderId = await llega(2)
    await removeOrderItem(m.venueId, orderId, await agregaBebida(orderId), (await cuenta(orderId)).version)
    expect(await debe(orderId)).toBe('230.00')
    const otra = await agregaBebida(orderId)
    const { version: expectedVersion } = await cuenta(orderId)
    await voidItems(m.venueId, orderId, { itemIds: [otra], reason: 'se equivocó', staffId: m.owner, expectedVersion })
    expect(await debe(orderId)).toBe('230.00')
  })

  it.each([
    ['la terminal', (orderId: string) => compItems(m.venueId, orderId, { itemIds: [], reason: 'cortesía', staffId: m.owner })],
    ['el POS', (orderId: string) => compWholeOrder({ venueId: m.venueId, orderId, reason: 'cortesía', staffId: m.owner })],
  ])('regalar toda la cuenta desde %s la deja en $0, extras incluidos', async (_desde, regalar) => {
    const orderId = await llega(2)
    await regalar(orderId)
    expect(await debe(orderId)).toBe('0.00')
  })

  it('10 % a ese renglón baja $23 de $230: el descuento cuenta los extras', async () => {
    const orderId = await llega(2)
    const { items, version: expectedVersion } = await cuenta(orderId)
    await applyDiscount(m.venueId, orderId, { type: 'PERCENTAGE', value: 10, itemIds: [items[0].id], staffId: m.owner, expectedVersion })
    expect(await debe(orderId)).toBe('207.00')
  })

  it('la factura de una persona lleva el corte y su extra por lo cobrado', async () => {
    const [renglon] = (await cuenta(await llega(1))).items
    const { items, motivos } = conceptosDesdeRenglon({ ...renglon, product: { taxRate: 0.16, objetoImp: '02' } } as never, '')
    expect(motivos).toEqual([])
    expect(items.map(i => [i.productName, importeConceptoCents(i)])).toEqual([
      ['Corte', 10000],
      ['Esmalte (Corte)', 1500],
    ])
  })
})
