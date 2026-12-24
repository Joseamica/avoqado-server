/**
 * hz:4583764e:D3 contra Postgres real y por HTTP (`POST /tpv/venues/:v/fast`, con la sesión de la terminal): el cobro guarda a cuántos
 * meses sin intereses fue (`processorData.installments`) y su recibo digital lo congela. El dinero ya se cobró cuando llega el registro:
 * un plazo ilegible se descarta y el cobro entra igual; el mismo folio otra vez no cambia lo guardado.
 *
 * Correr (base desechable): por avq-verify, en la nube, con el comando de integración del CI.
 */
import type { Server } from 'http'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { exigirBaseDesechable } from './webhookCheckpoint.fixture'
import { crearNegocioDelMotor, type NegocioDelMotor } from './motorDelSdkPropio.fixture'

jest.setTimeout(120_000)

let f: NegocioDelMotor
let server: Server
const latidoAntes = process.env.TOUCH_HEARTBEAT_ENABLED

const tarjeta = (folio: string, cambios: Record<string, unknown> = {}) => ({
  venueId: f.venueId,
  amount: 45000,
  tip: 0,
  status: 'COMPLETED',
  method: 'CREDIT_CARD',
  source: 'TPV',
  splitType: 'FULLPAYMENT',
  staffId: f.cajeroId,
  paidProductsId: [],
  currency: 'MXN',
  isInternational: false,
  authorizationNumber: '123456',
  referenceNumber: folio,
  idempotencyKey: folio,
  merchantAccountId: f.merchantId,
  blumonSerialNumber: f.crudo,
  ...cambios,
})
const mandar = (ruta: string, cuerpo: Record<string, unknown>) =>
  request(server).post(`/api/v1/tpv/venues/${f.venueId}/${ruta}`).set('Authorization', `Bearer ${f.token()}`).send(cuerpo)

/** Cobra y devuelve lo que quedó: la fila del pago y lo que congeló su recibo digital. */
async function cobrar(folio: string, cambios: Record<string, unknown> = {}) {
  const r = await mandar('fast', tarjeta(folio, cambios))
  expect(r.status).toBe(201)
  return quedo(folio)
}
async function quedo(folio: string) {
  const pagos = await prisma.payment.findMany({
    where: { venueId: f.venueId, idempotencyKey: folio },
    select: { id: true, status: true, amount: true, processorData: true, receipts: { select: { dataSnapshot: true }, take: 5 } },
    take: 5,
  })
  expect(pagos).toHaveLength(1)
  const [pago] = pagos
  expect(pago.receipts).toHaveLength(1)
  return {
    id: pago.id,
    status: pago.status,
    amount: Number(pago.amount),
    guardado: pago.processorData as Record<string, unknown>,
    recibo: (pago.receipts[0].dataSnapshot as { payment: Record<string, unknown> }).payment,
  }
}

beforeAll(async () => {
  exigirBaseDesechable()
  process.env.TOUCH_HEARTBEAT_ENABLED = 'false'
  f = await crearNegocioDelMotor('meses')
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})
// Lo que `/fast` hace después de contestar sigue corriendo un momento: se espera antes de que la limpieza borre el cobro.
afterEach(async () => {
  await new Promise(listo => setTimeout(listo, 1500))
  await prisma.paymentEffect.deleteMany({ where: { venueId: f.venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId: f.venueId } })
  await f.limpiarEventos()
})
afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  await f.destruir()
  if (latidoAntes === undefined) delete process.env.TOUCH_HEARTBEAT_ENABLED
  else process.env.TOUCH_HEARTBEAT_ENABLED = latidoAntes
})

describe('meses sin intereses en el registro del cobro rápido', () => {
  it('🔴 a 3 meses: queda en el pago y en su recibo digital', async () => {
    const r = await cobrar(f.folio(), { installments: 3 })
    expect(r).toMatchObject({ status: 'COMPLETED', amount: 450 })
    expect(r.guardado.installments).toBe(3)
    expect(r.recibo).toMatchObject({ method: 'CREDIT_CARD', installments: 3 })
  })

  it.each([
    ['una terminal vieja, que no lo manda', {}],
    ['null', { installments: null }],
  ])('de contado (%s): ni el pago ni el recibo llevan la llave', async (_caso, cambios) => {
    const r = await cobrar(f.folio(), cambios)
    expect(r.guardado).not.toHaveProperty('installments')
    expect(r.recibo).not.toHaveProperty('installments')
  })

  it.each([
    ['texto', 'x'],
    ['cero', 0],
    ['negativo', -3],
    ['decimal', 2.5],
    ['enorme', 1e9],
  ])('un plazo ilegible (%s) no tumba el cobro: entra sin plazo', async (_caso, installments) => {
    const r = await cobrar(f.folio(), { installments })
    expect(r).toMatchObject({ status: 'COMPLETED', amount: 450 })
    expect(r.guardado).not.toHaveProperty('installments')
  })

  it.each([
    ['sin el plazo', {}],
    ['con otro plazo', { installments: 6 }],
  ])('el mismo folio otra vez, %s, no cambia lo guardado', async (_caso, segundo) => {
    const folio = f.folio()
    const primero = await cobrar(folio, { installments: 3 })
    const r = await mandar('fast', tarjeta(folio, segundo))
    expect(r.status).toBeLessThan(300)
    expect(r.body.data.id).toBe(primero.id)
    const despues = await quedo(folio)
    expect(despues.guardado.installments).toBe(3)
    expect(despues.recibo.installments).toBe(3)
  })

  // El pago de una CUENTA a meses llega con el hito 3: la ruta comparte el esquema y por ahora lo ignora a propósito.
  it('`/orders/:o` con plazo sigue cobrando, y no lo guarda', async () => {
    const orden = await prisma.order.create({
      data: {
        venueId: f.venueId,
        orderNumber: `MESES-${f.folio().slice(0, 8)}`,
        type: 'TAKEOUT',
        source: 'TPV',
        status: 'PENDING',
        paymentStatus: 'PENDING',
        subtotal: new Prisma.Decimal(450),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(450),
        remainingBalance: new Prisma.Decimal(450),
        createdById: f.cajeroId,
      },
    })
    const folio = f.folio()
    const r = await mandar(`orders/${orden.id}`, tarjeta(folio, { installments: 3 }))
    expect(r.status).toBe(201)
    const [pago] = await prisma.payment.findMany({
      where: { venueId: f.venueId, idempotencyKey: folio },
      select: { status: true, processorData: true },
      take: 5,
    })
    expect(pago.status).toBe('COMPLETED')
    expect(pago.processorData).not.toHaveProperty('installments')
  })
})
