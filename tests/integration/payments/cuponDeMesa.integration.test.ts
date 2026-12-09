/**
 * hz:9520ac8a:D2 · «Cupón» en una cuenta de MESAS del POS, por la RUTA móvil nueva y contra Postgres real: el MESERO teclea el código,
 * lo vuelve a teclear tras perder la respuesta (no entra dos veces) y la CAJERA cobra en efectivo lo que queda: un solo canje y un uso.
 * Codex r4 #4: antes sólo se probaba el servicio de la TPV directo.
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
    Object.assign(req, {
      authContext: { userId: actorId, venueId: req.params.venueId, orgId: req.params.venueId, role: req.get('x-test-role') ?? 'OWNER' },
    })
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))

import prisma from '@/utils/prismaClient'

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

const cupon = (n: Negocio, orderId: string, couponCode: string) =>
  request(app).post(`/api/v1/mobile/venues/${n.venueId}/orders/${orderId}/discounts/coupon`).set(n.como).send({ couponCode })

afterAll(async () => {
  await prisma.$disconnect()
})

describe('POST /mobile/.../orders/:orderId/discounts/coupon · cupón en Mesas', () => {
  it('🔴 el cupón entra una vez, el segundo toque dice «ya está en la cuenta» y el cobro deja UN canje', async () => {
    const n = await negocio()
    const o = await cuenta(n, 100)
    const codigo = `MESA${randomUUID().slice(0, 6).toUpperCase()}`
    const d = await prisma.discount.create({
      data: { venueId: n.venueId, name: 'Cumple 20', type: 'PERCENTAGE', value: 20, scope: 'ORDER', active: true, isStackable: true },
    })
    const cc = await prisma.couponCode.create({ data: { discountId: d.id, code: codigo, maxUses: 5 } })

    const r1 = await cupon(n, o.id, codigo.toLowerCase())
    expect(r1.status).toBe(200)
    expect(r1.body).toMatchObject({ success: true, data: { amount: 20, newOrderTotal: 80 } })

    // El MESERO perdió la respuesta y lo vuelve a teclear: no entra dos veces y el aviso dice lo que pasó.
    const r2 = await cupon(n, o.id, codigo)
    expect(r2.status).toBe(400)
    expect(r2.body.error).toBe('Este cupón ya está en la cuenta.')
    expect(await prisma.orderDiscount.count({ where: { orderId: o.id, couponCodeId: cc.id } })).toBe(1)

    // Un código que no existe: el texto en español de la CAJERA.
    const r3 = await cupon(n, o.id, 'NOEXISTE')
    expect(r3.status).toBe(400)
    expect(r3.body.error).toBe('No encontramos ese código de cupón.')

    const pago = await pagar(n, o.id, { amount: 8000 })
    expect(pago.status).toBe(200)
    expect(pago.body.payment).toMatchObject({ orderPaymentStatus: 'PAID' })
    expect(await prisma.couponRedemption.count({ where: { couponCodeId: cc.id } })).toBe(1)
    expect((await prisma.couponCode.findUniqueOrThrow({ where: { id: cc.id } })).currentUses).toBe(1)
  })

  it('🔴 con el dueño de la mesa prendido: otro MESERO no lo pone, el suyo sí, y la CAJERA cobra la mesa con UN canje', async () => {
    const n = await negocio()
    await prisma.venueSettings.update({ where: { venueId: n.venueId }, data: { enforceTableOwnership: true } })
    const persona = async (rol: StaffRole, nombre: string) => {
      const id = (
        await prisma.staff.create({
          data: { email: `${nombre}-${randomUUID()}@staff.test`, firstName: nombre, lastName: 'D2', active: true },
        })
      ).id
      await prisma.staffVenue.create({ data: { venueId: n.venueId, staffId: id, role: rol } })
      return { 'x-test-actor': id, 'x-test-role': rol, id }
    }
    const suyo = await persona(StaffRole.WAITER, 'mesero')
    const otro = await persona(StaffRole.WAITER, 'otro')
    const cajera = await persona(StaffRole.CASHIER, 'cajera')
    // Codex r6 #3: con mesa; sin ella la regla del dueño no aplica (venta de mostrador).
    const mesa = await prisma.table.create({ data: { venueId: n.venueId, number: '6', capacity: 4, qrCode: `qr-${randomUUID()}` } })
    const o = await cuenta(n, 100, { type: 'DINE_IN', servedById: suyo.id, tableId: mesa.id })
    const d = await prisma.discount.create({
      data: { venueId: n.venueId, name: 'Cumple 20', type: 'PERCENTAGE', value: 20, scope: 'ORDER', active: true, isStackable: true },
    })
    const codigo = `MES${randomUUID().slice(0, 6).toUpperCase()}`
    const cc = await prisma.couponCode.create({ data: { discountId: d.id, code: codigo } })
    const ponerComo = (quien: Record<string, string>) =>
      request(app)
        .post(`/api/v1/mobile/venues/${n.venueId}/orders/${o.id}/discounts/coupon`)
        .set({ 'x-test-actor': quien['x-test-actor'], 'x-test-role': quien['x-test-role'] })
        .send({ couponCode: codigo })

    expect((await ponerComo(otro)).status).toBe(403)
    expect(await prisma.orderDiscount.count({ where: { orderId: o.id } })).toBe(0)
    const r = await ponerComo(suyo)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ success: true, data: { amount: 20, newOrderTotal: 80 } })

    const pago = await request(app)
      .post(`/api/v1/mobile/venues/${n.venueId}/orders/${o.id}/pay`)
      .set({ 'x-test-actor': cajera.id, 'x-test-role': 'CASHIER' })
      .send({ tip: 0, staffId: cajera.id, idempotencyKey: `cobro-${randomUUID()}`, amount: 8000 })
    expect(pago.status).toBe(200)
    expect(pago.body.payment).toMatchObject({ orderPaymentStatus: 'PAID' })
    expect(await prisma.couponRedemption.count({ where: { couponCodeId: cc.id } })).toBe(1)
  })

  it('🔴 con un combo en la cuenta el cupón guarda lo que deja la ronda: un recálculo después NO sube la cuenta (aviso de hz:feb65e93:D1)', async () => {
    const n = await negocio()
    const o = await cuenta(n, 200, {
      items: {
        create: [
          { productName: 'Platillo', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 },
          { productName: 'Combo', quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 },
        ],
      },
    })
    const combo = (await prisma.orderItem.findFirstOrThrow({ where: { orderId: o.id, productName: 'Combo' } })).id
    const promo = await prisma.promotion.create({ data: { venueId: n.venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' } })
    const op = await prisma.orderPromotion.create({
      data: {
        orderId: o.id,
        promotionId: promo.id,
        instanceId: randomUUID(),
        snapshotJson: { name: 'Combo' },
        grossCents: 10000,
        discountCents: 0,
        netCents: 10000,
      },
    })
    await prisma.orderItem.update({ where: { id: combo }, data: { orderPromotionId: op.id } })
    const d = await prisma.discount.create({
      data: { venueId: n.venueId, name: 'Mitad', type: 'PERCENTAGE', value: 50, scope: 'ORDER', active: true, isStackable: true },
    })
    const codigo = `COMBO${randomUUID().slice(0, 5).toUpperCase()}`
    await prisma.couponCode.create({ data: { discountId: d.id, code: codigo } })

    const r = await cupon(n, o.id, codigo)
    expect(r.status).toBe(200)
    const alAplicar = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    const totalAlAplicar = Number(alAplicar.total)
    expect(r.body.data.newOrderTotal).toBe(totalAlAplicar)

    // Cualquier recálculo (aquí, un descuento manual de $10 en la misma cuenta): la cuenta baja $10 y NUNCA sube.
    const manual = await request(app)
      .post(`/api/v1/mobile/venues/${n.venueId}/orders/${o.id}/discounts/manual`)
      .set(n.como)
      .send({ type: 'FIXED_AMOUNT', value: 10, llave: randomUUID() })
    expect(manual.status).toBe(200)
    const despues = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    expect(Number(despues.total)).toBeCloseTo(totalAlAplicar - 10, 2)
    const filaDelCupon = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: o.id, discountId: d.id } })
    expect(Number(filaDelCupon.amount)).toBeCloseTo(r.body.data.amount, 2)
  })

  it('regresión: sin «Canjear cupones» ni «Editar órdenes» de fábrica (cocina) la ruta contesta 403 y no escribe', async () => {
    const n = await negocio()
    const o = await cuenta(n, 100)
    const cocina = (
      await prisma.staff.create({ data: { email: `cocina-${randomUUID()}@staff.test`, firstName: 'Cocina', lastName: 'D2', active: true } })
    ).id
    await prisma.staffVenue.create({ data: { venueId: n.venueId, staffId: cocina, role: StaffRole.KITCHEN } })
    const d = await prisma.discount.create({
      data: { venueId: n.venueId, name: 'Cumple 20', type: 'PERCENTAGE', value: 20, scope: 'ORDER', active: true, isStackable: true },
    })
    const codigo = `COC${randomUUID().slice(0, 6).toUpperCase()}`
    await prisma.couponCode.create({ data: { discountId: d.id, code: codigo } })
    const r = await request(app)
      .post(`/api/v1/mobile/venues/${n.venueId}/orders/${o.id}/discounts/coupon`)
      .set({ 'x-test-actor': cocina, 'x-test-role': 'KITCHEN' })
      .send({ couponCode: codigo })
    expect(r.status).toBe(403)
    expect(await prisma.orderDiscount.count({ where: { orderId: o.id } })).toBe(0)
  })
})
