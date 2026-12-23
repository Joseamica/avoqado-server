/**
 * Integration (REAL DB) — hz:310453f8:D2 (founder, 22-dic-2026, «A»): quien cobra vales suelta su venta si no tiene dinero, sin la casilla
 * «Cancelar vales». `POST …/area-ticket-checkouts/:sessionId/cancel` sigue pidiendo `area-tickets:cancel`; si falta, bastan JUNTOS
 * `area-tickets:checkout` y `orders:cancel-unpaid`. Por HTTP, con el puesto, la fila del rol y el conjunto de permisos de verdad: sólo el
 * JWT y lo que sale a la red están simulados.
 */
import type { NextFunction, Request, Response } from 'express'
import { AreaTicketInventoryReservationMode, Prisma, StaffRole, TerminalStatus, TerminalType, Unit } from '@prisma/client'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  __esModule: true,
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = { userId: req.headers['x-test-staff'], venueId: req.headers['x-test-venue'], role: 'CASHIER' }
    next()
  },
}))
jest.mock('@/middlewares/registerDevice.middleware', () => ({
  registerDeviceMiddleware: (_req: Request, _res: Response, next: NextFunction) => next(),
  capturarVenueDeLaRuta: (_req: Request, _res: Response, next: NextFunction) => next(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
  broadcastTpvStatusUpdate: jest.fn(),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
}))
// La bitácora de verdad (el montaje común la simula): se comprueba a nombre de quién queda.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

import {
  addTicketToCheckout,
  createAreaTicketCheckout,
  issueAreaTicket,
  materializeAreaTicketCheckout,
  prepareAreaTicketPayment,
} from '@/services/mobile/areaTicketV7.mobile.service'
import prisma from '@/utils/prismaClient'

require('express-async-errors')
const express = require('express') as typeof import('express')
const request = require('supertest') as typeof import('supertest')
const mobileRouter = (require('@/routes/mobile.routes') as typeof import('@/routes/mobile.routes')).default

jest.setTimeout(120_000)

const pos = express()
pos.use(express.json())
pos.use('/m', mobileRouter)
pos.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ code: err.code, error: err.message }))

const sello = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
let n = 0
let orgId: string | undefined
let venueId: string | undefined
const staffIds: string[] = []
const issueDeviceUid = `issue-${sello}`
const caja = `checkout-${sello}`
let productId = ''
let inventoryId = ''
let duenio = ''
let cajera = ''
let mesero = ''

async function persona(clave: string, role: StaffRole, permisos?: string[]): Promise<string> {
  const s = await prisma.staff.create({
    data: { email: `itest-soltar-${clave}-${sello}@test.com`, firstName: 'Persona', lastName: 'ITEST', active: true },
  })
  staffIds.push(s.id)
  const permissionSetId = permisos
    ? (await prisma.permissionSet.create({ data: { venueId: venueId!, name: `${clave} ${sello}`, permissions: permisos } })).id
    : undefined
  await prisma.staffVenue.create({ data: { venueId: venueId!, staffId: s.id, role, permissionSetId } })
  return s.id
}

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `ITEST soltar ${sello}`, email: `itest-soltar-${sello}@test.com`, phone: '5550000000' },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        organizationId: orgId,
        name: `itest-soltar-${sello}`,
        slug: `itest-soltar-${sello}`,
        timezone: 'America/Mexico_City',
        seatCapExempt: true,
      },
    })
  ).id
  duenio = await persona('duenio', StaffRole.OWNER)
  cajera = await persona('cajera', StaffRole.CASHIER)
  mesero = await persona('mesero', StaffRole.WAITER)
  const area = await prisma.fulfillmentArea.create({ data: { venueId, name: `Área ${sello}`, fulfillmentMode: 'HOLD_UNTIL_PAID' } })
  const terminal = { venueId, type: TerminalType.POS_ANDROID, status: TerminalStatus.ACTIVE }
  await prisma.terminal.createMany({
    data: [
      { ...terminal, name: 'Área', deviceUid: issueDeviceUid, fulfillmentAreaId: area.id, canIssueAreaTickets: true },
      { ...terminal, name: 'Caja', deviceUid: caja, canCheckoutAreaTickets: true },
      { ...terminal, name: 'Otra caja', deviceUid: `otra-${sello}`, canCheckoutAreaTickets: true },
    ],
  })
  await prisma.venueAreaTicketSettings.create({
    data: { venueId, enabled: true, inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
  })
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Área', slug: `area-${sello}`, availableDays: [] } })).id
  productId = (
    await prisma.product.create({
      data: {
        venueId,
        categoryId,
        sku: `P-${sello}`,
        name: 'Producto del vale',
        price: new Prisma.Decimal(60),
        tags: [],
        allergens: [],
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
        unit: Unit.PIECE,
      },
    })
  ).id
  inventoryId = (await prisma.inventory.create({ data: { venueId, productId, currentStock: new Prisma.Decimal(500) } })).id
})

