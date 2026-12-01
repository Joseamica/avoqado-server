/**
 * 🔴 Founder 1-dic «Sí, como Toast» (hz:52819893:D10) · contra Postgres REAL y por la ruta HTTP de las apps.
 *
 *   CAJERA B liquida la mesa → CAJERA A toca «Finalizar cobro» (llave K) → 400 «Order is already paid» (o el 409 del saldo cambiado)
 *   → la respuesta se pierde, o la app de A muere: la cajera ya tiene el efectivo y la cola manda K con `isOfflineReplay`
 *   → el SERVIDOR lo REGISTRA (S1/S2) y avisa del sobrepago. No recuerda el rechazo: ni Toast ni Square rechazan dinero ya cobrado.
 *
 *   (El 30-nov, hz:52819893:D6, el servidor guardaba ese rechazo por llave y se lo repetía a la cola; nunca se publicó. Dejaba el
 *   efectivo en el cajón fuera de Avoqado y la mesa trabada en esa caja.)
 *
 *   I1 · ya pagada (HTTP, luego el PAY_CASH) · I1b · ya pagada, el PAY_CASH del sync solo · I2 · 409 ORDER_BALANCE_CHANGED · I3 · la cancelada se reabre, como hoy
 *   I4 · control S1: una llave que nunca se rechazó · I5 · dos envíos en vivo de la misma llave a la vez
 *   I7 · «Sí, se cobró» de una transferencia rechazada en vivo (founder 1-dic «B», hz:3642d917:D6)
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
  // Sin sucursal (falló el `beforeAll`) no se borra nada: Prisma omite un filtro indefinido y borraría los de todas (Codex r1 #3).
  if (venueId) await prisma.paymentEffect.deleteMany({ where: { venueId } })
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

/** La memoria de rechazos (hz:52819893:D6) quedó sin uso: nadie escribe una fila de este negocio. */
const rechazosGuardados = () => prisma.cobroRechazado.count({ where: { venueId } })
/** La alerta de sobrepago sale después del commit (nunca frena el cobro): se espera a que asiente en la bitácora. */
async function avisosDeSobrepago(orderId: string, esperados: number): Promise<number> {
  const contar = () => prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'SOBREPAGO_DETECTADO' } })
  for (let i = 0; i < 50 && (await contar()) < esperados; i++) await pausa(100)
  return contar()
}

/** B liquida la mesa en vivo. */
const bLiquida = (orderId: string, cents = 10000) =>
  payCashOrder(venueId, orderId, { amount: cents, tip: 0, staffId: staffB, idempotencyKey: `vivo-B-${randomUUID()}` })

