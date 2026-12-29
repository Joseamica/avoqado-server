/**
 * hz:ec8ddb18:D3 (DINERO), contra PostgreSQL. La terminal guarda un «Pagar después» antes de mandarlo (`/tpv/…/with-items`); si se pierde
 * la respuesta lo sube otra vez por `/mobile` con la MISMA llave, o pregunta por ella y la cierra. Nunca quedan dos cuentas, ni una cuenta
 * y la venta devuelta a «Cobrar».
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems as crearEnTerminal } from '@/services/tpv/order.tpv.service'
import { createOrderWithItems as crearEnMovil } from '@/services/mobile/order.mobile.service'
import { liberarLlaveDePagarDespues } from '@/services/mobile/pagarDespuesLlave'
import { crearNegocioDePrueba, limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), broadcastToVenue: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local aislada (avoqado_<x>_test…), nunca av-db-25.')
}

jest.setTimeout(60_000)
let venueId = ''
let staffId = ''
let cafeId = ''
let ana = ''

beforeAll(async () => {
  ;({ venueId, staffId } = await crearNegocioDePrueba('d3-fiado'))
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Cafés', slug: 'cafes' } })
  cafeId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, sku: `${venueId}-cafe`, name: 'Café', price: 50 } }))
    .id
  ana = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
})

afterAll(async () => {
  if (venueId) {
    await prisma.orderKeyRelease.deleteMany({ where: { venueId } })
    await limpiarNegocioDePrueba(venueId)
  }
  await prisma.$disconnect()
})

/** El intento en línea de la terminal (pesos). */
const enLinea = (externalId: string, extra: Record<string, unknown> = {}) =>
  crearEnTerminal(venueId, {
    items: [{ productId: cafeId, quantity: 2 }],
    staffId,
    orderType: 'DINE_IN',
    customerId: ana,
    taxAmount: 0,
    subtotal: 100,
    discount: 10,
    total: 90,
    tip: 0,
    payLater: true,
    externalId,
    performedBy: staffId,
    ...extra,
  } as never)

/** La misma cuenta, subida después por la terminal (centavos). */
const subida = (externalId: string, extra: Record<string, unknown> = {}) =>
  crearEnMovil(venueId, {
    items: [{ externalId: `${externalId}:0`, productId: cafeId, quantity: 2 }],
    staffId,
    source: 'TPV',
    orderType: 'DINE_IN',
    customerId: ana,
    discount: 1000,
    payLater: true,
    externalId,
    isOfflineReplay: true,
    createdAtLocal: Date.now(),
    ...extra,
  } as never)

const cuentas = (externalId: string) =>
  prisma.order.findMany({
    where: { venueId, externalId },
    select: { id: true, total: true, payLater: true, paymentStatus: true, status: true },
  })

describe('la terminal sube otra vez un «Pagar después» que se quedó sin respuesta', () => {
  it('P1 la cuenta ya existía: devuelve la MISMA, con el mismo total, y sigue siendo un fiado', async () => {
    const llave = randomUUID()
    const primera = await enLinea(llave)
    const otra = await subida(llave)

    expect(otra).toMatchObject({ id: primera.id, total: 90 })
    expect(await cuentas(llave)).toMatchObject([{ id: primera.id, payLater: true, paymentStatus: 'PENDING', status: 'PENDING' }])
  })

  it('P1 el primer envío no llegó: la crea con lo que vio la clienta', async () => {
    const llave = randomUUID()
    expect(await subida(llave)).toMatchObject({ total: 90, paymentStatus: 'PENDING' })
    expect(await cuentas(llave)).toMatchObject([{ payLater: true }])
  })

  it('P1 los dos envíos llegan a la vez: una sola cuenta', async () => {
    for (let i = 0; i < 5; i++) {
      const llave = randomUUID()
      // El envío en línea que llega después de la subida puede contestar 409 (la cuenta de la cola nace CONFIRMED): ya nadie lo espera.
      const [, b] = await Promise.allSettled([enLinea(llave), subida(llave)])
      const quedaron = await cuentas(llave)
      expect(quedaron).toMatchObject([{ payLater: true }])
      expect(b).toMatchObject({ status: 'fulfilled', value: { id: quedaron[0].id, total: 90 } })
    }
  })
})

describe('la terminal cierra la llave antes de regresar la venta a «Cobrar»', () => {
  it('P1 cerrada la llave, el envío en línea que llega tarde ya no crea la cuenta (409 ORDER_KEY_RELEASED)', async () => {
    const llave = randomUUID()
    await expect(liberarLlaveDePagarDespues(venueId, llave, staffId)).resolves.toEqual({ released: true })

    await expect(enLinea(llave)).rejects.toMatchObject({ statusCode: 409, code: 'ORDER_KEY_RELEASED' })
    expect(await cuentas(llave)).toHaveLength(0)
  })

  it('P1 el envío y el cierre a la vez: queda la cuenta o la llave cerrada, nunca las dos', async () => {
    for (let i = 0; i < 6; i++) {
      const llave = randomUUID()
      const [crear, cerrar] = await Promise.allSettled([enLinea(llave), liberarLlaveDePagarDespues(venueId, llave, staffId)])
      const cerradas = await prisma.orderKeyRelease.count({ where: { venueId, externalId: llave } })

      expect((await cuentas(llave)).length + cerradas).toBe(1)
      expect(cerrar.status).toBe('fulfilled')
      expect(crear.status).toBe(cerradas ? 'rejected' : 'fulfilled')
    }
  })
})
