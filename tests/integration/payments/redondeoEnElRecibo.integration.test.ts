/**
 * 🔴 DINERO — Redondeo de efectivo (Task 5), contra Postgres REAL y desde cobros REALES por HTTP (`/pay` y `/fast` móvil), no un
 * snapshot inyectado: UN contrato de comprobantes, `dataSnapshot.payment.cashRoundingAmount` (pesos con signo; ausente si es 0).
 * Lo escriben los dos generadores (`generateAndStoreReceipt` para `/pay`, el de la TPV para `/fast`), lo conserva la lectura y lo
 * dibuja el correo (HTML y texto). El detalle del pago del DASHBOARD también lo trae.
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

import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { sendReceiptByEmail } from '@/services/dashboard/receipt.dashboard.service'
import { getPaymentById } from '@/services/dashboard/payment.dashboard.service'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use((error: { statusCode?: number; message?: string; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code })
})

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

/** Un negocio por prueba, con su turno y su caja abiertos. Sin limpieza: la base se borra al terminar. */
async function negocio() {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `Recibo ${s}`, email: `recibo-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `Recibo ${s}`, slug: `recibo-${s}`, seatCapExempt: true } }))
    .id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: true, requirePinLogin: false, cashRoundingMode: 'UP' } })
  const staffId = (
    await prisma.staff.create({ data: { email: `recibo-${s}@staff.test`, firstName: 'Caja', lastName: 'Recibo', active: true } })
  ).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const turno = (await prisma.shift.create({ data: { venueId, staffId, startTime: new Date(Date.now() - 3_600_000), status: 'OPEN' } })).id
  await prisma.cashDrawerSession.create({
    data: {
      venueId,
      shiftId: turno,
      openedByStaffId: staffId,
      openedByName: 'Caja Recibo',
      openedAt: new Date(Date.now() - 3_600_000),
      status: 'OPEN',
      startingAmount: new Prisma.Decimal(0),
    },
  })
  return { venueId, staffId, como: { 'x-test-actor': staffId } }
}
type Negocio = Awaited<ReturnType<typeof negocio>>

const cuenta = (n: Negocio, total: number) =>
  prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: `RC-${randomUUID().slice(0, 8)}`,
      type: 'TAKEOUT',
      source: 'TPV',
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal: new Prisma.Decimal(total),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(total),
      remainingBalance: new Prisma.Decimal(total),
      createdById: n.staffId,
    },
  })

/** Cobra por `/pay` y devuelve el id del pago. */
async function pagar(n: Negocio, total: number, cuerpo: Record<string, unknown>) {
  const o = await cuenta(n, total)
  const r = await request(app)
    .post(`/api/v1/mobile/venues/${n.venueId}/orders/${o.id}/pay`)
    .set(n.como)
    .send({ tip: 0, staffId: n.staffId, idempotencyKey: `cobro-${randomUUID()}`, ...cuerpo })
  expect(r.status).toBe(200)
  return (await prisma.payment.findFirstOrThrow({ where: { orderId: o.id } })).id
}

/** Cobra por `/fast` móvil (monto tecleado) y devuelve el id del pago. */
async function ventaRapida(n: Negocio, extra: Record<string, unknown>) {
  const r = await request(app)
    .post(`/api/v1/mobile/venues/${n.venueId}/fast`)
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
  expect(r.status).toBe(201)
  return r.body.data.id as string
}

/** El recibo canónico del pago (lo generó el propio cobro). */
const reciboDe = (paymentId: string) => prisma.digitalReceipt.findFirstOrThrow({ where: { paymentId }, orderBy: { createdAt: 'asc' } })

/** Manda el recibo por correo sin salir a la red y devuelve el HTML y el texto que se habrían enviado. */
async function correoDe(receiptId: string) {
  await prisma.digitalReceipt.update({ where: { id: receiptId }, data: { recipientEmail: 'cliente@example.test' } })
  const espia = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
  try {
    await sendReceiptByEmail(receiptId, 'cliente@correo.mx')
    const [{ html, text }] = espia.mock.calls.at(-1)! as [{ html: string; text: string }]
    return { html, text }
  } finally {
    espia.mockRestore()
  }
}

afterAll(async () => {
  await prisma.$disconnect()
})

describe('recibo digital · redondeo de efectivo', () => {
  it('🔴 /pay $39.92 con +8: el recibo guarda 0.08, la lectura lo conserva y el correo (HTML y texto) dice «Redondeo +$0.08»', async () => {
    const n = await negocio()
    const pagoId = await pagar(n, 39.92, { amount: 3992, cashRoundingCents: 8, cashRoundingMode: 'UP' })
    const recibo = await reciboDe(pagoId)
    expect((recibo.dataSnapshot as any).payment).toMatchObject({ amount: 39.92, cashRoundingAmount: 0.08 })

    const { html, text } = await correoDe(recibo.id)
    expect(html).toContain('Redondeo')
    expect(html).toContain('+$0.08')
    expect(text).toContain('Redondeo +$0.08')
    // La lectura posterior no lo pierde.
    expect(((await reciboDe(pagoId)).dataSnapshot as any).payment.cashRoundingAmount).toBe(0.08)
    // El detalle del pago que abre el dueño desde Pagos (DASHBOARD) también lo trae; la venta sigue en 39.92.
    const detalle = await getPaymentById(n.venueId, pagoId)
    expect([Number(detalle.amount), Number(detalle.cashRoundingAmount)]).toEqual([39.92, 0.08])
  })

  it('🔴 /fast móvil $39.92 con +8: el recibo de la TPV usa el MISMO contrato', async () => {
    const n = await negocio()
    const pagoId = await ventaRapida(n, { cashRoundingCents: 8, cashRoundingMode: 'UP' })
    const recibo = await reciboDe(pagoId)
    expect((recibo.dataSnapshot as any).payment).toMatchObject({ amount: 39.92, cashRoundingAmount: 0.08 })
    expect((await correoDe(recibo.id)).text).toContain('Redondeo +$0.08')
  })

  it('«hacia abajo» viaja negativo; sin ajuste el campo no está y el correo no trae el renglón', async () => {
    const n = await negocio()
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { cashRoundingMode: 'DOWN' } })
    const abajo = await reciboDe(await pagar(n, 39.92, { amount: 3992, cashRoundingCents: -42, cashRoundingMode: 'DOWN' }))
    expect((abajo.dataSnapshot as any).payment.cashRoundingAmount).toBe(-0.42)
    expect((await correoDe(abajo.id)).text).toContain('Redondeo −$0.42')

    const exacto = await reciboDe(await pagar(n, 40, { amount: 4000 }))
    expect((exacto.dataSnapshot as any).payment).not.toHaveProperty('cashRoundingAmount')
    const { html, text } = await correoDe(exacto.id)
    expect(html).not.toContain('Redondeo')
    expect(text).not.toContain('Redondeo')
  })
})
