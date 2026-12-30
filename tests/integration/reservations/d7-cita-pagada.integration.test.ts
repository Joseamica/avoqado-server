/**
 * Integration (Postgres real) — hz:ea4f509b:D7: la cita con anticipo en línea nace al pagar (`crearCitaPagada`).
 *  - El aviso de Stripe, el GET de la clienta y el barrido llegan a la vez con el mismo pago: UNA cita, la cita por pagar queda
 *    CREADA una vez y la confirmación sale una vez; los otros dos contestan YA_RESUELTA.
 *  - Si ya no cabe (pagó después del fin, horario tomado, profesionista borrada), nace CANCELADA con su pago, la devolución
 *    pedida la hace su único dueño (`devolverDepositoPedido`, con Stripe simulado) y la alerta de dinero queda resuelta.
 *  - Task 7: lo mismo por sus entradas reales: el aviso de Stripe (`processStripeConnectWebhookEvent`) y una vuelta del barrido de
 *    5 min, a la vez (el GET de la clienta sólo lee: H1).
 * Stripe va simulado; la base es real.
 */
const provider = {
  getPaymentStatus: jest.fn(),
  refund: jest.fn(),
  getRefund: jest.fn(),
  listRefunds: jest.fn(),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
const avisarCitaConfirmada = jest.fn()
jest.mock('@/services/reservation/avisoDeCitaConfirmada', () => ({
  avisarCitaConfirmada: (...a: unknown[]) => avisarCitaConfirmada(...a),
}))
const sendReservationCancelledEmail = jest.fn()
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendReservationCancelledEmail: (...a: unknown[]) => sendReservationCancelledEmail(...a) },
}))
jest.mock('@/services/whatsapp.service', () => ({}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({ publishPushNotification: jest.fn().mockResolvedValue(undefined) }))

import '../../__helpers__/integration-setup'
import crypto from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { crearCitaPagada, MOTIVO_PAGO_SIN_HORARIO, type LecturaDelPago } from '@/services/reservation/citaPagada.service'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { ReservationCheckoutSweepJob } from '@/jobs/reservation-checkout-sweep.job'
import { solicitudAJson } from '@/services/reservation/citaPorPagar.tipos'
import { CATEGORIA_COBRO_EN_CANCELADA } from '@/services/payments/cobroDelDeposito'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  createEcommerceMerchant,
  deleteEcommerceMerchant,
  toggleEcommerceMerchantStatus,
  updateEcommerceMerchant,
} from '@/services/dashboard/ecommerceMerchant.service'
import { deleteEcommerceMerchant as borrarCanalDelSuperadmin } from '@/controllers/superadmin/ecommerceMerchants.superadmin.controller'

const clave = `d7-pagada-${process.pid}-${Date.now()}`
const todoElDia = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
    dia,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)

let organizationId = ''
let venueId = ''
let servicioId = ''
let profesionistaId = ''
let comercioId = ''
let consecutivo = 0

/** Una hora UTC de un día futuro. */
const a = (dias: number, hora: number, minuto = 0) => {
  const hoy = new Date()
  return new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), hoy.getUTCDate() + dias, hora, minuto, 0, 0))
}
const mas = (d: Date, min: number) => new Date(d.getTime() + min * 60_000)

/** Una cita por pagar de 60 min con 30 de preparación, con su apartado (como la deja la apertura). */
async function citaPorPagar(args: { startsAt: Date; staffId?: string | null; conApartado?: boolean; customerId?: string; otro?: string }) {
  consecutivo += 1
  const staffId = args.staffId === undefined ? profesionistaId : args.staffId
  const hold =
    args.conApartado === false
      ? null
      : await prisma.slotHold.create({
          data: {
            venueId,
            startsAt: args.startsAt,
            endsAt: mas(args.startsAt, 90),
            productIds: [servicioId],
            classSessionId: null,
            staffId,
            heldForReservationId: null,
            windowSemantics: null,
            partySize: 1,
            expiresAt: new Date(Date.now() + 60 * 60_000),
            fingerprint: null,
          },
        })
  return prisma.reservationCheckout.create({
    data: {
      venueId,
      reservationId: cuid(),
      confirmationCode: `RES-P7${String(consecutivo).padStart(4, '0')}`,
      cancelSecret: crypto.randomUUID(),
      solicitud: solicitudAJson({
        data: {
          startsAt: args.startsAt,
          endsAt: mas(args.startsAt, 60),
          duration: 60,
          channel: 'WEB',
          productId: servicioId,
          productIds: [servicioId, ...(args.otro ? [args.otro] : [])],
          guestName: 'Clienta en línea',
          guestEmail: `${clave}-clienta@example.test`,
          ...(args.customerId ? { customerId: args.customerId } : {}),
        },
        contexto: {
          paymentPolicyOverride: {
            deposits: {
              enabled: true,
              mode: 'deposit',
              percentageOfTotal: null,
              fixedAmount: 250,
              requiredForPartySizeGte: null,
              paymentWindowHrs: 60,
            },
          },
          cobroAceptado: { v: 1, total: '500.00', hoy: '250.00', enLaCita: '250.00', precioVariable: false },
        },
      }),
      bloqueAceptado: {
        finalEndsAt: mas(args.startsAt, 60).toISOString(),
        blockedEndsAt: mas(args.startsAt, 90).toISOString(),
        duration: 60,
        assignedStaffId: staffId,
        extras: [],
      },
      holdId: hold?.id ?? null,
      depositAmount: new Prisma.Decimal('250.00'),
      ecommerceMerchantId: comercioId,
      checkoutSessionId: `cs_${clave}_${consecutivo}`,
      expiresAt: new Date(Date.now() + 45 * 60_000),
    },
  })
}

