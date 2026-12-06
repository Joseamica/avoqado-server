/**
 * 🔴 DINERO, contra PostgreSQL real (tarjeta de sellos fase 1, Codex código r2 · R5 y R3; hz:ca384958:D2).
 *
 * La CAJERA cobró en efectivo SIN red con el premio descontado como lo estimó su caja ($45); al volver la red, la cola crea la venta
 * (`isOfflineReplay` + `createdAtLocal`, la caja nueva con `stampRewardPartsAware`) y el SERVIDOR calcula otro premio ($30: la pieza
 * es el café). La venta ya ocurrió: no se le exige lo que cobró la caja. Se canjea UNA vez por el monto del SERVIDOR, la cuenta queda
 * debiendo la diferencia y queda el rastro `STAMP_REWARD_NOT_AS_CHARGED`. El reenvío con la MISMA llave no vuelve a canjear.
 * R5b (Codex r3): después la cola sube el efectivo por su ruta (`POST …/orders/:orderId/pay`, con su llave): queda GUARDADO un solo
 * cobro de $30 y la venta debiendo $15, también al reenviar el cobro con la misma llave.
 *
 * R3: la marca `isOfflineReplay` SOLA (sin la hora de captura) ya no salta la guarda: esa venta recibe `STAMP_REWARD_AMOUNT_CHANGED`,
 * como una venta en vivo, y el premio sigue por cobrar.
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'

// El rastro es una fila de ActivityLog: se escribe de verdad (la configuración de integración lo deja en `jest.fn()`).
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
// R5b: la ruta REAL del cobro de la cola; sólo la identidad viene de una cabecera de prueba (permiso y servicio, reales).
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const actorId = req.get('x-test-actor')
    if (!actorId) return res.status(401).json({ success: false, message: 'Autenticación requerida' })
    Object.assign(req, { authContext: { userId: actorId, venueId: req.params.venueId, orgId: req.params.venueId, role: 'CASHIER' } })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use((error: { statusCode?: number; message?: string; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code })
})

const venueId = `itest-premio-replica-${randomUUID()}`
let staffId: string
let customerId: string
let cafeId: string
let latteId: string
let ciclo = 0

beforeAll(async () => {
  await prisma.organization.create({ data: { id: venueId, name: venueId, email: `${venueId}@test.example`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: venueId, slug: venueId } })
  staffId = (await prisma.staff.create({ data: { email: `${venueId}@staff.test`, firstName: 'Caja', lastName: 'Sin red' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' } })
  customerId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana', lastName: 'López' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: 'barra' } })
  cafeId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Café', sku: 'REPLICA-CAFE', price: 30 } })).id
  latteId = (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: 'Latte', sku: 'REPLICA-LATTE', price: 45 } }))
    .id
})

afterAll(async () => {
  if (!venueId) return
  await prisma.stampReward.updateMany({ where: { venueId }, data: { orderDiscountId: null } })
  const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 100 })).map(o => o.id)
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderCustomer.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.paymentEffect.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.stampReward.deleteMany({ where: { venueId } })
  await prisma.stampCard.deleteMany({ where: { venueId } })
  await prisma.walletPassOutbox.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: venueId } })
})

/** «Café gratis»: un premio ganado que regala EL CAFÉ (la parte congelada al nacer), pendiente en su propia cartilla. */
async function cafeGratis(): Promise<string> {
  const cartilla = await prisma.stampCard.create({
    data: { customerId, venueId, cycle: ++ciclo, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  const premio = await prisma.stampReward.create({
    data: {
      stampCardId: cartilla.id,
      customerId,
      venueId,
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      rewardLabel: 'Café gratis',
      parts: [{ tipo: 'PRODUCTO', productId: cafeId, nombre: 'Café' }],
    },
  })
  return premio.id
}

/** Lo que manda la cola de la caja nueva al volver la red: café $30 + latte $45, el premio y lo que la caja descontó ($45). */
const ventaDeLaCola = (llave: string, premio: string, extra: Record<string, unknown> = {}) =>
  ({
    staffId,
    customerId,
    source: 'AVOQADO_ANDROID',
    orderType: 'TAKEOUT',
    items: [
      { productId: cafeId, quantity: 1 },
      { productId: latteId, quantity: 1 },
    ],
    externalId: llave,
    stampRewardId: premio,
    stampRewardExpectedDiscount: 4500,
    stampRewardPartsAware: true,
    isOfflineReplay: true,
    ...extra,
  }) as any

/** Las filas del rastro de esta venta (el rastro sale después del commit y sin esperarlo: se espera a que estén `n`). */
async function rastros(orderId: string, n: number) {
  const leer = () =>
    prisma.activityLog.findMany({
      where: { venueId, action: 'STAMP_REWARD_NOT_AS_CHARGED', entityId: orderId },
      orderBy: { createdAt: 'asc' },
      take: 10,
    })
  const hasta = Date.now() + 5_000
  let filas = await leer()
  while (filas.length < n && Date.now() < hasta) {
    await new Promise(r => setTimeout(r, 50))
    filas = await leer()
  }
  return filas
}

describe('premio en una venta de la cola sin red (PostgreSQL real)', () => {
  it('🔴 R5: se canjea UNA vez por el monto del SERVIDOR, la cuenta debe la diferencia y queda el rastro; el reenvío no canjea otra vez', async () => {
    const premio = await cafeGratis()
    const llave = `offline-order:${randomUUID()}`
    // La cajera vendió hace 10 min sin red; la cola lo sube ahora.
    const venta = ventaDeLaCola(llave, premio, { createdAtLocal: Date.now() - 10 * 60_000 })

    const primera = await createOrderWithItems(venueId, venta)

    // Importe asentado: el del SERVIDOR (la pieza es el café, $30), no los $45 que estimó la caja.
    expect(primera.stampReward).toMatchObject({ applied: true, discountAmount: 30, rewardLabel: 'Café gratis' })
    expect(primera).toMatchObject({ subtotal: 75, discountAmount: 30, total: 45 })
    const orden = await prisma.order.findUniqueOrThrow({
      where: { id: primera.id },
      select: {
        subtotal: true,
        discountAmount: true,
        serviceChargeAmount: true,
        contratoDePrecio: true,
        taxAmount: true,
        status: true,
        total: true,
      },
    })
    expect(Number(orden.discountAmount)).toBe(30)
    expect(Number(orden.total)).toBe(45)

    // UN canje: el premio quemado y ligado a la única fila de descuento de la venta, dirigida al renglón del café.
    const descuentos = await prisma.orderDiscount.findMany({ where: { orderId: primera.id }, take: 10 })
    expect(descuentos).toHaveLength(1)
    expect(Number(descuentos[0].amount)).toBe(30)
    const cafe = await prisma.orderItem.findFirstOrThrow({ where: { orderId: primera.id, productId: cafeId } })
    expect(descuentos[0].reparto).toMatchObject({ alcance: 'DIRIGIDO', renglones: { [cafe.id]: 3000 } })
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: premio } })).toMatchObject({
      status: 'REDEEMED',
      orderDiscountId: descuentos[0].id,
    })

    // El rastro: lo que la caja cobró contra lo que confirmó el servidor.
    const alPrincipio = await rastros(primera.id, 1)
    expect(alPrincipio).toHaveLength(1)
    expect(alPrincipio[0].data).toMatchObject({ stampRewardId: premio, expectedCents: 4500, confirmedCents: 3000 })

    // Reenvío con la MISMA llave (la cola perdió la respuesta): la misma venta, el mismo premio, ningún canje nuevo.
    const segunda = await createOrderWithItems(venueId, venta)

    expect(segunda.id).toBe(primera.id)
    expect(segunda.stampReward).toMatchObject({ applied: true, discountAmount: 30, rewardLabel: 'Café gratis' })
    expect(await prisma.order.count({ where: { venueId, externalId: llave } })).toBe(1)
    expect(await prisma.orderDiscount.count({ where: { orderId: primera.id } })).toBe(1)
    expect(Number((await prisma.order.findUniqueOrThrow({ where: { id: primera.id } })).total)).toBe(45)
    // ponytail: el reenvío vuelve a anotar la MISMA diferencia (así es en develop: `ensureStampRewardOnExistingOrder` deja su rastro con
    // el resultado final). Dos líneas iguales para una venta; si se quiere una sola, el reenvío que no canjeó no anota.
    const alFinal = await rastros(primera.id, 2)
    expect(alFinal).toHaveLength(2)
    for (const fila of alFinal) expect(fila.data).toMatchObject({ stampRewardId: premio, expectedCents: 4500, confirmedCents: 3000 })

    // R5b · la cola sube el efectivo que la cajera recibió: $30 ($75 − los $45 que su caja descontó), con el cuerpo de la cola.
    const llaveDelCobro = randomUUID()
    const cobro = {
      amount: 3000,
      tip: 0,
      status: 'COMPLETED',
      method: 'CASH',
      splitType: 'FULLPAYMENT',
      staffId,
      source: 'AVOQADO_ANDROID',
      idempotencyKey: llaveDelCobro,
      isOfflineReplay: true,
      createdAtLocal: Date.now() - 10 * 60_000,
    }
    const pagar = () =>
      request(app).post(`/api/v1/mobile/venues/${venueId}/orders/${primera.id}/pay`).set('x-test-actor', staffId).send(cobro)
    const guardado = async () => {
      const [cuenta, cobros] = await Promise.all([
        prisma.order.findUniqueOrThrow({
          where: { id: primera.id },
          select: { paidAmount: true, remainingBalance: true, paymentStatus: true, total: true },
        }),
        prisma.payment.findMany({ where: { venueId, orderId: primera.id }, select: { id: true, amount: true, status: true }, take: 10 }),
      ])
      return {
        pagado: Number(cuenta.paidAmount),
        debe: Number(cuenta.remainingBalance),
        estado: cuenta.paymentStatus,
        total: Number(cuenta.total),
        cobros: cobros.map(c => ({ id: c.id, monto: Number(c.amount), estado: c.status })),
      }
    }

    const res = await pagar()

    expect(res.status).toBe(200)
    // En Postgres: UN cobro de $30 y la venta debiendo $15 (lo que el servidor no reconoció del premio), con su rastro arriba.
    const trasPagar = await guardado()
    expect(trasPagar).toMatchObject({ pagado: 30, debe: 15, estado: 'PARTIAL', total: 45 })
    expect(trasPagar.cobros).toEqual([{ id: expect.any(String), monto: 30, estado: 'COMPLETED' }])

    // El reenvío del cobro con la MISMA llave (la cola perdió la respuesta): el mismo cobro, nada nuevo guardado.
    const reintento = await pagar()

    expect(reintento.status).toBe(200)
    expect(reintento.body.payment.paymentId).toBe(res.body.payment.paymentId)
    expect(await guardado()).toEqual(trasPagar)
  })

  it('🔴 R3: la marca de la cola SIN la hora de captura no salta la guarda: no se aplica, dice el monto nuevo y el premio sigue', async () => {
    const premio = await cafeGratis()

    const r = await createOrderWithItems(venueId, ventaDeLaCola(`offline-order:${randomUUID()}`, premio))

    expect(r.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', discount: 30 })
    expect(r).toMatchObject({ subtotal: 75, discountAmount: 0, total: 75 })
    expect(await prisma.orderDiscount.count({ where: { orderId: r.id } })).toBe(0)
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: premio } })).toMatchObject({
      status: 'PENDING',
      orderDiscountId: null,
    })
  })

  it('R3: con la hora de captura una hora DESPUÉS de la llegada (no pudo venderse antes) tampoco', async () => {
    const premio = await cafeGratis()

    const r = await createOrderWithItems(
      venueId,
      ventaDeLaCola(`offline-order:${randomUUID()}`, premio, { createdAtLocal: Date.now() + 60 * 60_000 }),
    )

    expect(r.stampReward).toMatchObject({ applied: false, code: 'STAMP_REWARD_AMOUNT_CHANGED', discount: 30 })
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: premio } })).toMatchObject({ status: 'PENDING' })
  })

  it('🔴 R3b: la reserva del efectivo que sube al instante desde una tableta con el reloj 2 min adelantado sigue siendo la cola', async () => {
    const premio = await cafeGratis()

    const r = await createOrderWithItems(
      venueId,
      ventaDeLaCola(`offline-order:${randomUUID()}`, premio, { createdAtLocal: Date.now() + 2 * 60_000 }),
    )

    expect(r.stampReward).toMatchObject({ applied: true, discountAmount: 30, rewardLabel: 'Café gratis' })
    expect(await prisma.stampReward.findUniqueOrThrow({ where: { id: premio } })).toMatchObject({ status: 'REDEEMED' })
  })
})
