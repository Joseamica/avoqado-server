/**
 * Integration (Postgres real) — hz:ea4f509b:D7: el apartado de una cita por pagar (`ReservationCheckout` ESPERANDO_PAGO) ocupa a su
 * profesionista como la cita pendiente que hoy existiría, incluida su preparación:
 *  - RECEPCIÓN no puede crear ni MOVER una cita cuya preparación cruza ese apartado (el choque final de profesionista lo cuenta);
 *  - un apartado normal (sin cita por pagar) no cambia el choque final, como hoy;
 *  - ninguna otra alta ni el borrado heredado del alta pública lo consumen (A4); sólo la finalización de SU cita por pagar.
 */
import '../../__helpers__/integration-setup'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: {} }))
jest.mock('@/services/whatsapp.service', () => ({ sendReservationRescheduleWhatsApp: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({ publishPushNotification: jest.fn().mockResolvedValue(undefined) }))

import crypto from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createReservation, rescheduleAppointmentReservation, updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { mintRescheduleAppointmentHold } from '@/services/reservation/appointmentSlotHold.service'
import { choqueConApartadoDePago, noEsDeUnaCitaPorPagar } from '@/services/reservation/apartadosDePago'
import { validateHoldForReservation } from '@/controllers/public/reservation.public.controller'

const clave = `d7-apartado-${process.pid}-${Date.now()}`
const todoElDia = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
    dia,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)

let organizationId = ''
let venueId = ''
let otraSucursalId = ''
let servicioId = ''
let profesionistaId = ''
let consecutivo = 0

/** Una hora UTC de un día futuro. */
const a = (dias: number, hora: number, minuto = 0) => {
  const hoy = new Date()
  return new Date(Date.UTC(hoy.getUTCFullYear(), hoy.getUTCMonth(), hoy.getUTCDate() + dias, hora, minuto, 0, 0))
}
const mas = (d: Date, min: number) => new Date(d.getTime() + min * 60_000)

async function apartado(args: { startsAt: Date; endsAt: Date; conCitaPorPagar: boolean; expiresAt?: Date }) {
  const hold = await prisma.slotHold.create({
    data: {
      venueId,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      productIds: [servicioId],
      classSessionId: null,
      staffId: profesionistaId,
      heldForReservationId: null,
      windowSemantics: null,
      partySize: 1,
      expiresAt: args.expiresAt ?? new Date(Date.now() + 60 * 60_000),
      fingerprint: null,
    },
  })
  if (!args.conCitaPorPagar) return { holdId: hold.id, citaPorPagar: null }
  consecutivo += 1
  const citaPorPagar = await prisma.reservationCheckout.create({
    data: {
      venueId,
      reservationId: cuid(),
      confirmationCode: `RES-D7${String(consecutivo).padStart(4, '0')}`,
      cancelSecret: crypto.randomUUID(),
      solicitud: {},
      bloqueAceptado: {},
      holdId: hold.id,
      depositAmount: new Prisma.Decimal('250.00'),
      ecommerceMerchantId: 'comercio-de-prueba',
      expiresAt: new Date(Date.now() + 45 * 60_000),
    },
  })
  return { holdId: hold.id, citaPorPagar }
}

const altaDeRecepcion = (startsAt: Date) =>
  createReservation(
    venueId,
    {
      startsAt,
      endsAt: mas(startsAt, 60),
      duration: 60,
      channel: 'DASHBOARD',
      productId: servicioId,
      productIds: [servicioId],
      assignedStaffId: profesionistaId,
      guestName: 'Clienta de recepción',
    },
    { writeOrigin: 'DASHBOARD' },
  )

async function citaExistente(startsAt: Date) {
  consecutivo += 1
  return prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `RES-EX${String(consecutivo).padStart(4, '0')}`,
      status: 'CONFIRMED',
      channel: 'DASHBOARD',
      startsAt,
      endsAt: mas(startsAt, 60),
      blockedEndsAt: mas(startsAt, 90),
      duration: 60,
      productId: servicioId,
      productIds: [servicioId],
      assignedStaffId: profesionistaId,
      partySize: 1,
    },
  })
}