const lecturaDe = (fila: { checkoutSessionId: string | null }, o: Partial<LecturaDelPago> = {}): LecturaDelPago => ({
  checkoutSessionId: fila.checkoutSessionId!,
  pagado: true,
  montoPagado: new Prisma.Decimal('250.00'),
  paymentIntentId: `pi_${fila.checkoutSessionId}`,
  pagadoEn: new Date(),
  ...o,
})

/** `logAction` va simulado en toda prueba de integración (`integration-setup.ts`): se cuentan sus llamadas con esa acción. */
const asientos = (action: string, entityId: string) =>
  (logAction as jest.Mock).mock.calls.filter(([p]) => p.action === action && p.entityId === entityId && p.venueId === venueId).length

/** F1: las alertas de una cita por pagar llevan la llave `cita-por-pagar:<id>` (su cita no existe como Reservation). */
async function borrarAlertasDeCitasPorPagar() {
  if (!venueId) return
  const filas = await prisma.reservationCheckout.findMany({ where: { venueId }, select: { id: true }, take: 500 })
  await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { in: filas.map(f => `cita-por-pagar:${f.id}`) } } })
}

async function limpiarFixtures() {
  await borrarAlertasDeCitasPorPagar()
  await prisma.processedStripeEvent.deleteMany({ where: { endpoint: 'connect', stripeEventId: { startsWith: `evt_${clave}` } } })
  if (venueId) {
    const ids = (await prisma.reservation.findMany({ where: { venueId }, select: { id: true }, take: 500 })).map(r => r.id)
    await prisma.moneyAnomaly.deleteMany({ where: { reservationId: { in: ids } } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (profesionistaId) await prisma.staff.deleteMany({ where: { id: profesionistaId } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
}

beforeAll(async () => {
  try {
    const organizacion = await prisma.organization.create({
      data: { name: clave, slug: clave, email: `${clave}@example.test`, phone: '5500000000' },
    })
    organizationId = organizacion.id
    const negocio = await prisma.venue.create({
      data: { organizationId, name: clave, slug: clave, timezone: 'UTC', seatCapExempt: true },
    })
    venueId = negocio.id
    const categoria = await prisma.menuCategory.create({
      data: { venueId, name: `${clave}-servicios`, slug: `${clave}-servicios`, availableDays: [] },
    })
    const servicio = await prisma.product.create({
      data: {
        venueId,
        categoryId: categoria.id,
        sku: `${clave}-servicio`,
        name: `${clave}-servicio`,
        type: 'APPOINTMENTS_SERVICE',
        duration: 60,
        bufferAfterMin: 30,
        price: new Prisma.Decimal(500),
        eventCapacity: null,
        tags: [],
        allergens: [],
      },
    })
    servicioId = servicio.id
    const profesionista = await prisma.staff.create({
      data: { email: `${clave}@example.test`, firstName: 'Profesionista', lastName: 'D7', active: true },
    })
    profesionistaId = profesionista.id
    const membresia = await prisma.staffVenue.create({
      data: { staffId: profesionistaId, venueId, role: 'MANAGER', active: true },
    })
    await prisma.productStaff.create({ data: { venueId, productId: servicioId, staffVenueId: membresia.id } })
    await prisma.staffSchedule.create({ data: { venueId, staffVenueId: membresia.id, weekly: todoElDia } })
    await prisma.reservationSettings.create({
      data: {
        venueId,
        minNoticeMin: 0,
        maxAdvanceDays: 365,
        capacityMode: 'pacing',
        pacingMaxPerSlot: null,
        publicBookingEnabled: true,
        googleCalendarPushEnabled: false,
        operatingHours: todoElDia as Prisma.InputJsonValue,
      },
    })
    // La devolución busca el comercio como Stripe Connect: hace falta uno de verdad aunque Stripe vaya simulado. El proveedor se
    // comparte con otras pruebas (código único): se reusa y no se borra.
    const proveedor = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      update: {},
    })
    comercioId = (
      await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          businessName: 'Pagos en línea de prueba',
          contactEmail: `${clave}-comercio@example.test`,
          publicKey: `pk_test_${clave}`,
          secretKeyHash: `hash-${clave}`,
          providerId: proveedor.id,
          providerCredentials: {},
        },
      })
    ).id
  } catch (error) {
    await limpiarFixtures()
    throw error
  }
})

