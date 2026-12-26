/**
 * Integration (REAL DB) — hz:0e9fdf20:D4 (P15): «Cancelar clase» también le devuelve a quien quedó en «No asistió» y pagó en línea: la
 * clase no existió. Lo que una persona ya decidió no se toca. Stripe va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = { listRefunds: jest.fn(), refund: jest.fn(), getRefund: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))
// El plan (Reservas) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))

import '../../__helpers__/integration-setup'
import { formadasEnLaCita } from '../../__helpers__/candadosDePostgres'
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { reintentarDevolucionesPedidas } from '@/services/payments/devolucionDelDeposito'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const alAzar = () => Math.random().toString(36).slice(2, 9)
const hace = (ms: number) => new Date(Date.now() - ms)
/** Los cobros que Stripe ya devolvió: cada devolución pedida suma una. */
const enStripe: string[] = []

describe('D4 · cancelar la clase le devuelve también a quien no se presentó y pagó (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let claseId: string
  let merchantId: string
  let server: Server

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Pagó en línea los $250 de la clase. */
  const PAGADA = (): Extra => ({
    channel: 'WEB',
    depositAmount: 250,
    depositStatus: 'PAID',
    depositPaidAt: hace(24 * HORA),
    depositProcessorRef: `pi_clase_${RUN}_${alAzar()}`,
    cobroAceptado: { v: 1, total: '250.00', hoy: '250.00', enLaCita: '0.00', precioVariable: false },
  })
  const NO_ASISTIO: Extra = { status: 'NO_SHOW', noShowAt: hace(HORA / 4) }

  /** Una clase de $250 que empezó hace una hora. */
  const clase = async () => {
    const { id } = await prisma.classSession.create({
      data: { venueId: venueId!, productId: claseId, startsAt: hace(HORA), endsAt: new Date(), duration: 60, capacity: 20 },
    })
    const apuntar = async (extra: Extra = {}) => {
      const customer = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
      const cita = await prisma.reservation.create({
        data: {
          venueId: venueId!,
          classSessionId: id,
          customerId: customer.id,
          productId: claseId,
          confirmationCode: `ITEST-D4C-${RUN}-${alAzar().toUpperCase()}`,
          startsAt: hace(HORA),
          endsAt: new Date(),
          blockedEndsAt: new Date(),
          duration: 60,
          status: 'CONFIRMED',
          guestName: 'Ana',
          ecommerceMerchantId: merchantId,
          ...extra,
        },
      })
      return cita.id
    }
    return { id, apuntar }
  }
  /** A pagó y sigue Confirmada; B pagó y no asistió; el dinero de C, D, E y G ya tiene destino o no se puede devolver; F no pagó. */
  const claseLlena = async () => {
    const { id, apuntar } = await clase()
    return {
      id,
      A: await apuntar(PAGADA()),
      B: await apuntar({ ...PAGADA(), ...NO_ASISTIO }),
      C: await apuntar({ ...PAGADA(), ...NO_ASISTIO, depositStatus: 'FORFEITED' }),
      D: await apuntar({ ...PAGADA(), ...NO_ASISTIO, depositSettledAt: hace(HORA / 8) }),
      E: await apuntar({ ...PAGADA(), ...NO_ASISTIO, depositProcessorRef: null }),
      F: await apuntar(),
      G: await apuntar({ ...PAGADA(), status: 'CHECKED_IN', checkedInAt: hace(HORA) }),
    }
  }

  const leer = (id: string) =>
    prisma.reservation.findUniqueOrThrow({
      where: { id },
      select: { status: true, depositStatus: true, refundStatus: true, depositSettledAt: true, noShowAt: true },
    })
  const DEVUELTA = { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }
  const pide = (metodo: 'get' | 'post', ruta: string) => {
    const token = jwt.sign({ sub: staffId, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
    const agente = request(server)
    return agente[metodo](`/api/v1/dashboard/venues/${venueId}${ruta}`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .then(r => r)
  }
  const cancelar = (id: string) => pide('post', `/class-sessions/${id}/cancel`)
  const NADA = { count: 0, total: '0' }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D4C Org', email: `itest-d4c-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D4C Venue',
          slug: `itest-d4c-${RUN}`,
          organizationId: org.id,
          address: 'X',
          city: 'X',
          state: 'X',
          country: 'MX',
          zipCode: '00000',
          timezone: 'America/Mexico_City',
          seatCapExempt: true, // el plan no es lo que se prueba
        },
      })
    ).id
    await prisma.reservationSettings.create({ data: { venueId } })
    staffId = (
      await prisma.staff.create({
        data: {
          email: `itest-d4c-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D4C',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER', active: true } },
        },
      })
    ).id
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `d4c-${RUN}` } })
    claseId = (
      await prisma.product.create({
        data: { venueId, sku: `D4C-${RUN}`, name: 'Yoga', type: 'CLASS', duration: 60, categoryId, price: 250 },
      })
    ).id
    const { id: providerId } = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      update: {},
    })
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d4c-${RUN}@example.test`,
          publicKey: `pk_test_d4c_${RUN}`,
          secretKeyHash: `hash-d4c-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  beforeEach(() => {
    enStripe.length = 0
    provider.getRefund.mockReset().mockRejectedValue(new Error('no contestó'))
    provider.listRefunds.mockReset().mockResolvedValue([])
    provider.refund.mockReset().mockImplementation(async (_comercio, a: { metadata: { reservationId: string } }) => {
      enStripe.push(a.metadata.reservationId)
      return { refundId: `re_${alAzar()}`, status: 'SUCCEEDED' }
    })
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (venueId) {
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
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

  it('antes de cancelar, la clase dice a cuántos se les devolvería y cuánto', async () => {
    const { id } = await claseLlena()
    expect((await pide('get', `/class-sessions/${id}`)).body.cancelRefunds).toEqual({ count: 2, total: '500', noShowCount: 1 })
    const vacia = await clase()
    expect((await pide('get', `/class-sessions/${vacia.id}`)).body.cancelRefunds).toEqual({ ...NADA, noShowCount: 0 })
  })

  it('al cancelarla devuelve a quien seguía y a quien no asistió; lo ya decidido no cambia', async () => {
    const { id, A, B, C, D, E, F, G } = await claseLlena()
    const antes = await Promise.all([C, D, E, G].map(leer))
    const alLlamarAStripe: unknown[] = []
    const devuelve = provider.refund.getMockImplementation()!
    provider.refund.mockImplementation(async (comercio, a) => {
      if (a.metadata.reservationId === B) alLlamarAStripe.push(await leer(B))
      return devuelve(comercio, a)
    })

    const { status, body } = await cancelar(id)

    expect(await leer(B)).toMatchObject({ status: 'NO_SHOW', noShowAt: expect.any(Date), ...DEVUELTA })
    expect(await leer(A)).toMatchObject({ status: 'CANCELLED', ...DEVUELTA })
    // Pedida al confirmar la cancelación, y luego hecha: si el proceso muere en medio, la termina el reintento.
    expect(alLlamarAStripe).toEqual([expect.objectContaining({ status: 'NO_SHOW', depositStatus: 'PAID', refundStatus: 'PENDING' })])
    expect(await Promise.all([C, D, E, G].map(leer))).toEqual(antes)
    expect(await leer(F)).toMatchObject({ status: 'CANCELLED', depositStatus: null, refundStatus: null })
    expect(enStripe.sort()).toEqual([A, B].sort())
    expect({ status, body }).toMatchObject({ status: 200, body: { status: 'CANCELLED', depositRefunds: { count: 2, total: '500' } } })
    const { data } = await prisma.activityLog.findFirstOrThrow({ where: { entityId: id, action: 'CLASS_SESSION_CANCELLED' } })
    expect(data).toMatchObject({ depositRefunds: { count: 2, total: '500.00' } })
  })

  it('si Stripe no contesta, la de «No asistió» queda pedida y la termina el reintento', async () => {
    const { id, apuntar } = await clase()
    const B = await apuntar({ ...PAGADA(), ...NO_ASISTIO })
    provider.refund.mockRejectedValueOnce(new Error('no contestó'))

    expect((await cancelar(id)).body.depositRefunds).toEqual({ count: 1, total: '250' })
    expect(await leer(B)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'PAID', refundStatus: 'PENDING' })

    await reintentarDevolucionesPedidas(new Date(Date.now() + HORA))
    expect(await leer(B)).toMatchObject({ status: 'NO_SHOW', ...DEVUELTA })
    expect(enStripe).toEqual([B])
  })

  it('si el banco no acepta la primera, la segunda sí se intenta', async () => {
    const { id, apuntar } = await clase()
    const citas = [await apuntar(PAGADA()), await apuntar(PAGADA())]
    provider.refund.mockResolvedValueOnce({ refundId: `re_${alAzar()}`, status: 'FAILED' })

    expect((await cancelar(id)).status).toBe(200)

    expect(provider.refund).toHaveBeenCalledTimes(2)
    expect((await Promise.all(citas.map(leer))).map(c => c.refundStatus).sort()).toEqual(['FAILED', 'SUCCEEDED'])
  })

  it('repetir «Cancelar clase» contesta 200 y no devuelve otra vez', async () => {
    const { id, apuntar } = await clase()
    await apuntar({ ...PAGADA(), ...NO_ASISTIO })
    await cancelar(id)

    expect(await cancelar(id)).toMatchObject({ status: 200, body: { status: 'CANCELLED', depositRefunds: NADA } })
    expect(enStripe).toHaveLength(1)
  })

  it.each([
    ['cancelar la clase llega primero', true],
    ['«Devolver» llega primero', false],
  ])('«Devolver» de quien no asistió a la vez que se cancela su clase (%s): una sola devolución', async (_caso, claseAntes) => {
    const { id, apuntar } = await clase()
    const B = await apuntar({ ...PAGADA(), ...NO_ASISTIO })
    const cancela = () => cancelar(id)
    const devuelve = () => pide('post', `/reservations/${B}/deposit-request/refund`)

    const rs = await formadasEnLaCita(prisma, B, claseAntes ? cancela : devuelve, claseAntes ? devuelve : cancela)

    // «Devolver» dice que ya se pidió; cancelar la clase nunca pierde.
    expect(rs.map(r => (r.status === 'fulfilled' ? r.value.status : r.reason))).toEqual([200, claseAntes ? 409 : 200])
    const { body } = (rs[claseAntes ? 0 : 1] as PromiseFulfilledResult<any>).value
    expect(body.depositRefunds.count).toBe(claseAntes ? 1 : 0)
    expect(await leer(B)).toMatchObject({ status: 'NO_SHOW', ...DEVUELTA })
    expect(enStripe).toEqual([B])
  })

  it('el anticipo que pidió el personal, en «No asistió» y sin decidir, también se devuelve', async () => {
    const { id, apuntar } = await clase()
    const suyo = { channel: 'DASHBOARD', depositRequestedAt: hace(48 * HORA), cobroAceptado: Prisma.DbNull } as const
    const B = await apuntar({ ...PAGADA(), ...suyo, ...NO_ASISTIO })

    const { body } = await cancelar(id)

    expect(await leer(B)).toMatchObject({ status: 'NO_SHOW', ...DEVUELTA })
    expect(body.depositRefunds).toEqual({ count: 1, total: '250' })
  })
})