const moverA = (reservationId: string, startsAt: Date) =>
  updateReservation(venueId, reservationId, { startsAt, endsAt: mas(startsAt, 60) }, { writeOrigin: 'DASHBOARD' }, 'recepcion')

async function limpiarFixtures() {
  if (venueId) await prisma.venue.deleteMany({ where: { id: { in: [venueId, otraSucursalId].filter(Boolean) } } })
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
    // 60 min de servicio y 30 de preparación.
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
    // G2: otra sucursal de la misma organización donde trabaja la misma profesionista (su agenda es una sola).
    otraSucursalId = (
      await prisma.venue.create({
        data: { organizationId, name: `${clave}-otra`, slug: `${clave}-otra`, timezone: 'UTC', seatCapExempt: true },
      })
    ).id
    await prisma.staffVenue.create({ data: { staffId: profesionistaId, venueId: otraSucursalId, role: 'MANAGER', active: true } })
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
  } catch (error) {
    await limpiarFixtures()
    throw error
  }
})

beforeEach(async () => {
  const sucursales = { in: [venueId, otraSucursalId] }
  await prisma.reservationCheckout.deleteMany({ where: { venueId: sucursales } })
  await prisma.slotHold.deleteMany({ where: { venueId: sucursales } })
  await prisma.reservation.deleteMany({ where: { venueId: sucursales } })
})

afterAll(async () => {
  await limpiarFixtures()
})

