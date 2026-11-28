/**
 * 🔴 DINERO — Redondeo de efectivo (Task 3), contra Postgres REAL y por HTTP con los validadores reales (`validateRequest` reemplaza
 * el cuerpo con lo que declara cada esquema: un campo sin declarar se borraría y una prueba de servicio seguiría verde).
 *
 * El POS decide el ajuste `r` (centavos con signo) y lo manda con el modo con que lo calculó. La venta (`Order.total`, `Payment.amount`)
 * queda EXACTA; `Payment.cashRoundingAmount` guarda `r`; el cajón recibe venta + propina + `r` y su evento guarda `r` aparte. El
 * SERVIDOR sólo valida la forma (`esRedondeoValido`), nunca el modo vigente.
 *
 * Correr (base desechable, nunca av-db-25): por avq-verify, en la nube, con el comando de integración del CI.
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { Prisma, StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/wallet/firstStampEmail.service', () => ({ sendFirstStampEmailIfDue: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const actorId = req.get('x-test-actor')
    if (!actorId) return res.status(401).json({ success: false, message: 'Autenticación requerida' })
    Object.assign(req, { authContext: { userId: actorId, venueId: req.params.venueId, orgId: req.params.venueId, role: 'OWNER' } })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { getCashPaymentByKey } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { getCurrentSession, getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
import { getDrawerSessions, getDrawerStatus } from '@/services/dashboard/cashDrawer.dashboard.service'
import { runClaimedPaymentEffect } from '@/services/tpv/paymentEffects.service'
import { defaults as reconciliador } from '@/jobs/cash-drawer-reconciler.job'
import { updateVenueSettings } from '@/services/dashboard/venueSettings.dashboard.service'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const tpvRouter = (require('@/routes/tpv.routes') as typeof import('@/routes/tpv.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use('/api/v1/tpv', tpvRouter)
app.use((error: { statusCode?: number; message?: string; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code })
})

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

/** Un negocio por prueba, con la caja abierta y los turnos A (cerrado) y B (abierto). Sin limpieza: la base se borra al terminar. */
async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Redondeo ${s}`, email: `redondeo-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (
    await prisma.venue.create({ data: { organizationId, name: `Redondeo ${s}`, slug: `redondeo-${s}`, seatCapExempt: true } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false, cashRoundingMode: 'UP' } })
  const staffId = (
    await prisma.staff.create({ data: { email: `redondeo-${s}@staff.test`, firstName: 'Caja', lastName: 'Redondeo', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const hace = (horas: number) => new Date(Date.now() - horas * 3_600_000)
  const turnoA = (
    await prisma.shift.create({ data: { venueId, staffId, startTime: hace(3), endTime: hace(1), status: 'CLOSED', closedById: staffId } })
  ).id
  const turnoB = (await prisma.shift.create({ data: { venueId, staffId, startTime: hace(1), status: 'OPEN' } })).id
  const caja = (
    await prisma.cashDrawerSession.create({
      data: {
        venueId,
        shiftId: turnoB,
        openedByStaffId: staffId,
        openedByName: 'Caja Redondeo',
        openedAt: hace(1),
        status: 'OPEN',
        startingAmount: new Prisma.Decimal(0),
      },
    })
  ).id
  return { venueId, staffId, turnoA, turnoB, caja, como: { 'x-test-actor': staffId } }
}
type Negocio = Awaited<ReturnType<typeof negocio>>

const cuenta = (n: Negocio, total: number, extra: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
  prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: `R-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: new Prisma.Decimal(total),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(total),
      remainingBalance: new Prisma.Decimal(total),
      createdById: n.staffId,
      ...extra,
    },
  })

const pagar = (n: Negocio, orderId: string, body: Record<string, unknown>) =>
  request(app)
    .post(`/api/v1/mobile/venues/${n.venueId}/orders/${orderId}/pay`)
    .set(n.como)
    .send({ tip: 0, staffId: n.staffId, idempotencyKey: `cobro-${randomUUID()}`, ...body })

const ventaRapida = (n: Negocio, extra: Record<string, unknown>, ruta: 'mobile' | 'tpv' = 'mobile') =>
  request(app)
    .post(`/api/v1/${ruta}/venues/${n.venueId}/fast`)
    .set(n.como)
    .send({
      venueId: n.venueId,
      amount: 3992,
      tip: 0,
      status: 'COMPLETED',
      method: 'CASH',
      source: 'APP',
      splitType: 'FULLPAYMENT',
      staffId: n.staffId,
      paidProductsId: [],
      currency: 'MXN',
      idempotencyKey: `rapida-${randomUUID()}`,
      ...extra,
    })

const ventasEnCaja = (n: Negocio) =>
  prisma.cashDrawerEvent.findMany({ where: { sessionId: n.caja, type: 'CASH_SALE' }, orderBy: { createdAt: 'asc' }, take: 20 })
const cifras = (e: { amount: Prisma.Decimal; cashRoundingAmount: Prisma.Decimal }) => [e.amount.toFixed(2), e.cashRoundingAmount.toFixed(2)]
const pagosDe = (orderId: string) => prisma.payment.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, take: 10 })

afterAll(async () => {
  await prisma.$disconnect()
})

describe('/orders/:id/pay · redondeo de efectivo', () => {
  it('$39.92 con +8 «hacia arriba»: venta exacta, ajuste aparte, cajón $40.00 con su ajuste y respuesta 8 / 4000', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const r = await pagar(n, o.id, { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(r.status).toBe(200)
    expect(r.body.payment).toMatchObject({ amount: 3992, cashRoundingCents: 8, cashRetainedCents: 4000, orderPaymentStatus: 'PAID' })
    const [p] = await pagosDe(o.id)
    expect([p.amount.toFixed(2), p.cashRoundingAmount.toFixed(2)]).toEqual(['39.92', '0.08'])
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    expect([orden.paymentStatus, orden.total.toFixed(2)]).toEqual(['PAID', '39.92'])
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['40.00', '0.08']])
  })

  it.each([
    ['−42 con «hacia arriba»', { cashRoundingCents: -42, cashRoundingMode: 'UP' }],
    ['+8 con el modo apagado', { cashRoundingCents: 8, cashRoundingMode: 'OFF' }],
    ['+8 registrado como tarjeta', { cashRoundingCents: 8, cashRoundingMode: 'UP', method: 'CREDIT_CARD' }],
    ['un ajuste con decimales (forma)', { cashRoundingCents: 8.5, cashRoundingMode: 'UP' }],
  ])('400 con %s; nada se escribe', async (_c, extra) => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    expect((await pagar(n, o.id, { amount: 3992, ...extra })).status).toBe(400)
    expect(await pagosDe(o.id)).toHaveLength(0)
  })

  it('400 en una cuenta de plataforma por cobrar, también con lo de terceros en $0.00 (importe con centavos)', async () => {
    const n = await negocio()
    const o = await cuenta(n, 195.3, { thirdPartyCashDue: new Prisma.Decimal(0), cashTipDue: new Prisma.Decimal(0) })
    expect((await pagar(n, o.id, { amount: 19530, cashRoundingCents: 20, cashRoundingMode: 'UP' })).status).toBe(400)
    expect(await pagosDe(o.id)).toHaveLength(0)
  })

  // Codex código r1 #5: 3991.5¢ + 0.5¢ con +8 dejaba el asiento en $40.00 y la respuesta en $40.01.
  it('🔴 con ajuste, importes con fracción de centavo ⇒ 400 en español y nada se escribe', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const r = await pagar(n, o.id, { amount: 3991.5, tip: 0.5, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(r.status).toBe(400)
    expect(r.body.message).toMatch(/centavos enteros/)
    expect(await pagosDe(o.id)).toHaveLength(0)
  })

  it('un pedido sin reparto (pedido en línea propio) sí acepta el ajuste', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92, { source: 'WEB' })
    const r = await pagar(n, o.id, { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(r.status).toBe(200)
    expect((await pagosDe(o.id))[0].cashRoundingAmount.toFixed(2)).toBe('0.08')
  })

  it('abono de $39.92 de $100 con r=0: aceptado y saldo 60.08', async () => {
    const n = await negocio()
    const o = await cuenta(n, 100)
    const r = await pagar(n, o.id, { amount: 3992, cashRoundingCents: 0, cashRoundingMode: 'UP' })
    expect(r.status).toBe(200)
    expect(r.body.payment).toMatchObject({ remainingBalanceCents: 6008, orderPaymentStatus: 'PARTIAL', cashRoundingCents: 0 })
  })

  it('quedan $0.02 «hacia abajo»: r=−2 ⇒ 400 (nunca a $0); r=0 ⇒ PAID y CASH_SALE 0.02', async () => {
    const n = await negocio()
    const o = await cuenta(n, 0.02)
    expect((await pagar(n, o.id, { amount: 2, cashRoundingCents: -2, cashRoundingMode: 'DOWN' })).status).toBe(400)
    const r = await pagar(n, o.id, { amount: 2, cashRoundingCents: 0, cashRoundingMode: 'DOWN' })
    expect(r.body.payment.orderPaymentStatus).toBe('PAID')
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['0.02', '0.00']])
  })

  it('venta $0.10 + propina $5.29 «hacia abajo» (r=−39): venta y propina exactas, cajón $5.00', async () => {
    const n = await negocio()
    const o = await cuenta(n, 0.1)
    const r = await pagar(n, o.id, { amount: 10, tip: 529, cashRoundingCents: -39, cashRoundingMode: 'DOWN' })
    expect(r.status).toBe(200)
    const [p] = await pagosDe(o.id)
    expect([p.amount.toFixed(2), p.tipAmount.toFixed(2), p.cashRoundingAmount.toFixed(2)]).toEqual(['0.10', '5.29', '-0.39'])
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['5.00', '-0.39']])
  })

  it('la misma llave dos veces: un solo pago; el reintento y la consulta por llave devuelven 8 y 4000', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const llave = `cobro-${randomUUID()}`
    const cuerpo = { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP', idempotencyKey: llave }
    expect((await pagar(n, o.id, cuerpo)).status).toBe(200)
    const otra = await pagar(n, o.id, cuerpo)
    expect(otra.body.payment).toMatchObject({ cashRoundingCents: 8, cashRetainedCents: 4000 })
    expect(await pagosDe(o.id)).toHaveLength(1)
    expect(await getCashPaymentByKey(n.venueId, llave)).toMatchObject({ cashRoundingCents: 8, cashRetainedCents: 4000, amountCents: 3992 })
    expect(await ventasEnCaja(n)).toHaveLength(1)
  })

  it('recorte por sobrepago con +8: el cajón recibe lo retenido + 8', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    await pagar(n, o.id, { amount: 1992 }) // otro aparato abonó
    const r = await pagar(n, o.id, { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(r.body.payment).toMatchObject({ amount: 2000, cashRoundingCents: 8, cashRetainedCents: 2008, changeCents: 1992 })
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([
      ['19.92', '0.00'],
      ['20.08', '0.08'],
    ])
  })

  it('recorte con r negativo que dejaría el cajón bajo cero: se topa en 0 y el pago guarda −retenido', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    await pagar(n, o.id, { amount: 3972 })
    const r = await pagar(n, o.id, { amount: 3992, cashRoundingCents: -42, cashRoundingMode: 'DOWN' })
    expect(r.body.payment).toMatchObject({ amount: 20, cashRoundingCents: -20, cashRetainedCents: 0 })
    const pagos = await pagosDe(o.id)
    expect([pagos[1].amount.toFixed(2), pagos[1].cashRoundingAmount.toFixed(2)]).toEqual(['0.20', '-0.20'])
    expect(await ventasEnCaja(n)).toHaveLength(1) // sólo el abono: el cobro topado en 0 no movió el cajón
  })

  it('dividido: tarjeta $50.30 + última parte en efectivo $50.26 «hacia arriba» (r=24) ⇒ aceptado, cajón $50.50', async () => {
    const n = await negocio()
    const o = await cuenta(n, 100.56)
    expect((await pagar(n, o.id, { amount: 5030, method: 'CREDIT_CARD', externalSource: 'Terminal' })).status).toBe(200)
    const r = await pagar(n, o.id, { amount: 5026, cashRoundingCents: 24, cashRoundingMode: 'UP' })
    expect(r.body.payment).toMatchObject({ orderPaymentStatus: 'PAID', cashRetainedCents: 5050, cashRoundingCents: 24 })
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['50.50', '0.24']])
  })

  it('venta apartada (su turno ya cerrado): el aviso durable lleva el efectivo retenido y su ajuste', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const r = await pagar(n, o.id, {
      amount: 3992,
      cashRoundingCents: 8,
      cashRoundingMode: 'UP',
      isOfflineReplay: true,
      shiftIdDeLaVenta: n.turnoA,
    })
    expect(r.status).toBe(200)
    const aviso = await prisma.paymentEffect.findFirstOrThrow({ where: { venueId: n.venueId, kind: 'AVISO_TURNO_CERRADO' } })
    expect(aviso.payload).toMatchObject({ montoCents: 3992, cashRoundingCents: 8, cashRetainedCents: 4000 })
  })
})

describe('PAY_CASH de la cola · redondeo de efectivo', () => {
  const cola = (n: Negocio, payload: Record<string, unknown>, id = randomUUID()) =>
    processIntents({
      venueId: n.venueId,
      staffId: n.staffId,
      deviceId: `aparato-${n.venueId}`,
      intents: [{ id, seq: 1, type: 'PAY_CASH', payload } as any],
      authorizeIntent: () => true,
    })

  it('con +8 «hacia arriba» da lo mismo que /pay, y el acuse trae cashRoundingCents', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const [ack] = await cola(n, { orderId: o.id, amountCents: 3992, tipCents: 0, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(ack).toMatchObject({ status: 'ACKED', result: { cashRoundingCents: 8, cashRetainedCents: 4000, amount: 3992 } })
    expect((await pagosDe(o.id)).map(p => p.cashRoundingAmount.toFixed(2))).toEqual(['0.08'])
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['40.00', '0.08']])
  })

  it('reproducido con «hacia abajo» cuando el negocio ya tiene «hacia arriba»: se acepta (vale el modo del aparato)', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const [ack] = await cola(n, { orderId: o.id, amountCents: 3992, tipCents: 0, cashRoundingCents: -42, cashRoundingMode: 'DOWN' })
    expect(ack).toMatchObject({ status: 'ACKED', result: { cashRoundingCents: -42, cashRetainedCents: 3950 } })
  })

  it('un ajuste que no es del modo ⇒ REJECTED visible, sin cobro', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const [ack] = await cola(n, { orderId: o.id, amountCents: 3992, tipCents: 0, cashRoundingCents: 8, cashRoundingMode: 'DOWN' })
    expect(ack.status).toBe('REJECTED')
    expect(await pagosDe(o.id)).toHaveLength(0)
  })

  // Codex código r5 #2: la TPV está FUERA del redondeo. Su cola de Mesas entra por /tpv/…/sync/intents al MISMO reducer; esa ruta
  // descarta los dos campos como el esquema de /tpv/…/fast, y la móvil sigue igual.
  const colaPorHttp = (n: Negocio, ruta: 'mobile' | 'tpv', payload: Record<string, unknown>) =>
    request(app)
      .post(`/api/v1/${ruta}/venues/${n.venueId}/sync/intents`)
      .set(n.como)
      .send({ deviceId: `aparato-${ruta}`, intents: [{ id: randomUUID(), seq: 1, type: 'PAY_CASH', payload }] })

  it('🔴 por la ruta de la TPV con +8: pago sin ajuste, cajón $39.92 y el acuse sin redondeo', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const r = await colaPorHttp(n, 'tpv', { orderId: o.id, amountCents: 3992, tipCents: 0, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    expect(r.status).toBe(200)
    expect(r.body.data[0]).toMatchObject({ status: 'ACKED', result: { amount: 3992, cashRoundingCents: 0, cashRetainedCents: 3992 } })
    expect((await pagosDe(o.id)).map(p => p.cashRoundingAmount.toFixed(2))).toEqual(['0.00'])
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['39.92', '0.00']])
  })

  it('por la ruta de la TPV, un ajuste con forma inválida se ignora igual (no rechaza el efectivo ya cobrado)', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const r = await colaPorHttp(n, 'tpv', { orderId: o.id, amountCents: 3992, tipCents: 0, cashRoundingCents: 99, cashRoundingMode: 'X' })
    expect(r.body.data[0].status).toBe('ACKED')
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['39.92', '0.00']])
  })

  it('por la ruta móvil con +8: sigue guardando el ajuste y el cajón recibe $40.00', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    const r = await colaPorHttp(n, 'mobile', {
      orderId: o.id,
      amountCents: 3992,
      tipCents: 0,
      cashRoundingCents: 8,
      cashRoundingMode: 'UP',
    })
    expect(r.body.data[0]).toMatchObject({ status: 'ACKED', result: { cashRoundingCents: 8, cashRetainedCents: 4000 } })
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['40.00', '0.08']])
  })
})

describe('/mobile/…/fast · redondeo de efectivo', () => {
  const pagoDeLaLlave = (n: Negocio, llave: string) =>
    prisma.payment.findMany({ where: { venueId: n.venueId, idempotencyKey: llave }, include: { order: true }, take: 5 })

  it('$39.92 con +8 por la ruta real: orden y pago exactos, cajón $40.00; el mismo POST otra vez responde igual sin otro pago', async () => {
    const n = await negocio()
    const llave = `rapida-${randomUUID()}`
    const r = await ventaRapida(n, { cashRoundingCents: 8, cashRoundingMode: 'UP', idempotencyKey: llave })
    expect(r.status).toBe(201)
    expect(r.body.data).toMatchObject({ cashRoundingCents: 8, cashRetainedCents: 4000 })
    const [p] = await pagoDeLaLlave(n, llave)
    expect([p.amount.toFixed(2), p.cashRoundingAmount.toFixed(2), p.order!.subtotal.toFixed(2), p.order!.total.toFixed(2)]).toEqual([
      '39.92',
      '0.08',
      '39.92',
      '39.92',
    ])
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['40.00', '0.08']])

    const otra = await ventaRapida(n, { cashRoundingCents: 8, cashRoundingMode: 'UP', idempotencyKey: llave })
    expect(otra.status).toBe(201)
    expect(otra.body.data).toMatchObject({ id: p.id, cashRoundingCents: 8, cashRetainedCents: 4000 })
    expect(await pagoDeLaLlave(n, llave)).toHaveLength(1)
  })

  it('dos POST a la vez con la misma llave: un solo pago y LAS DOS respuestas (la normal y la del P2002) traen 8 y 4000', async () => {
    const n = await negocio()
    const llave = `rapida-${randomUUID()}`
    // Barrera: las dos peticiones pasan la consulta por llave antes de que alguna cree el pago ⇒ la segunda choca en el índice (P2002).
    const original = prisma.payment.findUnique.bind(prisma.payment)
    let enLaBarrera = 0
    let soltar: () => void = () => {}
    const barrera = new Promise<void>(resolve => (soltar = resolve))
    const espia = jest.spyOn(prisma.payment, 'findUnique').mockImplementation(((args: any) => {
      if (args?.where?.venueId_idempotencyKey?.idempotencyKey === llave && enLaBarrera < 2) {
        enLaBarrera += 1
        if (enLaBarrera === 2) soltar()
        return Promise.race([barrera, new Promise(resolve => setTimeout(resolve, 5_000))]).then(() => original(args))
      }
      return original(args)
    }) as any)
    try {
      const cuerpo = { cashRoundingCents: 8, cashRoundingMode: 'UP', idempotencyKey: llave }
      const [a, b] = await Promise.all([ventaRapida(n, cuerpo), ventaRapida(n, cuerpo)])
      expect([a.status, b.status]).toEqual([201, 201])
      expect(a.body.data).toMatchObject({ cashRoundingCents: 8, cashRetainedCents: 4000 })
      expect(b.body.data).toMatchObject({ cashRoundingCents: 8, cashRetainedCents: 4000 })
      expect(a.body.data.id).toBe(b.body.data.id)
    } finally {
      espia.mockRestore()
    }
    expect(await pagoDeLaLlave(n, llave)).toHaveLength(1)
    expect((logger.warn as jest.Mock).mock.calls.some(c => String(c[0]).includes('Concurrent race blocked by unique index'))).toBe(true)
  })

  // Codex código r1 #4: la cuarta salida exitosa (recuperado por REFERENCIA, sin llave) también responde con el ajuste.
  it('🔴 con referencia y sin llave: el reenvío de la misma referencia devuelve el mismo pago con 8 y 4000', async () => {
    const n = await negocio()
    const referenceNumber = `REF-${randomUUID().slice(0, 12)}`
    const cuerpo = { cashRoundingCents: 8, cashRoundingMode: 'UP', idempotencyKey: undefined, referenceNumber }
    const primero = await ventaRapida(n, cuerpo)
    expect(primero.status).toBe(201)
    expect(primero.body.data).toMatchObject({ cashRoundingCents: 8, cashRetainedCents: 4000 })

    const reenvio = await ventaRapida(n, cuerpo)
    expect(reenvio.status).toBe(201)
    expect(reenvio.body.data).toMatchObject({ id: primero.body.data.id, cashRoundingCents: 8, cashRetainedCents: 4000 })
    expect(await prisma.payment.count({ where: { venueId: n.venueId, referenceNumber } })).toBe(1)
  })

  // Codex código r2 #4: con una solicitud de terminal de una cuenta, `/fast` delegaba al registrador de la cuenta ANTES de validar y
  // guardaba la venta sin el ajuste. Ahora se rechaza antes de delegar, como la combinación prohibida.
  it('🔴 con ajuste y la solicitud de terminal de una cuenta ⇒ 400 en español ANTES de delegar; la cuenta queda sin cobro', async () => {
    const n = await negocio()
    const orden = await cuenta(n, 39.92)
    const requestId = `tpr-${randomUUID()}`
    await prisma.terminalPaymentRequest.create({
      data: {
        requestId,
        venueId: n.venueId,
        terminalId: 'terminal-redondeo',
        amountCents: 3992,
        orderId: orden.id,
        expiresAt: new Date(Date.now() + 600_000),
      },
    })
    const llave = `rapida-${randomUUID()}`
    const r = await ventaRapida(n, {
      cashRoundingCents: 8,
      cashRoundingMode: 'UP',
      idempotencyKey: llave,
      terminalPaymentRequestId: requestId,
    })
    expect(r.status).toBe(400)
    expect(r.body.message).toBe(
      'El redondeo de efectivo no corresponde a este cobro. Vuelve a cobrar con la versión más reciente de la app.',
    )
    expect(await pagosDe(orden.id)).toHaveLength(0)
    expect(await pagoDeLaLlave(n, llave)).toHaveLength(0)
    expect(await ventasEnCaja(n)).toHaveLength(0)
  })

  it('un ajuste que no es del modo ⇒ 400 y nada se escribe', async () => {
    const n = await negocio()
    const llave = `rapida-${randomUUID()}`
    expect((await ventaRapida(n, { cashRoundingCents: -42, cashRoundingMode: 'UP', idempotencyKey: llave })).status).toBe(400)
    expect(await pagoDeLaLlave(n, llave)).toHaveLength(0)
  })

  it('venta apartada de la cola (su turno ya cerrado): el aviso durable de /fast lleva el efectivo retenido y su ajuste', async () => {
    const n = await negocio()
    const r = await ventaRapida(n, { cashRoundingCents: 8, cashRoundingMode: 'UP', isOfflineReplay: true, shiftIdDeLaVenta: n.turnoA })
    expect(r.status).toBe(201)
    const aviso = await prisma.paymentEffect.findFirstOrThrow({ where: { venueId: n.venueId, kind: 'AVISO_TURNO_CERRADO' } })
    expect(aviso.payload).toMatchObject({ montoCents: 3992, cashRoundingCents: 8, cashRetainedCents: 4000 })
  })

  it('la ruta de la TPV descarta el campo: el pago queda sin ajuste (su efectivo sigue exacto)', async () => {
    const n = await negocio()
    const llave = `rapida-${randomUUID()}`
    const r = await ventaRapida(n, { cashRoundingCents: 8, cashRoundingMode: 'UP', idempotencyKey: llave, source: 'TPV' }, 'tpv')
    expect(r.status).toBe(201)
    const [p] = await pagoDeLaLlave(n, llave)
    expect(p.cashRoundingAmount.toFixed(2)).toBe('0.00')
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['39.92', '0.00']])
  })
})

// ── Task 4: los demás lectores del cajón ──────────────────────────────────────────────────────────────────────────────────────────

describe('cajón · redondeo de efectivo en la sesión, el POS y el DASHBOARD', () => {
  it('una venta $39.92/+0.08 en la caja abierta: el evento al POS trae su ajuste y la sesión lo suma, igual que el DASHBOARD', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    expect((await pagar(n, o.id, { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })).status).toBe(200)

    const movil: any = await getCurrentSession(n.venueId, true)
    expect(movil.cashRoundingCents).toBe(8)
    expect(movil.events.find((e: any) => e.type === 'CASH_SALE')).toMatchObject({ amount: 40, cashRoundingAmount: 0.08 })
    expect(movil.expectedAmount).toBe(40)

    const conPermiso: any = await getDrawerStatus(n.venueId, true)
    expect([conPermiso.open.cashSales, conPermiso.open.cashRounding, conPermiso.open.expectedAmount]).toEqual([40, 0.08, 40])
    const sinPermiso: any = await getDrawerStatus(n.venueId, false)
    expect(sinPermiso.open).not.toHaveProperty('cashRounding')
    // El desglose por método del corte sigue con la venta exacta (no cambia): CASH 39.92.
    const desglose = await getTenderBreakdown(n.venueId, new Date(Date.now() - 3_600_000), new Date())
    expect(desglose.tenderBreakdown).toEqual([{ method: 'CASH', total: 39.92, tips: 0 }])
  })

  it('🔴 el reconciliador repone la venta perdida como $40.00 con su ajuste (no $39.92)', async () => {
    const n = await negocio()
    const o = await cuenta(n, 39.92)
    expect((await pagar(n, o.id, { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })).status).toBe(200)
    const [pago] = await pagosDe(o.id)
    await prisma.cashDrawerEvent.deleteMany({ where: { venueId: n.venueId, sessionId: n.caja, type: 'CASH_SALE' } })

    const pendientes = await reconciliador.findUnpostedCashPayments(new Date(Date.now() - 86_400_000), new Date(), 200)
    const fila = pendientes.find(p => p.id === pago.id)
    expect(fila).toBeDefined()
    expect(await reconciliador.postSale(fila!, n.caja, false)).toBe('POSTED')
    expect((await ventasEnCaja(n)).map(cifras)).toEqual([['40.00', '0.08']])
  })

  /** La caja A del turno A, cerrada CON conteo (su corte ya está firmado). */
  const cajaACerradaConConteo = async (n: Negocio) => {
    const hace = (horas: number) => new Date(Date.now() - horas * 3_600_000)
    return (
      await prisma.cashDrawerSession.create({
        data: {
          venueId: n.venueId,
          shiftId: n.turnoA,
          openedByStaffId: n.staffId,
          openedByName: 'Caja Redondeo',
          openedAt: hace(3),
          closedAt: hace(1),
          closedByStaffId: n.staffId,
          closedByName: 'Caja Redondeo',
          status: 'CLOSED',
          startingAmount: new Prisma.Decimal(500),
          actualAmount: new Prisma.Decimal(500),
          overShort: new Prisma.Decimal(0),
        },
      })
    ).id
  }

  /** Corre el aviso durable de la venta apartada (como el trabajador de efectos) y devuelve lo que recibió el dueño. */
  const avisoAlDueno = async (n: Negocio) => {
    const efecto = await prisma.paymentEffect.findFirstOrThrow({ where: { venueId: n.venueId, kind: 'AVISO_TURNO_CERRADO' } })
    const claimToken = randomUUID()
    const leaseUntil = new Date(Date.now() + 60_000)
    await prisma.paymentEffect.update({ where: { id: efecto.id }, data: { status: 'PROCESSING', claimToken, leaseUntil } })
    await runClaimedPaymentEffect({ ...efecto, claimToken, leaseUntil, payload: efecto.payload as Prisma.InputJsonValue } as never)
    return prisma.notification.findFirstOrThrow({ where: { venueId: n.venueId, recipientId: n.staffId } })
  }

  it.each(['/pay', '/fast'] as const)(
    '🔴 venta tardía (sin red) de la caja A cerrada con conteo, por %s: su ajuste no entra a la caja B; el pago lo guarda y el aviso lo dice',
    async ruta => {
      const n = await negocio()
      const cajaA = await cajaACerradaConConteo(n)
      const tardia = { cashRoundingCents: 8, cashRoundingMode: 'UP', isOfflineReplay: true, shiftIdDeLaVenta: n.turnoA }
      let pagoId: string
      if (ruta === '/pay') {
        const o = await cuenta(n, 39.92)
        expect((await pagar(n, o.id, { amount: 3992, ...tardia })).status).toBe(200)
        pagoId = (await pagosDe(o.id))[0].id
      } else {
        const r = await ventaRapida(n, tardia)
        expect(r.status).toBe(201)
        pagoId = r.body.data.id
      }

      const pago = await prisma.payment.findUniqueOrThrow({ where: { id: pagoId } })
      expect(pago.cashRoundingAmount.toFixed(2)).toBe('0.08')
      // Ni la caja B ni el resumen de su sesión la cuentan (en el POS y en el DASHBOARD).
      expect(await ventasEnCaja(n)).toHaveLength(0)
      expect(((await getCurrentSession(n.venueId, true)) as any).cashRoundingCents).toBe(0)
      expect(((await getDrawerStatus(n.venueId, true)).open as any).cashRounding).toBe(0)
      // El corte firmado de A no cambia.
      const historial: any = await getDrawerSessions(n.venueId, { page: 1, pageSize: 10 }, false)
      expect(historial.sessions.find((s: any) => s.id === cajaA)).toMatchObject({ cashSales: 0, cashRounding: 0, expectedAmount: 500 })

      const aviso = await avisoAlDueno(n)
      expect(aviso.message).toContain('por $39.92 ($40.00 en efectivo, incluye redondeo +$0.08)')
    },
  )
})

// Codex código r3 #3: el botón del DASHBOARD manda sólo el modo. Dos guardados a la vez: cada bitácora con su «antes» real (una
// cadena UP → x → y) y el modo final es el del último en entrar.
describe('guardar el modo del redondeo · dos administradores a la vez', () => {
  it('🔴 dos guardados simultáneos: cada bitácora registra su «antes» real y el modo final es el último', async () => {
    const n = await negocio() // nace con «hacia arriba»
    await Promise.all([
      updateVenueSettings(n.venueId, { cashRoundingMode: 'NEAREST' } as never, n.staffId),
      updateVenueSettings(n.venueId, { cashRoundingMode: 'DOWN' } as never, n.staffId),
    ])
    const eventos = await prisma.activityLog.findMany({
      where: { venueId: n.venueId, action: 'SETTINGS_UPDATED' },
      select: { staffId: true, data: true },
      take: 10,
    })
    const cambios = eventos.map(e => (e.data as { changes: { cashRoundingMode: { from: string; to: string } } }).changes.cashRoundingMode)
    expect(cambios).toHaveLength(2)
    expect(eventos.every(e => e.staffId === n.staffId)).toBe(true)
    const primero = cambios.find(c => c.from === 'UP')
    const segundo = cambios.find(c => c !== primero)
    expect(primero).toBeDefined()
    expect(segundo?.from).toBe(primero?.to)
    const final = await prisma.venueSettings.findUnique({ where: { venueId: n.venueId }, select: { cashRoundingMode: true } })
    expect(final?.cashRoundingMode).toBe(segundo?.to)
  })
})