describe('como Toast · un rechazo en vivo no se recuerda y lo que la cola reenvía con esa llave se registra', () => {
  it('🔴 I1 ya pagada: el efectivo en vivo recibe 400 y nada queda guardado; la cola reenvía la MISMA llave y se registra con su aviso de sobrepago; el PAY_CASH con esa llave no crea otro', async () => {
    const { orderId, localOrderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave })
    expect([vivo.status, vivo.body]).toEqual([400, { message: 'Order is already paid' }])
    expect(await cobrosDe(orderId)).toEqual([100])

    // La respuesta se perdió (o la app murió): la cajera ya tiene el efectivo y la cola manda la MISMA llave como ya cobrado.
    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })
    expect(cola.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    expect(await avisosDeSobrepago(orderId, 1)).toBe(1)

    // Por la cola de mesas sin red (PAY_CASH: la llave es el id del intent): la llave ya tiene su cobro, no se crea otro.
    const [ack] = await processIntents(
      params([{ id: llave, seq: ++seq, type: 'PAY_CASH', payload: { localOrderId, amountCents: 10000, tipCents: 0, method: 'CASH' } }]),
    )
    expect(ack.status).toBe('ACKED')
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    expect(await avisosDeSobrepago(orderId, 1)).toBe(1)
    expect(await rechazosGuardados()).toBe(0)
  })

  // Codex r1 #1: el reenvío por el sync, SOLO (sin que la ruta HTTP lo haya registrado antes), también registra.
  it('🔴 I1b ya pagada: tras el 400 en vivo, el PRIMER reenvío llega por el PAY_CASH del sync (mesas sin red) y se registra: ACKED, un cobro con esa llave y un aviso de sobrepago', async () => {
    const { orderId, localOrderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave })
    expect([vivo.status, vivo.body]).toEqual([400, { message: 'Order is already paid' }])

    const [ack] = await processIntents(
      params([{ id: llave, seq: ++seq, type: 'PAY_CASH', payload: { localOrderId, amountCents: 10000, tipCents: 0, method: 'CASH' } }]),
    )
    expect(ack.status).toBe('ACKED')
    const registrado = await prisma.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: llave } } })
    expect(registrado).toMatchObject({ orderId, method: 'CASH', status: 'COMPLETED' })
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    expect(await avisosDeSobrepago(orderId, 1)).toBe(1)
    expect(await rechazosGuardados()).toBe(0)
  })

  it('🔴 I2 409 ORDER_BALANCE_CHANGED: otra caja abonó $60 y el efectivo de $60 de A ya no cabe en vivo; su reenvío se registra COMPLETO (S2) y avisa del sobrepago de $20', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId, 6000) // faltan $40
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 6000, tip: 0, idempotencyKey: llave, expectedRemainingCents: 10000 })
    expect(vivo.status).toBe(409)
    expect(vivo.body).toMatchObject({ code: 'ORDER_BALANCE_CHANGED', details: { remainingCents: 4000, expectedRemainingCents: 10000 } })
    expect(await cobrosDe(orderId)).toEqual([60])

    const cola = await pagar(orderId, staffA, {
      amount: 6000,
      tip: 0,
      idempotencyKey: llave,
      isOfflineReplay: true,
      expectedRemainingCents: 10000,
    })
    expect(cola.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([60, 60])
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentStatus: true } })
    expect(orden.paymentStatus).toBe('PAID')
    expect(await avisosDeSobrepago(orderId, 1)).toBe(1)
    expect(await rechazosGuardados()).toBe(0)
  })

  it('I3 el 400 de cuenta CANCELADA en vivo; su reenvío de la cola la reabre como hoy (S1)', async () => {
    const { orderId } = await mesaDe100()
    await cancelOrder(venueId, orderId, 'la anuló el gerente', staffB)
    const llave = randomUUID()

    const vivo = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave })
    expect([vivo.status, vivo.body.code]).toEqual([400, 'ORDER_CANCELLED_NO_NEW_CHARGE'])

    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })
    expect(cola.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100])
    expect(await rechazosGuardados()).toBe(0)
  })

  // 🔴 Founder 1-dic «B: arréglalo». CAJERA A registra una transferencia en vivo → CAJERA B ya liquidó la mesa → 400 (hz:3642d917:D6)
  // → GERENTE comprueba el dinero y toca «Sí, se cobró» → la app manda la MISMA llave con `isOfflineReplay` → se registra por S1.
  it('🔴 I7 hz:3642d917:D6 una transferencia en vivo sobre la cuenta pagada: 400; «Sí, se cobró» (la misma llave, ya capturada) la registra por S1 con su aviso', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()
    const transferencia = { amount: 10000, tip: 0, method: 'BANK_TRANSFER', externalSource: 'Transferencia', idempotencyKey: llave }

    const vivo = await pagar(orderId, staffA, transferencia)
    expect([vivo.status, vivo.body]).toEqual([400, { message: 'Order is already paid' }])
    expect(await cobrosDe(orderId)).toEqual([100])

    const siSeCobro = await pagar(orderId, staffA, { ...transferencia, isOfflineReplay: true })
    expect(siSeCobro.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    const registrado = await prisma.payment.findUnique({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: llave } } })
    expect(registrado).toMatchObject({ method: 'BANK_TRANSFER', status: 'COMPLETED' })
    expect(await avisosDeSobrepago(orderId, 1)).toBe(1)

    // Otro toque de «Sí, se cobró» (o el reintento de la cola): la llave ya tiene cobro ⇒ la misma respuesta y ni un pago más.
    const otraVez = await pagar(orderId, staffA, { ...transferencia, isOfflineReplay: true })
    expect(otraVez.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
    expect(await avisosDeSobrepago(orderId, 1)).toBe(1)
    expect(await rechazosGuardados()).toBe(0)
  })

  it('I4 control S1: una llave que NUNCA se rechazó en vivo se registra sobre la cuenta pagada, como hoy', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const cola = await pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave, isOfflineReplay: true })

    expect(cola.status).toBe(200)
    expect(await cobrosDe(orderId)).toEqual([100, 100])
  })

  it('I5 dos envíos EN VIVO de la misma llave a la vez: los dos reciben el mismo 400, ningún cobro, ninguna fila y ningún 500', async () => {
    const { orderId } = await mesaDe100()
    await bLiquida(orderId)
    const llave = randomUUID()

    const [uno, dos] = await Promise.all([
      pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave }),
      pagar(orderId, staffA, { amount: 10000, tip: 0, idempotencyKey: llave }),
    ])

    expect([uno.status, uno.body]).toEqual([400, { message: 'Order is already paid' }])
    expect([dos.status, dos.body]).toEqual([uno.status, uno.body])
    expect(await cobrosDe(orderId)).toEqual([100])
    expect(await rechazosGuardados()).toBe(0)
  })
})
