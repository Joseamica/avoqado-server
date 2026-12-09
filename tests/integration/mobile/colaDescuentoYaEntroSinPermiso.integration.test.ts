/**
 * hz:a3cf9914:D26 — HTTP + checkPermission + PIN de gerente (PermissionOverride) + controlador/escritor + cola `/sync/intents` +
 * PostgreSQL REALES. El recorrido de punta a punta:
 *   MESERO sin «Aplicar descuentos» ni «Cortesías» da un descuento a la cuenta con el PIN del GERENTE → entra → la respuesta se pierde →
 *   la cola reenvía el MISMO toque (sin PIN: ya se gastó) → ACKED, sin un segundo descuento ni otro uso.
 * Y las negativas: si NO entró (otra cuenta, otro descuento, otro negocio, otra firma del manual), la cola lo rechaza por permiso
 * como siempre y no escribe nada.
 * Sólo se sustituyen transportes Socket.IO/wallet y el aviso. El runner crea y destruye SU base.
 */
import cuid = require('cuid')
import { randomUUID } from 'crypto'
import express from 'express'
import type { ErrorRequestHandler } from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { applyManualOrderDiscount, applyOrderDiscount, createOrder } from '@/controllers/mobile/order.mobile.controller'
import { syncIntents } from '@/controllers/mobile/sync.mobile.controller'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { checkAprobacionDelDescuento, checkCortesiaEnDescuento, checkDescuentoDeMesa } from '@/middlewares/cortesiaPidePermiso.middleware'
import { validateRequest } from '@/middlewares/validation'
import { manualOrderDiscountSchema } from '@/schemas/mobile/manualOrderDiscount.mobile.schema'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))

const target = new URL(process.env.TEST_DATABASE_URL ?? '')
const actual = new URL(process.env.DATABASE_URL ?? '')
if (
  process.env.USE_RENDER_DB === 'true' ||
  !['localhost', '127.0.0.1'].includes(target.hostname) ||
  !/^\/avoqado_[a-z0-9]+_test_/.test(target.pathname) ||
  target.hostname !== actual.hostname ||
  target.port !== actual.port ||
  target.pathname !== actual.pathname
) {
  throw new Error('D26 exige la MISMA base desechable local en TEST_DATABASE_URL y DATABASE_URL; nunca av-db-25 ni una QA existente.')
}

type Persona = { staffId: string; venueId: string; role: 'WAITER' | 'MANAGER' | 'CASHIER' }
const suffix = cuid()
let organizationId: string
let venueId: string
let mesero: Persona
let gerente: Persona
let gerenteVenueId: string
let meseroDeOtroNegocio: Persona
let productId: string
let cortesiaId: string // cortesía del catálogo sin tope (deja constancia, no fila)
let diezPesosId: string // fijo de $10 (deja fila)

async function persona(venue: string, role: Persona['role'], permissions: string[]) {
  const staffId = (
    await prisma.staff.create({ data: { email: `${cuid()}@d26.test`, firstName: role, lastName: 'Sintético', active: true } })
  ).id
  const set = await prisma.permissionSet.create({ data: { venueId: venue, name: `D26 ${role} ${cuid()}`, permissions } })
  const sv = await prisma.staffVenue.create({ data: { venueId: venue, staffId, role, active: true, permissionSetId: set.id } })
  return { p: { staffId, venueId: venue, role } as Persona, staffVenueId: sv.id }
}

