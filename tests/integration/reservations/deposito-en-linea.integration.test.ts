/**
 * Integration (REAL DB) — hz:0e9fdf20:D4: el depósito que el CLIENTE paga al reservar en línea. El sistema ya no decide solo qué se hace
 * con ese dinero. Un `describe` por tarea del plan. Stripe va simulado; la base es real.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

const provider = {
  createCheckoutSession: jest.fn(),
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  listRefunds: jest.fn(),
  getRefund: jest.fn(),
  listAccountRefunds: jest.fn(),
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
import { corraMigracion } from '../../__helpers__/corraMigracion'
import { listaExacta } from '../../__helpers__/listaExacta'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'
import type { Server } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma, type Reservation, type StaffRole } from '@prisma/client'
import { es } from 'date-fns/locale'
import { formatInTimeZone } from 'date-fns-tz'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { createClassReservation } from '@/controllers/public/reservation.public.controller'
import { reservationAutoNoShowJob } from '@/jobs/reservation-auto-no-show.job'
import type { McpScope } from '@/mcp/scope'
import { registerReservationDepositTools } from '@/mcp/tools/reservationDeposits'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { logAction } from '@/services/dashboard/activity-log.service'
import * as reservas from '@/services/dashboard/reservation.dashboard.service'
import { sqlLateralDeLaCuenta } from '@/services/dashboard/salesSummaryPoblacion'
import { abrirCasosDeAnticiposSinRespuesta } from '@/services/moneyCases/anticiposSinRespuesta'
import { CATEGORIA_COBRO_EN_CANCELADA, registrarCobroDelDeposito } from '@/services/payments/cobroDelDeposito'
import { CATEGORIA_DEVUELTO_POR_FUERA, registrarDevolucionesPorFuera } from '@/services/payments/devolucionesPorFuera'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { checkInByIdentifier, consumeKioskCheckInChallenge, createKioskCheckInChallenge } from '@/services/reservation/kioskCheckIn.service'
import { consumeKioskQr, issueKioskQrKey, kioskQrSecret, signKioskQr } from '@/services/reservation/kioskQr.service'
import emailService from '@/services/email.service'
import * as avisos from '@/services/reservation/avisosDeClase'
import { soltarClasesSinLiga } from '@/services/reservation/claseSinLiga'
import * as decisiones from '@/services/reservation/decisionDelDeposito'
import { depositoSinDecidir } from '@/services/reservation/preguntaDelAnticipo'
import { ETIQUETA_LLEGADA_DESHECHA } from '@/services/reservation/reservationPrepaymentPredicates'
import * as whatsapp from '@/services/whatsapp.service'
import { venueStartOfDay } from '@/utils/datetime'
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
/** Los cobros de $300 de los que el negocio devolvió $150 desde su PROPIO Stripe, y cómo va esa devolución. */
const porFuera = new Map<string, Devolucion['status']>()

const cobro = (hoy: string, enLaCita: string, precioVariable = false) => ({ v: 1, total: '800.00', hoy, enLaCita, precioVariable })

