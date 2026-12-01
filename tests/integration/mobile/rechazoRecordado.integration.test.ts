/**
 * 🔴 hz:52819893:D6 · el SERVIDOR recuerda el efectivo que rechazó EN VIVO, contra Postgres REAL y por la ruta HTTP de las apps.
 *
 *   CAJERA B liquida la mesa → CAJERA A toca «Finalizar cobro» (llave K) → 400 «Order is already paid»
 *   → ⚠️ la app de A muere antes de borrar su apartado → al reabrir, su cola manda K con `isOfflineReplay`
 *   → ANTES: S1 lo registraba sobre la cuenta pagada (pagada dos veces) · AHORA: el MISMO 400 y ningún pago.
 *
 *   I1 · ya pagada (HTTP y el PAY_CASH del sync) · I2 · 409 ORDER_BALANCE_CHANGED · I3 · la cancelada NO se recuerda (Codex r2 #1)
 *   I4 · control S1: una llave que nunca se rechazó se registra como hoy
 *   I7 · un registro NO efectivo (transferencia) rechazado en vivo NO se recuerda: «Sí, se cobró» lo registra por S1 (founder 1-dic «B») · I8 · control: el efectivo sí se recuerda
 *   I5 · dos envíos en vivo de la misma llave a la vez · I6 · el reenvío ya esperaba el candado de la cuenta cuando se rechazó en vivo
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { InventoryMethod, Prisma, StaffRole, Unit } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
// La ruta real; sólo la identidad viene de una cabecera de prueba (permiso, propiedad de mesa y servicio, reales).
// `@/app` (el manejador de errores de producción) carga TODAS las rutas: lo demás del módulo se conserva.
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  ...jest.requireActual('@/middlewares/authenticateToken.middleware'),
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const actorId = req.get('x-test-actor')
    if (!actorId) return res.status(401).json({ success: false, message: 'Autenticación requerida' })
    Object.assign(req, { authContext: { userId: actorId, venueId: req.params.venueId, orgId: req.params.venueId, role: 'OWNER' } })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  ...jest.requireActual('@/middlewares/registerDevice.middleware'),
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

import prisma from '@/utils/prismaClient'
import { globalErrorHandler } from '@/app'
import { cancelOrder, payCashOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
// El manejador de errores de producción: el cuerpo del reenvío se compara con el de la respuesta en vivo, byte por byte.
app.use(globalErrorHandler)

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9_]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

const fixture = `rechazo-${randomUUID().slice(0, 8)}`
let venueId: string
let staffA: string
let staffB: string
let productId: string
let seq = 0
const device = `device-${fixture}`

beforeAll(async () => {
  const organizationId = (await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL', timezone: 'America/Mexico_City' },
    })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  await encenderIvaPorProducto(venueId)
  staffA = (await prisma.staff.create({ data: { email: `a-${fixture}@staff.test`, firstName: 'Caja', lastName: 'A', active: true } })).id
  staffB = (await prisma.staff.create({ data: { email: `b-${fixture}@staff.test`, firstName: 'Caja', lastName: 'B', active: true } })).id
  await prisma.staffVenue.createMany({
    data: [
      { venueId, staffId: staffA, role: StaffRole.OWNER },
      { venueId, staffId: staffB, role: StaffRole.OWNER },
    ],
  })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `barra-${fixture}` } })).id
  productId = (
    await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: 'Café',
        sku: `CAFE-${fixture}`,
        price: new Prisma.Decimal(100),
        taxRate: new Prisma.Decimal(0),
        trackInventory: false,
        inventoryMethod: InventoryMethod.QUANTITY,
        unit: Unit.PIECE,
      },
    })
  ).id
})

afterAll(async () => {
  // En CI las suites comparten UNA base: los efectos de pago PENDING de este negocio los reclamaría el worker de otra suite.
  await prisma.paymentEffect.deleteMany({ where: { venueId } })
  await prisma.$disconnect()
})

const params = (intents: any[]) => ({ venueId, staffId: staffA, deviceId: device, intents, authorizeIntent: () => true })
const pausa = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const pagar = (orderId: string, actor: string, cuerpo: Record<string, unknown>) =>
  request(app).post(`/api/v1/mobile/venues/${venueId}/orders/${orderId}/pay`).set('x-test-actor', actor).send(cuerpo)

/** A abre una mesa con UN café de $100. */
async function mesaDe100(): Promise<{ orderId: string; localOrderId: string }> {
  const table = await prisma.table.create({ data: { venueId, number: randomUUID().slice(0, 6), capacity: 2, qrCode: randomUUID() } })
  const localOrderId = randomUUID()
  const [abierta, pedido] = await processIntents(
    params([
      { id: randomUUID(), seq: ++seq, type: 'OPEN_TABLE', payload: { tableId: table.id, covers: 1, localOrderId } },
      { id: randomUUID(), seq: ++seq, type: 'ADD_ITEMS', payload: { localOrderId, items: [{ productId, quantity: 1 }] } },
    ]),
  )
  expect([abierta.status, pedido.status]).toEqual(['ACKED', 'ACKED'])
  const orderId = String(abierta.result!.orderId)
  const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
  expect(Number(orden.total)).toBe(100)
  return { orderId, localOrderId }
}

