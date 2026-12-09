/**
 * Integration (Postgres real) — hz:ea4f509b:D7: la página de la clienta con una cita por pagar (su liga, `cancelSecret`).
 *  - El GET sólo lee (H1): contesta la ficha pendiente de la base y nunca consulta Stripe ni crea la cita, aunque ya esté pagada; la
 *    cita la hacen nacer el aviso y el barrido, y desde ese momento el GET contesta la reserva real.
 *  - Con la fila de la cita por pagar bloqueada por otra transacción, el GET contesta enseguida (no la toca).
 *  - Cancelar a medio pago la deja CANCELADA y borra su apartado; soltar el apartado de una cita por pagar no lo borra.
 *  - A1: vencer con la condición «sin liga» no vence una que ya tiene liga.
 * Stripe va simulado; la base es real.
 */
const provider = {
  getPaymentStatus: jest.fn(),
  expireAuthorizationCheckout: jest.fn(),
  refund: jest.fn(),
  getRefund: jest.fn(),
  listRefunds: jest.fn(),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
const avisarCitaConfirmada = jest.fn()
jest.mock('@/services/reservation/avisoDeCitaConfirmada', () => ({
  avisarCitaConfirmada: (...a: unknown[]) => avisarCitaConfirmada(...a),
}))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendReservationCancelledEmail: jest.fn() } }))
jest.mock('@/services/whatsapp.service', () => ({}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({ publishPushNotification: jest.fn().mockResolvedValue(undefined) }))

import '../../__helpers__/integration-setup'
import crypto from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as publicController from '@/controllers/public/reservation.public.controller'
import { vencerCitaPorPagar } from '@/services/reservation/citaPorPagar.service'
import { ReservationCheckoutSweepJob } from '@/jobs/reservation-checkout-sweep.job'
import { solicitudAJson } from '@/services/reservation/citaPorPagar.tipos'

const clave = `d7-clienta-${process.pid}-${Date.now()}`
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
const esperar = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Una cita por pagar de 60 min con 30 de preparación y su apartado, como la deja la apertura. */
async function citaPorPagar(startsAt: Date, o: { checkoutSessionId?: string | null } = {}) {
  consecutivo += 1
  const hold = await prisma.slotHold.create({
    data: {
      venueId,
      startsAt,
      endsAt: mas(startsAt, 90),
      productIds: [servicioId],
      classSessionId: null,
      staffId: profesionistaId,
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
      confirmationCode: `RES-C6${String(consecutivo).padStart(4, '0')}`,
      cancelSecret: crypto.randomUUID(),
      solicitud: solicitudAJson({
        data: {
          startsAt,
          endsAt: mas(startsAt, 60),
          duration: 60,
          channel: 'WEB',
          productId: servicioId,
          productIds: [servicioId],
          guestName: 'Clienta en línea',
          guestEmail: `${clave}-clienta@example.test`,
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
        finalEndsAt: mas(startsAt, 60).toISOString(),
        blockedEndsAt: mas(startsAt, 90).toISOString(),
        duration: 60,
        assignedStaffId: profesionistaId,
        extras: [],
      },
      holdId: hold.id,
      depositAmount: new Prisma.Decimal('250.00'),
      ecommerceMerchantId: comercioId,
      checkoutSessionId: o.checkoutSessionId === undefined ? `cs_${clave}_${consecutivo}` : o.checkoutSessionId,
      expiresAt: new Date(Date.now() + 45 * 60_000),
    },
  })
}

const pagado = () => ({ status: 'PAID', pagado: true, amountPaid: 250, paymentIntentId: `pi_${clave}`, pagadoEn: new Date() })

async function llamar(
  handler: (req: any, res: any, next: any) => Promise<unknown>,
  o: { params?: Record<string, string>; body?: Record<string, unknown>; query?: Record<string, string> } = {},
) {
  const req: any = { params: { venueSlug: clave, ...o.params }, body: o.body ?? {}, query: o.query ?? {} }
  const res: any = { json: jest.fn(), status: jest.fn(), end: jest.fn() }
  res.status.mockReturnValue(res)
  const next = jest.fn()
  await handler(req, res, next)
  return { res, next, cuerpo: res.json.mock.calls[0]?.[0] }
}

async function limpiarFixtures() {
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
    venueId = (await prisma.venue.create({ data: { organizationId, name: clave, slug: clave, timezone: 'UTC', seatCapExempt: true } })).id
    const categoria = await prisma.menuCategory.create({
      data: { venueId, name: `${clave}-servicios`, slug: `${clave}-servicios`, availableDays: [] },
    })
    servicioId = (
      await prisma.product.create({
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
    ).id
    profesionistaId = (
      await prisma.staff.create({ data: { email: `${clave}@example.test`, firstName: 'Profesionista', lastName: 'D7', active: true } })
    ).id
    const membresia = await prisma.staffVenue.create({ data: { staffId: profesionistaId, venueId, role: 'MANAGER', active: true } })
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
        allowCustomerReschedule: true,
        operatingHours: todoElDia as Prisma.InputJsonValue,
      },
    })
    // El proveedor se comparte con otras pruebas (código único): se reusa y no se borra.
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
  provider.getPaymentStatus.mockReset().mockResolvedValue({ status: 'PENDING', pagado: false })
  provider.expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
  avisarCitaConfirmada.mockReset().mockResolvedValue(undefined)
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  await limpiarFixtures()
})

describe('D7 · la liga de la clienta con una cita por pagar, con Postgres real', () => {
  it('H1: GET → la ficha pendiente de la base; nunca consulta Stripe ni crea la cita, aunque ya esté pagada', async () => {
    const inicio = a(3, 11)
    const fila = await citaPorPagar(inicio)
    provider.getPaymentStatus.mockResolvedValue(pagado())

    const primero = await llamar(publicController.getReservation, { params: { cancelSecret: fila.cancelSecret } })
    const segundo = await llamar(publicController.getReservation, { params: { cancelSecret: fila.cancelSecret } })

    for (const { next, cuerpo } of [primero, segundo]) {
      expect(next).not.toHaveBeenCalled()
      expect(cuerpo).toMatchObject({
        confirmationCode: fila.confirmationCode,
        status: 'PENDING',
        depositStatus: 'PENDING',
        startsAt: inicio,
        endsAt: mas(inicio, 60),
        services: [{ id: servicioId, name: `${clave}-servicio`, price: 500, duration: 60 }],
        assignedStaff: { firstName: 'Profesionista', lastName: 'D7' },
        aPagarEnLaCita: 250,
        cancellation: { allowed: true },
      })
      expect(cuerpo).not.toHaveProperty('reschedule')
    }
    expect(provider.getPaymentStatus).not.toHaveBeenCalled()
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({
      status: 'ESPERANDO_PAGO',
      lastStripeCheckAt: null,
    })
    expect(await prisma.reservation.count({ where: { id: fila.reservationId } })).toBe(0)
  })

  it('H1: la cita nace por el barrido → el GET de la misma liga contesta la reserva real CONFIRMED/PAID', async () => {
    const fila = await citaPorPagar(a(4, 11))
    provider.getPaymentStatus.mockImplementation(async (_comercio: unknown, sesion: string) =>
      sesion === fila.checkoutSessionId ? pagado() : { status: 'PENDING', pagado: false },
    )

    // El barrido sólo toma las que tienen ≥ 2 min: su reloj va 3 min adelante.
    await new ReservationCheckoutSweepJob().barrer(new Date(Date.now() + 3 * 60_000))
    const { next, cuerpo } = await llamar(publicController.getReservation, { params: { cancelSecret: fila.cancelSecret } })

    expect(next).not.toHaveBeenCalled()
    expect(cuerpo).toMatchObject({ confirmationCode: fila.confirmationCode, status: 'CONFIRMED', depositStatus: 'PAID' })
    expect(cuerpo.reschedule).toBeDefined()
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: fila.reservationId } })).toMatchObject({
      status: 'CONFIRMED',
      depositStatus: 'PAID',
      cancelSecret: fila.cancelSecret,
    })
    expect((await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).status).toBe('CREADA')
    expect(avisarCitaConfirmada).toHaveBeenCalledTimes(1)
  })

  it('H1: la fila de la cita por pagar bloqueada 8 s por otra transacción → el GET contesta enseguida (sólo lee)', async () => {
    const fila = await citaPorPagar(a(5, 11))
    let avisarBloqueada!: () => void
    const bloqueada = new Promise<void>(resolve => (avisarBloqueada = resolve))
    const otra = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "ReservationCheckout" WHERE id = ${fila.id} FOR UPDATE`
        avisarBloqueada()
        await esperar(8_000)
      },
      { timeout: 20_000, maxWait: 5_000 },
    )
    await bloqueada

    const antes = Date.now()
    const { next, cuerpo } = await llamar(publicController.getReservation, { params: { cancelSecret: fila.cancelSecret } })
    const tardo = Date.now() - antes

    expect(next).not.toHaveBeenCalled()
    expect(tardo).toBeLessThan(3_000)
    expect(cuerpo).toMatchObject({ status: 'PENDING', depositStatus: 'PENDING' })
    await otra
  }, 30_000)

  it('cancelar a medio pago → CANCELADA, apartado borrado, ninguna reserva, la respuesta de hoy', async () => {
    const fila = await citaPorPagar(a(6, 11))

    const { next, cuerpo } = await llamar(publicController.cancelReservation, { params: { cancelSecret: fila.cancelSecret } })

    expect(next).not.toHaveBeenCalled()
    // hz:fa9494ad:D8: la clienta canceló a medio pago: no hubo depósito (la página ya no dice «expiró»).
    expect(cuerpo).toMatchObject({ confirmationCode: fila.confirmationCode, status: 'CANCELLED', depositStatus: null })
    expect(provider.expireAuthorizationCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: comercioId }), fila.checkoutSessionId)
    expect(await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({
      status: 'CANCELADA',
      holdId: null,
    })
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).toBeNull()
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)

    // Repetir: «Cancelada» con lo que ya quedó, sin volver a Stripe.
    const otra = await llamar(publicController.cancelReservation, { params: { cancelSecret: fila.cancelSecret } })
    expect(otra.cuerpo).toMatchObject({ status: 'CANCELLED', depositStatus: null })
    expect(provider.expireAuthorizationCheckout).toHaveBeenCalledTimes(1)
  })

  it('soltar el apartado: el de una cita por pagar se queda; uno normal se borra', async () => {
    const fila = await citaPorPagar(a(7, 11))
    const normal = await prisma.slotHold.create({
      data: {
        venueId,
        startsAt: a(7, 15),
        endsAt: a(7, 16),
        productIds: [servicioId],
        partySize: 1,
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    })

    const deLaCita = await llamar(publicController.cancelHold, { params: { holdId: fila.holdId! } })
    const delNormal = await llamar(publicController.cancelHold, { params: { holdId: normal.id } })

    for (const { res, next } of [deLaCita, delNormal]) {
      expect(next).not.toHaveBeenCalled()
      expect(res.status).toHaveBeenCalledWith(204)
    }
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).not.toBeNull()
    expect(await prisma.slotHold.findUnique({ where: { id: normal.id } })).toBeNull()
  })

  it('cambiar horario a medio pago → 409 con el texto fijo, sin tocar nada', async () => {
    const fila = await citaPorPagar(a(8, 11))

    const { res, next } = await llamar(publicController.getRescheduleAvailability, {
      params: { cancelSecret: fila.cancelSecret },
      query: { date: a(9, 11).toISOString().slice(0, 10) },
    })

    expect(res.json).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, message: 'Termina tu pago o cancela para elegir otro horario.' })
    expect((await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).status).toBe('ESPERANDO_PAGO')
  })

  it('A1: vencer «sin liga» no vence una que ya tiene liga; con su liga sí, y suelta su apartado', async () => {
    const fila = await citaPorPagar(a(10, 11))

    await expect(vencerCitaPorPagar(fila.id, { checkoutSessionId: null })).resolves.toBe(false)
    expect((await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).status).toBe('ESPERANDO_PAGO')
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).not.toBeNull()

    await expect(vencerCitaPorPagar(fila.id, { checkoutSessionId: fila.checkoutSessionId })).resolves.toBe(true)
    expect((await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: fila.id } })).status).toBe('VENCIDA')
    expect(await prisma.slotHold.findUnique({ where: { id: fila.holdId! } })).toBeNull()
  })
})
