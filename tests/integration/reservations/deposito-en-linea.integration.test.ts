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
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  ...jest.requireActual('@/services/reservation/noShowNotices.service'),
  afterNoShowCorrection: jest.fn(async () => undefined),
  notifyNoShowNeedsReview: jest.fn(async () => undefined),
  flushPendingCorrectionNotices: jest.fn(async () => 0),
  sendClassNoShowSummaries: jest.fn(async () => 0),
  sendDepositQuestionNotices: jest.fn(async () => 0),
}))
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
import { Prisma, type Reservation } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { createClassReservation } from '@/controllers/public/reservation.public.controller'
import { reservationAutoNoShowJob } from '@/jobs/reservation-auto-no-show.job'
import { logAction } from '@/services/dashboard/activity-log.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { abrirCasosDeAnticiposSinRespuesta } from '@/services/moneyCases/anticiposSinRespuesta'
import { registrarCobroDelDeposito } from '@/services/payments/cobroDelDeposito'
import { depositoSinDecidir } from '@/services/reservation/preguntaDelAnticipo'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const DIA = 24 * HORA
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)
const hace = (ms: number) => new Date(Date.now() - ms)
/** Una zona en la que ahora son las `hora` en punto y pico: «hoy» no cruza la medianoche a media prueba. */
const zonaALas = (hora: number) => {
  const d = ((hora - new Date().getUTCHours() + 9 + 24) % 24) - 9
  return `Etc/GMT${d > 0 ? '-' : '+'}${Math.abs(d)}`
}
const ZONA = 'America/Mexico_City'