async function cobrosDe(orderId: string): Promise<number[]> {
  const pagos = await prisma.payment.findMany({
    where: { venueId, orderId, status: 'COMPLETED', type: { not: 'REFUND' } },
    select: { amount: true },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
  return pagos.map(p => Number(p.amount))
}

const rechazoDe = (idempotencyKey: string) =>
  prisma.cobroRechazado.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey } } })

/** B liquida la mesa en vivo. */
const bLiquida = (orderId: string, cents = 10000) =>
  payCashOrder(venueId, orderId, { amount: cents, tip: 0, staffId: staffB, idempotencyKey: `vivo-B-${randomUUID()}` })

describe('D6 · la llave que el servidor rechazó en vivo recibe la MISMA respuesta y no se registra', () => {
  it('🔴 I1 ya pagada: el 400 en vivo queda guardado; la cola HTTP y el PAY_CASH del sync con esa llave reciben el mismo 400 y la cuenta sigue con UN cobro (antes: dos)', async () => {
    const { orderId, localOrderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave })
    expect([vivo.status, vivo.body]).toEqual([400, { message: 'Order is already paid' }])
    expect(await rechazoDe(llave)).toMatchObject({
      orderId,
      statusCode: 400,
      message: 'Order is already paid',
      code: null,
      amountCents: 10000,
    })

    // La app murió antes de borrar su apartado: el barrido lo da por cobrado y la cola manda la MISMA llave.
    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })
    expect([cola.status, cola.body]).toEqual([vivo.status, vivo.body])

    // Por la cola de mesas sin red (PAY_CASH: la llave es el id del intent), tampoco.
    const [ack] = await processIntents(
      params([{ id: llave, seq: ++seq, type: 'PAY_CASH', payload: { localOrderId, amountCents: 10000, tipCents: 0, method: 'CASH' } }]),
    )
    expect(ack.status).toBe('REJECTED')

    expect(await cobrosDe(orderId)).toEqual([100])
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentStatus: true, paidAmount: true } })
    expect([orden.paymentStatus, Number(orden.paidAmount)]).toEqual(['PAID', 100])
  })

  it('🔴 I2 409 ORDER_BALANCE_CHANGED: otra caja abonó $60 y el efectivo de $60 de A ya no cabe; su reenvío recibe el mismo 409 (status, message, code y details)', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId, 6000) // faltan $40
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 6000, tip: 0, idempotencyKey: llave, expectedRemainingCents: 10000 })
    expect(vivo.status).toBe(409)
    expect(vivo.body).toMatchObject({ code: 'ORDER_BALANCE_CHANGED', details: { remainingCents: 4000, expectedRemainingCents: 10000 } })

    const cola = await pagar(orderId, staffA, { amount: 6000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })
    expect([cola.status, cola.body]).toEqual([vivo.status, vivo.body])
    expect(await cobrosDe(orderId)).toEqual([60])
  })

  it('I3 Codex r2 #1: el 400 de cuenta CANCELADA NO se recuerda; su reenvío de la cola la reabre como hoy (S1, AJENO pendiente de la dirección)', async () => {
    const { orderId } = await mesaDe100()
    await cancelOrder(venueId, orderId, 'la anuló el gerente', staffB)
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave })
    expect([vivo.status, vivo.body.code]).toEqual([400, 'ORDER_CANCELLED_NO_NEW_CHARGE'])
    expect(await rechazoDe(llave)).toBeNull()

    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })
    expect(cola.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100])
  })

  // 🔴 Founder 1-dic «B: arréglalo». CAJERA A registra una transferencia en vivo → CAJERA B ya liquidó la mesa → 400 (hz:3642d917:D6)
  // → GERENTE comprueba el dinero y toca «Sí, se cobró» → la app manda la MISMA llave con `isOfflineReplay`.
  // ANTES (#697 sobre #699): se repetía el 400 y el dinero del banco quedaba fuera de Avoqado · AHORA: se registra por S1.
  it('🔴 I7 hz:3642d917:D6 un registro NO efectivo (transferencia) en vivo sobre la cuenta pagada: 400 y NO se recuerda; «Sí, se cobró» (la misma llave, ya capturada) lo registra por S1', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()
    const transferencia = { amount: 10000, tip: 0, method: 'BANK_TRANSFER', externalSource: 'Transferencia', idempotencyKey: llave }

    const vivo = await pagar(orderId, staffA, transferencia)
    expect([vivo.status, vivo.body]).toEqual([400, { message: 'Order is already paid' }])
    expect(await rechazoDe(llave)).toBeNull()
    expect(await cobrosDe(orderId)).toEqual([100])

    const siSeCobro = await pagar(orderId, staffA, { ...transferencia, isOfflineReplay: true })
    expect(siSeCobro.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    const registrado = await prisma.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: llave } } })
    expect(registrado).toMatchObject({ method: 'BANK_TRANSFER', status: 'COMPLETED' })
    // La alerta de sobrepago sale después del commit (nunca frena el cobro): se espera a que asiente en la bitácora.
    const avisos = () => prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'SOBREPAGO_DETECTADO' } })
    for (let i = 0; i < 50 && (await avisos()) === 0; i++) await new Promise(r => setTimeout(r, 100))
    expect(await avisos()).toBe(1)

    // Otro toque de «Sí, se cobró» (o el reintento de la cola): la llave ya tiene cobro ⇒ la misma respuesta y ni un pago más.
    const otraVez = await pagar(orderId, staffA, { ...transferencia, isOfflineReplay: true })
    expect(otraVez.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    expect(await avisos()).toBe(1)
  })

  it('I8 control: el efectivo de cajón rechazado en vivo SÍ se sigue recordando junto a una transferencia de la misma mesa', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const efectivo = randomUUID()
    const transferencia = randomUUID()

    await pagar(orderId, staffA, {
      amount: 10000,
      tip: 0,
      method: 'BANK_TRANSFER',
      externalSource: 'Transferencia',
      idempotencyKey: transferencia,
    })
    const vivo = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: efectivo })
    expect(vivo.status).toBe(400)
    expect(await rechazoDe(efectivo)).toMatchObject({ orderId, statusCode: 400 })
    expect(await rechazoDe(transferencia)).toBeNull()

    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: efectivo, isOfflineReplay: true })
    expect([cola.status, cola.body]).toEqual([400, { message: 'Order is already paid' }])
    expect(await cobrosDe(orderId)).toEqual([100])
  })

  it('I4 control S1: una llave que NUNCA se rechazó en vivo se registra sobre la cuenta pagada, como hoy', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })

    expect(cola.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    expect(await rechazoDe(llave)).toBeNull()
  })

  it('I5 dos envíos EN VIVO de la misma llave a la vez: los dos reciben el mismo 400, una sola fila y ningún 500', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const [uno, dos] = await Promise.all([
      pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave }),
      pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave }),
    ])

    expect([uno.status, uno.body]).toEqual([400, { message: 'Order is already paid' }])
    expect([dos.status, dos.body]).toEqual([uno.status, uno.body])
    expect(await prisma.cobroRechazado.count({ where: { venueId, idempotencyKey: llave } })).toBe(1)
    expect(await cobrosDe(orderId)).toEqual([100])
  })

  it('🔴 I6 el reenvío ya esperaba el candado de la cuenta cuando el cobro en vivo se rechazó: el rechazo se guarda ANTES de soltarlo y el reenvío recibe el 400', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()
    // Quién espera DETRÁS de la operación que tiene la cuenta (en CI otras suites comparten la base: no basta contar esperas).
    let detener!: () => void
    const tomada = new Promise<void>(r => (detener = r))
    let avisarPuesto!: () => void
    const puesto = new Promise<void>(r => (avisarPuesto = r))
    let pidDelCandado = 0
    const candado = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`
        pidDelCandado = Number((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid)
        avisarPuesto()
        await tomada
      },
      { timeout: 30_000 },
    )
    const enFila = async () =>
      Number(
        (
          await prisma.$queryRaw<Array<{ n: bigint }>>`
            WITH RECURSIVE fila(pid) AS (
              SELECT pid FROM pg_stat_activity WHERE ${pidDelCandado}::int = ANY(pg_blocking_pids(pid))
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN fila f ON f.pid = ANY(pg_blocking_pids(a.pid))
            ) SELECT count(*) AS n FROM fila`
        )[0].n,
      )
    const hasta = async (n: number) => {
      for (let i = 0; i < 400 && (await enFila()) < n; i++) await pausa(25)
      expect(await enFila()).toBeGreaterThanOrEqual(n)
    }

    // Otra operación tiene la cuenta tomada; llega el cobro en vivo y DETRÁS el reenvío de la misma llave.
    await puesto
    const vivo = pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave }).then(r => r)
    await hasta(1)
    const cola = pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true }).then(r => r)
    await hasta(2)
    detener()
    await candado

    const [enVivo, deLaCola] = await Promise.all([vivo, cola])
    expect([enVivo.status, enVivo.body]).toEqual([400, { message: 'Order is already paid' }])
    expect([deLaCola.status, deLaCola.body]).toEqual([enVivo.status, enVivo.body])
    expect(await cobrosDe(orderId)).toEqual([100])
  })
})
