/**
 * Integración (base REAL desechable) — hz:433063d4:D18: una venta SIN paquete paga las mismas consultas que antes de la función. La
 * pregunta «¿trae paquete?» viaja dentro de la consulta con que cada escritor ya lee la cuenta (`_count: CON_PAQUETE`), o se contesta con
 * los renglones que ya leyó; si alguien la vuelve a escribir como `items: {…}` o aparte, Prisma manda otra consulta con la cuenta bloqueada
 * y esta prueba la ve en el registro. Quedan fuera a propósito, con su lectura chica: devoluciones, la lealtad que se quita al devolver,
 * «Cambio» y editar la verificación de una venta.
 */
import '../../__helpers__/integration-setup'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'

jest.mock('@/utils/prismaClient', () => {
  const { PrismaClient } = jest.requireActual('@prisma/client')
  const consultas: string[] = []
  const db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL, log: [{ emit: 'event', level: 'query' }] })
  db.$on('query', (e: { query: string }) => consultas.push(e.query))
  return { __esModule: true, default: db, consultas }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))

import { applyAutomaticDiscounts, applyManualDiscount } from '@/services/dashboard/discountEngine.service'
import { getCustomerLoyalty, redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { applyOrderDiscountInTransaction, payCashOrder } from '@/services/mobile/order.mobile.service'
import { aplicarBeneficiosEnTx } from '@/services/online-ordering/beneficios.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'

jest.setTimeout(60_000)
const { consultas } = jest.requireMock('@/utils/prismaClient') as { consultas: string[] }
const D = (n: number) => new Prisma.Decimal(n)
const CUPON = `CONSULTAS${cuid().slice(-8).toUpperCase()}`

let orgId: string
let venueId: string
let staffId: string
let delCatalogo: string
const serial = `AVQD-${cuid()}`

beforeAll(async () => {
  const run = `d18-consultas-${cuid()}`
  orgId = (await prisma.organization.create({ data: { name: run, email: `${run}@example.test`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: run, slug: run, status: 'ACTIVE', seatCapExempt: true } })).id
  const descuento = (name: string, isAutomatic: boolean) =>
    prisma.discount.create({ data: { venueId, name, type: 'PERCENTAGE', value: D(10), scope: 'ORDER', isAutomatic, isStackable: true } })
  await descuento('Automático 1', true)
  await descuento('Automático 2', true)
  delCatalogo = (await descuento('De la caja', false)).id
  const cupon = await descuento('Cupón', false)
  await prisma.couponCode.create({ data: { discountId: cupon.id, code: CUPON } })
  staffId = (await prisma.staff.create({ data: { email: `${run}@staff.test`, firstName: 'Caja', lastName: 'Prueba' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  await prisma.terminal.create({ data: { venueId, serialNumber: serial, name: 'Terminal', type: 'TPV_ANDROID' } })
  // Puntos y sellos prendidos, como un negocio que usa la lealtad.
  await prisma.loyaltyConfig.create({
    data: { venueId, active: true, pointsPerDollar: 1, redemptionRate: 1, minPointsRedeem: 1, stampsEnabled: true, stampsRequired: 7 },
  })
})

afterAll(async () => {
  const deAqui = { customer: { venueId } }
  await prisma.paymentEffect.deleteMany({ where: { venueId } })
  await prisma.inventoryPosting.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampEvent.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await prisma.loyaltyTransaction.deleteMany({ where: deAqui })
  await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
  await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.couponCode.deleteMany({ where: { discount: { venueId } } })
  await prisma.discount.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.loyaltyConfig.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

/** Ana, con puntos para canjear y un premio de sellos del 10 % sin usar. */
async function clienta() {
  const { id } = await prisma.customer.create({ data: { venueId, firstName: 'Ana', loyaltyPoints: 50 } })
  const cartilla = await prisma.stampCard.create({
    data: { venueId, customerId: id, cycle: 1, stampsRequired: 7, stampsEarned: 7, completedAt: new Date() },
  })
  const premio = await prisma.stampReward.create({
    data: {
      venueId,
      customerId: id,
      stampCardId: cartilla.id,
      rewardType: 'PERCENTAGE',
      rewardValue: D(10),
      rewardLabel: '10 %',
      status: 'PENDING',
    },
  })
  return { customerId: id, premioId: premio.id }
}

/** Una venta de $200 de siempre, con dos productos (y su clienta, si se da). */
const venta = async (customerId?: string, extra: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
  (
    await prisma.order.create({
      data: {
        venueId,
        customerId,
        ...(customerId ? { orderCustomers: { create: { customerId, isPrimary: true } } } : {}),
        orderNumber: cuid(),
        contratoDePrecio: 'IVA_INCLUIDO',
        subtotal: D(200),
        taxAmount: D(0),
        total: D(200),
        remainingBalance: D(200),
        items: {
          create: ['Café', 'Pan'].map(productName => ({ productName, quantity: 1, unitPrice: D(100), taxAmount: D(0), total: D(100) })),
        },
        ...extra,
      },
    })
  ).id

/** Las consultas que manda `fn`. Prisma emite cada evento un instante después de resolver (ver `exchanges/contarConsultas.ts`). */
async function registrar(fn: () => Promise<unknown>): Promise<string[]> {
  const calma = async () => {
    for (let antes = -1; antes !== consultas.length; ) {
      antes = consultas.length
      await new Promise(r => setTimeout(r, 25))
    }
  }
  await calma()
  consultas.length = 0
  await fn()
  await calma()
  return consultas.filter(q => q !== 'SELECT 1')
}
/**
 * Las que van a la base sólo a preguntar por un renglón de paquete, con filtro o leyendo su columna. No lo son: la de la cuenta
 * (`FROM "Order"`), que no cuesta otra; la que lee los renglones para otra cosa (trae `productId`), que ya se hacía; ni la de la lealtad, que
 * en una sola pregunta por tarjetas de regalo y paquetes.
 */
const soloPorElPaquete = (qs: string[]) =>
  qs.filter(
    q => /"creditPackId"/.test(q) && !/ FROM "public"\."Order" /.test(q) && !/"productId"/.test(q) && !/"giftCardId" IS NOT NULL/.test(q),
  )

describe('hz:433063d4:D18 · una venta sin paquete no paga ninguna consulta de más por un descuento', () => {
  it.each<[string, (orderId: string) => Promise<unknown>]>([
    ['los automáticos del lote', orderId => applyAutomaticDiscounts(orderId, undefined, venueId)],
    ['un % puesto a mano', orderId => applyManualDiscount(orderId, 'PERCENTAGE', 10, 'A mano', undefined, undefined, undefined, venueId)],
    [
      'uno del catálogo, desde la caja',
      orderId =>
        withDeadlockRetry(tx => applyOrderDiscountInTransaction(tx, venueId, orderId, delCatalogo), {
          etiqueta: 'prueba',
        }),
    ],
  ])('%s', async (_nombre, aplicar) => {
    const orderId = await venta()
    const hechas = await registrar(() => aplicar(orderId))
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBeGreaterThan(0)
    expect(soloPorElPaquete(hechas)).toEqual([])
  })
})

describe('hz:433063d4:D18 · una venta sin paquete se cobra y usa su lealtad con las mismas consultas', () => {
  const cobrar = (orderId: string, extra: { isOfflineReplay?: boolean } = {}) =>
    payCashOrder(venueId, orderId, { amount: 20_000, tip: 0, staffId, idempotencyKey: cuid(), ...extra })

  const enLaTerminal = (orderId: string) =>
    recordOrderPayment(
      venueId,
      orderId,
      {
        amount: 20_000,
        tip: 0,
        method: 'CASH',
        source: 'TPV',
        status: 'COMPLETED',
        splitType: 'FULLPAYMENT',
        staffId,
        idempotencyKey: cuid(),
        paidProductsId: [],
        deviceSerialNumber: serial,
        currency: 'MXN',
        isInternational: false,
      } as any,
      staffId,
    )

  it.each([
    ['POS', cobrar],
    ['terminal', enLaTerminal],
  ])('cobrarla en efectivo, con clienta, puntos y sellos · %s', async (_donde, cobrarla) => {
    const { customerId } = await clienta()
    const orderId = await venta(customerId)
    const hechas = await registrar(async () => {
      await cobrarla(orderId)
      await new Promise(r => setTimeout(r, 1_500)) // la lealtad corre después de contestar
    })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).paymentStatus).toBe('PAID')
    expect(await prisma.loyaltyTransaction.count({ where: { orderId, type: 'EARN' } })).toBe(1)
    expect(await prisma.stampEvent.count({ where: { orderId, type: 'EARN' } })).toBe(1)
    expect(soloPorElPaquete(hechas)).toEqual([])
  })

  it('efectivo cobrado sin red que llega a una cuenta ya cancelada', async () => {
    const orderId = await venta(undefined, { status: 'CANCELLED' })
    const hechas = await registrar(() => cobrar(orderId, { isOfflineReplay: true }))
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).not.toBe('CANCELLED')
    expect(soloPorElPaquete(hechas)).toEqual([])
  })

  it.each<[string, (orderId: string, c: Awaited<ReturnType<typeof clienta>>) => Promise<unknown>]>([
    ['ver cuántos puntos caben', (orderId, c) => getCustomerLoyalty(venueId, c.customerId, orderId)],
    ['canjear puntos', (orderId, c) => redeemPointsToOrder(venueId, orderId, c.customerId, 30, staffId)],
    [
      'canjear un premio de sellos',
      (orderId, c) => redeemStampReward(venueId, orderId, c.premioId, { staffId, origen: { tipo: 'PANEL' } }),
    ],
    [
      'la tienda: cupón, premio y puntos a la vez',
      (orderId, { customerId, premioId }) =>
        withDeadlockRetry(
          tx => aplicarBeneficiosEnTx(tx, { venueId, orderId, customerId, eleccion: { cupon: CUPON, premioId, puntos: 30 } }),
          { etiqueta: 'prueba' },
        ),
    ],
    [
      'la tienda: cotizar con cupón y enseñar qué premio y cuántos puntos caben',
      (orderId, { customerId, premioId }) =>
        withDeadlockRetry(
          tx =>
            aplicarBeneficiosEnTx(
              tx,
              { venueId, orderId, customerId, eleccion: { cupon: CUPON } },
              { tolerante: true, puntosOfrecidos: 50, premiosOfrecidos: [{ id: premioId, etiqueta: '10 %', rewardType: 'PERCENTAGE' }] },
            ),
          { etiqueta: 'prueba' },
        ),
    ],
  ])('%s', async (_nombre, usar) => {
    const c = await clienta()
    const orderId = await venta(c.customerId)
    expect(soloPorElPaquete(await registrar(() => usar(orderId, c)))).toEqual([])
  })
})