beforeEach(async () => {
  jest.clearAllMocks()
  provider.listRefunds.mockReset().mockResolvedValue([])
  provider.refund.mockReset().mockResolvedValue({ status: 'SUCCEEDED', refundId: 're_simulado', amount: 250 })
  avisarCitaConfirmada.mockReset().mockResolvedValue(undefined)
  sendReservationCancelledEmail.mockReset().mockResolvedValue(true)
  const ids = (await prisma.reservation.findMany({ where: { venueId }, select: { id: true }, take: 500 })).map(r => r.id)
  await prisma.moneyAnomaly.deleteMany({ where: { reservationId: { in: ids } } })
  await borrarAlertasDeCitasPorPagar()
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  await limpiarFixtures()
})

describe('D7 · crearCitaPagada con Postgres real', () => {
  it('tres llamadas a la vez con el mismo pago → 1 Reservation, 1 CREADA, avisarCitaConfirmada una vez', async () => {
    const fila = await citaPorPagar({ startsAt: a(3, 11) })
    const lectura = lecturaDe(fila)

    const resultados = await Promise.all([
      crearCitaPagada(fila.id, lectura),
      crearCitaPagada(fila.id, lectura),
      crearCitaPagada(fila.id, lectura),
    ])

    expect(resultados.map(r => r.desenlace).sort()).toEqual(['CREADA', 'YA_RESUELTA', 'YA_RESUELTA'])
    expect(resultados.every(r => r.reservationId === fila.reservationId)).toBe(true)
    const citas = await prisma.reservation.findMany({ where: { venueId }, take: 10 })
    expect(citas).toHaveLength(1)
    expect(citas[0]).toMatchObject({
      id: fila.reservationId,
      cancelSecret: fila.cancelSecret,
      confirmationCode: fila.confirmationCode,
      status: 'CONFIRMED',
      depositStatus: 'PAID',
      depositProcessorRef: lectura.paymentIntentId,
      checkoutSessionId: fila.checkoutSessionId,
      assignedStaffId: profesionistaId,
      blockedEndsAt: mas(a(3, 11), 90),
    })
    expect(citas[0].depositAmount).toEqual(new Prisma.Decimal('250'))
    const resuelta = await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })
    expect(resuelta).toMatchObject({ status: 'CREADA', paymentIntentId: lectura.paymentIntentId, paidAt: lectura.pagadoEn })
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).toBeNull()
    expect(avisarCitaConfirmada).toHaveBeenCalledTimes(1)
    expect(avisarCitaConfirmada).toHaveBeenCalledWith(fila.reservationId)
    expect(asientos('RESERVATION_DEPOSIT_PAID_ONLINE', fila.reservationId)).toBe(1)
  })

  it('Task 7: el aviso de Stripe y el barrido a la vez (sus entradas reales) → 1 Reservation, 1 CREADA, la confirmación una vez', async () => {
    const fila = await citaPorPagar({ startsAt: a(3, 14) })
    const lectura = lecturaDe(fila)
    // Stripe simulado: sólo ESTA liga está pagada (el barrido lee todas las citas por pagar de la base).
    provider.getPaymentStatus.mockImplementation(async (_comercio: unknown, sesion: string) =>
      sesion === fila.checkoutSessionId
        ? { status: 'PAID', pagado: true, amountPaid: 250, paymentIntentId: lectura.paymentIntentId, pagadoEn: lectura.pagadoEn }
        : { status: 'PENDING', pagado: false },
    )
    const aviso = {
      id: `evt_${clave}_t7`,
      type: 'checkout.session.completed',
      account: 'acct_d7',
      livemode: false,
      data: {
        id: fila.checkoutSessionId,
        payment_status: 'paid',
        metadata: { type: 'reservation_checkout', reservationCheckoutId: fila.id, reservationId: fila.reservationId, venueId },
      },
    }
    // El barrido sólo toma las que tienen ≥ 2 min: su reloj va 3 min adelante.
    const vuelta = new ReservationCheckoutSweepJob().barrer(new Date(Date.now() + 3 * 60_000))

    const resultados = await Promise.allSettled([processStripeConnectWebhookEvent(aviso as any), vuelta])

    expect(resultados.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    const citas = await prisma.reservation.findMany({ where: { venueId }, take: 10 })
    expect(citas).toHaveLength(1)
    expect(citas[0]).toMatchObject({ id: fila.reservationId, status: 'CONFIRMED', depositStatus: 'PAID' })
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({ status: 'CREADA' })
    expect(avisarCitaConfirmada).toHaveBeenCalledTimes(1)
    expect(asientos('RESERVATION_DEPOSIT_PAID_ONLINE', fila.reservationId)).toBe(1)
    // El aviso quedó reclamado (la entrega repetida de Stripe ya no vuelve a trabajar).
    expect(await prisma.processedStripeEvent.count({ where: { endpoint: 'connect', stripeEventId: aviso.id } })).toBe(1)
  })

  it('Task 7: el aviso de liga vencida y el barrido sin liga → VENCIDA y apartado borrado; un aviso de otra liga no la toca (A1)', async () => {
    const conLiga = await citaPorPagar({ startsAt: a(4, 10) })
    const sinLiga = await citaPorPagar({ startsAt: a(4, 13), staffId: null })
    await prisma.reservationCheckout.update({ where: { id: sinLiga.id }, data: { checkoutSessionId: null } })
    const vencido = (sesion: string) => ({
      id: `evt_${clave}_vencido_${sesion}`,
      type: 'checkout.session.expired',
      account: 'acct_d7',
      livemode: false,
      data: { id: sesion, metadata: { type: 'reservation_checkout', reservationCheckoutId: conLiga.id, venueId } },
    })

    // Un aviso de OTRA liga para esta cita por pagar no la toca.
    await processStripeConnectWebhookEvent(vencido('cs_ajena') as any)
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: conLiga.id } })).toMatchObject({ status: 'ESPERANDO_PAGO' })

    await processStripeConnectWebhookEvent(vencido(conLiga.checkoutSessionId!) as any)
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: conLiga.id } })).toMatchObject({ status: 'VENCIDA' })
    expect(await prisma.slotHold.findUnique({ where: { id: conLiga.holdId! } })).toBeNull()

    // Sin liga y con más de 5 min (reloj del barrido 6 min adelante): VENCIDA y su apartado borrado.
    await new ReservationCheckoutSweepJob().barrer(new Date(Date.now() + 6 * 60_000))
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: sinLiga.id } })).toMatchObject({ status: 'VENCIDA' })
    expect(await prisma.slotHold.findUnique({ where: { id: sinLiga.holdId! } })).toBeNull()
  })

  it('apartado vencido → nace viva con el cupo normal', async () => {
    const fila = await citaPorPagar({ startsAt: a(4, 11) })
    await prisma.slotHold.update({ where: { id: fila.holdId! }, data: { expiresAt: new Date(Date.now() - 60_000) } })

    await expect(crearCitaPagada(fila.id, lecturaDe(fila))).resolves.toEqual({ desenlace: 'CREADA', reservationId: fila.reservationId })
    // hz:2790c379:D2: aceptó la política de cancelación antes de pagar, no cuando se creó su cita.
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).toMatchObject({
      status: 'CONFIRMED',
      politicaDesde: fila.createdAt,
    })
  })

  it.each(['su apartado vivo', 'su apartado vencido'])(
    'hz:99f43982:D3: mientras paga entra un evento en su PREPARACIÓN (no en su servicio), con %s → nace viva: lo pagado no se cancela',
    async caso => {
      const startsAt = a(4, 20)
      const fila = await citaPorPagar({ startsAt })
      if (caso.includes('vencido')) {
        await prisma.slotHold.update({ where: { id: fila.holdId! }, data: { expiresAt: new Date(Date.now() - 60_000) } })
      }
      const conexion = await prisma.googleCalendarConnection.create({
        data: {
          ...{ scope: 'STAFF_PERSONAL', staffId: profesionistaId, googleAccountEmail: `${clave}@example.test`, googleAccountSub: clave },
          ...{ selectedCalendarId: 'c', selectedCalendarSummary: 'c', selectedCalendarTimeZone: 'UTC' },
          refreshTokenCiphertext: Buffer.from('x'),
        },
      })
      try {
        await prisma.externalBusyBlock.create({
          data: {
            ...{ googleConnectionId: conexion.id, staffId: profesionistaId, externalCalendarId: 'c', externalEventId: `${clave}-prep` },
            ...{ startsAt: mas(startsAt, 60), endsAt: mas(startsAt, 120) },
          },
        })
        const desenlace = await crearCitaPagada(fila.id, lecturaDe(fila))
        expect(desenlace).toEqual({ desenlace: 'CREADA', reservationId: fila.reservationId })
        expect((await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).status).toBe('CONFIRMED')
      } finally {
        await prisma.googleCalendarConnection.delete({ where: { id: conexion.id } })
      }
    },
  )

  it('hz:dfe25992:D22: el DUEÑO apaga el servicio mientras ella paga, en un giro que recibe mesas → nace viva: lo pagado no pide mesa', async () => {
    const fila = await citaPorPagar({ startsAt: a(4, 16) })
    await prisma.product.update({ where: { id: servicioId }, data: { active: false } })
    try {
      const desenlace = await crearCitaPagada(fila.id, lecturaDe(fila))
      expect(desenlace).toEqual({ desenlace: 'CREADA', reservationId: fila.reservationId })
    } finally {
      await prisma.product.update({ where: { id: servicioId }, data: { active: true } })
    }
  })

  it.each([false, true])(
    'hz:95925cb6:D13 · Codex r6 #1 y r7 #1: la clienta pagó con la ficha vieja y esa noche se juntó con otra → la cita nace viva en la que quedó (aprobación de clientes: %s)',
    async conAprobacion => {
      const aprobada = { approvalStatus: 'APPROVED' as const }
      const queda = await prisma.customer.create({ data: { venueId, firstName: 'Queda', ...aprobada }, select: { id: true } })
      const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja', ...aprobada }, select: { id: true } })
      if (conAprobacion) {
        await prisma.reservationSettings.update({ where: { venueId }, data: { requireAccount: true, requireCustomerApproval: true } })
      }
      try {
        const fila = await citaPorPagar({ startsAt: a(4, 13), customerId: vieja.id })
        await prisma.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })

        await expect(crearCitaPagada(fila.id, lecturaDe(fila))).resolves.toEqual({ desenlace: 'CREADA', reservationId: fila.reservationId })
        expect(await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).toMatchObject({
          status: 'CONFIRMED',
          customerId: queda.id,
        })
      } finally {
        if (conAprobacion) {
          await prisma.reservationSettings.update({ where: { venueId }, data: { requireAccount: false, requireCustomerApproval: false } })
        }
        await prisma.reservation.deleteMany({ where: { venueId, customerId: { in: [queda.id, vieja.id] } } })
        await prisma.customer.update({ where: { id: vieja.id }, data: { juntadaConId: null } })
        await prisma.customer.deleteMany({ where: { id: { in: [vieja.id, queda.id] } } })
      }
    },
  )

  it.each(['antes', 'después'] as const)(
    'hz:95925cb6:D13 · Codex r8 #1 / r9: la junta se confirma justo %s de revisar la cuenta de la clienta → la cita nace viva en la que quedó',
    async cuando => {
      const queda = await prisma.customer.create({ data: { venueId, firstName: 'Queda' }, select: { id: true } })
      const vieja = await prisma.customer.create({ data: { venueId, firstName: 'Vieja' }, select: { id: true } })
      const juntar = () => prisma.customer.update({ where: { id: vieja.id }, data: { active: false, juntadaConId: queda.id } })
      const real = prisma.$queryRaw.bind(prisma)
      let juntada = false
      // La revisión de la cuenta es UNA lectura (la ficha y la que quedó); la junta cae justo antes o justo después de ella.
      const espia = jest.spyOn(prisma, '$queryRaw').mockImplementation(((consulta: TemplateStringsArray, ...valores: unknown[]) => {
        const esLaRevision = !juntada && Array.isArray(consulta) && consulta.join('').includes('"juntadaConId"')
        if (!esLaRevision) return real(consulta, ...valores)
        juntada = true
        if (cuando === 'antes') return juntar().then(() => real(consulta, ...valores))
        return real(consulta, ...valores).then(async (r: unknown) => (await juntar(), r))
      }) as typeof prisma.$queryRaw)
      try {
        const fila = await citaPorPagar({ startsAt: a(cuando === 'antes' ? 4 : 5, 15), customerId: vieja.id })
        await expect(crearCitaPagada(fila.id, lecturaDe(fila))).resolves.toEqual({ desenlace: 'CREADA', reservationId: fila.reservationId })
        expect(juntada).toBe(true)
        expect(await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).toMatchObject({
          status: 'CONFIRMED',
          customerId: queda.id,
        })
      } finally {
        espia.mockRestore()
        await prisma.reservation.deleteMany({ where: { venueId, customerId: { in: [queda.id, vieja.id] } } })
        await prisma.customer.update({ where: { id: vieja.id }, data: { juntadaConId: null } })
        await prisma.customer.deleteMany({ where: { id: { in: [vieja.id, queda.id] } } })
      }
    },
  )

  it('cancelada con su pago → devolverDepositoPedido la toma (refundStatus PENDING → SUCCEEDED con el proveedor simulado) y la alerta se resuelve', async () => {
    const fila = await citaPorPagar({ startsAt: a(5, 11) })
    const lectura = lecturaDe(fila, { pagadoEn: mas(a(5, 11), 61) })

    await expect(crearCitaPagada(fila.id, lectura)).resolves.toEqual({
      desenlace: 'CANCELADA_CON_SU_PAGO',
      reservationId: fila.reservationId,
    })

    const cita = await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })
    expect(cita).toMatchObject({
      cancelSecret: fila.cancelSecret,
      confirmationCode: fila.confirmationCode,
      status: 'CANCELLED',
      politicaDesde: fila.createdAt, // hz:2790c379:D2: su liga enseña la política que aceptó al pagar
      cancelledBy: 'SYSTEM',
      cancellationReason: MOTIVO_PAGO_SIN_HORARIO,
      depositStatus: 'REFUNDED',
      refundStatus: 'SUCCEEDED',
      refundProcessorRef: 're_simulado',
      depositProcessorRef: lectura.paymentIntentId,
      checkoutSessionId: fila.checkoutSessionId,
      ecommerceMerchantId: comercioId,
      productId: servicioId,
      assignedStaffId: profesionistaId,
    })
    expect(provider.refund).toHaveBeenCalledTimes(1)
    expect(provider.refund).toHaveBeenCalledWith(
      expect.objectContaining({ id: comercioId }),
      expect.objectContaining({ paymentIntentId: lectura.paymentIntentId }),
    )
    const alertas = await prisma.moneyAnomaly.findMany({ where: { reservationId: fila.reservationId }, take: 10 })
    expect(alertas).toHaveLength(1)
    expect(alertas[0]).toMatchObject({ category: CATEGORIA_COBRO_EN_CANCELADA, stripeEventId: `deposito:${fila.checkoutSessionId}` })
    expect(alertas[0].resolvedAt).toBeInstanceOf(Date)
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({ status: 'CREADA' })
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).toBeNull()
    expect(sendReservationCancelledEmail).toHaveBeenCalledWith(
      `${clave}-clienta@example.test`,
      expect.objectContaining({ cancelledBy: 'SYSTEM', reason: `${MOTIVO_PAGO_SIN_HORARIO}. Te devolvemos $250.00 a tu tarjeta.` }),
    )
    expect(avisarCitaConfirmada).not.toHaveBeenCalled()
    expect(asientos('RESERVATION_PAID_AFTER_SLOT_LOST', fila.reservationId)).toBe(1)

    // Repetir (el barrido después del aviso) no hace otra cita ni otra devolución.
    await expect(crearCitaPagada(fila.id, lectura)).resolves.toMatchObject({ desenlace: 'YA_RESUELTA' })
    expect(provider.refund).toHaveBeenCalledTimes(1)
  })

  it('409 de horario ocupado (RECEPCIÓN puso otra cita encima) → cancelada con su pago; la otra cita no se toca', async () => {
    const fila = await citaPorPagar({ startsAt: a(6, 11) })
    // Recepción, por otro camino que no ve el apartado (p. ej. una cita importada), dejó a la profesionista ocupada.
    const ocupante = await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `RES-OC${String(consecutivo).padStart(4, '0')}`,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        startsAt: a(6, 11, 30),
        endsAt: a(6, 12, 30),
        blockedEndsAt: a(6, 13),
        duration: 60,
        productId: servicioId,
        productIds: [servicioId],
        assignedStaffId: profesionistaId,
        partySize: 1,
      },
    })

    await expect(crearCitaPagada(fila.id, lecturaDe(fila))).resolves.toMatchObject({ desenlace: 'CANCELADA_CON_SU_PAGO' })

    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).toMatchObject({
      status: 'CANCELLED',
      depositStatus: 'REFUNDED',
    })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: ocupante.id } })).toMatchObject({ status: 'CONFIRMED' })
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).toBeNull()
  })

  it.each([
    ['tomó', 'CANCELADA_CON_SU_PAGO', ['CONFIRMED']],
    ['no tomó', 'CREADA', ['CONFIRMED']],
  ])(
    'hz:bea1acdf:D4 · Codex r1 #1: pagó dos servicios, el negocio volvió producto el segundo y otra %s el lugar → %s: nunca dos citas en uno',
    async (caso, desenlace, vivas) => {
      const dia = caso === 'tomó' ? 8 : 9
      const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: servicioId }, select: { categoryId: true } })
      const otro = await prisma.product.create({
        data: {
          venueId,
          categoryId,
          sku: `${clave}-otro-${dia}`,
          name: 'Mascarilla',
          type: 'APPOINTMENTS_SERVICE',
          duration: 30,
          price: 100,
        },
      })
      const fila = await citaPorPagar({ startsAt: a(dia, 11), staffId: null, conApartado: false, otro: otro.id })
      await prisma.product.update({ where: { id: otro.id }, data: { type: 'REGULAR' } })
      if (caso === 'tomó') {
        await prisma.reservation.create({
          data: {
            venueId,
            confirmationCode: `RES-OT${String(consecutivo).padStart(4, '0')}`,
            status: 'CONFIRMED',
            channel: 'WEB',
            startsAt: a(dia, 11),
            endsAt: a(dia, 12),
            blockedEndsAt: a(dia, 12, 30),
            duration: 60,
            productId: servicioId,
            productIds: [servicioId],
            partySize: 1,
          },
        })
      }

      await expect(crearCitaPagada(fila.id, lecturaDe(fila))).resolves.toMatchObject({ desenlace })

      const delDia = await prisma.reservation.findMany({ where: { venueId, status: 'CONFIRMED', startsAt: a(dia, 11) }, take: 10 })
      expect(delDia.map(r => r.status)).toEqual(vivas)
    },
  )

  it('A6: profesionista que ya no existe → cancelada sin esa liga', async () => {
    const fila = await citaPorPagar({ startsAt: a(7, 11), staffId: cuid(), conApartado: false })

    await expect(crearCitaPagada(fila.id, lecturaDe(fila))).resolves.toMatchObject({ desenlace: 'CANCELADA_CON_SU_PAGO' })

    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).toMatchObject({
      status: 'CANCELLED',
      assignedStaffId: null,
      productId: servicioId,
    })
  })

  it('A6: el código ya lo tiene otra cita → la cancelada sale con otro código y conserva el id y el cancelSecret', async () => {
    const fila = await citaPorPagar({ startsAt: a(8, 11) })
    await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: fila.confirmationCode,
        status: 'CANCELLED',
        channel: 'DASHBOARD',
        startsAt: a(8, 7),
        endsAt: a(8, 8),
        blockedEndsAt: a(8, 8),
        duration: 60,
        partySize: 1,
      },
    })

    await expect(crearCitaPagada(fila.id, lecturaDe(fila, { pagadoEn: mas(a(8, 11), 61) }))).resolves.toMatchObject({
      desenlace: 'CANCELADA_CON_SU_PAGO',
    })

    const cita = await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })
    expect(cita.cancelSecret).toBe(fila.cancelSecret)
    expect(cita.confirmationCode).toMatch(/^RES-[A-Z0-9]{6}$/)
    expect(cita.confirmationCode).not.toBe(fila.confirmationCode)
  })
})