// Los casos que cambian el puesto CAJERO lo dejan de fábrica para el siguiente.
afterEach(async () => {
  if (venueId) await prisma.venueRolePermission.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  // 🔴 Sin negocio de prueba no se limpia NADA: un filtro con venueId undefined borraría tablas enteras.
  if (!venueId || !orgId) return
  const v = { venueId }
  await prisma.areaTicketPaymentAttempt.deleteMany({ where: { checkoutSession: v } })
  await prisma.payment.deleteMany({ where: v })
  await prisma.areaTicketInventoryReservation.deleteMany({ where: v })
  await prisma.orderItem.deleteMany({ where: { order: v } })
  await prisma.areaTicket.deleteMany({ where: v })
  await prisma.areaTicketCheckoutSession.deleteMany({ where: v })
  await prisma.order.deleteMany({ where: v })
  await prisma.inventory.deleteMany({ where: v })
  await prisma.product.deleteMany({ where: v })
  await prisma.menuCategory.deleteMany({ where: v })
  await prisma.terminal.deleteMany({ where: v })
  await prisma.fulfillmentArea.deleteMany({ where: v })
  await prisma.venueAreaTicketSettings.deleteMany({ where: v })
  await prisma.staffVenue.deleteMany({ where: v })
  await prisma.permissionSet.deleteMany({ where: v })
  await prisma.activityLog.deleteMany({ where: v })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

type Venta = { sessionId: string; ticketId: string; code: string; orderId: string | null }

/** Una venta de un vale de $60 en la caja; con `armada`, ya convertida en orden (así queda tras tocar «Cobrar»). */
async function venta(armada = true): Promise<Venta> {
  const k = `${sello}-${++n}`
  const quien = { deviceUid: caja, staffId: cajera }
  const vale = await issueAreaTicket(venueId!, {
    idempotencyKey: `issue-${k}`,
    deviceUid: issueDeviceUid,
    staffId: duenio,
    lines: [{ clientLineId: `line-${k}`, productId, quantity: '1' }],
  })
  const sesion = await createAreaTicketCheckout(venueId!, { ...quien, idempotencyKey: `checkout-${k}` })
  await addTicketToCheckout(venueId!, sesion.id, vale.code, { ...quien, idempotencyKey: `claim-${k}` })
  const armado = armada
    ? await materializeAreaTicketCheckout(venueId!, sesion.id, { ...quien, idempotencyKey: `arma-${k}`, source: 'AVOQADO_ANDROID' })
    : null
  return { sessionId: sesion.id, ticketId: vale.id, code: vale.code, orderId: armado?.order.id ?? null }
}

const cancelar = (v: Venta, staffId: string, llave = `cancela-${v.sessionId}`, aparato = caja) =>
  request(pos)
    .post(`/m/venues/${venueId}/area-ticket-checkouts/${v.sessionId}/cancel`)
    .set({ 'x-test-staff': staffId, 'x-test-venue': venueId!, 'x-device-id': aparato, 'idempotency-key': llave })
    .send({})

/** Todo lo que cancelar podría tocar. */
async function foto(v: Venta) {
  const [sesion, vale, orden, reserva, inventario, pagos] = await Promise.all([
    prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: v.sessionId }, select: { status: true, version: true } }),
    prisma.areaTicket.findUniqueOrThrow({ where: { id: v.ticketId }, select: { status: true, checkoutSessionId: true } }),
    v.orderId
      ? prisma.order.findUniqueOrThrow({ where: { id: v.orderId }, select: { status: true, paymentStatus: true, version: true } })
      : null,
    prisma.areaTicketInventoryReservation.findMany({
      where: { areaTicketId: v.ticketId },
      select: { status: true, quantityBaseUnits: true },
    }),
    prisma.inventory.findUniqueOrThrow({ where: { id: inventoryId }, select: { currentStock: true } }),
    v.orderId ? prisma.payment.count({ where: { orderId: v.orderId } }) : 0,
  ])
  return JSON.parse(JSON.stringify({ sesion, vale, orden, reserva, inventario, pagos }))
}

