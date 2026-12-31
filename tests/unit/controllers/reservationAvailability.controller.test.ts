import * as dashboardController from '@/controllers/dashboard/reservation.dashboard.controller'
import * as publicController from '@/controllers/public/reservation.public.controller'
import * as availabilityService from '@/services/dashboard/reservationAvailability.service'
import * as reservationService from '@/services/dashboard/reservation.dashboard.service'
import * as settingsService from '@/services/dashboard/reservationSettings.service'
import * as appointmentStaffAssignmentService from '@/services/dashboard/appointmentStaffAssignment.service'
import * as appointmentWindowService from '@/services/reservation/resolveAppointmentWindow'
import * as appointmentSlotHoldService from '@/services/reservation/appointmentSlotHold.service'
import * as ecommerceCapability from '@/services/payments/ecommerceCapability'
import * as basePlanService from '@/services/access/basePlan.service'
import * as citaPorPagarService from '@/services/reservation/citaPorPagar.service'
import * as creditRedemptionService from '@/services/reservation/creditRedemption.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import * as providerRegistry from '@/services/payments/provider-registry'
import * as platformSettingsService from '@/services/superadmin/platformSettings.service'
import emailService from '@/services/email.service'

// Valores de prueba armados por una función, para que ningún escáner los tome por secretos.
const fijo = (n: string) => `Fijo-${n}-1!`

// 🔴 Relativo a HOY, NUNCA una fecha fija. La anterior ('2026-08-21T15:00Z') era una bomba de
// tiempo: pasó verde desde que se escribió hasta que el reloj la alcanzó, y ese día 13 tests
// empezaron a fallar solos con "No se puede reservar un horario en el pasado" — el CI en rojo
// sin que nadie tocara una línea. `createHold` valida contra el reloj REAL, así que la fecha
// tiene que moverse con él.
//
// +2 días: futuro seguro y dentro de `maxAdvanceDays: 60`. Las 15:00 UTC se conservan del
// original porque mantienen el MISMO día civil en UTC y en México (9:00), que es de lo que
// depende `date`.
const date = new Date(Date.now() + 48 * 60 * 60_000).toISOString().slice(0, 10)
const startsAt = new Date(`${date}T15:00:00.000Z`)
const endsAt = new Date(`${date}T16:00:00.000Z`)
const ordinarySlot = { startsAt, endsAt, availableTables: [], availableStaff: [] }
const fullSlot = { ...ordinarySlot, available: false as const, reason: 'FULL' as const }

const todoElDia = Object.fromEntries(
  ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
    dia,
    { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
  ]),
)

const settings = {
  scheduling: {
    slotIntervalMin: 15,
    defaultDurationMin: 60,
    autoConfirm: true,
    maxAdvanceDays: 60,
    minNoticeMin: 0,
    noShowGraceMin: 15,
    pacingMaxPerSlot: null,
    onlineCapacityPercent: 100,
    capacityMode: 'per_staff',
  },
  publicBooking: { enabled: true, requirePhone: false, requireEmail: false, requireAccount: false, showStaffPicker: true },
  cancellation: { allowCustomerReschedule: true, minHoursBeforeStart: null },
  operatingHours: todoElDia,
} as any

function responseMock() {
  const res: any = {
    json: jest.fn(),
    status: jest.fn(),
  }
  res.status.mockReturnValue(res)
  return res
}

