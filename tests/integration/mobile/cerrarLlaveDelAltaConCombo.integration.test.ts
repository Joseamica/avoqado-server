/**
 * hz:ca384958:D3 contra Postgres REAL: la caja cobra en EFECTIVO una venta con premio combo, el alta se queda sin respuesta y la cajera
 * toca «Cancelar». La caja no sabe si la venta nació: pide `release` con la llave del alta (un uuid) y el SERVIDOR, bajo el candado
 * de esa llave, o la encuentra o la deja cerrada.
 *  (a) sin venta: la llave queda cerrada y el POST tardío con esa llave da 409 `ORDER_KEY_RELEASED`; el premio nunca se canjea;
 *  (b) con la venta sin pagar: `release` la devuelve sin cerrar nada, la caja la cancela y el premio vuelve UNA vez.
 *
 * Correr (base desechable; nunca av-db-25): en la nube, con el comando de integración del CI (docs/agentes/verificacion.md, «La nube»).
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))

import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { cancelOrder, createOrderWithItems } from '@/services/mobile/order.mobile.service'
import { liberarLlaveDePagarDespues } from '@/services/mobile/pagarDespuesLlave'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

// Cancela ventas reales: sólo corre en una base de prueba local y desechable.
const url = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(url.hostname) ||
  !/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(url.pathname)
) {
  throw new Error('Exige una base de prueba local y desechable (nunca av-db-25).')
}

jest.setTimeout(120_000)

const SUF = `alta-combo-${process.pid}-${Date.now()}`
let venueId = ''
let staffId = ''
let pan = ''
let cafe = ''
let jugo = ''
let n = 0

beforeAll(async () => {
  ;({ venueId, staffId } = await crearNegocioDePrueba('alta-combo'))
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Menú', slug: `menu-${SUF}` } })
  const producto = async (nombre: string, precio: number) =>
    (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: nombre, sku: `${nombre}-${SUF}`, price: precio } })).id
  pan = await producto('Pan', 90)
  cafe = await producto('Cafe', 45)
  jugo = await producto('Jugo', 50)
})

afterAll(async () => {
  if (venueId) {
    await prisma.orderKeyRelease.deleteMany({ where: { venueId } })
    await limpiarNegocioDePrueba(venueId)
  }
  await prisma.$disconnect()
})

/** Un cliente con su premio combo (pan + café) PENDIENTE. */
async function clienteConCombo() {
  n += 1
  const customerId = (await prisma.customer.create({ data: { venueId, firstName: `C${n}` } })).id
  const cartilla = await prisma.stampCard.create({
    data: { customerId, venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  const premio = await prisma.stampReward.create({
    data: {
      stampCardId: cartilla.id,
      customerId,
      venueId,
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pan y café',
      parts: [
        { tipo: 'PRODUCTO', productId: pan, nombre: 'Pan' },
        { tipo: 'PRODUCTO', productId: cafe, nombre: 'Café' },
      ],
    },
  })
  return { customerId, rewardId: premio.id, version: premio.createdAt.toISOString() }
}

/** La venta de mostrador de la caja nueva, en efectivo: pan + café (el combo) + jugo; con el combo quedan $50 por cobrar. */
const ventaEnEfectivo = (c: Awaited<ReturnType<typeof clienteConCombo>>, externalId: string) =>
  ({
    staffId,
    orderType: 'TAKEOUT',
    source: 'AVOQADO_ANDROID',
    externalId,
    customerId: c.customerId,
    items: [pan, cafe, jugo].map(productId => ({ productId, quantity: 1 })),
    stampRewardId: c.rewardId,
    stampRewardVersion: c.version,
    stampRewardPartsAware: true,
    stampRewardComboAware: true,
    stampRewardExpectedDiscount: 13500,
    stampRewardExpectedTotal: 5000,
    metodoDePago: 'CASH',
    stampRewardCash: { receivedCents: 5000, tipCents: 0 },
  }) as never

const premioDe = async (id: string) => (await prisma.stampReward.findUniqueOrThrow({ where: { id }, select: { status: true } })).status
const devoluciones = (orderId: string) =>
  prisma.activityLog.count({ where: { venueId, action: 'ORDER_CANCEL_LOYALTY_RETURNED', entityId: orderId } })

describe('hz:ca384958:D3 · «Cancelar» con el alta del combo en duda · Postgres real', () => {
  it('(a) sin venta: la llave del alta queda cerrada, el POST tardío da 409 ORDER_KEY_RELEASED y el premio nunca se canjea', async () => {
    const c = await clienteConCombo()
    const llave = randomUUID()

    await expect(liberarLlaveDePagarDespues(venueId, llave, staffId)).resolves.toEqual({ released: true })
    await expect(createOrderWithItems(venueId, ventaEnEfectivo(c, llave))).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_KEY_RELEASED',
    })

    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(0)
    expect(await premioDe(c.rewardId)).toBe('PENDING')
    // La caja que vuelve a preguntar (otro arranque) sigue viendo la llave cerrada.
    await expect(liberarLlaveDePagarDespues(venueId, llave, staffId)).resolves.toEqual({ released: true })
  })

  it('(b) con la venta sin pagar: release la devuelve sin cerrar nada; cancelarla la deja CANCELLED y el premio vuelve UNA vez', async () => {
    const c = await clienteConCombo()
    const llave = randomUUID()
    const creada = await createOrderWithItems(venueId, ventaEnEfectivo(c, llave))
    expect(creada.stampReward).toMatchObject({ applied: true, combo: true })
    expect(await premioDe(c.rewardId)).not.toBe('PENDING')

    await expect(liberarLlaveDePagarDespues(venueId, llave, staffId)).resolves.toEqual({
      released: false,
      order: expect.objectContaining({ id: creada.id, paymentStatus: 'PENDING' }),
    })
    expect(await prisma.orderKeyRelease.count({ where: { venueId, externalId: llave } })).toBe(0)

    await cancelOrder(venueId, creada.id, 'la caja canceló con el alta en duda', staffId)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: creada.id }, select: { status: true } })).status).toBe('CANCELLED')
    expect(await premioDe(c.rewardId)).toBe('PENDING')
    expect(await devoluciones(creada.id)).toBe(1)

    // La intención se repite (la caja reintentó tras perder la respuesta): nada se devuelve dos veces.
    await expect(cancelOrder(venueId, creada.id, 'otra vez', staffId)).resolves.toBeUndefined()
    expect(await devoluciones(creada.id)).toBe(1)
  })
})
