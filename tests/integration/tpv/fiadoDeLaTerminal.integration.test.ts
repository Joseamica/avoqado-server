/**
 * hz:ec8ddb18:D3 (DINERO), contra PostgreSQL. La terminal guarda un «Pagar después» antes de mandarlo (`/tpv/…/with-items`); si se pierde
 * la respuesta lo sube otra vez por `/mobile` con la MISMA llave, o pregunta por ella y la cierra. Nunca quedan dos cuentas, ni una cuenta
 * y la venta devuelta a «Cobrar».
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems as crearEnTerminal } from '@/services/tpv/order.tpv.service'
import { createOrderWithItems as crearEnMovil, payCashOrder } from '@/services/mobile/order.mobile.service'
import { cuentasPorCobrar } from '@/services/tpv/cuentasPorCobrar.service'
import { liberarLlaveDePagarDespues } from '@/services/mobile/pagarDespuesLlave'
import * as ventaDeCobrar from '@/services/shared/ventaDeCobrar'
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

  it('P1 el dueño subió el precio mientras la cuenta esperaba en la terminal: se guarda por lo que vio la clienta', async () => {
    const llave = randomUUID()
    const te = await prisma.product.create({
      data: {
        venueId,
        categoryId: (await prisma.menuCategory.findFirstOrThrow({ where: { venueId } })).id,
        sku: llave,
        name: 'Té',
        price: 50,
      },
    })
    const catalogAt = new Date().toISOString()
    await prisma.product.update({ where: { id: te.id }, data: { price: 80 } })

    const items = [{ externalId: `${llave}:0`, productId: te.id, quantity: 2, displayedUnitPrice: 5000, catalogAt }]
    expect(await subida(llave, { items })).toMatchObject({ total: 90 })
  })

  it('subió horas después: en «Cuentas por cobrar» sale la hora en que se dejó', async () => {
    const llave = randomUUID()
    const cuandoSeDejo = new Date(Date.now() - 3 * 60 * 60 * 1000)
    const { id } = await subida(llave, { createdAtLocal: cuandoSeDejo.getTime() })

    await expect(cuentasPorCobrar(venueId, { orderId: id })).resolves.toMatchObject({ cuentas: [{ id, createdAt: cuandoSeDejo }] })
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

// La cajera tocó «Cobrar» (la venta nació «para cobrar»), se perdió la respuesta y la dejó en «Pagar después» con la MISMA llave.
describe('la venta que ya había nacido «para cobrar» y vuelve como «Pagar después»', () => {
  const paraCobrar = (llave: string) => enLinea(llave, { payLater: false })

  it('P1 al subirla queda como fiado: si no, no saldría en «Cuentas por cobrar»', async () => {
    const llave = randomUUID()
    const primera = await paraCobrar(llave)

    expect(await subida(llave)).toMatchObject({ id: primera.id, paymentStatus: 'PENDING' })
    expect(await cuentas(llave)).toMatchObject([{ id: primera.id, payLater: true }])
  })

  it('P1 al preguntar por su llave (cupón o PIN) también; sin decir que es un fiado, no se toca', async () => {
    const llave = randomUUID()
    const primera = await paraCobrar(llave)

    await liberarLlaveDePagarDespues(venueId, llave, staffId, ana)
    expect(await cuentas(llave)).toMatchObject([{ payLater: false }])
    await expect(liberarLlaveDePagarDespues(venueId, llave, staffId, ana, true)).resolves.toMatchObject({
      released: false,
      order: { id: primera.id, total: 90, paymentStatus: 'PENDING' },
    })
    expect(await cuentas(llave)).toMatchObject([{ payLater: true }])
  })

  it('P1 si ya la cobraron o la cancelaron no la vuelve fiado, y contesta cómo está', async () => {
    const [pagada, cancelada] = [randomUUID(), randomUUID()]
    const cobrada = await paraCobrar(pagada)
    await payCashOrder(venueId, cobrada.id, { amount: 9000, tip: 0, staffId, idempotencyKey: `cob-${pagada}` } as never)
    const anulada = await paraCobrar(cancelada)
    await prisma.order.update({ where: { id: anulada.id }, data: { status: 'CANCELLED' } })

    expect(await subida(pagada)).toMatchObject({ id: cobrada.id, paymentStatus: 'PAID' })
    expect(await subida(cancelada)).toMatchObject({ id: anulada.id, status: 'CANCELLED' })
    expect(await cuentas(pagada)).toMatchObject([{ payLater: false }])
    expect(await cuentas(cancelada)).toMatchObject([{ payLater: false }])
  })
})

// Mientras la terminal no sabía, otra caja siguió con la cuenta. Las dos puertas le contestan cómo está AHORA y qué fue de ella.
describe('lo que la terminal necesita saber de la cuenta que ya existía (Codex código r1)', () => {
  const lasDosPuertas = async (llave: string) => {
    const porSuLlave = await liberarLlaveDePagarDespues(venueId, llave, staffId, ana, true)
    if (porSuLlave.released) throw new Error('la cuenta existe: su llave no se cierra')
    return [await subida(llave), porSuLlave.order]
  }

  it('P1 se juntó con otra: dice con cuál, para que nadie la vuelva a fiar', async () => {
    const llave = randomUUID()
    const { id } = await enLinea(llave)
    const destino = await enLinea(randomUUID())
    await prisma.order.update({ where: { id }, data: { status: 'CANCELLED', mergedIntoOrderId: destino.id } })

    for (const r of await lasDosPuertas(llave))
      expect(r).toMatchObject({ id, status: 'CANCELLED', juntadaCon: { orderId: destino.id, orderNumber: destino.orderNumber } })
  })

  it('P1 la cobraron con propina: el importe de la venta va sin ella', async () => {
    const llave = randomUUID()
    const { id } = await enLinea(llave)
    await payCashOrder(venueId, id, { amount: 9000, tip: 1000, staffId, idempotencyKey: `cob-${llave}` } as never)

    for (const r of await lasDosPuertas(llave)) expect(r).toMatchObject({ id, total: 100, saleTotal: 90, paymentStatus: 'PAID' })
  })

  it('P1 nació «para cobrar» y ya tiene un abono: contesta que NO quedó como fiado', async () => {
    const llave = randomUUID()
    const { id } = await enLinea(llave, { payLater: false })
    await payCashOrder(venueId, id, { amount: 4000, tip: 0, staffId, idempotencyKey: `cob-${llave}` } as never)

    for (const r of await lasDosPuertas(llave)) expect(r).toMatchObject({ id, paymentStatus: 'PARTIAL', payLater: false })
  })

  it('P1 la cancelan entre que se busca y se contesta: contesta cancelada, no lo que leyó antes', async () => {
    const llave = randomUUID()
    const { id } = await enLinea(llave, { payLater: false })
    const deVerdad = ventaDeCobrar.dejarComoPagarDespues
    const espia = jest.spyOn(ventaDeCobrar, 'dejarComoPagarDespues').mockImplementation(async (db, v, o) => {
      await db.order.update({ where: { id: o }, data: { status: 'CANCELLED' } })
      return deVerdad(db, v, o)
    })
    try {
      expect(await subida(llave)).toMatchObject({ id, status: 'CANCELLED', payLater: false })
      await prisma.order.update({ where: { id }, data: { status: 'PENDING' } })
      await expect(liberarLlaveDePagarDespues(venueId, llave, staffId, ana, true)).resolves.toMatchObject({
        released: false,
        order: { id, status: 'CANCELLED', payLater: false },
      })
    } finally {
      espia.mockRestore()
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
