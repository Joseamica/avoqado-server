/**
 * 🔴 DINERO (REAL DB) — hz:62375354:D2: el POS pregunta ANTES de recibir el dinero si la cita del carrito todavía se puede cobrar.
 *
 * Antes: CAJERA cobra una clase cuya reserva ya se pagó en otra cuenta → elige «Efectivo» y recibe el billete → hasta entonces el
 * SERVIDOR rechaza la venta. Ahora la app lo pregunta al abrir el cobro (`GET /orders/reservation-check/:reservationId`).
 *
 * Lo que protege esta prueba: la respuesta es LA MISMA con la que la venta se rechazaría (mismo código y mismo texto), y cuando la venta
 * sí pasaría dice que sí: un «no» de más frenaría un cobro legítimo. Por la ruta real (permiso y controlador), sólo la sesión es de prueba.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { Prisma } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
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

import prisma from '@/utils/prismaClient'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { createOrderWithItems, mergeOrders, payCashOrder } from '@/services/mobile/order.mobile.service'

require('express-async-errors')
const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/mobile', mobileRouter)
app.use((error: { statusCode?: number; message?: string; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code })
})

jest.setTimeout(120_000)
const RUN = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`

describe('hz:62375354:D2 — ¿la cita del carrito todavía se puede cobrar? (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let cajeraId: string
  let mironId: string
  let yogaId: string
  let clases: string[]
  let k = 0

  const reserva = async (extra: Record<string, unknown> = {}) => {
    const clase = await prisma.classSession.findUniqueOrThrow({ where: { id: clases[0] } })
    return prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-REV-${RUN}-${++k}`,
        startsAt: clase.startsAt,
        endsAt: clase.endsAt,
        blockedEndsAt: clase.endsAt,
        duration: 60,
        status: 'CONFIRMED',
        productId: yogaId,
        classSessionId: clase.id,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })
  }

  const revisar = (reservationId: string, actor = cajeraId) =>
    request(app).get(`/api/v1/mobile/venues/${venueId}/orders/reservation-check/${reservationId}`).set('x-test-actor', actor)

  /** El carrito del POS con el folio de la reserva, como lo manda «Cobrar». */
  const vender = (reservationId: string) =>
    createOrderWithItems(venueId!, {
      staffId: cajeraId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: yogaId, quantity: 1 }],
      externalId: randomUUID(),
      reservationId,
    } as any)
  const cobrar = (orderId: string) =>
    payCashOrder(venueId!, orderId, { amount: 20000, tip: 0, staffId: cajeraId, idempotencyKey: randomUUID() })
  const llegada = (reservationId: string) =>
    checkInReservationAndOpenOrder({
      reservationId,
      venueId: venueId!,
      actor: { type: 'HUMAN', staffId: cajeraId },
      source: 'DASHBOARD',
      now: new Date(),
    })

  /** Dice que no, y la venta de verdad se rechaza con el MISMO código y el MISMO texto. */
  const diceLoMismoQueLaVenta = async (reservationId: string, code: string, texto: RegExp) => {
    const r = await revisar(reservationId)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, chargeable: false, code })
    expect(r.body.message).toMatch(texto)
    const rechazo: any = await vender(reservationId).catch(e => e)
    expect({ code: rechazo.code, message: rechazo.message }).toEqual({ code, message: r.body.message })
  }

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST REV Org', email: `itest-rev-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST REV Venue',
          slug: `itest-rev-${RUN}`,
          organizationId: orgId,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
        },
      })
    ).id
    const personal = async (nombre: string, role: 'CASHIER' | 'VIEWER') =>
      (
        await prisma.staff.create({
          data: {
            email: `${nombre}-rev-${RUN}@test.com`,
            firstName: nombre,
            lastName: 'ITEST',
            venues: { create: { venueId: venueId!, role, active: true } },
          },
        })
      ).id
    cajeraId = await personal('Cajera', 'CASHIER')
    mironId = await personal('Miron', 'VIEWER')
    const category = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases', slug: `clases-rev-${RUN}` } })
    yogaId = (
      await prisma.product.create({
        data: {
          venueId: venueId!,
          sku: `REV-${RUN}`,
          name: 'Yoga',
          type: 'CLASS',
          categoryId: category.id,
          price: new Prisma.Decimal(200),
        },
      })
    ).id
    clases = []
    for (const horas of [1, 2]) {
      const startsAt = new Date(Date.now() + horas * 3600_000)
      const { id } = await prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: yogaId,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 3600_000),
          duration: 60,
          capacity: 50,
        },
      })
      clases.push(id)
    }
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId) return
    await step(() => prisma.payment.deleteMany({ where: { venueId } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    for (const id of [cajeraId, mironId]) if (id) await step(() => prisma.staff.deleteMany({ where: { id } }))
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
    await prisma.$disconnect()
  })

  it('🔴 una cita normal, sin cuenta, se puede cobrar, y revisarla no escribe nada', async () => {
    const r = await reserva()
    const antes = await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })

    const res = await revisar(r.id)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, chargeable: true })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).toEqual(antes)
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(0)
    await expect(vender(r.id)).resolves.toMatchObject({ id: expect.any(String) })
  })

  it('🔴 ya tiene su cuenta abierta: dice cuál, igual que la venta', async () => {
    const r = await reserva()
    await llegada(r.id)
    await diceLoMismoQueLaVenta(r.id, 'RESERVATION_ORDER_EXISTS', /^Esta cita ya tiene su cuenta .+: cóbrala ahí\.$/)
  })

  it('🔴 ya se pagó en otra cuenta: dice cuál, igual que la venta', async () => {
    const r = await reserva()
    await cobrar((await vender(r.id)).id)
    await diceLoMismoQueLaVenta(r.id, 'RESERVATION_ORDER_EXISTS', /^Esta cita ya se pagó en la cuenta .+: no se cobra otra vez\./)
  })

  it('🔴 su cuenta se juntó con otra: dice con cuál, igual que la venta', async () => {
    const r = await reserva()
    const primera = await llegada(r.id)
    const bebida = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-REV-${RUN}-B`,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        remainingBalance: 50,
        paymentStatus: 'PENDING',
        status: 'CONFIRMED',
      },
    })
    await prisma.orderItem.create({
      data: { orderId: bebida.id, productName: 'Bebida', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 },
    })
    await mergeOrders(venueId!, bebida.id, primera.orderId!)
    await diceLoMismoQueLaVenta(r.id, 'RESERVATION_ORDER_MERGED', /se juntó con la cuenta .+cóbrala ahí\.$/)
  })

  it('🔴 trae un anticipo pagado en línea sin aplicar: manda a marcar la llegada, igual que la venta', async () => {
    const r = await reserva({ depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() })
    await diceLoMismoQueLaVenta(r.id, 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN', /ya trae un pago en línea\. Marca su llegada/)
  })

  it('🔴 con la llegada ya marcada, el anticipo está aplicado en su cuenta: dice cuál es, no «marca su llegada» (Codex r3 #4)', async () => {
    const r = await reserva({ depositStatus: 'PAID', depositAmount: 100, depositPaidAt: new Date() })
    await llegada(r.id)
    await diceLoMismoQueLaVenta(r.id, 'RESERVATION_ORDER_EXISTS', /^Esta cita ya tiene su cuenta .+: cóbrala ahí\.$/)
  })

  it('🔴 la clase se cambió con el carrito abierto: contesta por la reserva de hoy, igual que la venta', async () => {
    const vieja = await reserva()
    const nueva = await rescheduleClassReservation({
      venueId: venueId!,
      reservationId: vieja.id,
      newClassSessionId: clases[1],
      rescheduledBy: cajeraId,
      audiencia: 'PERSONAL',
    })
    expect((await revisar(vieja.id)).body).toEqual({ success: true, chargeable: true })
    await llegada(nueva.id)
    await diceLoMismoQueLaVenta(vieja.id, 'RESERVATION_ORDER_EXISTS', /ya tiene su cuenta/)
  })

  it('🔴 una cuenta cancelada no estorba: la cita se puede volver a cobrar, igual que la venta', async () => {
    const r = await reserva()
    const { orderId } = await llegada(r.id)
    await prisma.order.update({ where: { id: orderId! }, data: { status: 'CANCELLED' } })
    expect((await revisar(r.id)).body).toEqual({ success: true, chargeable: true })
    await expect(vender(r.id)).resolves.toMatchObject({ id: expect.any(String) })
  })

  it('un folio que no es de este negocio no estorba (la venta sólo le quita la liga) ni cuenta nada de otro negocio', async () => {
    const otra = await prisma.venue.create({ data: { organizationId: orgId!, name: 'ITEST REV Otro', slug: `itest-rev-otro-${RUN}` } })
    const ajena = await prisma.reservation.create({
      data: {
        venueId: otra.id,
        confirmationCode: `ITEST-REV-${RUN}-AJ`,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 3600_000),
        blockedEndsAt: new Date(Date.now() + 3600_000),
        duration: 60,
        status: 'CONFIRMED',
        depositStatus: 'PAID',
        depositAmount: 100,
        statusLog: [],
      },
    })
    try {
      expect((await revisar(ajena.id)).body).toEqual({ success: true, chargeable: true })
    } finally {
      await prisma.reservation.delete({ where: { id: ajena.id } })
      await prisma.venue.delete({ where: { id: otra.id } })
    }
  })

  it('pide el permiso de vender (`orders:create`), el mismo de la venta: quien sólo mira recibe 403', async () => {
    const r = await reserva()
    expect((await revisar(r.id, mironId)).status).toBe(403)
  })
})