describe('D4 · el depósito que se paga al reservar en línea (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let staffId: string | undefined
  /** $800. */
  let servicioId: string
  /** $250. */
  let claseId: string
  let categoryId: string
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
  /** Se queda con lo de quien cancela con menos de 2 horas. */
  const PRENDIDO = { forfeitDeposit: true, minHoursBeforeCancel: 2 }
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
  /** Empieza dentro de `horas`; negativas, ya empezó. */
  const EN = (horas: number): Extra => {
    const [startsAt, endsAt] = [hace(-horas * HORA), hace(-(horas + 1) * HORA)]
    return { startsAt, endsAt, blockedEndsAt: endsAt }
  }
  /** El dinero sigue ahí: ni retenido ni devolviéndose. */
  const INTACTO = { depositStatus: 'PAID', refundStatus: null, depositSettledAt: null }
  const NO_ASISTIO = (): Extra => ({ ...EN_LINEA(), ...EMPEZADA(), status: 'NO_SHOW', noShowAt: hace(HORA / 4) })
  /** Una hora antes de empezar. */
  const CANCELADA = (): Extra => ({ ...EN_LINEA(), status: 'CANCELLED', cancelledAt: new Date() })
  const CANCELADA_TARDE = (): Extra => ({ ...CANCELADA(), ...EMPEZADA(), cancelledAt: hace(HORA / 4) })
  const RETENIDO: Extra = { depositStatus: 'FORFEITED' }
  const PEDIDA = (): Extra => ({ refundStatus: 'PENDING', refundRequestedAt: new Date() })
  const DESCONTADO = (): Extra => ({ status: 'CHECKED_IN', checkedInAt: hace(HORA), depositSettledAt: hace(HORA) })
  const DEVUELTO = { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }
  const devoluciones = (c: Reservation) => [...(enStripe.get(c.depositProcessorRef!)?.values() ?? [])]
  const producto = async (name: string, price: number, type: 'APPOINTMENTS_SERVICE' | 'CLASS' = 'APPOINTMENTS_SERVICE') =>
    (
      await prisma.product.create({
        data: { venueId: venueId!, sku: `D4-${name}-${RUN}`, name, type, duration: 60, categoryId, price: pesos(price) },
      })
    ).id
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
  /** Una clase de $250 para 1, pagada en línea. */
  const clasePagada = async (extra: Extra = {}, dias = 2) => {
    const { id: classSessionId, startsAt, endsAt } = await sesion(dias)
    const completa = { v: 1, total: '250.00', hoy: '250.00', enLaCita: '0.00', precioVariable: false }
    const enLinea = { ...PAGO_TODO(), depositAmount: pesos(250), cobroAceptado: completa }
    return mk({ ...enLinea, productId: claseId, classSessionId, startsAt, endsAt, blockedEndsAt: endsAt, ...extra })
  }
  /** Una cuenta de $800 que hizo la caja, sin lo que pagó en línea. */
  const cuentaDeLaCaja = (reservationId: string | null, extra: Partial<Prisma.OrderUncheckedCreateInput> = {}) =>
    prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `D4-${alAzar()}`,
        type: 'TAKEOUT',
        source: 'TPV',
        subtotal: 800,
        taxAmount: 0,
        total: 800,
        remainingBalance: 800,
        reservationId,
        ...extra,
      },
    })
  /** Ya llegó, y su cuenta no trae lo que pagó en línea. */
  const sinSuDeposito = async (extra: Extra) => {
    const { id } = await mk({ ...extra, status: 'CHECKED_IN', checkedInAt: hace(HORA) })
    return { id, orderId: (await cuentaDeLaCaja(id)).id }
  }
  const leer = (id: string) => prisma.reservation.findUniqueOrThrow({ where: { id } })
  /** Sus cuentas, también las canceladas: lo que valen, lo «Pagado en línea» que traen (neto) y lo que falta cobrar. */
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
          id: o.id,
          total: Number(o.total),
          enLinea: enLinea.reduce((n, p) => n + Number(p.amount), 0),
          ...(o.status === 'CANCELLED' ? { estado: o.status } : { falta: Number(falta) }),
        }
      }),
    )
  }
  /** La página del CLIENTE. */
  const publica = (c: Pick<Reservation, 'cancelSecret'>, ruta = '') =>
    `/api/v1/public/venues/itest-d4-${RUN}/reservations/${c.cancelSecret}${ruta}`
  const suPagina = async (c: Pick<Reservation, 'cancelSecret'>) => (await request(server).get(publica(c)).expect(200)).body
  let visitante = 0
  /** Lo que el CLIENTE manda desde la página. Cada petición, otro visitante: el tope público es por IP. */
  const enLaPagina = async (ruta: string, cuerpo: object) =>
    request(server)
      .post(`/api/v1/public/venues/itest-d4-${RUN}/reservations${ruta}`)
      .set('cf-connecting-ip', `10.81.0.${++visitante}`)
      .send(cuerpo)
  const pide = (
    metodo: 'get' | 'post' | 'put' | 'delete',
    url: string,
    cuerpo: object = {},
    quien = staffId,
    role: StaffRole = 'OWNER',
  ) => {
    const token = jwt.sign({ sub: quien, orgId, venueId, role }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
    const agente = request(server)
    return agente[metodo](url)
      .set('Authorization', `Bearer ${token}`)
      .send(cuerpo)
      .then(r => r)
  }
  /** RECEPCIÓN, desde el panel. */
  const llamar = (metodo: 'get' | 'post' | 'put' | 'delete', id: string, ruta = '', cuerpo: object = {}) =>
    pide(metodo, `/api/v1/dashboard/venues/${venueId}/reservations/${id}${ruta}`, cuerpo)
  /** Un MESERO que puede cambiar citas, no cancelarlas. */
  const conMesero = async (prueba: (mesero: string) => Promise<void>) => {
    const { id: mesero } = await prisma.staff.create({
      data: {
        email: `itest-d4-mesero-${RUN}-${alAzar()}@example.test`,
        firstName: 'Mesero',
        lastName: 'D4',
        organizations: { create: { organizationId: orgId!, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId: venueId!, role: 'WAITER', active: true } },
      },
    })
    await prisma.venueRolePermission.create({
      data: { venueId: venueId!, role: 'WAITER', modifiedBy: staffId!, ...listaExacta('WAITER', ['reservations:update']) },
    })
    try {
      await prueba(mesero)
    } finally {
      await prisma.venueRolePermission.deleteMany({ where: { venueId } })
      await prisma.staffVenue.deleteMany({ where: { staffId: mesero } })
      await prisma.staffOrganization.deleteMany({ where: { staffId: mesero } })
      await prisma.staff.delete({ where: { id: mesero } })
    }
  }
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
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `d4-${RUN}` } })).id
    servicioId = await producto('Tinte', 800)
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
          providerMerchantId: `acct_d4_${RUN}`,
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
    porFuera.clear()
    ;(logAction as jest.Mock).mockClear()
    await ajustar(AJUSTES)
    // La liga por pagar: Stripe no contesta.
    for (const f of [provider.createCheckoutSession, provider.getPaymentStatus, provider.expireAuthorizationCheckout])
      f.mockReset().mockRejectedValue(new Error('no contestó'))
    provider.listRefunds.mockReset().mockImplementation(async (_comercio, pi: string) => [...(enStripe.get(pi)?.values() ?? [])])
    provider.getRefund.mockReset().mockImplementation(async (_comercio, refundId: string) => {
      for (const suyas of enStripe.values()) for (const d of suyas.values()) if (d.refundId === refundId) return d
      throw new Error('esa devolución no existe')
    })
    provider.listAccountRefunds.mockReset().mockImplementation(async () =>
      [...porFuera].map(([paymentIntentId, status]) => ({
        refundId: `re_fuera_${paymentIntentId}`,
        status,
        amountCents: 15_000,
        failureReason: null,
        createdAt: new Date(),
        paymentIntentId,
        chargeAmountCents: 30_000,
        chargeRefundedCents: 15_000,
        metadata: {},
      })),
    )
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
      await step(() => prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskCheckInChallenge.deleteMany({ where: { venueId } }))
      await step(() => prisma.kioskQrKey.deleteMany({ where: { venueId } }))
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
    /** El alta pública, para 2 personas. */
    const reservar = async (
      o: { ajustes?: object; conComercio?: boolean; saldo?: { id: string; customerId: string }; aPagarHoyEsperado?: number } = {},
    ) => {
      const { id: classSessionId } = await sesion(2)
      const datos = { guestName: 'Ana', guestPhone: '5512345678', partySize: 2, aPagarHoyEsperado: o.aPagarHoyEsperado }
      const cuerpo = { classSessionId, ...datos, creditItemBalanceId: o.saldo?.id }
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

    describe('el DUEÑO cambia el precio con la página abierta', () => {
      const lugares = { spots: ['t1', 't2'].map(id => ({ id, enabled: true })) }
      beforeEach(async () => {
        await ajustar({ publicBookingEnabled: true })
        provider.createCheckoutSession.mockImplementation(async () => ({ id: `cs_d4_${RUN}_${alAzar()}`, url: 'https://pagar.test/clase' }))
      })
      afterEach(() => prisma.product.update({ where: { id: claseId }, data: { price: pesos(250), layoutConfig: Prisma.DbNull } }))

      it.each<[string, object, number, number]>([
        ['una persona', { partySize: 1 }, 325, 400],
        ['dos lugares del mapa', { spotIds: ['t1', 't2'] }, 650, 800],
        ['dos lugares, y vio el precio de uno', { spotIds: ['t1', 't2'] }, 400, 800],
        ['y su página todavía decía «Pagas en el estudio»', { partySize: 1 }, 0, 400],
      ])('🔴 de $325 a $400, %s: se le avisa y no se aparta nada; con lo que ya vio, pasa', async (_caso, cuantos, vio, hoy) => {
        await prisma.product.update({ where: { id: claseId }, data: { price: pesos(400), layoutConfig: lugares } })
        const { id: classSessionId } = await sesion(2)
        const pedir = (aPagarHoyEsperado: number) =>
          enLaPagina('', { classSessionId, guestName: 'Ana', guestPhone: '5512345678', ...cuantos, aPagarHoyEsperado })
        const suyas = () => prisma.reservation.findMany({ where: { classSessionId }, select: { depositAmount: true } })

        expect(await pedir(vio)).toMatchObject({
          status: 409,
          body: {
            code: 'APPOINTMENT_AMOUNT_CHANGED',
            message: `Lo que pagas hoy cambió: ahora son $${hoy}.00. Revisa el importe y vuelve a confirmar tu reserva.`,
            details: { cobro: { aPagarHoy: hoy, aPagarEnLaCita: 0, total: hoy, precioVariable: false, forma: 'EN_LINEA' } },
          },
        })
        expect(await suyas()).toEqual([])
        expect(provider.createCheckoutSession).not.toHaveBeenCalled()

        expect(await pedir(hoy)).toMatchObject({ status: 201, body: { checkoutUrl: 'https://pagar.test/clase' } })
        expect(await suyas()).toEqual([{ depositAmount: pesos(hoy) }])
        expect(provider.createCheckoutSession.mock.calls.map(([, p]) => p.amount)).toEqual([hoy * 100])
      })

      it.each<[string, number, object]>([
        ['el mismo precio', 325, { aPagarHoyEsperado: 975 }],
        ['el mismo precio, con centavos', 110.1, { aPagarHoyEsperado: 330.3 }],
        // 325.1 × 3 sin redondear: 975.3000000000001.
        ['el mismo precio, multiplicado sin redondear', 325.1, { aPagarHoyEsperado: 325.1 * 3 }],
        ['la página publicada hoy no lo manda', 400, {}],
      ])('%s: reserva como siempre', async (_caso, precio, loQueVio) => {
        await prisma.product.update({ where: { id: claseId }, data: { price: pesos(precio) } })
        const { id: classSessionId } = await sesion(2)
        const alta = await enLaPagina('', { classSessionId, guestName: 'Ana', guestPhone: '5512345678', partySize: 3, ...loQueVio })
        expect(alta).toMatchObject({ status: 201, body: { checkoutUrl: 'https://pagar.test/clase' } })
        expect(provider.createCheckoutSession.mock.calls.map(([, p]) => p.amount)).toEqual([Math.round(precio * 300)])
      })

      it.each<[string, () => Promise<Reservation>, object]>([
        ['paga en el estudio', () => reservar({ conComercio: false, aPagarHoyEsperado: 325 }), { depositAmount: pesos(500) }],
        ['con paquete', async () => reservar({ saldo: await paquete(), aPagarHoyEsperado: 325 }), { depositAmount: null }],
        [
          'gratis',
          async () => {
            await prisma.product.update({ where: { id: claseId }, data: { price: 0 } })
            return reservar({ aPagarHoyEsperado: 325 })
          },
          { depositAmount: null },
        ],
      ])('%s: hoy no paga nada en línea y no se compara', async (_caso, alta, queda) => {
        expect(await alta()).toMatchObject({ status: 'CONFIRMED', depositStatus: null, ...queda })
      })
    })

    const cambiar = async (reservationId: string, rescheduledBy = 'CUSTOMER') =>
      reservas.rescheduleClassReservation({ venueId: venueId!, reservationId, newClassSessionId: (await sesion(3)).id, rescheduledBy })

    it('cambiarla de clase copia lo que aceptó; sin nada guardado, la nueva tampoco trae nada', async () => {
      for (const extra of [{}, { cobroAceptado: Prisma.DbNull }]) {
        const c = await clasePagada(extra)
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
        const c = await clasePagada({ refundStatus, ...(refundStatus === 'SUCCEEDED' && { depositStatus: 'REFUNDED' }) })
        expect((await suPagina(c)).reschedule).toMatchObject({ allowed: false, reason: 'DEPOSIT_REFUNDED' })
        for (const quien of ['CUSTOMER', staffId!])
          await expect(cambiar(c.id, quien)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSIT_NOT_SETTLED' })
        expect(await leer(c.id)).toEqual(c)
      },
    )

    it.each([
      ['por pagar', 'DEPOSIT_PENDING', { status: 'PENDING', depositStatus: 'PENDING', depositPaidAt: null, depositProcessorRef: null }],
      ['con el pago en disputa', 'DEPOSIT_DISPUTED', { depositStatus: 'DISPUTED' }],
    ] as const)('en línea y %s: no se cambia de clase, y su página lo dice antes (hz:0f02ba7c:D9)', async (_caso, reason, extra) => {
      const c = await clasePagada(extra)
      expect((await suPagina(c)).reschedule).toMatchObject({ allowed: false, reason })
      await expect(cambiar(c.id)).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSIT_NOT_SETTLED' })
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
      ['pagó todo, llegó y ninguna cuenta lo trae', () => ({ ...PAGO_TODO(), status: 'CHECKED_IN', checkedInAt: hace(HORA) }), true],
      ['pagó todo, ya completada y ninguna cuenta lo trae', () => ({ ...PAGO_TODO(), status: 'COMPLETED' }), true],
      ['retenido', () => ({ ...EN_LINEA(), ...NO_VINO(HORA), depositStatus: 'FORFEITED' }), false],
      ['con la devolución pedida', () => ({ ...EN_LINEA(), refundStatus: 'PENDING' }), false],
      ['ya descontado en la caja', () => ({ ...EN_LINEA(), status: 'CHECKED_IN', depositSettledAt: hace(HORA) }), false],
      ['sin depósito', () => SIN_DEPOSITO, false],
    ])('sin decidir: %s', async (_caso, extra, es) => {
      const { id } = await mk(extra())
      expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id })).toBe(es)
    })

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

      describe('una clase de antes de publicar D4: pagada completa, pero sin anotar qué aceptó', () => {
        /** Como la guardaba el SERVIDOR viejo. */
        const deAntes = async (extra: Extra = {}, editada = false) => {
          const c = await clasePagada({ cobroAceptado: Prisma.DbNull, ...EMPEZADA(), ...extra })
          if (editada)
            await prisma.activityLog.create({ data: { venueId, action: 'RESERVATION_UPDATED', entity: 'Reservation', entityId: c.id } })
          await corraMigracion('20261228230000_citas_y_clases_de_antes')
          await reservationAutoNoShowJob.runNow()
          return leer(c.id)
        }

        it('🔴 pagó los $250: se marca «No asistió» sola y su dinero sigue igual', async () => {
          expect(await deAntes()).toMatchObject({
            status: 'NO_SHOW',
            ...INTACTO,
            cobroAceptado: { v: 1, total: '250.00', hoy: '250.00', enLaCita: '0.00', precioVariable: false },
          })
        })

        it('🔴 pagó su clase y ya estaba en «No asistió»: nadie pregunta qué pasó en la caja', async () => {
          const c = await deAntes({ status: 'NO_SHOW', noShowAt: hace(HORA / 4) })
          expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: c.id })).toBe(false)
        })

        it('todavía no la paga: si paga después, también cuenta como pagada completa', async () => {
          const c = await deAntes({ ...POR_PAGAR(), depositAmount: pesos(250), cobroAceptado: Prisma.DbNull, status: 'PENDING' })
          expect(c.cobroAceptado).toMatchObject({ total: '250.00', enLaCita: '0.00' })
        })

        it.each<[string, Extra, boolean]>([
          ['«paga en el estudio»', { ...SIN_DEPOSITO, depositAmount: pesos(250) }, false],
          ['anticipo que pidió RECEPCIÓN', { depositRequestedAt: hace(2 * DIA), depositAmount: pesos(100) }, false],
          ['la editaron: pudo sumar personas que no han pagado', {}, true],
        ])('no se da por pagada completa: %s', async (_caso, extra, editada) => {
          expect((await deAntes(extra, editada)).cobroAceptado).toBeNull()
        })

        it('una CITA pagada en línea sin anotar qué aceptó se sigue preguntando: su servicio pudo ser de precio variable', async () => {
          const c = await mk({ ...EN_LINEA(), ...EMPEZADA(), cobroAceptado: Prisma.DbNull })
          await corraMigracion('20261228230000_citas_y_clases_de_antes')
          expect((await leer(c.id)).cobroAceptado).toBeNull()
        })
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
        expect(await leer(id)).toMatchObject({ status: 'CANCELLED', ...INTACTO })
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
          ['Pagó todo y llegó, sin su cuenta', { ...PAGO_TODO(), status: 'CHECKED_IN', checkedInAt: hace(HORA) }, true],
          ['Anticipo del personal, completada sin cuenta', { ...DEL_PERSONAL(), status: 'COMPLETED', checkedInAt: hace(HORA) }, true],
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
        [
          'ya llegó, pagó todo y ninguna cuenta lo trae',
          () => ({ ...PAGO_TODO(), status: 'CHECKED_IN', checkedInAt: hace(3 * DIA + 2 * HORA) }),
          800,
          'Pagó $800 de depósito y nadie ha dicho qué pasó en la caja: ',
        ],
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

      it('pagó cuando ya estaba cancelada: mientras siga abierto ese caso no abre otro por el mismo dinero', async () => {
        const { id } = await olvidada({ ...EN_LINEA(), status: 'CANCELLED', cancelledAt: hace(6 * DIA) })
        const otro = { venueId: venueId!, category: CATEGORIA_COBRO_EN_CANCELADA, reservationId: id }
        await prisma.moneyAnomaly.create({ data: { ...otro, stripeEventId: `deposito:${id}`, expectedState: {}, observedState: {} } })
        await abrirCasosDeAnticiposSinRespuesta()
        expect(await suCaso(id)).toBeNull()

        await prisma.moneyAnomaly.updateMany({ where: otro, data: { resolvedAt: new Date() } })
        await abrirCasosDeAnticiposSinRespuesta()
        expect(await suCaso(id)).toMatchObject({ amount: pesos(300), resolvedAt: null })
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

      it('«El negocio se lo queda» lo cierra, y dice eso y no «Ya contestaron que no vino»', async () => {
        const noVino = await olvidada({ ...EN_LINEA(), ...NO_VINO(3 * DIA) })
        const cancelada = await olvidada({ ...EN_LINEA(), status: 'CANCELLED', cancelledAt: hace(4 * DIA) })
        await abrirCasosDeAnticiposSinRespuesta()
        for (const { id } of [noVino, cancelada]) expect((await llamar('post', id, '/deposit-request/keep')).status).toBe(200)
        await abrirCasosDeAnticiposSinRespuesta()

        const cerrado = { resolvedBy: 'SYSTEM', resolutionKind: 'EXPLICADO' }
        expect(await suCaso(noVino.id)).toMatchObject({ ...cerrado, resolution: 'Ya contestaron que el negocio se lo queda.' })
        // Cancelada, la política pudo retenerlo sin que nadie contestara, y en la cita no se distingue.
        expect(await suCaso(cancelada.id)).toMatchObject({ ...cerrado, resolution: 'El negocio se lo quedó.' })
      })
    })
  })

  describe('T3 · toda llegada descuenta su depósito, y lo que falta o sobra se dice', () => {
    const MIN = HORA / 60
    type Llega = (c: Reservation, telefono: string) => Promise<{ orderId?: string }>
    const probada = (telefono: string) => ({
      tipo: 'SESION',
      contactos: [{ tipo: 'PHONE' as const, valor: telefono, metodo: 'WHATSAPP' as const, probadoEn: Date.now() }],
    })
    const estacion = () => ({ venueId: venueId!, terminalId: null, stationKey: alAzar(), now: new Date() })
    const PUERTAS: Record<string, Llega> = {
      'QR fijo': async (c, telefono) => {
        const { keyId } = await issueKioskQrKey({ venueId: venueId!, deviceKey: alAzar(), staffId: null, now: new Date() })
        const ts = Math.floor(Date.now() / 1000)
        const qr = { venueId: venueId!, keyId, ts, sig: signKioskQr(kioskQrSecret(keyId), venueId!, keyId, ts) }
        return consumeKioskQr({ ...qr, customerId: c.customerId!, sesion: probada(telefono), now: new Date() })
      },
      'QR de un uso': async (c, telefono) => {
        const { id: challengeId, secret } = await createKioskCheckInChallenge({ ...estacion(), kioskSessionId: alAzar() })
        const suya = { customerId: c.customerId!, sesion: probada(telefono) }
        return consumeKioskCheckInChallenge({ venueId: venueId!, challengeId, secret, ...suya, now: new Date() })
      },
      'teléfono en el kiosco': (_c, telefono) => checkInByIdentifier({ ...estacion(), identifier: telefono }),
      '«Sí llegó» desde No asistió': async c => {
        await prisma.reservation.update({ where: { id: c.id }, data: { status: 'NO_SHOW', noShowAt: new Date() } })
        return (await llamar('post', c.id, '/no-show/undo')).body
      },
      '«Llegó» del panel': async c => (await llamar('post', c.id, '/check-in')).body,
    }
    let seq = 0
    /** Una cita que empieza en 5 minutos, y el CLIENTE llega por esa puerta. */
    const llega = async (extra: Extra, por: Llega) => {
      const telefono = `+52553210${String(++seq).padStart(4, '0')}`
      const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana', phone: telefono } })
      const c = await mk({ ...extra, customerId, startsAt: new Date(Date.now() + 5 * MIN) })
      return { id: c.id, orderId: (await por(c, telefono)).orderId }
    }

    it.each(Object.entries(PUERTAS))(
      'llega por %s con $300 pagados: su cuenta nace en $800, con $300 «Pagado en línea» y faltan $500',
      async (_puerta, por) => {
        const { id, orderId } = await llega(EN_LINEA(), por)
        expect(await cuentas(id)).toEqual([{ id: orderId, total: 800, enLinea: 300, falta: 500 }])
        expect(await leer(id)).toMatchObject({ status: 'CHECKED_IN', ...INTACTO })
      },
    )

    it('pagó los $800: su cuenta nace cubierta y sin nada por cobrar', async () => {
      const { id, orderId } = await llega(PAGO_TODO(), PUERTAS['QR fijo'])
      expect(await cuentas(id)).toEqual([{ id: orderId, total: 800, enLinea: 800, falta: 0 }])
      expect(await prisma.order.findFirst({ where: { id: orderId } })).toMatchObject({ paymentStatus: 'PAID' })
    })

    it('sin depósito, el QR sigue sin abrir cuenta', async () => {
      const { id, orderId } = await llega(SIN_DEPOSITO, PUERTAS['QR fijo'])
      expect([(await leer(id)).status, orderId, await cuentas(id)]).toEqual(['CHECKED_IN', undefined, []])
    })

    describe('paga completa su clase después de que lo marcaron «Llegó»', () => {
      const enZona = (timezone: string) => prisma.venue.update({ where: { id: venueId }, data: { timezone } })
      beforeAll(() => enZona(zonaALas(12)))
      afterAll(() => enZona(ZONA))
      const YA_SE_COBRO = ['CHARGED_REMAINDER', 'CHARGED_ALL']
      const contesta = (id: string, ruta: string) => llamar('post', id, ruta, { answersDepositQuestion: true })
      const llegaYPaga = async (por: Llega) => {
        const { id: classSessionId } = await sesion(5 / (24 * 60))
        const enLinea = { depositAmount: pesos(250), cobroAceptado: cobro('250.00', '0.00') }
        const llegada = await llega({ ...POR_PAGAR(), ...enLinea, productId: claseId, classSessionId }, por)
        expect(await paga(llegada.id)).toBe('COBRADA')
        return llegada
      }
      const enLaCaja = async (id: string) => {
        const { customerId } = await leer(id)
        const { body } = await pide('get', `/api/v1/mobile/venues/${venueId}/customers/${customerId}/unused-deposits`)
        return body.deposits.map((d: { reservationId: string }) => d.reservationId)
      }

      it('con su cuenta abierta por el total: la ficha pregunta y la caja lo avisa', async () => {
        const { id, orderId } = await llegaYPaga(PUERTAS['«Llegó» del panel'])
        expect(await cuentas(id)).toEqual([{ id: orderId, total: 250, enLinea: 0, falta: 250 }])
        const { depositDecision, depositQuestion } = (await llamar('get', id)).body
        expect(depositDecision).toMatchObject({ amount: '250', options: YA_SE_COBRO })
        expect(depositQuestion).toMatchObject({ orderWithoutDeposit: { id: orderId } })
        expect(await enLaCaja(id)).toEqual([id])

        expect((await llamar('post', id, '/deposit-request/settled')).status).toBe(200)
        expect(await enLaCaja(id)).toEqual([])
        expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id })).toBe(false)
      })

      it('por QR, sin cuenta: igual; «Todavía no le cobramos» la abre cubierta, y repetirlo es «listo»', async () => {
        const { id, orderId } = await llegaYPaga(PUERTAS['QR fijo'])
        expect([orderId, await cuentas(id)]).toEqual([undefined, []])
        expect((await llamar('get', id)).body.depositDecision).toMatchObject({ options: ['NOT_CHARGED', ...YA_SE_COBRO] })
        expect(await enLaCaja(id)).toEqual([id])

        const abierta = await contesta(id, '/check-in')
        const suCuenta = [{ id: abierta.body.orderId, total: 250, enLinea: 250, falta: 0 }]
        expect([abierta.status, await cuentas(id)]).toEqual([200, suCuenta])
        expect(await contesta(id, '/check-in')).toMatchObject({ status: 200, body: { orderId: abierta.body.orderId, outcome: 'already' } })
        // Otra ventana que todavía enseñaba la pregunta: ni devuelve ni anula la cuenta.
        const tarde = await contesta(id, '/deposit-request/refund')
        expect(tarde).toMatchObject({ status: 409, body: { code: 'DEPOSIT_ALREADY_ANSWERED', details: { answer: 'NOT_CHARGED' } } })
        expect(await cuentas(id)).toEqual(suCuenta)
        expect((await llamar('get', id)).body).toMatchObject({ depositDecision: null, depositQuestion: null })
        expect(await enLaCaja(id)).toEqual([])
      })
    })

    describe('ya llegó y su cuenta no trae lo que pagó en línea', () => {
      it('«Llegó» repetido de una app vieja: 200, como hoy, y nada cambia', async () => {
        const { id, orderId } = await sinSuDeposito(EN_LINEA())
        const antes = await leer(id)
        expect(await llamar('post', id, '/check-in')).toMatchObject({ status: 200, body: { orderId, outcome: 'already' } })
        expect(await leer(id)).toEqual(antes)
        expect(await cuentas(id)).toEqual([{ id: orderId, total: 800, enLinea: 0, falta: 800 }])
      })

      it.each<[string, () => Extra, object, string]>([
        ['lo que pidió el personal, sin contestar nada', DEL_PERSONAL, {}, 'anticipo'],
        ['lo que pagó al reservar, al contestar «Todavía no le cobramos»', EN_LINEA, { answersDepositQuestion: true }, 'depósito'],
      ])('%s: 409 con su palabra', async (_caso, extra, cuerpo, palabra) => {
        const { id } = await sinSuDeposito(extra())
        const { status, body } = await llamar('post', id, '/check-in', cuerpo)
        expect([status, body.code]).toEqual([409, 'DEPOSIT_NOT_IN_ORDER'])
        expect(body.message).toMatch(new RegExp(`no trae el ${palabra} y .*Di si ya le cobraron, o devuélvele el ${palabra}\\.$`))
      })
    })

    describe('lo que sobra', () => {
      const suSobrante = async (reservationId: string) => {
        await abrirCasosDeAnticiposSinRespuesta()
        return prisma.moneyAnomaly.findFirst({ where: { reservationId, category: 'RESERVATION_PREPAYMENT_LEFTOVER' } })
      }
      const llego = async (id: string, ruta = '/check-in') => expect((await llamar('post', id, ruta)).status).toBe(200)
      /**
       * El DUEÑO baja el servicio de $800 a $200 después de que reservó. `mk` agenda ayer, antes de que haya historial de su precio: ahí se
       * cobra el de hoy (hz:0e9fdf20:D8). Con historial, en «el DUEÑO cambia el precio después de que reservó».
       */
      const bajaDePrecio = async (extra: Extra) => {
        const productId = await producto(`Baja-${alAzar()}`, 800)
        const { id } = await mk({ ...extra, productId })
        await prisma.product.update({ where: { id: productId }, data: { price: pesos(200) } })
        await llego(id)
        return id
      }

      it('🔴 el DUEÑO baja el servicio a $200 a quien pagó $800, y no hay historial de ese precio: un caso por $600', async () => {
        const id = await bajaDePrecio(PAGO_TODO())
        expect(await cuentas(id)).toMatchObject([{ total: 200, enLinea: 200, falta: 0 }])
        expect(await suSobrante(id)).toMatchObject({
          amount: pesos(600),
          resolvedAt: null,
          expectedState: { motivo: 'Pagó $800 de depósito y su cuenta fue de $200: devuélvele $600 o explica por qué no' },
        })
      })

      it('el DUEÑO baja el servicio a $200 a quien dejó $300: un caso por $100, y se cierra al deshacer su llegada', async () => {
        const id = await bajaDePrecio(EN_LINEA())
        expect(await suSobrante(id)).toMatchObject({
          amount: pesos(100),
          resolvedAt: null,
          expectedState: { motivo: 'Pagó $300 de depósito y su cuenta fue de $200: devuélvele $100 o explica por qué no' },
        })
        await llego(id, '/check-in/undo')
        expect(await suSobrante(id)).toMatchObject({
          resolvedBy: 'SYSTEM',
          resolution: 'Se deshizo la llegada o se canceló: esa cuenta ya no trae el depósito.',
        })
      })

      it('RECEPCIÓN le cambia el servicio a uno de $500 a quien pagó $800: se cambia, y al llegar hay un caso por $300', async () => {
        const { id } = await mk(PAGO_TODO())
        expect((await llamar('put', id, '', { productId: await producto(`Corte-${alAzar()}`, 500) })).status).toBe(200)
        expect(await leer(id)).toMatchObject({ cobroAceptado: null, ...INTACTO })
        await llego(id)
        expect(await suSobrante(id)).toMatchObject({ amount: pesos(300) })
      })

      it('lo que pidió el personal conserva su 409 al cambiar a un servicio más barato', async () => {
        const c = await mk({ ...DEL_PERSONAL(), depositAmount: pesos(800) })
        const r = await llamar('put', c.id, '', { productId: await producto(`Corte-${alAzar()}`, 500) })
        expect(r).toMatchObject({ status: 409, body: { code: 'DEPOSIT_ABOVE_NEW_TOTAL' } })
        expect(await leer(c.id)).toEqual(c)
      })
    })

    /**
     * Con hz:0e9fdf20:D8: la llegada cobra el más bajo entre el precio de cuando reservó y el de hoy, y si pagó justo la cuenta de aquel día,
     * sale a ése. Así «pagó todo» sigue siendo cierto aunque el precio cambie, y lo que sobra de un depósito abre su caso.
     */
    describe('el DUEÑO cambia el precio después de que reservó', () => {
      /** El historial se fecha en milisegundos. */
      const respiro = () => new Promise(listo => setTimeout(listo, 15))
      const cambiaPrecio = async (id: string, precio: number) => {
        await respiro()
        await prisma.product.update({ where: { id }, data: { price: pesos(precio) } })
        await respiro()
      }
      const claseDe = (productId: string, horas: number) => {
        const [startsAt, endsAt] = [hace(-horas * HORA), hace(-(horas + 1) * HORA)]
        return prisma.classSession.create({ data: { venueId: venueId!, productId, startsAt, endsAt, duration: 60, capacity: 5 } })
      }
      /** Reserva a $800 por persona para dentro de una hora, ya con historial. */
      const reservaA800 = async (que: string, extra: Extra) => {
        const esClase = que === 'la clase'
        const productId = await producto(`Cambia-${alAzar()}`, 800, esClase ? 'CLASS' : 'APPOINTMENTS_SERVICE')
        const classSessionId = esClase ? (await claseDe(productId, 1)).id : null
        await respiro()
        return mk({ ...extra, productId, classSessionId, createdAt: undefined })
      }
      const sobrante = async (reservationId: string) => {
        await abrirCasosDeAnticiposSinRespuesta()
        const caso = await prisma.moneyAnomaly.findFirst({ where: { reservationId, category: 'RESERVATION_PREPAYMENT_LEFTOVER' } })
        return caso && Number(caso.amount)
      }
      const sinDecidir = (reservationId: string) => depositoSinDecidir(prisma, { venueId: venueId!, reservationId })

      it.each<[string, string, number, () => Extra, object, number | null]>([
        ['la cita', 'pagó los $800', 1000, PAGO_TODO, { total: 800, enLinea: 800, falta: 0 }, null],
        ['la cita', 'pagó los $800', 600, PAGO_TODO, { total: 800, enLinea: 800, falta: 0 }, null],
        ['la cita', 'dejó $300', 1000, EN_LINEA, { total: 800, enLinea: 300, falta: 500 }, null],
        ['la cita', 'dejó $300', 600, EN_LINEA, { total: 600, enLinea: 300, falta: 300 }, null],
        ['la cita', 'dejó $300', 200, EN_LINEA, { total: 200, enLinea: 200, falta: 0 }, 100],
        ['la clase', 'pagó los $800', 1000, PAGO_TODO, { total: 800, enLinea: 800, falta: 0 }, null],
        ['la clase', 'pagó los $800', 600, PAGO_TODO, { total: 800, enLinea: 800, falta: 0 }, null],
        ['la clase', 'dejó $300 de anticipo', 1000, DEL_PERSONAL, { total: 800, enLinea: 300, falta: 500 }, null],
        ['la clase', 'dejó $300 de anticipo', 600, DEL_PERSONAL, { total: 600, enLinea: 300, falta: 300 }, null],
        ['la clase', 'dejó $300 de anticipo', 200, DEL_PERSONAL, { total: 200, enLinea: 200, falta: 0 }, 100],
      ])('🔴 %s de $800: %s y hoy vale $%d', async (que, _cuanto, precio, extra, cuenta, sobra) => {
        const { id, productId } = await reservaA800(que, extra())
        await cambiaPrecio(productId!, precio)
        // Quien pagó todo no tiene nada que decidir mientras no llega; quien debe, sí.
        expect(await sinDecidir(id)).toBe(extra !== PAGO_TODO)

        const { status, body } = await llamar('post', id, '/check-in')
        expect([status, await cuentas(id)]).toEqual([200, [{ id: body.orderId, ...cuenta }]])
        expect(await sinDecidir(id)).toBe(false)
        expect(await sobrante(id)).toBe(sobra)
      })

      it('🔴 pagó una clase para dos, el precio subió y la cambian de horario: sigue sin deber nada', async () => {
        const completa = { v: 1, total: '1600.00', hoy: '1600.00', enLaCita: '0.00', precioVariable: false }
        const paraDos = { ...PAGO_TODO(), partySize: 2, depositAmount: pesos(1600), cobroAceptado: completa }
        const { id, productId } = await reservaA800('la clase', paraDos)
        await cambiaPrecio(productId!, 1000)
        const { id: newClassSessionId } = await claseDe(productId!, 3)
        await reservas.rescheduleClassReservation({ venueId: venueId!, reservationId: id, newClassSessionId, rescheduledBy: staffId! })
        const nueva = (await leer(id)).changedToReservationId!
        expect(await sinDecidir(nueva)).toBe(false)
        expect((await llamar('post', nueva, '/check-in')).status).toBe(200)
        expect(await cuentas(nueva)).toMatchObject([{ total: 1600, enLinea: 1600, falta: 0 }])
      })

      /** Pagó todo y el servicio baja a $600: cada una llega y deja su última cuenta por lo que pagó, sin caso (hz:0e9fdf20:D4). */
      it.each<[string, number, () => Promise<Reservation>, (id: string) => Promise<unknown>]>([
        [
          'una clase para dos',
          1600,
          () =>
            reservaA800('la clase', {
              ...PAGO_TODO(),
              partySize: 2,
              depositAmount: pesos(1600),
              cobroAceptado: { v: 1, total: '1600.00', hoy: '1600.00', enLaCita: '0.00', precioVariable: false },
            }),
          async () => {},
        ],
        [
          'dos servicios y un extra',
          1200.5,
          async () => {
            const productId = await producto(`Extra-${alAzar()}`, 300)
            const c = await reservaA800('la cita', { ...PAGO_TODO(), depositAmount: pesos(1200.5) })
            const modifiers = { create: { productId: c.productId!, name: 'Esmalte', quantity: 1, price: pesos(100.5) } }
            return prisma.reservation.update({ where: { id: c.id }, data: { productIds: [c.productId!, productId], modifiers } })
          },
          async () => {},
        ],
        [
          'le deshacen la llegada, el precio vuelve a bajar y llega otra vez',
          800,
          () => reservaA800('la cita', PAGO_TODO()),
          async id => {
            expect((await llamar('post', id, '/check-in/undo')).status).toBe(200)
            await cambiaPrecio((await leer(id)).productId!, 500)
            expect((await llamar('post', id, '/check-in')).status).toBe(200)
          },
        ],
        [
          'a su cuenta le dan después una cortesía',
          800,
          () => reservaA800('la cita', PAGO_TODO()),
          async id => {
            const [{ id: orderId }] = await cuentas(id)
            await prisma.order.update({ where: { id: orderId }, data: { discountAmount: pesos(800), total: pesos(0) } })
          },
        ],
      ])('pagó todo (%s): su cuenta es por $%d, lo que pagó, y no hay caso', async (_caso, pagado, reservar, despues) => {
        const { id, productId } = await reservar()
        await cambiaPrecio(productId!, 600)
        expect((await llamar('post', id, '/check-in')).status).toBe(200)
        await despues(id)
        expect((await cuentas(id)).at(-1)).toMatchObject({ enLinea: pagado })
        expect(await sobrante(id)).toBeNull()
      })

      it('lo que le dice su página es lo que le cobran al llegar, aunque el precio haya subido', async () => {
        const c = await reservaA800('la cita', EN_LINEA())
        await cambiaPrecio(c.productId!, 1000)
        expect((await suPagina(c)).aPagarEnLaCita).toBe(500)
        await llamar('post', c.id, '/check-in')
        expect(await cuentas(c.id)).toMatchObject([{ falta: 500 }])
      })
    })

    it.each<[string, (extra: Extra) => Promise<Reservation>, number | null, number]>([
      ['la cita', extra => mk({ ...EN_LINEA(), ...extra }), 500, 800],
      ['la clase', clasePagada, null, 250],
    ])('la página del CLIENTE dice lo que falta pagar de %s, también con su devolución', async (_caso, alta, falta, devuelto) => {
      expect((await suPagina(await alta({}))).aPagarEnLaCita).toBe(falta)
      expect((await suPagina(await alta({ refundStatus: 'PENDING' }))).aPagarEnLaCita).toBe(devuelto)
    })
  })

  describe('T4 · una sola función decide qué pasa con el depósito', () => {
    const devolver = (id: string, cuerpo: object = {}) => llamar('post', id, '/deposit-request/refund', cuerpo)
    const quedarse = (id: string) => llamar('post', id, '/deposit-request/keep')
    const soloFaltaba = (id: string) => llamar('post', id, '/deposit-request/settled')
    /** Contesta 409 y la cita sigue igual, sin rastro ni nada en Stripe. */
    const seNiega = async (c: Reservation, r: Promise<{ status: number; body: any }>, code: string, message: string | RegExp) => {
      const antes = await leer(c.id)
      expect(await r).toMatchObject({ status: 409, body: { code, message: expect.stringMatching(message) } })
      expect(await leer(c.id)).toEqual(antes)
      expect(rastros(c.id)).toEqual([])
      expect(provider.refund).not.toHaveBeenCalled()
    }

    describe('«Devolver depósito»', () => {
      it.each<[string, () => Extra]>([
        ['Confirmada, pagado al reservar', EN_LINEA],
        ['pagó todo', PAGO_TODO],
        ['cancelada sin decidir', CANCELADA],
        ['en «No asistió»', NO_ASISTIO],
        ['retenido en «No asistió»', () => ({ ...NO_ASISTIO(), ...RETENIDO })],
        ['retenido y cancelada', () => ({ ...CANCELADA(), ...RETENIDO })],
      ])('%s: se devuelve una vez y la cita sigue como estaba', async (_caso, extra) => {
        const c = await mk(extra())
        const r = await devolver(c.id)
        expect(r).toMatchObject({ status: 200, body: { reservation: { status: c.status, ...DEVUELTO } } })
        expect(await leer(c.id)).toMatchObject({ status: c.status, checkedInAt: null, depositSettledAt: null, ...DEVUELTO })
        expect(devoluciones(c)).toHaveLength(1)
        expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED'])
      })

      it.each<[string, string, () => Extra]>([
        ['depósito', 'Depósito', EN_LINEA],
        ['anticipo', 'Anticipo', DEL_PERSONAL],
      ])(
        'con su cuenta ya abierta: se anula y se devuelve el %s, la llegada sigue, y la cuenta lo dice así',
        async (palabra, Palabra, extra) => {
          const c = await mk({ ...extra(), ...EMPEZADA() })
          const { orderId } = (await llamar('post', c.id, '/check-in')).body
          expect((await devolver(c.id)).status).toBe(200)
          expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
          expect(await cuentas(c.id)).toEqual([{ id: orderId, total: 800, enLinea: 0, estado: 'CANCELLED' }])
          const { specialRequests } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
          expect(specialRequests).toBe(`Cancelada: Se devolvió el ${palabra}`)
          const reverso = await prisma.payment.findFirstOrThrow({ where: { orderId, type: 'REFUND' } })
          expect(reverso.processorData).toMatchObject({ note: `${Palabra} pagado en línea anulado para devolverlo` })
          expect(devoluciones(c)).toHaveLength(1)
        },
      )

      it.each([
        ['REPETIDA', 'DEPOSIT_ALREADY_REFUNDED'],
        ['NO_APLICA', 'DEPOSIT_NOT_REFUNDABLE'],
      ] as const)('si al decidir sale %s: 409, y su cuenta sigue como estaba', async (resultado, code) => {
        const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
        expect((await llamar('post', c.id, '/check-in')).status).toBe(200)
        ;(logAction as jest.Mock).mockClear()
        const [cita, suCuenta] = [await leer(c.id), await cuentas(c.id)]
        // Con la cita tomada no debería pasar: se fuerza para ver que nada quede a medias.
        const decidir = jest.spyOn(decisiones, 'decidirDeposito').mockResolvedValueOnce({ cita, resultado })
        try {
          await seNiega(c, devolver(c.id), code, /./)
          expect(decidir).toHaveBeenCalledTimes(1)
        } finally {
          decidir.mockRestore()
        }
        expect(await cuentas(c.id)).toEqual(suCuenta)
      })

      it.each<[string, () => Extra, string, RegExp]>([
        ['por pagar', POR_PAGAR, 'DEPOSIT_NOT_REFUNDABLE', /^Esta cita no tiene un depósito pagado que se pueda devolver\.$/],
        [
          'en disputa',
          () => ({ ...EN_LINEA(), depositStatus: 'DISPUTED' }),
          'DEPOSIT_NOT_REFUNDABLE',
          /^El cliente reclamó este pago a su banco:/,
        ],
        ['sin su cobro', () => ({ ...EN_LINEA(), depositProcessorRef: null }), 'DEPOSIT_NOT_REFUNDABLE', /no tiene un depósito pagado/],
        ['ya pedida', () => ({ ...EN_LINEA(), ...PEDIDA() }), 'DEPOSIT_ALREADY_REFUNDED', /^Ya se pidió devolver este depósito\./],
        [
          'ya descontado',
          () => ({ ...EN_LINEA(), ...DESCONTADO() }),
          'DEPOSIT_ALREADY_ANSWERED',
          /^Ya contestaron que en la caja le cobraron sólo/,
        ],
      ])('%s: 409 y nada cambia', async (_caso, extra, code, message) => {
        const c = await mk(extra())
        await seNiega(c, devolver(c.id), code, message)
      })

      it('perdonar dos veces, con la primera devolución todavía en Stripe: la segunda es 409 y sale una sola', async () => {
        const c = await mk({ ...NO_ASISTIO(), ...RETENIDO })
        const deVerdad = provider.refund.getMockImplementation()!
        let contestar!: () => void
        const contesta = new Promise<void>(r => (contestar = r))
        const vaEnCamino = new Promise<void>(enCamino =>
          provider.refund.mockImplementationOnce(async (...a: unknown[]) => {
            enCamino()
            await contesta
            return deVerdad(...a)
          }),
        )
        const primera = devolver(c.id)
        await Promise.race([vaEnCamino, primera])
        const segunda = await devolver(c.id)
        contestar()
        expect([(await primera).status, segunda.status, segunda.body.code]).toEqual([200, 409, 'DEPOSIT_ALREADY_REFUNDED'])
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', ...DEVUELTO })
        expect(provider.refund).toHaveBeenCalledTimes(1)
      })
    })

    describe('«El negocio se lo queda»', () => {
      it.each<[string, () => Extra]>([
        ['en «No asistió»', NO_ASISTIO],
        ['cancelada', CANCELADA],
      ])('%s: se retiene, con quién y cuánto; repetido es «listo» sin otra bitácora', async (_caso, extra) => {
        const c = await mk(extra())
        for (let vez = 0; vez < 2; vez++)
          expect(await quedarse(c.id)).toMatchObject({ status: 200, body: { reservation: { id: c.id, status: c.status, ...RETENIDO } } })
        expect(await leer(c.id)).toMatchObject({ status: c.status, refundStatus: null, depositSettledAt: null, ...RETENIDO })
        expect((logAction as jest.Mock).mock.calls.map(([r]) => r).filter(r => r.entityId === c.id)).toEqual([
          {
            staffId,
            venueId,
            action: 'RESERVATION_DEPOSIT_KEPT',
            entity: 'Reservation',
            entityId: c.id,
            data: { confirmationCode: c.confirmationCode, amount: '300.00' },
          },
        ])
        expect(provider.refund).not.toHaveBeenCalled()
      })

      const SOLO_SI_NO_VINO = /^El negocio sólo se queda con el depósito si el cliente no vino o la cita se canceló\.$/
      it.each<[string, () => Extra, string, RegExp]>([
        ['Confirmada', EN_LINEA, 'DEPOSIT_QUESTION_NOT_OPEN', SOLO_SI_NO_VINO],
        ['Llegó', () => ({ ...EN_LINEA(), status: 'CHECKED_IN', checkedInAt: hace(HORA) }), 'DEPOSIT_QUESTION_NOT_OPEN', SOLO_SI_NO_VINO],
        [
          'cancelada sin pagar',
          () => ({ ...POR_PAGAR(), status: 'CANCELLED' }),
          'DEPOSIT_QUESTION_NOT_OPEN',
          /no tiene un depósito pagado/,
        ],
        [
          'con devolución pedida',
          () => ({ ...CANCELADA(), ...PEDIDA() }),
          'DEPOSIT_ALREADY_REFUNDED',
          /^Ya se pidió devolver este depósito\./,
        ],
        ['ya descontado', () => ({ ...EN_LINEA(), ...DESCONTADO() }), 'DEPOSIT_ALREADY_ANSWERED', /cobraron sólo lo que faltaba/],
      ])('%s: 409 y nada cambia', async (_caso, extra, code, message) => {
        const c = await mk(extra())
        await seNiega(c, quedarse(c.id), code, message)
      })

      it('la que se cambió de clase manda a la de hoy', async () => {
        const deHoy = await clasePagada()
        const deAntes = await clasePagada({ status: 'CANCELLED', cancelledAt: new Date(), changedToReservationId: deHoy.id })
        await seNiega(deAntes, quedarse(deAntes.id), 'RESERVATION_CHANGED', /./)
      })

      it('sin permiso para cancelar citas: 403', async () => {
        const c = await mk(CANCELADA())
        const suyo = (ruta: string, mesero: string) =>
          pide('post', `/api/v1/dashboard/venues/${venueId}/reservations/${c.id}/deposit-request/${ruta}`, {}, mesero, 'WAITER')
        await conMesero(async mesero =>
          expect([(await suyo('settled', mesero)).status, (await suyo('keep', mesero)).status]).toEqual([409, 403]),
        )
        expect(await leer(c.id)).toEqual(c)
      })

      it('y después «Sí llegó»: vuelve a estar pagado y su cuenta nace con él descontado', async () => {
        const c = await mk(NO_ASISTIO())
        expect((await quedarse(c.id)).status).toBe(200)
        const { status, body } = await llamar('post', c.id, '/no-show/undo')
        expect(status).toBe(200)
        expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...INTACTO })
        expect(await cuentas(c.id)).toEqual([{ id: body.orderId, total: 800, enLinea: 300, falta: 500 }])
      })

      it.each([['quedarse primero'], ['devolver primero']])('a la vez que «Devolver», %s: termina devuelto, una vez', async orden => {
        const c = await mk(NO_ASISTIO())
        const primeroQuedarse = orden === 'quedarse primero'
        const acciones = [() => quedarse(c.id), () => devolver(c.id)]
        const [a, b] = primeroQuedarse ? acciones : acciones.reverse()
        const rs = await formadas(c.id, a, b)
        expect(rs.map(r => [r.status, r.body.code])).toEqual([
          [200, undefined],
          primeroQuedarse ? [200, undefined] : [409, 'DEPOSIT_ALREADY_REFUNDED'],
        ])
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', ...DEVUELTO })
        expect(devoluciones(c)).toHaveLength(1)
      })
    })

    describe('«Le cobramos sólo lo que faltaba», ya cancelada', () => {
      it('empezada: queda anotado, sin llegada ni cuenta; repetido es «listo»', async () => {
        const c = await mk(CANCELADA_TARDE())
        for (let vez = 0; vez < 2; vez++) expect((await soloFaltaba(c.id)).status).toBe(200)
        expect(await leer(c.id)).toMatchObject({
          status: 'CANCELLED',
          checkedInAt: null,
          depositStatus: 'PAID',
          refundStatus: null,
          depositSettledAt: expect.any(Date),
        })
        expect(await cuentas(c.id)).toEqual([])
        expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_SETTLED'])
      })

      it.each<[string, () => Extra, string, RegExp]>([
        ['antes de empezar', CANCELADA, 'DEPOSIT_QUESTION_NOT_OPEN', /^Esta cita no tiene un depósito pagado por contestar\.$/],
        [
          'que ya se quedó el negocio',
          () => ({ ...CANCELADA_TARDE(), ...RETENIDO }),
          'DEPOSIT_ALREADY_ANSWERED',
          /^Ya contestaron que el negocio se lo queda\.$/,
        ],
        [
          'con su devolución pedida',
          () => ({ ...CANCELADA_TARDE(), ...PEDIDA() }),
          'DEPOSIT_ALREADY_ANSWERED',
          /^Ya se pidió devolver su depósito\.$/,
        ],
      ])('%s: 409 y nada cambia', async (_caso, extra, code, message) => {
        const c = await mk(extra())
        await seNiega(c, soloFaltaba(c.id), code, message)
      })

      it('«Le cobramos todo» también se puede: se devuelve sin marcar llegada, y la bitácora lo distingue de «Devolver»', async () => {
        const c = await mk(CANCELADA_TARDE())
        for (let vez = 0; vez < 2; vez++) expect((await devolver(c.id, { answersDepositQuestion: true })).status).toBe(200)
        expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', checkedInAt: null, ...DEVUELTO })
        expect(devoluciones(c)).toHaveLength(1)
        expect(rastros(c.id)).toEqual(['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED'])

        const aSecas = await mk(CANCELADA_TARDE())
        expect((await devolver(aSecas.id)).status).toBe(200)
        const respuesta = (id: string) =>
          (logAction as jest.Mock).mock.calls
            .map(([r]) => r)
            .find(r => r.entityId === id && r.action === 'RESERVATION_DEPOSIT_REFUND_REQUESTED').data.answer
        expect([respuesta(c.id), respuesta(aSecas.id)]).toEqual(['CHARGED_ALL', undefined])
      })
    })

    describe('las de la caja, para lo pagado al reservar', () => {
      const CONTESTA = { answersDepositQuestion: true }
      const RESPUESTAS = {
        NOT_CHARGED: (id: string) => llamar('post', id, '/check-in', CONTESTA),
        CHARGED_REMAINDER: soloFaltaba,
        CHARGED_ALL: (id: string) => devolver(id, CONTESTA),
        NO_SHOW: (id: string) => llamar('post', id, '/no-show', CONTESTA),
      }
      const AHI_SE_COBRO = { status: 'CHECKED_IN', depositSettledAt: expect.any(Date) }
      const QUEDA: Record<keyof typeof RESPUESTAS, object> = {
        NOT_CHARGED: { status: 'CHECKED_IN', ...INTACTO },
        CHARGED_REMAINDER: { ...INTACTO, ...AHI_SE_COBRO },
        CHARGED_ALL: { ...AHI_SE_COBRO, ...DEVUELTO },
        NO_SHOW: { status: 'NO_SHOW', ...INTACTO },
      }
      const LAS_DE_SI_VINO = ['NOT_CHARGED', 'CHARGED_REMAINDER', 'CHARGED_ALL'] as const
      const quedo = async (c: Reservation, dijo: keyof typeof RESPUESTAS) => {
        expect(await leer(c.id)).toMatchObject(QUEDA[dijo])
        expect(await cuentas(c.id)).toMatchObject(dijo === 'NOT_CHARGED' ? [{ total: 800, enLinea: 300, falta: 500 }] : [])
        expect(devoluciones(c)).toHaveLength(dijo === 'CHARGED_ALL' ? 1 : 0)
      }

      it.each([...LAS_DE_SI_VINO, 'NO_SHOW'] as const)('ya empezada, %s deja lo mismo que con el anticipo', async dijo => {
        const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
        expect((await RESPUESTAS[dijo](c.id)).status).toBe(200)
        await quedo(c, dijo)
      })

      it.each(LAS_DE_SI_VINO)('en «No asistió» sin decidir, %s la corrige; en una clase cancelada, 409 y nada cambia', async dijo => {
        const c = await mk(NO_ASISTIO())
        expect((await RESPUESTAS[dijo](c.id)).status).toBe(200)
        await quedo(c, dijo)

        // Pagó después de «No asistió», así que sigue sin decidirse aunque lo haya pagado todo.
        const enClase = await clasePagada({ status: 'NO_SHOW', noShowAt: hace(HORA), depositPaidAt: new Date() }, 0)
        await prisma.classSession.update({ where: { id: enClase.classSessionId! }, data: { status: 'CANCELLED' } })
        expect((await RESPUESTAS[dijo](enClase.id)).status).toBe(409)
        expect(await leer(enClase.id)).toEqual(enClase)
        expect(devoluciones(enClase)).toEqual([])
      })

      describe('quien pagó TODO al reservar: «Le cobramos todo» sólo devuelve si la pregunta sigue abierta', () => {
        const NADA_POR_CONTESTAR = /^Esta cita no tiene un depósito pagado por contestar\.$/

        it('pagó después de «No asistió» y ya contestaron «Todavía no le cobramos»: 409, y su cuenta sigue cubierta', async () => {
          const c = await mk({ ...PAGO_TODO(), ...EMPEZADA(), status: 'NO_SHOW', noShowAt: hace(HORA / 4), depositPaidAt: new Date() })
          expect((await RESPUESTAS.NOT_CHARGED(c.id)).status).toBe(200)
          const suCuenta = await cuentas(c.id)
          expect(suCuenta).toMatchObject([{ total: 800, enLinea: 800, falta: 0 }])
          ;(logAction as jest.Mock).mockClear()

          await seNiega(c, RESPUESTAS.CHARGED_ALL(c.id), 'DEPOSIT_ALREADY_ANSWERED', /^Ya contestaron que todavía no le cobraban/)
          expect(await cuentas(c.id)).toEqual(suCuenta)

          // «Devolver» a secas no contesta nada: sigue siendo la salida.
          expect((await devolver(c.id)).status).toBe(200)
          expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...DEVUELTO })
          expect(await cuentas(c.id)).toMatchObject([{ id: suCuenta[0].id, enLinea: 0, estado: 'CANCELLED' }])
        })

        it.each<[string, () => Extra]>([
          ['Confirmada', PAGO_TODO],
          ['Confirmada y ya empezada', () => ({ ...PAGO_TODO(), ...EMPEZADA() })],
        ])('%s, nunca hubo pregunta: 409 y nada cambia', async (_caso, extra) => {
          const c = await mk(extra())
          await seNiega(c, RESPUESTAS.CHARGED_ALL(c.id), 'DEPOSIT_QUESTION_NOT_OPEN', NADA_POR_CONTESTAR)
        })
      })
    })

    it('sólo entiende las tres decisiones tal cual', () => {
      expect(['REFUND', 'KEEP', 'SETTLED', 'keep', 'NO_SHOW', 1, {}, null, undefined].map(decisiones.leerDecision)).toEqual([
        ...['REFUND', 'KEEP', 'SETTLED'],
        ...Array(6).fill(undefined),
      ])
    })

    it('una ventana vieja no perdona lo que otra persona acaba de retener', async () => {
      const decidir = (reservationId: string) =>
        prisma.$transaction(tx =>
          decisiones.decidirDeposito(tx, { venueId: venueId!, reservationId, decision: 'REFUND', soloSinDecidir: true }),
        )
      const [sinDecidir, retenido] = [await mk(CANCELADA()), await mk({ ...CANCELADA(), ...RETENIDO })]
      expect((await decidir(sinDecidir.id)).resultado).toBe('APLICADA')
      expect(await decidir(retenido.id)).toEqual({ resultado: 'NO_APLICA', cita: retenido })
      expect(await leer(retenido.id)).toEqual(retenido)
    })
  })

  describe('T5 · cancelar, quitar de la clase y «No se presentó» llevan la respuesta', () => {
    type Dice = decisiones.DecisionDelDeposito | undefined
    beforeEach(() => ajustar(PRENDIDO))

    const cancelar = (c: Reservation, deposit?: unknown) => llamar('delete', c.id, '', { deposit })
    const quitar = (c: Reservation, deposit?: unknown) =>
      pide('delete', `/api/v1/dashboard/venues/${venueId}/class-sessions/${c.classSessionId}/attendees/${c.id}`, { deposit })
    const noVino = (c: Reservation, cuerpo: object = {}) => llamar('post', c.id, '/no-show', cuerpo)
    const sinDecidir = (c: Reservation) => depositoSinDecidir(prisma, { venueId: venueId!, reservationId: c.id })
    const delDeposito = (c: Reservation) => rastros(c.id).filter(a => a.startsWith('RESERVATION_DEPOSIT'))
    const SE_LO_QUEDA = { ...RETENIDO, refundStatus: null, depositSettledAt: null }
    const YA_DESCONTADO = { ...INTACTO, depositSettledAt: expect.any(Date) }

    describe.each<[string, (horas: number) => Promise<Reservation>, typeof cancelar, number]>([
      ['por el panel', horas => mk({ ...EN_LINEA(), ...EN(horas) }), cancelar, 200],
      ['por la lista de la clase', horas => clasePagada({}, horas / 24), quitar, 204],
    ])('cancelar %s', (_puerta, reservada, cancela, listo) => {
      it.each<[string, number, Dice, object]>([
        ['a tiempo, sin respuesta', 5, undefined, DEVUELTO],
        ['tarde con el ajuste, sin respuesta (app vieja)', 1, undefined, INTACTO],
        ['tarde, «Se le devuelven»', 1, 'REFUND', DEVUELTO],
        ['tarde, «El negocio se los queda»', 1, 'KEEP', SE_LO_QUEDA],
        ['a tiempo, «se los queda» de una ventana vieja', 5, 'KEEP', INTACTO],
        ['ya empezada, sin respuesta (tablet sin actualizar)', -1, undefined, INTACTO],
        ['ya empezada, «Sí vino: ya se los descontamos»', -1, 'SETTLED', YA_DESCONTADO],
      ])('%s', async (_caso, horas, deposit, queda) => {
        const c = await reservada(horas)
        const { status, body } = await cancela(c, deposit)
        expect(status).toBe(listo)
        const quedo = await leer(c.id)
        expect(quedo).toMatchObject({ status: 'CANCELLED', ...queda })
        expect(devoluciones(c)).toHaveLength(queda === DEVUELTO ? 1 : 0)
        // Lo que se devuelve solo no lo pidió nadie.
        expect(rastros(c.id).includes('RESERVATION_DEPOSIT_REFUND_REQUESTED')).toBe(deposit === 'REFUND')
        if (listo === 200) {
          const { depositStatus, refundStatus, depositSettledAt } = quedo
          expect(body).toMatchObject({ depositStatus, refundStatus, depositSettledAt: depositSettledAt?.toISOString() ?? null })
        }
      })

      it.each([['keep'], [1], [{}], [null], [['KEEP']], ['NO_SHOW']])(
        '%j es como no decir nada: se cancela y queda sin decidir',
        async nada => {
          const c = await reservada(1)
          expect((await cancela(c, nada)).status).toBe(listo)
          expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...INTACTO })
        },
      )
    })

    it('la ya empezada que canceló una tablet vieja libera el lugar de la clase y queda sin decidir', async () => {
      const c = await clasePagada({}, -1 / 24)
      const lugares = async () =>
        (await pide('get', `/api/v1/dashboard/venues/${venueId}/class-sessions/${c.classSessionId}`)).body.enrolled
      expect(await lugares()).toBe(1)
      expect((await quitar(c)).status).toBe(204)
      expect([await lugares(), await sinDecidir(c)]).toEqual([0, true])
    })

    it('pagó todo y la cancelan ya empezada sin contestar: también queda sin decidir', async () => {
      const c = await mk({ ...PAGO_TODO(), ...EMPEZADA() })
      expect((await cancelar(c)).status).toBe(200)
      expect([await leer(c.id), await sinDecidir(c)]).toMatchObject([{ status: 'CANCELLED', ...INTACTO }, true])
    })

    describe('lo que pidió el personal', () => {
      it('ya empezada y sin contestar: 409, y nada cambia', async () => {
        const c = await mk({ ...DEL_PERSONAL(), ...EMPEZADA() })
        expect(await cancelar(c)).toMatchObject({ status: 409, body: { code: 'DEPOSIT_NEEDS_ANSWER' } })
        expect(await leer(c.id)).toEqual(c)
      })

      it.each<[Dice, object]>([
        ['REFUND', DEVUELTO],
        ['KEEP', SE_LO_QUEDA],
        ['SETTLED', YA_DESCONTADO],
      ])('ya empezada, con %s: se cancela y se aplica', async (deposit, queda) => {
        const c = await mk({ ...DEL_PERSONAL(), ...EMPEZADA() })
        expect((await cancelar(c, deposit)).status).toBe(200)
        expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...queda })
      })

      it('tarde, antes de empezar y sin contestar: se cancela y queda sin decidir', async () => {
        const c = await mk(DEL_PERSONAL())
        expect((await cancelar(c)).status).toBe(200)
        expect([await leer(c.id), await sinDecidir(c)]).toMatchObject([{ status: 'CANCELLED', ...INTACTO }, true])
      })
    })

    it('si el estudio movió la clase, cancelarla tarde devuelve', async () => {
      const c = await clasePagada({ classTimeChangedAt: hace(HORA) }, 1 / 24)
      expect((await quitar(c)).status).toBe(204)
      expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...DEVUELTO })
    })

    it('ya cancelada y sin decidir, llega «se los queda»: se aplica; si ya se había devuelto, nada cambia', async () => {
      const [sin, devuelta] = [await mk(CANCELADA()), await mk({ ...CANCELADA(), depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })]
      expect(await cancelar(sin, 'KEEP')).toMatchObject({ status: 200, body: { yaEstabaCancelada: true, depositStatus: 'FORFEITED' } })
      expect(await leer(sin.id)).toMatchObject({ status: 'CANCELLED', cancelledAt: sin.cancelledAt, ...SE_LO_QUEDA })

      expect(await cancelar(devuelta, 'KEEP')).toMatchObject({ status: 200, body: { yaEstabaCancelada: true, ...DEVUELTO } })
      expect(await leer(devuelta.id)).toEqual(devuelta)
      expect(delDeposito(devuelta)).toEqual([])
    })

    it.each<[string, Dice, Dice, object, number]>([
      ['primero la de quedárselo', 'KEEP', 'REFUND', SE_LO_QUEDA, 0],
      ['primero la de devolver', 'REFUND', 'KEEP', DEVUELTO, 1],
    ])('dos ventanas a la vez, %s: las dos 200 y gana la primera', async (_orden, primera, segunda, queda, salieron) => {
      const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
      const rs = await formadas(
        c.id,
        () => cancelar(c, primera),
        () => cancelar(c, segunda),
      )
      expect(rs.map(r => r.status)).toEqual([200, 200])
      expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...queda })
      expect(devoluciones(c)).toHaveLength(salieron)
    })

    it('la misma cancelación con la misma respuesta dos veces: una bitácora y una devolución', async () => {
      const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
      for (let vez = 0; vez < 2; vez++) expect((await cancelar(c, 'REFUND')).status).toBe(200)
      expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...DEVUELTO })
      expect(delDeposito(c)).toEqual(['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED'])
      expect(provider.refund).toHaveBeenCalledTimes(1)
    })

    describe('«No se presentó»', () => {
      it.each<[unknown, object, string[]]>([
        ['REFUND', DEVUELTO, ['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED']],
        ['KEEP', SE_LO_QUEDA, ['RESERVATION_DEPOSIT_KEPT']],
        [undefined, INTACTO, []],
        ['SETTLED', INTACTO, []],
        ['keep', INTACTO, []],
        [{}, INTACTO, []],
      ])('con deposit %j', async (deposit, queda, bitacora) => {
        const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
        const { status, body } = await noVino(c, { deposit })
        expect(status).toBe(200)
        const quedo = await leer(c.id)
        expect(quedo).toMatchObject({ status: 'NO_SHOW', ...queda })
        expect(body).toMatchObject({ depositStatus: quedo.depositStatus, refundStatus: quedo.refundStatus })
        expect(delDeposito(c)).toEqual(bitacora)
      })

      it('contestar «No vino» y qué se hace con su dinero, en el mismo toque', async () => {
        const c = await mk({ ...DEL_PERSONAL(), ...EMPEZADA() })
        expect((await noVino(c, { answersDepositQuestion: true, deposit: 'KEEP' })).status).toBe(200)
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', ...SE_LO_QUEDA })
      })

      it('sin permiso para cancelar citas, «se los queda» se marca igual y queda sin decidir', async () => {
        const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
        await conMesero(async mesero => {
          const url = `/api/v1/dashboard/venues/${venueId}/reservations/${c.id}/no-show`
          expect((await pide('post', url, { deposit: 'KEEP' }, mesero, 'WAITER')).status).toBe(200)
        })
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', ...INTACTO })
      })

      it('ya en «No asistió» y sin decidir, repetirlo con «se los queda» lo decide, con la misma hora', async () => {
        const c = await mk(NO_ASISTIO())
        expect(await noVino(c, { deposit: 'KEEP' })).toMatchObject({ status: 200, body: { depositStatus: 'FORFEITED' } })
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', noShowAt: c.noShowAt, ...SE_LO_QUEDA })
      })

      it('ya decidido, repetirlo con otra cosa no lo cambia', async () => {
        const c = await mk({ ...NO_ASISTIO(), ...RETENIDO })
        expect(await noVino(c, { deposit: 'REFUND' })).toMatchObject({ status: 200, body: { depositStatus: 'FORFEITED' } })
        expect(await leer(c.id)).toEqual(c)
        expect(provider.refund).not.toHaveBeenCalled()
      })
    })

    describe('«No asistió», y su pago entró después', () => {
      const pagoTarde = () => mk({ ...NO_ASISTIO(), depositPaidAt: new Date() })
      const dice = (c: Reservation, deposit: 'REFUND' | 'KEEP') => noVino(c, { answersDepositQuestion: true, deposit })
      const YA_DIJERON = { status: 409, body: { code: 'DEPOSIT_ALREADY_ANSWERED' } }

      it.each<['REFUND' | 'KEEP', object, string[]]>([
        ['REFUND', DEVUELTO, ['RESERVATION_DEPOSIT_REFUND_REQUESTED', 'RESERVATION_DEPOSIT_REFUNDED']],
        ['KEEP', SE_LO_QUEDA, ['RESERVATION_DEPOSIT_KEPT']],
      ])('%s dos veces (se perdió la primera respuesta): 200 las dos, hecho una vez', async (deposit, queda, bitacora) => {
        const c = await pagoTarde()
        for (let vez = 0; vez < 2; vez++) {
          const { status, body } = await dice(c, deposit)
          const { depositStatus, refundStatus } = await leer(c.id)
          expect([status, body.depositStatus, body.refundStatus]).toEqual([200, depositStatus, refundStatus])
        }
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', noShowAt: c.noShowAt, ...queda })
        expect(delDeposito(c)).toEqual(bitacora)
      })

      it('otra respuesta después de devolverlo: 409, y nada cambia', async () => {
        const c = await pagoTarde()
        await dice(c, 'REFUND')
        const antes = await leer(c.id)
        expect(await dice(c, 'KEEP')).toMatchObject(YA_DIJERON)
        expect(await leer(c.id)).toEqual(antes)
      })

      it.each(['REFUND', 'KEEP'] as const)('ya contestaron «Sí vino» y llega «No vino» con %s: 409, y nada cambia', async deposit => {
        const c = await pagoTarde()
        expect((await llamar('post', c.id, '/deposit-request/settled')).status).toBe(200)
        const antes = await leer(c.id)
        expect(antes).toMatchObject({ status: 'CHECKED_IN', ...YA_DESCONTADO })
        expect(await dice(c, deposit)).toMatchObject(YA_DIJERON)
        expect(await leer(c.id)).toEqual(antes)
        expect(provider.refund).not.toHaveBeenCalled()
      })
    })

    it.each<[string, (c: Reservation) => Promise<{ status: number }>]>([
      ['cancelar', c => cancelar(c, 'KEEP')],
      ['«No se presentó»', c => noVino(c, { deposit: 'KEEP' })],
    ])('%s: la decisión y el estado van juntos; si decidir truena, la cita sigue Confirmada', async (_puerta, toca) => {
      const c = await mk({ ...EN_LINEA(), ...EMPEZADA() })
      const truena = jest.spyOn(decisiones, 'decidirDeposito').mockRejectedValueOnce(new Error('la base no contestó'))
      try {
        expect((await toca(c)).status).toBe(500)
        expect(truena).toHaveBeenCalledTimes(1)
      } finally {
        truena.mockRestore()
      }
      expect(await leer(c.id)).toEqual(c)
    })
  })

  describe('T6 · la ficha y la página del CLIENTE dicen qué se puede contestar', () => {
    // A mediodía: dentro de 5 horas sigue siendo hoy, y dentro de 24 ya no.
    const enZona = (timezone: string) => prisma.venue.update({ where: { id: venueId }, data: { timezone } })
    beforeAll(() => enZona(zonaALas(12)))
    afterAll(() => enZona(ZONA))
    beforeEach(() => ajustar(PRENDIDO))

    const viva = (horas: number, mas: Extra = {}) => ({ ...EN_LINEA(), ...EN(horas), ...mas })
    const LLEGO = (): Extra => viva(-1, { status: 'CHECKED_IN', checkedInAt: hace(HORA / 2) })
    const NO_ASISTIO_SIN_CLASE = async (): Promise<Extra> => {
      const { id: classSessionId } = await sesion(-1 / 24)
      await prisma.classSession.update({ where: { id: classSessionId }, data: { status: 'CANCELLED' } })
      return { ...NO_ASISTIO(), productId: claseId, classSessionId }
    }
    const CANCELADA_SIN_CLASE = async (): Promise<Extra> => ({
      ...(await NO_ASISTIO_SIN_CLASE()),
      ...{ status: 'CANCELLED', noShowAt: null, cancelledAt: hace(HORA / 4) },
    })
    const LLEGO_A_SU_HORA = (): Extra => ({ ...EN(-1), status: 'CHECKED_IN', checkedInAt: hace(HORA / 2) })
    const ficha = async (c: Pick<Reservation, 'id'>) => (await llamar('get', c.id)).body
    const YA_SE_COBRO = ['CHARGED_REMAINDER', 'CHARGED_ALL']
    const CAJA = ['NOT_CHARGED', ...YA_SE_COBRO]
    const AL_CANCELARLA = ['REFUND', 'KEEP', 'SETTLED']
    it('cancelada, y después el negocio canceló su clase: «Sí vino» no se ofrece porque no se acepta', async () => {
      const c = await mk(await CANCELADA_SIN_CLASE())
      expect((await llamar('post', c.id, '/deposit-request/settled')).status).toBe(409)
      expect(await leer(c.id)).toEqual(c)
    })

    /** Cómo manda el panel cada respuesta. */
    const CONTESTA: Record<string, [string, object?]> = {
      NOT_CHARGED: ['/check-in', { answersDepositQuestion: true }],
      CHARGED_REMAINDER: ['/deposit-request/settled'],
      CHARGED_ALL: ['/deposit-request/refund', { answersDepositQuestion: true }],
      NO_SHOW: ['/no-show', { answersDepositQuestion: true }],
      REFUND: ['/deposit-request/refund'],
      KEEP: ['/deposit-request/keep'],
      SETTLED: ['/deposit-request/settled'],
    }

    type Decision = { options: string[]; onCancel: 'REFUND' | 'ASK' | null; cancelOptions: string[] }
    /** La ficha dice eso, y el servidor acepta cada respuesta que ofrece; «Todavía no le cobramos», si no la ofrece, la rechaza. */
    const ofreceSoloLoQueSeAcepta = async (nueva: () => Promise<Reservation>, { options, onCancel, cancelOptions }: Decision) => {
      const c = await nueva()
      expect((await ficha(c)).depositDecision).toEqual({
        amount: c.depositAmount!.toString(),
        options,
        onCancel,
        cancelOptions,
        noShowOptions: expect.any(Array),
      })
      const deLaCaja = options.includes('CHARGED_REMAINDER')
      for (const cual of new Set([...(deLaCaja ? ['NOT_CHARGED'] : []), ...options])) {
        const { id } = await nueva()
        const { status } = await llamar('post', id, ...CONTESTA[cual])
        expect([cual, status]).toEqual([cual, options.includes(cual) ? 200 : 409])
      }
      for (const deposit of cancelOptions) {
        const { id } = await nueva()
        expect((await llamar('delete', id, '', { deposit })).status).toBe(200)
        expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id })).toBe(false)
      }
    }

    it.each<[string, () => Extra | Promise<Extra>, string[], 'REFUND' | 'ASK' | null, string[]]>([
      ['mañana', () => viva(24), [], 'REFUND', []],
      ['hoy, antes de empezar', () => viva(5), [...CAJA, 'NO_SHOW'], 'REFUND', []],
      ['falta 1 h, ajuste prendido', () => viva(1), [...CAJA, 'NO_SHOW'], 'ASK', ['REFUND', 'KEEP']],
      ['ya empezada', () => viva(-1), [...CAJA, 'NO_SHOW'], 'ASK', AL_CANCELARLA],
      ['pagó todo, ya empezada', () => ({ ...PAGO_TODO(), ...EN(-1) }), [], 'ASK', AL_CANCELARLA],
      ['llegó sin su cuenta', LLEGO, CAJA, null, []],
      [
        'mesa sin servicio, ya empezada',
        () => viva(-1, { productId: null }),
        ['CHARGED_REMAINDER', 'CHARGED_ALL', 'NO_SHOW'],
        'ASK',
        AL_CANCELARLA,
      ],
      ['hoy, sin su cobro', () => viva(5, { depositProcessorRef: null }), ['NOT_CHARGED', 'CHARGED_REMAINDER', 'NO_SHOW'], 'ASK', ['KEEP']],
      ['«No asistió»', NO_ASISTIO, ['REFUND', 'KEEP', ...CAJA], null, []],
      ['«No asistió» y su clase se canceló', NO_ASISTIO_SIN_CLASE, ['REFUND', 'KEEP'], null, []],
      ['cancelada antes de empezar', CANCELADA, ['REFUND', 'KEEP'], null, []],
      ['cancelada ya empezada', CANCELADA_TARDE, ['REFUND', 'KEEP', 'SETTLED'], null, []],
      ['cancelada sin su cobro', () => ({ ...CANCELADA(), depositProcessorRef: null }), ['KEEP'], null, []],
      ['cancelada ya empezada, y después el negocio canceló la clase', CANCELADA_SIN_CLASE, ['REFUND', 'KEEP'], null, []],
      ['pagó todo, y su cuenta no se pudo abrir al llegar', () => ({ ...PAGO_TODO(), ...LLEGO_A_SU_HORA() }), CAJA, null, []],
    ])('depositDecision, %s; y cada respuesta que ofrece se acepta', async (_caso, extra, options, onCancel, cancelOptions) => {
      await ofreceSoloLoQueSeAcepta(async () => mk(await extra()), { options, onCancel, cancelOptions })
    })

    // «Todavía no le cobramos» abre su cuenta con el depósito descontado: con una que hizo la caja, casi nunca puede.
    const CANCELADA_POR_LA_CAJA = (id: string) => cuentaDeLaCaja(id, { status: 'CANCELLED' })
    const JUNTADA_CON_UNA_CANCELADA = async (id: string) => {
      const { id: mergedIntoOrderId } = await cuentaDeLaCaja(null, { status: 'CANCELLED' })
      return cuentaDeLaCaja(id, { status: 'CANCELLED', mergedIntoOrderId })
    }
    const DE_LA_LLEGADA_DESHECHA = (id: string) => cuentaDeLaCaja(id, { status: 'CANCELLED', tags: [ETIQUETA_LLEGADA_DESHECHA] })
    it.each<[string, () => Extra, (id: string) => Promise<unknown>, string[], 'ASK' | null, string[]]>([
      ['Terminada', () => ({ ...LLEGO(), status: 'COMPLETED', completedAt: hace(HORA / 4) }), async () => null, YA_SE_COBRO, null, []],
      ['llegó, y su cuenta no lo trae', LLEGO, cuentaDeLaCaja, YA_SE_COBRO, null, []],
      ['pagó todo, llegó, y su cuenta no lo trae', () => ({ ...PAGO_TODO(), ...LLEGO_A_SU_HORA() }), cuentaDeLaCaja, YA_SE_COBRO, null, []],
      ['Confirmada, y la caja ya le hizo su cuenta', () => viva(-1), cuentaDeLaCaja, [...YA_SE_COBRO, 'NO_SHOW'], 'ASK', AL_CANCELARLA],
      ['«No asistió», y la caja ya le hizo su cuenta', NO_ASISTIO, cuentaDeLaCaja, ['REFUND', 'KEEP', ...YA_SE_COBRO], null, []],
      ['llegó, y la caja canceló su cuenta', LLEGO, CANCELADA_POR_LA_CAJA, YA_SE_COBRO, null, []],
      ['Confirmada, y la caja canceló su cuenta', () => viva(-1), CANCELADA_POR_LA_CAJA, [...CAJA, 'NO_SHOW'], 'ASK', AL_CANCELARLA],
      [
        'Confirmada, y su cuenta se juntó con otra que se canceló',
        () => viva(-1),
        JUNTADA_CON_UNA_CANCELADA,
        [...YA_SE_COBRO, 'NO_SHOW'],
        'ASK',
        AL_CANCELARLA,
      ],
      ['llegó otra vez, tras deshacer su llegada', LLEGO, DE_LA_LLEGADA_DESHECHA, CAJA, null, []],
    ])('depositDecision con cuenta, %s', async (_caso, extra, conCuenta, options, onCancel, cancelOptions) => {
      const nueva = async () => {
        const c = await mk(extra())
        await conCuenta(c.id)
        return c
      }
      await ofreceSoloLoQueSeAcepta(nueva, { options, onCancel, cancelOptions })
    })

    it.each<[string, () => Extra]>([
      ['pagó todo y «No asistió»', () => ({ ...NO_ASISTIO(), ...PAGO_TODO(), status: 'NO_SHOW' })],
      ['retenido', () => ({ ...NO_ASISTIO(), ...RETENIDO })],
      ['devuelto', () => ({ ...CANCELADA(), depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })],
      ['ya descontado', () => ({ ...viva(-1), ...DESCONTADO() })],
      ['sin depósito', () => ({ ...viva(-1), ...SIN_DEPOSITO })],
      ['por pagar', POR_PAGAR],
    ])('%s: depositDecision null', async (_caso, extra) => {
      expect(await ficha(await mk(extra()))).toMatchObject({ depositDecision: null, depositQuestion: null })
    })

    /** Qué se contesta al marcarla «No se presentó» (`null`: no hay decisión) y si «Devolver depósito» se ofrece aparte. */
    const AMBAS = ['REFUND', 'KEEP']
    it.each<[string, () => Extra, string[] | null, boolean]>([
      ['viva, antes de su día', () => viva(24), AMBAS, true],
      ['viva, en su día', () => viva(-1), AMBAS, true],
      ['pagó todo', () => ({ ...PAGO_TODO(), ...EN(-1) }), [], true],
      ['mesa sin servicio', () => viva(-1, { productId: null }), AMBAS, true],
      ['sin su cobro', () => viva(-1, { depositProcessorRef: null }), ['KEEP'], false],
      ['anticipo del personal', () => ({ ...DEL_PERSONAL(), ...EN(-1) }), AMBAS, true],
      ['llegó sin su cuenta', LLEGO, [], true],
      ['«No asistió»', NO_ASISTIO, [], false],
      ['«No asistió», sin su cobro', () => ({ ...NO_ASISTIO(), depositProcessorRef: null }), [], false],
      ['«No asistió», del personal', () => ({ ...NO_ASISTIO(), depositRequestedAt: hace(2 * DIA) }), [], false],
      ['«No asistió» y pagó todo', () => ({ ...NO_ASISTIO(), ...PAGO_TODO(), status: 'NO_SHOW' }), null, true],
      ['cancelada antes de empezar', CANCELADA, [], false],
      ['cancelada ya empezada', CANCELADA_TARDE, [], false],
      ['retenida en «No asistió»', () => ({ ...NO_ASISTIO(), ...RETENIDO }), null, true],
      ['retenida y cancelada', () => ({ ...CANCELADA(), ...RETENIDO }), null, true],
      ['en devolución', () => ({ ...CANCELADA(), ...PEDIDA() }), null, false],
      ['devuelta', () => ({ ...CANCELADA(), ...DEVUELTO, refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' }), null, false],
      ['ya descontada', () => ({ ...viva(-1), ...DESCONTADO() }), null, false],
      ['por pagar', POR_PAGAR, null, false],
      ['sin depósito', () => ({ ...viva(-1), ...SIN_DEPOSITO }), null, false],
    ])('noShowOptions y depositRefundable, %s: lo que el servidor acepta', async (_caso, extra, noShowOptions, refundable) => {
      const c = await mk(extra())
      const { depositDecision, depositRefundable } = await ficha(c)
      expect([depositDecision?.noShowOptions ?? null, depositRefundable]).toEqual([noShowOptions, refundable])

      // Al marcarla, decide exactamente con ésas, y sin contestar queda por decidir sólo si había algo que preguntar.
      if (c.status === 'CONFIRMED' && noShowOptions)
        for (const deposit of [...AMBAS, undefined]) {
          const { id } = await mk(extra())
          expect((await llamar('post', id, '/no-show', { deposit })).status).toBe(200)
          const { status, depositStatus, refundStatus } = await leer(id)
          const hizo = refundStatus ? 'REFUND' : depositStatus === 'FORFEITED' ? 'KEEP' : null
          expect([deposit, status, hizo]).toEqual([deposit, 'NO_SHOW', deposit && noShowOptions.includes(deposit) ? deposit : null])
          if (!deposit) expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id })).toBe(noShowOptions.length > 0)
        }

      // «Devolver» se acepta si se ofrece: aparte, o en la pregunta abierta.
      const seOfrece = refundable || !!depositDecision?.options.includes('REFUND')
      expect((await llamar('post', c.id, '/deposit-request/refund')).status).toBe(seOfrece ? 200 : 409)
    })

    it('llegó con su cuenta descontada: «Devolver depósito» se ofrece, y la anula', async () => {
      const c = await mk(viva(-1))
      expect((await llamar('post', c.id, '/check-in')).status).toBe(200)
      expect(await ficha(c)).toMatchObject({ depositDecision: null, depositRefundable: true })
      expect((await llamar('post', c.id, '/deposit-request/refund')).status).toBe(200)
      expect(await ficha(c)).toMatchObject({ depositDecision: null, depositRefundable: false })
    })

    it.each<[string, () => Extra]>([
      ['dejó $300', () => viva(-1)],
      ['pagó todo', () => ({ ...PAGO_TODO(), ...EN(-1) })],
    ])('llegó con su cuenta descontada: depositDecision null, %s', async (_caso, extra) => {
      const c = await mk(extra())
      expect((await llamar('post', c.id, '/check-in')).status).toBe(200)
      expect(await ficha(c)).toMatchObject({ status: 'CHECKED_IN', depositDecision: null, depositQuestion: null })
    })

    it('una app con D1 y sin D4 recibe la pregunta del depósito en línea sólo si la puede contestar', async () => {
      const pregunta = async (extra: Extra) => (await ficha(await mk(extra))).depositQuestion
      expect(await pregunta(viva(-1))).toMatchObject({ amount: '300', orderWithoutDeposit: null })
      for (const nada of [viva(24), NO_ASISTIO(), CANCELADA_TARDE(), viva(-1, { productId: null }), { ...PAGO_TODO(), ...EN(-1) }])
        expect(await pregunta(nada)).toBeNull()
    })

    it('lo del personal conserva su depositQuestion, con `since` y `orderWithoutDeposit`', async () => {
      const { id, orderId } = await sinSuDeposito({ ...DEL_PERSONAL(), ...EN(-1) })
      const { depositQuestion, depositDecision } = await ficha({ id })
      expect(depositQuestion).toEqual({
        amount: '300',
        since: venueStartOfDay(zonaALas(12)).toISOString(),
        orderWithoutDeposit: { id: orderId, orderNumber: expect.any(String) },
      })
      expect(depositDecision).toMatchObject({ options: YA_SE_COBRO, onCancel: null })
    })

    describe('la página del CLIENTE', () => {
      it.each<[string, object, number | null]>([
        ['ajuste prendido, 2 h', PRENDIDO, 2],
        ['prendido, sin plazo', { ...PRENDIDO, minHoursBeforeCancel: null }, 0],
        ['apagado', { ...PRENDIDO, forfeitDeposit: false }, null],
      ])('depositForfeitHours con depósito en línea, %s', async (_caso, ajustes, horas) => {
        await ajustar(ajustes)
        expect(await suPagina(await mk(viva(5)))).toMatchObject({ depositForfeitHours: horas })
      })

      it('sin depósito no trae depositForfeitHours', async () => {
        expect(await suPagina(await mk(SIN_DEPOSITO))).not.toHaveProperty('depositForfeitHours')
      })

      it.each<[string, () => Extra, boolean]>([
        ['cancelada sin decidir', CANCELADA, true],
        ['«No asistió» sin decidir', NO_ASISTIO, true],
        ['devuelta', () => ({ ...CANCELADA(), depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }), false],
        ['retenida', () => ({ ...CANCELADA(), ...RETENIDO }), false],
        ['cancelada, ya descontado', () => ({ ...CANCELADA_TARDE(), depositSettledAt: new Date() }), false],
        ['viva', () => viva(-1), false],
      ])('depositPendingDecision, %s', async (_caso, extra, falta) => {
        expect(await suPagina(await mk(extra()))).toMatchObject({ depositPendingDecision: falta })
      })

      it('la información pública del negocio dice si se queda con el depósito, y no lo demás', async () => {
        await ajustar({ ...PRENDIDO, publicBookingEnabled: true })
        const { cancellationPolicy } = (await request(server).get(`/api/v1/public/venues/itest-d4-${RUN}/info`).expect(200)).body
        expect(cancellationPolicy).toMatchObject({ forfeitDeposit: true, minHoursBeforeStart: 2 })
        expect(cancellationPolicy).not.toHaveProperty('noShowFeePercent')
      })
    })
  })

  describe('T8 · el CLIENTE se entera de qué pasó con lo que pagó', () => {
    const CON_CORREO: Extra = { guestEmail: 'ana@example.test', guestPhone: '+525500000000' }
    let espias: jest.SpyInstance[]
    beforeEach(async () => {
      await ajustar(PRENDIDO)
      espias = [
        jest.spyOn(avisos, 'avisarDecisionDelDeposito'),
        jest.spyOn(avisos, 'avisarClaseCancelada'),
        jest.spyOn(emailService, 'sendDepositDecisionEmail').mockResolvedValue(true),
        jest.spyOn(emailService, 'sendReservationCancelledEmail').mockResolvedValue(true),
        jest.spyOn(whatsapp, 'sendReservationCancelledWhatsApp').mockResolvedValue(true),
      ]
    })
    // Un aviso que nadie esperó no debe caer en la prueba que sigue.
    afterEach(async () => {
      await leLlego()
      espias.forEach(e => e.mockRestore())
    })

    /** Lo que le llegó, ya terminados los avisos que nadie espera: el correo de lo decidido, el de cancelar y el WhatsApp. */
    const leLlego = async () => {
      const [decision, clase, corto, deCancelar, whats] = espias.map(e => e.mock)
      await Promise.all([...decision.results, ...clase.results].map(r => r.value))
      return {
        corto: corto.calls.map(([, d]) => d.mensaje),
        deCancelar: deCancelar.calls.map(([, d]) => d.intro),
        whats: whats.calls.length,
      }
    }
    const NADA = { corto: [], deCancelar: [], whats: 0 }
    const viva = (): Extra => ({ ...EN_LINEA(), ...EMPEZADA() })
    const noVino = (id: string, cuerpo: object) => llamar('post', id, '/no-show', cuerpo)
    const quedarse = (id: string) => llamar('post', id, '/deposit-request/keep')
    const devolver = (id: string, cuerpo = {}) => llamar('post', id, '/deposit-request/refund', cuerpo)
    const cancelar = (id: string, deposit?: string) => llamar('delete', id, '', { deposit })
    const elDia = (c: Reservation) => formatInTimeZone(c.startsAt, ZONA, "EEEE d 'de' MMMM", { locale: es })
    const TE_REGRESAMOS = (c: Reservation) => `Te regresamos los $300 de tu cita del ${elDia(c)}.`
    const SE_QUEDA = (porque: string) => (c: Reservation) =>
      `El negocio se queda con el depósito que pagaste por tu cita del ${elDia(c)} porque ${porque}.`

    it.each<[string, () => Extra, (id: string) => Promise<{ status: number }>, (c: Reservation) => string]>([
      ['«No se presentó» y se le devuelven', viva, id => noVino(id, { deposit: 'REFUND' }), TE_REGRESAMOS],
      ['«No se presentó» y se los queda', viva, id => noVino(id, { deposit: 'KEEP' }), SE_QUEDA('no asististe')],
      ['en «No asistió», «se los queda»', NO_ASISTIO, quedarse, SE_QUEDA('no asististe')],
      ['en «No asistió», «Devolver»', NO_ASISTIO, devolver, TE_REGRESAMOS],
      ['perdonar lo retenido', () => ({ ...NO_ASISTIO(), ...RETENIDO }), devolver, TE_REGRESAMOS],
      ['cancelada, «se los queda»', CANCELADA, quedarse, SE_QUEDA('se canceló con menos de 2 h')],
      ['cancelada ya empezada, «se los queda»', CANCELADA_TARDE, quedarse, SE_QUEDA('la cita ya había empezado')],
      ['cancelada, «Devolver»', CANCELADA, devolver, TE_REGRESAMOS],
      ['ya cancelada, y llega la respuesta', CANCELADA, id => cancelar(id, 'REFUND'), TE_REGRESAMOS],
    ])('%s: un correo corto y ningún WhatsApp; repetirlo, ni uno más', async (_caso, extra, toca, mensaje) => {
      const c = await mk({ ...extra(), ...CON_CORREO })
      expect((await toca(c.id)).status).toBe(200)
      const uno = { ...NADA, corto: [mensaje(c)] }
      expect(await leLlego()).toEqual(uno)
      await toca(c.id)
      expect(await leLlego()).toEqual(uno)
    })

    it.each<[string, () => Extra, (id: string) => Promise<{ status: number }>]>([
      ['«Devolver» en una cita viva', EN_LINEA, devolver],
      ['la caja: «Le cobramos todo»', viva, id => devolver(id, { answersDepositQuestion: true })],
      ['la caja: «Le cobramos todo», ya cancelada', CANCELADA_TARDE, id => devolver(id, { answersDepositQuestion: true })],
      ['la caja: «Le cobramos sólo lo que faltaba», ya cancelada', CANCELADA_TARDE, id => llamar('post', id, '/deposit-request/settled')],
      ['«No se presentó» sin decir qué se hace', viva, id => noVino(id, {})],
    ])('%s: ninguno', async (_caso, extra, toca) => {
      const c = await mk({ ...extra(), ...CON_CORREO })
      expect((await toca(c.id)).status).toBe(200)
      expect(await leLlego()).toEqual(NADA)
    })

    it('si el banco no acepta la devolución, no se le dice que se le regresó', async () => {
      provider.refund.mockResolvedValue({ refundId: `re_${alAzar()}`, status: 'FAILED' })
      const c = await mk({ ...viva(), ...CON_CORREO })
      expect((await noVino(c.id, { deposit: 'REFUND' })).status).toBe(200)
      expect(await leer(c.id)).toMatchObject({ refundStatus: 'FAILED' })
      expect(await leLlego()).toEqual(NADA)
    })

    it('el banco todavía no contesta: dice que ya se pidió, no que se le regresó', async () => {
      provider.refund.mockResolvedValue({ refundId: `re_${alAzar()}`, status: 'PENDING' })
      const [noVinoEl, cancelada] = [await mk({ ...viva(), ...CON_CORREO }), await mk({ ...viva(), ...CON_CORREO })]
      expect((await noVino(noVinoEl.id, { deposit: 'REFUND' })).status).toBe(200)
      expect((await cancelar(cancelada.id, 'REFUND')).status).toBe(200)
      for (const { id } of [noVinoEl, cancelada]) expect(await leer(id)).toMatchObject({ refundStatus: 'PENDING' })
      expect(await leLlego()).toEqual({
        corto: [`Ya pedimos que te regresen los $300 de tu cita del ${elDia(noVinoEl)}.`],
        deCancelar: ['ITEST D4 Venue canceló tu reservación. Ya pedimos que te regresen los $300 a tu tarjeta.'],
        whats: 1,
      })
    })

    it.each<[string | undefined, string | null, number]>([
      ['REFUND', 'ITEST D4 Venue canceló tu reservación. Te regresamos los $300 a tu tarjeta.', 1],
      ['KEEP', 'Tu reservación quedó cancelada. El negocio se queda con el depósito que pagaste porque la cita ya había empezado.', 0],
      [undefined, 'ITEST D4 Venue canceló tu reservación. El negocio todavía no decide qué pasa con el depósito que pagaste.', 1],
      ['SETTLED', null, 0],
    ])('cancelar ya empezada con %s: sólo el correo de cancelar', async (deposit, intro, whats) => {
      const { id } = await mk({ ...viva(), ...CON_CORREO })
      expect((await cancelar(id, deposit)).status).toBe(200)
      expect(await leLlego()).toEqual({ corto: [], deCancelar: intro ? [intro] : [], whats })
    })

    /** Lo que le queda al negocio puede cambiar desde su propio Stripe, y Avoqado enterarse tarde: ahí no se le dice ninguna cifra. */
    describe.each<[string, Devolucion['status'], boolean]>([
      ['ya hechos', 'SUCCEEDED', false],
      ['pendientes', 'PENDING', false],
      ['ya hechos, y luego cambió de clase', 'SUCCEEDED', true],
    ])('🔴 con $150 devueltos desde el Stripe del negocio, %s', (_como, status, cambia) => {
      const lo = cambia ? 'clase' : 'cita'

      it.each<[string, (id: string) => Promise<{ status: number }>, (dia: string) => object]>([
        [
          '«No se presentó» y se lo queda',
          id => noVino(id, { deposit: 'KEEP' }),
          dia => ({ corto: [`El negocio se queda con el depósito que pagaste por tu ${lo} del ${dia} porque no asististe.`] }),
        ],
        [
          'cancelar y quedárselo',
          id => cancelar(id, 'KEEP'),
          () => ({
            deCancelar: [
              `Tu reservación quedó cancelada. El negocio se queda con el depósito que pagaste porque la ${lo} ya había empezado.`,
            ],
          }),
        ],
        [
          'cancelar sin decidir',
          id => cancelar(id),
          () => ({
            deCancelar: ['ITEST D4 Venue canceló tu reservación. El negocio todavía no decide qué pasa con el depósito que pagaste.'],
            whats: 1,
          }),
        ],
      ])('%s: ningún importe en lo que le llega, y su página dice los $300 que pagó', async (_caso, toca, aviso) => {
        const enUnaClase = { depositAmount: pesos(300), cobroAceptado: cobro('300.00', '500.00') }
        const { id: pagada, depositProcessorRef } = await (cambia ? clasePagada(enUnaClase) : mk(viva()))
        porFuera.set(depositProcessorRef!, status)
        await registrarDevolucionesPorFuera()
        const suCaso = { reservationId: pagada, category: CATEGORIA_DEVUELTO_POR_FUERA }
        expect(await prisma.moneyAnomaly.count({ where: suCaso })).toBe(status === 'PENDING' ? 0 : 1)
        if (cambia) {
          const { id: newClassSessionId } = await sesion(3)
          await reservas.rescheduleClassReservation({
            venueId: venueId!,
            reservationId: pagada,
            newClassSessionId,
            rescheduledBy: staffId!,
          })
        }
        const c = await prisma.reservation.update({
          where: { id: cambia ? (await leer(pagada)).changedToReservationId! : pagada },
          data: { ...EMPEZADA(), ...CON_CORREO },
        })

        expect((await toca(c.id)).status).toBe(200)
        expect(await leLlego()).toEqual({ ...NADA, ...aviso(elDia(c)) })
        expect(await suPagina(c)).toMatchObject({ depositAmount: '300' })
      })
    })

    it('una clase de 20 que se cancela y se devuelve: ni una llamada de más a Stripe', async () => {
      const una = await clasePagada({ ...CON_CORREO, status: 'CONFIRMED' })
      const { classSessionId, startsAt, endsAt, productId } = una
      const enLaClase = { classSessionId, startsAt, endsAt, blockedEndsAt: endsAt, productId }
      for (let i = 1; i < 20; i++) await mk({ ...PAGO_TODO(), ...CON_CORREO, depositAmount: pesos(250), ...enLaClase })
      expect((await pide('post', `/api/v1/dashboard/venues/${venueId}/class-sessions/${classSessionId}/cancel`)).status).toBe(200)
      expect(await leLlego()).toEqual({
        corto: [],
        deCancelar: Array(20).fill('ITEST D4 Venue canceló la clase. Te regresamos los $250 a tu tarjeta.'),
        whats: 20,
      })
      const llamadas = Object.fromEntries(Object.entries(provider).map(([cual, f]) => [cual, f.mock.calls.length]))
      expect(llamadas).toMatchObject({ refund: 20, listRefunds: 20, getRefund: 0, listAccountRefunds: 0 })
    })

    it('cancelar la clase: a quien seguía, su correo de cancelar; a quien no asistió, el corto', async () => {
      const seguia = await clasePagada({ ...CON_CORREO, status: 'CONFIRMED' }, 0)
      const { classSessionId, startsAt, endsAt, productId } = seguia
      const noAsistio = { ...PAGO_TODO(), depositAmount: pesos(250), status: 'NO_SHOW' as const, noShowAt: new Date(), ...CON_CORREO }
      const enLaClase = { classSessionId, startsAt, endsAt, blockedEndsAt: endsAt, productId }
      await mk({ ...noAsistio, ...enLaClase })
      // Lo que ya se había quedado el negocio no cambia, y no se le vuelve a decir.
      await mk({ ...noAsistio, ...enLaClase, ...RETENIDO })

      const url = `/api/v1/dashboard/venues/${venueId}/class-sessions/${classSessionId}/cancel`
      expect((await pide('post', url)).status).toBe(200)

      expect(await leLlego()).toEqual({
        corto: [`Te regresamos los $250 de tu clase del ${elDia(seguia)}.`],
        deCancelar: ['ITEST D4 Venue canceló la clase. Te regresamos los $250 a tu tarjeta.'],
        whats: 1,
      })
      expect((await pide('post', url)).status).toBe(200)
      expect((await leLlego()).corto).toHaveLength(1)
    })

    it('cancelar la clase y el banco no acepta ninguna devolución: el correo de cancelar sale, sin decir que se les regresó', async () => {
      provider.refund.mockResolvedValue({ refundId: `re_${alAzar()}`, status: 'FAILED' })
      const una = await clasePagada({ ...CON_CORREO, status: 'CONFIRMED' })
      const { classSessionId, startsAt, endsAt, productId } = una
      const otra = await mk({
        ...PAGO_TODO(),
        ...CON_CORREO,
        ...{ depositAmount: pesos(250), classSessionId, startsAt, endsAt, blockedEndsAt: endsAt, productId },
      })

      expect((await pide('post', `/api/v1/dashboard/venues/${venueId}/class-sessions/${classSessionId}/cancel`)).status).toBe(200)

      for (const { id } of [una, otra]) expect(await leer(id)).toMatchObject({ status: 'CANCELLED', refundStatus: 'FAILED' })
      expect(await leLlego()).toEqual({ corto: [], deCancelar: [undefined, undefined], whats: 2 })
    })

    /** La CAJERA decide sobre su dinero en una ventana que enseña una hora, y mientras tanto RECEPCIÓN la reagenda. */
    describe('🔴 la reagendaron con la ventana de la CAJERA abierta (`expectedStartsAt`)', () => {
      const CAMBIO_DE_HORA = {
        status: 409,
        body: { code: 'APPOINTMENT_TIME_CHANGED', message: 'La cita cambió de hora. Revísala antes de decir qué hacemos con su dinero.' },
      }
      const SIN_DECIDIR_SU_DINERO = {
        status: 409,
        body: { code: 'APPOINTMENT_TIME_CHANGED', message: 'La cita cambió de hora. Revísala antes de seguir.' },
      }
      const agendada = () => mk({ ...EN_LINEA(), ...CON_CORREO })
      const reagendar = (id: string) => prisma.reservation.update({ where: { id }, data: EN(4) })
      const viendo = (c: Reservation, deposit = 'KEEP') => ({ deposit, expectedStartsAt: c.startsAt.toISOString() })
      const nadaCambio = async (c: Reservation) => {
        expect([await leer(c.id), await leLlego(), rastros(c.id)]).toEqual([c, NADA, []])
        expect(provider.refund).not.toHaveBeenCalled()
      }

      describe.each<[string, string, (id: string, cuerpo: object) => Promise<any>, () => Extra]>([
        ['«No se presentó»', 'NO_SHOW', noVino, NO_ASISTIO],
        ['cancelar', 'CANCELLED', (id, cuerpo) => llamar('delete', id, '', cuerpo), CANCELADA],
      ])('%s', (_puerta, status, toca, yaMarcada) => {
        it.each(['KEEP', 'REFUND'])('antes de que confirme %s: 409, y no se escribe nada', async deposit => {
          const vista = await agendada()
          const c = await reagendar(vista.id)
          expect(await toca(c.id, viendo(vista, deposit))).toMatchObject(CAMBIO_DE_HORA)
          await nadaCambio(c)
        })

        it('entre que el SERVIDOR la lee y la escribe: 409, y se queda con su hora nueva', async () => {
          const c = await agendada()
          const { startsAt, endsAt } = EN(4)
          const rs = await formadas(
            c.id,
            () => llamar('put', c.id, '', { startsAt, endsAt }),
            () => toca(c.id, viendo(c)),
          )
          expect(rs).toMatchObject([{ status: 200 }, CAMBIO_DE_HORA])
          expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', startsAt, ...INTACTO })
          expect(await leLlego()).toEqual(NADA)
        })

        it('con su hora de hoy, se hace', async () => {
          const c = await agendada()
          expect((await toca(c.id, viendo(c))).status).toBe(200)
          expect(await leer(c.id)).toMatchObject({ status, ...RETENIDO })
        })

        it('se perdió la respuesta y lo repite: contesta lo ya hecho, aunque la hora ya no sea ésa', async () => {
          const vista = await agendada()
          expect((await toca(vista.id, viendo(vista))).status).toBe(200)
          const aviso = await leLlego()
          const c = await reagendar(vista.id)
          expect(await toca(c.id, viendo(vista))).toMatchObject({ status: 200, body: { status, ...RETENIDO } })
          expect([await leer(c.id), await leLlego()]).toEqual([c, aviso])
        })

        it('otra persona ya la había marcado con su hora nueva, sin decidir su dinero: 409, y nada cambia', async () => {
          const c = await mk({ ...yaMarcada(), ...CON_CORREO })
          expect(await toca(c.id, { deposit: 'KEEP', expectedStartsAt: hace(3 * HORA).toISOString() })).toMatchObject(CAMBIO_DE_HORA)
          await nadaCambio(c)
        })

        it('sin `deposit`, la hora también cuenta: 409, sin hablar de su dinero, y nada cambia', async () => {
          const vista = await agendada()
          const c = await reagendar(vista.id)
          expect(await toca(c.id, { expectedStartsAt: vista.startsAt.toISOString() })).toMatchObject(SIN_DECIDIR_SU_DINERO)
          await nadaCambio(c)
        })

        it('sin `deposit` y con su hora de hoy, se hace, y su dinero sigue sin decidir', async () => {
          const c = await mk({ ...EN_LINEA(), ...EMPEZADA(), ...CON_CORREO })
          expect((await toca(c.id, { expectedStartsAt: c.startsAt.toISOString() })).status).toBe(200)
          expect(await leer(c.id)).toMatchObject({ status, ...INTACTO })
        })

        it.each<[string, object]>([
          ['sin la hora (apps de antes)', {}],
          ['la hora en null es no mandarla', { deposit: 'KEEP', expectedStartsAt: null }],
        ])('%s: se hace, aunque la hayan reagendado', async (_caso, cuerpo) => {
          const { id } = await agendada()
          await reagendar(id)
          expect((await toca(id, cuerpo)).status).toBe(200)
          expect(await leer(id)).toMatchObject({ status })
        })

        it.each([['ayer'], [10], [{}]])('%j no es una hora: 400, y nada cambia', async expectedStartsAt => {
          const c = await agendada()
          expect(await toca(c.id, { deposit: 'KEEP', expectedStartsAt })).toMatchObject({
            status: 400,
            body: { message: expect.stringContaining('La hora de la cita no es válida') },
          })
          await nadaCambio(c)
        })
      })

      it('«No se presentó» de quien no puede cancelar citas: tampoco la marca', async () => {
        const vista = await agendada()
        const c = await reagendar(vista.id)
        await conMesero(async mesero => {
          const url = `/api/v1/dashboard/venues/${venueId}/reservations/${c.id}/no-show`
          // Lo que diga de su dinero no cuenta, así que tampoco se le habla de él.
          expect(await pide('post', url, viendo(vista), mesero, 'WAITER')).toMatchObject(SIN_DECIDIR_SU_DINERO)
        })
        await nadaCambio(c)
      })
    })

    describe('una clase que se quedó sin liga para pagarla (hz:0e9fdf20:D3)', () => {
      const cancelarClase = (id: string) => pide('post', `/api/v1/dashboard/venues/${venueId}/class-sessions/${id}/cancel`)

      it('Stripe falla y se suelta: nadie pregunta por un dinero que no entró, y cancelar la clase no le devuelve ni le escribe', async () => {
        await ajustar({ publicBookingEnabled: true })
        const { id: classSessionId } = await sesion(2)
        const cuerpo = { classSessionId, guestName: 'Ana', ...CON_CORREO }
        const alta = await request(server).post(`/api/v1/public/venues/itest-d4-${RUN}/reservations`).send(cuerpo)
        expect(alta).toMatchObject({ status: 400, body: { code: 'CLASS_PAYMENT_UNAVAILABLE' } })

        const { id: customerId } = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Ana' } })
        const { id } = await prisma.reservation.findFirstOrThrow({ where: { classSessionId } })
        // Lo que aceptó se queda escrito, pero sin pago no dice nada. Para hoy, que es cuando la caja avisa.
        const soltada = await prisma.reservation.update({ where: { id }, data: { customerId, startsAt: new Date() } })
        const SOLTADA = { status: 'CANCELLED', depositStatus: 'EXPIRED', depositPaidAt: null, refundStatus: null }
        expect(soltada).toMatchObject({ ...SOLTADA, cobroAceptado: { hoy: '250.00', enLaCita: '0.00' } })

        const nadieLaPregunta = async () => {
          expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: id })).toBe(false)
          expect((await llamar('get', id)).body).toMatchObject({ depositDecision: null, depositQuestion: null })
          const caja = await pide('get', `/api/v1/mobile/venues/${venueId}/customers/${customerId}/unused-deposits`)
          expect(caja).toMatchObject({ status: 200, body: { deposits: [], accounts: [] } })
          await abrirCasosDeAnticiposSinRespuesta()
          expect(await prisma.moneyAnomaly.count({ where: { reservationId: id } })).toBe(0)
        }
        await nadieLaPregunta()
        expect(await suPagina(soltada)).toMatchObject({ status: 'CANCELLED', depositStatus: null })

        expect(await cancelarClase(classSessionId)).toMatchObject({ status: 200, body: { depositRefunds: { count: 0 } } })
        expect(await leer(id)).toMatchObject(SOLTADA)
        await prisma.reservation.update({ where: { id }, data: { startsAt: hace(4 * DIA), endsAt: hace(4 * DIA) } })
        await nadieLaPregunta()
        expect(provider.refund).not.toHaveBeenCalled()
        expect(await leLlego()).toEqual(NADA)
      })

      it.each([
        ['la tarea la soltó antes de que se guardara la liga', true],
        ['la liga se guardó antes de que pasara la tarea', false],
      ])('el CLIENTE paga y %s', async (_caso, soltarPrimero) => {
        const porPagar = {
          ...CON_CORREO,
          status: 'PENDING',
          depositStatus: 'PENDING',
          depositPaidAt: null,
          depositProcessorRef: null,
        } as const
        const c = await clasePagada({ ...porPagar, createdAt: hace(HORA) })
        const checkoutSessionId = `cs_d4_${RUN}_${alAzar()}`
        const pasos = [soltarClasesSinLiga, () => prisma.reservation.update({ where: { id: c.id }, data: { checkoutSessionId } })]
        for (const paso of soltarPrimero ? pasos : pasos.reverse()) await paso()

        await processStripeConnectWebhookEvent({
          id: `evt_d4_${RUN}_${alAzar()}`,
          type: 'checkout.session.completed',
          account: 'acct_d4',
          data: {
            id: checkoutSessionId,
            payment_status: 'paid',
            payment_intent: `pi_${checkoutSessionId}`,
            metadata: { type: 'class_reservation' },
          },
        } as any)

        const caso = await prisma.moneyAnomaly.findFirst({ where: { reservationId: c.id } })
        if (soltarPrimero) {
          expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...DEVUELTO })
          expect(caso).toMatchObject({ category: CATEGORIA_COBRO_EN_CANCELADA, resolutionKind: 'DEVUELTO', resolvedAt: expect.any(Date) })
        } else {
          expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', ...INTACTO })
          expect(caso).toBeNull()
        }
        expect(provider.refund).toHaveBeenCalledTimes(soltarPrimero ? 1 : 0)
        expect(await depositoSinDecidir(prisma, { venueId: venueId!, reservationId: c.id })).toBe(false)
      })
    })
  })

  describe('T9 · por el MCP: cancelar y «No se presentó» preguntan, y contestar sirve también para lo pagado en línea', () => {
    type Cliente = { llama: (tool: string, c: Reservation, args?: object) => Promise<any>; cierra: () => Promise<void> }
    /** Como llega a la herramienta; la firma del catálogo tiene su propia prueba, abajo. */
    const conectar = async (corePermissions: string[]): Promise<Cliente> => {
      const alcance = alcanceDe(corePermissions)
      const mcpServer = new McpServer({ name: 'd4', version: '1' })
      registerReservationTools(mcpServer, alcance)
      registerReservationDepositTools(mcpServer, alcance)
      const cliente = new Client({ name: 'd4', version: '1' })
      const [a, b] = InMemoryTransport.createLinkedPair()
      await Promise.all([mcpServer.connect(a), cliente.connect(b)])
      return {
        llama: async (name, c, args = {}) => {
          const r: any = await cliente.callTool({ name, arguments: { venueId, confirmationCode: c.confirmationCode, ...args } })
          if (r.isError) throw new Error(r.content[0].text)
          return JSON.parse(r.content[0].text)
        },
        cierra: () => cliente.close(),
      }
    }
    const alcanceDe = (corePermissions: string[]) =>
      ({
        staffId,
        activeOrg: orgId,
        allowedVenueIds: [venueId],
        scopes: ['mcp:read', 'mcp:write'],
        perVenueAccess: new Map([[venueId, { role: 'OWNER', corePermissions }]]),
      }) as unknown as McpScope

    let gerente: Cliente
    /** Cambia citas y no las cancela. */
    let mesero: Cliente
    const enZona = (timezone: string) => prisma.venue.update({ where: { id: venueId }, data: { timezone } })
    beforeAll(async () => {
      await enZona(zonaALas(12))
      gerente = await conectar(['*:*'])
      mesero = await conectar(['reservations:read', 'reservations:update'])
    })
    afterAll(async () => {
      await Promise.all([gerente?.cierra(), mesero?.cierra()])
      await enZona(ZONA)
    })
    beforeEach(() => ajustar(PRENDIDO))

    const cancela = (c: Reservation, args: object = {}) => gerente.llama('cancel_reservation', c, args)
    const noVino = (c: Reservation, args: object = {}, quien = gerente) =>
      quien.llama('set_reservation_status', c, { status: 'no_show', ...args })
    const contesta = (c: Reservation, answer: string, mas: object = {}, quien = gerente) =>
      quien.llama('answer_reservation_deposit', c, { answer, ...mas })
    const sinDecidir = (c: Reservation) => depositoSinDecidir(prisma, { venueId: venueId!, reservationId: c.id })
    const empezada = (mas: Extra = {}) => mk({ ...EN_LINEA(), ...EMPEZADA(), ...mas })
    const SE_LO_QUEDA = { ...RETENIDO, refundStatus: null, depositSettledAt: null }
    const YA_DESCONTADO = { ...INTACTO, depositSettledAt: expect.any(Date) }
    /** Lo contesta y no cambia nada. */
    const seNiega = async (c: Reservation, hace: () => Promise<any>, con: object) => {
      const r = await hace()
      expect(r).toMatchObject({ ok: false, ...con })
      expect(r.confirmationToken).toBeUndefined()
      expect(await leer(c.id)).toEqual(c)
      return r
    }
    const PIDE = (...options: string[]) => ({ needsDepositAnswer: true, code: 'DEPOSIT_NEEDS_ANSWER', options })
    /** Lo que quedó en la Bitácora con esa acción, una por vez. */
    const anotado = (c: Reservation, action: string) =>
      (logAction as jest.Mock).mock.calls.flatMap(([r]) => (r.entityId === c.id && r.action === action ? [r.data] : []))
    /** El renglón del asistente: el servicio deja además el suyo, sin la respuesta. */
    const alMarcarla = (c: Reservation) => anotado(c, 'RESERVATION_NO_SHOW').filter(d => d.source === 'customer-mcp')
    /** Lo que falta se contesta por aquí mismo: no manda a una herramienta que todavía no se ofrece. */
    const QUEDA_POR_DECIDIR = /Sus \$300 quedan por decidir: .*vuelve a llamar con deposit, .*en la ficha de la cita, en el panel\.( |$)/
    /** Lo que el banco hizo con la devolución, y cómo se dice. */
    const SIN_LLEGAR = [
      ['PENDING', /La devolución de su depósito sigue en proceso/],
      ['FAILED', /La devolución de su depósito falló/],
    ] as const

    describe('cancel_reservation', () => {
      it.each([{}, { confirm: true }])('ya empezada y sin decir qué se hace con su dinero, %j: pregunta y no cancela', async args => {
        const c = await empezada()
        const r = await seNiega(c, () => cancela(c, args), PIDE('refund', 'keep', 'settled'))
        expect(r.question).toMatch(/\$300.*refund: .*keep: .*settled: /)
        expect(devoluciones(c)).toEqual([])
      })

      it('lo del personal contesta además el mismo error que el panel', async () => {
        const c = await mk({ ...DEL_PERSONAL(), ...EMPEZADA() })
        await seNiega(c, () => cancela(c, { confirm: true }), {
          ...PIDE('refund', 'keep', 'settled'),
          error: 'Ana trae $300 de anticipo y su cita ya empezó. Primero di qué pasó en la caja',
        })
      })

      it('tarde con el ajuste, antes de empezar: pregunta sin «ya se los descontaron»', async () => {
        const c = await mk({ ...EN_LINEA(), ...EN(1) })
        await seNiega(c, () => cancela(c), { ...PIDE('refund', 'keep'), error: expect.stringMatching(/^Ana trae \$300 de depósito/) })
      })

      it.each<[string, () => Extra, object, string | null]>([
        ['a tiempo', () => ({ ...EN_LINEA(), ...EN(5) }), {}, 'Se le devuelven $300 a su tarjeta.'],
        ['tarde, refund', () => EN_LINEA(), { deposit: 'refund' }, 'Se le devuelven $300 a su tarjeta.'],
        ['tarde, keep', () => EN_LINEA(), { deposit: 'keep' }, 'El negocio se queda con sus $300: no se le devuelven.'],
        [
          'ya empezada, settled',
          () => ({ ...EN_LINEA(), ...EMPEZADA() }),
          { deposit: 'settled' },
          'Sus $300 ya se le descontaron en la caja: no se le devuelve nada.',
        ],
        ['sin depósito', () => ({ ...EN_LINEA(), ...EMPEZADA(), ...SIN_DEPOSITO }), {}, null],
      ])('vista previa, %s', async (_caso, extra, args, dinero) => {
        const c = await mk(extra())
        const { message } = await seNiega(c, () => cancela(c, args), { requiresConfirmation: true })
        if (dinero) expect(message).toContain(dinero)
        else expect(message).not.toMatch(/depósito|anticipo|\$/)
      })

      it.each<[string, () => Extra, string, string[]]>([
        ['a tiempo, keep', () => ({ ...EN_LINEA(), ...EN(5) }), 'keep', ['refund']],
        ['tarde y sin empezar, settled', EN_LINEA, 'settled', ['refund', 'keep']],
        ['sin su cobro, refund', () => ({ ...EN_LINEA(), depositProcessorRef: null }), 'refund', ['keep']],
        ['sin depósito, keep', () => ({ ...EN_LINEA(), ...SIN_DEPOSITO }), 'keep', []],
      ])('%s: hoy no aplica, dice cuáles sí y no cancela', async (_caso, extra, deposit, options) => {
        const c = await mk(extra())
        for (const confirm of [undefined, true])
          await seNiega(c, () => cancela(c, { deposit, confirm }), { code: 'DEPOSIT_OPTION_NOT_AVAILABLE', options })
      })

      it.each(['refund', 'keep', 'settled'])('con deposit %s y confirm deja lo mismo que el panel', async deposit => {
        const [porMcp, porElPanel] = [await empezada(), await empezada()]
        expect(await cancela(porMcp, { deposit, confirm: true })).toMatchObject({ ok: true, reservation: { status: 'CANCELLED' } })
        expect((await llamar('delete', porElPanel.id, '', { deposit: deposit.toUpperCase() })).status).toBe(200)
        const quedo = async (c: Reservation) => {
          const { status, depositStatus, refundStatus, depositSettledAt } = await leer(c.id)
          return { status, depositStatus, refundStatus, saldado: !!depositSettledAt, salieron: devoluciones(c).length }
        }
        expect(await quedo(porMcp)).toEqual(await quedo(porElPanel))
        expect(await sinDecidir(porMcp)).toBe(false)
      })

      it('lo contestado dejó de aplicar mientras se escribía: se cancela, y dice que su dinero queda por decidir', async () => {
        const c = await mk(EN_LINEA())
        const { cancelReservation } = reservas
        const enEseInstante = jest.spyOn(reservas, 'cancelReservation').mockImplementationOnce(async (...a) => {
          await ajustar({ forfeitDeposit: false })
          return cancelReservation(...a)
        })
        try {
          expect(await cancela(c, { deposit: 'keep', confirm: true })).toMatchObject({
            ok: true,
            reservation: { status: 'CANCELLED', ...INTACTO },
            message: expect.stringMatching(QUEDA_POR_DECIDIR),
          })
        } finally {
          enEseInstante.mockRestore()
        }
        expect([await leer(c.id), await sinDecidir(c)]).toMatchObject([{ status: 'CANCELLED', ...INTACTO }, true])
      })

      it.each(SIN_LLEGAR)('la devolución queda %s: se cancela y lo dice', async (status, dice) => {
        provider.refund.mockResolvedValue({ refundId: `re_${alAzar()}`, status })
        const c = await empezada()
        expect(await cancela(c, { deposit: 'refund', confirm: true })).toMatchObject({
          ok: true,
          reservation: { status: 'CANCELLED', refundStatus: status },
          message: expect.stringMatching(dice),
        })
      })

      describe('ya cancelada y sin decidir', () => {
        const SIN_SU_COBRO = () => ({ ...CANCELADA(), depositProcessorRef: null })
        it.each<[string, () => Extra, string[]]>([
          ['antes de empezar', CANCELADA, ['refund', 'keep']],
          ['ya empezada', CANCELADA_TARDE, ['refund', 'keep', 'settled']],
          ['sin su cobro', SIN_SU_COBRO, ['keep']],
        ])('%s, sin deposit: pregunta qué se hace con su dinero', async (_caso, extra, options) => {
          const c = await mk(extra())
          for (const confirm of [undefined, true]) await seNiega(c, () => cancela(c, { confirm }), PIDE(...options))
        })

        it.each<[string, () => Extra, string, string[]]>([
          ['cancelada antes de empezar, settled', CANCELADA, 'settled', ['refund', 'keep']],
          ['sin su cobro, refund', SIN_SU_COBRO, 'refund', ['keep']],
        ])('%s: no aplica, y dice cuáles sí', async (_caso, extra, deposit, options) => {
          const c = await mk(extra())
          for (const confirm of [undefined, true])
            await seNiega(c, () => cancela(c, { deposit, confirm }), { code: 'DEPOSIT_OPTION_NOT_AVAILABLE', options })
        })

        it.each<[string, string, string, object, RegExp]>([
          ['refund', 'Se le devuelven $300 a su tarjeta.', 'REFUND_REQUESTED', DEVUELTO, /Su depósito ya se devolvió/],
          ['keep', 'El negocio se queda con sus $300: no se le devuelven.', 'KEPT', SE_LO_QUEDA, /El negocio se quedó con su depósito/],
          [
            'settled',
            'Sus $300 ya se le descontaron en la caja: no se le devuelve nada.',
            'SETTLED',
            YA_DESCONTADO,
            /ya se le descontó en la caja/,
          ],
        ])(
          'deposit %s: la vista previa habla de su dinero y con el «sí» se aplica; repetido, «listo»',
          async (deposit, dinero, rastro, queda, hecho) => {
            const c = await mk(CANCELADA_TARDE())
            const { message } = await seNiega(c, () => cancela(c, { deposit }), { requiresConfirmation: true })
            expect(message).toContain(dinero)
            // Ya se canceló y ya se le avisó: ninguna de las dos cosas pasa otra vez.
            expect(message).toMatch(/^Ya está cancelada .*sólo falta su dinero\./)
            expect(message).not.toMatch(/Se cancela/)
            expect(message.includes('No se le avisa: no dejó correo.')).toBe(deposit !== 'settled')
            for (let vez = 0; vez < 2; vez++)
              expect(await cancela(c, { deposit, confirm: true })).toMatchObject({
                ok: true,
                alreadyCancelled: true,
                message: expect.stringMatching(hecho),
              })
            expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', cancelledAt: c.cancelledAt, ...queda })
            expect(devoluciones(c)).toHaveLength(deposit === 'refund' ? 1 : 0)
            // Una sola vez, y dice que fue por el asistente.
            expect(anotado(c, `RESERVATION_DEPOSIT_${rastro}`)).toEqual([expect.objectContaining({ source: 'customer-mcp' })])
            expect(anotado(c, 'RESERVATION_CANCELLED')).toEqual([])
          },
        )

        it('por el catálogo: la respuesta va firmada; repetirla tras perder la respuesta también es «listo»', async () => {
          const c = await mk(CANCELADA())
          const catalogo = await conectarPorElCatalogo(s => registerReservationTools(s, alcanceDe(['*:*'])), alcanceDe(['*:*']))
          try {
            const args = { venueId: venueId!, confirmationCode: c.confirmationCode }
            expect(await catalogo.call('cancel_reservation', args)).toMatchObject(PIDE('refund', 'keep'))
            const { confirmationToken, confirmationArguments } = await catalogo.call('cancel_reservation', { ...args, deposit: 'refund' })
            const si = (mas: object = {}) =>
              catalogo.call('cancel_reservation', { ...confirmationArguments, ...mas, confirm: true, confirmationToken })
            expect(await si({ deposit: 'keep' })).toMatchObject({ ok: false, field: 'confirmationToken' })
            expect(await leer(c.id)).toEqual(c)
            for (let vez = 0; vez < 2; vez++) expect(await si()).toMatchObject({ ok: true, alreadyCancelled: true, ...DEVUELTO })
            expect(devoluciones(c)).toHaveLength(1)
          } finally {
            await catalogo.close()
          }
        })
      })

      it.each<[string, Extra, RegExp]>([
        ['ya se lo había quedado el negocio', RETENIDO, /El negocio se quedó con su depósito/],
        ['no tenía depósito', SIN_DEPOSITO, /no se canceló otra vez\.$/],
      ])('ya cancelada y %s: «listo», sin mover nada', async (_caso, extra, dice) => {
        const c = await mk({ ...CANCELADA(), ...extra })
        for (const args of [{}, { deposit: 'refund' }, { deposit: 'refund', confirm: true }])
          expect(await cancela(c, args)).toMatchObject({ ok: true, alreadyCancelled: true, message: expect.stringMatching(dice) })
        expect(await leer(c.id)).toEqual(c)
        expect(provider.refund).not.toHaveBeenCalled()
      })

      it('por el catálogo: la respuesta va firmada en la vista previa; con otra, no se hace', async () => {
        const c = await empezada()
        const catalogo = await conectarPorElCatalogo(s => registerReservationTools(s, alcanceDe(['*:*'])), alcanceDe(['*:*']))
        try {
          const args = { venueId: venueId!, confirmationCode: c.confirmationCode }
          expect(await catalogo.call('cancel_reservation', args)).toMatchObject(PIDE('refund', 'keep', 'settled'))
          const { confirmationToken, confirmationArguments } = await catalogo.call('cancel_reservation', { ...args, deposit: 'keep' })
          const si = (mas: object = {}) =>
            catalogo.call('cancel_reservation', { ...confirmationArguments, ...mas, confirm: true, confirmationToken })
          expect(await si({ deposit: 'refund' })).toMatchObject({ ok: false, field: 'confirmationToken' })
          expect(await leer(c.id)).toEqual(c)
          expect(await si()).toMatchObject({ ok: true })
          expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...SE_LO_QUEDA })
        } finally {
          await catalogo.close()
        }
      })
    })

    describe('set_reservation_status no_show', () => {
      it.each<[string, () => Extra]>([
        ['lo pagado en línea', EN_LINEA],
        ['lo del personal', DEL_PERSONAL],
      ])('%s sin decidir y sin deposit: pregunta y no la marca', async (_caso, extra) => {
        const c = await mk({ ...extra(), ...EMPEZADA() })
        await seNiega(c, () => noVino(c), PIDE('refund', 'keep'))
      })

      it.each<[string, () => Extra, string[]]>([
        ['antes de su día', () => ({ ...EN_LINEA(), ...EN(48) }), ['refund', 'keep']],
        ['sin su cobro', () => ({ ...EN_LINEA(), ...EMPEZADA(), depositProcessorRef: null }), ['keep']],
        ['ya en «No asistió»', NO_ASISTIO, ['refund', 'keep']],
      ])('%s: pregunta lo mismo que ofrece la ficha', async (_caso, extra, options) => {
        const c = await mk(extra())
        await seNiega(c, () => noVino(c), PIDE(...options))
      })

      it.each<[string, object]>([
        ['refund', DEVUELTO],
        ['keep', SE_LO_QUEDA],
      ])('con deposit %s: la marca y lo decide; repetido, igual y una sola vez', async (deposit, queda) => {
        const c = await empezada()
        for (let vez = 0; vez < 2; vez++) {
          const r = await noVino(c, { deposit })
          expect(r).toMatchObject({ ok: true, reservation: { status: 'NO_SHOW' } })
          expect(r.message).toBeUndefined()
        }
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', ...queda })
        expect(devoluciones(c)).toHaveLength(deposit === 'refund' ? 1 : 0)
        expect(alMarcarla(c)).toEqual([
          expect.objectContaining({ from: 'CONFIRMED', deposit }),
          expect.objectContaining({ from: 'NO_SHOW', deposit }),
        ])
      })

      it.each<[string, string, () => Extra]>([
        ['refund', 'REFUND_REQUESTED', () => ({ ...EN_LINEA(), ...EMPEZADA() })],
        ['keep', 'KEPT', () => ({ ...EN_LINEA(), ...EMPEZADA() })],
        ['refund', 'REFUND_REQUESTED', NO_ASISTIO],
        ['keep', 'KEPT', NO_ASISTIO],
      ])('lo decidido con %s deja %s en la Bitácora, y dice que vino del asistente', async (deposit, rastro, extra) => {
        const c = await mk(extra())
        expect(await noVino(c, { deposit })).toMatchObject({ ok: true })
        expect(anotado(c, `RESERVATION_DEPOSIT_${rastro}`)).toEqual([expect.objectContaining({ source: 'customer-mcp' })])
      })

      it.each(SIN_LLEGAR)('con deposit refund y la devolución %s: la marca y lo dice; repetido, también', async (status, dice) => {
        provider.refund.mockResolvedValue({ refundId: `re_${alAzar()}`, status })
        const c = await empezada()
        for (let vez = 0; vez < 2; vez++)
          expect(await noVino(c, { deposit: 'refund' })).toMatchObject({
            ok: true,
            reservation: { status: 'NO_SHOW', refundStatus: status },
            message: expect.stringMatching(dice),
          })
      })

      it.each([undefined, 'keep'])('sin permiso para cancelar citas, deposit %s: la marca, no decide, y lo dice', async deposit => {
        const c = await empezada()
        const r = await noVino(c, { deposit }, mesero)
        expect(r).toMatchObject({ ok: true, message: expect.stringMatching(/Sus \$300 quedan por decidir.*pueda cancelar citas/) })
        expect([await leer(c.id), await sinDecidir(c)]).toMatchObject([{ status: 'NO_SHOW', ...INTACTO }, true])
        // Lo que pidió y no se hizo tampoco se anota como hecho.
        expect(alMarcarla(c)).toEqual([expect.not.objectContaining({ deposit: 'keep' })])
        // Quien sí puede lo decide después por aquí mismo.
        expect(await noVino(c)).toMatchObject({ ok: false, needsDepositAnswer: true, options: ['refund', 'keep'] })
        expect(await noVino(c, { deposit: 'keep' })).toMatchObject({ ok: true, reservation: { status: 'NO_SHOW' } })
        expect(await leer(c.id)).toMatchObject({ status: 'NO_SHOW', ...SE_LO_QUEDA })
      })

      it.each<[string, () => Extra]>([
        ['quien pagó todo', PAGO_TODO],
        ['quien no pagó nada', () => ({ ...EN_LINEA(), ...SIN_DEPOSITO })],
      ])('de %s: la marca sin preguntar', async (_caso, extra) => {
        const c = await mk({ ...extra(), ...EMPEZADA() })
        const r = await noVino(c)
        expect(r).toMatchObject({ ok: true, reservation: { status: 'NO_SHOW' } })
        expect(r.message).toBeUndefined()
      })

      it('ya se había decidido otra cosa, o no hay nada que decidir: no dice que se hizo', async () => {
        const retenido = await mk({ ...NO_ASISTIO(), ...RETENIDO })
        const sinNada = await mk({ ...EN_LINEA(), ...EMPEZADA(), ...SIN_DEPOSITO })
        const pagoTodo = await mk({ ...PAGO_TODO(), ...EMPEZADA() })
        for (const c of [retenido, sinNada, pagoTodo])
          expect(await noVino(c, { deposit: 'refund' })).toMatchObject({
            ok: true,
            message: expect.stringMatching(/no se hizo lo que pediste/),
          })
        expect(await leer(retenido.id)).toEqual(retenido)
        expect(provider.refund).not.toHaveBeenCalled()
      })

      it('deposit con otro estado se niega: nadie cree que se devolvió', async () => {
        const c = await empezada()
        await seNiega(c, () => noVino(c, { status: 'completed', deposit: 'refund' }), { error: expect.stringMatching(/no_show/) })
      })
    })

    const aQueHora = async (c: Reservation) =>
      formatInTimeZone(c.startsAt, (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).timezone, 'yyyy-MM-dd HH:mm')
    /** Como la dice la vista previa de cancelar. */
    const conLetra = async (c: Reservation) =>
      formatInTimeZone(
        c.startsAt,
        (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).timezone,
        "EEEE d 'de' MMMM 'de' yyyy 'a las' HH:mm",
        { locale: es },
      )
    /** Lo que decide el operador va con la hora que se le enseñó. */
    describe.each<['cancel_reservation' | 'set_reservation_status', (c: Reservation, args?: object) => Promise<any>]>([
      ['cancel_reservation', (c, args) => cancela(c, { confirm: true, ...args })],
      ['set_reservation_status', (c, args) => noVino(c, args)],
    ])('%s y la hora de la cita', (tool, toca) => {
      const CAMBIO = { error: 'La cita cambió de hora. Revísala antes de decir qué hacemos con su dinero.' }
      const reagendar = (c: Reservation) => prisma.reservation.update({ where: { id: c.id }, data: EN(1.5) })

      it('pregunta diciendo a qué hora es; si la reagendan antes de que conteste, no cambia nada', async () => {
        const c = await mk(EN_LINEA())
        const { question, expectedStartsAt } = await toca(c)
        expect(question).toContain(await aQueHora(c))
        expect(expectedStartsAt).toBe(c.startsAt.toISOString())
        const movida = await reagendar(c)
        await seNiega(movida, () => toca(movida, { deposit: 'keep', expectedStartsAt }), CAMBIO)
        expect(await toca(movida, { deposit: 'keep', expectedStartsAt: movida.startsAt.toISOString() })).toMatchObject({ ok: true })
        expect(await leer(c.id)).toMatchObject(SE_LO_QUEDA)
      })

      it('sin esa hora, cuenta la que leyó la herramienta', async () => {
        const c = await mk(EN_LINEA())
        const nombre = tool === 'cancel_reservation' ? 'cancelReservation' : 'markNoShow'
        const original = reservas[nombre] as (...a: unknown[]) => Promise<any>
        const enEseInstante = jest.spyOn(reservas, nombre).mockImplementationOnce(async (...a: unknown[]) => {
          await reagendar(c)
          return original(...a)
        })
        try {
          expect(await toca(c, { deposit: 'keep' })).toMatchObject({ ok: false, ...CAMBIO })
        } finally {
          enEseInstante.mockRestore()
        }
        expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', ...INTACTO })
      })
    })

    it('cancel_reservation: la vista previa dice a qué hora es', async () => {
      const c = await mk(EN_LINEA())
      const { message } = await seNiega(c, () => cancela(c, { deposit: 'keep' }), {
        requiresConfirmation: true,
        expectedStartsAt: c.startsAt.toISOString(),
      })
      expect(message).toContain(await conLetra(c))
    })

    // hz:9bf53679:D3: por el catálogo, que es por donde confirma un asistente: la hora que se VIO viaja firmada.
    it.each<[string, () => Extra, object, RegExp]>([
      ['con depósito', EN_LINEA, { deposit: 'keep' }, /cambió de hora\. Revísala antes de decir/],
      ['sin depósito', () => ({ ...SIN_DEPOSITO, ...EN(48) }), {}, /cambió de hora y no se canceló/],
    ])('🔴 cancel_reservation %s: si la reagendan entre la vista previa y el «sí», no se cancela', async (_caso, extra, args, dice) => {
      const c = await mk(extra())
      const catalogo = await conectarPorElCatalogo(s => registerReservationTools(s, alcanceDe(['*:*'])), alcanceDe(['*:*']))
      const ver = () => catalogo.call('cancel_reservation', { venueId: venueId!, confirmationCode: c.confirmationCode, ...args })
      const si = (v: any) =>
        catalogo.call('cancel_reservation', { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken })
      try {
        const vista = await ver()
        const movida = await prisma.reservation.update({ where: { id: c.id }, data: EN(1.5) })
        expect(await si(vista)).toMatchObject({ ok: false, code: 'APPOINTMENT_TIME_CHANGED', error: expect.stringMatching(dice) })
        expect(await leer(c.id)).toEqual(movida)
        // Con otra vista previa, que ya enseña la hora nueva, sí.
        const otra = await ver()
        expect(otra.message).toContain(await conLetra(movida))
        expect(await si(otra)).toMatchObject({ ok: true })
        expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED' })
      } finally {
        await catalogo.close()
      }
    })

    // Codex r3 #2 y #4: la hora que trae el asistente se mira antes de contestar cualquier otra cosa, también en la vista previa.
    it.each<[string, () => Extra, () => Extra, 'keep' | 'refund']>([
      ['al alejarse, la respuesta ya no aplica', () => EN_LINEA(), () => EN(48), 'keep'],
      ['movida y cancelada, su dinero sigue sin decidir', () => EN_LINEA(), () => ({ ...CANCELADA(), ...EN(1.5) }), 'keep'],
    ])('🔴 cancel_reservation con la hora de la pregunta, %s: dice que cambió de hora', async (_caso, antes, despues, deposit) => {
      const c = await mk(antes())
      const { expectedStartsAt } = await cancela(c)
      const movida = await prisma.reservation.update({ where: { id: c.id }, data: despues() as Prisma.ReservationUncheckedUpdateInput })
      const cambio = { code: 'APPOINTMENT_TIME_CHANGED', error: expect.stringMatching(/cambió de hora/) }
      for (const args of [{}, { confirm: true }])
        await seNiega(movida, () => cancela(movida, { deposit, expectedStartsAt, ...args }), cambio)
      const catalogo = await conectarPorElCatalogo(s => registerReservationTools(s, alcanceDe(['*:*'])), alcanceDe(['*:*']))
      try {
        const pedido = { venueId: venueId!, confirmationCode: c.confirmationCode, deposit, expectedStartsAt }
        await seNiega(movida, () => catalogo.call('cancel_reservation', pedido), cambio)
      } finally {
        await catalogo.close()
      }
    })

    describe('answer_reservation_deposit', () => {
      /** Los dos pasos: la vista previa no escribe; el «sí», sí. */
      const enDosPasos = async (c: Reservation, answer: string, quien = gerente) => {
        const vista = await contesta(c, answer, {}, quien)
        expect(vista).toMatchObject({ ok: false, requiresConfirmation: true })
        expect(await leer(c.id)).toEqual(c)
        const si = () => contesta(c, answer, { confirmationToken: vista.confirmationToken }, quien)
        return { dice: vista.preview.whatHappens as string, hecho: await si(), si }
      }

      it.each<[string, () => Extra]>([
        ['«No asistió»', NO_ASISTIO],
        ['cancelada', CANCELADA],
        ['cancelada, del personal', () => ({ ...CANCELADA(), depositRequestedAt: hace(2 * DIA) })],
      ])('keep, %s: el negocio se lo queda; repetido, ya estaba', async (_caso, extra) => {
        const c = await mk(extra())
        const { dice, hecho, si } = await enDosPasos(c, 'keep')
        expect(dice).toContain('El negocio se queda con sus $300: no se le devuelven.')
        expect(hecho).toMatchObject({ ok: true, depositStatus: 'FORFEITED', depositDecision: null })
        expect(await si()).toMatchObject({ ok: true, alreadyDone: true, message: 'Ya contestaron que el negocio se lo queda.' })
        expect(await leer(c.id)).toMatchObject(SE_LO_QUEDA)
        expect(rastros(c.id).filter(x => x === 'RESERVATION_DEPOSIT_KEPT')).toHaveLength(1)
      })

      it('keep de una cita que sigue en pie: se niega con el porqué', async () => {
        const c = await empezada()
        await seNiega(c, () => contesta(c, 'keep'), {
          code: 'DEPOSIT_QUESTION_NOT_OPEN',
          error: 'El negocio sólo se queda con el depósito si el cliente no vino o la cita se canceló.',
        })
      })

      it.each(['keep', 'refund', 'charged_all'])('%s pide el permiso de cancelar citas', async answer => {
        const c = await mk(NO_ASISTIO())
        await expect(contesta(c, answer, {}, mesero)).rejects.toThrow(/reservations:cancel/)
        expect(await leer(c.id)).toEqual(c)
      })

      it('charged_remainder en una cancelada ya empezada: queda descontado, sin decir que se marca su llegada', async () => {
        const c = await mk(CANCELADA_TARDE())
        const { dice, hecho } = await enDosPasos(c, 'charged_remainder', mesero)
        expect(dice).not.toMatch(/llegada/)
        expect(hecho).toMatchObject({ ok: true, status: 'CANCELLED' })
        expect(await leer(c.id)).toMatchObject({ status: 'CANCELLED', ...YA_DESCONTADO })
      })

      it.each(['not_charged', 'no_show'])('%s en una cancelada: se niega desde la vista previa', async answer => {
        const c = await mk(CANCELADA_TARDE())
        await seNiega(c, () => contesta(c, answer), { error: expect.stringMatching(/cancelada/) })
      })

      it.each<[string, object, string]>([
        ['not_charged', { status: 'CHECKED_IN', ...INTACTO }, 'Se marca su llegada y se abre su cuenta con los $300 ya descontados.'],
        ['charged_remainder', { status: 'CHECKED_IN', ...YA_DESCONTADO }, 'sus $300 se quedan en el negocio'],
        ['charged_all', { status: 'CHECKED_IN', ...DEVUELTO }, 'Se le regresan $300 a su tarjeta. Sólo si ya pagó los $800 completos.'],
        ['no_show', { status: 'NO_SHOW', ...INTACTO }, 'Sus $300 quedan por decidir: después contesta refund o keep.'],
      ])('lo pagado al reservar, %s: como con lo que pidió el personal', async (answer, queda, texto) => {
        const c = await empezada()
        const { dice, hecho } = await enDosPasos(c, answer)
        expect(dice).toContain(texto)
        expect(hecho).toMatchObject({ ok: true, depositRequestedByStaff: false })
        expect(await leer(c.id)).toMatchObject(queda)
      })

      it('lo pagado al reservar, antes del día de la cita: todavía no se contesta', async () => {
        const c = await mk({ ...EN_LINEA(), ...EN(48) })
        for (const answer of ['not_charged', 'charged_remainder', 'charged_all', 'no_show'])
          await seNiega(c, () => contesta(c, answer), { code: 'DEPOSIT_QUESTION_NOT_OPEN', error: 'Todavía no es el día de la cita.' })
      })

      it('una mesa sin servicio también se contesta, aunque la ficha de antes no pregunte', async () => {
        const c = await empezada({ productId: null })
        expect((await enDosPasos(c, 'charged_remainder')).hecho).toMatchObject({ ok: true })
        expect(await leer(c.id)).toMatchObject({ status: 'CHECKED_IN', ...YA_DESCONTADO })
      })

      it('no_show ya no promete lo que hará el ajuste, y repetirlo dice qué falta', async () => {
        const c = await empezada()
        const { hecho, si } = await enDosPasos(c, 'no_show')
        expect(hecho.message).toBe('Listo: quedó como «No se presentó». Sus $300 quedan por decidir: después contesta refund o keep.')
        expect(await si()).toMatchObject({
          ok: true,
          alreadyDone: true,
          message: 'Ya contestaron que no vino. Sus $300 quedan por decidir: después contesta refund o keep.',
        })
      })

      it('lo que el negocio ya se quedó en «No asistió»: lo dice, y refund se lo regresa', async () => {
        const c = await mk({ ...NO_ASISTIO(), ...RETENIDO })
        const SE_QUEDO = 'Ya contestaron que no vino. El negocio se quedó con sus $300: si se los quieren regresar, contesta refund.'
        expect(await contesta(c, 'no_show')).toMatchObject({ ok: true, alreadyDone: true, message: SE_QUEDO })
        for (const answer of ['not_charged', 'charged_remainder', 'charged_all'])
          await seNiega(c, () => contesta(c, answer), { code: 'DEPOSIT_ALREADY_ANSWERED', error: SE_QUEDO })

        const { dice, hecho } = await enDosPasos(c, 'refund')
        expect(dice).toContain('El negocio se había quedado con sus $300: se le regresan a su tarjeta.')
        expect(dice).not.toMatch(/se cobra completo/)
        expect(hecho).toMatchObject({ ok: true, ...DEVUELTO })
      })

      it('refund de una cancelada sin decidir: se le regresa y se le avisa', async () => {
        const c = await mk(CANCELADA())
        const { dice, hecho } = await enDosPasos(c, 'refund')
        expect(dice).toMatch(/Se le regresan \$300 a su tarjeta\. Se le avisa por correo, si lo dejó\.$/)
        expect(hecho).toMatchObject({ ok: true, status: 'CANCELLED', ...DEVUELTO })
      })

      it('refund con la cita en pie: no la cancela, y al llegar se le cobra completo', async () => {
        const c = await mk({ ...EN_LINEA(), ...EN(48) })
        const { dice } = await enDosPasos(c, 'refund')
        expect(dice).toContain('La cita no se cancela, y lo que cueste se cobra completo en la caja.')
        expect(await leer(c.id)).toMatchObject({ status: 'CONFIRMED', ...DEVUELTO })
      })

      it('dice qué se puede contestar hoy, con sus propias palabras', async () => {
        const decision = async (extra: Extra) => (await contesta(await mk(extra), 'refund')).depositDecision
        expect(await decision({ ...EN_LINEA(), ...EMPEZADA() })).toEqual({
          amount: 300,
          options: ['not_charged', 'charged_remainder', 'charged_all', 'no_show'],
          onCancel: 'ask',
          cancelOptions: ['refund', 'keep', 'settled'],
        })
        expect(await decision(CANCELADA_TARDE())).toEqual({
          amount: 300,
          options: ['refund', 'keep', 'charged_remainder'],
          onCancel: null,
          cancelOptions: [],
        })
      })
    })

    it('las herramientas del catálogo certificado contestan las mismas llaves que antes de D4', async () => {
      const clase = await clasePagada({ ...DEL_PERSONAL(), depositAmount: pesos(250) })
      const lee = async (name: string, args: object) => {
        const conexion = await conectarPorElCatalogo(s => registerReservationTools(s, alcanceDe(['*:*'])), alcanceDe(['*:*']))
        try {
          return await conexion.call(name, { venueId, ...args })
        } finally {
          await conexion.close()
        }
      }
      const llaves = (x: object) => Object.keys(x).sort()
      const { reservation } = await lee('reservation_detail', { confirmationCode: clase.confirmationCode })
      const { reservations } = await lee('reservations', { limit: 1 })
      const { session, attendees } = await lee('class_session_detail', { sessionId: clase.classSessionId })
      expect({
        reservation_detail: [llaves(reservation), llaves(reservation.deposit)],
        reservations: llaves(reservations[0]),
        class_session_detail: [llaves(session), llaves(attendees[0])],
      }).toEqual({
        reservation_detail: [
          [
            ...['amountDueAtAppointment', 'checkInMethod', 'checkedInAt', 'checkedInBy', 'classTimeChangedAt', 'confirmationCode'],
            ...['createdAt', 'deposit', 'endsAt', 'guest', 'internalNotes', 'modifiers', 'noShowAt', 'partySize', 'service', 'services'],
            ...['specialRequests', 'startsAt', 'status', 'table'],
          ],
          ['amount', 'paidAt', 'status'],
        ],
        reservations: ['confirmationCode', 'guestName', 'guestPhone', 'id', 'partySize', 'startsAt', 'status', 'venue'],
        class_session_detail: [
          ['available', 'capacity', 'className', 'durationMin', 'endsAt', 'enrolled', 'instructor', 'sessionId', 'startsAt', 'status'],
          ['checkInMethod', 'confirmationCode', 'name', 'partySize', 'pass', 'phone', 'status'],
        ],
      })
    })
  })

  describe('T11 · una mesa sin servicio: lo que se cotiza es lo que se cobra', () => {
    const DE_FABRICA = { depositMode: 'none', depositFixedAmount: null, depositPercentage: null, depositPartySizeGte: null }
    afterEach(async () => {
      await ajustar(DE_FABRICA)
      await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { chargesEnabled: true } })
    })

    const reservarMesa = (loQueVio: object = {}) => {
      const [startsAt, endsAt] = [7, 8].map(h => `${formatInTimeZone(hace(-7 * DIA), ZONA, 'yyyy-MM-dd')}T${h + 12}:00:00-06:00`)
      return enLaPagina('', { guestName: 'Ana', guestPhone: '5512345678', startsAt, endsAt, duration: 60, partySize: 4, ...loQueVio })
    }

    it.each<[string, Partial<Prisma.ReservationSettingsUncheckedUpdateInput>, boolean, object, object]>([
      ['$200 fijos', { depositFixedAmount: 200 }, true, { aPagarHoy: 200, forma: 'EN_LINEA' }, { status: 'PENDING', owesAtVenue: false }],
      [
        'desde 4 personas, y son 4',
        { depositFixedAmount: 200, depositPartySizeGte: 4 },
        true,
        { aPagarHoy: 200, forma: 'EN_LINEA' },
        { status: 'PENDING', owesAtVenue: false },
      ],
      [
        'desde 5 personas, y son 4',
        { depositFixedAmount: 200, depositPartySizeGte: 5 },
        true,
        { aPagarHoy: 0, aPagarEnLaCita: 0, forma: 'SIN_COBRO' },
        { depositAmount: null, owesAtVenue: false },
      ],
      [
        '50 %',
        { depositPercentage: 50 },
        true,
        { aPagarHoy: 0, aPagarEnLaCita: 0, forma: 'SIN_COBRO' },
        { depositAmount: null, owesAtVenue: false },
      ],
      [
        'sin cobro en línea',
        { depositFixedAmount: 200 },
        false,
        { aPagarHoy: 0, aPagarEnLaCita: 200, forma: 'EN_EL_LOCAL' },
        { status: 'CONFIRMED', owesAtVenue: true },
      ],
    ])('%s', async (_caso, deposito, chargesEnabled, cotizado, reservado) => {
      await ajustar({ ...DE_FABRICA, publicBookingEnabled: true, depositMode: 'deposit', ...deposito })
      await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { chargesEnabled } })
      provider.createCheckoutSession.mockImplementation(async () => ({ id: `cs_d4_${RUN}_${alAzar()}`, url: 'https://pagar.test/mesa' }))

      const cotizacion = await enLaPagina('/quote', { productIds: [], partySize: 4 })
      expect(cotizacion).toMatchObject({ status: 200, body: cotizado })
      expect((await enLaPagina('/quote', { partySize: 4 })).body).toEqual(cotizacion.body)

      const alta = await reservarMesa()
      expect(alta).toMatchObject({ status: 201, body: reservado })

      const { aPagarHoy, aPagarEnLaCita } = cotizacion.body
      expect(provider.createCheckoutSession.mock.calls.map(([, p]) => p.amount)).toEqual(aPagarHoy ? [aPagarHoy * 100] : [])
      const { depositAmount } = await prisma.reservation.findFirstOrThrow({
        where: { venueId, confirmationCode: alta.body.confirmationCode },
      })
      expect(Number(depositAmount)).toBe(aPagarHoy || aPagarEnLaCita)
    })

    it.each<[string, boolean, (importe: number) => { aPagarHoyEsperado: number; aPagarEnLaCitaEsperado: number }]>([
      ['en línea', true, importe => ({ aPagarHoyEsperado: importe, aPagarEnLaCitaEsperado: 0 })],
      ['en el local', false, importe => ({ aPagarHoyEsperado: 0, aPagarEnLaCitaEsperado: importe })],
    ])(
      'vio $200 (%s) y el DUEÑO sube el depósito a $300: se le avisa y no se aparta nada; con lo que ya vio, pasa',
      async (_caso, chargesEnabled, vio) => {
        await ajustar({ ...DE_FABRICA, publicBookingEnabled: true, depositMode: 'deposit', depositFixedAmount: 300 })
        await prisma.ecommerceMerchant.update({ where: { id: merchantId }, data: { chargesEnabled } })
        provider.createCheckoutSession.mockImplementation(async () => ({ id: `cs_d4_${RUN}_${alAzar()}`, url: 'https://pagar.test/mesa' }))
        const reservas = () => prisma.reservation.count({ where: { venueId } })
        const antes = await reservas()

        const { aPagarHoyEsperado: aPagarHoy, aPagarEnLaCitaEsperado: aPagarEnLaCita } = vio(300)
        expect(await reservarMesa(vio(200))).toMatchObject({
          status: 409,
          body: {
            code: 'APPOINTMENT_AMOUNT_CHANGED',
            message: `Lo que pagas hoy cambió: ahora son $${aPagarHoy}.00. Revisa el resumen y vuelve a tocar «Reservar cita».`,
            details: { cobro: { aPagarHoy, aPagarEnLaCita } },
          },
        })
        expect(await reservas()).toBe(antes)
        expect(provider.createCheckoutSession).not.toHaveBeenCalled()

        expect(await reservarMesa(vio(300))).toMatchObject({ status: 201, body: { owesAtVenue: !chargesEnabled } })
        expect(await reservas()).toBe(antes + 1)
        expect(provider.createCheckoutSession).toHaveBeenCalledTimes(chargesEnabled ? 1 : 0)
      },
    )
  })
})