describe('D7 · el apartado de una cita por pagar en el choque final de profesionista', () => {
  it('RECEPCIÓN no puede crear ni MOVER una cita cuya preparación cruza un apartado de pago de la misma profesionista', async () => {
    // La clienta paga la cita de las 11:00 (su apartado cubre hasta las 12:30). RECEPCIÓN pone una cita a las 10:00: el servicio
    // termina a las 11:00, pero su preparación llega a las 11:30 y cruza el apartado.
    await apartado({ startsAt: a(3, 11), endsAt: a(3, 12, 30), conCitaPorPagar: true })

    await expect(altaDeRecepcion(a(3, 10))).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario ya está reservado para este miembro del equipo. Elige otro horario.',
    })

    const existente = await citaExistente(a(3, 7))
    await expect(moverA(existente.id, a(3, 10))).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario está apartado para este miembro del equipo: un cliente lo está pagando en línea.',
    })

    expect(await prisma.reservation.count({ where: { venueId } })).toBe(1)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: existente.id } })).startsAt).toEqual(a(3, 7))
  })

  it('F5: la CLIENTA no puede pasar su cita (con «Cambiar horario») a un horario cuya preparación cruza un apartado de pago', async () => {
    await prisma.reservationSettings.update({
      where: { venueId },
      data: { allowCustomerReschedule: true, minHoursBeforeCancel: null },
    })
    // Otra clienta paga la cita de las 11:00 (apartado hasta las 12:30). Esta cita se quiere pasar a las 10:00: su servicio
    // termina a las 11:00, pero su preparación llega a las 11:30. Aquí apartó antes, para llegar al choque final.
    const existente = await citaExistente(a(10, 7))
    const paraReagendar = await mintRescheduleAppointmentHold({ venueId, reservationId: existente.id, requestedStartsAt: a(10, 10) })
    await apartado({ startsAt: a(10, 11), endsAt: a(10, 12, 30), conCitaPorPagar: true })

    await expect(
      rescheduleAppointmentReservation({
        venueId,
        reservationId: existente.id,
        newStartsAt: a(10, 10),
        holdId: paraReagendar.id,
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'El profesionista no está disponible en ese horario' })

    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: existente.id } })).startsAt).toEqual(a(10, 7))

    // Y con el de pago ya puesto, ni siquiera aparta (hz:bea1acdf:D1).
    await expect(
      mintRescheduleAppointmentHold({ venueId, reservationId: existente.id, requestedStartsAt: a(10, 10) }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'Este horario ya no está disponible. Por favor elige otro horario.' })

    // Sin el apartado de pago (ya venció), el mismo cambio sí pasa con su bloque completo.
    await prisma.slotHold.updateMany({
      where: { venueId, reservationCheckout: { isNot: null } },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    })
    const otro = await mintRescheduleAppointmentHold({ venueId, reservationId: existente.id, requestedStartsAt: a(10, 10) })
    await rescheduleAppointmentReservation({
      venueId,
      reservationId: existente.id,
      newStartsAt: a(10, 10),
      holdId: otro.id,
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: existente.id } })).toMatchObject({
      startsAt: a(10, 10),
      blockedEndsAt: a(10, 11, 30),
    })
  })

  it('G2: el apartado de pago de la misma profesionista en OTRA sucursal también cuenta (alta de RECEPCIÓN y «Cambiar horario»)', async () => {
    await prisma.reservationSettings.update({
      where: { venueId },
      data: { allowCustomerReschedule: true, minHoursBeforeCancel: null },
    })
    // En la otra sucursal una clienta paga su cita de las 11:00 con la misma profesionista (apartado hasta las 12:30).
    const hold = await prisma.slotHold.create({
      data: {
        venueId: otraSucursalId,
        startsAt: a(11, 11),
        endsAt: a(11, 12, 30),
        productIds: [],
        classSessionId: null,
        staffId: profesionistaId,
        heldForReservationId: null,
        windowSemantics: null,
        partySize: 1,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        fingerprint: null,
      },
    })
    consecutivo += 1
    await prisma.reservationCheckout.create({
      data: {
        venueId: otraSucursalId,
        reservationId: cuid(),
        confirmationCode: `RES-OT${String(consecutivo).padStart(4, '0')}`,
        cancelSecret: crypto.randomUUID(),
        solicitud: {},
        bloqueAceptado: {},
        holdId: hold.id,
        depositAmount: new Prisma.Decimal('250.00'),
        ecommerceMerchantId: 'comercio-de-prueba',
        expiresAt: new Date(Date.now() + 45 * 60_000),
      },
    })

    // Aquí, una cita a las 10:00: el servicio termina a las 11:00 y la preparación llega a las 11:30.
    await expect(altaDeRecepcion(a(11, 10))).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario ya está reservado para este miembro del equipo. Elige otro horario.',
    })

    const existente = await citaExistente(a(11, 7))
    const paraReagendar = await mintRescheduleAppointmentHold({ venueId, reservationId: existente.id, requestedStartsAt: a(11, 10) })
    await expect(
      rescheduleAppointmentReservation({
        venueId,
        reservationId: existente.id,
        newStartsAt: a(11, 10),
        holdId: paraReagendar.id,
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'El profesionista no está disponible en ese horario' })

    expect(await prisma.reservation.count({ where: { venueId } })).toBe(1)
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id: existente.id } })).startsAt).toEqual(a(11, 7))
  })

  it('un apartado normal (sin cita por pagar) no bloquea el choque final, como hoy', async () => {
    // Mismas horas que arriba: la preparación de la cita cruza el apartado, que no es de una cita por pagar.
    await apartado({ startsAt: a(4, 11), endsAt: a(4, 12, 30), conCitaPorPagar: false })
    const nueva = await altaDeRecepcion(a(4, 10))
    expect(nueva.blockedEndsAt).toEqual(a(4, 11, 30))

    await apartado({ startsAt: a(9, 11), endsAt: a(9, 12, 30), conCitaPorPagar: false })
    const existente = await citaExistente(a(9, 7))
    const movida = await moverA(existente.id, a(9, 10))
    expect(movida.startsAt).toEqual(a(9, 10))
    expect(movida.blockedEndsAt).toEqual(a(9, 11, 30))
  })

  it('un apartado de pago vencido ya no cuenta', async () => {
    await apartado({ startsAt: a(5, 11), endsAt: a(5, 12, 30), conCitaPorPagar: true, expiresAt: new Date(Date.now() - 60_000) })

    await expect(altaDeRecepcion(a(5, 10))).resolves.toMatchObject({ assignedStaffId: profesionistaId })
    expect(
      await choqueConApartadoDePago(prisma, {
        venueId,
        staffId: profesionistaId,
        startsAt: a(5, 10),
        blockedEndsAt: a(5, 11, 30),
        ahora: new Date(),
      }),
    ).toBe(false)
  })
})

