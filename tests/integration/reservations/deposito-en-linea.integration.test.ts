/**
 * Integration (REAL DB) — hz:0e9fdf20:D4: el depósito que el CLIENTE paga al reservar en línea. El sistema ya no decide solo qué se hace
 * con ese dinero. Un `describe` por tarea del plan. Stripe va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(),
  getRefund: jest.fn(),
}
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
import type { Server } from 'http'
import { Prisma, type Reservation } from '@prisma/client'
import request from 'supertest'
import app from '@/app'
import { createClassReservation } from '@/controllers/public/reservation.public.controller'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const DIA = 24 * HORA
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)

const cobro = (hoy: string, enLaCita: string, precioVariable = false) => ({ v: 1, total: '800.00', hoy, enLaCita, precioVariable })

describe('D4 · el depósito que se paga al reservar en línea (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  /** $800. */
  let servicioId: string
  /** $250. */
  let claseId: string
  let merchantId: string
  let server: Server

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Dejó $300 de $800 al reservar en línea; el resto se paga en la cita. */
  const EN_LINEA = (): Extra => ({
    channel: 'WEB',
    status: 'CONFIRMED',
    depositRequestedAt: null,
    depositAmount: pesos(300),
    depositStatus: 'PAID',
    depositPaidAt: new Date(Date.now() - DIA),
    depositProcessorRef: `pi_d4_${RUN}_${alAzar()}`,
    refundStatus: null,
    cobroAceptado: cobro('300.00', '500.00'),
  })
  const PAGO_TODO = (): Extra => ({ ...EN_LINEA(), depositAmount: pesos(800), cobroAceptado: cobro('800.00', '0.00') })

  /** Una cita de $800 dentro de una hora, agendada ayer. */
  const mk = async (extra: Extra = {}): Promise<Reservation> => {
    const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
    const startsAt = new Date(Date.now() + HORA)
    const endsAt = new Date(Date.now() + 2 * HORA)
    return prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        productId: servicioId,
        confirmationCode: `ITEST-D4-${RUN}-${alAzar().toUpperCase()}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        guestName: 'Ana',
        createdAt: new Date(Date.now() - DIA),
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ecommerceMerchantId: merchantId,
        ...extra,
      },
    })
  }
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  /** La página del CLIENTE. */
  const publica = (c: Pick<Reservation, 'cancelSecret'>, ruta = '') =>
    `/api/v1/public/venues/itest-d4-${RUN}/reservations/${c.cancelSecret}${ruta}`
  const suPagina = async (c: Pick<Reservation, 'cancelSecret'>) => (await request(server).get(publica(c)).expect(200)).body

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D4 Org', email: `itest-d4-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D4 Venue',
          slug: `itest-d4-${RUN}`,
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
          email: `itest-d4-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D4',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER', active: true } },
        },
      })
    ).id
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d4-${RUN}` } })
    const producto = async (name: string, price: number, type: 'APPOINTMENTS_SERVICE' | 'CLASS') =>
      (
        await prisma.product.create({
          data: { venueId: venueId!, sku: `D4-${name}-${RUN}`, name, type, duration: 60, categoryId, price: pesos(price) },
        })
      ).id
    servicioId = await producto('Tinte', 800, 'APPOINTMENTS_SERVICE')
    claseId = await producto('Yoga', 250, 'CLASS')
    const providerId = (
      await prisma.paymentProvider.upsert({
        where: { code: 'STRIPE_CONNECT' },
        create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
        update: {},
      })
    ).id
    merchantId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `itest-d4-${RUN}@example.test`,
          publicKey: `pk_test_d4_${RUN}`,
          secretKeyHash: `hash-d4-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (venueId) {
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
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

  describe('T1 · lo que el CLIENTE ya pagó completo se sabe, también en una clase', () => {
    /** Una clase de $250 dentro de `dias`. */
    const sesion = (dias: number) =>
      prisma.classSession.create({
        data: {
          venueId: venueId!,
          productId: claseId,
          startsAt: new Date(Date.now() + dias * DIA),
          endsAt: new Date(Date.now() + dias * DIA + HORA),
          duration: 60,
          capacity: 20,
        },
      })
    /** El alta pública, para 2 personas. */
    const reservar = async (o: { ajustes?: object; conComercio?: boolean; saldo?: { id: string; customerId: string } } = {}) => {
      const { id: classSessionId } = await sesion(2)
      const cuerpo = { classSessionId, guestName: 'Ana', guestPhone: '5512345678', partySize: 2, creditItemBalanceId: o.saldo?.id }
      const { id } = await createClassReservation(venueId!, cuerpo, o.ajustes ?? {}, o.conComercio ?? true, o.saldo?.customerId ?? null)
      return leer(id)
    }
    const paquete = async () => {
      const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
      const { id: creditPackId } = await prisma.creditPack.create({
        data: { venueId: venueId!, name: '5 clases', price: pesos(1000), items: { create: [{ productId: claseId, quantity: 5 }] } },
      })
      const { id } = await prisma.creditItemBalance.create({
        data: {
          creditPackPurchase: { create: { venueId: venueId!, customerId, creditPackId, amountPaid: pesos(1000), status: 'ACTIVE' } },
          product: { connect: { id: claseId } },
          originalQuantity: 5,
          remainingQuantity: 5,
        },
      })
      return { id, customerId }
    }

    it('clase que se cobra en línea: guarda que aceptó pagar todo', async () => {
      expect(await reservar()).toMatchObject({
        depositStatus: 'PENDING',
        depositAmount: pesos(500),
        cobroAceptado: { v: 1, total: '500.00', hoy: '500.00', enLaCita: '0.00', precioVariable: false },
      })
    })

    it.each<[string, () => Promise<Reservation>, object]>([
      ['paga en el estudio (sin comercio de Stripe)', () => reservar({ conComercio: false }), { depositAmount: pesos(500) }],
      ['pagada con paquete', async () => reservar({ saldo: await paquete() }), { depositAmount: null }],
      ['política «al llegar»', () => reservar({ ajustes: { payments: { classUpfrontDefault: 'at_venue' } } }), { depositAmount: null }],
    ])('clase «%s»: no guarda nada, porque en línea no pagó', async (_caso, alta, queda) => {
      expect(await alta()).toMatchObject({ depositStatus: null, cobroAceptado: null, ...queda })
    })

    /** Una clase de $250 para 1, pagada en línea. */
    const pagada = async (extra: Extra = {}) => {
      const { id: classSessionId, startsAt, endsAt } = await sesion(2)
      const completa = { v: 1, total: '250.00', hoy: '250.00', enLaCita: '0.00', precioVariable: false }
      const enLinea = { ...PAGO_TODO(), depositAmount: pesos(250), cobroAceptado: completa }
      return mk({ ...enLinea, productId: claseId, classSessionId, startsAt, endsAt, blockedEndsAt: endsAt, ...extra })
    }
    const cambiar = async (reservationId: string, rescheduledBy = 'CUSTOMER') =>
      rescheduleClassReservation({ venueId: venueId!, reservationId, newClassSessionId: (await sesion(3)).id, rescheduledBy })

    it('cambiarla de clase copia lo que aceptó; sin nada guardado, la nueva tampoco trae nada', async () => {
      for (const extra of [{}, { cobroAceptado: Prisma.DbNull }]) {
        const c = await pagada(extra)
        await cambiar(c.id)
        const { changedToReservationId } = await leer(c.id)
        const nueva = await leer(changedToReservationId!)
        expect(nueva).toMatchObject({ depositStatus: 'PAID', depositAmount: pesos(250) })
        expect(nueva.cobroAceptado).toEqual(c.cobroAceptado)
      }
    })

    it.each(['PENDING', 'SUCCEEDED', 'FAILED'] as const)(
      'pagada en línea y con su devolución (%s): ya no se cambia de clase, y su página lo dice',
      async refundStatus => {
        const c = await pagada({ refundStatus, ...(refundStatus === 'SUCCEEDED' && { depositStatus: 'REFUNDED' }) })
        expect((await suPagina(c)).reschedule).toMatchObject({ allowed: false, reason: 'DEPOSIT_REFUNDED' })
        for (const quien of ['CUSTOMER', staffId!])
          await expect(cambiar(c.id, quien)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSIT_NOT_SETTLED' })
        expect(await leer(c.id)).toEqual(c)
      },
    )

    it('por pagar en línea: su página sigue como hoy, sin decir por qué no se cambia', async () => {
      const c = await pagada({ status: 'PENDING', depositStatus: 'PENDING', depositPaidAt: null, depositProcessorRef: null })
      expect((await suPagina(c)).reschedule).not.toHaveProperty('reason')
    })
  })
})
