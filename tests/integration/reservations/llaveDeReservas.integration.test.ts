/**
 * hz:ea4f509b:D6 (dirección B, 7-dic), contra Postgres REAL y por la RUTA real (app + token firmado).
 *
 * Las reservas sólo se cambian con internet (como Square). Si la respuesta se pierde, RECEPCIÓN no sabe si quedó y el POS
 * no reenvía solo: si ella vuelve a tocar lo mismo, va con la MISMA `Idempotency-Key` y el mismo cuerpo, y el SERVIDOR
 * devuelve la respuesta del primer intento (dirección B simplificada de la coordinadora, 7-dic). La llave de «Llegó» no guarda
 * la respuesta: vive en la reserva, y la repetición contesta lo que hoy es cierto de esa llegada (hz:nube0000:na59c6c6).
 * - Misma llave y mismo cuerpo ⇒ la misma respuesta, un solo efecto (una llegada, una cuenta, un folio).
 * - Misma llave con otro cuerpo ⇒ 409 en español, sin cambiar nada.
 * - «Llegó» dice `outcome`: `applied` (esta llamada la registró; el POS imprime la comanda) o `already` (ya estaba). La
 *   repetición de la misma llave devuelve `applied` (la primera respuesta se perdió y nadie imprimió). Una llegada que ya
 *   estaba nunca reabre una cuenta cancelada.
 * - Sin llave, como siempre (apps viejas y panel).
 */
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))
// El plan (Reservas) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))
jest.setTimeout(60000)

import app from '@/app'
import prisma from '@/utils/prismaClient'

const RUN = `${Date.now()}-${process.pid}`
let server: Server
let orgId: string
let venueId: string
let staffId: string
let productId: string
let paso = 0

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  orgId = (
    await prisma.organization.create({ data: { name: `D6 llave ${RUN}`, email: `d6-llave-${RUN}@example.test`, phone: '5550000000' } })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `D6 llave ${RUN}`,
        slug: `d6-llave-${RUN}`,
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
  await prisma.reservationSettings.create({
    data: { venueId, minNoticeMin: 0, maxAdvanceDays: 365, capacityMode: 'pacing', googleCalendarPushEnabled: false },
  })
  staffId = (
    await prisma.staff.create({
      data: {
        email: `recepcion-${RUN}@example.test`,
        firstName: 'Recepción',
        lastName: 'D6',
        organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'OWNER', active: true } },
      },
    })
  ).id
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })
  productId = (
    await prisma.product.create({
      data: {
        venueId,
        categoryId: category.id,
        sku: `D6-${RUN}`,
        name: 'Corte',
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
        price: new Prisma.Decimal(300),
        tags: [],
        allergens: [],
      },
    })
  ).id
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  if (orgId) await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
  if (venueId) {
    await step(() => prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } }))
    await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await step(() => prisma.order.deleteMany({ where: { venueId } }))
    await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await step(() => prisma.product.deleteMany({ where: { venueId } }))
    await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await step(() => prisma.reservationSettings.deleteMany({ where: { venueId } }))
    await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  }
  if (staffId) {
    await step(() => prisma.staffOrganization.deleteMany({ where: { staffId } }))
    await step(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  }
  if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

const token = () =>
  jwt.sign({ sub: staffId, orgId, venueId, role: 'OWNER', origen: 'POS' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
const base = () => `/api/v1/dashboard/venues/${venueId}/reservations`
function llamar(metodo: 'post' | 'put' | 'delete', ruta: string, cuerpo: object | undefined, llave?: string) {
  const agente = request(server) as any
  let req = agente[metodo](`${base()}${ruta}`).set('Authorization', `Bearer ${token()}`).set('X-Device-Platform', 'android')
  if (llave) req = req.set('Idempotency-Key', llave)
  return cuerpo === undefined ? req.send() : req.send(cuerpo)
}

/** Una ventana libre (cada prueba la suya), 2 días adelante. */
function ventana() {
  paso += 1
  const startsAt = new Date(Date.now() + (48 * 60 + paso * 120) * 60_000)
  startsAt.setUTCSeconds(0, 0)
  return { startsAt, endsAt: new Date(startsAt.getTime() + 60 * 60_000) }
}

async function reserva(status: 'PENDING' | 'CONFIRMED' = 'CONFIRMED') {
  const { startsAt, endsAt } = ventana()
  return prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `D6-${RUN}-${paso}`,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 60,
      status,
      productId,
      guestName: 'Ana',
      statusLog: [{ status, at: new Date().toISOString(), by: null }],
    },
  })
}