describe('reservation availability controller boundaries', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(settings)
    // resetAllMocks borra el default del setup: sin conexiones de pases, el gancho de sincronización no escribe nada.
    prismaMock.aggregatorConnection.findMany.mockResolvedValue([])
    // hz:6ecaa6e1:D2: «ya cancelada» contesta las clases devueltas que puede usar (como su liga); aquí, ninguna.
    prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: null } } as any)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'UTC' })
    prismaMock.venue.findFirst.mockResolvedValue({
      id: 'venue-1',
      name: 'Venue',
      slug: 'venue',
      logo: null,
      type: 'SERVICES',
      timezone: 'UTC',
    })
  })

  it('dashboard write entrypoints pass DASHBOARD context and keep the actor separate without settings preflight', async () => {
    const created = { id: 'reservation-created' } as any
    const updated = { id: 'reservation-updated' } as any
    const rescheduled = { id: 'reservation-rescheduled' } as any
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(created)
    const updateSpy = jest.spyOn(reservationService, 'updateReservation').mockResolvedValue(updated)
    const rescheduleSpy = jest.spyOn(reservationService, 'rescheduleReservation').mockResolvedValue(rescheduled)
    const settingsSpy = jest.spyOn(settingsService, 'getReservationSettings')
    const next = jest.fn()

    const createReq: any = {
      params: { venueId: 'venue-1' },
      body: { guestName: 'Ana' },
      authContext: { userId: 'staff-1' },
    }
    const updateReq: any = {
      params: { venueId: 'venue-1', id: 'reservation-1' },
      body: { guestName: 'Bea' },
      authContext: { userId: 'staff-1' },
    }
    const rescheduleReq: any = {
      params: { venueId: 'venue-1', id: 'reservation-1' },
      body: {
        startsAt: '2026-08-22T15:00:00.000Z',
        endsAt: '2026-08-22T16:00:00.000Z',
        notificationChannel: 'email',
        customMessage: 'Nos vemos pronto',
      },
      authContext: { userId: 'staff-1' },
    }

    await dashboardController.createReservation(createReq, responseMock(), next)
    await dashboardController.updateReservation(updateReq, responseMock(), next)
    await dashboardController.rescheduleReservation(rescheduleReq, responseMock(), next)

    expect(next).not.toHaveBeenCalled()
    expect(settingsSpy).not.toHaveBeenCalled()
    expect(createSpy).toHaveBeenCalledWith('venue-1', createReq.body, { writeOrigin: 'DASHBOARD' }, 'staff-1')
    expect(updateSpy).toHaveBeenCalledWith('venue-1', 'reservation-1', updateReq.body, { writeOrigin: 'DASHBOARD' }, 'staff-1', {
      desdeLaApp: true,
      citaVista: { expectedStartsAt: undefined, expectedStaffId: undefined, expectedProductIds: undefined }, // no dijo qué vio: no se compara
    })
    expect(rescheduleSpy).toHaveBeenCalledWith(
      'venue-1',
      'reservation-1',
      {
        startsAt: '2026-08-22T15:00:00.000Z',
        endsAt: '2026-08-22T16:00:00.000Z',
        notificationChannel: 'email',
        customMessage: 'Nos vemos pronto',
      },
      { writeOrigin: 'DASHBOARD' },
      'staff-1',
    )
  })

  it('dashboard create maps base semantics and over-capacity consent only into trusted context', async () => {
    const created = { id: 'reservation-created', overCapacity: true } as any
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(created)
    const body = {
      startsAt,
      endsAt,
      duration: 60,
      productId: 'product-1',
      productIds: ['product-1'],
      windowSemantics: 'base',
      allowOverCapacity: true,
    }
    const req: any = { params: { venueId: 'venue-1' }, body, authContext: { userId: 'staff-1' } }
    const res = responseMock()
    const next = jest.fn()

    await dashboardController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(created)
    expect(createSpy).toHaveBeenCalledWith(
      'venue-1',
      expect.not.objectContaining({ windowSemantics: expect.anything(), allowOverCapacity: expect.anything() }),
      { writeOrigin: 'DASHBOARD', windowSemantics: 'base', allowOverCapacity: true },
      'staff-1',
    )
  })

  // hz:4088e050:D6
  it('reagendar pasa la duración elegida (D3) y, como instantes, el horario que veía la pantalla', async () => {
    const rescheduleSpy = jest.spyOn(reservationService, 'rescheduleReservation').mockResolvedValue({ id: 'rescheduled' } as any)
    const body = {
      startsAt: '2026-08-22T15:00:00.000Z',
      endsAt: '2026-08-22T16:00:00.000Z',
      duration: 60,
      expectedStartsAt: '2026-08-22T08:00:00-06:00',
      expectedEndsAt: '2026-08-22T15:00:00.000Z',
    }
    await dashboardController.rescheduleReservation(
      { params: { venueId: 'venue-1', id: 'reservation-1' }, body, authContext: { userId: 'staff-1' } } as any,
      responseMock(),
      jest.fn(),
    )
    expect(rescheduleSpy.mock.calls[0][2]).toMatchObject({
      duration: 60,
      expectedStartsAt: new Date('2026-08-22T14:00:00.000Z'),
      expectedEndsAt: new Date('2026-08-22T15:00:00.000Z'),
    })
  })

  it('dashboard update and generic reschedule strip over-capacity consent from data and map it into trusted context', async () => {
    const updateSpy = jest.spyOn(reservationService, 'updateReservation').mockResolvedValue({ id: 'updated' } as any)
    const rescheduleSpy = jest.spyOn(reservationService, 'rescheduleReservation').mockResolvedValue({ id: 'rescheduled' } as any)
    const next = jest.fn()

    await dashboardController.updateReservation(
      {
        params: { venueId: 'venue-1', id: 'reservation-1' },
        body: { guestName: 'Bea', allowOverCapacity: true },
        authContext: { userId: 'staff-1' },
      } as any,
      responseMock(),
      next,
    )
    await dashboardController.rescheduleReservation(
      {
        params: { venueId: 'venue-1', id: 'reservation-1' },
        body: {
          startsAt: '2026-08-22T15:00:00.000Z',
          endsAt: '2026-08-22T16:00:00.000Z',
          allowOverCapacity: true,
        },
        authContext: { userId: 'staff-1' },
      } as any,
      responseMock(),
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect(updateSpy).toHaveBeenCalledWith(
      'venue-1',
      'reservation-1',
      { guestName: 'Bea' },
      { writeOrigin: 'DASHBOARD', allowOverCapacity: true },
      'staff-1',
      { desdeLaApp: true, citaVista: { expectedStartsAt: undefined, expectedStaffId: undefined, expectedProductIds: undefined } },
    )
    expect(rescheduleSpy).toHaveBeenCalledWith(
      'venue-1',
      'reservation-1',
      {
        startsAt: '2026-08-22T15:00:00.000Z',
        endsAt: '2026-08-22T16:00:00.000Z',
        notificationChannel: undefined,
        customMessage: undefined,
      },
      { writeOrigin: 'DASHBOARD', allowOverCapacity: true },
      'staff-1',
    )
  })

  // nuevo — Codex F6: el enlace público del recordatorio no puede cambiar a un socio de pase a otra clase (su lugar en
  // TotalPass se quedaría en la vieja); la cambia él desde la app del agregador.
  it('public class reschedule of a pass member ⇒ 409 PASS_RESERVATION_NOT_RESCHEDULABLE and nothing changes', async () => {
    const classReservation = {
      id: 'reservation-1',
      venueId: 'venue-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: 'old-session',
    } as any
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(classReservation)
    prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock))
    // El cambio bloquea primero la clase nueva (y luego la reserva): la clase existe.
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'new-session', productId: 'class-product', status: 'SCHEDULED', capacity: 10 }])
    prismaMock.reservation.findFirst.mockResolvedValueOnce(classReservation)
    prismaMock.aggregatorBooking.findFirst.mockResolvedValueOnce({ provider: 'TOTALPASS' })
    const req: any = { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body: { classSessionId: 'new-session' } }
    const res = responseMock()
    const next = jest.fn()

    await publicController.rescheduleReservation(req, res, next)

    expect(res.json).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({
      statusCode: 409,
      code: 'PASS_RESERVATION_NOT_RESCHEDULABLE',
      message: 'Esta reserva llegó por TotalPass: el socio la cambia desde la app de TotalPass.',
    })
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })

  // hz:ea4f509b:D2 — cambiar de clase desde la liga es cancelar y reservar: la página recibe la liga NUEVA y se queda en ella.
  it('public class change answers with the NEW reservation and its new link', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      id: 'reservation-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: 'old-session',
      productIds: [],
      spotIds: [],
      abiertaConLigaDe: null,
      idDeLaLiga: 'reservation-1',
    } as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-1' }])
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'reservation-1' })
    const change = jest.spyOn(reservationService, 'rescheduleClassReservation').mockResolvedValue({
      id: 'reservation-2',
      confirmationCode: 'RES-2',
      cancelSecret: fijo('nuevo'),
      status: 'CONFIRMED',
      startsAt,
      endsAt,
      partySize: 1,
      spotIds: ['1-1'],
      previousReservationId: 'reservation-1',
    } as any)
    const req: any = {
      params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
      body: { classSessionId: 'new-session', expectedConfirmationCode: 'RES-1' },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.rescheduleReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'reservation-1', newClassSessionId: 'new-session', rescheduledBy: 'CUSTOMER' }),
    )
    expect(res.json).toHaveBeenCalledWith({
      confirmationCode: 'RES-2',
      cancelSecret: fijo('nuevo'),
      status: 'CONFIRMED',
      startsAt,
      endsAt,
      partySize: 1,
      spotIds: ['1-1'],
    })
  })

  // hz:ea4f509b:D2 (dirección del founder, 7-dic): el cambio se pide sobre la reserva que la página VIO. Con la liga vieja y la página de
  // antes del cambio (la respuesta se perdió), es la vieja: el servicio decide si es repetir (listo) o 409 con la de hoy.
  const vigenteConLigaVieja = {
    id: 'reservation-2',
    venueId: 'venue-1',
    confirmationCode: 'RES-2',
    cancelSecret: fijo('nuevo'),
    status: 'CONFIRMED',
    startsAt: new Date(Date.now() + 30 * 60_000), // ya dentro de la ventana: repetir no vuelve a pedirla
    endsAt,
    partySize: 1,
    spotIds: ['7'],
    classSessionId: 'new-session',
    abiertaConLigaDe: 'RES-1',
    idDeLaLiga: 'reservation-1',
  }

  it.each([
    ['con el código que vio (RES-1)', 'RES-1'],
    ['una página ya publicada (sin código): cuenta la de su liga', undefined],
  ])('public class change through the old link acts on the reservation the page saw — %s', async (_caso, codigo) => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(vigenteConLigaVieja as any)
    jest
      .spyOn(settingsService, 'getReservationSettings')
      .mockResolvedValue({ ...settings, cancellation: { ...settings.cancellation, allowCustomerReschedule: true, minHoursBeforeStart: 2 } })
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-1' }, { id: 'reservation-2' }])
    prismaMock.reservation.findFirst.mockResolvedValue({ id: 'reservation-1' })
    const change = jest
      .spyOn(reservationService, 'rescheduleClassReservation')
      .mockResolvedValue({ ...vigenteConLigaVieja, previousReservationId: 'reservation-1' } as any)
    const req: any = {
      params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
      body: { classSessionId: 'new-session', spotIds: ['7'], ...(codigo ? { expectedConfirmationCode: codigo } : {}) },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.rescheduleReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ reservationId: 'reservation-1', newSpotIds: ['7'] }))
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ confirmationCode: 'RES-2', cancelSecret: fijo('nuevo') }))
  })

  it('🔴 a code that is not of that link ⇒ 409 RESERVATION_CHANGED and nothing changes', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(vigenteConLigaVieja as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-1' }, { id: 'reservation-2' }])
    prismaMock.reservation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'reservation-2',
      confirmationCode: 'RES-2',
      status: 'CONFIRMED',
      startsAt,
      product: { name: 'Yoga' },
      venue: { timezone: 'UTC' },
    })
    const change = jest.spyOn(reservationService, 'rescheduleClassReservation')
    const next = jest.fn()

    await publicController.rescheduleReservation(
      {
        params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
        body: { classSessionId: 'x', expectedConfirmationCode: 'RES-OTRA' },
      } as any,
      responseMock(),
      next,
    )

    expect(change).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, code: 'RESERVATION_CHANGED', details: { confirmationCode: 'RES-2' } })
  })

  it('a reservation cancelled meanwhile goes to the service, which answers 409 «ahora está cancelada» (not the policy text)', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      id: 'reservation-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CANCELLED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: 'old-session',
      productIds: [],
      spotIds: [],
      abiertaConLigaDe: null,
      idDeLaLiga: 'reservation-1',
    } as any)
    const change = jest
      .spyOn(reservationService, 'rescheduleClassReservation')
      .mockRejectedValue(new ConflictError('La reserva cambió: ahora está cancelada.', 'RESERVATION_CHANGED'))
    const next = jest.fn()

    await publicController.rescheduleReservation(
      { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body: { classSessionId: 'new-session' } } as any,
      responseMock(),
      next,
    )

    expect(change).toHaveBeenCalledWith(expect.objectContaining({ reservationId: 'reservation-1' }))
    expect(next.mock.calls[0][0]).toMatchObject({ code: 'RESERVATION_CHANGED' })
  })

  it('a checked-in reservation still hits the status gate', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      id: 'reservation-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CHECKED_IN',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: 'old-session',
      productIds: [],
      spotIds: [],
      abiertaConLigaDe: null,
      idDeLaLiga: 'reservation-1',
    } as any)
    const change = jest.spyOn(reservationService, 'rescheduleClassReservation')
    const next = jest.fn()

    await publicController.rescheduleReservation(
      { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body: { classSessionId: 'new-session' } } as any,
      responseMock(),
      next,
    )

    expect(change).not.toHaveBeenCalled()
    expect(next.mock.calls[0][0]).toMatchObject({ message: 'Esta reservación ya no se puede cambiar.' })
  })

  // Codex r5 #6: el panel manda la hora de la clase que enseñó al elegirla; el SERVIDOR la compara bajo el candado de la clase.
  it('dashboard class change passes the class time the panel showed (expectedStartsAt)', async () => {
    const change = jest.spyOn(reservationService, 'rescheduleClassReservation').mockResolvedValue({ id: 'reservation-2' } as any)
    const next = jest.fn()

    await dashboardController.rescheduleClassReservation(
      {
        params: { venueId: 'venue-1', id: 'reservation-1' },
        body: { classSessionId: 'new-session', spotIds: ['1-1'], expectedStartsAt: startsAt.toISOString() },
        authContext: { userId: 'staff-1' },
      } as any,
      responseMock(),
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect(change).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: 'reservation-1',
        newSpotIds: ['1-1'],
        rescheduledBy: 'staff-1',
        startsAtEsperado: startsAt,
      }),
    )
  })

  // Codex r5 #6: la página manda la hora de la clase que enseñó; el SERVIDOR la compara bajo el candado de la clase.
  it('public class change passes the class time the page showed (expectedStartsAt)', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      id: 'reservation-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: 'old-session',
      productIds: [],
      spotIds: [],
      abiertaConLigaDe: null,
      idDeLaLiga: 'reservation-1',
    } as any)
    const change = jest.spyOn(reservationService, 'rescheduleClassReservation').mockResolvedValue({ id: 'reservation-2' } as any)
    const next = jest.fn()

    await publicController.rescheduleReservation(
      {
        params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
        body: { classSessionId: 'new-session', expectedStartsAt: startsAt.toISOString(), changeKey: 'llave-del-cambio-1' },
      } as any,
      responseMock(),
      next,
    )

    expect(next).not.toHaveBeenCalled()
    // hz:ea4f509b:D2 (dirección B): la llave del cambio llega al servicio.
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ startsAtEsperado: startsAt, llaveDelCambio: 'llave-del-cambio-1' }))
  })

  // Codex r6 #5: RECEPCIÓN cambió la reserva mientras el SERVIDOR leía la política del negocio. El plazo de la clase de antes no es el
  // aviso correcto: 409 con la de hoy, para que la página relea.
  describe('una regla del negocio rechaza lo que se leyó, pero la reserva ya cambió', () => {
    const casiYa = {
      id: 'reservation-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 30 * 60_000),
      classSessionId: 'old-session',
      productIds: [],
      spotIds: [],
      guestEmail: null,
      abiertaConLigaDe: null,
      idDeLaLiga: 'reservation-1',
      venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
    }
    const conPlazo = { ...settings, cancellation: { ...settings.cancellation, allowCustomerCancel: true, minHoursBeforeStart: 2 } }
    const vigente = {
      id: 'reservation-2',
      confirmationCode: 'RES-2',
      status: 'CONFIRMED',
      startsAt,
      product: { name: 'Yoga' },
      venue: { timezone: 'UTC' },
    }
    const preparar = (relectura: Record<string, unknown> | null) => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(casiYa as any)
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(conPlazo)
      prismaMock.reservation.findFirst.mockResolvedValueOnce(relectura).mockResolvedValueOnce(vigente)
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-1' }, { id: 'reservation-2' }])
    }
    const llamar = async (accion: 'cancelReservation' | 'rescheduleReservation') => {
      const next = jest.fn()
      const res = responseMock()
      await publicController[accion](
        { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body: { classSessionId: 'new-session' } } as any,
        res,
        next,
      )
      return { res, next }
    }

    it.each(['cancelReservation', 'rescheduleReservation'] as const)(
      '🔴 %s: ya la cambiaron de clase → 409 con la de hoy',
      async accion => {
        preparar({ status: 'CANCELLED', changedToReservationId: 'reservation-2' })
        const cancelar = jest.spyOn(reservationService, 'cancelReservation')
        const cambiar = jest.spyOn(reservationService, 'rescheduleClassReservation')

        const { res, next } = await llamar(accion)

        expect(res.json).not.toHaveBeenCalled()
        expect(cancelar).not.toHaveBeenCalled()
        expect(cambiar).not.toHaveBeenCalled()
        expect(next.mock.calls[0][0]).toMatchObject({
          statusCode: 409,
          code: 'RESERVATION_CHANGED',
          details: { confirmationCode: 'RES-2' },
        })
      },
    )

    // Codex r11 #6: el reenvío de la página (misma llave) llegó junto con su primer envío y el plazo venció entre los dos. La regla no
    // puede contestar antes que la llave: decide el servicio, que reconoce el mismo cambio (misma llave y huella) y contesta «listo».
    it('🔴 rescheduleReservation: ya la cambiaron y la página manda su llave → decide el servicio (el mismo cambio es «listo»)', async () => {
      preparar({ status: 'CANCELLED', changedToReservationId: 'reservation-2' })
      const cambiar = jest
        .spyOn(reservationService, 'rescheduleClassReservation')
        .mockResolvedValue({ ...vigente, cancelSecret: fijo('nuevo'), endsAt, partySize: 1, spotIds: [] } as any)
      const next = jest.fn()
      const res = responseMock()

      await publicController.rescheduleReservation(
        {
          params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
          body: { classSessionId: 'new-session', changeKey: 'llave-1' },
        } as any,
        res,
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(cambiar).toHaveBeenCalledWith(expect.objectContaining({ reservationId: 'reservation-1', llaveDelCambio: 'llave-1' }))
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ confirmationCode: 'RES-2' }))
    })

    it.each([
      ['cancelReservation', 'No se puede cancelar con menos de 2 horas de anticipación. Contacta al negocio directamente.'],
      ['rescheduleReservation', 'No puedes cambiar el horario con menos de 2 horas de anticipación.'],
    ] as const)('%s: no cambió nada → el rechazo de siempre', async (accion, mensaje) => {
      preparar({ status: 'CONFIRMED', changedToReservationId: null })

      const { next } = await llamar(accion)

      expect(next.mock.calls[0][0]).toMatchObject({ message: mensaje })
    })

    // Codex r7 (C): sólo un cambio a OTRA reserva vuelve 409 el rechazo; otro cambio de estado deja el rechazo real.
    it.each([
      ['cancelReservation', 'No se puede cancelar con menos de 2 horas de anticipación. Contacta al negocio directamente.'],
      ['rescheduleReservation', 'No puedes cambiar el horario con menos de 2 horas de anticipación.'],
    ] as const)('🔴 %s: recepción sólo marcó la llegada → el rechazo real, no 409', async (accion, mensaje) => {
      preparar({ status: 'CHECKED_IN', changedToReservationId: null })

      const { next } = await llamar(accion)

      expect(next.mock.calls[0][0]).toMatchObject({ message: mensaje })
    })

    it('🔴 cancelReservation: ya la cancelaron (el negocio, u otra pestaña) → «Cancelada» con lo que quedó, sin el rechazo del plazo', async () => {
      preparar({ status: 'CANCELLED', changedToReservationId: null })
      const cancelar = jest.spyOn(reservationService, 'cancelReservation').mockResolvedValue({
        ...casiYa,
        status: 'CANCELLED',
        cancelledAt: new Date(),
        depositStatus: 'PAID',
        refundStatus: 'PENDING',
        yaEstabaCancelada: true,
      } as any)

      const { res, next } = await llamar('cancelReservation')

      expect(next).not.toHaveBeenCalled()
      expect(cancelar).toHaveBeenCalledTimes(1)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', refundStatus: 'PENDING' }))
    })
  })

  describe('cancelar desde la liga (hz:ea4f509b:D2: la reserva que la página vio)', () => {
    const viva = {
      id: 'reservation-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: 'old-session',
      guestEmail: null,
      abiertaConLigaDe: null,
      idDeLaLiga: 'reservation-1',
      venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
    }
    const cancelar = async (reserva: Record<string, unknown>, body: Record<string, unknown> = {}) => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(reserva as any)
      jest
        .spyOn(settingsService, 'getReservationSettings')
        .mockResolvedValue({ ...settings, cancellation: { ...settings.cancellation, allowCustomerCancel: true } })
      const res = responseMock()
      const next = jest.fn()
      await publicController.cancelReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body } as any, res, next)
      return { res, next }
    }

    it('🔴 Codex r4 #1: la página de antes de un cambio (liga vieja, sin código) → 409 con la de hoy y no cancela la nueva', async () => {
      const cancel = jest.spyOn(reservationService, 'cancelReservation')
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-0' }, { id: 'reservation-1' }])
      prismaMock.reservation.findFirst.mockResolvedValue({
        id: 'reservation-1',
        confirmationCode: 'RES-1',
        status: 'CONFIRMED',
        startsAt,
        product: { name: 'Yoga' },
        venue: { timezone: 'UTC' },
      })

      const { res, next } = await cancelar({ ...viva, abiertaConLigaDe: 'RES-0', idDeLaLiga: 'reservation-0' })

      expect(cancel).not.toHaveBeenCalled()
      expect(res.json).not.toHaveBeenCalled()
      expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, code: 'RESERVATION_CHANGED', details: { confirmationCode: 'RES-1' } })
    })

    it('con el código de la de hoy, cancela la de hoy', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-0' }, { id: 'reservation-1' }])
      prismaMock.reservation.findFirst.mockResolvedValue({ id: 'reservation-1' })
      const cancel = jest
        .spyOn(reservationService, 'cancelReservation')
        .mockResolvedValue({ confirmationCode: 'RES-1', status: 'CANCELLED', cancelledAt: new Date(), depositStatus: null } as any)

      const { res, next } = await cancelar(
        { ...viva, abiertaConLigaDe: 'RES-0', idDeLaLiga: 'reservation-0' },
        { expectedConfirmationCode: 'RES-1' },
      )

      expect(next).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledWith('venue-1', 'reservation-1', 'CUSTOMER', undefined, { decididaEn: expect.any(Date) })
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ confirmationCode: 'RES-1', status: 'CANCELLED' }))
    })

    // Codex r6 #3: «ya cancelada» pasa por el servicio, que no vuelve a cancelar pero termina la devolución del depósito que haya quedado
    // pedida (se perdió el acuse antes de llegar a Stripe).
    it('repetir la cancelación tras perder la respuesta: «cancelada» por el servicio, sin otro correo', async () => {
      const cancelledAt = new Date('2026-12-07T10:00:00Z')
      const cancel = jest.spyOn(reservationService, 'cancelReservation').mockResolvedValue({
        confirmationCode: 'RES-1',
        status: 'CANCELLED',
        cancelledAt,
        depositStatus: 'PAID',
        creditsRefunded: 0,
        yaEstabaCancelada: true,
      } as any)
      const correo = jest.spyOn(emailService, 'sendReservationCancelledEmail')

      const { res, next } = await cancelar({ ...viva, status: 'CANCELLED', cancelledAt, guestEmail: 'clienta@example.com' })

      expect(next).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledWith('venue-1', 'reservation-1', 'CUSTOMER', undefined, { decididaEn: expect.any(Date) })
      expect(correo).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ confirmationCode: 'RES-1', status: 'CANCELLED', cancelledAt }))
    })

    it('🔴 Codex r5 #1: la que vio se canceló porque la CAMBIARON (carrera con recepción) → 409 con la vigente, nunca «cancelada»', async () => {
      const cancel = jest.spyOn(reservationService, 'cancelReservation')
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-1' }, { id: 'reservation-2' }])
      prismaMock.reservation.findFirst.mockResolvedValue({
        id: 'reservation-2',
        confirmationCode: 'RES-2',
        status: 'CONFIRMED',
        startsAt,
        product: { name: 'Yoga' },
        venue: { timezone: 'UTC' },
      })

      const { res, next } = await cancelar({
        ...viva,
        status: 'CANCELLED',
        cancelledAt: new Date(),
        changedToReservationId: 'reservation-2',
      })

      expect(cancel).not.toHaveBeenCalled()
      expect(res.json).not.toHaveBeenCalled()
      expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 409, code: 'RESERVATION_CHANGED', details: { confirmationCode: 'RES-2' } })
    })
    // Codex r5 #4: el servicio ya contesta «listo» si la cancela otro a la vez; la página no manda un segundo correo.
    it('🔴 el servicio dice que ya estaba cancelada → «Cancelada» sin otro correo', async () => {
      const correo = jest.spyOn(emailService, 'sendReservationCancelledEmail')
      jest.spyOn(reservationService, 'cancelReservation').mockResolvedValue({
        confirmationCode: 'RES-1',
        status: 'CANCELLED',
        cancelledAt: new Date(),
        depositStatus: null,
        creditsRefunded: 0,
        yaEstabaCancelada: true,
      } as any)

      const { res, next } = await cancelar({ ...viva, guestEmail: 'clienta@example.com', guestName: 'Clienta' })

      expect(next).not.toHaveBeenCalled()
      expect(correo).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ confirmationCode: 'RES-1', status: 'CANCELLED', creditsRefunded: 0 }))
    })

    // Integración con hz:cf6cbc51:D1: si cancelar falla y al releer la reserva ya no es la que se intentó cancelar (RECEPCIÓN la cambió
    // de clase en ese momento), no es «Cancelada»: 409 con la vigente. La CLIENTA no debe creer que canceló cuando la nueva sigue activa.
    describe('cancelar falla porque RECEPCIÓN la cambió en ese momento', () => {
      const vigente = {
        id: 'reservation-2',
        confirmationCode: 'RES-2',
        status: 'CONFIRMED',
        startsAt,
        product: { name: 'Yoga' },
        venue: { timezone: 'UTC' },
      }
      const correr = async (relectura: Record<string, unknown>) => {
        jest
          .spyOn(reservationService, 'getReservationByCancelSecret')
          .mockResolvedValueOnce(viva as any)
          .mockResolvedValueOnce(relectura as any)
        jest
          .spyOn(settingsService, 'getReservationSettings')
          .mockResolvedValue({ ...settings, cancellation: { ...settings.cancellation, allowCustomerCancel: true } })
        jest
          .spyOn(reservationService, 'cancelReservation')
          .mockRejectedValue(new Error('La reservación ya fue modificada por otro proceso. Recarga e intenta de nuevo.'))
        prismaMock.$queryRaw.mockResolvedValue([{ id: 'reservation-1' }, { id: 'reservation-2' }])
        prismaMock.reservation.findFirst.mockResolvedValue(vigente)
        const res = responseMock()
        const next = jest.fn()
        await publicController.cancelReservation(
          { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body: {} } as any,
          res,
          next,
        )
        return { res, next }
      }

      it('🔴 la relectura cae en la de la liga ya CANCELADA por el cambio → 409 con la vigente, nunca «Cancelada»', async () => {
        const { res, next } = await correr({
          ...viva,
          status: 'CANCELLED',
          cancelledAt: new Date(),
          changedToReservationId: 'reservation-2',
        })

        expect(res.json).not.toHaveBeenCalled()
        expect(next.mock.calls[0][0]).toMatchObject({
          statusCode: 409,
          code: 'RESERVATION_CHANGED',
          details: { confirmationCode: 'RES-2' },
        })
      })

      it('🔴 la relectura ya es la nueva (otra reserva) → 409 con la vigente, no «ya fue modificada… Recarga»', async () => {
        const { res, next } = await correr({ ...vigente, venueId: 'venue-1', idDeLaLiga: 'reservation-1', abiertaConLigaDe: 'RES-1' })

        expect(res.json).not.toHaveBeenCalled()
        expect(next.mock.calls[0][0]).toMatchObject({
          statusCode: 409,
          code: 'RESERVATION_CHANGED',
          details: { confirmationCode: 'RES-2' },
        })
      })
    })
  })

  // hz:ea4f509b:D2 — la liga vieja abre la vigente y dice de cuál vino (la página avisa «Tu reserva se cambió…»).
  it('public detail opened with the old link is the current reservation and says which link it came from (changedFrom)', async () => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      id: 'reservation-3',
      venueId: 'venue-1',
      confirmationCode: 'RES-3',
      status: 'CONFIRMED',
      startsAt,
      endsAt,
      duration: 60,
      partySize: 1,
      guestName: 'Clienta',
      productIds: [],
      productId: null,
      classSessionId: null,
      abiertaConLigaDe: 'RES-1',
      venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
    } as any)
    prismaMock.creditTransaction.findMany.mockResolvedValue([])
    prismaMock.reservationModifier.findMany.mockResolvedValue([])
    const res = responseMock()
    const next = jest.fn()

    await publicController.getReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') } } as any, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ confirmationCode: 'RES-3', status: 'CONFIRMED', changedFrom: { confirmationCode: 'RES-1' } }),
    )
  })

  it('public appointment reschedule declares PUBLIC origin', async () => {
    const reservation = {
      id: 'reservation-1',
      venueId: 'venue-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      classSessionId: null,
    } as any
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(reservation)
    const rescheduleSpy = jest.spyOn(reservationService, 'rescheduleAppointmentReservation').mockResolvedValue({
      confirmationCode: 'RES-1',
      status: 'CONFIRMED',
      startsAt,
      endsAt,
    } as any)
    const req: any = {
      params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
      body: { startsAt: startsAt.toISOString(), holdId: 'hold-1' },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.rescheduleReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(rescheduleSpy).toHaveBeenCalledWith({
      venueId: 'venue-1',
      reservationId: 'reservation-1',
      newStartsAt: startsAt,
      holdId: 'hold-1',
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })
  })

  // hz:dfe25992:D31: aquí se lee la reserva sin candado y puede traer la hora de antes: con apartado decide el servicio, que sabe si es la misma
  // confirmación repetida. Sin apartado no hay quien lo revise después.
  it.each([
    ['con apartado decide el servicio', 'hold-1'],
    ['sin apartado se rechaza aquí', undefined],
  ])('su cita ya está a menos del plazo: %s', async (_caso, holdId) => {
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
      id: 'reservation-1',
      venueId: 'venue-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 30 * 60_000),
      productIds: [],
      classSessionId: null,
    } as any)
    jest
      .spyOn(settingsService, 'getReservationSettings')
      .mockResolvedValue({ ...settings, cancellation: { ...settings.cancellation, allowCustomerReschedule: true, minHoursBeforeStart: 2 } })
    const mover = jest.spyOn(reservationService, 'rescheduleAppointmentReservation').mockResolvedValue({ confirmationCode: 'RES-1' } as any)
    const next = jest.fn()

    await publicController.rescheduleReservation(
      { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, body: { startsAt: startsAt.toISOString(), holdId } } as any,
      responseMock(),
      next,
    )

    expect(mover).toHaveBeenCalledTimes(holdId ? 1 : 0)
    expect(next.mock.calls).toEqual(
      holdId ? [] : [[expect.objectContaining({ message: 'No puedes cambiar el horario con menos de 2 horas de anticipación.' })]],
    )
  })

  it('delegates startsAt-only reschedule holds to the neutral transaction without an availability scan', async () => {
    const reservation = {
      id: 'reservation-1',
      venueId: 'venue-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      duration: 75,
      productId: 'product-1',
      productIds: ['product-1', 'product-2'],
      assignedStaffId: 'staff-1',
      partySize: 2,
      classSessionId: null,
    } as any
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(reservation)
    const mint = jest.spyOn(appointmentSlotHoldService, 'mintRescheduleAppointmentHold').mockResolvedValue({
      id: 'hold-reschedule',
      expiresAt: new Date('2026-08-21T15:10:00.000Z'),
      staffId: 'staff-1',
    })
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots')
    const req: any = {
      params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
      body: { startsAt: startsAt.toISOString() },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createRescheduleHold(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(availability).not.toHaveBeenCalled()
    expect(mint).toHaveBeenCalledWith({
      venueId: 'venue-1',
      reservationId: 'reservation-1',
      requestedStartsAt: startsAt,
      requestedEndsAt: undefined,
    })
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith({
      holdId: 'hold-reschedule',
      expiresAt: new Date('2026-08-21T15:10:00.000Z'),
      ttlSeconds: 600,
      staffId: 'staff-1',
    })
  })

  it('forwards optional legacy reschedule endsAt but performs no authoritative pre-transaction slot scan', async () => {
    const reservation = {
      id: 'reservation-1',
      venueId: 'venue-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      productIds: [],
      classSessionId: null,
    } as any
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(reservation)
    const mint = jest.spyOn(appointmentSlotHoldService, 'mintRescheduleAppointmentHold').mockResolvedValue({
      id: 'hold-reschedule',
      expiresAt: new Date('2026-08-21T15:10:00.000Z'),
      staffId: null,
    })
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots')
    const req: any = {
      params: { venueSlug: 'venue', cancelSecret: fijo('secret') },
      body: { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createRescheduleHold(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(availability).not.toHaveBeenCalled()
    expect(mint).toHaveBeenCalledWith({
      venueId: 'venue-1',
      reservationId: 'reservation-1',
      requestedStartsAt: startsAt,
      requestedEndsAt: endsAt,
    })
    expect(res.json).toHaveBeenCalledWith(expect.not.objectContaining({ staffId: expect.anything() }))
  })

  it('public ordinary no-deposit preflight passes the exact persisted deposits snapshot', async () => {
    const deposits = {
      enabled: false,
      mode: 'none',
      fixedAmount: null,
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    } as const
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      deposits,
      payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    } as any)
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue({
      id: 'reservation-1',
      confirmationCode: 'RES-1',
      cancelSecret: fijo('secret'),
      startsAt,
      endsAt,
      status: 'CONFIRMED',
      depositAmount: null,
      guestEmail: null,
      guestPhone: null,
      productId: null,
    } as any)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1 },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(createSpy).toHaveBeenCalledWith('venue-1', expect.objectContaining({ channel: 'WEB' }), {
      writeOrigin: 'PUBLIC',
      paymentPolicyOverride: { deposits },
    })
  })

  it('does not collapse staff-aware null pacing to one in the public no-hold fast guard', async () => {
    const deposits = {
      enabled: false,
      mode: 'none',
      fixedAmount: null,
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    } as const
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      scheduling: { ...settings.scheduling, capacityMode: 'per_staff', pacingMaxPerSlot: null },
      deposits,
      payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    } as any)
    prismaMock.product.findFirst.mockResolvedValue({
      type: 'APPOINTMENTS_SERVICE',
      price: new Prisma.Decimal(0),
      upfrontPolicy: 'at_venue',
    } as any)
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'product-1', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(0), upfrontPolicy: 'at_venue' },
    ] as any)
    const occupancy = jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 10, holds: 10 })
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue({
      id: 'reservation-1',
      confirmationCode: 'RES-1',
      cancelSecret: fijo('secret'),
      startsAt,
      endsAt,
      status: 'CONFIRMED',
      depositAmount: null,
      guestEmail: null,
      guestPhone: null,
      productId: 'product-1',
    } as any)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'product-1' },
    }
    const next = jest.fn()

    await publicController.createReservation(req, responseMock(), next)

    expect(next).not.toHaveBeenCalled()
    expect(occupancy).not.toHaveBeenCalled()
    expect(createSpy).toHaveBeenCalledWith(
      'venue-1',
      expect.objectContaining({ channel: 'WEB', productId: 'product-1', productIds: undefined }),
      expect.any(Object),
    )
  })

  it('rejects public staff selection with Spanish 400 before the legacy occupancy fast-fail when the picker is off', async () => {
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      scheduling: { ...settings.scheduling, capacityMode: 'pacing', pacingMaxPerSlot: 1 },
      publicBooking: { ...settings.publicBooking, showStaffPicker: false },
    } as any)
    const occupancy = jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 1, holds: 0 })
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue({
      id: 'reservation-should-not-exist',
      confirmationCode: 'RES-NO',
      cancelSecret: fijo('secret'),
      startsAt,
      endsAt,
      status: 'CONFIRMED',
      depositAmount: null,
      guestEmail: null,
      guestPhone: null,
      productId: 'product-1',
    } as any)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 1,
        productId: 'product-1',
        staffId: 'staff-forbidden',
      },
    }
    const next = jest.fn()

    await publicController.createReservation(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'La selección de profesionista no está habilitada para este negocio' }),
    )
    expect(occupancy).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('preserves the legacy require-account 401 before the picker-off staff rejection', async () => {
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      publicBooking: { ...settings.publicBooking, requireAccount: true, showStaffPicker: false },
    } as any)
    const occupancy = jest.spyOn(availabilityService, 'countAppointmentOccupancy')
    const createSpy = jest.spyOn(reservationService, 'createReservation')
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 1,
        productId: 'product-1',
        staffId: 'staff-forbidden',
      },
    }
    const next = jest.fn()

    await publicController.createReservation(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 401, message: 'Este negocio requiere iniciar sesión para reservar.' }),
    )
    expect(occupancy).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it.each(['missing', 'expired', 'foreign'])(
    'rejects an unavailable (%s) public hold through the scoped live lookup before core create',
    async label => {
      const holdId = `hold-${label}`
      prismaMock.slotHold.findFirst.mockResolvedValue(null)
      const createSpy = jest.spyOn(reservationService, 'createReservation')
      const req: any = {
        params: { venueSlug: 'venue' },
        headers: {},
        body: { startsAt, endsAt, duration: 60, partySize: 1, holdId },
      }
      const next = jest.fn()

      await publicController.createReservation(req, responseMock(), next)

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }))
      expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
        where: {
          id: holdId,
          venueId: 'venue-1',
          expiresAt: { gt: expect.any(Date) },
          NOT: { reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } } },
        },
        select: { id: true, startsAt: true, endsAt: true },
      })
      expect(createSpy).not.toHaveBeenCalled()
    },
  )

  it('rejects a public hold with a mismatched window before core create', async () => {
    prismaMock.slotHold.findFirst.mockResolvedValue({
      id: 'hold-mismatch',
      startsAt: new Date(startsAt.getTime() + 60_000),
      endsAt,
    } as any)
    const createSpy = jest.spyOn(reservationService, 'createReservation')
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1, holdId: 'hold-mismatch' },
    }
    const next = jest.fn()

    await publicController.createReservation(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400, message: 'La reserva temporal no corresponde al horario seleccionado' }),
    )
    expect(createSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['conflicting scalar/list', { productId: 'product-b', productIds: 'product-a,product-b' }],
    ['explicit empty list plus scalar', { productId: 'product-a', productIds: [] }],
    ['explicit empty CSV plus scalar', { productId: 'product-a', productIds: ' , ' }],
    ['more than twenty canonical products', { productIds: Array.from({ length: 21 }, (_, index) => `product-${index}`) }],
  ])('rejects public create product identity (%s) before catalog or core work', async (_label, products) => {
    const createSpy = jest.spyOn(reservationService, 'createReservation')
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1, ...products },
    }
    const next = jest.fn()

    await publicController.createReservation(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/coincidir|20/i) }))
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('lets a picker-off candidate token reach the core and leaves normal hold consumption to its transaction', async () => {
    const deposits = {
      enabled: false,
      mode: 'none',
      fixedAmount: null,
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    } as const
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      publicBooking: { ...settings.publicBooking, showStaffPicker: false },
      deposits,
      payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    } as any)
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'product-2', type: 'APPOINTMENTS_SERVICE', duration: 30, durationMinutes: null },
      { id: 'product-1', type: 'APPOINTMENTS_SERVICE', duration: 30, durationMinutes: null },
    ] as any)
    prismaMock.product.findFirst.mockResolvedValue({
      type: 'APPOINTMENTS_SERVICE',
      price: new Prisma.Decimal(0),
      upfrontPolicy: 'at_venue',
    } as any)
    prismaMock.slotHold.findFirst.mockResolvedValue({
      id: 'hold-validated',
      expiresAt: new Date('2099-08-21T15:10:00.000Z'),
    } as any)
    const occupancySpy = jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 99, holds: 99 })
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue({
      id: 'reservation-1',
      confirmationCode: 'RES-1',
      cancelSecret: fijo('secret'),
      startsAt,
      endsAt,
      status: 'CONFIRMED',
      depositAmount: null,
      guestEmail: null,
      guestPhone: null,
      productId: 'product-1',
    } as any)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 1,
        productId: 'product-1',
        productIds: [' product-1, product-2 ', '', 'product-1'],
        windowSemantics: 'base',
        holdId: 'hold-untrusted',
        staffId: 'staff-public',
        validatedHoldId: 'forged-context-id',
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(createSpy).toHaveBeenCalledWith(
      'venue-1',
      expect.objectContaining({
        channel: 'WEB',
        productId: 'product-1',
        productIds: ['product-1', 'product-2'],
        assignedStaffId: 'staff-public',
      }),
      {
        writeOrigin: 'PUBLIC',
        paymentPolicyOverride: { deposits },
        cobroAceptado: expect.objectContaining({ v: 1 }),
        windowSemantics: 'base',
        appointmentHoldId: 'hold-validated',
        // hz:a71fa74a:D7: el número que mandó la página sólo identifica el envío repetido; el apartado que vale es el validado.
        numeroDeApartado: 'hold-untrusted',
      },
    )
    expect(occupancySpy).not.toHaveBeenCalled()
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  // hz:ea4f509b:D7 (A4): el apartado de una cita por pagar es de ella; soltarlo desde la página no lo borra.
  it('soltar un apartado no borra el de una cita por pagar', async () => {
    const res = responseMock()
    res.end = jest.fn()
    const next = jest.fn()
    // Se decide bajo el candado del apartado, en una transacción (Task 6).
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))

    await publicController.cancelHold({ params: { venueSlug: 'venue', holdId: 'hold-1' } } as any, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
      where: { id: 'hold-1', venueId: 'venue-1', NOT: { reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } } } },
    })
    expect(res.status).toHaveBeenCalledWith(204)
  })

  it('preserves legacy class hold validation and post-commit cleanup', async () => {
    const classSession = {
      id: 'class-session-1',
      productId: 'class-product',
      startsAt,
      endsAt,
      duration: 60,
      capacity: 10,
      status: 'SCHEDULED',
    }
    prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'class-hold', startsAt, endsAt } as any)
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.$queryRaw.mockResolvedValueOnce([classSession] as any).mockResolvedValueOnce([{ total: 0n }] as any)
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
    prismaMock.product.findFirst.mockResolvedValue({
      type: 'CLASS',
      active: true,
      layoutConfig: null,
      requireCreditForBooking: false,
      price: new Prisma.Decimal(0),
      upfrontPolicy: 'at_venue',
      name: 'Clase',
    } as any)
    prismaMock.reservation.findUnique.mockResolvedValue(null)
    prismaMock.reservation.create.mockResolvedValue({
      id: 'class-reservation-1',
      confirmationCode: 'CLASS-1',
      cancelSecret: fijo('class-secret'),
      productId: 'class-product',
      startsAt,
      endsAt,
      status: 'CONFIRMED',
      guestName: 'Ana',
      guestEmail: null,
      guestPhone: null,
    } as any)
    prismaMock.classSession.findUnique.mockResolvedValue(null)
    jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(null)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 1,
        productId: 'class-product',
        classSessionId: 'class-session-1',
        holdId: 'class-hold',
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
      where: {
        id: 'class-hold',
        venueId: 'venue-1',
        expiresAt: { gt: expect.any(Date) },
        NOT: { reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } } },
      },
      select: { id: true, startsAt: true, endsAt: true },
    })
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
      where: { id: 'class-hold', venueId: 'venue-1', NOT: { reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } } } },
    })
    expect(prismaMock.reservation.create.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0],
    )
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('keeps a public booking confirmed when transactional deposits become required after a no-deposit rail preflight', async () => {
    const evaluatedDeposits = {
      enabled: false,
      mode: 'none',
      fixedAmount: null,
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    } as const
    const transactionalDeposits = {
      enabled: true,
      mode: 'deposit',
      fixedAmount: 90,
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    } as const
    const settingsSpy = jest
      .spyOn(settingsService, 'getReservationSettings')
      .mockResolvedValueOnce({
        ...settings,
        deposits: evaluatedDeposits,
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as any)
      .mockResolvedValueOnce({
        ...settings,
        deposits: transactionalDeposits,
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as any)
    const stripeSpy = jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(null)
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
    prismaMock.reservation.findUnique.mockResolvedValue(null)
    // Otro giro: estas pruebas no son de la mesa en línea (hz:dfe25992:D22), que tiene las suyas.
    prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ type: 'OTHER', timezone: 'UTC' } as any)
    prismaMock.reservationSettings.findUnique.mockResolvedValue(null)
    prismaMock.reservation.create.mockImplementation(async ({ data }: any) => ({
      ...data,
      id: 'reservation-1',
      confirmationCode: data.confirmationCode,
      cancelSecret: fijo('secret'),
      classSessionId: null,
      productIds: [],
      spotIds: [],
      creditRedeemed: false,
      creditsUsed: 0,
      customer: null,
      table: null,
      product: null,
      assignedStaff: null,
    }))
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1 },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(settingsSpy).toHaveBeenNthCalledWith(1, 'venue-1')
    expect(settingsSpy).toHaveBeenNthCalledWith(2, 'venue-1', prismaMock)
    expect(stripeSpy).not.toHaveBeenCalled()
    expect(prismaMock.reservation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'CONFIRMED', depositAmount: null, depositStatus: null }),
      }),
    )
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'CONFIRMED', depositRequired: false, depositAmount: null, checkoutUrl: null }),
    )
  })

  it('public no-Stripe fallback passes only a deposits suppression override and preserves pay-at-venue stamping', async () => {
    const configured = {
      ...settings,
      deposits: {
        enabled: true,
        mode: 'deposit',
        fixedAmount: 80,
        percentageOfTotal: null,
        requiredForPartySizeGte: null,
        paymentWindowHrs: 24,
      },
      payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    } as any
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(configured)
    jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(null)
    jest.spyOn(reservationService, 'calculateDepositAmount').mockReturnValue({ required: true, amount: new Prisma.Decimal(80) })
    const created = {
      id: 'reservation-1',
      confirmationCode: 'RES-1',
      cancelSecret: fijo('secret'),
      startsAt,
      endsAt,
      status: 'CONFIRMED',
      specialRequests: null,
      depositAmount: null,
      guestEmail: null,
      guestPhone: null,
      productId: null,
    } as any
    const stamped = { ...created, depositAmount: new Prisma.Decimal(80), internalNotes: '[PAY-AT-VENUE]' }
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(created)
    prismaMock.reservation.update.mockResolvedValue(stamped as any)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 1,
        paymentPolicyOverride: { deposits: { enabled: true, fixedAmount: 1 } },
        scheduling: { autoConfirm: false },
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(createSpy).toHaveBeenCalledWith('venue-1', expect.objectContaining({ channel: 'WEB' }), {
      writeOrigin: 'PUBLIC',
      paymentPolicyOverride: {
        deposits: expect.objectContaining({ enabled: false, mode: 'none' }),
      },
    })
    expect(prismaMock.reservation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'reservation-1', depositRequestedAt: null },
        data: expect.objectContaining({
          depositAmount: new Prisma.Decimal(80),
          // hz:cf6cbc51:D7 — la nota es del negocio: va a las notas internas, nunca a las peticiones de la clienta.
          internalNotes: expect.stringContaining('[PAY-AT-VENUE]'),
        }),
      }),
    )
    expect(prismaMock.reservation.update.mock.calls[0][0].data).not.toHaveProperty('specialRequests')
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'CONFIRMED', depositAmount: new Prisma.Decimal(80), owesAtVenue: true }),
    )
  })

  it('public required-upfront Stripe flow passes the synthesized prepaid deposit as trusted context', async () => {
    const configured = {
      ...settings,
      deposits: {
        enabled: false,
        mode: 'none',
        fixedAmount: null,
        percentageOfTotal: null,
        requiredForPartySizeGte: null,
        paymentWindowHrs: 24,
      },
      payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    } as any
    const stripeMerchant = { id: 'merchant-1', platformFeeBps: 500 } as any
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(configured)
    jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(stripeMerchant)
    jest.spyOn(reservationService, 'calculateDepositAmount').mockReturnValue({ required: true, amount: new Prisma.Decimal(240) })
    prismaMock.product.findFirst.mockResolvedValueOnce({ type: 'SERVICE' } as any).mockResolvedValueOnce({ type: 'SERVICE' } as any)
    // hz:cf6cbc51:D1: el prepago lee TODOS los servicios de la cita (aquí uno).
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'product-1', type: 'SERVICE', price: new Prisma.Decimal(120), upfrontPolicy: 'required' },
    ] as any)
    const created = {
      id: 'reservation-1',
      confirmationCode: 'RES-1',
      cancelSecret: fijo('secret'),
      startsAt,
      endsAt,
      status: 'PENDING',
      depositAmount: null,
      guestEmail: null,
      guestPhone: null,
      productId: 'product-1',
    } as any
    const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(created)
    const req: any = {
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 2,
        productId: 'product-1',
        paymentPolicyOverride: { deposits: { fixedAmount: 1 } },
        scheduling: { autoConfirm: false },
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createReservation(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(createSpy).toHaveBeenCalledWith('venue-1', expect.objectContaining({ channel: 'WEB', productId: 'product-1' }), {
      writeOrigin: 'PUBLIC',
      paymentPolicyOverride: {
        deposits: {
          enabled: true,
          mode: 'prepaid',
          fixedAmount: 240,
          percentageOfTotal: null,
          requiredForPartySizeGte: null,
          paymentWindowHrs: 24,
        },
      },
      cobroAceptado: { v: 1, total: '240.00', hoy: '240.00', enLaCita: '0.00', precioVariable: false },
    })
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'PENDING' }))
  })

  // hz:cf6cbc51:D1 (Codex r1 #1 y #4): el cobro de la cita sale de TODOS sus servicios, y un prepago menor al mínimo de Stripe
  // ya no deja a la clienta sin reserva.
  describe('D1 · prepago por servicio en la página de reservas', () => {
    const sinDeposito = {
      enabled: false,
      mode: 'none',
      fixedAmount: null,
      percentageOfTotal: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
    }
    const reservaCreada = (status: string) =>
      ({
        id: 'reservation-1',
        confirmationCode: 'RES-1',
        cancelSecret: fijo('secret'),
        startsAt,
        endsAt,
        status,
        specialRequests: null,
        depositAmount: null,
        guestEmail: null,
        guestPhone: null,
        productId: 'corte',
      }) as any
    // hz:ea4f509b:D7: con anticipo en línea la cita ya no se inserta al reservar: se abre su cita por pagar y la crea el pago.
    const abrirCita = () =>
      jest.spyOn(citaPorPagarService, 'abrirCitaPorPagar').mockResolvedValue({
        checkout: { id: 'cita-por-pagar-1', reservationId: 'reservation-1', confirmationCode: 'RES-1', cancelSecret: fijo('secret') },
        checkoutUrl: 'https://pagar/cs_1',
        bloque: { finalEndsAt: endsAt.toISOString(), blockedEndsAt: endsAt.toISOString(), duration: 60, assignedStaffId: null, extras: [] },
      })

    beforeEach(() => {
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
        ...settings,
        deposits: sinDeposito,
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as any)
      prismaMock.product.findFirst.mockResolvedValue({ type: 'APPOINTMENTS_SERVICE' } as any)
    })

    it('corte ($250, en el local) primero + tratamiento ($400, obligatorio) → Stripe cobra $400', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      jest.spyOn(reservationService, 'calculateDepositAmount').mockReturnValue({ required: true, amount: new Prisma.Decimal(400) })
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', duration: 30, price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' },
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', duration: 30, price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      const abrir = abrirCita()
      const req: any = {
        params: { venueSlug: 'venue' },
        headers: {},
        // La página de D1 manda lo que enseñó (la publicada, sin importes, sigue la regla vieja: prueba «página publicada»).
        body: {
          startsAt,
          endsAt,
          duration: 60,
          partySize: 1,
          productId: 'corte',
          productIds: ['corte', 'trat'],
          aPagarHoyEsperado: 400,
          aPagarEnLaCitaEsperado: 250,
        },
      }
      const next = jest.fn()

      await publicController.createReservation(req, responseMock(), next)

      expect(next).not.toHaveBeenCalled()
      expect(abrir).toHaveBeenCalledWith(
        expect.objectContaining({
          contexto: {
            paymentPolicyOverride: { deposits: expect.objectContaining({ enabled: true, mode: 'prepaid', fixedAmount: 400 }) },
            // «Guardar lo aceptado»: la cita guarda lo que la clienta vio (hz:ea4f509b:D7: en su solicitud, y al pagar en la cita).
            cobroAceptado: { v: 1, total: '650.00', hoy: '400.00', enLaCita: '250.00', precioVariable: false },
          },
          depositAmount: new Prisma.Decimal(400),
        }),
      )
    })

    it('servicio de $5 «obligatorio» con Stripe → se reserva y se paga en el local (antes: «El deposito es menor al minimo…»)', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(5), upfrontPolicy: 'required' },
      ] as any)
      const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(reservaCreada('CONFIRMED'))
      prismaMock.reservation.update.mockResolvedValue({ ...reservaCreada('CONFIRMED'), depositAmount: new Prisma.Decimal(5) } as any)
      const req: any = {
        params: { venueSlug: 'venue' },
        headers: {},
        body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'corte' },
      }
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(req, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(createSpy).toHaveBeenCalledWith('venue-1', expect.anything(), {
        writeOrigin: 'PUBLIC',
        paymentPolicyOverride: { deposits: expect.objectContaining({ enabled: false }) },
        cobroAceptado: { v: 1, total: '5.00', hoy: '0.00', enLaCita: '5.00', precioVariable: false },
      })
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ owesAtVenue: true }))
    })

    // hz:0e9fdf20:D1: entre el alta y esta nota el personal ya pudo pedir un anticipo; ese importe no se pisa con «paga en el local».
    it('si el personal ya pidió un anticipo, la nota «paga en el local» no lo pisa y la reserva se contesta igual', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(5), upfrontPolicy: 'required' },
      ] as any)
      const creada = reservaCreada('CONFIRMED')
      jest.spyOn(reservationService, 'createReservation').mockResolvedValue(creada)
      prismaMock.reservation.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found', { code: 'P2025', clientVersion: 'x' }),
      )
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(
        { params: { venueSlug: 'venue' }, headers: {}, body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'corte' } } as any,
        res,
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: (creada as any).id, depositRequestedAt: null } }),
      )
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ confirmationCode: (creada as any).confirmationCode }))
    })

    // r7 #1 (regresión): sin liga de pago (todo en el local) el alta SÍ avisa «Reservación confirmada».
    it('r7 #1 regresión: cita confirmada sin liga (paga en el local) → el alta sí manda el correo', async () => {
      const correo = jest.spyOn(emailService, 'sendReservationConfirmedEmail').mockResolvedValue(true as any)
      prismaMock.reservationModifier.findMany.mockResolvedValue([])
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(5), upfrontPolicy: 'required' },
      ] as any)
      jest.spyOn(reservationService, 'createReservation').mockResolvedValue({ ...reservaCreada('CONFIRMED'), guestEmail: 'ana@ejemplo.mx' })
      prismaMock.reservation.update.mockResolvedValue({
        ...reservaCreada('CONFIRMED'),
        guestEmail: 'ana@ejemplo.mx',
        depositAmount: new Prisma.Decimal(5),
      } as any)
      const next = jest.fn()

      await publicController.createReservation(
        { params: { venueSlug: 'venue' }, headers: {}, body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'corte' } } as any,
        responseMock(),
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(correo).toHaveBeenCalledWith('ana@ejemplo.mx', expect.anything())
    })

    it('r5 #8 · total mayor a $99,999,999.99 → 400 ANTES de apartar el horario (la columna del saldo no lo guarda)', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal('100000000'), upfrontPolicy: 'required' },
      ] as any)
      const createSpy = jest.spyOn(reservationService, 'createReservation')
      const next = jest.fn()

      await publicController.createReservation(
        { params: { venueSlug: 'venue' }, headers: {}, body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'corte' } } as any,
        responseMock(),
        next,
      )

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
      expect(createSpy).not.toHaveBeenCalled()
    })

    // r5 #1: si el barrido venció la cita mientras Stripe contestaba, la liga recién hecha no se instala ni se le da a la clienta.
    // hz:ea4f509b:D7: una CITA con anticipo en línea ya no pasa por aquí (nace al pagar); esta liga sigue para una mesa con depósito.
    describe('r5 #1 · la liga sólo se instala si la reserva sigue esperando su anticipo (mesa con depósito)', () => {
      let provider: { createCheckoutSession: jest.Mock; expireAuthorizationCheckout: jest.Mock }
      const conAnticipo = () => ({
        ...reservaCreada('PENDING'),
        depositAmount: new Prisma.Decimal(400),
        depositStatus: 'PENDING',
        idempotencyKey: 'llave-1',
      })
      const alta = async () => {
        jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
          ...settings,
          deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 400 },
          payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
        } as any)
        jest
          .spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant')
          .mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
        jest.spyOn(reservationService, 'createReservation').mockResolvedValue(conAnticipo())
        const res = responseMock()
        const next = jest.fn()
        await publicController.createReservation(
          {
            params: { venueSlug: 'venue' },
            headers: {},
            body: { startsAt, endsAt, duration: 60, partySize: 1 },
          } as any,
          res,
          next,
        )
        return { res, next }
      }
      beforeEach(() => {
        provider = {
          createCheckoutSession: jest.fn().mockResolvedValue({ id: 'cs_1', url: 'https://pagar/cs_1' }),
          expireAuthorizationCheckout: jest.fn().mockResolvedValue(undefined),
        }
        jest.spyOn(providerRegistry, 'getProvider').mockReturnValue(provider as any)
        jest.spyOn(platformSettingsService, 'getVatRateBps').mockResolvedValue(1600)
      })

      it('el barrido ya la venció → no se instala, se vence la liga en Stripe y la clienta no recibe nada que pagar', async () => {
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 0 } as any)

        const { res, next } = await alta()

        expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({
            id: 'reservation-1',
            status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
            depositStatus: 'PENDING',
            OR: [{ checkoutSessionId: null }, { checkoutSessionId: 'cs_1' }],
          }),
          data: { checkoutSessionId: 'cs_1', ecommerceMerchantId: 'merchant-1' },
        })
        expect(provider.expireAuthorizationCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'merchant-1' }), 'cs_1')
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'APPOINTMENT_DEPOSIT_EXPIRED' }))
        expect(res.json).not.toHaveBeenCalled()
      })

      // r6 #1: RECEPCIÓN la confirmó desde el panel mientras Stripe contestaba; el anticipo sigue pendiente → la liga se instala.
      it('r6 #1: RECEPCIÓN la confirmó a mano y el anticipo sigue pendiente → se instala y la clienta recibe su liga', async () => {
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
        prismaMock.reservation.findFirstOrThrow.mockResolvedValue({
          ...conAnticipo(),
          status: 'CONFIRMED',
          checkoutSessionId: 'cs_1',
        } as any)

        const { res, next } = await alta()

        expect(next).not.toHaveBeenCalled()
        expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ checkoutUrl: 'https://pagar/cs_1' }))
        // hz:0f02ba7c:D8: sin un sitio reconocido, pagar y regresar la llevan a esta reserva, no al calendario.
        const { successUrl, cancelUrl } = provider.createCheckoutSession.mock.calls[0][1]
        for (const regreso of [successUrl, cancelUrl]) {
          expect(new URL(regreso).searchParams.get('manage')).toBe(conAnticipo().cancelSecret)
        }
      })

      // r6 #2: la cancelación cayó justo después de instalar la liga → no se le da a la clienta algo que pagar sobre una cancelada.
      it('r6 #2: la relectura ya dice CANCELLED → se vence la liga y la clienta no recibe la URL', async () => {
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
        prismaMock.reservation.findFirstOrThrow.mockResolvedValue({
          ...conAnticipo(),
          status: 'CANCELLED',
          checkoutSessionId: 'cs_1',
        } as any)

        const { res, next } = await alta()

        expect(provider.expireAuthorizationCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'merchant-1' }), 'cs_1')
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'APPOINTMENT_DEPOSIT_EXPIRED' }))
        expect(res.json).not.toHaveBeenCalled()
      })

      // r7 #1: con liga de pago, el alta no avisa «Reservación confirmada» aunque RECEPCIÓN ya la haya confirmado: lo avisa el pago.
      it('r7 #1: RECEPCIÓN la confirmó y hay liga → la clienta recibe la liga, pero el alta NO manda el correo de confirmada', async () => {
        const correo = jest.spyOn(emailService, 'sendReservationConfirmedEmail').mockResolvedValue(true as any)
        prismaMock.reservationModifier.findMany.mockResolvedValue([])
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
        prismaMock.reservation.findFirstOrThrow.mockResolvedValue({
          ...conAnticipo(),
          status: 'CONFIRMED',
          guestEmail: 'ana@ejemplo.mx',
          checkoutSessionId: 'cs_1',
        } as any)

        const { res, next } = await alta()

        expect(next).not.toHaveBeenCalled()
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ checkoutUrl: 'https://pagar/cs_1' }))
        expect(correo).not.toHaveBeenCalled()
      })

      // r7 #2: la relectura acepta lo mismo que el guardado (PENDING o CONFIRMED con el anticipo pendiente), nada más.
      it.each(['NO_SHOW', 'COMPLETED'])('r7 #2: la relectura ya dice %s → se vence la liga y la clienta no recibe la URL', async status => {
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
        prismaMock.reservation.findFirstOrThrow.mockResolvedValue({ ...conAnticipo(), status, checkoutSessionId: 'cs_1' } as any)

        const { res, next } = await alta()

        expect(provider.expireAuthorizationCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'merchant-1' }), 'cs_1')
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'APPOINTMENT_DEPOSIT_EXPIRED' }))
        expect(res.json).not.toHaveBeenCalled()
      })

      // r8 #1: RECEPCIÓN registró su llegada en ese segundo: la cita sigue viva y el anticipo pendiente → la liga se entrega.
      it('r8 #1: la relectura dice CHECKED_IN con el anticipo pendiente → la clienta recibe su liga', async () => {
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
        prismaMock.reservation.findFirstOrThrow.mockResolvedValue({
          ...conAnticipo(),
          status: 'CHECKED_IN',
          checkoutSessionId: 'cs_1',
        } as any)

        const { res, next } = await alta()

        expect(next).not.toHaveBeenCalled()
        expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ checkoutUrl: 'https://pagar/cs_1' }))
      })

      it('regresión: la cita sigue esperando → se instala y la clienta recibe su liga', async () => {
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
        prismaMock.reservation.findFirstOrThrow.mockResolvedValue({ ...conAnticipo(), checkoutSessionId: 'cs_1' } as any)

        const { res, next } = await alta()

        expect(next).not.toHaveBeenCalled()
        expect(provider.expireAuthorizationCheckout).not.toHaveBeenCalled()
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ checkoutUrl: 'https://pagar/cs_1' }))
      })
    })

    // Dirección A (founder, 6-dic): el SERVIDOR calcula el cobro una vez; la página sólo lo enseña y el alta cobra lo mismo.
    const pedido = (body: any): any => ({ params: { venueSlug: 'venue' }, headers: {}, body: { startsAt, endsAt, duration: 60, ...body } })

    it('r2 #6 · la clienta vio «A pagar hoy $0» y la regla ya pide $400 → 409 APPOINTMENT_AMOUNT_CHANGED y no se guarda nada', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      const createSpy = jest.spyOn(reservationService, 'createReservation')
      const next = jest.fn()

      await publicController.createReservation(pedido({ partySize: 1, productId: 'trat', aPagarHoyEsperado: 0 }), responseMock(), next)

      expect(createSpy).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 409,
          code: 'APPOINTMENT_AMOUNT_CHANGED',
          details: { cobro: expect.objectContaining({ aPagarHoy: 400, aPagarEnLaCita: 0 }) },
        }),
      )
    })

    // Revisión de compatibilidad r3 #1: la página publicada enseña «A pagar hoy» con el PRIMER servicio y no manda importes
    // esperados. Para ella el prepago sale de ese servicio, como antes: un corte en el local primero no abre Stripe por $400.
    it('página publicada (sin importes esperados): corte $250 en el local + tratamiento $400 obligatorio → no abre Stripe', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' },
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      jest.spyOn(reservationService, 'createReservation').mockResolvedValue(reservaCreada('CONFIRMED'))
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(pedido({ partySize: 1, productId: 'corte', productIds: ['corte', 'trat'] }), res, next)

      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ cobro: expect.objectContaining({ aPagarHoy: 0, forma: 'SIN_COBRO' }) }),
      )
      expect(res.json).toHaveBeenCalledWith(expect.not.objectContaining({ checkoutUrl: expect.any(String) }))
    })

    // Compatibilidad r1 #1: la página de D1 sin cotización (falló la red) manda la marca y no los importes: sigue la suma.
    it('página de D1 sin cotización (marca «cobro por servicio», sin importes) → la suma: hoy $400, como #877', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' },
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      const abrir = abrirCita()

      await publicController.createReservation(
        pedido({ partySize: 1, productId: 'corte', productIds: ['corte', 'trat'], cobroPorServicio: true }),
        responseMock(),
        jest.fn(),
      )

      expect(abrir).toHaveBeenCalledWith(
        expect.objectContaining({
          contexto: expect.objectContaining({ cobroAceptado: expect.objectContaining({ hoy: '400.00', enLaCita: '250.00' }) }),
        }),
      )
    })

    it('con el mismo importe que vio la clienta → reserva, y la respuesta trae el cobro en pesos (números, nunca texto)', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' },
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      abrirCita()
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(
        pedido({ partySize: 1, productId: 'corte', productIds: ['corte', 'trat'], aPagarHoyEsperado: 400 }),
        res,
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          cobro: { aPagarHoy: 400, aPagarEnLaCita: 250, total: 650, precioVariable: false, forma: 'EN_LINEA' },
        }),
      )
    })

    it('r2 #5 · sin Stripe, corte $250 + tratamiento $400 → la cita guarda «debe $650 al llegar», no sólo $400', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(null as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' },
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      jest.spyOn(reservationService, 'createReservation').mockResolvedValue(reservaCreada('CONFIRMED'))
      prismaMock.reservation.update.mockResolvedValue({ ...reservaCreada('CONFIRMED'), depositAmount: new Prisma.Decimal(650) } as any)
      const res = responseMock()

      // La página de D1 manda lo que enseñó; sin esos importes (página publicada) manda la regla vieja (abajo).
      await publicController.createReservation(
        pedido({ partySize: 1, productId: 'corte', productIds: ['corte', 'trat'], aPagarHoyEsperado: 0, aPagarEnLaCitaEsperado: 650 }),
        res,
        jest.fn(),
      )

      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ depositAmount: new Prisma.Decimal(650) }) }),
      )
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          owesAtVenue: true,
          checkoutUrl: null,
          cobro: expect.objectContaining({ aPagarHoy: 0, aPagarEnLaCita: 650 }),
        }),
      )
    })

    it('r2 #2 · depósito general de $50 + servicio obligatorio de $5 → sin depósito y sin pago en línea', async () => {
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
        ...settings,
        deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 50 },
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as any)
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(5), upfrontPolicy: 'required' },
      ] as any)
      const createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(reservaCreada('CONFIRMED'))
      prismaMock.reservation.update.mockResolvedValue({ ...reservaCreada('CONFIRMED'), depositAmount: new Prisma.Decimal(5) } as any)
      const res = responseMock()

      await publicController.createReservation(pedido({ partySize: 1, productId: 'corte' }), res, jest.fn())

      expect(createSpy).toHaveBeenCalledWith('venue-1', expect.anything(), {
        writeOrigin: 'PUBLIC',
        paymentPolicyOverride: { deposits: expect.objectContaining({ enabled: false, mode: 'none' }) },
        cobroAceptado: { v: 1, total: '5.00', hoy: '0.00', enLaCita: '5.00', precioVariable: false },
      })
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ checkoutUrl: null, owesAtVenue: true }))
    })

    describe('POST …/reservations/quote', () => {
      it('dos servicios obligatorios con precio de texto ($250 y $400) → suma $650 en número', async () => {
        jest
          .spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant')
          .mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
        prismaMock.product.findMany.mockResolvedValue([
          { id: 'a', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal('250'), upfrontPolicy: 'required' },
          { id: 'b', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal('400'), upfrontPolicy: 'required' },
        ] as any)
        prismaMock.product.count.mockResolvedValue(2)
        const res = responseMock()
        const next = jest.fn()

        await publicController.quoteAppointment({ params: { venueSlug: 'venue' }, body: { productIds: ['a', 'b'] } } as any, res, next)

        expect(next).not.toHaveBeenCalled()
        expect(res.json).toHaveBeenCalledWith({ aPagarHoy: 650, aPagarEnLaCita: 0, total: 650, precioVariable: false, forma: 'EN_LINEA' })
      })

      describe('hz:0e9fdf20:D4 · una mesa, sin ningún servicio', () => {
        const fijo200 = { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 200 }
        const cotizar = async (deposits: object, body: object, conComercio = true) => {
          jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({ ...settings, deposits } as any)
          jest
            .spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant')
            .mockResolvedValue(conComercio ? ({ id: 'merchant-1', platformFeeBps: 500 } as any) : null)
          const res = responseMock()
          const next = jest.fn()
          await publicController.quoteAppointment({ params: { venueSlug: 'venue' }, body } as any, res, next)
          return { error: next.mock.calls[0]?.[0], cobro: res.json.mock.calls[0]?.[0] }
        }
        // Lo que van a consumir no se sabe: por eso `precioVariable`.
        const HOY_200 = { aPagarHoy: 200, aPagarEnLaCita: 0, total: 200, precioVariable: true, forma: 'EN_LINEA' }
        const NADA = { aPagarHoy: 0, aPagarEnLaCita: 0, total: 0, precioVariable: true, forma: 'SIN_COBRO' }

        it.each<[string, object, object, boolean, object]>([
          ['$200 fijos', fijo200, { partySize: 2 }, true, HOY_200],
          ['$200 fijos, con la lista de servicios vacía', fijo200, { productIds: [], partySize: 2 }, true, HOY_200],
          ['$200 fijos y 8 personas: es por reservación, no por persona', fijo200, { partySize: 8 }, true, HOY_200],
          ['desde 6 personas, y son 5', { ...fijo200, requiredForPartySizeGte: 6 }, { partySize: 5 }, true, NADA],
          ['desde 6 personas, y son 6', { ...fijo200, requiredForPartySizeGte: 6 }, { partySize: 6 }, true, HOY_200],
          ['desde 2 personas, sin decir cuántas (cuenta 1)', { ...fijo200, requiredForPartySizeGte: 2 }, {}, true, NADA],
          ['50 %: no hay precio de qué sacarlo', { ...fijo200, fixedAmount: null, percentageOfTotal: 50 }, { partySize: 2 }, true, NADA],
          ['apagados', { ...fijo200, enabled: false }, { partySize: 2 }, true, NADA],
          [
            'sin cobro en línea: se paga en el local',
            fijo200,
            { partySize: 2 },
            false,
            { ...HOY_200, aPagarHoy: 0, aPagarEnLaCita: 200, forma: 'EN_EL_LOCAL' },
          ],
        ])('%s', async (_caso, deposits, body, conComercio, esperado) => {
          expect(await cotizar(deposits, body, conComercio)).toEqual({ error: undefined, cobro: esperado })
          expect(prismaMock.product.count).not.toHaveBeenCalled()
        })

        it.each<[string, number]>([
          ['El deposito es menor al minimo permitido por Stripe', 5],
          ['El deposito excede el maximo permitido por transaccion', 60_000],
        ])('«%s»: lo mismo que contesta el alta', async (message, fixedAmount) => {
          const { error, cobro } = await cotizar({ ...fijo200, fixedAmount }, { partySize: 2 })
          expect(cobro).toBeUndefined()
          expect(error).toMatchObject({ statusCode: 400, message })
          const next = jest.fn()
          const body = { startsAt, endsAt, duration: 60, partySize: 2 }
          await publicController.createReservation({ params: { venueSlug: 'venue' }, headers: {}, body } as any, responseMock(), next)
          expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message }))
        })
      })

      it('un servicio de otro negocio → 400 y no contesta un importe', async () => {
        prismaMock.product.count.mockResolvedValue(0)
        const res = responseMock()
        const next = jest.fn()

        await publicController.quoteAppointment({ params: { venueSlug: 'venue' }, body: { productId: 'ajeno' } } as any, res, next)

        expect(res.json).not.toHaveBeenCalled()
        expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
      })

      it('r4 #7 · archivado entre el conteo y la lectura de precios → 400, sin cotizar', async () => {
        prismaMock.product.count.mockResolvedValue(2)
        prismaMock.product.findMany.mockResolvedValue([
          { id: 'vivo', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' },
        ] as any)
        const res = responseMock()
        const next = jest.fn()

        await publicController.quoteAppointment(
          { params: { venueSlug: 'venue' }, body: { productIds: ['vivo', 'archivado'] } } as any,
          res,
          next,
        )

        expect(prismaMock.product.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: { in: ['vivo', 'archivado'] }, venueId: 'venue-1', active: true } }),
        )
        expect(res.json).not.toHaveBeenCalled()
        expect(next).toHaveBeenCalledWith(
          expect.objectContaining({ statusCode: 400, message: 'Uno o más servicios no están disponibles para reservar' }),
        )
      })

      it('r3 #7 · un servicio archivado (o una clase) → 400 antes de leer precios o extras; sólo cuenta los activos de citas', async () => {
        prismaMock.product.count.mockResolvedValue(1)
        const res = responseMock()
        const next = jest.fn()

        await publicController.quoteAppointment(
          {
            params: { venueSlug: 'venue' },
            body: { productIds: ['vivo', 'archivado'], modifierSelections: [{ productId: 'vivo', modifierId: 'm1' }] },
          } as any,
          res,
          next,
        )

        expect(prismaMock.product.count).toHaveBeenCalledWith({
          where: { id: { in: ['vivo', 'archivado'] }, venueId: 'venue-1', active: true, type: 'APPOINTMENTS_SERVICE' },
        })
        expect(prismaMock.product.findMany).not.toHaveBeenCalled()
        expect(res.json).not.toHaveBeenCalled()
        expect(next).toHaveBeenCalledWith(
          expect.objectContaining({ statusCode: 400, message: 'Uno o más servicios no están disponibles para reservar' }),
        )
      })
    })

    it('r3 #2 · «A pagar hoy» igual pero cambió lo de la cita ($250 → $300) → 409 y no se guarda nada', async () => {
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue({ id: 'merchant-1', platformFeeBps: 500 } as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(300), upfrontPolicy: 'at_venue' },
        { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' },
      ] as any)
      const createSpy = jest.spyOn(reservationService, 'createReservation')
      const next = jest.fn()

      await publicController.createReservation(
        pedido({ partySize: 1, productId: 'corte', productIds: ['corte', 'trat'], aPagarHoyEsperado: 400, aPagarEnLaCitaEsperado: 250 }),
        responseMock(),
        next,
      )

      expect(createSpy).not.toHaveBeenCalled()
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'APPOINTMENT_AMOUNT_CHANGED' }))
    })

    it('r4 #1 · GET lee lo que la clienta aceptó ($300 en la cita), aunque el servicio ya cueste otra cosa', async () => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
        id: 'res-1',
        venueId: 'venue-1',
        confirmationCode: 'RES-1',
        status: 'PENDING',
        startsAt: new Date(Date.now() + 48 * 60 * 60_000),
        endsAt: new Date(Date.now() + 49 * 60 * 60_000),
        duration: 90,
        partySize: 1,
        guestName: 'Ana',
        venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
        product: { id: 'corte', name: 'Corte', price: new Prisma.Decimal(250) },
        assignedStaff: null,
        table: null,
        productIds: ['corte', 'trat'],
        productId: 'corte',
        depositAmount: new Prisma.Decimal(400),
        depositStatus: 'PENDING',
        cobroAceptado: { v: 1, total: '700.00', hoy: '400.00', enLaCita: '300.00', precioVariable: false },
      } as any)
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.reservationModifier.findMany.mockResolvedValue([
        { id: 'm1', productId: 'corte', name: 'Lavado', quantity: 1, price: new Prisma.Decimal(50) },
      ] as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', name: 'Corte', price: new Prisma.Decimal(250), duration: 30 },
        { id: 'trat', name: 'Tratamiento', price: new Prisma.Decimal(400), duration: 60 },
      ] as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.getReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') } } as any, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ depositStatus: 'PENDING', aPagarEnLaCita: 300 }))
    })

    it('r4 #4 · GET de una cita CANCELADA no dice «Pagas $300 en la cita»', async () => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
        id: 'res-1',
        venueId: 'venue-1',
        confirmationCode: 'RES-1',
        status: 'CANCELLED',
        startsAt: new Date(Date.now() + 48 * 60 * 60_000),
        endsAt: new Date(Date.now() + 49 * 60 * 60_000),
        duration: 90,
        partySize: 1,
        guestName: 'Ana',
        venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
        product: { id: 'corte', name: 'Corte', price: new Prisma.Decimal(250) },
        assignedStaff: null,
        table: null,
        productIds: ['corte', 'trat'],
        productId: 'corte',
        depositAmount: new Prisma.Decimal(400),
        depositStatus: 'PENDING',
        cobroAceptado: { v: 1, total: '700.00', hoy: '400.00', enLaCita: '300.00', precioVariable: false },
      } as any)
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: null } } as any) // hz:6ecaa6e1:D2: sin devoluciones
      prismaMock.reservationModifier.findMany.mockResolvedValue([
        { id: 'm1', productId: 'corte', name: 'Lavado', quantity: 1, price: new Prisma.Decimal(50) },
      ] as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', name: 'Corte', price: new Prisma.Decimal(250), duration: 30 },
        { id: 'trat', name: 'Tratamiento', price: new Prisma.Decimal(400), duration: 60 },
      ] as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.getReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') } } as any, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED', aPagarEnLaCita: null }))
    })

    it('GET de una cita sin nada aceptado guardado (panel, créditos o el personal la cambió) → aPagarEnLaCita null', async () => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
        id: 'res-1',
        venueId: 'venue-1',
        confirmationCode: 'RES-1',
        status: 'PENDING',
        startsAt: new Date(Date.now() + 48 * 60 * 60_000),
        endsAt: new Date(Date.now() + 49 * 60 * 60_000),
        duration: 90,
        partySize: 1,
        guestName: 'Ana',
        venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
        product: { id: 'corte', name: 'Corte', price: new Prisma.Decimal(250) },
        assignedStaff: null,
        table: null,
        productIds: ['corte', 'trat'],
        productId: 'corte',
        depositAmount: new Prisma.Decimal(400),
        depositStatus: 'PENDING',
        cobroAceptado: null,
      } as any)
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.reservationModifier.findMany.mockResolvedValue([
        { id: 'm1', productId: 'corte', name: 'Lavado', quantity: 1, price: new Prisma.Decimal(50) },
      ] as any)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'corte', name: 'Corte', price: new Prisma.Decimal(250), duration: 30 },
        { id: 'trat', name: 'Tratamiento', price: new Prisma.Decimal(400), duration: 60 },
      ] as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.getReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') } } as any, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ depositStatus: 'PENDING', aPagarEnLaCita: null }))
    })
  })

  // hz:cf6cbc51:D2 r5: el canje va dentro del alta; si un saldo ocupado agota los reintentos, la página no debe leer «horario
  // ocupado» (soltaba un horario libre). Un 409 de horario de verdad sigue igual.
  describe('D7 · alta pública: la cita con anticipo en línea nace al pagar (hz:ea4f509b:D7)', () => {
    const comercio = { id: 'merchant-1', platformFeeBps: 500 }
    const FIN_DE_LA_CITA = new Date(endsAt.getTime() + 15 * 60_000)
    const abierta = {
      checkout: { id: 'cita-por-pagar-1', reservationId: 'cita-1', confirmationCode: 'RES-D7ABCD', cancelSecret: fijo('d7') },
      checkoutUrl: 'https://pagar/cs_d7',
      bloque: {
        finalEndsAt: FIN_DE_LA_CITA.toISOString(),
        blockedEndsAt: FIN_DE_LA_CITA.toISOString(),
        duration: 75,
        assignedStaffId: null,
        extras: [],
      },
    }
    const servicio = (o: Record<string, unknown> = {}) => ({
      id: 'trat',
      type: 'APPOINTMENTS_SERVICE',
      duration: 60,
      price: new Prisma.Decimal(400),
      upfrontPolicy: 'required',
      ...o,
    })
    const reservaDeHoy = (o: Record<string, unknown> = {}) =>
      ({
        id: 'reservation-1',
        confirmationCode: 'RES-1',
        cancelSecret: fijo('secret'),
        startsAt,
        endsAt,
        status: 'CONFIRMED',
        depositAmount: null,
        guestEmail: null,
        guestPhone: null,
        productId: 'trat',
        ...o,
      }) as any
    const pedido = (body: Record<string, unknown> = {}): any => ({
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'trat', guestName: 'Ana', guestEmail: 'ana@ejemplo.mx', ...body },
    })
    let abrir: jest.SpyInstance
    let createSpy: jest.SpyInstance

    beforeEach(() => {
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
        ...settings,
        deposits: {
          enabled: false,
          mode: 'none',
          fixedAmount: null,
          percentageOfTotal: null,
          requiredForPartySizeGte: null,
          paymentWindowHrs: 60,
        },
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as any)
      prismaMock.product.findFirst.mockResolvedValue({ type: 'APPOINTMENTS_SERVICE' } as any)
      prismaMock.product.findMany.mockResolvedValue([servicio()] as any)
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(comercio as any)
      abrir = jest.spyOn(citaPorPagarService, 'abrirCitaPorPagar').mockResolvedValue(abierta)
      createSpy = jest.spyOn(reservationService, 'createReservation').mockResolvedValue(reservaDeHoy())
    })

    it('con anticipo en línea no se crea Reservation: se abre la cita por pagar y se responde la forma de hoy con su cancelSecret', async () => {
      const correo = jest.spyOn(emailService, 'sendReservationConfirmedEmail').mockResolvedValue(true as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(
        pedido({ successUrl: 'https://reservas.ejemplo/ok', cancelUrl: 'https://reservas.ejemplo/no' }),
        res,
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(createSpy).not.toHaveBeenCalled()
      expect(abrir).toHaveBeenCalledWith({
        venue: { id: 'venue-1', slug: 'venue', website: undefined },
        data: {
          startsAt,
          endsAt,
          duration: 60,
          channel: 'WEB',
          guestName: 'Ana',
          guestEmail: 'ana@ejemplo.mx',
          partySize: 1,
          productId: 'trat',
        },
        contexto: {
          paymentPolicyOverride: { deposits: expect.objectContaining({ enabled: true, mode: 'prepaid', fixedAmount: 400 }) },
          cobroAceptado: { v: 1, total: '400.00', hoy: '400.00', enLaCita: '0.00', precioVariable: false },
        },
        holdId: null,
        customerId: undefined,
        fingerprint: null,
        merchant: comercio,
        depositAmount: new Prisma.Decimal(400),
        extrasCotizados: new Prisma.Decimal(0),
        requestedSuccessUrl: 'https://reservas.ejemplo/ok',
        requestedCancelUrl: 'https://reservas.ejemplo/no',
        customerEmail: 'ana@ejemplo.mx',
        description: 'Reserva Venue',
      })
      expect(res.status).toHaveBeenCalledWith(201)
      const cuerpo = res.json.mock.calls[0][0]
      // Las MISMAS llaves de hoy, en el mismo orden: el WIDGET publicado no nota nada.
      expect(Object.keys(cuerpo)).toEqual([
        'confirmationCode',
        'cancelSecret',
        'startsAt',
        'endsAt',
        'status',
        'depositRequired',
        'depositAmount',
        'creditRedeemed',
        'creditsUsed',
        'checkoutUrl',
        'owesAtVenue',
        'cobro',
      ])
      expect(cuerpo).toEqual({
        confirmationCode: 'RES-D7ABCD',
        cancelSecret: fijo('d7'),
        startsAt,
        endsAt: FIN_DE_LA_CITA,
        status: 'PENDING',
        depositRequired: true,
        depositAmount: new Prisma.Decimal(400),
        creditRedeemed: false,
        creditsUsed: 0,
        checkoutUrl: 'https://pagar/cs_d7',
        owesAtVenue: false,
        cobro: { aPagarHoy: 400, aPagarEnLaCita: 0, total: 400, precioVariable: false, forma: 'EN_LINEA' },
      })
      // En el cable, el anticipo viaja como hoy (el Decimal de la cita salía como texto).
      expect(JSON.parse(JSON.stringify(cuerpo)).depositAmount).toBe('400')
      // Sin «Reservación confirmada»: el aviso lo manda el pago.
      expect(correo).not.toHaveBeenCalled()
    })

    it('con el apartado de la página → la cita por pagar usa ése', async () => {
      prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'apartado-1', expiresAt: new Date(Date.now() + 5 * 60_000) } as any)

      await publicController.createReservation(pedido({ holdId: 'apartado-1' }), responseMock(), jest.fn())

      expect(abrir).toHaveBeenCalledWith(expect.objectContaining({ holdId: 'apartado-1' }))
    })

    it('A12: un extra cambió de precio entre el cobro y el ensayo, con la página nueva (manda lo que vio) → el 409 APPOINTMENT_AMOUNT_CHANGED con la cotización nueva', async () => {
      abrir.mockRejectedValue(new citaPorPagarService.ExtrasCambiaron())
      // La segunda cotización lee los precios de ese momento.
      prismaMock.product.findMany
        .mockResolvedValueOnce([servicio()] as any)
        .mockResolvedValueOnce([servicio({ price: new Prisma.Decimal(450) })] as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(pedido({ aPagarHoyEsperado: 400, aPagarEnLaCitaEsperado: 0 }), res, next)

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 409,
          code: 'APPOINTMENT_AMOUNT_CHANGED',
          details: { cobro: expect.objectContaining({ aPagarHoy: 450 }) },
        }),
      )
      expect(abrir).toHaveBeenCalledTimes(1)
      expect(res.json).not.toHaveBeenCalled()
    })

    it('F3: lo mismo con la página publicada (no manda lo que vio, lee todo 409 como «horario ocupado») → se vuelve a cotizar y se abre otra vez, con la cotización nueva', async () => {
      abrir.mockRejectedValueOnce(new citaPorPagarService.ExtrasCambiaron())
      prismaMock.product.findMany
        .mockResolvedValueOnce([servicio()] as any)
        .mockResolvedValueOnce([servicio({ price: new Prisma.Decimal(450) })] as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(pedido(), res, next)

      expect(next).not.toHaveBeenCalled()
      expect(abrir).toHaveBeenCalledTimes(2)
      expect(abrir.mock.calls[1][0]).toMatchObject({
        depositAmount: new Prisma.Decimal(450),
        extrasCotizados: new Prisma.Decimal(0),
        merchant: comercio,
        contexto: {
          paymentPolicyOverride: { deposits: expect.objectContaining({ fixedAmount: 450 }) },
          cobroAceptado: expect.objectContaining({ hoy: '450.00' }),
        },
      })
      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.json.mock.calls[0][0]).toMatchObject({
        depositAmount: new Prisma.Decimal(450),
        checkoutUrl: 'https://pagar/cs_d7',
        cobro: expect.objectContaining({ aPagarHoy: 450 }),
      })
    })

    it('F3: la página publicada y vuelve a cambiar en el segundo intento → 503 APPOINTMENT_BUSY_RETRY (la página conserva el formulario y el horario)', async () => {
      abrir.mockRejectedValue(new citaPorPagarService.ExtrasCambiaron())
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(pedido(), res, next)

      expect(abrir).toHaveBeenCalledTimes(2)
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 503,
          code: 'APPOINTMENT_BUSY_RETRY',
          message: 'Había mucho movimiento al guardar tu cita y no se guardó. Inténtalo de nuevo.',
        }),
      )
      expect(next.mock.calls[0][0]).not.toMatchObject({ statusCode: 409 })
      expect(res.json).not.toHaveBeenCalled()
    })

    it('reintentos agotados al abrirla → 503 APPOINTMENT_BUSY_RETRY, como el alta de hoy', async () => {
      abrir.mockRejectedValue(new ConflictError('Conflicto de concurrencia persistente, por favor intente de nuevo'))
      const next = jest.fn()

      await publicController.createReservation(pedido(), responseMock(), next)

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503, code: 'APPOINTMENT_BUSY_RETRY' }))
    })

    it('el 409 de un apartado inválido (segundo POST con el mismo holdId) sale tal cual', async () => {
      const apartadoInvalido = new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.')
      abrir.mockRejectedValue(apartadoInvalido)
      const next = jest.fn()

      await publicController.createReservation(pedido(), responseMock(), next)

      expect(next).toHaveBeenCalledWith(apartadoInvalido)
    })

    // hz:58b8415a:D2: «Requiere crédito para reservar» en una cita de UN servicio.
    it('D2: servicio «sólo con créditos» sin saldo → 400 CREDIT_REQUIRED_FOR_BOOKING, sin abrir liga ni crear cita', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ type: 'APPOINTMENTS_SERVICE', requireCreditForBooking: true } as any)
      prismaMock.product.findMany.mockResolvedValue([servicio({ requireCreditForBooking: true })] as any)
      const next = jest.fn()

      await publicController.createReservation(pedido(), responseMock(), next)

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, code: 'CREDIT_REQUIRED_FOR_BOOKING' }))
      expect(abrir).not.toHaveBeenCalled()
      expect(createSpy).not.toHaveBeenCalled()
    })

    it('D2 (regresión): la cita de VARIOS servicios con uno «sólo con créditos» sigue como antes (no se rechaza aquí)', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ type: 'APPOINTMENTS_SERVICE', requireCreditForBooking: true } as any)
      prismaMock.product.findMany.mockResolvedValue([servicio({ requireCreditForBooking: true }), servicio({ id: 'cons' })] as any)
      const next = jest.fn()

      await publicController.createReservation(pedido({ productIds: ['trat', 'cons'] }), responseMock(), next)

      expect(next).not.toHaveBeenCalledWith(expect.objectContaining({ code: 'CREDIT_REQUIRED_FOR_BOOKING' }))
    })

    it('A11: un servicio de otro tipo con cobro en línea → el alta de hoy', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ type: 'REGULAR' } as any)
      prismaMock.product.findMany.mockResolvedValue([servicio({ type: 'REGULAR' })] as any)
      createSpy.mockResolvedValue(reservaDeHoy({ status: 'PENDING' }))

      await publicController.createReservation(pedido(), responseMock(), jest.fn())

      expect(abrir).not.toHaveBeenCalled()
      expect(createSpy).toHaveBeenCalledWith(
        'venue-1',
        expect.anything(),
        expect.objectContaining({ writeOrigin: 'PUBLIC', paymentPolicyOverride: expect.anything() }),
      )
    })

    it.each([
      ['sin Stripe', () => jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(null as any), 400],
      [
        'fuera de los límites de Stripe',
        () => prismaMock.product.findMany.mockResolvedValue([servicio({ price: new Prisma.Decimal(5) })] as any),
        5,
      ],
    ])('regresión: %s (se paga en el local) → el alta de hoy (CONFIRMED, owesAtVenue)', async (_caso, preparar, debe) => {
      preparar()
      prismaMock.reservation.update.mockResolvedValue(reservaDeHoy({ depositAmount: new Prisma.Decimal(debe) }))
      const res = responseMock()

      await publicController.createReservation(pedido(), res, jest.fn())

      expect(abrir).not.toHaveBeenCalled()
      expect(createSpy).toHaveBeenCalledTimes(1)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ status: 'CONFIRMED', owesAtVenue: true, checkoutUrl: null }))
    })

    it('regresión: con créditos → el alta de hoy (el canje va dentro de su transacción)', async () => {
      jest.spyOn(creditRedemptionService, 'titularDelPase').mockResolvedValue(null)
      const req = pedido({ creditItemBalanceId: 'saldo-1' })
      req.customerAuth = { customerId: 'cliente-1', venueId: 'venue-1' }

      await publicController.createReservation(req, responseMock(), jest.fn())

      expect(abrir).not.toHaveBeenCalled()
      expect(createSpy).toHaveBeenCalledWith(
        'venue-1',
        expect.anything(),
        expect.objectContaining({ enLaMismaTransaccion: expect.any(Function) }),
      )
    })
  })

  describe('D2 r5 · se agotan los reintentos del alta de la cita', () => {
    const preparar = () => {
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
        ...settings,
        deposits: { enabled: false, mode: 'none', fixedAmount: null, percentageOfTotal: null, requiredForPartySizeGte: null },
        payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
      } as any)
      prismaMock.product.findFirst.mockResolvedValue({
        type: 'APPOINTMENTS_SERVICE',
        price: new Prisma.Decimal(0),
        upfrontPolicy: 'at_venue',
      } as any)
      // Con D1 el cobro de la cita sale de todos sus servicios (findMany).
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'product-1', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(0), upfrontPolicy: 'at_venue' },
      ] as any)
    }
    const pedido = (): any => ({
      params: { venueSlug: 'venue' },
      headers: {},
      body: { startsAt, endsAt, duration: 60, partySize: 1, productId: 'product-1' },
    })

    it('409 genérico de reintentos agotados → 503 APPOINTMENT_BUSY_RETRY (la página vieja no lo lee como «horario ocupado»)', async () => {
      preparar()
      jest
        .spyOn(reservationService, 'createReservation')
        .mockRejectedValue(new ConflictError('Conflicto de concurrencia persistente, por favor intente de nuevo'))
      const next = jest.fn()

      await publicController.createReservation(pedido(), responseMock(), next)

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          statusCode: 503,
          code: 'APPOINTMENT_BUSY_RETRY',
          message: 'Había mucho movimiento al guardar tu cita y no se guardó. Inténtalo de nuevo.',
        }),
      )
    })

    it('un 409 de horario ocupado de verdad pasa igual que antes', async () => {
      preparar()
      const ocupado = new ConflictError('Este horario ya está reservado para esta mesa')
      jest.spyOn(reservationService, 'createReservation').mockRejectedValue(ocupado)
      const next = jest.fn()

      await publicController.createReservation(pedido(), responseMock(), next)

      expect(next).toHaveBeenCalledWith(ocupado)
    })
  })

  describe('hz:dfe25992:D33 · la noche que cruza la medianoche', () => {
    const pedir = async (controlador: any, params: any, query: any) => {
      const availability = jest.spyOn(availabilityService, 'getAvailableSlots').mockResolvedValue([ordinarySlot])
      const next = jest.fn()
      await controlador({ params, query } as any, responseMock(), next)
      expect(next).not.toHaveBeenCalled()
      return availability.mock.calls[0][2]
    }

    it('la página de reservas pide la noche completa, al reservar y al cambiar el horario', async () => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue({
        id: 'reservation-1',
        venueId: 'venue-1',
        status: 'CONFIRMED',
        startsAt: new Date(Date.now() + 48 * 60 * 60_000),
        duration: 60,
        productId: 'product-1',
        productIds: ['product-1'],
        assignedStaffId: 'staff-1',
        classSessionId: null,
        venue: { timezone: 'UTC' },
      } as any)
      expect(await pedir(publicController.getAvailability, { venueSlug: 'venue' }, { date, serviceDay: true })).toMatchObject({
        serviceDay: true,
      })
      jest.mocked(availabilityService.getAvailableSlots).mockClear()
      expect(
        await pedir(
          publicController.getRescheduleAvailability,
          { venueSlug: 'venue', cancelSecret: fijo('secret') },
          { date, serviceDay: true },
        ),
      ).toMatchObject({ serviceDay: true })
    })

    it('🔴 el panel nunca: «Crear cita» pega la hora a la fecha elegida y guardaría la 1:00 a. m. un día antes', async () => {
      expect(await pedir(dashboardController.getAvailability, { venueId: 'venue-1' }, { date, serviceDay: true })).not.toHaveProperty(
        'serviceDay',
      )
    })

    it('el horario de clases enseña la que cabe en la noche y esconde la que se pasa o cae en el día cerrado', async () => {
      const cerrado = { enabled: false, ranges: [] }
      const operatingHours = {
        monday: cerrado,
        tuesday: cerrado,
        wednesday: cerrado,
        thursday: cerrado,
        friday: { enabled: true, ranges: [{ open: '18:00', close: '02:00' }] },
        saturday: cerrado,
        sunday: cerrado,
      }
      jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({ ...settings, operatingHours } as any)
      prismaMock.reservationSettings.findUnique.mockResolvedValue({ operatingHours } as any)
      const clase = (id: string, desde: string, hasta: string) => ({
        id,
        startsAt: new Date(desde),
        endsAt: new Date(hasta),
        capacity: 10,
        reservations: [],
        assignedStaff: null,
        product: { id: 'product-1', name: 'Clase', imageUrl: null },
      })
      // 2027-01-15 es viernes.
      prismaMock.classSession.findMany.mockResolvedValue([
        clase('viernes-noche', '2027-01-15T23:30:00.000Z', '2027-01-16T00:30:00.000Z'),
        clase('madrugada', '2027-01-16T01:00:00.000Z', '2027-01-16T02:00:00.000Z'),
        clase('se-pasa', '2027-01-16T01:30:00.000Z', '2027-01-16T02:30:00.000Z'),
        clase('sabado', '2027-01-16T10:00:00.000Z', '2027-01-16T11:00:00.000Z'),
      ] as any)
      const res = responseMock()
      const next = jest.fn()

      await publicController.getAvailability(
        { params: { venueSlug: 'venue' }, query: { type: 'class', dateFrom: '2027-01-15', dateTo: '2027-01-16' } } as any,
        res,
        next,
      )

      expect(next).not.toHaveBeenCalled()
      expect(res.json.mock.calls[0][0].slots.map((s: any) => s.classSessionId)).toEqual(['viernes-noche', 'madrugada'])
    })
  })

  it('dashboard normalizes and forwards canonical products plus every new option', async () => {
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots').mockResolvedValue([ordinarySlot])
    const req: any = {
      params: { venueId: 'venue-1' },
      query: {
        date,
        duration: 75,
        partySize: 2,
        tableId: 'table-1',
        staffId: 'staff-1',
        productId: 'product-1',
        productIds: ['product-1,product-2', 'product-1'],
        includeFull: false,
        windowSemantics: 'base',
        includePast: true,
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await dashboardController.getAvailability(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(availability).toHaveBeenCalledWith(
      'venue-1',
      date,
      {
        duration: 75,
        partySize: 2,
        tableId: 'table-1',
        staffId: 'staff-1',
        productId: 'product-1',
        productIds: ['product-1', 'product-2'],
        includeFull: false,
        windowSemantics: 'base',
        includePast: true,
        ignoreMinNotice: true, // D110: el panel es el personal; el aviso mínimo es de las reservas en línea
      },
      settings,
      'UTC',
    )
  })

  it('dashboard reservationId replaces attacker-controlled duration, staff and products with tenant-scoped stored authority', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue({
      id: 'reservation-1',
      duration: 75,
      assignedStaffId: 'staff-stored',
      productId: 'product-stored',
      productIds: ['product-stored', 'product-second'],
      partySize: 2,
    } as any)
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots').mockResolvedValue([ordinarySlot])
    const req: any = {
      params: { venueId: 'venue-1' },
      query: {
        date,
        reservationId: 'reservation-1',
        duration: 5,
        staffId: 'staff-attacker',
        productId: 'product-attacker',
        productIds: ['product-attacker'],
        includeFull: true,
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await dashboardController.getAvailability(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith({
      where: { id: 'reservation-1', venueId: 'venue-1' },
      select: { id: true, duration: true, assignedStaffId: true, productId: true, productIds: true, partySize: true },
    })
    expect(availability).toHaveBeenCalledWith(
      'venue-1',
      date,
      {
        fixedDurationMin: 75,
        partySize: undefined,
        personasDeLaClienta: 2,
        tableId: undefined,
        staffId: 'staff-stored',
        productId: 'product-stored',
        productIds: ['product-stored', 'product-second'],
        excludeReservationId: 'reservation-1',
        includeFull: true,
        windowSemantics: undefined,
        ignoreMinNotice: true,
      },
      settings,
      'UTC',
    )
  })

  it('returns zero dashboard reschedule slots for a staff-aware historical appointment with null staff', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue({
      id: 'reservation-null-staff',
      duration: 60,
      assignedStaffId: null,
      productId: 'product-1',
      productIds: [],
    } as any)
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots')
    const res = responseMock()
    const next = jest.fn()

    await dashboardController.getAvailability(
      { params: { venueId: 'venue-1' }, query: { date, reservationId: 'reservation-null-staff' } } as any,
      res,
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect(availability).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ date, slots: [] })
  })

  it('public appointment availability forwards canonical staff-aware options and serializes FULL explicitly', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ type: 'APPOINTMENTS_SERVICE' })
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots').mockResolvedValue([ordinarySlot, fullSlot])
    const req: any = {
      params: { venueSlug: 'venue' },
      query: {
        date,
        duration: 5,
        partySize: 1,
        staffId: 'staff-1',
        productId: 'product-1',
        productIds: [' product-1,product-2 ', '', 'product-1'],
        includeFull: true,
        windowSemantics: 'base',
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.getAvailability(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(availability).toHaveBeenCalledWith(
      'venue-1',
      date,
      {
        duration: 5,
        partySize: 1,
        staffId: 'staff-1',
        productId: 'product-1',
        productIds: ['product-1', 'product-2'],
        includeFull: true,
        windowSemantics: 'base',
        personasDeLaClienta: 1,
      },
      settings,
      'UTC',
    )
    expect(res.json).toHaveBeenCalledWith({
      date,
      slots: [
        { startsAt, endsAt, available: true },
        { startsAt, endsAt, available: false, reason: 'FULL' },
      ],
    })
  })

  it.each([
    ['scalar only', { productId: 'product-1' }, ['product-1']],
    [
      'twenty canonical products',
      { productIds: Array.from({ length: 20 }, (_, index) => `product-${index}`) },
      Array.from({ length: 20 }, (_, index) => `product-${index}`),
    ],
    ['twenty-one duplicate raw products', { productIds: Array.from({ length: 21 }, () => 'product-1') }, ['product-1']],
  ])('public availability forwards canonical products for %s', async (_label, products, expectedProductIds) => {
    prismaMock.product.findFirst.mockResolvedValue({ type: 'APPOINTMENTS_SERVICE' })
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots').mockResolvedValue([ordinarySlot])
    const req: any = { params: { venueSlug: 'venue' }, query: { date, ...products } }
    const next = jest.fn()

    await publicController.getAvailability(req, responseMock(), next)

    expect(next).not.toHaveBeenCalled()
    expect(availability).toHaveBeenCalledWith(
      'venue-1',
      date,
      expect.objectContaining({ productId: expectedProductIds[0], productIds: expectedProductIds }),
      settings,
      'UTC',
    )
  })

  it.each([
    ['conflicting scalar/list', { productId: 'product-b', productIds: 'product-a,product-b' }],
    ['explicit empty list plus scalar', { productId: 'product-a', productIds: [] }],
    ['explicit empty CSV plus scalar', { productId: 'product-a', productIds: ' , ' }],
    ['more than twenty canonical products', { productIds: Array.from({ length: 21 }, (_, index) => `product-${index}`) }],
  ])('rejects public availability product identity (%s) before catalog or availability work', async (_label, products) => {
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots')
    const req: any = { params: { venueSlug: 'venue' }, query: { date, ...products } }
    const next = jest.fn()

    await publicController.getAvailability(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/coincidir|20/i) }))
    expect(prismaMock.product.findFirst).not.toHaveBeenCalled()
    expect(availability).not.toHaveBeenCalled()
  })

  it.each([
    ['scalar only', { productId: 'product-a' }, ['product-a']],
    ['matching scalar/list', { productId: 'product-a', productIds: 'product-a,product-b' }, ['product-a', 'product-b']],
    ['CSV', { productIds: 'product-b,product-a,product-b' }, ['product-b', 'product-a']],
    [
      'repeated-array CSV with whitespace and empties',
      { productIds: [' product-b, product-a ', '', 'product-c', 'product-a'] },
      ['product-b', 'product-a', 'product-c'],
    ],
    [
      'twenty canonical products',
      { productIds: Array.from({ length: 20 }, (_, index) => `product-${index}`) },
      Array.from({ length: 20 }, (_, index) => `product-${index}`),
    ],
    ['twenty-one duplicate raw products', { productIds: Array.from({ length: 21 }, () => 'product-a') }, ['product-a']],
  ])('public appointment hold persists exact canonical products for %s', async (_label, products, expectedProductIds) => {
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      scheduling: { ...settings.scheduling, capacityMode: 'pacing', pacingMaxPerSlot: null },
      publicBooking: { ...settings.publicBooking, showStaffPicker: false },
    })
    prismaMock.product.findMany.mockResolvedValue(
      expectedProductIds.map(id => ({
        id,
        type: 'APPOINTMENTS_SERVICE',
        duration: 60 / expectedProductIds.length,
        durationMinutes: null,
      })) as any,
    )
    prismaMock.productModifierGroup.findMany.mockResolvedValue([])
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
    prismaMock.slotHold.create.mockResolvedValue({
      id: 'hold-1',
      expiresAt: new Date('2026-08-21T15:10:00.000Z'),
      staffId: null,
    } as any)
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    ;(prismaMock as any).$executeRaw = jest.fn().mockResolvedValue(1)
    jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })
    const req: any = {
      params: { venueSlug: 'venue' },
      body: { startsAt, endsAt, partySize: 2, fingerprint: 'browser-1', ...products },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createHold(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).toHaveBeenCalledWith({
      data: {
        venueId: 'venue-1',
        startsAt,
        endsAt,
        productIds: expectedProductIds,
        classSessionId: null,
        staffId: null,
        heldForReservationId: null,
        windowSemantics: null,
        partySize: 2,
        expiresAt: expect.any(Date),
        fingerprint: 'browser-1',
      },
      select: { id: true, expiresAt: true, staffId: true },
    })
    expect(res.status).toHaveBeenCalledWith(201)
  })

  it('mints a base appointment hold with its server-resolved final window and assigned staff', async () => {
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      scheduling: { ...settings.scheduling, pacingMaxPerSlot: 2 },
      publicBooking: { ...settings.publicBooking, showStaffPicker: true },
    })
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    ;(prismaMock as any).$executeRaw = jest.fn().mockResolvedValue(1)
    prismaMock.product.findMany.mockResolvedValue([
      { id: 'product-1', type: 'APPOINTMENTS_SERVICE', duration: 60, durationMinutes: null },
    ] as any)
    jest.spyOn(appointmentWindowService, 'resolveAppointmentWindow').mockResolvedValue({
      startsAt,
      baseEndsAt: endsAt,
      finalEndsAt: new Date(endsAt.getTime() + 15 * 60_000),
      canonicalBaseDurationMin: 60,
      bufferAfterMin: 0,
      modifierDurationDelta: 15,
      finalDurationMin: 75,
      productIds: ['product-1'],
      modifierRows: [],
      modifierPriceDelta: new Prisma.Decimal(0),
      blockedEndsAt: new Date(endsAt.getTime() + 15 * 60_000),
    })
    jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'resolveStaffAssignment').mockResolvedValue('staff-1')
    jest.spyOn(availabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
    prismaMock.slotHold.create.mockResolvedValue({
      id: 'hold-base',
      expiresAt: new Date('2026-08-21T15:10:00.000Z'),
      staffId: 'staff-1',
    } as any)
    const req: any = {
      params: { venueSlug: 'venue' },
      body: {
        startsAt,
        endsAt,
        productIds: ['product-1'],
        partySize: 1,
        staffId: 'staff-1',
        windowSemantics: 'base',
        modifierSelections: [{ productId: 'product-1', modifierId: 'modifier-1' }],
      },
    }
    const res = responseMock()
    const next = jest.fn()

    await publicController.createHold(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        venueId: 'venue-1',
        startsAt,
        // Derivado de `endsAt`, no una fecha fija: son los 15 min de `noShowGraceMin` que el
        // servidor añade al resolver la ventana. Escrito fijo volvía a caducar con el reloj.
        endsAt: new Date(endsAt.getTime() + 15 * 60_000),
        productIds: ['product-1'],
        classSessionId: null,
        staffId: 'staff-1',
        heldForReservationId: null,
        windowSemantics: 'base',
      }),
      select: { id: true, expiresAt: true, staffId: true },
    })
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ holdId: 'hold-base', staffId: 'staff-1', ttlSeconds: 600 }))
  })

  it.each([
    ['conflicting scalar/list', { productId: 'product-b', productIds: 'product-a,product-b' }],
    ['explicit empty list plus scalar', { productId: 'product-a', productIds: [] }],
    ['explicit empty CSV plus scalar', { productId: 'product-a', productIds: ' , ' }],
    ['more than twenty canonical products', { productIds: Array.from({ length: 21 }, (_, index) => `product-${index}`) }],
  ])('rejects public hold product identity (%s) before catalog or hold writes', async (_label, products) => {
    const req: any = { params: { venueSlug: 'venue' }, body: { startsAt, endsAt, ...products } }
    const next = jest.fn()

    await publicController.createHold(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/coincidir|20/i) }))
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it('rejects an explicitly empty generic hold before any database write', async () => {
    const req: any = { params: { venueSlug: 'venue' }, body: { startsAt, endsAt, productIds: [] } }
    const next = jest.fn()

    await publicController.createHold(req, responseMock(), next)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringMatching(/producto|clase/i) }))
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.create).not.toHaveBeenCalled()
  })

  it('keeps the legacy class hold when classSessionId accompanies a scalar class productId', async () => {
    prismaMock.product.findMany.mockResolvedValue([{ id: 'class-product', type: 'CLASS' }] as any)
    prismaMock.classSession.findFirst.mockResolvedValue({ id: 'class-session-1' } as any)
    prismaMock.slotHold.create.mockResolvedValue({ id: 'class-hold', expiresAt: new Date('2026-08-21T15:10:00.000Z') } as any)
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    const req: any = {
      params: { venueSlug: 'venue' },
      body: { startsAt, endsAt, productId: 'class-product', classSessionId: 'class-session-1', partySize: 3 },
    }
    const next = jest.fn()

    await publicController.createHold(req, responseMock(), next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.classSession.findFirst).toHaveBeenCalledWith({
      where: { id: 'class-session-1', venueId: 'venue-1' },
      select: { id: true },
    })
    expect(prismaMock.slotHold.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ productIds: [], classSessionId: 'class-session-1', partySize: 3 }),
      select: { id: true, expiresAt: true },
    })
  })

  it('uses the canonical trimmed scalar throughout product-scoped CLASS availability', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ type: 'CLASS' })
    const appointmentAvailability = jest.spyOn(availabilityService, 'getAvailableSlots')
    const classAvailability = jest.spyOn(availabilityService, 'getClassSessionSlots').mockResolvedValue([
      {
        classSessionId: 'class-1',
        startsAt,
        endsAt,
        duration: 60,
        capacity: 10,
        enrolled: 3,
        remaining: 7,
        available: true,
        takenSpotIds: ['spot-1'],
        instructor: { firstName: 'Ana', lastName: 'Alfa' },
      },
    ])
    const req: any = { params: { venueSlug: 'venue' }, query: { date, productId: ' class-product ' } }
    const res = responseMock()
    const next = jest.fn()

    await publicController.getAvailability(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(prismaMock.product.findFirst).toHaveBeenCalledWith({
      where: { id: 'class-product', venueId: 'venue-1', active: true },
      select: { type: true },
    })
    expect(classAvailability).toHaveBeenCalledWith('venue-1', 'class-product', date, 100, 'UTC')
    expect(appointmentAvailability).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({
      date,
      slots: [
        {
          startsAt,
          endsAt,
          available: true,
          classSessionId: 'class-1',
          capacity: 10,
          enrolled: 3,
          remaining: 7,
          takenSpotIds: ['spot-1'],
          instructor: { firstName: 'Ana', lastName: 'Alfa' },
        },
      ],
    })
  })

  it('la clase de ese día que el alta rechazaría por anticipación no se ofrece (hz:dfe25992:D33)', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ type: 'CLASS' })
    const clase = (id: string, horas: number) => ({
      classSessionId: id,
      startsAt: new Date(Date.now() + horas * 3_600_000),
      endsAt: new Date(Date.now() + (horas + 1) * 3_600_000),
      duration: 60,
      capacity: 10,
      enrolled: 0,
      remaining: 10,
      available: true,
      takenSpotIds: [],
    })
    jest.spyOn(availabilityService, 'getClassSessionSlots').mockResolvedValue([clase('ya', 1), clase('si', 24), clase('lejos', 24 * 7 + 1)])
    jest
      .spyOn(settingsService, 'getReservationSettings')
      .mockResolvedValue({ ...settings, scheduling: { ...settings.scheduling, maxAdvanceDays: 7, minNoticeMin: 120 } })
    const res = responseMock()
    const next = jest.fn()

    await publicController.getAvailability(
      { params: { venueSlug: 'venue' }, query: { date, productId: 'class-product' } } as any,
      res,
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect((res.json as jest.Mock).mock.calls[0][0].slots.map((s: any) => s.classSessionId)).toEqual(['si'])
  })

  // hz:dfe25992:D33: al cambiar una clase se puede tocar el sábado cerrado por la noche del viernes; de él, sólo lo que la lista enseña.
  it.each([
    ['cerrado, con su horario puesto', false, true, ['madrugada']],
    ['cerrado, pero el dueño nunca tocó el horario (es el de fábrica)', false, false, ['madrugada', 'se-pasa', 'diez']],
    ['abierto: una clase fuera de horario se sigue ofreciendo', true, true, ['madrugada', 'se-pasa', 'diez']],
  ])('clases de un sábado %s', async (_nombre, abierto, puesto, esperadas) => {
    const cerrado = { enabled: false, ranges: [] }
    const operatingHours = {
      ...{ monday: cerrado, tuesday: cerrado, wednesday: cerrado, thursday: cerrado, sunday: cerrado },
      friday: { enabled: true, ranges: [{ open: '18:00', close: '02:00' }] },
      saturday: abierto ? { enabled: true, ranges: [{ open: '18:00', close: '20:00' }] } : cerrado,
    }
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      scheduling: { ...settings.scheduling, minNoticeMin: 0, maxAdvanceDays: 0 },
      operatingHours,
    } as any)
    prismaMock.reservationSettings.findUnique.mockResolvedValue({ operatingHours: puesto ? operatingHours : null } as any)
    prismaMock.product.findFirst.mockResolvedValue({ type: 'CLASS' })
    const clase = (classSessionId: string, desde: string, hasta: string) => ({
      ...{ classSessionId, duration: 60, capacity: 10, enrolled: 0, remaining: 10, available: true, takenSpotIds: [] },
      startsAt: new Date(desde),
      endsAt: new Date(hasta),
    })
    jest
      .spyOn(availabilityService, 'getClassSessionSlots')
      .mockResolvedValue([
        clase('madrugada', '2027-01-16T01:00:00.000Z', '2027-01-16T02:00:00.000Z'),
        clase('se-pasa', '2027-01-16T01:30:00.000Z', '2027-01-16T02:30:00.000Z'),
        clase('diez', '2027-01-16T10:00:00.000Z', '2027-01-16T11:00:00.000Z'),
      ])
    const res = responseMock()
    const next = jest.fn()

    await publicController.getAvailability(
      { params: { venueSlug: 'venue' }, query: { date: '2027-01-16', productId: 'class-product' } } as any,
      res,
      next,
    )

    expect(next).not.toHaveBeenCalled()
    expect((res.json as jest.Mock).mock.calls[0][0].slots.map((s: any) => s.classSessionId)).toEqual(esperadas)
  })

  it('public reschedule preserves stored duration/current staff and canonical persisted products', async () => {
    const reservation = {
      id: 'reservation-1',
      venueId: 'venue-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      duration: 75,
      productId: 'product-1',
      productIds: ['product-1', 'product-2'],
      assignedStaffId: 'staff-1',
      partySize: 3,
      classSessionId: null,
      venue: { timezone: 'UTC' },
    } as any
    jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(reservation)
    const availability = jest.spyOn(availabilityService, 'getAvailableSlots').mockResolvedValue([ordinarySlot])
    const req: any = { params: { venueSlug: 'venue', cancelSecret: fijo('secret') }, query: { date, duration: 5, fixedDurationMin: 5 } }
    const res = responseMock()
    const next = jest.fn()

    await publicController.getRescheduleAvailability(req, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(availability).toHaveBeenCalledWith(
      'venue-1',
      date,
      {
        productId: 'product-1',
        productIds: ['product-1', 'product-2'],
        staffId: 'staff-1',
        excludeReservationId: 'reservation-1',
        fixedDurationMin: 75,
        personasDeLaClienta: 3, // sólo cuenta en una reserva de mesa (hz:dfe25992:D22)
      },
      settings,
      'UTC',
    )
    expect(res.json).toHaveBeenCalledWith({ date, slots: [{ startsAt, endsAt, available: true }] })
  })

  it('public venue info omits paid staff capabilities after a non-exempt RESERVATIONS downgrade', async () => {
    jest.spyOn(basePlanService, 'venueHasFeatureAccess').mockResolvedValue(false)
    jest.spyOn(ecommerceCapability, 'canVenueChargeOnline').mockResolvedValue(false)
    prismaMock.venue.findFirst.mockResolvedValue({
      id: 'venue-1',
      name: 'Venue',
      slug: 'venue',
      logo: null,
      type: 'SERVICES',
      timezone: 'UTC',
    } as any)
    prismaMock.venue.findUnique.mockResolvedValue({
      name: 'Venue',
      slug: 'venue',
      logo: null,
      logoFull: null,
      heroImageUrl: null,
      primaryColor: null,
      reservationBranding: null,
      type: 'SERVICES',
      address: null,
      phone: null,
      whatsappContactMode: 'DISABLED',
      products: [],
    } as any)
    const res = responseMock()
    const next = jest.fn()

    await publicController.getVenueInfo({ params: { venueSlug: 'venue' } } as any, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(basePlanService.venueHasFeatureAccess).toHaveBeenCalledTimes(1)
    expect(basePlanService.venueHasFeatureAccess).toHaveBeenCalledWith('venue-1', 'RESERVATIONS')
    const payload = res.json.mock.calls[0][0]
    expect(payload).not.toHaveProperty('appointmentWindowSemantics')
    expect(payload).not.toHaveProperty('staffSelection')
  })

  // hz:341cde6e:D1: la página suma estas duraciones para buscar horas; si a un servicio le faltaba la suya, buscaba menos de lo que se reserva
  // y cada intento chocaba con «la duración cambió».
  it('public venue info manda la duración con la que de verdad se reserva cada servicio de cita', async () => {
    jest.spyOn(basePlanService, 'venueHasFeatureAccess').mockResolvedValue(false)
    jest.spyOn(ecommerceCapability, 'canVenueChargeOnline').mockResolvedValue(false)
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-1', name: 'Venue', slug: 'venue', type: 'SERVICES', timezone: 'UTC' } as any)
    const servicio = (id: string, duration: number | null, durationMinutes: number | null, type = 'APPOINTMENTS_SERVICE') => ({
      id,
      type,
      duration,
      durationMinutes,
      upfrontPolicy: null,
      modifierGroups: [],
      productStaff: [],
    })
    prismaMock.venue.findUnique.mockResolvedValue({
      name: 'Venue',
      slug: 'venue',
      whatsappContactMode: 'DISABLED',
      products: [
        servicio('propia', 30, 90),
        servicio('la-otra', null, 45),
        servicio('ninguna', null, null),
        servicio('clase', null, null, 'CLASS'),
      ],
    } as any)
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      scheduling: { ...settings.scheduling, defaultDurationMin: 75 },
      payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    } as any)
    const res = responseMock()
    const next = jest.fn()

    await publicController.getVenueInfo({ params: { venueSlug: 'venue' } } as any, res, next)

    expect(next).not.toHaveBeenCalled()
    const { products } = res.json.mock.calls[0][0]
    expect(products.map((p: any) => [p.id, p.duration])).toEqual([
      ['propia', 30],
      ['la-otra', 45],
      ['ninguna', 75],
      ['clase', null],
    ])
    expect(products[0]).not.toHaveProperty('durationMinutes')
  })

  it('public venue info publica la política de cancelación con lista blanca (y null si los ajustes vienen parciales)', async () => {
    jest.spyOn(basePlanService, 'venueHasFeatureAccess').mockResolvedValue(false)
    jest.spyOn(ecommerceCapability, 'canVenueChargeOnline').mockResolvedValue(false)
    prismaMock.venue.findFirst.mockResolvedValue({
      id: 'venue-1',
      name: 'Venue',
      slug: 'venue',
      logo: null,
      type: 'SERVICES',
      timezone: 'UTC',
    } as any)
    prismaMock.venue.findUnique.mockResolvedValue({
      id: 'venue-1',
      name: 'Venue',
      slug: 'venue',
      logo: null,
      logoFull: null,
      heroImageUrl: null,
      primaryColor: null,
      reservationBranding: null,
      type: 'SERVICES',
      address: null,
      phone: null,
      whatsappContactMode: 'DISABLED',
      products: [],
    } as any)

    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      cancellation: {
        allowCustomerCancel: true,
        minHoursBeforeStart: 12,
        forfeitDeposit: true,
        noShowFeePercent: 50,
        creditRefundMode: 'TIME_BASED',
        creditFreeRefundHoursBefore: 24,
        creditLateRefundPercent: 0,
        creditNoShowRefund: false,
        allowCustomerReschedule: true,
      },
    })
    const res = responseMock()
    await publicController.getVenueInfo({ params: { venueSlug: 'venue' } } as any, res, jest.fn())
    expect(res.json.mock.calls[0][0].cancellationPolicy).toEqual({
      allowCustomerCancel: true,
      minHoursBeforeStart: 12,
      forfeitDeposit: true,
      creditRefundMode: 'TIME_BASED',
      creditFreeRefundHoursBefore: 24,
      creditLateRefundPercent: 0,
    })

    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue(settings)
    const res2 = responseMock()
    await publicController.getVenueInfo({ params: { venueSlug: 'venue' } } as any, res2, jest.fn())
    expect(res2.json.mock.calls[0][0].cancellationPolicy).toBeNull()
  })

  // hz:0e9fdf20:D1 (R4): la página de su cita abre aunque el negocio ya no reciba reservas en línea.
  it('public venue info con las reservas en línea apagadas: 200 con lo mínimo, sin catálogo, precios ni horarios', async () => {
    jest.spyOn(settingsService, 'getReservationSettings').mockResolvedValue({
      ...settings,
      publicBooking: { ...settings.publicBooking, enabled: false },
    } as any)
    prismaMock.venue.findFirst.mockResolvedValue({
      id: 'venue-1',
      name: 'Venue',
      slug: 'venue',
      logo: null,
      type: 'SERVICES',
      timezone: null,
      website: null,
      phone: '5550000000',
    } as any)
    const res = responseMock()
    const next = jest.fn()

    await publicController.getVenueInfo({ params: { venueSlug: 'venue' } } as any, res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({
      name: 'Venue',
      slug: 'venue',
      phone: '5550000000',
      timezone: 'America/Mexico_City',
      products: [],
      publicBooking: { enabled: false },
      canCharge: false,
    })
    // Ni siquiera lee el catálogo.
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })
  // ---- Reserva de clases en línea: los 409 traen código y el GET de una reserva de clase trae su ficha ----
  describe('reserva de clase: 409 con código y GET con ficha', () => {
    const preparaPost = (opts: { enrolled: bigint; layoutConfig?: unknown; taken?: { spotIds: string[] }[] }) => {
      prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'class-hold', startsAt, endsAt } as any)
      prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
      prismaMock.$queryRaw
        .mockResolvedValueOnce([
          { id: 'class-session-1', productId: 'class-product', startsAt, endsAt, duration: 60, capacity: 10, status: 'SCHEDULED' },
        ] as any)
        .mockResolvedValueOnce([{ total: opts.enrolled }] as any)
      prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
      prismaMock.product.findFirst.mockResolvedValue({
        type: 'CLASS',
        active: true,
        layoutConfig: opts.layoutConfig ?? null,
        requireCreditForBooking: false,
        price: new Prisma.Decimal(0),
        upfrontPolicy: 'at_venue',
        name: 'Lagree',
      } as any)
      prismaMock.reservation.findMany.mockResolvedValue((opts.taken ?? []) as any)
      jest.spyOn(ecommerceCapability, 'resolveChargeableStripeMerchant').mockResolvedValue(null)
    }
    const reqPost = (extra: Record<string, unknown> = {}): any => ({
      params: { venueSlug: 'venue' },
      headers: {},
      body: {
        startsAt,
        endsAt,
        duration: 60,
        partySize: 1,
        productId: 'class-product',
        classSessionId: 'class-session-1',
        holdId: 'class-hold',
        ...extra,
      },
    })

    it('clase llena ⇒ 409 CLASS_FULL con details.available y el mismo mensaje de siempre', async () => {
      preparaPost({ enrolled: 10n })
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(reqPost(), res, next)

      expect(res.json).not.toHaveBeenCalled()
      expect(next.mock.calls[0][0]).toMatchObject({
        statusCode: 409,
        code: 'CLASS_FULL',
        details: { available: 0 },
        message: 'No hay suficientes lugares disponibles. Disponibles: 0, solicitados: 1',
      })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('clase con pago obligatorio y sin Stripe: la nota de cobro va a notas internas, no a las peticiones de la clienta (hz:cf6cbc51:D7)', async () => {
      preparaPost({ enrolled: 1n })
      prismaMock.product.findFirst.mockResolvedValue({
        type: 'CLASS',
        active: true,
        layoutConfig: null,
        requireCreditForBooking: false,
        price: new Prisma.Decimal(250),
        upfrontPolicy: 'required',
        name: 'Lagree',
      } as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockResolvedValue({ id: 'res-class', confirmationCode: 'RES-C', status: 'CONFIRMED' } as any)

      await publicController.createReservation(reqPost({ specialRequests: 'Tengo una lesión de rodilla' }), responseMock(), jest.fn())

      expect(prismaMock.reservation.create).toHaveBeenCalledTimes(1)
      const data = prismaMock.reservation.create.mock.calls[0][0].data as any
      expect(data.specialRequests).toBe('Tengo una lesión de rodilla')
      expect(data.internalNotes).toContain('[PAY-AT-VENUE]')
      expect(Number(data.depositAmount)).toBe(250)
      expect(data.depositStatus).toBeNull()
    })

    it('lugar tomado ⇒ 409 SPOTS_TAKEN con details.takenSpotIds', async () => {
      preparaPost({
        enrolled: 1n,
        layoutConfig: {
          spots: [
            { id: 'A1', enabled: true },
            { id: 'A2', enabled: true },
            { id: 'A3', enabled: true },
          ],
        },
        taken: [{ spotIds: ['A1', 'B9'] }],
      })
      const res = responseMock()
      const next = jest.fn()

      await publicController.createReservation(reqPost({ spotIds: ['A1', 'A2'] }), res, next)

      expect(res.json).not.toHaveBeenCalled()
      expect(next.mock.calls[0][0]).toMatchObject({
        statusCode: 409,
        code: 'SPOTS_TAKEN',
        details: { takenSpotIds: ['A1'] },
        message: 'El lugar A1 ya está ocupado: elige otro.',
      })
    })

    const baseReservation = {
      id: 'res-1',
      venueId: 'venue-1',
      confirmationCode: 'RES-1',
      status: 'CONFIRMED',
      startsAt: new Date(Date.now() + 48 * 60 * 60_000),
      endsAt: new Date(Date.now() + 49 * 60 * 60_000),
      duration: 60,
      partySize: 1,
      guestName: 'Ana',
      venue: { name: 'Venue', slug: 'venue', timezone: 'UTC' },
      product: { id: 'class-product', name: 'Lagree', price: null },
      assignedStaff: null,
      table: null,
      productIds: [],
      productId: 'class-product',
    }
    const preparaGet = (reservation: any) => {
      jest.spyOn(reservationService, 'getReservationByCancelSecret').mockResolvedValue(reservation)
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.reservationModifier.findMany.mockResolvedValue([])
      prismaMock.product.findMany.mockResolvedValue([])
    }

    it('GET de una reserva de clase trae className, instructorName y los spotIds guardados (aunque el mapa haya cambiado)', async () => {
      preparaGet({ ...baseReservation, classSessionId: 'class-session-1', spotIds: ['A1', 'Z7'] })
      prismaMock.classSession.findUnique.mockResolvedValue({ assignedStaff: { firstName: 'Fer', lastName: 'Gómez' } } as any)
      // El mapa vigente del producto ya no tiene A1 ni Z7: no se vuelve a consultar.
      prismaMock.product.findFirst.mockResolvedValue({ layoutConfig: { spots: [{ id: 'B1', enabled: true }] } } as any)
      const req: any = { params: { venueSlug: 'venue', cancelSecret: fijo('secret') } }
      const res = responseMock()
      const next = jest.fn()

      await publicController.getReservation(req, res, next)

      expect(next).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          classSessionId: 'class-session-1',
          className: 'Lagree',
          instructorName: 'Fer Gómez',
          spotIds: ['A1', 'Z7'],
        }),
      )
    })

    it('GET de una clase sin coach ⇒ instructorName null', async () => {
      preparaGet({ ...baseReservation, classSessionId: 'class-session-1', spotIds: [] })
      prismaMock.classSession.findUnique.mockResolvedValue({ assignedStaff: null } as any)
      const res = responseMock()

      await publicController.getReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') } } as any, res, jest.fn())

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ className: 'Lagree', instructorName: null, spotIds: [] }))
    })

    it('GET de una cita NO trae esos campos', async () => {
      preparaGet({ ...baseReservation, classSessionId: null, spotIds: [] })
      const res = responseMock()

      await publicController.getReservation({ params: { venueSlug: 'venue', cancelSecret: fijo('secret') } } as any, res, jest.fn())

      const body = res.json.mock.calls[0][0]
      expect(body).not.toHaveProperty('className')
      expect(body).not.toHaveProperty('instructorName')
      expect(body).not.toHaveProperty('spotIds')
    })
  })
})
