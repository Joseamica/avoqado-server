/**
 * Integration (Postgres real) — hz:ea4f509b:D7: abrir la cita por pagar del alta pública (`abrirCitaPorPagar`).
 *  - El ensayo corre el alta de verdad y se deshace: no queda ninguna `Reservation`; queda la cita por pagar con su liga instalada.
 *  - El apartado se alarga a la preparación (`blockedEndsAt`) y a la liga + 15 min.
 *  - Un segundo POST con el mismo apartado recibe el 409 de hoy, sin otra fila ni otra liga.
 *  - A8: con cupo global de uno, otra cita que empieza en la preparación rechaza la apertura sin abrir liga.
 * Stripe va simulado; la base es real.
 */
const provider = { createCheckoutSession: jest.fn(), expireAuthorizationCheckout: jest.fn() }
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ __esModule: true, getVatRateBps: async () => 1600 }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/whatsapp.service', () => ({}))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({ publishPushNotification: jest.fn().mockResolvedValue(undefined) }))

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { abrirCitaPorPagar } from '@/services/reservation/citaPorPagar.service'
import { mintNormalAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'

const clave = `d7-abrir-${process.pid}-${Date.now()}`
const todoElDia = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
    dia,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)
const comercio = {
  id: `${clave}-comercio`,
  platformFeeBps: 500,
  providerCredentials: {},
  sandboxMode: true,
  provider: { code: 'STRIPE_CONNECT' },
} as any

let organizationId = ''
let venueId = ''
let servicioId = ''

/** Una hora UTC de un día futuro. */
const a = (dias: number, hora: number, minuto = 0) => {
  const hoy = new Date()
  return new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), hoy.getUTCDate() + dias, hora, minuto, 0, 0))
}
const mas = (d: Date, min: number) => new Date(d.getTime() + min * 60_000)

/** Lo que manda la página: una cita de 60 min (el servicio tiene 30 de preparación) con anticipo de $400. */
const entrada = (startsAt: Date, holdId: string | null) => ({
  venue: { id: venueId, slug: clave, website: null },
  data: {
    startsAt,
    endsAt: mas(startsAt, 60),
    duration: 60,
    channel: 'WEB' as const,
    productId: servicioId,
    productIds: [servicioId],
    guestName: 'Clienta en línea',
    guestEmail: `${clave}-clienta@example.test`,
    partySize: 1,
  },
  contexto: {
    paymentPolicyOverride: {
      deposits: {
        enabled: true,
        mode: 'prepaid' as const,
        percentageOfTotal: null,
        fixedAmount: 400,
        requiredForPartySizeGte: null,
        paymentWindowHrs: 60,
      },
    },
    cobroAceptado: { v: 1, total: '400.00', hoy: '400.00', enLaCita: '0.00', precioVariable: false },
  },
  holdId,
  customerId: undefined,
  fingerprint: null,
  merchant: comercio,
  depositAmount: new Prisma.Decimal(400),
  extrasCotizados: new Prisma.Decimal(0),
  description: 'Reserva de prueba',
})

/** El apartado que pide la página antes de reservar. */
const apartar = (startsAt: Date) =>
  mintNormalAppointmentHold({
    venueId,
    startsAt,
    endsAt: mas(startsAt, 60),
    productIds: [servicioId],
    partySize: 1,
    fingerprint: null,
    customerId: null,
  })

async function limpiarFixtures() {
  if (venueId) await prisma.venue.deleteMany({ where: { id: venueId } })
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
          price: new Prisma.Decimal(400),
          eventCapacity: null,
          tags: [],
          allergens: [],
        },
      })
    ).id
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
  } catch (error) {
    await limpiarFixtures()
    throw error
  }
})

beforeEach(async () => {
  provider.createCheckoutSession.mockReset().mockImplementation(async (_m: unknown, p: any) => ({
    id: `cs_${p.idempotencyKey}`,
    url: `https://pagar.example.test/${p.metadata.reservationCheckoutId}`,
    expiresAt: p.expiresAt,
  }))
  provider.expireAuthorizationCheckout.mockReset().mockResolvedValue(undefined)
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: null } })
})

afterAll(async () => {
  await limpiarFixtures()
})