const llegadas = (id: string) => prisma.activityLog.count({ where: { venueId, entityId: id, action: 'RESERVATION_CHECKED_IN' } })
const cuentas = (id: string) => prisma.order.count({ where: { venueId, reservationId: id } })

describe('D6 · B — «Llegó» con llave', () => {
  it('🔴 misma llave dos veces (la respuesta se perdió): otra vez «applied» con la misma cuenta, una sola llegada', async () => {
    const r = await reserva()
    const llave = randomUUID()
    const a = await llamar('post', `/${r.id}/check-in`, undefined, llave)
    const b = await llamar('post', `/${r.id}/check-in`, undefined, llave)
    expect([a.status, b.status]).toEqual([200, 200])
    expect(a.body.outcome).toBe('applied')
    expect(b.body).toEqual({ ...a.body, orderCreated: false })
    expect(a.body.orderId).toBeTruthy()
    expect(await llegadas(r.id)).toBe(1)
    expect(await cuentas(r.id)).toBe(1)
  })

  it('🔴 dos a la vez con la misma llave (reintento mientras el primero sigue): una sola llegada', async () => {
    const r = await reserva()
    const llave = randomUUID()
    const [a, b] = await Promise.all([
      llamar('post', `/${r.id}/check-in`, undefined, llave),
      llamar('post', `/${r.id}/check-in`, undefined, llave),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect([a.body.outcome, b.body.outcome]).toEqual(['applied', 'applied'])
    expect(a.body.orderId).toBeTruthy()
    expect(b.body.orderId).toBe(a.body.orderId)
    expect(await llegadas(r.id)).toBe(1)
    expect(await cuentas(r.id)).toBe(1)
  })

  it('🔴 cinco tablets a la vez (cinco llaves): exactamente UNA recibe «applied» (una sola comanda), las demás «already»', async () => {
    const r = await reserva()
    const todas = await Promise.all(Array.from({ length: 5 }, () => llamar('post', `/${r.id}/check-in`, undefined, randomUUID())))
    expect(todas.map(x => x.status)).toEqual([200, 200, 200, 200, 200])
    expect(todas.map(x => x.body.outcome).sort()).toEqual(['already', 'already', 'already', 'already', 'applied'])
    expect(await llegadas(r.id)).toBe(1)
    expect(await cuentas(r.id)).toBe(1)
  })

  it('otra tablet (otra llave) sobre una llegada ya registrada: «already», la misma cuenta viva', async () => {
    const r = await reserva()
    const a = await llamar('post', `/${r.id}/check-in`, undefined, randomUUID())
    const b = await llamar('post', `/${r.id}/check-in`, undefined, randomUUID())
    expect(b.status).toBe(200)
    expect(b.body.outcome).toBe('already')
    expect(b.body.orderId).toBe(a.body.orderId)
    expect(await llegadas(r.id)).toBe(1)
    expect(await cuentas(r.id)).toBe(1)
  })

  it('🔴 ya registrada y su cuenta cancelada: un «Llegó» nuevo NO abre otra cuenta («already», sin orden)', async () => {
    const r = await reserva()
    const a = await llamar('post', `/${r.id}/check-in`, undefined, randomUUID())
    await prisma.order.update({ where: { id: a.body.orderId }, data: { status: 'CANCELLED' } })
    const b = await llamar('post', `/${r.id}/check-in`, undefined, randomUUID())
    expect(b.status).toBe(200)
    expect(b.body).toMatchObject({ outcome: 'already', orderId: null, orderCreated: false })
    expect(await cuentas(r.id)).toBe(1)
  })
})

describe('hz:nube0000:na59c6c6 — «Llegó», «Deshacer llegada» y el mismo toque otra vez', () => {
  it('🔴 repetir el toque de una llegada ya deshecha no la marca otra vez: 409 con su texto; uno nuevo sí', async () => {
    const r = await reserva()
    const llave = randomUUID()
    expect((await llamar('post', `/${r.id}/check-in`, undefined, llave)).body.outcome).toBe('applied')
    expect((await llamar('post', `/${r.id}/check-in/undo`, {})).body.outcome).toBe('UNDONE')

    const repetido = await llamar('post', `/${r.id}/check-in`, undefined, llave)
    expect(repetido.status).toBe(409)
    expect(repetido.body).toMatchObject({
      message: 'Esa llegada ya se deshizo. Si ya llegó, márcala otra vez.',
      code: 'CHECK_IN_ALREADY_UNDONE',
    })
    expect(await llegadas(r.id)).toBe(1)
    expect((await llamar('post', `/${r.id}/check-in`, undefined, randomUUID())).body).toMatchObject({
      outcome: 'applied',
      orderCreated: true,
    })
  })
})

describe('D6 · B — las demás escrituras con llave', () => {
  it('🔴 confirmar dos veces con la misma llave: 200 las dos (sin llave, la segunda se rechaza)', async () => {
    const r = await reserva('PENDING')
    const llave = randomUUID()
    const a = await llamar('post', `/${r.id}/confirm`, undefined, llave)
    const b = await llamar('post', `/${r.id}/confirm`, undefined, llave)
    expect([a.status, b.status]).toEqual([200, 200])
    expect(b.body).toEqual(a.body)
    expect((await llamar('post', `/${r.id}/confirm`, undefined)).status).toBeGreaterThanOrEqual(400)
  })

  it('🔴 cancelar: misma llave y mismo motivo ⇒ la misma respuesta; misma llave con otro motivo ⇒ 409 en español', async () => {
    const r = await reserva()
    const llave = randomUUID()
    const a = await llamar('delete', `/${r.id}`, { reason: 'Se enfermó' }, llave)
    const b = await llamar('delete', `/${r.id}`, { reason: 'Se enfermó' }, llave)
    expect([a.status, b.status]).toEqual([200, 200])
    expect(b.body).toEqual(a.body)
    const c = await llamar('delete', `/${r.id}`, { reason: 'Otro' }, llave)
    expect(c.status).toBe(409)
    expect(c.body.message).toBe('La llave de idempotencia se usó previamente con un cuerpo diferente.')
  })

  it('🔴 crear dos veces con la misma llave (el mismo formulario): un solo folio', async () => {
    const antes = await prisma.reservation.count({ where: { venueId } })
    const { startsAt, endsAt } = ventana()
    const cuerpo = { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), duration: 60, productId, guestName: 'Luis' }
    const llave = randomUUID()
    const a = await llamar('post', '', cuerpo, llave)
    const b = await llamar('post', '', cuerpo, llave)
    expect([a.status, b.status]).toEqual([201, 201])
    expect(b.body.id).toBe(a.body.id)
    expect(b.body.confirmationCode).toBe(a.body.confirmationCode)
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(antes + 1)
  })

  it('sin llave, como siempre: dos «Crear» crean dos (las apps viejas no cambian)', async () => {
    const antes = await prisma.reservation.count({ where: { venueId } })
    const { startsAt, endsAt } = ventana()
    const cuerpo = {
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      duration: 60,
      productId,
      guestName: 'Eva',
      allowOverCapacity: true,
    }
    expect((await llamar('post', '', cuerpo)).status).toBe(201)
    expect((await llamar('post', '', cuerpo)).status).toBe(201)
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(antes + 2)
  })
})