beforeAll(async () => {
  const [db] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  expect(db.name).toBe(decodeURIComponent(target.pathname.slice(1)))
  organizationId = (await prisma.organization.create({ data: { name: `D26 ${suffix}`, email: `${suffix}@org.test`, phone: '5555555555' } }))
    .id
  venueId = (
    await prisma.venue.create({ data: { organizationId, name: `D26 ${suffix}`, slug: suffix, type: 'RESTAURANT', seatCapExempt: true } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
  // El mesero toma la orden, pero no aplica descuentos ni da cortesías (rol recortado por el dueño).
  mesero = (await persona(venueId, 'WAITER', ['orders:create', 'orders:update'])).p
  const g = await persona(venueId, 'MANAGER', ['orders:create', 'orders:update', 'discounts:apply', 'orders:comp', 'tpv-orders:discount'])
  gerente = g.p
  gerenteVenueId = g.staffVenueId
  const otroVenue = (
    await prisma.venue.create({
      data: { organizationId, name: `D26 otro ${suffix}`, slug: `${suffix}-otro`, type: 'RESTAURANT', seatCapExempt: true },
    })
  ).id
  meseroDeOtroNegocio = (await persona(otroVenue, 'WAITER', ['orders:create', 'orders:update'])).p
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Comida sintética', slug: suffix } })
  productId = (
    await prisma.product.create({
      data: { venueId, categoryId: category.id, sku: cuid(), name: 'Platillo D26', type: 'REGULAR', price: new Prisma.Decimal(100) },
    })
  ).id
  cortesiaId = (
    await prisma.discount.create({ data: { venueId, name: 'Cortesía D26', type: 'COMP', value: new Prisma.Decimal(100), scope: 'ORDER' } })
  ).id
  diezPesosId = (
    await prisma.discount.create({
      data: { venueId, name: '$10 D26', type: 'FIXED_AMOUNT', value: new Prisma.Decimal(10), scope: 'ORDER' },
    })
  ).id
  for (const id of [organizationId, venueId, otroVenue, productId, cortesiaId, diezPesosId]) expect(id).toMatch(/^c[a-z0-9]{24}$/)
})

// No deleteMany: todos los registros pertenecen a la base que el runner destruye en finally.
afterAll(async () => {
  await prisma.$disconnect()
})

function sesion(p: Persona): express.RequestHandler {
  return (req, _res, next) => {
    req.authContext = { userId: p.staffId, orgId: organizationId, venueId: p.venueId, role: p.role }
    next()
  }
}

/** Las rutas reales con sus mismos candados (sin el token JWT ni el candado de plan, que no deciden nada aquí). */
function api(p: Persona) {
  const app = express()
  app.use(express.json())
  app.post('/mobile/venues/:venueId/orders', sesion(p), checkPermission('orders:create'), createOrder)
  app.post(
    '/mobile/venues/:venueId/orders/:orderId/discounts',
    sesion(p),
    checkPermission('orders:update'),
    checkCortesiaEnDescuento,
    checkAprobacionDelDescuento,
    checkDescuentoDeMesa,
    applyOrderDiscount,
  )
  app.post(
    '/mobile/venues/:venueId/orders/:orderId/discounts/manual',
    sesion(p),
    validateRequest(manualOrderDiscountSchema),
    checkPermission('discounts:apply'),
    applyManualOrderDiscount,
  )
  app.post('/mobile/venues/:venueId/sync/intents', sesion(p), syncIntents)
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.statusCode ?? 500).json({ message: error.message })
  }
  app.use(errors)
  return app
}

async function token(permission: string) {
  const value = cuid()
  await prisma.permissionOverride.create({
    data: { venueId, token: value, permission, authorizedById: gerenteVenueId, expiresAt: new Date(Date.now() + 60_000) },
  })
  return value
}

async function cuentaAbierta(): Promise<string> {
  const r = await request(api(gerente))
    .post(`/mobile/venues/${venueId}/orders`)
    .send({
      staffId: gerente.staffId,
      externalId: cuid(),
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId, quantity: 1, externalId: cuid() }],
    })
  expect(r.status).toBe(201)
  return r.body.order.id
}

/** El mesero da el descuento en línea con el PIN del gerente: entra (la respuesta «se pierde»: no se usa). */
async function conPinDelGerente(orderId: string, discountId: string, permiso: string) {
  const r = await request(api(mesero))
    .post(`/mobile/venues/${venueId}/orders/${orderId}/discounts`)
    .set('x-permission-override', await token(permiso))
    .send({ discountId })
  expect(r.status).toBe(200)
}

