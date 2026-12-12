/**
 * hz:f0b1dac7:D3 — el recorrido de una terminal vieja («Órdenes», TPV ≤ 2.20) por HTTP: `POST /tpv/venues/:v/orders/:o/discounts/manual`
 * con el permiso, el validador y el controlador reales. El % de toda la cuenta guarda lo que le deja la ronda (sin el combo, founder
 * 8-dic «A»): la cuenta no sube después, y su «Cortesía» (100 %) regala toda la cuenta, combo incluido. Lo que la terminal lee al rechazo es `message` (o `error`).
 */
import { randomUUID } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { StaffRole } from '@prisma/client'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
// Las rutas reales; sólo la identidad viene de una cabecera de prueba (permiso, validador y servicio, reales).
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
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'

const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const tpvRouter = (require('@/routes/tpv.routes') as typeof import('@/routes/tpv.routes')).default
const app = express()
app.use(express.json())
app.use('/api/v1/tpv', tpvRouter)
app.use((error: { statusCode?: number; message?: string; code?: string }, _req: Request, res: Response, _next: NextFunction) => {
  res.status(error.statusCode ?? 500).json({ success: false, message: error.message, code: error.code })
})

jest.setTimeout(90_000)

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('Esta suite exige una base local DESECHABLE (avoqado_<tarea>_test_…), nunca av-db-25.')
}

/** Un negocio con un dueño, y una cuenta de platillo $100 + combo $100 (o sólo el combo). Sin limpieza: la base se borra al terminar. */
async function cuentaConCombo(soloCombo = false) {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const organizationId = (
    await prisma.organization.create({ data: { name: `D3 ${s}`, email: `d3-${s}@example.com`, phone: '5555555555' } })
  ).id
  const venueId = (await prisma.venue.create({ data: { organizationId, name: `D3 ${s}`, slug: `d3-${s}`, seatCapExempt: true } })).id
  const staffId = (await prisma.staff.create({ data: { email: `d3-${s}@staff.test`, firstName: 'Caja', lastName: 'D3', active: true } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: StaffRole.OWNER } })
  const linea = (productName: string) => ({ productName, quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 })
  const o = await prisma.order.create({
    data: {
      venueId,
      orderNumber: randomUUID(),
      subtotal: soloCombo ? 100 : 200,
      taxAmount: 0,
      total: soloCombo ? 100 : 200,
      remainingBalance: soloCombo ? 100 : 200,
      items: { create: soloCombo ? [linea('Combo')] : [linea('Platillo'), linea('Combo')] },
    },
    include: { items: true },
  })
  const promo = await prisma.promotion.create({ data: { venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' } })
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
  await prisma.orderItem.update({ where: { id: o.items.find(i => i.productName === 'Combo')!.id }, data: { orderPromotionId: op.id } })
  const manual = (body: Record<string, unknown>) =>
    request(app).post(`/api/v1/tpv/venues/${venueId}/orders/${o.id}/discounts/manual`).set({ 'x-test-actor': staffId }).send(body)
  const cabecera = async () => {
    const c = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    return { descuento: Number(c.discountAmount), total: Number(c.total), saldo: Number(c.remainingBalance) }
  }
  return { orderId: o.id, manual, cabecera }
}

describe('POST /tpv/.../discounts/manual con un combo en la cuenta (hz:f0b1dac7:D3)', () => {
  it('🔴 50 % ⇒ $50 (sólo el platillo); otra ronda no lo mueve; la «Cortesía» (100 %) después deja la cuenta en $0', async () => {
    const c = await cuentaConCombo()
    const mitad = await c.manual({ type: 'PERCENTAGE', value: 50, reason: 'Mitad' })
    expect(mitad.status).toBe(200)
    expect(mitad.body.data).toEqual({ amount: 50, newOrderTotal: 150 })
    expect(await c.cabecera()).toEqual({ descuento: 50, total: 150, saldo: 150 })
    await prisma.$transaction(tx => recalculateOrderTotals(c.orderId, 0, 0, tx))
    expect(await c.cabecera()).toEqual({ descuento: 50, total: 150, saldo: 150 })

    // El botón «Cortesía» de «Órdenes» (TPV 2.12–2.20) manda 100 % con el motivo «Cortesia» (Codex r1 #1).
    const cortesia = await c.manual({ type: 'PERCENTAGE', value: 100, reason: 'Cortesia' })
    expect(cortesia.status).toBe(200)
    expect(cortesia.body.data).toEqual({ amount: 150, newOrderTotal: 0 })
    await prisma.$transaction(tx => recalculateOrderTotals(c.orderId, 0, 0, tx))
    expect(await c.cabecera()).toEqual({ descuento: 200, total: 0, saldo: 0 })
  })

  it('🔴 la «Cortesía» (100 %) sola regala la cuenta con el combo: $0, y otra ronda no la mueve', async () => {
    const c = await cuentaConCombo()
    const cortesia = await c.manual({ type: 'PERCENTAGE', value: 100, reason: 'Cortesia' })
    expect(cortesia.status).toBe(200)
    expect(cortesia.body.data).toEqual({ amount: 200, newOrderTotal: 0 })
    await prisma.$transaction(tx => recalculateOrderTotals(c.orderId, 0, 0, tx))
    expect(await c.cabecera()).toEqual({ descuento: 200, total: 0, saldo: 0 })
  })

  it('un % sobre una cuenta que sólo trae el combo: 400 con el motivo en español y la cuenta igual', async () => {
    const c = await cuentaConCombo(true)
    const r = await c.manual({ type: 'PERCENTAGE', value: 50, reason: 'Mitad' })
    expect(r.status).toBe(400)
    expect(r.body.message).toBe('El descuento no rebaja nada en esta cuenta, así que no se aplicó.')
    expect(await c.cabecera()).toEqual({ descuento: 0, total: 100, saldo: 100 })
    expect(await prisma.orderDiscount.count({ where: { orderId: c.orderId } })).toBe(0)
  })
})
