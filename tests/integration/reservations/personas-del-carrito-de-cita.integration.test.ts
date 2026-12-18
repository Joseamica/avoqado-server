/**
 * 🔴 DINERO (REAL DB) — hz:539f3754:D1: el carrito de una cita cobra las personas que dice HOY su reserva.
 *
 * Antes: CAJERA «Inscribir y cobrar» 1 persona → RECEPCIÓN cambia la reserva a 2 → CAJERA cobra → la venta nace con 1 lugar y la
 * reserva dice 2: se cobró de menos. Ahora el POS manda con cuántas personas armó el carrito (`personasDeLaCita`); si la reserva
 * cambió y el carrito no se ajustó, la revisión y el alta dicen lo mismo (`RESERVATION_PARTY_SIZE_CHANGED`). Sin red la venta
 * entra (el dinero ya se recibió) y abre UN caso de dinero. Lo que protege: ningún aviso falso (cantidad bajada a propósito, carrito
 * ya ajustado, app vieja sin el dato).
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
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { createOrderWithItems } from '@/services/mobile/order.mobile.service'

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

describe('hz:539f3754:D1 — el carrito de una cita cobra las personas de hoy (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let cajeraId: string
  let mironId: string
  let yogaId: string
  let clases: string[]
  let k = 0

  const reserva = async (partySize = 1, extra: Record<string, unknown> = {}) => {
    const clase = await prisma.classSession.findUniqueOrThrow({ where: { id: clases[0] } })
    return prisma.reservation.create({
      data: {
        venueId: venueId!,
        confirmationCode: `ITEST-PER-${RUN}-${++k}`,
        startsAt: clase.startsAt,
        endsAt: clase.endsAt,
        blockedEndsAt: clase.endsAt,
        duration: 60,
        status: 'CONFIRMED',
        productId: yogaId,
        classSessionId: clase.id,
        partySize,
        guestName: 'Ana',
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
    })
  }
  /** RECEPCIÓN cambia las personas de la reserva con el carrito ya armado. */
  const cambiarPersonas = (id: string, partySize: number) => prisma.reservation.update({ where: { id }, data: { partySize } })

  const revisar = (reservationId: string, carrito?: { personas: number; lugares: number }) =>
    request(app)
      .get(`/api/v1/mobile/venues/${venueId}/orders/reservation-check/${reservationId}`)
      .query(carrito ?? {})
      .set('x-test-actor', cajeraId)

  const vender = (
    reservationId: string,
    o: { personas?: number; lugares?: number; cola?: boolean; payLater?: boolean; externalId?: string } = {},
  ) =>
    createOrderWithItems(venueId!, {
      staffId: cajeraId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId: yogaId, quantity: o.lugares ?? 1 }],
      externalId: o.externalId ?? randomUUID(),
      reservationId,
      ...(o.personas != null ? { personasDeLaCita: o.personas } : {}),
      ...(o.cola ? { isOfflineReplay: true } : {}),
      ...(o.payLater ? { payLater: true } : {}),
    } as any)

  const casos = (reservationId: string) =>
    prisma.moneyAnomaly.findMany({ where: { venueId, reservationId, category: 'MONEY_ON_APPOINTMENT_PARTY_SIZE_CHANGED' } })

  const TEXTO = 'La reserva de Ana ahora es de 2 personas y el carrito trae 1. Ajusta el carrito y vuelve a cobrar.'

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: 'ITEST PER Org', email: `itest-per-${RUN}@test.com`, phone: '5550000000' } }))
      .id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST PER Venue',
          slug: `itest-per-${RUN}`,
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
            email: `${nombre}-per-${RUN}@test.com`,
            firstName: nombre,
            lastName: 'ITEST',
            venues: { create: { venueId: venueId!, role, active: true } },
          },
        })
      ).id
    cajeraId = await personal('Cajera', 'CASHIER')
    mironId = await personal('Miron', 'VIEWER')
    const category = await prisma.menuCategory.create({ data: { venueId: venueId!, name: 'Clases', slug: `clases-per-${RUN}` } })
    yogaId = (
      await prisma.product.create({
        data: {
          venueId: venueId!,
          sku: `PER-${RUN}`,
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

  it('🔴 la reserva pasó de 1 a 2 y el carrito trae 1: la revisión y la venta dicen lo mismo, y la venta no nace', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)

    const res = await revisar(r.id, { personas: 1, lugares: 1 })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, chargeable: false, code: 'RESERVATION_PARTY_SIZE_CHANGED', message: TEXTO })

    const rechazo: any = await vender(r.id, { personas: 1 }).catch(e => e)
    expect({ status: rechazo.statusCode, code: rechazo.code, message: rechazo.message }).toEqual({
      status: 409,
      code: 'RESERVATION_PARTY_SIZE_CHANGED',
      message: TEXTO,
    })
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(0)
    expect(await casos(r.id)).toHaveLength(0)
  })

  it('🔴 con el carrito ya ajustado a 2 se cobra sin aviso', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    expect((await revisar(r.id, { personas: 1, lugares: 2 })).body).toEqual({ success: true, chargeable: true })
    await expect(vender(r.id, { personas: 1, lugares: 2 })).resolves.toMatchObject({ id: expect.any(String) })
  })

  it('🔴 la CAJERA bajó la cantidad a propósito y la reserva NO cambió: no hay aviso', async () => {
    const r = await reserva(2)
    expect((await revisar(r.id, { personas: 2, lugares: 1 })).body).toEqual({ success: true, chargeable: true })
    await expect(vender(r.id, { personas: 2, lugares: 1 })).resolves.toMatchObject({ id: expect.any(String) })
  })

  it('sin el dato (app vieja o carrito guardado antes) no se revisa nada, como hoy', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    expect((await revisar(r.id)).body).toEqual({ success: true, chargeable: true })
    await expect(vender(r.id)).resolves.toMatchObject({ id: expect.any(String) })
  })

  it('«Pagar después» en línea también se rechaza: la cuenta nacería corta', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const rechazo: any = await vender(r.id, { personas: 1, payLater: true }).catch(e => e)
    expect(rechazo.code).toBe('RESERVATION_PARTY_SIZE_CHANGED')
  })

  it('🔴 sin red: la venta ENTRA (el dinero ya se recibió) y abre UN caso de dinero, también si la cola la repite', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const externalId = randomUUID()

    const venta = await vender(r.id, { personas: 1, cola: true, externalId })
    expect(venta).toMatchObject({ id: expect.any(String) })
    await vender(r.id, { personas: 1, cola: true, externalId })

    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(1)
    const [caso, ...otros] = await casos(r.id)
    expect(otros).toHaveLength(0)
    expect(caso).toMatchObject({ stripeEventId: `cita-personas:${venueId}:${externalId}` })
    expect(caso.expectedState).toMatchObject({ motivo: TEXTO, personasDeLaReserva: 2, lugaresCobrados: 1 })
    // Lo cobrado de menos no se sabe aquí (precio que vio el cliente, descuentos): va «—» con la evidencia.
    expect(caso.amount).toBeNull()
  })

  it('«Pagar después» de la cola: no hubo dinero, se rechaza con su motivo (400) y sin caso', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const rechazo: any = await vender(r.id, { personas: 1, cola: true, payLater: true }).catch(e => e)
    expect({ status: rechazo.statusCode, code: rechazo.code, message: rechazo.message }).toEqual({
      status: 400,
      code: 'RESERVATION_PARTY_SIZE_CHANGED',
      message: TEXTO,
    })
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(0)
    expect(await casos(r.id)).toHaveLength(0)
  })

  it('sin red con la cantidad bajada a propósito: entra sin caso', async () => {
    const r = await reserva(2)
    await expect(vender(r.id, { personas: 2, lugares: 1, cola: true })).resolves.toMatchObject({ id: expect.any(String) })
    expect(await casos(r.id)).toHaveLength(0)
  })

  it('la clase se cambió con el carrito abierto: compara contra la reserva de hoy', async () => {
    const vieja = await reserva(1)
    const nueva = await rescheduleClassReservation({
      venueId: venueId!,
      reservationId: vieja.id,
      newClassSessionId: clases[1],
      rescheduledBy: cajeraId,
      audiencia: 'PERSONAL',
    })
    await cambiarPersonas(nueva.id, 2)
    expect((await revisar(vieja.id, { personas: 1, lugares: 1 })).body).toMatchObject({
      chargeable: false,
      code: 'RESERVATION_PARTY_SIZE_CHANGED',
    })
    const rechazo: any = await vender(vieja.id, { personas: 1 }).catch(e => e)
    expect(rechazo.code).toBe('RESERVATION_PARTY_SIZE_CHANGED')
  })

  // Visto en la SAMSUNG (recorrido temprano): el controlador armaba la venta campo por campo y NO pasaba `personasDeLaCita`; las
  // pruebas de arriba llaman al servicio directo y no lo vieron. Éstas van por la ruta real.
  const venderPorLaRuta = (reservationId: string, extra: Record<string, unknown> = {}) =>
    request(app)
      .post(`/api/v1/mobile/venues/${venueId}/orders`)
      .set('x-test-actor', cajeraId)
      .send({
        source: 'AVOQADO_ANDROID',
        orderType: 'TAKEOUT',
        items: [{ productId: yogaId, quantity: 1 }],
        externalId: randomUUID(),
        reservationId,
        personasDeLaCita: 1,
        ...extra,
      })

  it('por la ruta: el alta recibe las personas y rechaza el carrito corto (409)', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const res = await venderPorLaRuta(r.id)
    expect({ status: res.status, code: res.body.code, message: res.body.message }).toEqual({
      status: 409,
      code: 'RESERVATION_PARTY_SIZE_CHANGED',
      message: TEXTO,
    })
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(0)
  })

  it('por la ruta, de la cola sin red: entra y abre su caso', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const res = await venderPorLaRuta(r.id, { isOfflineReplay: true, paymentMethod: 'CASH' })
    expect(res.status).toBeLessThan(300)
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(1)
    expect(await casos(r.id)).toHaveLength(1)
  })

  it('por la ruta: un dato inválido de personas se ignora y cobra como una app vieja', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const res = await venderPorLaRuta(r.id, { personasDeLaCita: '1' })
    expect(res.status).toBeLessThan(300)
  })

  // Codex código r1 #1: la clase suelta junto a un combo de OTROS productos sí se cuenta (ANDROID sólo calla si la clase va en el combo).
  it('la clase suelta con un combo de otros productos en el carrito: también se revisa', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    // Directo al servicio: la ruta pide antes el permiso de los combos. La revisión de las personas va antes que el combo.
    const rechazo: any = await createOrderWithItems(venueId!, {
      staffId: cajeraId,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [
        { productId: yogaId, quantity: 1 },
        { quantity: 1, promotionRef: { promotionId: 'cxxxxxxxxxxxxxxxxxxxxxxxx', promotionInstanceId: randomUUID(), selections: [] } },
      ],
      externalId: randomUUID(),
      reservationId: r.id,
      personasDeLaCita: 1,
    } as any).catch(e => e)
    expect(rechazo.code).toBe('RESERVATION_PARTY_SIZE_CHANGED')
  })

  // Codex código r1 #2: si la cita ya tiene su cuenta, el aviso es el de esa cuenta (como antes), no el de las personas.
  it('con la cita ya cobrada en su cuenta, el «no» dice cuál es esa cuenta, en línea y desde la cola', async () => {
    const r = await reserva(1)
    await vender(r.id, { personas: 1 })
    await cambiarPersonas(r.id, 2)
    const enLinea: any = await vender(r.id, { personas: 1 }).catch(e => e)
    expect(enLinea.code).toBe('RESERVATION_ORDER_EXISTS')
    const deLaCola: any = await vender(r.id, { personas: 1, cola: true }).catch(e => e)
    expect(deLaCola.code).toBe('RESERVATION_ORDER_EXISTS')
    expect(await casos(r.id)).toHaveLength(0)
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id } })).toBe(1)
  })

  // Codex código r2 #1 y r3: otra caja cancela esa cuenta justo después de leerla. El «no» ya se decidió: no se deja al índice, que ya no protege.
  it.each([
    { camino: 'en línea', cola: false, status: 409, casosDeCuenta: 0 },
    { camino: 'desde la cola', cola: true, status: 400, casosDeCuenta: 1 },
  ])('la cuenta de la cita se cancela en ese instante ($camino): ninguna venta nueva', async ({ cola, status, casosDeCuenta }) => {
    const r = await reserva(1)
    await vender(r.id, { personas: 1 })
    await cambiarPersonas(r.id, 2)
    const cuenta = await prisma.order.findFirstOrThrow({ where: { venueId, reservationId: r.id } })

    let cancelada = false
    const conCancelacion = (tx: any) =>
      new Proxy(tx, {
        get: (t, p) =>
          p !== 'order'
            ? t[p]
            : new Proxy(t.order, {
                get: (o, q) =>
                  q !== 'findFirst'
                    ? o[q]
                    : async (args: any) => {
                        const leida = await o.findFirst(args)
                        if (leida && !cancelada && args?.where?.reservationId === r.id) {
                          cancelada = true
                          await prisma.order.update({ where: { id: cuenta.id }, data: { status: 'CANCELLED' } })
                        }
                        return leida
                      },
              }),
      })
    const real = prisma.$transaction.bind(prisma) as any
    const espia = jest
      .spyOn(prisma as any, '$transaction')
      .mockImplementation((fn: any, o: any) => real(typeof fn === 'function' ? (tx: any) => fn(conCancelacion(tx)) : fn, o))
    const rechazo: any = await vender(r.id, { personas: 1, cola }).catch(e => e)
    espia.mockRestore()

    expect(cancelada).toBe(true)
    expect({ status: rechazo.statusCode, code: rechazo.code }).toEqual({ status, code: 'RESERVATION_ORDER_EXISTS' })
    expect(await prisma.order.count({ where: { venueId, reservationId: r.id, id: { not: cuenta.id } } })).toBe(0)
    expect(await casos(r.id)).toHaveLength(0)
    expect(
      await prisma.moneyAnomaly.count({ where: { venueId, reservationId: r.id, category: 'MONEY_ON_APPOINTMENT_WITH_ANOTHER_ORDER' } }),
    ).toBe(casosDeCuenta)
  })

  it('un dato que no es número en la revisión se ignora (no se inventa un «no»)', async () => {
    const r = await reserva(1)
    await cambiarPersonas(r.id, 2)
    const res = await request(app)
      .get(`/api/v1/mobile/venues/${venueId}/orders/reservation-check/${r.id}`)
      .query({ personas: 'x', lugares: '1' })
      .set('x-test-actor', cajeraId)
    expect(res.body).toEqual({ success: true, chargeable: true })
  })
})