/** La cola reenvía el toque: mismo intent que arma la app, con la persona que lo encoló. */
async function reenviar(p: Persona, payload: Record<string, unknown>) {
  const id = randomUUID()
  const r = await request(api(p))
    .post(`/mobile/venues/${p.venueId}/sync/intents`)
    .send({ deviceId: `d26-${cuid()}`, intents: [{ id, type: 'APPLY_DISCOUNT', staffId: p.staffId, payload }] })
  expect(r.status).toBe(200)
  return r.body.data[0]
}

async function foto(orderId: string) {
  const order = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  const [filas, usos] = await Promise.all([
    prisma.orderDiscount.count({ where: { orderId } }),
    prisma.discount.findMany({ where: { id: { in: [cortesiaId, diezPesosId] } }, select: { id: true, currentUses: true } }),
  ])
  return {
    filas,
    usos: Object.fromEntries(usos.map(u => [u.id, u.currentUses])),
    totales: [Number(order.subtotal), Number(order.discountAmount), Number(order.total)],
    version: order.version,
  }
}

describe('D26 · la cola lee «ya entró» antes de pedir el permiso otra vez', () => {
  it('🔴 cortesía sin tope con el PIN del gerente, respuesta perdida → el reenvío del mesero sale ACKED y no regala otra vez', async () => {
    const orderId = await cuentaAbierta()
    await conPinDelGerente(orderId, cortesiaId, 'orders:comp')
    const antes = await foto(orderId)
    // La cortesía sin tope regala los platillos (D13): la cuenta queda en $0.
    expect(antes.totales[2]).toBe(0)

    const ack = await reenviar(mesero, { orderId, discountId: cortesiaId })

    expect(ack).toEqual({ id: expect.any(String), status: 'ACKED', result: { orderId, version: antes.version } })
    expect(await foto(orderId)).toEqual(antes)
    const fila = await prisma.posSyncIntent.findUniqueOrThrow({ where: { venueId_idempotencyKey: { venueId, idempotencyKey: ack.id } } })
    expect([fila.status, fila.errorCode]).toEqual(['ACKED', null])
  })

  it('🔴 fijo de $10 con el PIN del gerente, respuesta perdida → ACKED, una sola fila y un solo uso', async () => {
    const orderId = await cuentaAbierta()
    await conPinDelGerente(orderId, diezPesosId, 'discounts:apply')
    const antes = await foto(orderId)
    expect([antes.filas, antes.totales]).toEqual([1, [100, 10, 90]])

    expect(await reenviar(mesero, { orderId, discountId: diezPesosId })).toMatchObject({ status: 'ACKED', result: { orderId } })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('🔴 manual con su llave aplicado con el PIN → el reenvío con la MISMA llave sale ACKED; con otro monto, rechazado', async () => {
    const orderId = await cuentaAbierta()
    const llave = randomUUID()
    const enLinea = await request(api(mesero))
      .post(`/mobile/venues/${venueId}/orders/${orderId}/discounts/manual`)
      .set('x-permission-override', await token('discounts:apply'))
      .send({ type: 'FIXED_AMOUNT', value: 10, llave })
    expect(enLinea.status).toBe(200)
    const antes = await foto(orderId)
    expect(antes.totales).toEqual([100, 10, 90])

    expect(await reenviar(mesero, { orderId, manual: { type: 'FIXED_AMOUNT', value: 10, llave } })).toMatchObject({ status: 'ACKED' })
    expect(await reenviar(mesero, { orderId, manual: { type: 'FIXED_AMOUNT', value: 20, llave } })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('sin constancia (no entró) → REJECTED PERMISSION_DENIED como hoy, nada escrito', async () => {
    const orderId = await cuentaAbierta()
    const antes = await foto(orderId)
    expect(await reenviar(mesero, { orderId, discountId: cortesiaId })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('la constancia de OTRA cuenta no cuenta → REJECTED', async () => {
    const conCortesia = await cuentaAbierta()
    await conPinDelGerente(conCortesia, cortesiaId, 'orders:comp')
    const otra = await cuentaAbierta()
    const antes = await foto(otra)
    expect(await reenviar(mesero, { orderId: otra, discountId: cortesiaId })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await foto(otra)).toEqual(antes)
  })

  it('OTRO descuento en la cuenta que sí tiene constancia → REJECTED', async () => {
    const orderId = await cuentaAbierta()
    await conPinDelGerente(orderId, cortesiaId, 'orders:comp')
    const antes = await foto(orderId)
    expect(await reenviar(mesero, { orderId, discountId: diezPesosId })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('no se filtra a otro negocio: la misma cuenta y descuento pedidos desde otro negocio → REJECTED', async () => {
    const orderId = await cuentaAbierta()
    await conPinDelGerente(orderId, cortesiaId, 'orders:comp')
    const antes = await foto(orderId)
    expect(await reenviar(meseroDeOtroNegocio, { orderId, discountId: cortesiaId })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await foto(orderId)).toEqual(antes)
  })
  it('Codex r1 #2: la cortesía ya dada pero con una ronda NUEVA cobrada → REJECTED (el reenvío pudo ser otro toque que no entró)', async () => {
    const orderId = await cuentaAbierta()
    await conPinDelGerente(orderId, cortesiaId, 'orders:comp')
    // Otra caja agrega una ronda después de la cortesía (sigue cobrada).
    const producto = await prisma.product.findUniqueOrThrow({ where: { id: productId } })
    await prisma.orderItem.create({
      data: { orderId, productId, productName: producto.name, quantity: 1, unitPrice: 100, total: 100, taxAmount: 0 },
    })
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: { increment: 100 }, total: { increment: 100 } } })
    const antes = await foto(orderId)
    expect(await reenviar(mesero, { orderId, discountId: cortesiaId })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('Codex r1 #3: la constancia VENCIDA del manual no se borra al preguntar sin permiso', async () => {
    const orderId = await cuentaAbierta()
    const llave = randomUUID()
    const enLinea = await request(api(mesero))
      .post(`/mobile/venues/${venueId}/orders/${orderId}/discounts/manual`)
      .set('x-permission-override', await token('discounts:apply'))
      .send({ type: 'FIXED_AMOUNT', value: 10, llave })
    expect(enLinea.status).toBe(200)
    const where = { actorStaffId: 'pos-mesas', idempotencyKey: llave }
    await prisma.idempotencyRequest.updateMany({ where, data: { expiresAt: new Date(Date.now() - 1000) } })
    expect(await reenviar(mesero, { orderId, manual: { type: 'FIXED_AMOUNT', value: 10, llave } })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
    expect(await prisma.idempotencyRequest.count({ where })).toBe(1)
  })

  it('Codex r1 #1: quien ya no trabaja en la sucursal no recibe ACKED aunque el descuento haya entrado', async () => {
    const otro = await persona(venueId, 'WAITER', ['orders:create', 'orders:update'])
    const orderId = await cuentaAbierta()
    await conPinDelGerente(orderId, diezPesosId, 'discounts:apply')
    await prisma.staffVenue.updateMany({ where: { staffId: otro.p.staffId, venueId }, data: { active: false } })
    expect(await reenviar(otro.p, { orderId, discountId: diezPesosId })).toMatchObject({
      status: 'REJECTED',
      errorCode: 'PERMISSION_DENIED',
    })
  })
  it('Codex r2 #2: la CAJERA sin permisos de órdenes, con el manual aplicado con PIN → su reenvío sale ACKED', async () => {
    const cajera = (await persona(venueId, 'CASHIER', ['tables:read'])).p
    const orderId = await cuentaAbierta()
    const llave = randomUUID()
    const enLinea = await request(api(cajera))
      .post(`/mobile/venues/${venueId}/orders/${orderId}/discounts/manual`)
      .set('x-permission-override', await token('discounts:apply'))
      .send({ type: 'FIXED_AMOUNT', value: 10, llave })
    expect(enLinea.status).toBe(200)
    const antes = await foto(orderId)

    expect(await reenviar(cajera, { orderId, manual: { type: 'FIXED_AMOUNT', value: 10, llave } })).toMatchObject({ status: 'ACKED' })
    expect(await foto(orderId)).toEqual(antes)
  })
})