const SUELTA = {
  sesion: expect.objectContaining({ status: 'CANCELLED' }),
  vale: { status: 'ISSUED', checkoutSessionId: null },
  orden: expect.objectContaining({ status: 'CANCELLED', paymentStatus: 'PENDING' }),
}

describe('hz:310453f8:D2 A · quien cobra vales suelta su venta sin dinero', () => {
  it('🔴 la CAJERA de fábrica suelta la venta armada: vale libre, orden cancelada, y el vale se vuelve a escanear', async () => {
    const v = await venta()
    const r = await cancelar(v, cajera)
    expect(r.body).toMatchObject({ success: true, data: { checkout: { status: 'CANCELLED' } } })
    expect(r.status).toBe(200)
    expect(await foto(v)).toMatchObject(SUELTA)
    // Queda a nombre de ella, no de un gerente.
    for (let i = 0; i < 40; i++) {
      if (await prisma.activityLog.count({ where: { venueId, entityId: v.sessionId, action: 'AREA_TICKET_CHECKOUT_CANCELLED' } })) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(
      await prisma.activityLog.findMany({
        where: { venueId, entityId: v.sessionId, action: 'AREA_TICKET_CHECKOUT_CANCELLED' },
        select: { staffId: true },
      }),
    ).toEqual([{ staffId: cajera }])

    const otra = await createAreaTicketCheckout(venueId!, { idempotencyKey: `re-${v.sessionId}`, deviceUid: caja, staffId: cajera })
    const conVale = await addTicketToCheckout(venueId!, otra.id, v.code, {
      idempotencyKey: `reclaim-${v.sessionId}`,
      deviceUid: caja,
      staffId: cajera,
    })
    expect(conVale.tickets.map(t => t.id)).toEqual([v.ticketId])
  })

  it('🔴 la CAJERA de fábrica suelta también la venta que todavía no tiene orden', async () => {
    const v = await venta(false)
    expect((await cancelar(v, cajera)).status).toBe(200)
    expect(await foto(v)).toMatchObject({ sesion: SUELTA.sesion, vale: SUELTA.vale, orden: null })
  })

  it('repetir la misma petición, mandarla con otra llave o dos a la vez deja lo mismo', async () => {
    const v = await venta()
    expect((await Promise.all([cancelar(v, cajera), cancelar(v, cajera)])).map(r => r.status)).toEqual([200, 200])
    const despues = await foto(v)
    expect(despues).toMatchObject(SUELTA)
    expect((await cancelar(v, cajera)).status).toBe(200)
    expect((await cancelar(v, cajera, `otra-llave-${v.sessionId}`)).status).toBe(200)
    expect(await foto(v)).toEqual(despues)
  })

  it('el MESERO de fábrica sigue sin poder: tiene «Cancelar cuentas sin cobrar», pero no cobra vales', async () => {
    const v = await venta()
    const antes = await foto(v)
    const r = await cancelar(v, mesero)
    expect({ status: r.status, falta: r.body.required }).toEqual({ status: 403, falta: 'area-tickets:cancel' })
    expect(await foto(v)).toEqual(antes)
  })

  it('manda lo que eligió el dueño: CAJERO con «Cancelar cuentas sin cobrar» apagada ⇒ 403 (fila heredada y lista exacta)', async () => {
    const v = await venta()
    const antes = await foto(v)
    await prisma.venueRolePermission.create({
      data: { venueId: venueId!, role: 'CASHIER', permissions: [], deniedPermissions: ['orders:cancel-unpaid'], modifiedBy: duenio },
    })
    expect((await cancelar(v, cajera)).status).toBe(403)
    await prisma.venueRolePermission.updateMany({
      where: { venueId, role: 'CASHIER' },
      data: { exactSince: new Date(), exactPermissions: ['area-tickets:checkout', 'orders:read', 'payments:read', 'payments:create'] },
    })
    expect((await cancelar(v, cajera)).status).toBe(403)
    expect(await foto(v)).toEqual(antes)
    await prisma.venueRolePermission.updateMany({
      where: { venueId, role: 'CASHIER' },
      data: { exactPermissions: ['area-tickets:checkout', 'orders:cancel-unpaid'] },
    })
    expect((await cancelar(v, cajera)).status).toBe(200)
  })

  it.each<[string, string[], number]>([
    ['sólo «Cancelar vales» (como hoy)', ['area-tickets:cancel'], 200],
    ['cobrar vales + cancelar cuentas sin cobrar', ['area-tickets:checkout', 'orders:cancel-unpaid'], 200],
    ['sólo cobrar vales', ['area-tickets:checkout'], 403],
    ['sólo cancelar cuentas sin cobrar', ['orders:cancel-unpaid'], 403],
  ])('conjunto de permisos con %s ⇒ %j %d', async (_caso, permisos, esperado) => {
    const v = await venta()
    const quien = await persona(`set-${++n}`, StaffRole.CASHIER, permisos)
    expect((await cancelar(v, quien)).status).toBe(esperado)
    expect((await foto(v)).sesion.status).toBe(esperado === 200 ? 'CANCELLED' : 'MATERIALIZED')
  })

  describe('🔴 con dinero, o con un cobro que pudo pasar, tampoco la CAJERA: 409 y nada cambia', () => {
    const abono = (v: Venta, monto: number) =>
      prisma.payment.create({
        data: {
          venueId: venueId!,
          orderId: v.orderId!,
          amount: monto,
          method: 'CASH',
          status: 'COMPLETED',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: monto,
        },
      })
    const sesion = (v: Venta, status: 'PARTIALLY_PAID' | 'RECONCILIATION_REQUIRED' | 'PAID') =>
      prisma.areaTicketCheckoutSession.update({ where: { id: v.sessionId }, data: { status } })
    const orden = (v: Venta, paymentStatus: 'PARTIAL' | 'PAID') =>
      prisma.order.update({ where: { id: v.orderId! }, data: { paymentStatus } })

    it.each<[string, (v: Venta) => Promise<unknown>]>([
      [
        'cobro empezado',
        v =>
          prepareAreaTicketPayment(venueId!, v.sessionId, {
            idempotencyKey: `p-${v.sessionId}`,
            deviceUid: caja,
            staffId: cajera,
            amount: '60.00',
            method: 'CASH',
          }),
      ],
      ['cobro en duda', v => sesion(v, 'RECONCILIATION_REQUIRED')],
      [
        'abono',
        async v => {
          await abono(v, 20)
          await orden(v, 'PARTIAL')
          await sesion(v, 'PARTIALLY_PAID')
        },
      ],
      [
        'abono registrado por otra puerta (la sesión aún no lo sabe)',
        async v => {
          await abono(v, 20)
          await orden(v, 'PARTIAL')
        },
      ],
      [
        'pagada',
        async v => {
          await abono(v, 60)
          await orden(v, 'PAID')
          await sesion(v, 'PAID')
        },
      ],
    ])('%s', async (_caso, prepara) => {
      const v = await venta()
      await prepara(v)
      const antes = await foto(v)
      const r = await cancelar(v, cajera)
      expect({ status: r.status, code: r.body.error?.code ?? r.body.code }).toEqual({ status: 409, code: 'CHECKOUT_HAS_PAYMENT' })
      expect(await foto(v)).toEqual(antes)
    })
  })

  it('sigue siendo SU caja: desde otra caja no se suelta', async () => {
    const v = await venta()
    const antes = await foto(v)
    expect((await cancelar(v, cajera, undefined, `otra-${sello}`)).status).toBe(403)
    expect(await foto(v)).toEqual(antes)
  })
})