describe('D7 · F1: el pago de una cita por pagar nunca queda sin salida', () => {
  it('mientras una clienta paga, el canal no se puede borrar ni cambiar de cuenta de Stripe', async () => {
    await citaPorPagar({ startsAt: a(9, 10) })

    await expect(deleteEcommerceMerchant(comercioId, venueId)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Tiene 1 pago en línea de reservas en curso'),
    })
    await expect(
      updateEcommerceMerchant(comercioId, { providerCredentials: { connectAccountId: 'acct_otra_cuenta' } }, venueId),
    ).rejects.toMatchObject({ statusCode: 400 })

    expect(await prisma.ecommerceMerchant.findUniqueOrThrow({ where: { id: comercioId } })).toMatchObject({ providerCredentials: {} })
  })

  it('G1: una cita ya pagada por este canal → el panel tampoco lo puede borrar ni cambiarle la cuenta (su devolución la necesita)', async () => {
    await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `RES-G1${process.pid % 10000}`,
        status: 'CONFIRMED',
        channel: 'WEB',
        startsAt: a(9, 12),
        endsAt: a(9, 13),
        blockedEndsAt: a(9, 13, 30),
        duration: 60,
        partySize: 1,
        depositAmount: new Prisma.Decimal('250.00'),
        depositStatus: 'PAID',
        ecommerceMerchantId: comercioId,
      },
    })

    await expect(deleteEcommerceMerchant(comercioId, venueId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
    })
    // hz:0e9fdf20:D14: ni cambiarle la cuenta de Stripe; los datos de contacto sí.
    const queCobro = { connectAccountId: 'acct_la_que_cobro' }
    await prisma.ecommerceMerchant.update({ where: { id: comercioId }, data: { providerCredentials: queCobro } })
    await expect(
      updateEcommerceMerchant(comercioId, { providerCredentials: { connectAccountId: 'acct_otra_cuenta' } }, venueId),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ECOMMERCE_MERCHANT_HAS_RESERVATIONS' })
    await updateEcommerceMerchant(comercioId, { contactPhone: '5550001122' }, venueId)
    const canal = () => prisma.ecommerceMerchant.findUniqueOrThrow({ where: { id: comercioId } })
    expect(await canal()).toMatchObject({ providerCredentials: queCobro, contactPhone: '5550001122' })

    // Y la salida que dice el aviso sirve: activo, el alta de Stripe regresa el mismo canal; desactivado, crea otro y éste conserva su cuenta.
    const { providerId } = await canal()
    const alta = () =>
      createEcommerceMerchant({
        venueId,
        channelName: `${clave}-otra-cuenta`,
        businessName: 'Otra cuenta de prueba',
        contactEmail: `${clave}-otra@example.test`,
        providerId,
        providerCredentials: {},
      })
    expect((await alta()).id).toBe(comercioId)
    await toggleEcommerceMerchantStatus(comercioId, false, venueId)
    const nuevo = await alta()
    expect(nuevo.id).not.toBe(comercioId)
    expect(nuevo).toMatchObject({ active: true, channelName: `${clave}-otra-cuenta` })
    expect(await canal()).toMatchObject({ active: false, providerCredentials: queCobro })
    await prisma.ecommerceMerchant.delete({ where: { id: nuevo.id } })
    await prisma.ecommerceMerchant.update({ where: { id: comercioId }, data: { active: true, providerCredentials: {} } })
  })

  it('J1: anticipo EXPIRED que tuvo liga → el panel NO borra el canal (pudo cobrarse); uno vencido que nunca tuvo liga → sí', async () => {
    const proveedor = await prisma.paymentProvider.findUniqueOrThrow({ where: { code: 'STRIPE_CONNECT' } })
    const canalYReserva = async (sufijo: string, checkoutSessionId: string | null) => {
      const canal = await prisma.ecommerceMerchant.create({
        data: {
          venueId,
          channelName: `${clave}-canal-${sufijo}`,
          businessName: `Canal ${sufijo} de prueba`,
          contactEmail: `${clave}-${sufijo}@example.test`,
          publicKey: `pk_test_${clave}_${sufijo}`,
          secretKeyHash: `hash-${clave}-${sufijo}`,
          providerId: proveedor.id,
          providerCredentials: {},
        },
      })
      const reserva = await prisma.reservation.create({
        data: {
          venueId,
          confirmationCode: `RES-${sufijo.toUpperCase()}${process.pid % 10000}`,
          status: 'CANCELLED',
          channel: 'WEB',
          startsAt: a(9, 15),
          endsAt: a(9, 16),
          blockedEndsAt: a(9, 16),
          duration: 60,
          partySize: 1,
          depositAmount: new Prisma.Decimal('250.00'),
          depositStatus: 'EXPIRED',
          checkoutSessionId,
          ecommerceMerchantId: canal.id,
        },
      })
      return { canal, reserva }
    }

    // Vencida por el barrido local, sin preguntarle a Stripe: su liga pudo cobrarse y ese cobro se devuelve con este canal.
    const conLiga = await canalYReserva('j1a', `cs_${clave}_vencida`)
    await expect(deleteEcommerceMerchant(conLiga.canal.id, venueId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
    })
    expect(await prisma.ecommerceMerchant.findUnique({ where: { id: conLiga.canal.id } })).not.toBeNull()

    // Nunca tuvo liga ni dinero: no ata el canal; la reserva sólo se queda sin canal.
    const sinLiga = await canalYReserva('j1b', null)
    await expect(deleteEcommerceMerchant(sinLiga.canal.id, venueId)).resolves.toEqual({ success: true, merchantId: sinLiga.canal.id })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: sinLiga.reserva.id } })).toMatchObject({ ecommerceMerchantId: null })
  })

  it('I1: una reserva cancelada (como una clase del flujo viejo) con anticipo PENDING y su liga abierta → ni el panel ni el SUPERADMIN borran el canal', async () => {
    const proveedor = await prisma.paymentProvider.findUniqueOrThrow({ where: { code: 'STRIPE_CONNECT' } })
    const canal = await prisma.ecommerceMerchant.create({
      data: {
        venueId,
        channelName: `${clave}-canal-i1`,
        businessName: 'Canal I1 de prueba',
        contactEmail: `${clave}-i1@example.test`,
        publicKey: `pk_test_${clave}_i1`,
        secretKeyHash: `hash-${clave}-i1`,
        providerId: proveedor.id,
        providerCredentials: {},
      },
    })
    await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `RES-I1${process.pid % 10000}`,
        status: 'CANCELLED',
        channel: 'WEB',
        startsAt: a(9, 18),
        endsAt: a(9, 19),
        blockedEndsAt: a(9, 19),
        duration: 60,
        partySize: 1,
        depositAmount: new Prisma.Decimal('250.00'),
        depositStatus: 'PENDING',
        checkoutSessionId: `cs_${clave}_abierta`,
        ecommerceMerchantId: canal.id,
      },
    })

    await expect(deleteEcommerceMerchant(canal.id, venueId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ECOMMERCE_MERCHANT_HAS_RESERVATIONS',
    })
    const res: any = { status: jest.fn(), json: jest.fn() }
    res.status.mockReturnValue(res)
    await borrarCanalDelSuperadmin({ params: { id: canal.id }, headers: {} } as any, res)
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, error: expect.stringContaining('1 reservación(es)') }))
    expect(await prisma.ecommerceMerchant.findUnique({ where: { id: canal.id } })).not.toBeNull()
  })

  it('su comercio ya no existe y la liga venció hace más de 30 min → el barrido deja UNA alerta de dinero, también en la vuelta siguiente', async () => {
    const fila = await citaPorPagar({ startsAt: a(9, 14) })
    await prisma.reservationCheckout.update({
      where: { id: fila.id },
      data: { ecommerceMerchantId: 'comercio-que-ya-no-existe', expiresAt: new Date(Date.now() - 40 * 60_000) },
    })

    const barrido = new ReservationCheckoutSweepJob()
    await barrido.barrer(new Date())
    await barrido.barrer(new Date())

    const alertas = await prisma.moneyAnomaly.findMany({ where: { stripeEventId: `cita-por-pagar:${fila.id}` }, take: 10 })
    expect(alertas).toHaveLength(1)
    expect(alertas[0]).toMatchObject({ category: 'RESERVATION_CHECKOUT_STUCK', reservationId: fila.reservationId, resolvedAt: null })
    // Sigue esperando: nadie inventa el desenlace de un pago que no se pudo leer.
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({ status: 'ESPERANDO_PAGO' })
  })

  it('Stripe avisa (dos veces) un pago de una cita por pagar ya VENCIDA → UNA alerta de dinero, sin crear la cita', async () => {
    const fila = await citaPorPagar({ startsAt: a(9, 17) })
    await prisma.reservationCheckout.update({ where: { id: fila.id }, data: { status: 'VENCIDA' } })
    const aviso = (n: number) => ({
      id: `evt_${clave}_cerrada_${n}`,
      type: 'checkout.session.completed',
      account: 'acct_d7',
      livemode: false,
      data: {
        id: fila.checkoutSessionId,
        payment_status: 'paid',
        metadata: { type: 'reservation_checkout', reservationCheckoutId: fila.id, reservationId: fila.reservationId, venueId },
      },
    })

    await processStripeConnectWebhookEvent(aviso(1) as any)
    await processStripeConnectWebhookEvent(aviso(2) as any)

    const alertas = await prisma.moneyAnomaly.findMany({ where: { stripeEventId: `cita-por-pagar:${fila.id}` }, take: 10 })
    expect(alertas).toHaveLength(1)
    expect(alertas[0]).toMatchObject({ category: 'RESERVATION_CHECKOUT_PAID_AFTER_CLOSE', reservationId: fila.reservationId })
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)
  })
})