describe('D7 (A4) · el apartado es de su cita por pagar', () => {
  it('una segunda alta (créditos o pago en el local) con el apartado de una cita por pagar → invalidHold y el apartado sigue', async () => {
    // El apartado con la ventana exacta de la alta: sólo lo invalida que es de la cita por pagar.
    const { holdId } = await apartado({ startsAt: a(6, 14), endsAt: a(6, 15), conCitaPorPagar: true })

    await expect(
      createReservation(
        venueId,
        {
          startsAt: a(6, 14),
          endsAt: a(6, 15),
          duration: 60,
          channel: 'WEB',
          productId: servicioId,
          productIds: [servicioId],
          guestName: 'Otra',
        },
        { writeOrigin: 'PUBLIC', appointmentHoldId: holdId },
      ),
    ).rejects.toMatchObject({ statusCode: 409, message: 'Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.' })

    expect(await prisma.slotHold.findUnique({ where: { id: holdId } })).not.toBeNull()
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)
  })

  it('la finalización de SU cita por pagar consume el apartado que cubre la preparación, sin chocar consigo misma', async () => {
    const { holdId, citaPorPagar } = await apartado({ startsAt: a(7, 14), endsAt: a(7, 15, 30), conCitaPorPagar: true })
    const identidad = {
      id: citaPorPagar!.reservationId,
      confirmationCode: citaPorPagar!.confirmationCode,
      cancelSecret: citaPorPagar!.cancelSecret,
    }

    const cita = await createReservation(
      venueId,
      {
        startsAt: a(7, 14),
        endsAt: a(7, 15),
        duration: 60,
        channel: 'WEB',
        productId: servicioId,
        productIds: [servicioId],
        guestName: 'Clienta',
      },
      {
        writeOrigin: 'PUBLIC',
        appointmentHoldId: holdId,
        apartadoDePago: { checkoutId: citaPorPagar!.id },
        identidad,
        bloqueAceptado: {
          finalEndsAt: a(7, 15).toISOString(),
          blockedEndsAt: a(7, 15, 30).toISOString(),
          duration: 60,
          assignedStaffId: profesionistaId,
          extras: [],
        },
      },
    )

    expect(cita).toMatchObject({ ...identidad, assignedStaffId: profesionistaId, blockedEndsAt: a(7, 15, 30) })
    expect(await prisma.slotHold.findUnique({ where: { id: holdId } })).toBeNull()
  })

  it('el borrado y la validación heredados del alta pública no tocan el apartado de una cita por pagar', async () => {
    const dePago = await apartado({ startsAt: a(8, 14), endsAt: a(8, 15), conCitaPorPagar: true })
    const normal = await apartado({ startsAt: a(8, 16), endsAt: a(8, 17), conCitaPorPagar: false })

    await expect(
      validateHoldForReservation({ venueId, holdId: dePago.holdId, startsAt: a(8, 14), endsAt: a(8, 15) }),
    ).rejects.toMatchObject({
      statusCode: 409,
    })
    await expect(validateHoldForReservation({ venueId, holdId: normal.holdId, startsAt: a(8, 16), endsAt: a(8, 17) })).resolves.toEqual({
      id: normal.holdId,
    })

    const borrados = await prisma.slotHold.deleteMany({
      where: { id: { in: [dePago.holdId, normal.holdId] }, venueId, ...noEsDeUnaCitaPorPagar },
    })
    expect(borrados.count).toBe(1)
    expect(await prisma.slotHold.findUnique({ where: { id: dePago.holdId } })).not.toBeNull()
    expect(await prisma.slotHold.findUnique({ where: { id: normal.holdId } })).toBeNull()
  })
})
