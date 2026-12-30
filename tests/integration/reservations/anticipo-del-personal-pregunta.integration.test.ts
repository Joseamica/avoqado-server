/**
 * Integration (REAL DB) — hz:0e9fdf20:D1 · R2 y R9: con el anticipo pagado y sin usar, el sistema no decide que no vino: pregunta «¿Qué
 * pasó en la caja?» y gana una sola de las cuatro respuestas. El dinero queda siempre en un solo lugar.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(),
  getRefund: jest.fn(),
}
/** La llegada se guarda pero su cuenta no se pudo abrir. */
let noAbreLaCuenta = false
/** Corre una sola vez entre la llegada ya guardada y la apertura de su cuenta. */
let enMedioDeLlegar: (() => Promise<unknown>) | null = null
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/reservation/reservationPrepaymentTender', () => {
  const real = jest.requireActual('@/services/reservation/reservationPrepaymentTender')
  const ensureReservationPrepaymentTender = async (...a: unknown[]) => {
    if (noAbreLaCuenta) throw new Error('la base no contestó')
    const enMedio = enMedioDeLlegar
    enMedioDeLlegar = null
    await enMedio?.()
    return real.ensureReservationPrepaymentTender(...a)
  }
  return { ...real, ensureReservationPrepaymentTender }
})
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
/** Después de guardar, la cita no se puede volver a leer. */
let noSeRelee = false
jest.mock('@/services/reservation/anticipoDelPersonal.service', () => {
  const real = jest.requireActual('@/services/reservation/anticipoDelPersonal.service')
  const anticipoEnLaFicha = async (...a: unknown[]) => {
    if (noSeRelee) throw new Error('la base no contestó')
    return real.anticipoEnLaFicha(...a)
  }
  return { ...real, anticipoEnLaFicha }
})
const porWhatsApp = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock('@/services/whatsapp.service', () => ({
  ...jest.requireActual('@/services/whatsapp.service'),
  sendPaymentLinkShareWhatsApp: (...a: unknown[]) => porWhatsApp(...a),
}))
// El plan (Reservas) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))

