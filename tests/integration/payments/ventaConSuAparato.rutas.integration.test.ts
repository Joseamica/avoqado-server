/**
 * hz:6ee38407:D1 (Codex código r2 #3): por la RUTA real (app + token firmado + Postgres real), sin poner el aparato a mano.
 * - POS: `POST /mobile/venues/:id/exchanges` con `X-Device-ID` → la venta nueva del cambio y sus cobros quedan con ese aparato.
 * - Panel web: `POST /dashboard/venues/:id/payments/manual`, aun con `X-Device-ID` en la petición → el cobro y su venta quedan vacíos.
 */
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { ensureExchangeCreditTender } from '@/services/exchanges/exchangeCreditTender'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn(async () => undefined) }))
jest.setTimeout(60000)

let s: Awaited<ReturnType<typeof seedClothingSale>>
let duenoId: string
let server: Server

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  s = await seedClothingSale({ paid: 350 })
  await ensureExchangeCreditTender(prisma, s.venueId)
  await prisma.venue.update({ where: { id: s.venueId }, data: { seatCapExempt: true } })
  const dueno = await prisma.staff.create({
    data: {
      email: `dueno-${s.venueId}@example.test`,
      firstName: 'Dueño',
      lastName: 'Aparato',
      organizations: { create: { organizationId: s.organizationId, role: 'OWNER', isPrimary: true, isActive: true } },
      venues: { create: { venueId: s.venueId, role: 'OWNER', active: true } },
    },
  })
  duenoId = dueno.id
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  await new Promise<void>(listo => server.close(() => listo()))
  if (duenoId) {
    await prisma.staffVenue.deleteMany({ where: { staffId: duenoId } })
    await prisma.staffOrganization.deleteMany({ where: { staffId: duenoId } })
  }
  if (s) await s.cleanup()
  if (duenoId) await prisma.staff.deleteMany({ where: { id: duenoId } })
})

const token = (extra: Record<string, unknown>) =>
  jwt.sign({ sub: duenoId, orgId: s.organizationId, venueId: s.venueId, role: 'OWNER', ...extra }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
// El cambio lo hace la persona de la sesión: la cajera que hizo la venta del armado.
const tokenDeLaCajera = () =>
  jwt.sign({ sub: s.staffId, orgId: s.organizationId, venueId: s.venueId, role: 'CASHIER', origen: 'POS' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })

it('POS · un cambio con diferencia en efectivo por la ruta deja la venta nueva y sus cobros con el aparato de la petición', async () => {
  await prisma.product.update({ where: { id: s.products[3].id }, data: { price: new Prisma.Decimal(450) } })
  const body = s.body({
    taken: [{ productId: s.products[3].id, quantity: 1 }],
    settlement: { kind: 'COLLECT', method: 'CASH', expectedDifferenceCents: 10000, cashDrawerSessionId: s.drawer.id },
  })
  const res = await request(server)
    .post(`/api/v1/mobile/venues/${s.venueId}/exchanges`)
    .set('Authorization', `Bearer ${tokenDeLaCajera()}`)
    .set('X-Device-ID', 'pos-caja-9')
    .send(body)
  expect([res.status, res.body?.error ?? res.body?.message]).toEqual([201, undefined])
  const newOrderId = res.body.data.exchange.newOrderId as string
  const venta = await prisma.order.findUniqueOrThrow({ where: { id: newOrderId }, select: { createdByDeviceUid: true } })
  const cobros = await prisma.payment.findMany({ where: { orderId: newOrderId }, select: { createdByDeviceUid: true }, take: 20 })
  expect(venta.createdByDeviceUid).toBe('pos-caja-9')
  expect(cobros.length).toBeGreaterThan(0)
  expect(new Set(cobros.map(c => c.createdByDeviceUid))).toEqual(new Set(['pos-caja-9']))
  // Codex código r3 #2: la misma petición escribe la devolución en la venta ORIGINAL; también lleva el aparato.
  const devoluciones = res.body.data.exchange.refundPaymentIds as string[]
  expect(devoluciones.length).toBeGreaterThan(0)
  const filas = await prisma.payment.findMany({ where: { id: { in: devoluciones } }, select: { orderId: true, createdByDeviceUid: true } })
  expect(filas).toHaveLength(devoluciones.length)
  expect(filas.every(f => f.orderId !== newOrderId && f.createdByDeviceUid === 'pos-caja-9')).toBe(true)
})

it('Panel web · un cobro manual queda sin aparato aunque la petición traiga X-Device-ID', async () => {
  const res = await request(server)
    .post(`/api/v1/dashboard/venues/${s.venueId}/payments/manual`)
    .set('Authorization', `Bearer ${token({})}`)
    .set('X-Device-ID', 'pos-caja-9')
    .send({ amount: '50.00', tipAmount: '0', method: 'CASH', source: 'POS' })
  expect([200, 201]).toContain(res.status)
  const id = (res.body.data?.id ?? res.body.id) as string
  const cobro = await prisma.payment.findUniqueOrThrow({ where: { id }, select: { createdByDeviceUid: true, orderId: true } })
  expect(cobro.createdByDeviceUid).toBeNull()
  if (cobro.orderId) {
    const venta = await prisma.order.findUniqueOrThrow({ where: { id: cobro.orderId }, select: { createdByDeviceUid: true } })
    expect(venta.createdByDeviceUid).toBeNull()
  }
})