type Devolucion = { refundId: string; status: 'SUCCEEDED' | 'PENDING' | 'FAILED'; metadata: Record<string, string> }
/** Stripe: las devoluciones de cada cobro, con su llave de idempotencia. */
const enStripe = new Map<string, Map<string, Devolucion>>()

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
  /** $300 de anticipo que pidió RECEPCIÓN. */
  const DEL_PERSONAL = (): Extra => ({
    ...EN_LINEA(),
    channel: 'DASHBOARD',
    depositRequestedAt: hace(2 * DIA),
    cobroAceptado: Prisma.DbNull,
  })
  const SIN_DEPOSITO: Extra = {
    depositAmount: null,
    depositStatus: null,
    depositPaidAt: null,
    depositProcessorRef: null,
    cobroAceptado: Prisma.DbNull,
    ecommerceMerchantId: null,
  }
  /** Empezó hace una hora. */
  const EMPEZADA = (): Extra => ({ startsAt: hace(HORA), endsAt: hace(HORA / 2), blockedEndsAt: hace(HORA / 2) })
  /** Reservó en línea y todavía no paga su liga. */
  const POR_PAGAR = (): Extra => ({
    ...EN_LINEA(),
    depositStatus: 'PENDING',
    depositPaidAt: null,
    depositProcessorRef: null,
    checkoutSessionId: `cs_d4_${RUN}_${alAzar()}`,
  })

  /** De fábrica: 15 min de tolerancia, sin plazo para cancelar en línea y sin quedarse con lo de quien no vino. */
  const AJUSTES = {
    noShowGraceMin: 15,
    minHoursBeforeCancel: null,
    forfeitDeposit: false,
    allowCustomerCancel: true,
    allowCustomerReschedule: true,
  }
  const ajustar = (data: Partial<Prisma.ReservationSettingsUncheckedUpdateInput>) =>
    prisma.reservationSettings.update({ where: { venueId }, data })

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
  const pide = (metodo: 'get' | 'post' | 'delete', url: string, cuerpo: object = {}) => {
    const token = jwt.sign({ sub: staffId, orgId, venueId, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
    const agente = request(server)
    return agente[metodo](url)
      .set('Authorization', `Bearer ${token}`)
      .send(cuerpo)
      .then(r => r)
  }
  /** RECEPCIÓN, desde el panel. */
  const llamar = (metodo: 'get' | 'post' | 'delete', id: string, ruta = '', cuerpo: object = {}) =>
    pide(metodo, `/api/v1/dashboard/venues/${venueId}/reservations/${id}${ruta}`, cuerpo)
  /** Entra el pago del CLIENTE, por el mismo lugar que el aviso de Stripe. */
  const paga = async (id: string, paidAt = new Date()) => {
    const { checkoutSessionId } = await leer(id)
    return prisma.$transaction(tx =>
      registrarCobroDelDeposito(tx, {
        reservationId: id,
        checkoutSessionId: checkoutSessionId!,
        paymentIntentId: `pi_d4_${RUN}_${alAzar()}`,
        paidAt,
        desde: ['PENDING', 'EXPIRED'],
      }),
    )
  }
  /** La bitácora va simulada en toda integración: las acciones de esta cita. */
  const rastros = (id: string) => (logAction as jest.Mock).mock.calls.flatMap(([r]) => (r.entityId === id ? [r.action] : []))
  const formadas = (id: string, primera: () => Promise<any>, segunda: () => Promise<any>) =>
    formadasEnLaCita(prisma, id, primera, segunda).then(rs => rs.map(r => (r.status === 'fulfilled' ? r.value : r.reason)))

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
          timezone: ZONA,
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

  beforeEach(async () => {
    enStripe.clear()
    ;(logAction as jest.Mock).mockClear()
    await ajustar(AJUSTES)
    // La liga por pagar: Stripe no contesta.
    for (const f of [provider.getPaymentStatus, provider.expireAuthorizationCheckout])
      f.mockReset().mockRejectedValue(new Error('no contestó'))
    provider.listRefunds.mockReset().mockImplementation(async (_comercio, pi: string) => [...(enStripe.get(pi)?.values() ?? [])])
    provider.getRefund.mockReset().mockImplementation(async (_comercio, refundId: string) => {
      for (const suyas of enStripe.values()) for (const d of suyas.values()) if (d.refundId === refundId) return d
      throw new Error('esa devolución no existe')
    })
    provider.refund
      .mockReset()
      .mockImplementation(async (_comercio, a: { paymentIntentId: string; idempotencyKey: string; metadata: any }) => {
        const suyas = enStripe.get(a.paymentIntentId) ?? new Map<string, Devolucion>()
        enStripe.set(a.paymentIntentId, suyas)
        const hecha = suyas.get(a.idempotencyKey) ?? { refundId: `re_${alAzar()}`, status: 'SUCCEEDED' as const, metadata: a.metadata }
        suyas.set(a.idempotencyKey, hecha)
        return hecha
      })
  })

  afterAll(async () => {
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (venueId) {
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
      await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
      await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
      await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservationNoShowCorrection.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.ecommerceMerchant.deleteMany({ where: { venueId } }))
      await step(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
      await step(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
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

  describe('T2 · el sistema ya no decide sobre dinero pagado', () => {
    const NO_VINO = (cuando: number): Extra => ({ status: 'NO_SHOW', noShowAt: hace(cuando) })

    it.each<[string, () => Extra, boolean]>([
      ['dejó $300 de $800', EN_LINEA, true],
      ['sin cobroAceptado (JSON vacío en SQL)', () => ({ ...EN_LINEA(), cobroAceptado: Prisma.DbNull }), true],
      ['pagó todo con precio variable', () => ({ ...PAGO_TODO(), cobroAceptado: cobro('800.00', '0.00', true) }), true],
      ['pagó todo', PAGO_TODO, false],
      ['anticipo del personal por el total', () => ({ ...PAGO_TODO(), depositRequestedAt: hace(2 * DIA) }), true],
      ['dejó $300 y quedó en «No asistió»', () => ({ ...EN_LINEA(), ...NO_VINO(HORA) }), true],
      ['pagó todo y quedó en «No asistió»', () => ({ ...PAGO_TODO(), ...NO_VINO(HORA) }), false],
      ['pagó todo después de «No asistió»', () => ({ ...PAGO_TODO(), ...NO_VINO(2 * DIA) }), true],
      ['pagó todo y la cancelaron', () => ({ ...PAGO_TODO(), status: 'CANCELLED', cancelledAt: hace(HORA) }), true],
      ['retenido', () => ({ ...EN_LINEA(), ...NO_VINO(HORA), depositStatus: 'FORFEITED' }), false],
      ['con la devolución pedida', () => ({ ...EN_LINEA(), refundStatus: 'PENDING' }), false],
      ['ya descontado en la caja', () => ({ ...EN_LINEA(), status: 'CHECKED_IN', depositSettledAt: hace(HORA) }), false],
      ['sin depósito', () => SIN_DEPOSITO, false],
    ])('sin decidir: %s', async (_caso, extra, es) => {
      const { id } = await mk(extra())
      expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id })).toBe(es)
    })

    /** El dinero sigue ahí: ni retenido ni devolviéndose. */
    const INTACTO = { depositStatus: 'PAID', refundStatus: null, depositSettledAt: null }

    describe('el cierre automático, con «Perder depósito al cancelar» prendido', () => {
      beforeEach(() => ajustar({ forfeitDeposit: true }))
      const cerrar = async (extra: Extra) => {
        const { id } = await mk({ ...extra, ...EMPEZADA() })
        await reservationAutoNoShowJob.runNow()
        return leer(id)
      }

      it.each<[string, () => Extra]>([
        ['con lo que aceptó guardado', EN_LINEA],
        ['sin nada guardado', () => ({ ...EN_LINEA(), cobroAceptado: Prisma.DbNull })],
      ])('deja Confirmada a quien dejó $300, %s', async (_caso, extra) => {
        expect(await cerrar(extra())).toMatchObject({ status: 'CONFIRMED', noShowAt: null, ...INTACTO })
      })

      it('marca «No asistió» a quien pagó todo, y su dinero sigue igual', async () => {
        expect(await cerrar(PAGO_TODO())).toMatchObject({ status: 'NO_SHOW', ...INTACTO })
      })

      it('marca, como siempre, a quien no trae depósito', async () => {
        expect(await cerrar(SIN_DEPOSITO)).toMatchObject({ status: 'NO_SHOW', depositStatus: null })
      })
    })

    it('RECEPCIÓN marca «No se presentó» sin contestar nada: el depósito no se retiene solo', async () => {
      await ajustar({ forfeitDeposit: true })
      const { id } = await mk({ ...EN_LINEA(), ...EMPEZADA() })
      expect((await llamar('post', id, '/no-show')).status).toBe(200)
      expect(await leer(id)).toMatchObject({ status: 'NO_SHOW', ...INTACTO })
      expect(provider.refund).not.toHaveBeenCalled()
    })

    it.each<[string, () => Extra]>([
      ['dejó $300', EN_LINEA],
      ['pagó todo', PAGO_TODO],
    ])('«No vino» repetido contesta 200 y no mueve nada: %s', async (_caso, extra) => {
      const { id } = await mk({ ...extra(), ...EMPEZADA() })
      const noVino = () => llamar('post', id, '/no-show', { answersDepositQuestion: true })
      expect((await noVino()).status).toBe(200)
      const antes = await leer(id)
      expect(antes).toMatchObject({ status: 'NO_SHOW', ...INTACTO })

      expect(await noVino()).toMatchObject({ status: 200, body: { id, status: 'NO_SHOW' } })

      expect(await leer(id)).toEqual(antes)
      expect(rastros(id)).toEqual(['RESERVATION_NO_SHOW'])
    })

    describe('ya empezada', () => {
      const LLAMA = 'Tu cita ya empezó. Llama al negocio'
      const manda = (c: Reservation, ruta: string, cuerpo: object = {}) =>
        request(server)
          .post(publica(c, ruta))
          .send(cuerpo)
          .then(r => r)

      it.each<[string, () => Extra]>([
        ['dejó $300', EN_LINEA],
        ['pagó todo', PAGO_TODO],
      ])('el CLIENTE no la cancela ni la mueve, y su página lo dice: %s', async (_caso, extra) => {
        const c = await mk({ ...extra(), ...EMPEZADA() })
        const manana = new Date(Date.now() + DIA)
        const otraHora = { startsAt: manana.toISOString() }

        expect(await suPagina(c)).toMatchObject({
          cancellation: { allowed: false, reason: 'ALREADY_STARTED' },
          reschedule: { allowed: false, reason: 'ALREADY_STARTED' },
        })
        for (const r of [
          await manda(c, '/cancel'),
          await request(server).get(publica(c, `/reschedule/availability?date=${formatInTimeZone(manana, ZONA, 'yyyy-MM-dd')}`)),
          await manda(c, '/reschedule/hold', otraHora),
          await manda(c, '/reschedule', otraHora),
        ])
          expect(r).toMatchObject({ status: 400, body: { message: LLAMA, code: 'DEPOSIT_NEEDS_ANSWER' } })
        expect(await leer(c.id)).toEqual(c)
      })

      it('si el pago del CLIENTE entra mientras cancela, tampoco: 409', async () => {
        const c = await mk({ ...POR_PAGAR(), ...EMPEZADA() })
        const [, no] = await formadas(
          c.id,
          () => paga(c.id),
          () => manda(c, '/cancel'),
        )
        expect(no).toMatchObject({ status: 409, body: { code: 'DEPOSIT_NEEDS_ANSWER', message: LLAMA } })
        expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', ...INTACTO })
      })

      it.each<[string, () => Extra]>([
        ['dejó $300', EN_LINEA],
        ['pagó todo', PAGO_TODO],
      ])('RECEPCIÓN sí la cancela, sin un 409 que su app no conoce: %s', async (_caso, extra) => {
        const { id } = await mk({ ...extra(), ...EMPEZADA() })
        expect((await llamar('delete', id)).status).toBe(200)
        expect((await leer(id)).status).toBe('CANCELLED')
      })
    })

    it('el pago que entra sobre «No asistió» guarda la hora en que se registró, no la del procesador', async () => {
      const { id } = await mk({ ...POR_PAGAR(), ...EMPEZADA(), ...NO_VINO(HORA / 2) })
      expect(await paga(id, hace(HORA))).toBe('COBRADA')
      const { depositPaidAt, noShowAt, ...queda } = await leer(id)
      expect(queda).toMatchObject({ status: 'NO_SHOW', ...INTACTO })
      expect(depositPaidAt!.getTime()).toBeGreaterThanOrEqual(noShowAt!.getTime())
    })

    it('la caja avisa de lo que falta descontar hoy, y de nada que se decida en la ficha', async () => {
      await prisma.venue.update({ where: { id: venueId }, data: { timezone: zonaALas(12) } })
      try {
        const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
        const suyas: Array<[string, Extra, boolean]> = [
          ['Pendiente', { ...EN_LINEA(), status: 'PENDING' }, true],
          ['Confirmada', EN_LINEA(), true],
          ['Llegó, sin su cuenta', { ...EN_LINEA(), status: 'CHECKED_IN', checkedInAt: hace(HORA) }, true],
          ['Con varios servicios', { ...EN_LINEA(), productId: null, productIds: [servicioId] }, true],
          ['No asistió', { ...EN_LINEA(), ...NO_VINO(HORA) }, false],
          ['Cancelada', { ...EN_LINEA(), status: 'CANCELLED', cancelledAt: hace(HORA) }, false],
          ['Pagó todo', PAGO_TODO(), false],
          ['Mesa sin servicio', { ...EN_LINEA(), productId: null }, false],
        ]
        const sale = new Map<string, string>()
        for (const [que, extra] of suyas) sale.set((await mk({ ...extra, customerId })).id, que)

        const r = await pide('get', `/api/v1/mobile/venues/${venueId}/customers/${customerId}/unused-deposits`)

        expect(r.status).toBe(200)
        expect(r.body.deposits.map((d: { reservationId: string }) => sale.get(d.reservationId)).sort()).toEqual(
          suyas
            .filter(([, , si]) => si)
            .map(([que]) => que)
            .sort(),
        )
      } finally {
        await prisma.venue.update({ where: { id: venueId }, data: { timezone: ZONA } })
      }
    })

    describe('a los 3 días, su caso de dinero', () => {
      /** Terminó hace 3 días y una hora; se pagó antes. */
      const olvidada = (extra: Extra) =>
        mk({ ...extra, startsAt: hace(3 * DIA + 2 * HORA), endsAt: hace(3 * DIA + HORA), depositPaidAt: hace(5 * DIA) })
      const suCaso = (reservationId: string) =>
        prisma.moneyAnomaly.findFirst({ where: { reservationId, category: 'RESERVATION_PREPAYMENT_UNANSWERED' } })

      it.each<[string, () => Extra, number, string]>([
        ['viva', EN_LINEA, 300, 'Pagó $300 de depósito y nadie ha dicho qué pasó en la caja: '],
        [
          'en «No asistió»',
          () => ({ ...EN_LINEA(), ...NO_VINO(3 * DIA) }),
          300,
          'Pagó $300 de depósito y nadie ha decidido qué se hace con ellos: ',
        ],
        [
          'cancelada, aunque pagó todo',
          () => ({ ...PAGO_TODO(), status: 'CANCELLED', cancelledAt: hace(4 * DIA) }),
          800,
          'Pagó $800 de depósito y nadie ha decidido qué se hace con ellos: ',
        ],
        ['con el anticipo del personal', DEL_PERSONAL, 300, 'Pagó $300 de anticipo y nadie ha dicho qué pasó en la caja: '],
      ])('%s: dice qué falta', async (_caso, extra, monto, motivo) => {
        const { id } = await olvidada(extra())
        await abrirCasosDeAnticiposSinRespuesta()
        expect(await suCaso(id)).toMatchObject({
          amount: pesos(monto),
          resolvedAt: null,
          expectedState: { motivo: expect.stringContaining(motivo) },
        })
      })

      it('quien pagó todo y sigue viva, o no asistió, no tiene caso: ya no debía nada', async () => {
        const [viva, noVino] = [await olvidada(PAGO_TODO()), await olvidada({ ...PAGO_TODO(), ...NO_VINO(3 * DIA) })]
        await abrirCasosDeAnticiposSinRespuesta()
        expect([await suCaso(viva.id), await suCaso(noVino.id)]).toEqual([null, null])
      })

      it('sigue abierto tras «No vino» o cancelarla sin decidir; con la devolución pedida, se cierra solo', async () => {
        const [noVino, cancelada] = [await olvidada(EN_LINEA()), await olvidada(EN_LINEA())]
        await abrirCasosDeAnticiposSinRespuesta()
        expect((await llamar('post', noVino.id, '/no-show', { answersDepositQuestion: true })).status).toBe(200)
        await prisma.reservation.update({ where: { id: cancelada.id }, data: { status: 'CANCELLED', cancelledAt: new Date() } })
        await abrirCasosDeAnticiposSinRespuesta()
        for (const { id } of [noVino, cancelada]) expect(await suCaso(id)).toMatchObject({ resolvedAt: null })

        await prisma.reservation.updateMany({
          where: { id: { in: [noVino.id, cancelada.id] } },
          data: { refundStatus: 'PENDING', refundRequestedAt: new Date() },
        })
        await abrirCasosDeAnticiposSinRespuesta()

        expect(await suCaso(noVino.id)).toMatchObject({ resolvedBy: 'SYSTEM', resolution: 'Ya se pidió devolver su depósito.' })
        expect(await suCaso(cancelada.id)).toMatchObject({
          resolvedBy: 'SYSTEM',
          resolution: 'La reserva se canceló. Ya se pidió devolver su depósito.',
        })
      })
    })
  })
})