import '../../__helpers__/integration-setup'
import { formadasEnLaCita } from '../../__helpers__/candadosDePostgres'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma, type Reservation } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import logger from '@/config/logger'
import { reservationAutoNoShowJob } from '@/jobs/reservation-auto-no-show.job'
import type { McpScope } from '@/mcp/scope'
import { registerReservationDepositTools } from '@/mcp/tools/reservationDeposits'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { logAction } from '@/services/dashboard/activity-log.service'
import { removeAttendee } from '@/services/dashboard/classSession.dashboard.service'
import { markNoShow } from '@/services/dashboard/reservation.dashboard.service'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'
import { createOrderWithItems, rechazoDeCobrarLaCita } from '@/services/mobile/order.mobile.service'
import { abrirCasosDeDepositosRechazados } from '@/services/moneyCases/depositosRechazados'
import { registrarCobroDelDeposito } from '@/services/payments/cobroDelDeposito'
import { mintRescheduleAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { afterNoShowCorrection } from '@/services/reservation/noShowNotices.service'
import { depositoSinDecidir } from '@/services/reservation/preguntaDelAnticipo'
import { venueEndOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'

jest.setTimeout(60_000)

const RUN = Date.now()
const HORA = 3_600_000
const pesos = (n: number) => new Prisma.Decimal(n)
const alAzar = () => Math.random().toString(36).slice(2, 9)

type Devolucion = { refundId: string; status: 'SUCCEEDED' | 'PENDING' | 'FAILED'; metadata: Record<string, string> }
/** Stripe: las devoluciones de cada cobro, con su llave de idempotencia. */
const enStripe = new Map<string, Map<string, Devolucion>>()

describe('D1 · «¿Qué pasó en la caja?» (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  let categoryId: string
  let productId: string
  let merchantId: string
  let server: Server
  let mcp: Client
  let cocineroId: string | undefined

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

  type Extra = Partial<Prisma.ReservationUncheckedCreateInput>
  /** Una cita de $350 con $300 de anticipo pedido por RECEPCIÓN y pagado en línea. */
  const pagada = async (extra: Extra = {}): Promise<Reservation> => {
    const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
    const startsAt = new Date(Date.now() + HORA)
    const endsAt = new Date(Date.now() + 2 * HORA)
    return prisma.reservation.create({
      data: {
        venueId: venueId!,
        customerId,
        productId,
        confirmationCode: `ITEST-D1Q-${RUN}-${alAzar().toUpperCase()}`,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        guestName: 'Ana',
        // Agendada ayer: la tolerancia de «No asistió» cuenta desde que se creó (hz:0adff0ce:D14).
        createdAt: new Date(Date.now() - 24 * HORA),
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        depositAmount: pesos(300),
        depositStatus: 'PAID',
        depositRequestedAt: new Date(),
        depositPaidAt: new Date(Date.now() - 60_000),
        depositProcessorRef: `pi_d1q_${RUN}_${alAzar()}`,
        ecommerceMerchantId: merchantId,
        ...extra,
      },
    })
  }

  /** Empezó hace una hora. */
  const EMPEZADA = () => ({ startsAt: new Date(Date.now() - HORA), endsAt: new Date(Date.now() - HORA / 2) })
  /** Pedido por RECEPCIÓN y todavía sin pagar, con su liga. */
  const SIN_PAGAR = () => ({
    depositStatus: 'PENDING' as const,
    depositPaidAt: null,
    depositProcessorRef: null,
    checkoutSessionId: `cs_d1q_${RUN}_${alAzar()}`,
  })
  /** Pedido por RECEPCIÓN y nadie ha abierto su liga. */
  const PEDIDO = () => ({
    ...SIN_DEPOSITO,
    depositAmount: pesos(300),
    depositStatus: 'PENDING' as const,
    depositRequestedAt: new Date(),
  })
  const EN_LINEA = { depositRequestedAt: null }
  const SIN_DEPOSITO = {
    depositAmount: null,
    depositStatus: null,
    depositRequestedAt: null,
    depositPaidAt: null,
    depositProcessorRef: null,
    ecommerceMerchantId: null,
  }
  /** Entra el pago de la CLIENTA, por el mismo lugar que el aviso de Stripe. */
  const paga = async (id: string, paidAt = new Date()) => {
    const { checkoutSessionId } = await leer(id)
    return prisma.$transaction(tx =>
      registrarCobroDelDeposito(tx, {
        reservationId: id,
        checkoutSessionId: checkoutSessionId!,
        paymentIntentId: `pi_d1q_${RUN}_${alAzar()}`,
        paidAt,
        desde: ['PENDING', 'EXPIRED'],
      }),
    )
  }

  const llamar = (
    metodo: 'get' | 'post' | 'delete',
    id: string,
    ruta = '',
    cuerpo: object = {},
    o: { sub?: string; rol?: string } = {},
  ) => {
    const sesion = { sub: o.sub ?? staffId, orgId, venueId, role: o.rol ?? 'OWNER' }
    const token = jwt.sign(sesion, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
    const url = `/api/v1/dashboard/venues/${venueId}/reservations/${id}${ruta}`
    const pide = request(server)
    return pide[metodo](url)
      .set('Authorization', `Bearer ${token}`)
      .send(cuerpo)
      .then(r => r)
  }
  /** Las cuatro respuestas de la tarjeta, como las manda el panel. */
  const CONTESTA = { answersDepositQuestion: true }
  const RESPUESTAS = {
    NOT_CHARGED: (id: string) => llamar('post', id, '/check-in', CONTESTA),
    CHARGED_REMAINDER: (id: string) => llamar('post', id, '/deposit-request/settled'),
    CHARGED_ALL: (id: string) => llamar('post', id, '/deposit-request/refund', CONTESTA),
    NO_SHOW: (id: string) => llamar('post', id, '/no-show', CONTESTA),
  }
  type Respuesta = keyof typeof RESPUESTAS
  const TODAS = Object.keys(RESPUESTAS) as Respuesta[]
  const DICHO: Record<Respuesta, RegExp> = {
    NOT_CHARGED: /todavía no le cobraban/,
    CHARGED_REMAINDER: /sólo lo que faltaba/,
    CHARGED_ALL: /le cobraron todo/,
    NO_SHOW: /no vino/,
  }
  /** 409 con lo que contestó la primera. */
  const YA = (gano: Respuesta) => ({
    status: 409,
    body: { code: 'DEPOSIT_ALREADY_ANSWERED', message: expect.stringMatching(DICHO[gano]), details: { answer: gano } },
  })
  const llego = (id: string) => llamar('post', id, '/check-in')
  const devolver = (id: string) => llamar('post', id, '/deposit-request/refund')
  const deshacer = (id: string) => llamar('post', id, '/check-in/undo')
  const pregunta = async (id: string) => (await llamar('get', id)).body.depositQuestion
  const seguirAbierta = async (id: string) => expect(await pregunta(id)).toMatchObject({ amount: '300' })
  /** En «No asistió» nadie ha decidido el dinero, y una app sin D4 no recibe la pregunta: ofrecería «No vino» otra vez (hz:0e9fdf20:D4). */
  const sinDecidirNiPreguntar = async (id: string) =>
    expect([await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id }), await pregunta(id)]).toEqual([true, null])

  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  /** Las cuentas de la cita, también las canceladas: lo que valen, lo «Pagado en línea» que traen (neto) y lo que falta cobrar. */
  const cuentas = async (reservationId: string) => {
    const filas = await prisma.order.findMany({
      where: { venueId, reservationId },
      include: { payments: { where: { status: 'COMPLETED' }, include: { tenderType: { select: { systemKind: true } } } } },
      orderBy: { createdAt: 'asc' },
    })
    return Promise.all(
      filas.map(async o => {
        const [{ falta }] = await prisma.$queryRawUnsafe<Array<{ falta: Prisma.Decimal }>>(
          `SELECT cuenta.falta FROM "Order" o ${sqlLateralDeLaCuenta('o')} WHERE o.id = $1`,
          o.id,
        )
        const enLinea = o.payments.filter(p => p.tenderType?.systemKind === 'RESERVATION_PREPAYMENT')
        return {
          estado: o.status,
          total: Number(o.total),
          enLinea: enLinea.reduce((n, p) => n + Number(p.amount), 0),
          ...(o.status === 'CANCELLED' ? {} : { falta: Number(falta) }),
        }
      }),
    )
  }
  /** Una cuenta entera, renglones y cobros incluidos: para comprobar que nadie la tocó. */
  const cuentaEntera = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, include: { items: true, payments: { orderBy: { id: 'asc' } } } })
  const devueltoEnStripe = (r: Pick<Reservation, 'depositProcessorRef'>) => [...(enStripe.get(r.depositProcessorRef!)?.values() ?? [])]
  /** La bitácora va simulada en toda integración: las acciones de esta cita. */
  const rastros = (id: string) => (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(r => r.entityId === id)
  const DEVUELTO = { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }
  const ANULADA = { estado: 'CANCELLED', total: 350, enLinea: 0 }
  const POR_EL_TOTAL = { estado: 'PENDING', total: 350, enLinea: 0, falta: 350 }
  const DESCONTADA = { estado: 'PENDING', total: 350, enLinea: 300, falta: 50 }
  /** Dónde está el dinero: en la cuenta, en el negocio o de regreso a su tarjeta. Nunca en dos lugares. */
  const dondeQuedo = async (r: Pick<Reservation, 'id'>) => {
    const { status, depositStatus, refundStatus, depositSettledAt, depositProcessorRef } = await leer(r.id)
    return {
      status,
      depositStatus,
      refundStatus,
      saldado: !!depositSettledAt,
      devueltas: devueltoEnStripe({ depositProcessorRef }).length,
      cuentas: await cuentas(r.id),
    }
  }
  const EN_EL_NEGOCIO = { depositStatus: 'PAID', refundStatus: null, saldado: false, devueltas: 0, cuentas: [] as unknown[] }
  const DONDE: Record<Respuesta, object> = {
    NOT_CHARGED: { ...EN_EL_NEGOCIO, status: 'CHECKED_IN', cuentas: [DESCONTADA] },
    CHARGED_REMAINDER: { ...EN_EL_NEGOCIO, status: 'CHECKED_IN', saldado: true },
    CHARGED_ALL: { ...EN_EL_NEGOCIO, ...DEVUELTO, status: 'CHECKED_IN', saldado: true, devueltas: 1 },
    NO_SHOW: { ...EN_EL_NEGOCIO, status: 'NO_SHOW' },
  }
  /** «Devolver anticipo» de la tarjeta, sin contestar la pregunta: no dice nada de la cita ni de la caja. */
  const DEVUELTO_APARTE = { ...DONDE.CHARGED_ALL, saldado: false }

  /** El carrito de la cita, por el total. */
  const vender = (id: string, extra: object = {}) =>
    createOrderWithItems(venueId!, {
      staffId: staffId!,
      source: 'AVOQADO_ANDROID',
      orderType: 'TAKEOUT',
      items: [{ productId, quantity: 1 }],
      externalId: randomUUID(),
      reservationId: id,
      ...extra,
    } as any)

  const alcance = (corePermissions: string[]) =>
    ({
      clientId: 'd1q',
      staffId,
      activeOrg: orgId,
      allowedVenueIds: [venueId],
      scopes: ['mcp:read', 'mcp:write'],
      perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions }]]),
    }) as unknown as McpScope
  const conectar = async (corePermissions: string[]) => {
    const mcpServer = new McpServer({ name: 'd1q', version: '1' })
    registerReservationTools(mcpServer, alcance(corePermissions))
    registerReservationDepositTools(mcpServer, alcance(corePermissions))
    const cliente = new Client({ name: 'd1q', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcpServer.connect(a), cliente.connect(b)])
    return cliente
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST D1Q Org', email: `itest-d1q-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: {
          name: 'ITEST D1Q Venue',
          slug: `itest-d1q-${RUN}`,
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
          email: `itest-d1q-${RUN}@example.test`,
          firstName: 'Recepción',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'OWNER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'OWNER', active: true } },
        },
      })
    ).id
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d1q-${RUN}` } })).id
    productId = (
      await prisma.product.create({
        data: {
          venueId,
          sku: `D1Q-${RUN}`,
          name: 'Corte',
          type: 'APPOINTMENTS_SERVICE',
          duration: 60,
          categoryId,
          price: pesos(350),
        },
      })
    ).id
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
          contactEmail: `itest-d1q-${RUN}@example.test`,
          publicKey: `pk_test_d1q_${RUN}`,
          secretKeyHash: `hash-d1q-${RUN}`,
          providerId,
          providerCredentials: {},
          chargesEnabled: true,
        },
      })
    ).id
    cocineroId = (
      await prisma.staff.create({
        data: {
          email: `itest-d1q-cocina-${RUN}@example.test`,
          firstName: 'Cocina',
          lastName: 'D1',
          organizations: { create: { organizationId: org.id, role: 'MEMBER', isPrimary: true, isActive: true } },
          venues: { create: { venueId, role: 'KITCHEN', active: true } },
        },
      })
    ).id
    mcp = await conectar(['*:*'])
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })

  beforeEach(async () => {
    noAbreLaCuenta = false
    noSeRelee = false
    enMedioDeLlegar = null
    enStripe.clear()
    ;(logAction as jest.Mock).mockClear()
    porWhatsApp.mockReset().mockResolvedValue(undefined)
    // La liga por pagar: Stripe no contesta.
    for (const f of [provider.getPaymentStatus, provider.expireAuthorizationCheckout])
      f.mockReset().mockRejectedValue(new Error('no contestó'))
    await prisma.reservationSettings.update({ where: { venueId }, data: AJUSTES })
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
    await mcp?.close()
    if (server) await new Promise<void>(listo => server.close(() => listo()))
    const step = (fn: () => Promise<unknown>) => fn().catch(e => console.warn('no se pudo limpiar', e))
    if (orgId) await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    if (venueId) {
      await step(() => prisma.moneyAnomaly.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
      await step(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.payment.deleteMany({ where: { venueId } }))
      await step(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
      await step(() => prisma.order.deleteMany({ where: { venueId } }))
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
    for (const id of [staffId, cocineroId].filter(Boolean)) {
      await step(() => prisma.staffOrganization.deleteMany({ where: { staffId: id } }))
      await step(() => prisma.staff.deleteMany({ where: { id } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  /** Marcada «No asistió» por el sistema sin haber pagado; su pago entra después. */
  const pagoDespuesDeNoAsistio = async (extra: Extra = {}) => {
    const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR(), ...extra })
    await markNoShow(venueId!, c.id, 'SYSTEM')
    await paga(c.id)
    ;(logAction as jest.Mock).mockClear()
    return c
  }
  /** Ya llegó, su cuenta nació por el total (Stripe no contestó) y su pago se registró después. */
  const cuentaSinDescontar = async () => {
    const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })
    expect((await llego(c.id)).body).toMatchObject({ orderCreated: true })
    await paga(c.id)
    ;(logAction as jest.Mock).mockClear()
    expect(await cuentas(c.id)).toEqual([POR_EL_TOTAL])
    return { c, cuenta: await prisma.order.findFirstOrThrow({ where: { reservationId: c.id, status: { not: 'CANCELLED' } } }) }
  }
  /** La CAJERA cobró la cuenta entera en efectivo. */
  const cobrarEnCaja = async (orderId: string) => {
    await prisma.payment.create({
      data: {
        venueId: venueId!,
        orderId,
        amount: pesos(350),
        tipAmount: pesos(0),
        feePercentage: pesos(0),
        feeAmount: pesos(0),
        netAmount: pesos(350),
        method: 'CASH',
        status: 'COMPLETED',
      },
    })
    await prisma.order.update({ where: { id: orderId }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })
  }
  const formadas = (id: string, primera: () => Promise<any>, segunda: () => Promise<any>) =>
    formadasEnLaCita(prisma, id, primera, segunda).then(rs => rs.map(r => (r.status === 'fulfilled' ? r.value : r.reason)))

  describe('el sistema ya no marca «No asistió» a quien trae su anticipo sin usar', () => {
    const cuatro = async () => [
      await pagada(EMPEZADA()),
      await pagada({ ...EMPEZADA(), ...SIN_PAGAR() }),
      await pagada({ ...EMPEZADA(), ...SIN_DEPOSITO }),
      await pagada({ ...EMPEZADA(), ...EN_LINEA }),
    ]
    const estados = (cs: Reservation[]) => Promise.all(cs.map(async c => (await leer(c.id)).status))

    it('pagado, sin pagar, sin depósito y depósito en línea: los dos pagados se quedan Confirmados', async () => {
      const citas = await cuatro()
      await reservationAutoNoShowJob.runNow()
      expect(await estados(citas)).toEqual(['CONFIRMED', 'NO_SHOW', 'NO_SHOW', 'CONFIRMED'])
    })

    it('con la tolerancia en 0 no marca a ninguna, como hoy', async () => {
      await ajustar({ noShowGraceMin: 0 })
      const citas = await cuatro()
      await reservationAutoNoShowJob.runNow()
      expect(await estados(citas)).toEqual(['CONFIRMED', 'CONFIRMED', 'CONFIRMED', 'CONFIRMED'])
    })

    it('ya contestada: a quien se le devolvió aparte y no llegó la marca; a quien le cobraron en la caja, no', async () => {
      const [aparte, leCobraronTodo, leCobraronElResto] = [await pagada(EMPEZADA()), await pagada(EMPEZADA()), await pagada(EMPEZADA())]
      expect((await devolver(aparte.id)).status).toBe(200)
      await RESPUESTAS.CHARGED_ALL(leCobraronTodo.id)
      await RESPUESTAS.CHARGED_REMAINDER(leCobraronElResto.id)
      await reservationAutoNoShowJob.runNow()
      expect(await dondeQuedo(aparte)).toEqual({ ...DEVUELTO_APARTE, status: 'NO_SHOW' })
      expect(await dondeQuedo(leCobraronTodo)).toEqual(DONDE.CHARGED_ALL)
      expect(await dondeQuedo(leCobraronElResto)).toEqual(DONDE.CHARGED_REMAINDER)
    })

    describe.each([[false], [true]])('paga justo cuando la tarea la marca (quedarse con el depósito: %s)', forfeitDeposit => {
      const marcar = (c: Reservation) => () => markNoShow(venueId!, c.id, 'SYSTEM', { startsAtVisto: c.startsAt })

      it('entra primero el pago: no se marca, y la pregunta queda abierta', async () => {
        await ajustar({ forfeitDeposit })
        const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })

        const [, marca] = await formadas(c.id, () => paga(c.id), marcar(c))

        expect(marca).toMatchObject({ code: 'DEPOSIT_NEEDS_ANSWER' })
        expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, status: 'CONFIRMED' })
        await seguirAbierta(c.id)
      })

      it('entra primero la marca: «No asistió» con el pago sin retener ni decidir', async () => {
        await ajustar({ forfeitDeposit })
        const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })

        const [, pago] = await formadas(c.id, marcar(c), () => paga(c.id))

        expect(pago).toBe('COBRADA')
        expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, status: 'NO_SHOW' })
        await sinDecidirNiPreguntar(c.id)
      })
    })

    it('el aviso del pago trae una hora anterior al «No asistió» pero se registró después: nadie ha decidido, también en línea', async () => {
      await ajustar({ forfeitDeposit: true })
      const antes = new Date(Date.now() - HORA / 2)
      for (const extra of [{}, EN_LINEA]) {
        const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR(), ...extra })
        await markNoShow(venueId!, c.id, 'SYSTEM')
        expect(await paga(c.id, antes)).toBe('COBRADA')

        const { depositPaidAt, noShowAt } = await leer(c.id)
        expect(depositPaidAt!.getTime()).toBeGreaterThanOrEqual(noShowAt!.getTime())
        expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, status: 'NO_SHOW' })
        await sinDecidirNiPreguntar(c.id)
      }
    })
  })

  describe('«No asistió» vence la liga que seguía abierta', () => {
    const vencidas = () => provider.expireAuthorizationCheckout.mock.calls.map(([, sesion]) => sesion)
    /** La orden a Stripe sale en segundo plano. */
    const hasta = async (cuantas: number) => {
      for (let i = 0; i < 40 && vencidas().length < cuantas; i++) await new Promise(r => setTimeout(r, 50))
    }
    const aMano = async (id: string) => expect((await llamar('post', id, '/no-show')).status).toBe(200)
    const solo = () => reservationAutoNoShowJob.runNow()

    it.each([
      ['a mano', aMano],
      ['solo', solo],
    ])('marcada %s: ya no se puede pagar', async (_quien, marcar) => {
      provider.expireAuthorizationCheckout.mockResolvedValue(undefined)
      const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })
      await marcar(c.id)
      await hasta(1)
      expect((await leer(c.id)).status).toBe('NO_SHOW')
      expect(vencidas()).toEqual([c.checkoutSessionId])
    })

    it('el depósito que se paga al reservar en línea queda como hoy', async () => {
      const [enLinea, suya] = [
        await pagada({ ...EMPEZADA(), ...SIN_PAGAR(), ...EN_LINEA }),
        await pagada({ ...EMPEZADA(), ...SIN_PAGAR() }),
      ]
      for (const c of [enLinea, suya]) await aMano(c.id)
      await hasta(1)
      expect((await leer(enLinea.id)).status).toBe('NO_SHOW')
      expect(vencidas()).toEqual([suya.checkoutSessionId])
    })

    it('si Stripe falla al vencerla, «No asistió» queda marcado igual', async () => {
      provider.expireAuthorizationCheckout.mockRejectedValue(new Error('no contestó'))
      const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })
      await aMano(c.id)
      await hasta(1)
      expect(vencidas()).toEqual([c.checkoutSessionId])
      expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'PENDING' })
    })
  })

  describe('empezada la cita, cancelar pide contestar primero', () => {
    const porMcp = async (c: Reservation) => {
      const args = { venueId, confirmationCode: c.confirmationCode, confirm: true }
      const r = await mcp.callTool({ name: 'cancel_reservation', arguments: args })
      return JSON.parse((r.content as Array<{ text: string }>)[0].text)
    }
    const RUTAS: Array<[string, boolean, (c: Reservation) => Promise<{ ok: boolean; code?: string; message?: string }>]> = [
      [
        'el panel y el POS',
        false,
        async c => {
          const { status, body } = await llamar('delete', c.id)
          return { ok: status === 200, code: body.code, message: body.message }
        },
      ],
      [
        'la lista de la clase',
        true,
        c =>
          removeAttendee(venueId!, c.classSessionId!, c.id, staffId!).then(
            () => ({ ok: true }),
            e => ({ ok: false, code: e.code, message: e.message }),
          ),
      ],
      [
        'el MCP',
        false,
        async c => {
          const r = await porMcp(c)
          return { ok: r.ok, code: r.code, message: r.error }
        },
      ],
    ]
    const enClase = async (hora: Pick<Reservation, 'startsAt' | 'endsAt'>) => {
      const { id } = await prisma.classSession.create({ data: { venueId: venueId!, productId, ...hora, duration: 60, capacity: 10 } })
      return { ...hora, classSessionId: id }
    }
    const PRONTO = () => ({ startsAt: new Date(Date.now() + HORA), endsAt: new Date(Date.now() + 2 * HORA) })

    it.each(RUTAS)('por %s, antes de empezar: cancela y devuelve, como hoy', async (_ruta, clase, cancelarla) => {
      const c = await pagada(clase ? await enClase(PRONTO()) : PRONTO())
      expect(await cancelarla(c)).toMatchObject({ ok: true })
      expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, ...DEVUELTO, status: 'CANCELLED', devueltas: 1 })
    })

    it.each(RUTAS)('por %s, ya empezada: 409 y nada cambia', async (_ruta, clase, cancelarla) => {
      const c = await pagada(clase ? await enClase(EMPEZADA()) : EMPEZADA())
      expect(await cancelarla(c)).toMatchObject({
        ok: false,
        code: 'DEPOSIT_NEEDS_ANSWER',
        message: 'Ana trae $300 de anticipo y su cita ya empezó. Primero di qué pasó en la caja',
      })
      expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, status: 'CONFIRMED' })
    })

    it('de quien no dejó su nombre dice «El cliente», para cualquier giro', async () => {
      const c = await pagada({ ...EMPEZADA(), guestName: null, customerId: null })
      expect((await porMcp(c)).error).toBe('El cliente trae $300 de anticipo y su cita ya empezó. Primero di qué pasó en la caja')
    })

    it.each(RUTAS)('por %s, ya empezada y con el anticipo sin pagar: cancela, como hoy', async (_ruta, clase, cancelarla) => {
      const c = await pagada({ ...(clase ? await enClase(EMPEZADA()) : EMPEZADA()), ...SIN_PAGAR() })
      expect(await cancelarla(c)).toMatchObject({ ok: true })
      expect((await leer(c.id)).status).toBe('CANCELLED')
    })

    it.each<[string, () => Extra]>([
      ['sin depósito', () => SIN_DEPOSITO],
      ['con el depósito que pagó al reservar en línea', () => EN_LINEA],
      ['con el anticipo ya pedido de regreso', () => ({ refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' })],
    ])('%s, ya empezada: el personal cancela como hoy', async (_caso, extra) => {
      const c = await pagada({ ...EMPEZADA(), ...extra() })
      expect((await llamar('delete', c.id)).status).toBe(200)
      expect((await leer(c.id)).status).toBe('CANCELLED')
    })

    it('el pago que entra un instante antes también la detiene; si entra después de cancelada, se devuelve', async () => {
      const [antes, despues] = [await pagada({ ...EMPEZADA(), ...SIN_PAGAR() }), await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })]

      const [, no] = await formadas(
        antes.id,
        () => paga(antes.id),
        () => llamar('delete', antes.id),
      )
      expect(no).toMatchObject({ status: 409, body: { code: 'DEPOSIT_NEEDS_ANSWER' } })
      await seguirAbierta(antes.id)

      const [si, pago] = await formadas(
        despues.id,
        () => llamar('delete', despues.id),
        () => paga(despues.id),
      )
      expect([si.status, pago]).toEqual([200, 'COBRADA_EN_CANCELADA'])
      expect(await leer(despues.id)).toMatchObject({ status: 'CANCELLED', refundStatus: 'PENDING' })
    })

    describe('la CLIENTA, con «Sin mínimo» para cancelar', () => {
      const LLAMA = 'Tu cita ya empezó. Llama al negocio'
      const publica = (c: Reservation, ruta = '') => `/api/v1/public/venues/itest-d1q-${RUN}/reservations/${c.cancelSecret}${ruta}`
      const suFicha = async (c: Reservation) => (await request(server).get(publica(c)).expect(200)).body
      const manda = (c: Reservation, ruta: string, cuerpo: object = {}) =>
        request(server)
          .post(publica(c, ruta))
          .send(cuerpo)
          .then(r => r)
      const manana = () => formatInTimeZone(new Date(Date.now() + 24 * HORA), 'America/Mexico_City', 'yyyy-MM-dd')
      const horarios = (c: Reservation) =>
        request(server)
          .get(publica(c, `/reschedule/availability?date=${manana()}`))
          .then(r => r)

      it('con el anticipo que pidió el personal ya no la cancela ni la cambia, y su página lo dice', async () => {
        const c = await pagada(EMPEZADA())
        const otraHora = { startsAt: new Date(Date.now() + 24 * HORA).toISOString() }

        expect(await suFicha(c)).toMatchObject({
          cancellation: { allowed: false, reason: 'ALREADY_STARTED' },
          reschedule: { allowed: false, reason: 'ALREADY_STARTED' },
        })
        for (const r of [
          await manda(c, '/cancel'),
          await horarios(c),
          await manda(c, '/reschedule/hold', otraHora),
          await manda(c, '/reschedule', otraHora),
        ])
          expect(r).toMatchObject({ status: 400, body: { message: LLAMA, code: 'DEPOSIT_NEEDS_ANSWER' } })
        expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, status: 'CONFIRMED' })
      })

      it('en una clase tampoco', async () => {
        const c = await pagada(await enClase(EMPEZADA()))
        const { classSessionId } = await enClase(PRONTO())
        expect(await manda(c, '/reschedule', { classSessionId })).toMatchObject({
          status: 400,
          body: { message: LLAMA, code: 'DEPOSIT_NEEDS_ANSWER' },
        })
        expect(await dondeQuedo(c)).toEqual({ ...EN_EL_NEGOCIO, status: 'CONFIRMED' })
      })

      it('si su pago entra mientras cancela, tampoco: lo comprueba quien cancela, con la cita tomada', async () => {
        const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })
        const [, no] = await formadas(
          c.id,
          () => paga(c.id),
          () => manda(c, '/cancel'),
        )
        expect(no).toMatchObject({ status: 409, body: { code: 'DEPOSIT_NEEDS_ANSWER', message: LLAMA } })
        await seguirAbierta(c.id)
      })

      it('apartar un horario lo comprueba otra vez con la cita tomada', async () => {
        const c = await pagada(EMPEZADA())
        const aparta = mintRescheduleAppointmentHold({
          venueId: venueId!,
          reservationId: c.id,
          requestedStartsAt: new Date(Date.now() + 24 * HORA),
        })
        await expect(aparta).rejects.toThrow(LLAMA)
      })

      it('antes de empezar la cancela con su devolución; empezada, tampoco con el depósito en línea (hz:0e9fdf20:D4)', async () => {
        const [antes, enLinea] = [await pagada(), await pagada({ ...EMPEZADA(), ...EN_LINEA })]
        expect(await suFicha(antes)).toMatchObject({ cancellation: { allowed: true, reason: null }, reschedule: { allowed: true } })
        expect((await manda(antes, '/cancel')).status).toBe(200)
        expect(await dondeQuedo(antes)).toEqual({ ...EN_EL_NEGOCIO, ...DEVUELTO, status: 'CANCELLED', devueltas: 1 })

        expect(await manda(enLinea, '/cancel')).toMatchObject({ status: 400, body: { message: LLAMA, code: 'DEPOSIT_NEEDS_ANSWER' } })
        expect(await dondeQuedo(enLinea)).toEqual({ ...EN_EL_NEGOCIO, status: 'CONFIRMED' })
      })
    })
  })

  describe('las cuatro respuestas', () => {
    const BITACORA: Record<Respuesta, string[]> = {
      NOT_CHARGED: [],
      CHARGED_REMAINDER: ['RESERVATION_DEPOSIT_SETTLED'],
      CHARGED_ALL: ['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED'],
      NO_SHOW: ['RESERVATION_NO_SHOW'],
    }

    it.each(TODAS)('%s: el dinero queda en un solo lugar, y repetirla es «listo» sin hacer nada otra vez', async cual => {
      const c = await pagada(EMPEZADA())
      await seguirAbierta(c.id)

      for (const vez of ['primera', 'repetida']) {
        const r = await RESPUESTAS[cual](c.id)
        expect([vez, r.status]).toEqual([vez, 200])
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])
        expect(rastros(c.id).map(x => x.action)).toEqual(BITACORA[cual])
        expect(await pregunta(c.id)).toBeNull()
      }
      // La primera es de quien contestó; la devolución ya hecha la anota el sistema.
      for (const r of rastros(c.id).slice(0, 1)) expect(r).toMatchObject({ venueId, staffId, entity: 'Reservation' })
      const llegadas = await prisma.activityLog.count({ where: { entityId: c.id, action: 'RESERVATION_CHECKED_IN' } })
      expect(llegadas).toBe(cual === 'NO_SHOW' ? 0 : 1)
    })

    /** La cita cambió mientras esperaba su turno. */
    const LE_GANARON = 'La reservación ya fue modificada por otro proceso. Recarga e intenta de nuevo.'
    const PAREJAS = TODAS.flatMap(a => TODAS.filter(b => b !== a).map(b => [a, b] as [Respuesta, Respuesta]))

    it.each(PAREJAS)('contestada %s, quien contesta %s recibe lo que contestó la primera', async (primera, segunda) => {
      const c = await pagada(EMPEZADA())
      expect((await RESPUESTAS[primera](c.id)).status).toBe(200)

      // «No vino» no decide sobre el dinero: mientras nadie decida, la caja puede decir que sí vino (hz:0e9fdf20:D4).
      if (primera === 'NO_SHOW') {
        expect((await RESPUESTAS[segunda](c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE[segunda])
        return
      }
      expect(await RESPUESTAS[segunda](c.id)).toMatchObject(YA(primera))

      expect(await dondeQuedo(c)).toEqual(DONDE[primera])
    })

    it.each(PAREJAS)('a la vez, %s formada antes que %s: una gana y el dinero queda en un solo lugar', async (primera, segunda) => {
      const c = await pagada(EMPEZADA())

      const [una, otra] = await formadas(
        c.id,
        () => RESPUESTAS[primera](c.id),
        () => RESPUESTAS[segunda](c.id),
      )

      if (primera === 'NO_SHOW') {
        expect(una.status).toBe(200)
        // «Todavía no le cobramos» la leyó antes de la marca: le dicen que ya está en «No asistió», y al repetirla entra.
        if (segunda === 'NOT_CHARGED') {
          expect(otra).toMatchObject({ status: 409, body: { code: 'RESERVATION_NOT_CHECKINABLE' } })
          expect((await RESPUESTAS.NOT_CHARGED(c.id)).status).toBe(200)
        } else expect(otra.status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE[segunda])
        return
      }
      // «Todavía no le cobramos» marca la llegada y abre la cuenta en dos pasos: quien entra en medio gana y la cuenta no nace.
      const enMedio = primera === 'NOT_CHARGED' && una.status === 409
      const [gano, si, no] = enMedio ? [segunda, otra, una] : [primera, una, otra]
      expect(si.status).toBe(200)
      if (gano === 'NOT_CHARGED' && segunda === 'NO_SHOW' && no.status === 400)
        expect(['RESERVATION_INVALID_TRANSITION', LE_GANARON]).toContain(no.body.code ?? no.body.message) // sin cuenta aún, pero ya llegó
      else expect(no).toMatchObject(YA(gano))
      expect(await dondeQuedo(c)).toEqual(DONDE[gano])
    })

    it.each(TODAS)('dos personas contestan %s a la vez: las dos «listo» y se hace una sola vez', async cual => {
      const c = await pagada(EMPEZADA())
      const dos = await formadas(
        c.id,
        () => RESPUESTAS[cual](c.id),
        () => RESPUESTAS[cual](c.id),
      )
      expect(dos.map(r => r.status)).toEqual([200, 200])
      expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      expect(rastros(c.id).map(x => x.action)).toEqual(BITACORA[cual])
    })

    describe('entre la llegada ya guardada y la apertura de su cuenta', () => {
      it.each<[Respuesta]>([['CHARGED_REMAINDER'], ['CHARGED_ALL']])('%s gana, y la cuenta no nace', async cual => {
        const c = await pagada(EMPEZADA())
        let enMedio: any
        enMedioDeLlegar = async () => (enMedio = await RESPUESTAS[cual](c.id))

        expect(await RESPUESTAS.NOT_CHARGED(c.id)).toMatchObject(YA(cual))

        expect(enMedio.status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      })

      it('NO_SHOW, que ya esperaba su turno, pierde: la cuenta nace con el anticipo descontado', async () => {
        const c = await pagada(EMPEZADA())
        let noVino!: Promise<any>
        enMedioDeLlegar = () => noVino

        const [llegada, no] = await formadas(
          c.id,
          () => RESPUESTAS.NOT_CHARGED(c.id),
          () => (noVino = RESPUESTAS.NO_SHOW(c.id)),
        )

        expect(llegada.status).toBe(200)
        expect(no).toMatchObject({ status: 400, body: { message: LE_GANARON } })
        expect(await dondeQuedo(c)).toEqual(DONDE.NOT_CHARGED)
      })

      it.each<[Respuesta]>([['CHARGED_REMAINDER'], ['CHARGED_ALL']])('%s y un «Llegó» sin el campo: 200, sin cuenta', async cual => {
        const c = await pagada(EMPEZADA())
        enMedioDeLlegar = () => RESPUESTAS[cual](c.id)
        const r = await llego(c.id)
        expect(r).toMatchObject({ status: 200, body: { orderId: null, orderCreated: false, outcome: 'applied' } })
        expect(r.body.orderError).toBeUndefined()
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      })
    })

    it('«Deshacer llegada» borra la respuesta: la pregunta vuelve y se puede contestar otra cosa', async () => {
      for (const primera of ['CHARGED_REMAINDER', 'NOT_CHARGED'] as const) {
        const c = await pagada(EMPEZADA())
        await RESPUESTAS[primera](c.id)
        expect((await deshacer(c.id)).status).toBe(200)
        expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', depositStatus: 'PAID', depositSettledAt: null })
        await seguirAbierta(c.id)

        expect((await RESPUESTAS.NOT_CHARGED(c.id)).body).toMatchObject({ orderCreated: true })
        expect((await cuentas(c.id)).filter(o => o.estado !== 'CANCELLED')).toEqual([DESCONTADA])
      }
    })

    describe('«Le cobramos todo» dice que sí vino; «Devolver anticipo» no', () => {
      it('sin el campo la cita no cambia, y quien conteste otra cosa sabe que ya se pidió devolver', async () => {
        const c = await pagada(EMPEZADA())
        expect((await devolver(c.id)).status).toBe(200)
        expect(rastros(c.id)[0].data).not.toHaveProperty('answer')
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, status: 'CONFIRMED' })

        for (const otra of ['NOT_CHARGED', 'CHARGED_REMAINDER', 'NO_SHOW'] as const)
          expect(await RESPUESTAS[otra](c.id)).toMatchObject({
            status: 409,
            body: {
              code: 'DEPOSIT_ALREADY_ANSWERED',
              message: 'Ya se pidió devolver su anticipo.',
              details: { answer: 'CHARGED_ALL' },
            },
          })
      })

      const SUELTA = ['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED']
      const devueltaAparte = async () => {
        const c = await pagada(EMPEZADA())
        expect((await devolver(c.id)).status).toBe(200)
        return c
      }

      it('ya devuelto aparte, «Le cobramos todo» marca su llegada sin cuenta y no pide otra devolución', async () => {
        const c = await devueltaAparte()
        for (const vez of ['primera', 'repetida']) {
          expect([vez, (await RESPUESTAS.CHARGED_ALL(c.id)).status]).toEqual([vez, 200])
          expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
          expect(rastros(c.id).map(x => x.action)).toEqual([...SUELTA, 'RESERVATION_DEPOSIT_SETTLED'])
        }
        expect(rastros(c.id)[2]).toMatchObject({ venueId, staffId, data: { answer: 'CHARGED_ALL', amount: '300.00' } })
        expect(provider.refund).toHaveBeenCalledTimes(1)

        await reservationAutoNoShowJob.runNow()
        expect((await llego(c.id)).body).toMatchObject({ orderId: null, orderCreated: false })
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
        for (const otra of ['NOT_CHARGED', 'CHARGED_REMAINDER', 'NO_SHOW'] as const)
          expect(await RESPUESTAS[otra](c.id)).toMatchObject(YA('CHARGED_ALL'))
      })

      it('ya devuelto aparte y dos personas contestan «Le cobramos todo» a la vez: una sola llegada', async () => {
        const c = await devueltaAparte()
        const dos = await formadas(
          c.id,
          () => RESPUESTAS.CHARGED_ALL(c.id),
          () => RESPUESTAS.CHARGED_ALL(c.id),
        )
        expect(dos.map(x => x.status)).toEqual([200, 200])
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
        expect(rastros(c.id).map(x => x.action)).toEqual([...SUELTA, 'RESERVATION_DEPOSIT_SETTLED'])
      })

      it('ya devuelto aparte y el sistema la marcó «No asistió»: «Le cobramos todo» la corrige, sin cuenta', async () => {
        const c = await devueltaAparte()
        await reservationAutoNoShowJob.runNow()
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW' })
        jest.mocked(afterNoShowCorrection).mockClear()
        expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
        expect(afterNoShowCorrection).toHaveBeenCalledTimes(1)
      })

      it('su pago entró después de «No asistió» y se lo devolvieron aparte: «Le cobramos todo» también la corrige', async () => {
        const c = await pagoDespuesDeNoAsistio()
        expect((await devolver(c.id)).status).toBe(200)
        expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
      })

      it('en una clase, corregir su «No asistió» diciendo que ya pagó no manda a cobrarla en caja', async () => {
        const pendientes = async (id: string) =>
          (await prisma.reservationNoShowCorrection.findUniqueOrThrow({ where: { reservationId: id } })).pending
        const enClase = async (): Promise<Extra> => {
          const hora = EMPEZADA()
          const { id } = await prisma.classSession.create({
            data: { venueId: venueId!, productId, ...hora, duration: 30, capacity: 10 },
          })
          return { ...hora, classSessionId: id }
        }
        const devuelta = await pagada(await enClase())
        expect((await devolver(devuelta.id)).status).toBe(200)
        await reservationAutoNoShowJob.runNow()
        expect(await leer(devuelta.id)).toMatchObject({ status: 'NO_SHOW' })
        expect((await RESPUESTAS.CHARGED_ALL(devuelta.id)).status).toBe(200)
        expect(await pendientes(devuelta.id)).toEqual([])

        for (const cual of ['CHARGED_ALL', 'CHARGED_REMAINDER'] as const) {
          const tarde = await pagoDespuesDeNoAsistio(await enClase())
          expect((await RESPUESTAS[cual](tarde.id)).status).toBe(200)
          expect([cual, await pendientes(tarde.id)]).toEqual([cual, []])
        }

        // La caja se la cobró y se la devolvió, y su anticipo también: sola, quedaría por cobrar. Lo que acaban de contestar manda.
        for (const contesta of [true, false]) {
          const c = await pagada({ ...(await enClase()), ...SIN_PAGAR() })
          const { id: orderId } = await vender(c.id)
          await cobrarEnCaja(orderId)
          const [cobro] = await prisma.payment.findMany({ where: { orderId } })
          await prisma.payment.create({
            data: {
              ...cobro,
              id: undefined,
              type: 'REFUND',
              amount: pesos(-350),
              netAmount: pesos(-350),
            } as Prisma.PaymentUncheckedCreateInput,
          })
          await paga(c.id)
          expect((await devolver(c.id)).status).toBe(200)
          await markNoShow(venueId!, c.id, 'SYSTEM')
          const r = contesta ? await RESPUESTAS.CHARGED_ALL(c.id) : await llamar('post', c.id, '/no-show/undo')
          expect([contesta, r.status, await pendientes(c.id)]).toEqual([contesta, 200, contesta ? [] : ['CLASS_UNPAID']])
        }
      })

      it('la devolución aparte sigue en camino: «Le cobramos todo» no la manda otra vez', async () => {
        provider.refund.mockRejectedValue(new Error('no contestó'))
        const c = await devueltaAparte()
        const mandadas = provider.refund.mock.calls.length
        expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
        expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', refundStatus: 'PENDING', depositSettledAt: expect.any(Date) })
        expect(provider.refund).toHaveBeenCalledTimes(mandadas)
      })

      it('contestaron «No vino» y luego se lo devolvieron: gana «No vino»', async () => {
        const c = await pagada(EMPEZADA())
        await RESPUESTAS.NO_SHOW(c.id)
        expect((await devolver(c.id)).status).toBe(200)
        for (const otra of ['NOT_CHARGED', 'CHARGED_REMAINDER', 'CHARGED_ALL'] as const)
          expect(await RESPUESTAS[otra](c.id)).toMatchObject(YA('NO_SHOW'))
        expect((await RESPUESTAS.NO_SHOW(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, status: 'NO_SHOW' })
      })

      it('ya devuelto aparte y con su cuenta por el total: «Le cobramos todo» no la toca', async () => {
        const c = await devueltaAparte()
        const { orderId } = (await llego(c.id)).body
        const antes = await cuentaEntera(orderId)
        expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
        expect(await cuentaEntera(orderId)).toEqual(antes)
        expect(await dondeQuedo(c)).toEqual({ ...DONDE.CHARGED_ALL, cuentas: [POR_EL_TOTAL] })
      })

      it('ya contestado, «Devolver anticipo» suelto es su 409 de siempre', async () => {
        const c = await pagada(EMPEZADA())
        await RESPUESTAS.CHARGED_ALL(c.id)
        expect(rastros(c.id)[0]).toMatchObject({ action: 'RESERVATION_DEPOSIT_REFUND_REQUESTED', data: { answer: 'CHARGED_ALL' } })
        expect((await devolver(c.id)).body.code).toBe('DEPOSIT_ALREADY_REFUNDED')
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
      })

      it('«Deshacer llegada»: la devolución sigue, la pregunta no vuelve y «Llegó» abre su cuenta por el total', async () => {
        const c = await pagada(EMPEZADA())
        await RESPUESTAS.CHARGED_ALL(c.id)
        expect((await deshacer(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, status: 'CONFIRMED' })
        expect(await pregunta(c.id)).toBeNull()

        expect((await llego(c.id)).body).toMatchObject({ orderCreated: true })
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, cuentas: [POR_EL_TOTAL] })
      })

      it('su tarjeta rechaza la devolución: la llegada sigue en pie, sin cuenta, y nace su caso', async () => {
        provider.refund.mockRejectedValue(
          Object.assign(new Error('tarjeta cerrada'), { type: 'StripeInvalidRequestError', statusCode: 400 }),
        )
        const c = await pagada(EMPEZADA())
        expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual({ ...DONDE.CHARGED_REMAINDER, refundStatus: 'FAILED' })
        await abrirCasosDeDepositosRechazados()
        expect(await prisma.moneyAnomaly.findMany({ where: { reservationId: c.id }, select: { category: true } })).toEqual([
          { category: 'DEPOSIT_REFUND_FAILED' },
        ])
        expect((await llego(c.id)).body).toMatchObject({ orderId: null, orderCreated: false })
        expect(await cuentas(c.id)).toEqual([])
      })
    })

    describe('antes del día de la cita, en la hora del negocio', () => {
      /** Una zona donde ahora son las `hora`: a las 23, lo de dentro de una hora ya es de mañana. */
      const zonaALas = (hora: number) => {
        const d = ((hora - new Date().getUTCHours() + 9 + 24) % 24) - 9
        return `Etc/GMT${d > 0 ? '-' : '+'}${Math.abs(d)}`
      }
      const enLaZona = (timezone: string) => prisma.venue.update({ where: { id: venueId }, data: { timezone } })
      afterEach(() => enLaZona('America/Mexico_City'))

      it.each<[string, Respuesta, boolean]>([
        ['«Le cobramos sólo lo que faltaba»', 'CHARGED_REMAINDER', false],
        ['«Le cobramos todo»', 'CHARGED_ALL', false],
        ['«Le cobramos todo», ya devuelto aparte', 'CHARGED_ALL', true],
      ])('%s todavía no se contesta; ese día sí', async (_dicho, cual, aparte) => {
        const c = await pagada() // dentro de una hora
        if (aparte) expect((await devolver(c.id)).status).toBe(200)
        const antes = await dondeQuedo(c)

        await enLaZona(zonaALas(23))
        expect(await pregunta(c.id)).toBeNull()
        expect(await RESPUESTAS[cual](c.id)).toMatchObject({
          status: 409,
          body: { code: 'DEPOSIT_QUESTION_NOT_OPEN', message: 'Todavía no es el día de la cita.' },
        })
        expect(await dondeQuedo(c)).toEqual(antes)

        await enLaZona(zonaALas(12))
        if (!aparte) await seguirAbierta(c.id)
        expect((await RESPUESTAS[cual](c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      })

      it('«Devolver anticipo» suelto sí se puede cualquier día', async () => {
        const c = await pagada()
        await enLaZona(zonaALas(23))
        expect((await devolver(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, status: 'CONFIRMED' })
      })
    })

    describe('ya llegó y quedó sin cuenta', () => {
      const sinCuenta = async () => {
        const c = await pagada(EMPEZADA())
        noAbreLaCuenta = true
        expect((await llego(c.id)).body).toMatchObject({ orderId: null, orderError: 'ORDER_CREATION_FAILED' })
        noAbreLaCuenta = false
        return c
      }

      it('la pregunta sale, sin cuenta que enseñar', async () => {
        const c = await sinCuenta()
        expect(await pregunta(c.id)).toMatchObject({ amount: '300', orderWithoutDeposit: null })
      })

      it.each<[Respuesta]>([['NOT_CHARGED'], ['CHARGED_REMAINDER'], ['CHARGED_ALL']])('%s se contesta', async cual => {
        const c = await sinCuenta()
        expect((await RESPUESTAS[cual](c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])
        expect(await pregunta(c.id)).toBeNull()
      })

      it('«Todavía no le cobramos» y abrirla vuelve a fallar: contesta el fallo de siempre, que se puede reintentar', async () => {
        const c = await sinCuenta()
        noAbreLaCuenta = true
        expect(await RESPUESTAS.NOT_CHARGED(c.id)).toMatchObject({
          status: 200,
          body: { orderId: null, orderError: 'ORDER_CREATION_FAILED' },
        })
        await seguirAbierta(c.id)
        noAbreLaCuenta = false
        expect((await RESPUESTAS.NOT_CHARGED(c.id)).body).toMatchObject({ orderCreated: true })
        expect(await dondeQuedo(c)).toEqual(DONDE.NOT_CHARGED)
      })

      it('«Todavía no le cobramos» sin nada que cobrar en una cuenta: dice que no se pudo abrir, no que se canceló', async () => {
        const c = await pagada({ ...EMPEZADA(), productId: null })
        for (const vez of ['primera', 'repetida'])
          expect([vez, await RESPUESTAS.NOT_CHARGED(c.id)]).toMatchObject([
            vez,
            {
              status: 409,
              body: {
                code: 'DEPOSIT_NOT_IN_ORDER',
                message: 'No se pudo abrir su cuenta con el anticipo descontado. Di si ya le cobraron, o devuélvele el anticipo.',
              },
            },
          ])
        expect(await cuentas(c.id)).toEqual([])
        await seguirAbierta(c.id)
      })

      it('«No vino» no: ya llegó', async () => {
        const c = await sinCuenta()
        expect(await RESPUESTAS.NO_SHOW(c.id)).toMatchObject({ status: 400, body: { code: 'RESERVATION_INVALID_TRANSITION' } })
        await seguirAbierta(c.id)
      })
    })

    describe('el pago entró después de «No asistió»', () => {
      it.each(TODAS)('%s se contesta una vez, y las otras reciben lo que contestó', async cual => {
        const c = await pagoDespuesDeNoAsistio()
        await sinDecidirNiPreguntar(c.id)
        jest.mocked(afterNoShowCorrection).mockClear()

        for (const vez of ['primera', 'repetida']) {
          expect([vez, (await RESPUESTAS[cual](c.id)).status]).toEqual([vez, 200])
          expect(await dondeQuedo(c)).toEqual(DONDE[cual])
        }
        // Ya estaba en «No asistió»: contestarlo otra vez no lo registra ni cierra nada (hz:0e9fdf20:D4).
        if (cual === 'NO_SHOW') {
          expect(rastros(c.id)).toEqual([])
          await sinDecidirNiPreguntar(c.id)
          return
        }
        expect(rastros(c.id).map(x => x.action)).toEqual(BITACORA[cual])
        expect(await pregunta(c.id)).toBeNull()
        for (const otra of TODAS.filter(x => x !== cual)) expect(await RESPUESTAS[otra](c.id)).toMatchObject(YA(cual))
        expect(afterNoShowCorrection).toHaveBeenCalledTimes(1) // los avisos de «Sí llegó», una vez
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      })

      it('«No vino» no se queda con el anticipo, aunque el negocio tenga prendido «Perder depósito al cancelar»', async () => {
        await ajustar({ forfeitDeposit: true })
        const c = await pagoDespuesDeNoAsistio()
        const antes = await leer(c.id)
        for (let i = 0; i < 2; i++) expect((await RESPUESTAS.NO_SHOW(c.id)).status).toBe(200)
        expect(await leer(c.id)).toEqual(antes)
        expect(antes).toMatchObject({ status: 'NO_SHOW', depositStatus: 'PAID' })
      })

      it('sin el campo todo sigue igual: «No asistió» otra vez es su 400, «Llegó» su 409 y «Devolver anticipo» lo devuelve', async () => {
        const c = await pagoDespuesDeNoAsistio()
        expect((await llamar('post', c.id, '/no-show')).body.code).toBe('RESERVATION_INVALID_TRANSITION')
        expect((await llego(c.id)).body.code).toBe('RESERVATION_NOT_CHECKINABLE')
        expect((await devolver(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, status: 'NO_SHOW' })
      })

      it('un «No asistió» puesto con el anticipo ya pagado tampoco decide: la caja todavía puede decir que sí vino', async () => {
        const c = await pagada(EMPEZADA())
        expect((await llamar('post', c.id, '/no-show')).status).toBe(200)
        await sinDecidirNiPreguntar(c.id)
        expect((await RESPUESTAS.CHARGED_REMAINDER(c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_REMAINDER)
      })
    })
  })

  describe('ya llegó y su cuenta se abrió sin descontar el anticipo', () => {
    /** «Llegó» y «Todavía no le cobramos» mandan a las dos salidas que sí hay, y ninguna a «Deshacer llegada». */
    const mandaALasDosSalidas = async (id: string, { orderNumber, id: orderId }: { orderNumber: string; id: string }) => {
      for (const toca of [llego, RESPUESTAS.NOT_CHARGED])
        expect(await toca(id)).toMatchObject({
          status: 409,
          body: {
            code: 'DEPOSIT_NOT_IN_ORDER',
            message: `Su cuenta ${orderNumber} no trae el anticipo. Di si ya le cobraron, o devuélvele el anticipo.`,
            details: { orderId, orderNumber },
          },
        })
    }

    it('su servicio pasó a gratis después de pagarlo: no hay de dónde descontarlo, y se pregunta hasta que se devuelve', async () => {
      const c = await pagada(EMPEZADA())
      const precio = (price: number) => prisma.product.update({ where: { id: productId }, data: { price: pesos(price) } })
      await precio(0)
      try {
        expect((await llego(c.id)).status).toBe(200)
        // Mientras siga gratis, deshacer y volver a marcarla abriría otra igual: no se manda a hacerlo.
        await mandaALasDosSalidas(c.id, await prisma.order.findFirstOrThrow({ where: { reservationId: c.id } }))
      } finally {
        await precio(350)
      }
      expect(await cuentas(c.id)).toEqual([{ estado: 'PENDING', total: 0, enLinea: 0, falta: 0 }])
      await seguirAbierta(c.id)
      expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
      expect(await leer(c.id)).toMatchObject(DEVUELTO)
      expect(await pregunta(c.id)).toBeNull()
    })

    it('la pregunta enseña su cuenta', async () => {
      const { c, cuenta } = await cuentaSinDescontar()
      expect(await pregunta(c.id)).toMatchObject({
        amount: '300',
        orderWithoutDeposit: { id: cuenta.id, orderNumber: cuenta.orderNumber },
      })
    })

    it('«Llegó» otra vez, con el campo o sin él: 409 que dice cómo descontarlo; deshacer y volver a marcarla lo descuenta', async () => {
      const { c, cuenta } = await cuentaSinDescontar()
      const antes = await cuentaEntera(cuenta.id)

      for (const toca of [llego, RESPUESTAS.NOT_CHARGED])
        expect(await toca(c.id)).toMatchObject({
          status: 409,
          body: {
            code: 'DEPOSIT_NOT_IN_ORDER',
            message: `Su cuenta ${cuenta.orderNumber} se abrió sin descontar el anticipo. Si todavía no le cobras, toca «Deshacer llegada» y vuelve a marcarla`,
            details: { orderId: cuenta.id, orderNumber: cuenta.orderNumber },
          },
        })
      expect(await cuentaEntera(cuenta.id)).toEqual(antes)

      expect((await deshacer(c.id)).status).toBe(200)
      expect((await llego(c.id)).body).toMatchObject({ orderCreated: true })
      expect(await cuentas(c.id)).toEqual([ANULADA, DESCONTADA])
      expect(await pregunta(c.id)).toBeNull()
    })

    it.each<[Respuesta, object]>([
      ['CHARGED_REMAINDER', { saldado: true, devueltas: 0 }],
      ['CHARGED_ALL', { ...DEVUELTO, saldado: true, devueltas: 1 }],
    ])('%s se contesta y no toca la cuenta', async (cual, queda) => {
      const { c, cuenta } = await cuentaSinDescontar()
      const antes = await cuentaEntera(cuenta.id)
      expect((await RESPUESTAS[cual](c.id)).status).toBe(200)
      expect(await cuentaEntera(cuenta.id)).toEqual(antes)
      expect(await dondeQuedo(c)).toMatchObject({ status: 'CHECKED_IN', ...queda, cuentas: [POR_EL_TOTAL] })
      expect(await pregunta(c.id)).toBeNull()
    })

    it('el kiosco no pregunta nada: contesta «ya llegaste» con su cuenta', async () => {
      const { c, cuenta } = await cuentaSinDescontar()
      const cmd = { venueId: venueId!, reservationId: c.id, actor: { type: 'HUMAN' as const, staffId: staffId! }, now: new Date() }
      expect(await checkInReservationAndOpenOrder({ ...cmd, source: 'KIOSK' })).toMatchObject({ outcome: 'already', orderId: cuenta.id })
    })

    it('si «Deshacer llegada» se va a negar porque la cuenta trae algo más, manda a las dos salidas que sí hay', async () => {
      const { c, cuenta } = await cuentaSinDescontar()
      const agregar = (data: Partial<Prisma.OrderItemUncheckedCreateInput>) =>
        prisma.orderItem.create({
          data: { orderId: cuenta.id, productId, productName: 'Corte', quantity: 1, unitPrice: 350, taxAmount: 0, total: 350, ...data },
        })
      for (const deMas of [{}, { externalId: 'reserva:otra-cita:0' }]) {
        const { id } = await agregar(deMas)
        expect((await deshacer(c.id)).body.code).toBe('CHECK_IN_UNDO_ORDER_HAS_ITEMS')
        for (const toca of [llego, RESPUESTAS.NOT_CHARGED])
          expect(await toca(c.id)).toMatchObject({
            status: 409,
            body: {
              code: 'DEPOSIT_NOT_IN_ORDER',
              message: `Su cuenta ${cuenta.orderNumber} no trae el anticipo y ya no trae sólo lo de la reserva. Di si ya le cobraron, o devuélvele el anticipo.`,
              details: { orderId: cuenta.id, orderNumber: cuenta.orderNumber },
            },
          })
        await prisma.orderItem.delete({ where: { id } })
      }
      expect((await llego(c.id)).body.message).toContain('toca «Deshacer llegada»')
    })

    it('si su clase se canceló después de que llegó, «Deshacer llegada» se va a negar: manda a las otras dos', async () => {
      const hora = EMPEZADA()
      const { id: classSessionId } = await prisma.classSession.create({
        data: { venueId: venueId!, productId, ...hora, duration: 30, capacity: 10 },
      })
      const c = await pagada({ ...hora, ...SIN_PAGAR(), classSessionId })
      expect((await llego(c.id)).body).toMatchObject({ orderCreated: true })
      await prisma.classSession.update({ where: { id: classSessionId }, data: { status: 'CANCELLED' } })
      await paga(c.id)
      expect(await deshacer(c.id)).toMatchObject({
        status: 409,
        body: { code: 'CHECK_IN_UNDO_NOT_APPLICABLE', message: 'La clase se canceló: esta llegada ya no se puede deshacer.' },
      })
      await mandaALasDosSalidas(c.id, await prisma.order.findFirstOrThrow({ where: { reservationId: c.id } }))
      expect((await RESPUESTAS.CHARGED_REMAINDER(c.id)).status).toBe(200)
    })

    it('si su cuenta ya se cobró en la caja, «Deshacer llegada» se va a negar: manda a las otras dos', async () => {
      const { c, cuenta } = await cuentaSinDescontar()
      await cobrarEnCaja(cuenta.id)
      expect((await deshacer(c.id)).body.code).toBe('CHECK_IN_UNDO_HAS_PAYMENT')
      await mandaALasDosSalidas(c.id, cuenta)
      expect((await RESPUESTAS.CHARGED_REMAINDER(c.id)).status).toBe(200)
    })

    it('si la llegada corrigió un «No asistió», «Deshacer llegada» se va a negar: manda a las otras dos', async () => {
      const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })
      await markNoShow(venueId!, c.id, 'SYSTEM')
      expect((await llamar('post', c.id, '/no-show/undo')).status).toBe(200)
      expect((await llego(c.id)).body).toMatchObject({ orderCreated: true })
      await paga(c.id)
      const cuenta = await prisma.order.findFirstOrThrow({ where: { reservationId: c.id } })
      expect(await deshacer(c.id)).toMatchObject({ status: 409, body: { code: 'CHECK_IN_UNDO_NOT_APPLICABLE' } })
      await mandaALasDosSalidas(c.id, cuenta)
      expect((await RESPUESTAS.CHARGED_ALL(c.id)).status).toBe(200)
    })

    it('si la cuenta la hizo la caja antes de que llegara, deshacer no la cambia: manda a las otras dos', async () => {
      const c = await pagada({ ...EMPEZADA(), ...SIN_PAGAR() })
      const { id } = await vender(c.id)
      await paga(c.id)
      const cuenta = await prisma.order.findUniqueOrThrow({ where: { id } })
      await llego(c.id)
      await mandaALasDosSalidas(c.id, cuenta)
    })

    it('si su cuenta se juntó con otra, la pregunta enseña la que la recibió', async () => {
      const { c, cuenta } = await cuentaSinDescontar()
      const destino = await prisma.order.create({
        data: { venueId: venueId!, orderNumber: `D1Q-${alAzar()}`, subtotal: pesos(350), taxAmount: pesos(0), total: pesos(350) },
      })
      await prisma.order.update({ where: { id: cuenta.id }, data: { status: 'CANCELLED', mergedIntoOrderId: destino.id } })
      expect(await pregunta(c.id)).toMatchObject({ orderWithoutDeposit: { id: destino.id, orderNumber: destino.orderNumber } })
      for (const toca of [llego, RESPUESTAS.NOT_CHARGED])
        expect(await toca(c.id)).toMatchObject({
          status: 409,
          body: {
            code: 'DEPOSIT_NOT_IN_ORDER',
            message: `Su cuenta ${destino.orderNumber} se juntó con otra y no trae el anticipo. Di si ya le cobraron, o devuélvele el anticipo.`,
            details: { orderId: destino.id, orderNumber: destino.orderNumber },
          },
        })
      expect((await RESPUESTAS.CHARGED_REMAINDER(c.id)).status).toBe(200)
      expect(await pregunta(c.id)).toBeNull()
    })
  })

  describe('su cuenta trae, o no, el anticipo', () => {
    const conSuCuenta = async () => {
      const c = await pagada(EMPEZADA())
      const { orderId } = (await llego(c.id)).body
      return { c, cuenta: (data: Prisma.OrderUncheckedUpdateInput) => prisma.order.update({ where: { id: orderId }, data }) }
    }

    it('se deshizo la llegada y un cobro tardío revivió la cuenta, ya sin el anticipo: la pregunta sale', async () => {
      const { c, cuenta } = await conSuCuenta()
      expect((await deshacer(c.id)).status).toBe(200)
      const { id: orderId, orderNumber } = await cuenta({ status: 'PENDING' })
      expect(await pregunta(c.id)).toMatchObject({ amount: '300', orderWithoutDeposit: { orderNumber } })

      // «Todavía no le cobramos» marca la llegada, pero no dice «listo» con una cuenta por el total.
      expect(await RESPUESTAS.NOT_CHARGED(c.id)).toMatchObject({
        status: 409,
        body: {
          code: 'DEPOSIT_NOT_IN_ORDER',
          message: expect.stringContaining(`Su cuenta ${orderNumber} se abrió sin descontar el anticipo`),
          details: { orderId, orderNumber },
        },
      })
      expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', depositSettledAt: null })
      await seguirAbierta(c.id)
    })

    it('«Llegó» sin el campo sobre esa misma cuenta contesta 200 con ella, como hoy', async () => {
      const { c, cuenta } = await conSuCuenta()
      await deshacer(c.id)
      const { id: orderId } = await cuenta({ status: 'PENDING' })
      expect(await llego(c.id)).toMatchObject({ status: 200, body: { orderId, orderCreated: false, outcome: 'applied' } })
    })

    it('el negocio la canceló: «Todavía no le cobramos» no abre otra y lo dice; las dos del cobro sí se contestan', async () => {
      for (const cual of ['CHARGED_REMAINDER', 'CHARGED_ALL'] as const) {
        const { c, cuenta } = await conSuCuenta()
        await cuenta({ status: 'CANCELLED' })
        const r = await RESPUESTAS.NOT_CHARGED(c.id)
        expect(r).toMatchObject({
          status: 409,
          body: {
            code: 'DEPOSIT_NOT_IN_ORDER',
            message:
              'Su cuenta se canceló y no se pudo abrir otra con el anticipo descontado. Di si ya le cobraron, o devuélvele el anticipo.',
          },
        })
        expect(r.body.details).toBeUndefined()
        expect((await llego(c.id)).body).toMatchObject({ orderId: null, orderCreated: false, outcome: 'already' }) // sin el campo, como hoy
        await seguirAbierta(c.id)
        expect((await RESPUESTAS[cual](c.id)).status).toBe(200)
        expect(await pregunta(c.id)).toBeNull()
      }
    })

    it('la cancelaron con el anticipo adentro: la pregunta sale; si se juntó con otra, no', async () => {
      const { c, cuenta } = await conSuCuenta()
      await cuenta({ status: 'CANCELLED' })
      await seguirAbierta(c.id)
      const { id: destino } = await prisma.order.create({
        data: { venueId: venueId!, orderNumber: `D1Q-${alAzar()}`, subtotal: pesos(350), taxAmount: pesos(0), total: pesos(350) },
      })
      await cuenta({ mergedIntoOrderId: destino })
      expect(await pregunta(c.id)).toBeNull()
    })
  })

  describe('ya completada', () => {
    const completar = (c: Reservation) => prisma.reservation.update({ where: { id: c.id }, data: { status: 'COMPLETED' } })

    it('repetir «Todavía no le cobramos» es «listo», sin otra cuenta', async () => {
      const c = await pagada(EMPEZADA())
      await RESPUESTAS.NOT_CHARGED(c.id)
      await completar(c)
      expect(await RESPUESTAS.NOT_CHARGED(c.id)).toMatchObject({ status: 200, body: { outcome: 'already' } })
      expect(await dondeQuedo(c)).toEqual({ ...DONDE.NOT_CHARGED, status: 'COMPLETED' })
    })

    it('con la pregunta abierta: «Llegó» ya no se puede, y las dos del cobro se contestan sin cambiarla de estado', async () => {
      for (const cual of ['CHARGED_REMAINDER', 'CHARGED_ALL'] as const) {
        const { c } = await cuentaSinDescontar()
        await completar(c)
        expect((await RESPUESTAS.NOT_CHARGED(c.id)).body.code).toBe('RESERVATION_NOT_CHECKINABLE')
        await seguirAbierta(c.id)
        expect((await RESPUESTAS[cual](c.id)).status).toBe(200)
        expect(await dondeQuedo(c)).toEqual({ ...DONDE[cual], status: 'COMPLETED', cuentas: [POR_EL_TOTAL] })
      }
    })
  })

  describe.each<[Respuesta]>([['CHARGED_REMAINDER'], ['CHARGED_ALL']])('contestada %s, la caja no la cobra otra vez', cual => {
    const NO = {
      code: 'DEPOSIT_ALREADY_SETTLED',
      message: 'Ya dijeron que esta cita se cobró en la caja. Si falta cobrar algo más, hazlo en una venta aparte, sin ligarla a la cita',
    }
    const contestada = async () => {
      const c = await pagada(EMPEZADA())
      expect(await rechazoDeCobrarLaCita(venueId!, c.id)).toMatchObject({ code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
      expect((await RESPUESTAS[cual](c.id)).status).toBe(200)
      return c
    }
    const casos = (reservationId: string) => prisma.moneyAnomaly.findMany({ where: { reservationId } })

    it('en línea: lo dice al abrir el cobro y al crear la venta, y sin ligarla sí se vende', async () => {
      const c = await contestada()
      expect(await rechazoDeCobrarLaCita(venueId!, c.id)).toEqual(NO)
      await expect(vender(c.id)).rejects.toMatchObject({ statusCode: 409, ...NO })
      expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      expect(await casos(c.id)).toEqual([])
      expect(await vender(c.id, { reservationId: undefined })).toMatchObject({ id: expect.any(String) })
    })

    it('de la cola sin red y sin dinero («Pagar después»): se rechaza sin abrir un caso', async () => {
      const c = await contestada()
      await expect(vender(c.id, { isOfflineReplay: true, payLater: true })).rejects.toMatchObject({ statusCode: 400, ...NO })
      expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      expect(await casos(c.id)).toEqual([])
    })

    it('de la cola con el dinero ya recibido: no nace otra cuenta y queda UN caso que dice qué revisar, aunque la mande dos veces', async () => {
      const c = await contestada()
      const deLaCola = { isOfflineReplay: true, payLater: false, metodoDePago: 'CASH', externalId: randomUUID() }
      for (let i = 0; i < 2; i++) await expect(vender(c.id, deLaCola)).rejects.toMatchObject({ statusCode: 400, ...NO })
      expect(await dondeQuedo(c)).toEqual(DONDE[cual])
      expect(await casos(c.id)).toEqual([
        expect.objectContaining({
          category: 'MONEY_ON_APPOINTMENT_WITH_ANOTHER_ORDER',
          expectedState: {
            motivo:
              'Esta cita ya se había marcado como cobrada en la caja y llegó otro cobro hecho sin internet: si se le cobró dos veces, devuélvele',
          },
          observedState: expect.objectContaining({ externalId: deLaCola.externalId, metodoDePago: 'CASH' }),
        }),
      ])
    })

    it('tras «Deshacer llegada» vuelve a poderse cobrar', async () => {
      const c = await contestada()
      expect((await deshacer(c.id)).status).toBe(200)
      const rechazo = await rechazoDeCobrarLaCita(venueId!, c.id)
      // Con el anticipo en el negocio, por su llegada, que lo descuenta; ya devuelto, también desde el carrito y por el total.
      if (cual === 'CHARGED_REMAINDER') expect(rechazo).toMatchObject({ code: 'RESERVATION_PREPAYMENT_NEEDS_CHECK_IN' })
      else {
        expect(rechazo).toBeNull()
        await vender(c.id)
        expect(await cuentas(c.id)).toMatchObject([{ total: 350, enLinea: 0, falta: 350 }])
      }
    })
  })

  describe('la ficha', () => {
    it('trae la pregunta desde el día de la cita, en la zona del negocio', async () => {
      const zona = 'America/Mexico_City'
      const dia = (d: Date) => formatInTimeZone(d, zona, 'yyyy-MM-dd')
      const hoy = await pagada(EMPEZADA())
      const pasado = await pagada({ startsAt: new Date(Date.now() + 48 * HORA), endsAt: new Date(Date.now() + 49 * HORA) })
      expect(await pregunta(hoy.id)).toEqual({
        amount: '300',
        since: fromZonedTime(`${dia(hoy.startsAt)}T00:00:00.000`, zona).toISOString(),
        orderWithoutDeposit: null,
      })
      expect(await pregunta(pasado.id)).toBeNull()
    })

    it('todavía no empieza, pero es hoy: también', async () => {
      const startsAt = new Date(venueEndOfDay('America/Mexico_City', new Date()).getTime() - 1000)
      const c = await pagada({ startsAt, endsAt: new Date(startsAt.getTime() + HORA) })
      await seguirAbierta(c.id)
    })

    it.each<[string, () => Extra]>([
      ['sin pagar', SIN_PAGAR],
      ['sin depósito', () => SIN_DEPOSITO],
      ['en disputa', () => ({ depositStatus: 'DISPUTED' })],
      ['con su devolución pedida, aunque haya fallado', () => ({ refundStatus: 'FAILED' })],
      ['cancelada', () => ({ status: 'CANCELLED' })],
    ])('no la trae: %s', async (_caso, extra) => {
      const c = await pagada({ ...EMPEZADA(), ...extra() })
      expect(await pregunta(c.id)).toBeNull()
    })
  })

  describe('sin la fecha del personal, y el campo donde no hay pregunta', () => {
    it('el depósito en línea se contesta con lo de siempre', async () => {
      const [llega, devuelve, falta, saldado] = [
        await pagada({ ...EMPEZADA(), ...EN_LINEA }),
        await pagada({ ...EMPEZADA(), ...EN_LINEA }),
        await pagada({ ...EMPEZADA(), ...EN_LINEA }),
        await pagada({ ...EMPEZADA(), ...EN_LINEA }),
      ]
      expect((await RESPUESTAS.NOT_CHARGED(llega.id)).body).toMatchObject({ outcome: 'applied', orderCreated: true })
      expect(await cuentas(llega.id)).toEqual([DESCONTADA])
      expect((await RESPUESTAS.CHARGED_ALL(devuelve.id)).status).toBe(200)
      expect(await dondeQuedo(devuelve)).toEqual(DONDE.CHARGED_ALL)
      expect((await RESPUESTAS.NO_SHOW(falta.id)).status).toBe(200)
      // hz:0e9fdf20:D4: su dinero tampoco se había decidido.
      expect((await RESPUESTAS.CHARGED_REMAINDER(saldado.id)).status).toBe(200)
      expect(await dondeQuedo(saldado)).toEqual(DONDE.CHARGED_REMAINDER)
    })

    it.each<[string, () => Extra]>([
      ['sin pagar', SIN_PAGAR],
      ['sin depósito', () => SIN_DEPOSITO],
      ['cancelada', () => ({ status: 'CANCELLED' })],
    ])('«Le cobramos sólo lo que faltaba» sobre una %s: 409 y nada cambia', async (_caso, extra) => {
      const c = await pagada({ ...EMPEZADA(), ...extra() })
      const antes = await leer(c.id)
      expect(await RESPUESTAS.CHARGED_REMAINDER(c.id)).toMatchObject({ status: 409, body: { code: 'DEPOSIT_QUESTION_NOT_OPEN' } })
      expect(await leer(c.id)).toEqual(antes)
    })

    it('un depósito en línea pagado después de «No asistió»: «No vino» otra vez es «listo», y no se retiene solo', async () => {
      await ajustar({ forfeitDeposit: true })
      const noShowAt = new Date(Date.now() - HORA / 2)
      const c = await pagada({ ...EMPEZADA(), ...EN_LINEA, status: 'NO_SHOW', noShowAt, depositPaidAt: new Date() })
      expect((await RESPUESTAS.NO_SHOW(c.id)).status).toBe(200)
      expect(await leer(c.id)).toEqual(c)
    })
  })

  it('«Le cobramos sólo lo que faltaba» pide el permiso de cambiar citas, y es de este negocio', async () => {
    const c = await pagada(EMPEZADA())
    const cocina = { sub: cocineroId, rol: 'KITCHEN' }
    expect((await llamar('post', c.id, '/deposit-request/settled', {}, cocina)).status).toBe(403)
    expect((await llamar('post', 'cmnoexiste0000000000000000', '/deposit-request/settled')).status).toBe(404)
    await seguirAbierta(c.id)
    expect((await RESPUESTAS.CHARGED_REMAINDER(c.id)).body).toEqual({
      reservation: expect.objectContaining({ id: c.id, status: 'CHECKED_IN', depositQuestion: null }),
    })
  })

  describe('por el MCP: la misma operación que la ruta, en dos pasos', () => {
    type Cita = Pick<Reservation, 'id' | 'confirmationCode'>
    const tool = async (name: string, c: Cita, args: object, cliente = mcp, local = venueId) => {
      const r: any = await cliente.callTool({ name, arguments: { venueId: local, confirmationCode: c.confirmationCode, ...args } })
      if (r.isError) throw new Error(r.content[0].text)
      return JSON.parse(r.content[0].text)
    }
    const contesta = (c: Cita, answer: string, mas: object = {}) => tool('answer_reservation_deposit', c, { answer, ...mas })
    const pide = (c: Cita, action: string, mas: object = {}) => tool('request_reservation_deposit', c, { action, ...mas })
    const COMO: Record<Respuesta, string> = {
      NOT_CHARGED: 'not_charged',
      CHARGED_REMAINDER: 'charged_remainder',
      CHARGED_ALL: 'charged_all',
      NO_SHOW: 'no_show',
    }
    /** Todo lo que una tool podría escribir o mandar. */
    const foto = async ({ id }: Cita) => ({
      cita: await leer(id),
      cuentas: await prisma.order.findMany({
        where: { venueId, reservationId: id },
        include: { items: true, payments: { orderBy: { id: 'asc' } } },
        orderBy: { id: 'asc' },
      }),
      bitacora: await prisma.activityLog.count({ where: { venueId } }),
      rastros: rastros(id).length,
      devoluciones: provider.refund.mock.calls.length,
      whatsapp: porWhatsApp.mock.calls.length,
    })
    /** Se niega, no da token y no deja nada. */
    const seNiega = async (c: Cita, hace: () => Promise<any>, con: object) => {
      const antes = await foto(c)
      const r = await hace()
      expect(r).toMatchObject({ ok: false, ...con })
      expect(r.confirmationToken).toBeUndefined()
      expect(await foto(c)).toEqual(antes)
      return r
    }
    const OTRA_VISTA = {
      code: 'DEPOSIT_CONFIRMATION_INVALID',
      error: expect.stringMatching(/^Esta vez no se hizo nada nuevo: .*vista previa nueva/),
    }
    /** El «sí» ya no se puede: contesta el SERVIDOR, con su código, y no hay vista previa que pedir. */
    const YA_NO = (code: string, mas: object = {}) => ({
      code,
      error: expect.stringMatching(/^Esta vez no se hizo nada nuevo\. (?!.*vista previa)/),
      ...mas,
    })
    /** El «sí» repetido, porque se perdió la respuesta del primero: dice que ya estaba y no hace nada más. */
    const yaEstaba = async (c: Cita, hace: () => Promise<any>, con: object) => {
      const antes = await foto(c)
      const r = await hace()
      expect(r).toMatchObject({ ok: true, alreadyDone: true, message: expect.stringMatching(/esta vez no se hizo nada nuevo/), ...con })
      expect(await foto(c)).toEqual(antes)
      return r
    }
    const vistaDe = async (c: Cita, hace: (mas?: object) => Promise<any>) => {
      const antes = await foto(c)
      const vista = await hace()
      expect(vista).toMatchObject({ ok: false, requiresConfirmation: true, confirmationToken: expect.any(String), expiresInSeconds: 600 })
      expect(await foto(c)).toEqual(antes)
      return { ...vista, si: () => hace({ confirmationToken: vista.confirmationToken }) }
    }

    describe('answer_reservation_deposit', () => {
      it.each(TODAS)('%s: sin el «sí» no escribe nada; con él, deja lo mismo que la ruta; repetido, nada más', async cual => {
        const c = await pagada(EMPEZADA())
        const vista = await vistaDe(c, mas => contesta(c, COMO[cual], mas))
        expect(vista).toMatchObject({ depositRequestedByStaff: true, depositQuestion: { amount: 300, orderWithoutDeposit: null } })

        const hecho = await vista.si()
        expect(hecho).toMatchObject({ ok: true, depositRequestedByStaff: true, depositPayable: { ok: false }, depositQuestion: null })
        expect(await dondeQuedo(c)).toEqual(DONDE[cual])

        const despues = await foto(c)
        expect(await vista.si()).toMatchObject({ ok: true, alreadyDone: true, message: expect.stringMatching(DICHO[cual]) })
        expect(await foto(c)).toEqual(despues)
        // «No vino» no decide sobre el dinero: la caja todavía puede decir que sí vino (hz:0e9fdf20:D4).
        for (const otra of TODAS.filter(o => o !== cual))
          if (cual === 'NO_SHOW') await vistaDe(c, () => contesta(c, COMO[otra]))
          else
            await seNiega(c, () => contesta(c, COMO[otra]), { code: 'DEPOSIT_ALREADY_ANSWERED', error: expect.stringMatching(DICHO[cual]) })
      })

      it('dice en llano qué pasa con el dinero', async () => {
        const c = await pagada(EMPEZADA())
        const dice = async (cual: string) => (await contesta(c, cual)).preview.whatHappens
        expect(await dice('charged_all')).toContain(
          'Se le regresan $300 a su tarjeta. Sólo si ya pagó completo, sin que se los descontaran.',
        )
        expect(await dice('charged_remainder')).toMatch(/ya le cobraron sólo lo que faltaba: sus \$300 se quedan en el negocio/)
        expect(await dice('not_charged')).toMatch(/Se marca su llegada y se abre su cuenta con los \$300 ya descontados/)
        for (const forfeitDeposit of [false, true]) {
          await ajustar({ forfeitDeposit })
          expect(await dice('no_show')).toMatch(/Sus \$300 quedan por decidir: después contesta refund o keep\./)
        }
        expect(await dice('refund')).toContain('Se le regresan $300 a su tarjeta.')
        for (const cual of [...Object.values(COMO), 'refund']) expect(await dice(cual)).toContain(`Cita ${c.confirmationCode} de Ana`)
      })

      it('«No vino» con la política de quedárselo: no se lo queda solo, y lo dice', async () => {
        await ajustar({ forfeitDeposit: true })
        const c = await pagada(EMPEZADA())
        expect(await (await vistaDe(c, mas => contesta(c, 'no_show', mas))).si()).toMatchObject({
          ok: true,
          depositStatus: 'PAID',
          message: 'Listo: quedó como «No se presentó». Sus $300 quedan por decidir: después contesta refund o keep.',
        })
      })

      it.each<[string, (c: Reservation) => Promise<unknown>, object]>([
        [
          'otra persona contesta',
          c => RESPUESTAS.CHARGED_REMAINDER(c.id),
          YA_NO('DEPOSIT_ALREADY_ANSWERED', { details: { answer: 'CHARGED_REMAINDER' } }),
        ],
        ['otra persona marca la llegada', c => llego(c.id), YA_NO('DEPOSIT_ALREADY_ANSWERED', { details: { answer: 'NOT_CHARGED' } })],
        ['se la devuelven aparte', c => devolver(c.id), OTRA_VISTA],
        [
          'la mueven de hora',
          c => prisma.reservation.update({ where: { id: c.id }, data: { startsAt: new Date(c.startsAt.getTime() - HORA / 2) } }),
          OTRA_VISTA,
        ],
      ])('entre la vista previa y el «sí» %s: no se hace, y dice por qué', async (_que, pasa, porque) => {
        const c = await pagada(EMPEZADA())
        const vista = await vistaDe(c, mas => contesta(c, 'charged_all', mas))
        await pasa(c)
        await seNiega(c, vista.si, porque)
      })

      it('el «sí» de otra respuesta o de otra cita no vale', async () => {
        const [c, otra] = [await pagada(EMPEZADA()), await pagada(EMPEZADA())]
        const { confirmationToken } = await contesta(c, 'charged_remainder')
        await seNiega(c, () => contesta(c, 'charged_all', { confirmationToken }), OTRA_VISTA)
        await seNiega(c, () => contesta(c, 'refund', { confirmationToken }), OTRA_VISTA)
        await seNiega(otra, () => contesta(otra, 'charged_remainder', { confirmationToken }), OTRA_VISTA)
        await seNiega(c, () => pide(c, 'remove', { confirmationToken }), YA_NO('DEPOSIT_ALREADY_PAID'))
        await seNiega(c, () => contesta(c, 'charged_remainder', { confirmationToken: `${confirmationToken}x` }), OTRA_VISTA)
        expect(await contesta(c, 'charged_remainder', { confirmationToken })).toMatchObject({ ok: true })
      })

      it('dos «sí» a la vez con respuestas distintas: gana una', async () => {
        const c = await pagada(EMPEZADA())
        const [todo, falta] = [
          await vistaDe(c, m => contesta(c, 'charged_all', m)),
          await vistaDe(c, m => contesta(c, 'charged_remainder', m)),
        ]
        const r = await Promise.all([todo.si(), falta.si()])
        expect(r.filter(x => x.ok)).toHaveLength(1)
        expect(await dondeQuedo(c)).toEqual(DONDE[r[0].ok ? 'CHARGED_ALL' : 'CHARGED_REMAINDER'])
      })

      it('«Todavía no le cobramos» y su cuenta no se pudo abrir: no dice «listo», dice qué hacer, y repetirlo la abre', async () => {
        const c = await pagada(EMPEZADA())
        noAbreLaCuenta = true
        const r = await (await vistaDe(c, mas => contesta(c, 'not_charged', mas))).si()
        expect(r).toMatchObject({ ok: false, code: 'ORDER_CREATION_FAILED', status: 'CHECKED_IN', depositQuestion: { amount: 300 } })
        expect(r.error).toMatch(/Su llegada quedó marcada, pero su cuenta no quedó lista/)
        noAbreLaCuenta = false
        const otra = await vistaDe(c, mas => contesta(c, 'not_charged', mas))
        expect(otra.preview.whatHappens).not.toMatch(/marca su llegada/)
        expect(await otra.si()).toMatchObject({ ok: true, orderId: expect.any(String) })
        expect(await dondeQuedo(c)).toEqual(DONDE.NOT_CHARGED)
      })

      it('ya tiene una cuenta sin el anticipo: «Todavía no le cobramos» se niega desde la vista previa; las del cobro la nombran', async () => {
        const { c, cuenta } = await cuentaSinDescontar()
        const r = await seNiega(c, () => contesta(c, 'not_charged'), { code: 'DEPOSIT_NOT_IN_ORDER' })
        expect(r).toMatchObject({
          error: expect.stringContaining(cuenta.orderNumber),
          depositQuestion: { orderWithoutDeposit: cuenta.orderNumber },
        })
        await seNiega(c, () => contesta(c, 'no_show'), {
          code: 'RESERVATION_INVALID_TRANSITION',
          error: expect.stringContaining('«Llegó»'),
        })
        expect((await contesta(c, 'charged_all')).message).toContain(`Sólo si ya pagó completa su cuenta ${cuenta.orderNumber}.`)
        await prisma.order.update({ where: { id: cuenta.id }, data: { status: 'CANCELLED' } })
        await seNiega(c, () => contesta(c, 'not_charged'), { code: 'DEPOSIT_NOT_IN_ORDER', error: expect.stringMatching(/se canceló/) })
      })

      it.each([
        ['sin servicio', async () => null],
        [
          'con su servicio ya en $0',
          async () =>
            (await prisma.product.create({ data: { venueId: venueId!, sku: alAzar(), name: 'Gratis', categoryId, price: 0 } })).id,
        ],
      ])('%s no hay cuenta de dónde descontarlo: «Todavía no le cobramos» se niega antes de marcar su llegada', async (_caso, cual) => {
        const c = await pagada({ ...EMPEZADA(), productId: await cual() })
        await seNiega(c, () => contesta(c, 'not_charged'), {
          code: 'DEPOSIT_NOT_IN_ORDER',
          error: 'No se pudo abrir su cuenta con el anticipo descontado. Di si ya le cobraron, o devuélvele el anticipo.',
        })
        expect((await contesta(c, 'charged_all')).confirmationToken).toEqual(expect.any(String))
      })

      it('su pago entró después de «No asistió»: las de la caja se pueden, y dejan lo mismo que la ruta; «No vino» ya estaba', async () => {
        const yaEstabaAsi = await pagoDespuesDeNoAsistio()
        const antes = await foto(yaEstabaAsi)
        expect(await contesta(yaEstabaAsi, 'no_show')).toMatchObject({
          ok: true,
          alreadyDone: true,
          message: 'Ya contestaron que no vino. Sus $300 quedan por decidir: después contesta refund o keep.',
        })
        expect(await foto(yaEstabaAsi)).toEqual(antes)
        for (const cual of TODAS.filter(x => x !== 'NO_SHOW')) {
          const c = await pagoDespuesDeNoAsistio()
          expect(await (await vistaDe(c, mas => contesta(c, COMO[cual], mas))).si()).toMatchObject({ ok: true, depositQuestion: null })
          expect(await dondeQuedo(c)).toEqual(DONDE[cual])
        }
      })

      it.each<[string, () => Extra]>([
        ['sin pagar', SIN_PAGAR],
        ['sin depósito', () => SIN_DEPOSITO],
        ['de otro día', () => ({ startsAt: new Date(Date.now() + 48 * HORA), endsAt: new Date(Date.now() + 49 * HORA) })],
      ])('no hay nada que contestar, %s: se niega en las cuatro y la cita no cambia', async (_caso, extra) => {
        const c = await pagada({ ...EMPEZADA(), ...extra() })
        for (const cual of TODAS) await seNiega(c, () => contesta(c, COMO[cual]), { error: expect.any(String) })
      })

      it('devolver: sin contestar la pregunta, una sola vez, y como la ruta', async () => {
        const c = await pagada(EMPEZADA())
        const vista = await vistaDe(c, mas => contesta(c, 'refund', mas))
        expect(await vista.si()).toMatchObject({ ok: true, depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
        expect(await dondeQuedo(c)).toEqual({ ...DEVUELTO_APARTE, status: 'CONFIRMED' })
        await yaEstaba(c, vista.si, { refundStatus: 'SUCCEEDED', message: expect.stringMatching(/nada nuevo: se le regresaron \$300/) })
        await seNiega(c, () => contesta(c, 'refund'), { code: 'DEPOSIT_ALREADY_REFUNDED' })

        const luego = await vistaDe(c, mas => contesta(c, 'charged_all', mas))
        expect(luego.message).toMatch(/Sus \$300 ya van de regreso/)
        expect(await luego.si()).toMatchObject({ ok: true })
        expect(await dondeQuedo(c)).toEqual(DONDE.CHARGED_ALL)
      })

      it('el «sí» de devolver, si otra persona contestó «Le cobramos todo»: no es lo mismo, y dice qué contestó el SERVIDOR', async () => {
        const c = await pagada(EMPEZADA())
        const vista = await vistaDe(c, mas => contesta(c, 'refund', mas))
        await RESPUESTAS.CHARGED_ALL(c.id)
        const r = await seNiega(c, vista.si, YA_NO('DEPOSIT_ALREADY_REFUNDED', { refundStatus: 'SUCCEEDED' }))
        expect(r.alreadyDone).toBeUndefined()
      })

      it('devolver con su cuenta abierta: dice cuál se cancela; con otro cobro adentro, se niega ahí mismo', async () => {
        const [c, cobrada] = [await pagada(EMPEZADA()), await pagada(EMPEZADA())]
        for (const una of [c, cobrada]) await llego(una.id)
        const [suya, conCobro] = await Promise.all(
          [c, cobrada].map(una => prisma.order.findFirstOrThrow({ where: { reservationId: una.id } })),
        )
        const vista = await vistaDe(c, mas => contesta(c, 'refund', mas))
        expect(vista.message).toContain(`Su cuenta ${suya.orderNumber}, que ya los descontaba, se cancela`)
        expect(await vista.si()).toMatchObject({ ok: true })
        expect((await dondeQuedo(c)).cuentas).toEqual([ANULADA])

        await prisma.payment.create({
          data: {
            venueId: venueId!,
            orderId: conCobro.id,
            amount: 20,
            tipAmount: 0,
            method: 'CASH',
            status: 'COMPLETED',
            feePercentage: 0,
            feeAmount: 0,
            netAmount: 20,
          },
        })
        await seNiega(cobrada, () => contesta(cobrada, 'refund'), { code: 'DEPOSIT_ORDER_HAS_PAYMENT' })
      })

      it.each(['refund', 'charged_all'])('%s: si la devolución no sale, no dice que ya la tiene, tampoco repetido', async cual => {
        const c = await pagada(EMPEZADA())
        provider.refund.mockResolvedValue({ refundId: 're_no', status: 'FAILED', metadata: {} })
        const vista = await vistaDe(c, mas => contesta(c, cual, mas))
        const NO_SALIO = { ok: false, code: 'DEPOSIT_REFUND_FAILED', refundStatus: 'FAILED' }
        for (const r of [await vista.si(), await vista.si()]) expect(r).toMatchObject(NO_SALIO)
        await seNiega(c, () => contesta(c, cual), { refundStatus: 'FAILED' })
        const lenta = await pagada(EMPEZADA())
        provider.refund.mockRejectedValue(new Error('no contestó'))
        const pide = await vistaDe(lenta, mas => contesta(lenta, cual, mas))
        const PEDIDA = { refundStatus: 'PENDING', message: expect.stringMatching(/quedó pedida\. Todavía no sale/) }
        expect(await pide.si()).toMatchObject({ ok: true, ...PEDIDA })
        await yaEstaba(lenta, pide.si, PEDIDA)
      })

      it.each(['refund', 'charged_all'])('%s y después no se puede leer la cita: no dice si salió, manda a la ficha', async cual => {
        const c = await pagada(EMPEZADA())
        const vista = await vistaDe(c, mas => contesta(c, cual, mas))
        const manda = provider.refund.getMockImplementation()!
        provider.refund.mockImplementationOnce(async (...a: Parameters<typeof manda>) => {
          noSeRelee = true
          return manda(...a)
        })
        expect(await vista.si()).toEqual({
          ok: true,
          message: 'Listo: la devolución de $300 quedó pedida; revisa su estado en la ficha de la cita.',
        })
        noSeRelee = false
        expect(await leer(c.id)).toMatchObject(DEVUELTO)
      })

      it('«No vino» y después no se puede leer la cita: no dice de quién es el anticipo, manda a la ficha', async () => {
        await ajustar({ forfeitDeposit: true })
        const c = await pagada(EMPEZADA())
        const vista = await vistaDe(c, mas => contesta(c, 'no_show', mas))
        ;(logAction as jest.Mock).mockImplementation(() => void (noSeRelee = true))
        const r = await vista.si()
        ;(logAction as jest.Mock).mockReset()
        expect(r).toEqual({ ok: true, message: 'Listo: quedó como «No se presentó». Revisa en la ficha de la cita qué pasó con sus $300.' })
        noSeRelee = false
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', depositStatus: 'PAID' })
      })
    })

    describe('request_reservation_deposit', () => {
      const conTelefono = (extra: Extra = {}) => pagada({ ...SIN_DEPOSITO, guestPhone: '5512345678', ...extra })

      it('pedir: sin el «sí» no escribe ni manda nada; con él, una sola vez', async () => {
        const c = await conTelefono()
        const vista = await vistaDe(c, mas => pide(c, 'request', { amount: 300, sendWhatsApp: true, ...mas }))
        expect(vista.message).toContain('Se le pide un anticipo de $300.')
        expect(vista.message).toContain('5678')
        expect(vista.message).not.toContain('5512345678')
        expect(await vista.si()).toMatchObject({
          ok: true,
          depositRequestedByStaff: true,
          depositPayable: { ok: true },
          depositQuestion: null,
          depositAmount: 300,
          depositStatus: 'PENDING',
          whatsapp: 'SENT',
          payUrl: expect.stringMatching(/^https?:/),
        })
        expect(porWhatsApp).toHaveBeenCalledTimes(1)
        await yaEstaba(c, vista.si, {
          depositAmount: 300,
          payUrl: expect.stringMatching(/^https?:/),
          message: expect.stringMatching(/se le pidió un anticipo de \$300\. Se le mandó la liga por WhatsApp\./),
        })
        await seNiega(c, () => pide(c, 'request', { amount: 300 }), { code: 'DEPOSIT_ALREADY_REQUESTED' })
      })

      it('el «sí» de pedir repetido dice cómo va: si la liga no se mandó, y si ya lo pagó', async () => {
        const c = await conTelefono()
        const vista = await vistaDe(c, mas => pide(c, 'request', { amount: 300, ...mas }))
        await vista.si()
        await yaEstaba(c, vista.si, { message: expect.stringMatching(/No aparece que se le haya mandado la liga: pásasela tú\./) })
        await prisma.reservation.update({ where: { id: c.id }, data: { depositStatus: 'PAID', depositPaidAt: new Date() } })
        await yaEstaba(c, vista.si, { depositStatus: 'PAID', payUrl: null, message: expect.stringMatching(/Ya está pagado\./) })
      })

      it('dos veces el mismo «sí» de pedir a la vez: se pide una vez y las dos contestan que quedó', async () => {
        const c = await conTelefono()
        const vista = await vistaDe(c, mas => pide(c, 'request', { amount: 300, sendWhatsApp: true, ...mas }))
        const r = await Promise.all([vista.si(), vista.si()])
        expect(r.map(x => x.ok)).toEqual([true, true])
        expect(r.filter(x => x.alreadyDone)).toHaveLength(1)
        expect(porWhatsApp).toHaveBeenCalledTimes(1)
      })

      it('si ya se pidió otro importe, el «sí» no es lo mismo: contesta lo del SERVIDOR', async () => {
        const c = await conTelefono()
        const vista = await vistaDe(c, mas => pide(c, 'request', { amount: 300, ...mas }))
        await llamar('post', c.id, '/deposit-request', { amount: 200 })
        const r = await seNiega(c, vista.si, YA_NO('DEPOSIT_ALREADY_REQUESTED', { depositAmount: 200 }))
        expect(r.error).toContain('Ya se pidió un anticipo de $200')
        expect(r.alreadyDone).toBeUndefined()
      })

      it('el «sí» de pedir ya no sirve si después se quitó: ni se pide otra vez ni sale otro WhatsApp', async () => {
        const c = await conTelefono()
        const vista = await vistaDe(c, mas => pide(c, 'request', { amount: 300, sendWhatsApp: true, ...mas }))
        await vista.si()
        await (await vistaDe(c, mas => pide(c, 'remove', mas))).si()
        await seNiega(c, vista.si, OTRA_VISTA)
        expect(porWhatsApp).toHaveBeenCalledTimes(1)
      })

      it('la liga vigente se ve sin mandar nada: viaja en toda respuesta mientras haya algo que pagar', async () => {
        const c = await conTelefono(PEDIDO())
        const payUrl = (await llamar('get', c.id)).body.depositPayUrl
        expect(payUrl).toMatch(/^https?:/)
        for (const hace of [() => pide(c, 'resend'), () => pide(c, 'request', { amount: 300 }), () => contesta(c, 'refund')])
          expect(await hace()).toMatchObject({ ok: false, payUrl })
        expect(porWhatsApp).not.toHaveBeenCalled()
        expect(await contesta(await pagada(EMPEZADA()), 'refund')).toMatchObject({ requiresConfirmation: true, payUrl: null })
        expect(await pide(await conTelefono(), 'remove')).toMatchObject({ payUrl: null })
      })

      it('la vista previa deja en el log que se deshizo, con el negocio y la cita', async () => {
        const c = await conTelefono()
        ;(logger.info as jest.Mock).mockClear()
        await pide(c, 'request', { amount: 300 })
        expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('se deshizo'), { venueId, reservationId: c.id })
      })

      it('la bitácora lleva una entrada por lo que se hizo, con su procedencia', async () => {
        const c = await conTelefono()
        await (await vistaDe(c, mas => pide(c, 'request', { amount: 300, sendWhatsApp: true, ...mas }))).si()
        await (await vistaDe(c, mas => pide(c, 'remove', mas))).si()
        expect(rastros(c.id).map(r => [r.action, r.data.source])).toEqual([
          ['RESERVATION_DEPOSIT_REQUESTED', 'customer-mcp'],
          ['RESERVATION_DEPOSIT_LINK_SENT', 'customer-mcp'],
          ['RESERVATION_DEPOSIT_REQUEST_REMOVED', 'customer-mcp'],
        ])
        const [falta, todo, devuelta, todavia] = [
          await pagada(EMPEZADA()),
          await pagada(EMPEZADA()),
          await pagada(EMPEZADA()),
          await pagada(EMPEZADA()),
        ]
        await (await vistaDe(falta, mas => contesta(falta, 'charged_remainder', mas))).si()
        await (await vistaDe(todo, mas => contesta(todo, 'charged_all', mas))).si()
        await (await vistaDe(devuelta, mas => contesta(devuelta, 'refund', mas))).si()
        await (await vistaDe(todavia, mas => contesta(todavia, 'not_charged', mas))).si()
        const deLaPersona = (id: string) =>
          rastros(id)
            .filter(r => r.staffId === staffId)
            .map(r => [r.action, r.data.source])
        expect(deLaPersona(falta.id)).toEqual([['RESERVATION_DEPOSIT_SETTLED', 'customer-mcp']])
        expect(deLaPersona(todo.id)).toEqual([['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'customer-mcp']])
        expect(deLaPersona(devuelta.id)).toEqual([['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'customer-mcp']])
        expect(deLaPersona(todavia.id)).toEqual([['RESERVATION_DEPOSIT_ANSWERED', 'customer-mcp']])
        const respuestas = (id: string) => rastros(id).filter(r => r.action === 'RESERVATION_DEPOSIT_ANSWERED')
        const LA = (c: Cita, answer: Respuesta, mas: object = {}) => ({
          staffId,
          venueId,
          data: { confirmationCode: c.confirmationCode, answer, source: 'customer-mcp', mcpClientId: 'd1q', ...mas },
        })

        const noVino = await pagada(EMPEZADA())
        await (await vistaDe(noVino, mas => contesta(noVino, 'no_show', mas))).si()
        expect(respuestas(noVino.id)).toEqual([expect.objectContaining(LA(noVino, 'NO_SHOW'))])

        // Contestó y su llegada quedó marcada: se anota aunque su cuenta no se haya podido abrir, y dice que faltó.
        const sinAbrir = await pagada(EMPEZADA())
        noAbreLaCuenta = true
        await (await vistaDe(sinAbrir, mas => contesta(sinAbrir, 'not_charged', mas))).si()
        expect(respuestas(sinAbrir.id)).toEqual([
          expect.objectContaining(LA(sinAbrir, 'NOT_CHARGED', { orderError: 'ORDER_CREATION_FAILED' })),
        ])
      })

      it('sin importe lo pregunta; de más o de menos se niega con el texto de la ruta', async () => {
        const c = await conTelefono()
        await seNiega(c, () => pide(c, 'request'), { needsInput: true, field: 'amount' })
        await seNiega(c, () => pide(c, 'request', { amount: 351 }), {
          code: 'DEPOSIT_ABOVE_TOTAL',
          error: 'El anticipo no puede pasar de $350, que es lo que va a cobrar la cita.',
        })
        await seNiega(c, () => pide(c, 'request', { amount: 1 }), { code: 'CARD_AMOUNT_OUT_OF_RANGE' })
        await seNiega(c, () => pide(c, 'request', { amount: 100.555 }), { error: expect.stringMatching(/2 decimales/) })
      })

      it('el «sí» de otro importe, o de mandarla por WhatsApp, no vale', async () => {
        const c = await conTelefono()
        const { confirmationToken } = await pide(c, 'request', { amount: 300 })
        await seNiega(c, () => pide(c, 'request', { amount: 200, confirmationToken }), OTRA_VISTA)
        await seNiega(c, () => pide(c, 'request', { amount: 300, sendWhatsApp: true, confirmationToken }), OTRA_VISTA)
      })

      it('sin teléfono: al pedir lo dice y da la liga; reenviar se niega', async () => {
        const c = await conTelefono({ guestPhone: null })
        const vista = await vistaDe(c, mas => pide(c, 'request', { amount: 300, sendWhatsApp: true, ...mas }))
        expect(vista.message).toMatch(/no tiene teléfono/i)
        expect(await vista.si()).toMatchObject({ ok: true, whatsapp: 'NO_PHONE', payUrl: expect.any(String) })
        await seNiega(c, () => pide(c, 'resend'), { code: 'NO_PHONE' })
      })

      it('reenviar: una vez por «sí»; si WhatsApp falla, no dice que salió y el mismo «sí» lo reintenta', async () => {
        const c = await conTelefono(PEDIDO())
        const vista = await vistaDe(c, mas => pide(c, 'resend', mas))
        porWhatsApp.mockRejectedValueOnce(new Error('no contestó'))
        expect(await vista.si()).toMatchObject({ ok: false, whatsapp: 'FAILED', payUrl: expect.any(String) })
        expect(await vista.si()).toMatchObject({ ok: true, whatsapp: 'SENT' })
        // Si se perdió esa respuesta: no sale otra, y se ve a qué hora salió, también en la vista previa para mandarla de nuevo a propósito.
        const { depositLinkSentAt } = await leer(c.id)
        const salio = (como: string) => formatInTimeZone(depositLinkSentAt!, 'America/Mexico_City', como, { locale: es })
        await seNiega(c, vista.si, { ...OTRA_VISTA, depositLinkSentLocal: salio('yyyy-MM-dd HH:mm') })
        expect(porWhatsApp).toHaveBeenCalledTimes(2)
        const deNuevo = await vistaDe(c, mas => pide(c, 'resend', mas))
        expect(vista.message).not.toContain('La última vez')
        expect(deNuevo.message).toContain(`La última vez salió el ${salio('EEE d MMM, HH:mm')}.`)
        expect(await deNuevo.si()).toMatchObject({ ok: true, whatsapp: 'SENT' })
      })

      it('quitar; y si ella lo paga entre la vista previa y el «sí», no se quita y dice que ya lo pagó', async () => {
        const [c, pagadaAMedias] = [await conTelefono(PEDIDO()), await conTelefono(PEDIDO())]
        const quita = await vistaDe(c, mas => pide(c, 'remove', mas))
        expect(quita.message).toContain('Se quita el anticipo de $300')
        expect(await quita.si()).toMatchObject({ ok: true, depositRequestedByStaff: false, depositStatus: null, payUrl: null })
        await yaEstaba(c, quita.si, { depositStatus: null, message: expect.stringMatching(/no trae un anticipo pedido/) })
        await seNiega(c, () => pide(c, 'remove'), { code: 'DEPOSIT_NOT_REMOVABLE' })

        const vista = await vistaDe(pagadaAMedias, mas => pide(pagadaAMedias, 'remove', mas))
        await prisma.reservation.update({
          where: { id: pagadaAMedias.id },
          data: {
            depositStatus: 'PAID',
            depositPaidAt: new Date(),
            depositProcessorRef: `pi_d1q_${RUN}_${alAzar()}`,
            ecommerceMerchantId: merchantId,
          },
        })
        const r = await seNiega(pagadaAMedias, vista.si, YA_NO('DEPOSIT_ALREADY_PAID'))
        expect(r.error).toContain('El cliente ya lo pagó')
        await seNiega(pagadaAMedias, () => pide(pagadaAMedias, 'remove'), { code: 'DEPOSIT_ALREADY_PAID' })
        await seNiega(pagadaAMedias, () => pide(pagadaAMedias, 'resend'), { code: 'DEPOSIT_NOT_PAYABLE' })
      })

      it.each(['remove', 'resend'])('D23 · %s: si después del «sí» la caja pidió otro anticipo, ése no se toca', async action => {
        const c = await conTelefono(PEDIDO())
        const vista = await vistaDe(c, mas => pide(c, action, mas))
        const otro = { depositAmount: pesos(200), depositRequestedAt: new Date(Date.now() + 1_000) }
        // De quién viene la escritura se lee ya con el «sí» revisado, justo antes de hacerla.
        const enMedio = jest.spyOn(prisma.mcpOAuthClient, 'findUnique').mockImplementationOnce((async () => {
          await prisma.reservation.update({ where: { id: c.id }, data: otro })
          return null
        }) as any)
        const r = await vista.si()
        expect(enMedio).toHaveBeenCalled()
        enMedio.mockRestore()
        expect(r).toMatchObject({ ok: false, code: 'DEPOSIT_REQUEST_CHANGED', depositAmount: 200, depositStatus: 'PENDING' })
        expect(await leer(c.id)).toMatchObject(otro)
        expect(porWhatsApp).not.toHaveBeenCalled()
      })

      it('el depósito que se paga al reservar en línea no se pide, ni se quita, ni se reenvía', async () => {
        const c = await conTelefono({ ...PEDIDO(), ...EN_LINEA })
        await seNiega(c, () => pide(c, 'request', { amount: 300 }), { code: 'DEPOSIT_ALREADY_REQUESTED', depositRequestedByStaff: false })
        await seNiega(c, () => pide(c, 'remove'), { code: 'DEPOSIT_NOT_REMOVABLE' })
        await seNiega(c, () => pide(c, 'resend'), { code: 'DEPOSIT_NOT_PAYABLE' })
      })
    })

    it('cada acción pide el permiso de su ruta, y el negocio es el suyo', async () => {
      const soloCambia = await conectar(['reservations:read', 'reservations:update'])
      const soloCancela = await conectar(['reservations:read', 'reservations:cancel'])
      const c = await pagada({ ...EMPEZADA(), ...SIN_DEPOSITO })
      const intenta = (args: { action: string } | { answer: string }, cliente: Client, local?: string) =>
        tool('action' in args ? 'request_reservation_deposit' : 'answer_reservation_deposit', c, args, cliente, local)
      const DE_CAMBIAR = [
        ...['request', 'remove', 'resend'].map(action => ({ action, amount: 100 })),
        ...['not_charged', 'charged_remainder', 'no_show'].map(answer => ({ answer })),
      ]
      const DE_CANCELAR = ['charged_all', 'refund'].map(answer => ({ answer }))
      for (const args of DE_CAMBIAR) {
        await expect(intenta(args, soloCancela)).rejects.toThrow('Missing permission reservations:update')
        expect((await intenta(args, soloCambia)).ok).toBe(false)
      }
      for (const args of DE_CANCELAR) {
        await expect(intenta(args, soloCambia)).rejects.toThrow('Missing permission reservations:cancel')
        expect((await intenta(args, soloCancela)).ok).toBe(false)
      }
      for (const args of [...DE_CAMBIAR, ...DE_CANCELAR]) {
        await expect(intenta(args, mcp, 'cmotronegocio000000000000')).rejects.toThrow('not in your scope')
        const nadie = { id: c.id, confirmationCode: 'RES-NOEXISTE' }
        const nombre = 'action' in args ? 'request_reservation_deposit' : 'answer_reservation_deposit'
        expect(await tool(nombre, nadie, args)).toMatchObject({ ok: false, error: expect.stringContaining('RES-NOEXISTE') })
      }
      await Promise.all([soloCambia.close(), soloCancela.close()])
    })

    it('la cita cambió de clase: dice cuál es la de hoy', async () => {
      const [vieja, hoy] = [await pagada(EMPEZADA()), await pagada(EMPEZADA())]
      await prisma.reservation.update({ where: { id: vieja.id }, data: { changedToReservationId: hoy.id, status: 'CANCELLED' } })
      for (const hace of [() => contesta(vieja, 'refund'), () => pide(vieja, 'remove')])
        await seNiega(vieja, hace, { code: 'RESERVATION_CHANGED', details: { confirmationCode: hoy.confirmationCode } })
    })

    it('por el catálogo libre, como en producción: el token de la tool llega y vuelve tal cual', async () => {
      const c = await pagada(EMPEZADA())
      const catalogo = await conectarPorElCatalogo(s => registerReservationDepositTools(s, alcance(['*:*'])), alcance(['*:*']))
      const args = { venueId, confirmationCode: c.confirmationCode, answer: 'charged_remainder' }
      const { confirmationToken } = await catalogo.call('answer_reservation_deposit', args)
      expect(await catalogo.call('answer_reservation_deposit', { ...args, confirmationToken })).toMatchObject({ ok: true })
      await catalogo.close()
    })
  })
})