describe('D7 · abrirCitaPorPagar con Postgres real', () => {
  it('ninguna Reservation; la cita por pagar con su liga instalada y el apartado alargado a la preparación y a la liga + 15 min', async () => {
    const inicio = a(3, 11)
    const apartado = await apartar(inicio)

    const abierta = await abrirCitaPorPagar(entrada(inicio, apartado.id))

    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)
    const fila = await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: abierta.checkout.id } })
    expect(fila).toMatchObject({
      status: 'ESPERANDO_PAGO',
      reservationId: abierta.checkout.reservationId,
      cancelSecret: abierta.checkout.cancelSecret,
      holdId: apartado.id,
      checkoutSessionId: `cs_reservation-checkout:${fila.id}:v1`,
      bloqueAceptado: {
        finalEndsAt: mas(inicio, 60).toISOString(),
        blockedEndsAt: mas(inicio, 90).toISOString(),
        duration: 60,
        assignedStaffId: null,
        extras: [],
      },
    })
    expect(fila.depositAmount).toEqual(new Prisma.Decimal(400))
    expect(abierta.checkoutUrl).toBe(`https://pagar.example.test/${fila.id}`)
    const alargado = await prisma.slotHold.findUniqueOrThrow({ where: { id: apartado.id } })
    expect(alargado.endsAt).toEqual(mas(inicio, 90))
    expect(alargado.expiresAt).toEqual(mas(fila.expiresAt, 15))
    expect(provider.createCheckoutSession).toHaveBeenCalledTimes(1)
    expect(provider.createCheckoutSession.mock.calls[0][1].metadata).toEqual({
      type: 'reservation_checkout',
      reservationCheckoutId: fila.id,
      reservationId: fila.reservationId,
      venueId,
      confirmationCode: fila.confirmationCode,
    })
  })

  it('un segundo POST con el mismo apartado → el 409 de apartado inválido de hoy, sin otra fila ni otra liga', async () => {
    const inicio = a(4, 11)
    const apartado = await apartar(inicio)
    await abrirCitaPorPagar(entrada(inicio, apartado.id))

    await expect(abrirCitaPorPagar(entrada(inicio, apartado.id))).rejects.toMatchObject({
      statusCode: 409,
      message: 'Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.',
    })

    expect(await prisma.reservationCheckout.count({ where: { venueId } })).toBe(1)
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)
    expect(provider.createCheckoutSession).toHaveBeenCalledTimes(1)
  })

  it('sin apartado (página vieja) se aparta antes y se sigue igual', async () => {
    const inicio = a(5, 11)

    const abierta = await abrirCitaPorPagar(entrada(inicio, null))

    const fila = await prisma.reservationCheckout.findUniqueOrThrow({ where: { id: abierta.checkout.id } })
    expect(fila.holdId).not.toBeNull()
    const apartado = await prisma.slotHold.findUniqueOrThrow({ where: { id: fila.holdId! } })
    expect(apartado).toMatchObject({ startsAt: inicio, endsAt: mas(inicio, 90), productIds: [servicioId] })
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)
  })

  it('hz:390a177e:D1: si el negocio alargó el servicio, 409 «cambió la duración» y no hay liga, ni con lo que ya había apartado', async () => {
    const inicio = a(7, 11)
    const apartado = await apartar(inicio)
    await prisma.product.update({ where: { id: servicioId }, data: { duration: 90 } })
    try {
      for (const holdId of [apartado.id, null]) {
        await expect(abrirCitaPorPagar(entrada(inicio, holdId))).rejects.toMatchObject({ code: 'APPOINTMENT_WINDOW_CHANGED' })
      }
    } finally {
      await prisma.product.update({ where: { id: servicioId }, data: { duration: 60 } })
    }
    expect(await prisma.reservationCheckout.count({ where: { venueId } })).toBe(0)
    expect(provider.createCheckoutSession).not.toHaveBeenCalled()
  })

  it('A8: cupo global de uno y otra cita empieza en la preparación → 409 de horario no disponible, sin liga', async () => {
    const inicio = a(6, 11)
    const apartado = await apartar(inicio)
    await prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot: 1 } })
    await prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `RES-${clave.slice(-6).toUpperCase()}`,
        status: 'CONFIRMED',
        channel: 'DASHBOARD',
        startsAt: mas(inicio, 60),
        endsAt: mas(inicio, 120),
        blockedEndsAt: mas(inicio, 120),
        duration: 60,
        partySize: 1,
        productId: servicioId,
        productIds: [],
        tags: [],
      },
    })

    await expect(abrirCitaPorPagar(entrada(inicio, apartado.id))).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario ya no está disponible. Por favor elige otro horario.',
    })

    expect(await prisma.reservationCheckout.count({ where: { venueId } })).toBe(0)
    expect((await prisma.slotHold.findUniqueOrThrow({ where: { id: apartado.id } })).endsAt).toEqual(mas(inicio, 60))
    expect(provider.createCheckoutSession).not.toHaveBeenCalled()
  })
})
