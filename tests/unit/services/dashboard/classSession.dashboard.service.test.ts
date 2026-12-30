// El guard de ventas por sucursal (venueSalesGuard) NO es el objeto de esta suite:
// se prueba en tests/unit/services/venueSalesGuard.test.ts. Sin este mock, cada
// servicio de venta consulta venue.salesEnabled contra un prismaMock que no lo define.
// hz:79185340:D6: la vigencia desde la primera clase se prueba contra la base real; aquí sólo importa quién la recalcula.
jest.mock('@/services/customers/clienteVivo', () => ({ exigirClienteVivo: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/credits/vigenciaDesdePrimeraClase', () => ({
  ...jest.requireActual('@/services/credits/vigenciaDesdePrimeraClase'),
  recalcularVigenciaDeReservas: jest.fn(async () => undefined),
}))
// Con qué entró cada persona se prueba contra Postgres (integration/classSession/lista-de-la-clase).
jest.mock('@/services/reservation/conQueEntro', () => ({
  PARA_SABER_CON_QUE_ENTRO: { depositStatus: true, depositAmount: true, checkedInAt: true, statusLog: true },
  horaDeLlegada: jest.fn(() => null),
  conQueEntraron: jest.fn(async (_venueId: string, personas: { id: string }[]) => new Map(personas.map(p => [p.id, { kind: 'NONE' }]))),
}))
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

// Quitar a un asistente ES cancelar su reserva: el camino real se prueba en tests/integration/classSession/quitar-asistente.test.ts.
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/dashboard/reservation.dashboard.service'),
  cancelReservation: jest.fn(),
}))

jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

// hz:6ecaa6e1:D2: los avisos a la clienta se prueban en tests/unit/services/reservation/avisosDeClase.test.ts; aquí, sólo a quién se llaman.
jest.mock('@/services/reservation/avisosDeClase', () => ({
  __esModule: true,
  avisarClaseMovida: jest.fn().mockResolvedValue(undefined),
  avisarClaseCancelada: jest.fn().mockResolvedValue(undefined),
  avisarDecisionDelDeposito: jest.fn().mockResolvedValue(undefined),
}))

// La devolución se prueba contra la base real (integration/reservations/deposito-en-linea-clase); aquí, cuánto se le espera.
jest.mock('@/services/payments/devolucionDelDeposito', () => ({
  ...jest.requireActual('@/services/payments/devolucionDelDeposito'),
  devolverDepositoPedido: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/services/dashboard/appointmentStaffAssignment.service', () => ({
  ...jest.requireActual('@/services/dashboard/appointmentStaffAssignment.service'),
  assertOrganizationStaffAvailability: jest.fn(),
  lockAppointmentVenue: jest.fn(),
}))

import {
  getClassSession,
  getClassSessions,
  createClassSession,
  createClassSessionsBulk,
  updateClassSession,
  cancelClassSession,
  addAttendee,
  removeAttendee,
} from '@/services/dashboard/classSession.dashboard.service'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { recalcularVigenciaDeReservas } from '@/services/credits/vigenciaDesdePrimeraClase'
import { publishPushNotification } from '@/communication/rabbitmq/gcal-push-consumer'
import { cancelReservation } from '@/services/dashboard/reservation.dashboard.service'
import { assertOrganizationStaffAvailability, lockAppointmentVenue } from '@/services/dashboard/appointmentStaffAssignment.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import * as passCapacity from '@/services/aggregators/passCapacity.service'
import { avisarClaseCancelada, avisarClaseMovida, avisarDecisionDelDeposito } from '@/services/reservation/avisosDeClase'
import { devolverDepositoPedido } from '@/services/payments/devolucionDelDeposito'

// ---- Constants ----

const VENUE_ID = 'venue-001'
const SESSION_ID = 'sess-001'
const PRODUCT_ID = 'prod-001'
const STAFF_ID = 'staff-001'
const RESERVATION_ID = 'res-001'
const ORGANIZATION_ID = 'org-001'

const availabilityMock = assertOrganizationStaffAvailability as jest.MockedFunction<typeof assertOrganizationStaffAvailability>
const lockAppointmentVenueMock = lockAppointmentVenue as jest.MockedFunction<typeof lockAppointmentVenue>
const publishMock = publishPushNotification as jest.MockedFunction<typeof publishPushNotification>
const logActionMock = logAction as jest.MockedFunction<typeof logAction>

// ---- Helpers ----

const makeReservation = (overrides: Record<string, any> = {}) => ({
  id: RESERVATION_ID,
  venueId: VENUE_ID,
  classSessionId: SESSION_ID,
  confirmationCode: 'RES-ABC123',
  status: 'CONFIRMED',
  partySize: 2,
  guestName: 'Ana Lopez',
  guestPhone: '+525551234567',
  guestEmail: null,
  specialRequests: null,
  customer: null,
  ...overrides,
})

const makeSession = (overrides: Record<string, any> = {}) => ({
  id: SESSION_ID,
  venueId: VENUE_ID,
  productId: PRODUCT_ID,
  capacity: 10,
  status: 'SCHEDULED',
  startsAt: new Date('2026-03-01T10:00:00Z'),
  endsAt: new Date('2026-03-01T11:00:00Z'),
  duration: 60,
  assignedStaffId: null,
  internalNotes: null,
  createdById: STAFF_ID,
  createdAt: new Date('2026-02-24T00:00:00Z'),
  updatedAt: new Date('2026-02-24T00:00:00Z'),
  product: { id: PRODUCT_ID, name: 'Yoga Class', price: 200, duration: 60, maxParticipants: 10 },
  assignedStaff: null,
  createdBy: { id: STAFF_ID, firstName: 'Admin', lastName: 'User' },
  reservations: [
    {
      id: 'res-a',
      partySize: 2,
      status: 'CONFIRMED',
      confirmationCode: 'RES-AAA001',
      guestName: 'Maria',
      guestPhone: null,
      guestEmail: null,
      specialRequests: null,
      customer: null,
    },
    {
      id: 'res-b',
      partySize: 3,
      status: 'CONFIRMED',
      confirmationCode: 'RES-BBB002',
      guestName: 'Carlos',
      guestPhone: null,
      guestEmail: null,
      specialRequests: null,
      customer: null,
    },
  ],
  ...overrides,
})

const makeLockedSession = (overrides: Record<string, any> = {}) => ({
  id: SESSION_ID,
  startsAt: new Date('2026-03-01T10:00:00Z'),
  endsAt: new Date('2026-03-01T11:00:00Z'),
  duration: 60,
  capacity: 10,
  status: 'SCHEDULED',
  assignedStaffId: null,
  internalNotes: null,
  ...overrides,
})

// ============================================================
// getClassSession
// ============================================================

describe('ClassSession Dashboard Service', () => {
  beforeEach(() => {
    prismaMock.aggregatorConnection.findMany.mockResolvedValue([]) // negocio sin pases
    prismaMock.product.findFirst.mockReset()
    prismaMock.staffVenue.findFirst.mockReset()
    prismaMock.classSession.findFirst.mockReset()
    prismaMock.classSession.findMany.mockReset()
    prismaMock.classSession.create.mockReset()
    prismaMock.classSession.update.mockReset()
    prismaMock.reservation.aggregate.mockReset()
    prismaMock.$queryRaw.mockReset()
    prismaMock.reservationSettings.findUnique.mockReset()
    prismaMock.googleCalendarConnection.findFirst.mockReset()
    prismaMock.calendarSyncOutbox.create.mockReset()
    availabilityMock.mockReset().mockResolvedValue(undefined)
    lockAppointmentVenueMock.mockReset().mockResolvedValue(undefined)
    publishMock.mockReset().mockResolvedValue(undefined)
    logActionMock.mockReset()
    prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
    prismaMock.reservationSettings.findUnique.mockResolvedValue({
      googleCalendarPushEnabled: false,
      googleCalendarDualWrite: false,
    })
    prismaMock.googleCalendarConnection.findFirst.mockResolvedValue(null)
    prismaMock.calendarSyncOutbox.create.mockResolvedValue({ id: 'outbox-default' })
    prismaMock.venue.findUnique.mockReset()
    // Los casos existentes no ejecutan la consulta real de pases; los de «pases» la sobrescriben con mockResolvedValueOnce.
    jest.spyOn(passCapacity, 'passesForSessions').mockResolvedValue(null)
  })

  describe('getClassSession', () => {
    beforeEach(() => {
      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.reservation.count.mockResolvedValue(0)
      prismaMock.reservation.groupBy.mockReset().mockResolvedValue([])
    })
    const conPase = (overrides: Record<string, any> = {}) =>
      makeSession({
        reservations: [
          { ...makeSession().reservations[0], id: 'res-pase', aggregatorBooking: { id: 'b1', provider: 'TOTALPASS' }, ...overrides },
          makeSession().reservations[1],
        ],
      })

    it('la reserva de pase trae su visita y si espera al estudio; la propia trae passVisit null', async () => {
      const deadlineAt = new Date('2026-03-01T11:30:00Z')
      prismaMock.classSession.findFirst.mockResolvedValue(conPase())
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'visita-1',
          reservationId: 'res-pase',
          status: 'PENDING',
          deadlineAt,
          confirmMode: 'ON_VENUE_CHECKIN',
          lastError: null,
          connectionStatus: 'ACTIVE',
          provider: 'TOTALPASS',
        },
      ])

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(result.reservations.find((r: any) => r.id === 'res-pase')?.passVisit).toEqual({
        id: 'visita-1',
        status: 'PENDING',
        deadlineAt,
        awaitingVenue: true,
        lastError: null,
      })
      expect(result.reservations.find((r: any) => r.id === 'res-b')?.passVisit).toBeNull()
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    })

    it('en modo AUTO o con la reserva ya en CHECKED_IN, la visita viaja pero no espera al estudio', async () => {
      const deadlineAt = new Date('2026-03-01T11:30:00Z')
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)

      prismaMock.classSession.findFirst.mockResolvedValueOnce(conPase())
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'v',
          reservationId: 'res-pase',
          status: 'PENDING',
          deadlineAt,
          confirmMode: 'AUTO',
          lastError: 'No pudimos comunicarnos con TotalPass; lo reintentamos.',
        },
      ])
      const auto = await getClassSession(VENUE_ID, SESSION_ID)
      expect(auto.reservations[0].passVisit?.awaitingVenue).toBe(false)
      expect(auto.reservations[0].passVisit?.lastError).toBe('No pudimos comunicarnos con TotalPass; lo reintentamos.')

      prismaMock.classSession.findFirst.mockResolvedValueOnce(conPase({ status: 'CHECKED_IN' }))
      prismaMock.$queryRaw.mockResolvedValueOnce([
        {
          id: 'v',
          reservationId: 'res-pase',
          status: 'EXPIRED',
          deadlineAt,
          confirmMode: 'ON_VENUE_CHECKIN',
          lastError: 'venció antes de validar',
        },
      ])
      const tarde = await getClassSession(VENUE_ID, SESSION_ID)
      expect(tarde.reservations[0].passVisit).toEqual({
        id: 'v',
        status: 'EXPIRED',
        deadlineAt,
        awaitingVenue: false,
        lastError: 'venció antes de validar',
      })
    })

    it('visita PENDING con la conexión revocada y sin lastError: dice que la conexión no está activa; con ACTIVE, null', async () => {
      const deadlineAt = new Date('2026-03-01T11:30:00Z')
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
      const fila = (connectionStatus: string, provider = 'TOTALPASS') => ({
        id: 'v',
        reservationId: 'res-pase',
        status: 'PENDING',
        deadlineAt,
        confirmMode: 'AUTO',
        lastError: null,
        connectionStatus,
        provider,
      })

      prismaMock.classSession.findFirst.mockResolvedValueOnce(conPase({ status: 'CHECKED_IN' }))
      prismaMock.$queryRaw.mockResolvedValueOnce([fila('REVOKED')])
      const revocada = await getClassSession(VENUE_ID, SESSION_ID)
      expect(revocada.reservations[0].passVisit?.lastError).toBe(
        'La conexión con TotalPass no está activa: revísala en el panel, en Configuración › Integraciones › Pases.',
      )
      expect(revocada.reservations[0].passVisit?.awaitingVenue).toBe(false)

      prismaMock.classSession.findFirst.mockResolvedValueOnce(conPase({ status: 'CHECKED_IN' }))
      prismaMock.$queryRaw.mockResolvedValueOnce([fila('PAUSED', 'WELLHUB')])
      const pausada = await getClassSession(VENUE_ID, SESSION_ID)
      expect(pausada.reservations[0].passVisit?.lastError).toBe(
        'La conexión con Wellhub no está activa: revísala en el panel, en Configuración › Integraciones › Pases.',
      )

      prismaMock.classSession.findFirst.mockResolvedValueOnce(conPase({ status: 'CHECKED_IN' }))
      prismaMock.$queryRaw.mockResolvedValueOnce([fila('ACTIVE')])
      const activa = await getClassSession(VENUE_ID, SESSION_ID)
      expect(activa.reservations[0].passVisit?.lastError).toBeNull()
    })

    it('sin reservas de pase no consulta visitas', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
      expect(result.reservations.every((r: any) => r.passVisit === null)).toBe(true)
    })

    it('should return session with enrolled and available computed fields', async () => {
      const session = makeSession()
      prismaMock.classSession.findFirst.mockResolvedValue(session)

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(prismaMock.classSession.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: SESSION_ID, venueId: VENUE_ID } }),
      )
      // enrolled = 2 + 3 = 5
      expect(result.enrolled).toBe(5)
      // available = 10 - 5 = 5
      expect(result.available).toBe(5)
      expect(result.id).toBe(SESSION_ID)
    })

    it('D4 · trae noShows aparte (para «Sí llegó») sin tocar reservations ni enrolled', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      const faltas = [
        {
          id: 'res-ns',
          confirmationCode: 'RES-NNN003',
          partySize: 1,
          guestName: null,
          guestPhone: null,
          customer: { id: 'c-1', firstName: 'Ana', lastName: 'Gómez', phone: null },
          noShowAt: new Date('2026-03-01T10:15:00Z'),
          status: 'NO_SHOW',
          aggregatorBooking: { id: 'b-1', provider: 'TOTALPASS' }, // falta de pase: se etiqueta y no lleva «Sí llegó»
        },
      ]
      prismaMock.reservation.findMany.mockResolvedValueOnce(faltas)
      prismaMock.reservation.count.mockResolvedValueOnce(1)

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(result.noShows).toEqual(faltas.map(f => ({ ...f, arrivedAt: null, access: { kind: 'NONE' } })))
      expect(result.noShowsTotal).toBe(1)
      expect(result.enrolled).toBe(5) // igual que antes: las apps viejas cuentan con reservations/enrolled
      expect(result.available).toBe(5)
      expect(result.reservations.map((r: any) => r.id)).toEqual(['res-a', 'res-b'])
      const args = prismaMock.reservation.findMany.mock.calls[0][0]
      expect(args.where).toEqual({ venueId: VENUE_ID, classSessionId: SESSION_ID, status: 'NO_SHOW' })
      expect(args.take).toBe(500)
      expect(Object.keys(args.select).sort()).toEqual(
        [
          'aggregatorBooking',
          'checkedInAt',
          'confirmationCode',
          'customer',
          'depositAmount',
          'depositStatus',
          'guestName',
          'guestPhone',
          'id',
          'noShowAt',
          'partySize',
          'status',
          'statusLog',
        ].sort(),
      )
      expect(args.select.aggregatorBooking).toEqual({ select: { id: true, provider: true } })
    })

    it('🔴 hallazgo #3: noShowsTotal es el conteo EXACTO (mismo where), aunque la lista traiga menos: nunca una lista parcial como completa', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      const quinientas = Array.from({ length: 500 }, (_, i) => ({ id: `res-ns-${i}`, status: 'NO_SHOW' }))
      prismaMock.reservation.findMany.mockResolvedValueOnce(quinientas as any)
      prismaMock.reservation.count.mockResolvedValueOnce(501)

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(result.noShows).toHaveLength(500)
      expect(result.noShowsTotal).toBe(501) // el cliente puede decir «y 1 más»
      expect(prismaMock.reservation.count).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID, classSessionId: SESSION_ID, status: 'NO_SHOW' },
      })
      expect(result.enrolled).toBe(5) // reservations/enrolled no cambian
    })

    it('el anticipo sólo sirve para decidir con qué entró: no sale en la respuesta (hz:99e19f75:D14)', async () => {
      const [primera] = makeSession().reservations
      prismaMock.classSession.findFirst.mockResolvedValue(
        makeSession({ reservations: [{ ...primera, depositStatus: 'PAID', depositAmount: 250 }] }),
      )
      const [r] = (await getClassSession(VENUE_ID, SESSION_ID)).reservations
      expect(r).toHaveProperty('access')
      expect(r).not.toHaveProperty('depositStatus')
      expect(r).not.toHaveProperty('depositAmount')
      expect(r).not.toHaveProperty('statusLog')
    })

    it('should return enrolled=0 and available=capacity when no active reservations', async () => {
      const session = makeSession({ reservations: [] })
      prismaMock.classSession.findFirst.mockResolvedValue(session)

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(result.enrolled).toBe(0)
      expect(result.available).toBe(10)
    })

    it('trae passes en el detalle, con la zona del venue (una zona vacía cae a Ciudad de México)', async () => {
      const session = makeSession()
      prismaMock.classSession.findFirst.mockResolvedValue(session)
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: '' } as any)
      const spy = jest
        .spyOn(passCapacity, 'passesForSessions')
        .mockResolvedValueOnce(new Map([[SESSION_ID, { taken: 1, cap: 3, sessionCap: 2 }]]))

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(result.passes).toEqual({ taken: 1, cap: 3, sessionCap: 2 })
      expect(spy).toHaveBeenCalledWith(VENUE_ID, [session], 'America/Mexico_City')
    })

    it('el detalle trae passes: null cuando el venue no tiene conexión de pases', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' } as any)
      const spy = jest.spyOn(passCapacity, 'passesForSessions').mockResolvedValueOnce(null)

      const result = await getClassSession(VENUE_ID, SESSION_ID)

      expect(result.passes).toBeNull()
      expect(spy).toHaveBeenCalledWith(VENUE_ID, expect.any(Array), 'America/Tijuana')
    })

    it('should throw NotFoundError when session not found', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(null)

      await expect(getClassSession(VENUE_ID, SESSION_ID)).rejects.toThrow(NotFoundError)
      await expect(getClassSession(VENUE_ID, SESSION_ID)).rejects.toThrow('Sesión no encontrada')
    })
  })

  // ============================================================
  // getClassSessions — «Pases: X de Y» (Plan 2a, Tarea 6)
  // ============================================================

  describe('getClassSessions', () => {
    const range = { dateFrom: new Date('2030-01-11'), dateTo: new Date('2030-01-11') } as any
    beforeEach(() => prismaMock.reservation.groupBy.mockReset().mockResolvedValue([]))

    it('agrega passes por sesión cuando hay una conexión de pases activa (una sola llamada, sin N+1)', async () => {
      const spy = jest
        .spyOn(passCapacity, 'passesForSessions')
        .mockResolvedValueOnce(new Map([['s1', { taken: 1, cap: 3, sessionCap: null }]]))
      prismaMock.classSession.findMany.mockResolvedValueOnce([
        {
          id: 's1',
          productId: PRODUCT_ID,
          status: 'SCHEDULED',
          capacity: 10,
          startsAt: new Date('2030-01-11T15:00:00Z'),
          reservations: [{ partySize: 1, aggregatorBooking: { id: 'b' } }],
        },
        {
          id: 's3',
          productId: PRODUCT_ID,
          status: 'SCHEDULED',
          capacity: 10,
          startsAt: new Date('2030-01-11T17:00:00Z'),
          reservations: [],
        },
      ] as any)

      const out = await getClassSessions(VENUE_ID, range, 'America/Mexico_City')

      expect(out[0].passes).toEqual({ taken: 1, cap: 3, sessionCap: null })
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith(VENUE_ID, expect.arrayContaining([expect.objectContaining({ id: 's1' })]), 'America/Mexico_City')
    })

    it('una sesión que no está en el mapa (p. ej. cancelada o sin liga) ⇒ passes: null', async () => {
      jest.spyOn(passCapacity, 'passesForSessions').mockResolvedValueOnce(new Map([['s1', { taken: 0, cap: 2, sessionCap: null }]]))
      prismaMock.classSession.findMany.mockResolvedValueOnce([
        {
          id: 's1',
          productId: PRODUCT_ID,
          status: 'SCHEDULED',
          capacity: 10,
          startsAt: new Date('2030-01-11T15:00:00Z'),
          reservations: [],
        },
        {
          id: 's2',
          productId: PRODUCT_ID,
          status: 'CANCELLED',
          capacity: 10,
          startsAt: new Date('2030-01-11T17:00:00Z'),
          reservations: [],
        },
      ] as any)

      const out = await getClassSessions(VENUE_ID, range, 'America/Mexico_City')

      expect(out[0].passes).toEqual({ taken: 0, cap: 2, sessionCap: null })
      expect(out[1].passes).toBeNull()
    })

    it('sin conexión de pases ⇒ passes: null en todas', async () => {
      jest.spyOn(passCapacity, 'passesForSessions').mockResolvedValueOnce(null)
      prismaMock.classSession.findMany.mockResolvedValueOnce([
        { id: 's1', productId: PRODUCT_ID, status: 'SCHEDULED', capacity: 10, startsAt: new Date(), reservations: [] },
      ] as any)

      const out = await getClassSessions(VENUE_ID, range, 'America/Mexico_City')

      expect(out[0].passes).toBeNull()
    })

    it('sigue calculando enrolled y available igual', async () => {
      jest.spyOn(passCapacity, 'passesForSessions').mockResolvedValueOnce(null)
      prismaMock.classSession.findMany.mockResolvedValueOnce([
        {
          id: 's1',
          productId: PRODUCT_ID,
          status: 'SCHEDULED',
          capacity: 10,
          startsAt: new Date(),
          reservations: [{ partySize: 2, aggregatorBooking: null }],
        },
      ] as any)

      const out = await getClassSessions(VENUE_ID, range, 'America/Mexico_City')

      expect(out[0]).toMatchObject({ enrolled: 2, available: 8 })
    })

    it('hz:2d212ea6:D4 · las «Completada» van en `completedSeats`, con una sola consulta, sin tocar enrolled ni available', async () => {
      jest.spyOn(passCapacity, 'passesForSessions').mockResolvedValueOnce(null)
      const clase = { productId: PRODUCT_ID, status: 'SCHEDULED', capacity: 40, startsAt: new Date(), reservations: [] }
      prismaMock.classSession.findMany.mockResolvedValueOnce([
        { ...clase, id: 's1' },
        { ...clase, id: 's2', reservations: [{ partySize: 1, aggregatorBooking: null }] },
      ] as any)
      prismaMock.reservation.groupBy.mockResolvedValueOnce([{ classSessionId: 's1', _sum: { partySize: 12 } }] as any)

      const out = await getClassSessions(VENUE_ID, range, 'America/Mexico_City')

      expect(out[0]).toMatchObject({ enrolled: 0, available: 40, completedSeats: 12 })
      expect(out[1]).toMatchObject({ enrolled: 1, available: 39, completedSeats: 0 })
      expect(prismaMock.reservation.groupBy).toHaveBeenCalledTimes(1)
      expect(prismaMock.reservation.groupBy).toHaveBeenCalledWith({
        by: ['classSessionId'],
        where: { venueId: VENUE_ID, classSessionId: { in: ['s1', 's2'] }, status: 'COMPLETED' },
        _sum: { partySize: true },
      })
    })

    it('el include pide sólo reservas vivas y el id y proveedor de su reserva de pase', async () => {
      prismaMock.classSession.findMany.mockResolvedValueOnce([] as any)

      await getClassSessions(VENUE_ID, range, 'America/Mexico_City')

      const include = (prismaMock.classSession.findMany.mock.calls[0][0] as any).include
      expect(include.reservations.where).toEqual({ status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } })
      expect(include.reservations.select.aggregatorBooking).toEqual({ select: { id: true, provider: true } })
    })
  })

  // ============================================================
  // createClassSession
  // ============================================================

  describe('createClassSession', () => {
    // Use a date 30 days in the future so the past-time guard doesn't trip the test
    // as wall-clock advances. Picks 10:00–11:00 UTC on day+30.
    const futureDay = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10)
    const createDto = {
      productId: PRODUCT_ID,
      startsAt: `${futureDay}T10:00:00Z`,
      endsAt: `${futureDay}T11:00:00Z`,
      capacity: 10,
      assignedStaffId: undefined,
      internalNotes: undefined,
    }

    it('should create session successfully when product is CLASS type', async () => {
      const product = { id: PRODUCT_ID, type: 'CLASS', maxParticipants: 20 }
      const createdSession = makeSession()

      prismaMock.product.findFirst.mockResolvedValue(product)
      prismaMock.classSession.create.mockResolvedValue(createdSession)

      const result = await createClassSession(VENUE_ID, createDto as any, STAFF_ID)

      expect(prismaMock.product.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: PRODUCT_ID, venueId: VENUE_ID } }))
      expect(prismaMock.classSession.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            venueId: VENUE_ID,
            productId: PRODUCT_ID,
            capacity: 10,
            createdById: STAFF_ID,
          }),
        }),
      )
      expect(result).toEqual(createdSession)
    })

    it('should calculate duration from startsAt and endsAt', async () => {
      const product = { id: PRODUCT_ID, type: 'CLASS', maxParticipants: 20 }
      prismaMock.product.findFirst.mockResolvedValue(product)
      prismaMock.classSession.create.mockResolvedValue(makeSession())

      await createClassSession(VENUE_ID, createDto as any, STAFF_ID)

      expect(prismaMock.classSession.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            duration: 60, // 60 minutes between 10:00 and 11:00
          }),
        }),
      )
    })

    it('should throw NotFoundError when product not found', async () => {
      prismaMock.product.findFirst.mockResolvedValue(null)

      await expect(createClassSession(VENUE_ID, createDto as any, STAFF_ID)).rejects.toThrow(NotFoundError)
      await expect(createClassSession(VENUE_ID, createDto as any, STAFF_ID)).rejects.toThrow('Producto no encontrado')
      expect(prismaMock.classSession.create).not.toHaveBeenCalled()
    })

    it('should throw BadRequestError when product type is not CLASS', async () => {
      const product = { id: PRODUCT_ID, type: 'SERVICE', maxParticipants: null }
      prismaMock.product.findFirst.mockResolvedValue(product)

      await expect(createClassSession(VENUE_ID, createDto as any, STAFF_ID)).rejects.toThrow(BadRequestError)
      await expect(createClassSession(VENUE_ID, createDto as any, STAFF_ID)).rejects.toThrow('El producto debe ser de tipo Clase')
      expect(prismaMock.classSession.create).not.toHaveBeenCalled()
    })

    it('retries atomically, re-reads active staff context, and emits post-commit effects once', async () => {
      const assignedDto = { ...createDto, assignedStaffId: STAFF_ID }
      const firstSession = makeSession({ id: 'session-attempt-1', assignedStaffId: STAFF_ID })
      const committedSession = makeSession({ id: 'session-attempt-2', assignedStaffId: STAFF_ID })

      prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS', maxParticipants: 20 })
      prismaMock.staffVenue.findFirst
        .mockResolvedValueOnce({ id: 'sv-1', venue: { organizationId: 'org-attempt-1' } })
        .mockResolvedValueOnce({ id: 'sv-2', venue: { organizationId: 'org-attempt-2' } })
      prismaMock.classSession.create.mockResolvedValueOnce(firstSession).mockResolvedValueOnce(committedSession)
      prismaMock.reservationSettings.findUnique.mockResolvedValue({
        googleCalendarPushEnabled: true,
        googleCalendarDualWrite: false,
      })
      prismaMock.googleCalendarConnection.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where.scope === 'STAFF_PERSONAL' ? { id: 'conn-staff' } : null),
      )
      prismaMock.calendarSyncOutbox.create.mockImplementation(({ data }: any) => Promise.resolve({ id: `outbox-${data.classSessionId}` }))

      let attempt = 0
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      const result = await createClassSession(VENUE_ID, assignedDto as any, STAFF_ID)

      expect(result).toEqual(committedSession)
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
      expect(prismaMock.$transaction).toHaveBeenNthCalledWith(1, expect.any(Function), {
        isolationLevel: 'Serializable',
        timeout: 10_000,
      })
      expect(prismaMock.product.findFirst).toHaveBeenCalledTimes(2)
      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledTimes(2)
      expect(prismaMock.staffVenue.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, staffId: STAFF_ID, active: true, staff: { active: true } },
          select: expect.objectContaining({ venue: { select: { organizationId: true } } }),
        }),
      )
      expect(availabilityMock.mock.calls.map(([, args]) => args.organizationId)).toEqual(['org-attempt-1', 'org-attempt-2'])
      expect(prismaMock.calendarSyncOutbox.create).toHaveBeenCalledTimes(2)
      expect(publishMock).toHaveBeenCalledTimes(1)
      expect(publishMock).toHaveBeenCalledWith(['outbox-session-attempt-2'])
      expect(logActionMock).toHaveBeenCalledTimes(1)
      expect(lockAppointmentVenueMock).not.toHaveBeenCalled()
      expect(prismaMock.productStaff.findMany).not.toHaveBeenCalled()
      expect(prismaMock.staffSchedule.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.staffScheduleException.findMany).not.toHaveBeenCalled()
    })

    it('rejects inactive local staff before availability or insertion', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS', maxParticipants: 20 })
      prismaMock.staffVenue.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where.active === true && where.staff?.active === true ? null : { id: 'inactive-membership' }),
      )
      prismaMock.classSession.create.mockResolvedValue(makeSession())

      await expect(createClassSession(VENUE_ID, { ...createDto, assignedStaffId: STAFF_ID } as any, STAFF_ID)).rejects.toThrow(
        'El staff asignado no pertenece a este negocio',
      )

      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, staffId: STAFF_ID, active: true, staff: { active: true } },
        }),
      )
      expect(availabilityMock).not.toHaveBeenCalled()
      expect(prismaMock.classSession.create).not.toHaveBeenCalled()
    })

    it('defensively rejects a non-positive interval before insertion', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS', maxParticipants: 20 })
      prismaMock.classSession.create.mockResolvedValue(makeSession())

      await expect(createClassSession(VENUE_ID, { ...createDto, endsAt: `${futureDay}T09:00:00Z` } as any, STAFF_ID)).rejects.toThrow(
        'La hora de inicio debe ser anterior a la hora de fin',
      )

      expect(prismaMock.classSession.create).not.toHaveBeenCalled()
    })
  })

  // ============================================================
  // createClassSessionsBulk
  // ============================================================

  describe('createClassSessionsBulk', () => {
    const recurrenceDay = new Date(Date.now() + 60 * 86_400_000)
    const startDate = recurrenceDay.toISOString().slice(0, 10)
    const firstStartsAt = new Date(`${startDate}T10:00:00Z`)
    const secondStartsAt = new Date(firstStartsAt.getTime() + 7 * 86_400_000)
    const bulkDto = {
      productId: PRODUCT_ID,
      startDate,
      startTime: '10:00',
      endTime: '11:00',
      weekdays: [firstStartsAt.getUTCDay()],
      occurrences: 2,
      capacity: 10,
      assignedStaffId: STAFF_ID,
      internalNotes: null,
    }

    it('retries the whole batch, re-reads the skip set, and returns only committed rows', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS' })
      prismaMock.staffVenue.findFirst
        .mockResolvedValueOnce({ id: 'sv-1', venue: { organizationId: 'org-attempt-1' } })
        .mockResolvedValueOnce({ id: 'sv-2', venue: { organizationId: 'org-attempt-2' } })
      prismaMock.classSession.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ startsAt: firstStartsAt }])

      let attempt = 0
      prismaMock.classSession.create.mockImplementation(({ data }: any) =>
        Promise.resolve({
          id: `attempt-${attempt}-${data.startsAt.toISOString()}`,
          startsAt: data.startsAt,
          endsAt: data.endsAt,
        }),
      )
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      const result = await createClassSessionsBulk(VENUE_ID, bulkDto as any, STAFF_ID, 'UTC')

      expect(result).toEqual({
        created: [
          {
            id: `attempt-2-${secondStartsAt.toISOString()}`,
            startsAt: secondStartsAt,
            endsAt: new Date(secondStartsAt.getTime() + 60 * 60_000),
          },
        ],
        count: 1,
        skipped: 1,
      })
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
      expect(prismaMock.$transaction).toHaveBeenNthCalledWith(1, expect.any(Function), {
        isolationLevel: 'Serializable',
        timeout: 10_000,
      })
      expect(prismaMock.product.findFirst).toHaveBeenCalledTimes(2)
      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledTimes(2)
      expect(prismaMock.staffVenue.findFirst).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, staffId: STAFF_ID, active: true, staff: { active: true } },
        }),
      )
      expect(prismaMock.classSession.findMany).toHaveBeenCalledTimes(2)
      expect(availabilityMock.mock.calls.map(([, args]) => args.organizationId)).toEqual([
        'org-attempt-1',
        'org-attempt-1',
        'org-attempt-2',
      ])
      expect(availabilityMock).toHaveBeenLastCalledWith(
        prismaMock,
        expect.objectContaining({
          staffId: STAFF_ID,
          startsAt: secondStartsAt,
          endsAt: new Date(secondStartsAt.getTime() + 60 * 60_000),
          checkedAt: expect.any(Date),
        }),
      )
      expect(logActionMock).toHaveBeenCalledTimes(1)
      expect(logActionMock).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ created: 1, skipped: 1 }) }))
      expect(lockAppointmentVenueMock).not.toHaveBeenCalled()
      expect(prismaMock.productStaff.findMany).not.toHaveBeenCalled()
      expect(prismaMock.staffSchedule.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.staffScheduleException.findMany).not.toHaveBeenCalled()
    })

    it('validates every assigned interval before any insert or outbox work', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS' })
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', venue: { organizationId: ORGANIZATION_ID } })
      prismaMock.classSession.findMany.mockResolvedValue([])
      availabilityMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new ConflictError('staff busy'))
      prismaMock.reservationSettings.findUnique.mockResolvedValue({
        googleCalendarPushEnabled: true,
        googleCalendarDualWrite: false,
      })
      prismaMock.googleCalendarConnection.findFirst.mockResolvedValue({ id: 'conn-staff' })
      prismaMock.classSession.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 'should-not-exist', startsAt: data.startsAt, endsAt: data.endsAt }),
      )

      await expect(createClassSessionsBulk(VENUE_ID, bulkDto as any, STAFF_ID, 'UTC')).rejects.toThrow('staff busy')

      expect(availabilityMock).toHaveBeenCalledTimes(2)
      expect(prismaMock.classSession.create).not.toHaveBeenCalled()
      expect(prismaMock.calendarSyncOutbox.create).not.toHaveBeenCalled()
      expect(publishMock).not.toHaveBeenCalled()
      expect(logActionMock).not.toHaveBeenCalled()
    })

    it('preserves missing-product error precedence over malformed recurrence input', async () => {
      prismaMock.product.findFirst.mockResolvedValue(null)

      await expect(createClassSessionsBulk(VENUE_ID, { ...bulkDto, startDate: 'not-a-date' } as any, STAFF_ID, 'UTC')).rejects.toThrow(
        'Producto no encontrado',
      )

      expect(prismaMock.product.findFirst).toHaveBeenCalledTimes(1)
      expect(prismaMock.classSession.findMany).not.toHaveBeenCalled()
    })

    it('preserves inactive-membership error precedence over malformed recurrence input', async () => {
      prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS' })
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)

      await expect(createClassSessionsBulk(VENUE_ID, { ...bulkDto, startDate: 'not-a-date' } as any, STAFF_ID, 'UTC')).rejects.toThrow(
        'El staff asignado no pertenece a este negocio',
      )

      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, staffId: STAFF_ID, active: true, staff: { active: true } },
        }),
      )
      expect(prismaMock.classSession.findMany).not.toHaveBeenCalled()
    })

    it('re-filters past candidates and reapplies the occurrence cap on retry', async () => {
      jest.useFakeTimers()
      const firstDate = '2030-01-07'
      const secondDate = '2030-01-08'
      const firstStart = new Date(`${firstDate}T10:00:00Z`)
      const secondStart = new Date(`${secondDate}T10:00:00Z`)
      jest.setSystemTime(new Date(`${firstDate}T09:59:30Z`))

      try {
        prismaMock.product.findFirst.mockResolvedValue({ id: PRODUCT_ID, type: 'CLASS' })
        prismaMock.classSession.findMany.mockResolvedValue([])
        let attempt = 0
        prismaMock.classSession.create.mockImplementation(({ data }: any) =>
          Promise.resolve({ id: `attempt-${attempt}`, startsAt: data.startsAt, endsAt: data.endsAt }),
        )
        prismaMock.$transaction.mockImplementation(async (callback: any) => {
          attempt += 1
          const result = await callback(prismaMock)
          if (attempt === 1) {
            jest.setSystemTime(new Date(`${firstDate}T10:01:30Z`))
            throw { code: 'P2034' }
          }
          return result
        })

        const promise = createClassSessionsBulk(
          VENUE_ID,
          {
            ...bulkDto,
            startDate: firstDate,
            weekdays: [firstStart.getUTCDay(), secondStart.getUTCDay()],
            occurrences: 1,
            assignedStaffId: null,
          } as any,
          STAFF_ID,
          'UTC',
        )
        const [result] = await Promise.all([promise, jest.runAllTimersAsync()])
        expect(result).toMatchObject({
          count: 1,
          skipped: 0,
          created: [{ id: 'attempt-2', startsAt: secondStart }],
        })

        expect(prismaMock.product.findFirst).toHaveBeenCalledTimes(2)
        expect(prismaMock.classSession.findMany).toHaveBeenCalledTimes(2)
        expect(prismaMock.classSession.findMany).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({ where: expect.objectContaining({ startsAt: { gte: firstStart, lte: firstStart } }) }),
        )
        expect(prismaMock.classSession.findMany).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ where: expect.objectContaining({ startsAt: { gte: secondStart, lte: secondStart } }) }),
        )
        expect(prismaMock.classSession.create).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({ data: expect.objectContaining({ startsAt: secondStart }) }),
        )
      } finally {
        jest.useRealTimers()
      }
    })
  })

  // ============================================================
  // updateClassSession
  // ============================================================

  describe('updateClassSession', () => {
    beforeEach(() => {
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession()])
    })

    // hz:6ecaa6e1:D2: mover la HORA de una clase que todavía no empieza le avisa a cada clienta que se movió con ella.
    describe('aviso a la clienta (hz:6ecaa6e1:D2)', () => {
      const futuro = (h: number) => new Date(Date.now() + h * 3_600_000)
      const movidaMock = avisarClaseMovida as jest.MockedFunction<typeof avisarClaseMovida>
      beforeEach(() => {
        movidaMock.mockClear()
        prismaMock.reservation.count.mockResolvedValue(0)
      })

      it('mover el inicio de una clase futura avisa a las reservas que se movieron, con la hora de antes y la nueva', async () => {
        const antes = futuro(24)
        const nueva = futuro(6)
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ startsAt: antes, endsAt: new Date(antes.getTime() + 3_600_000) })])
        prismaMock.classSession.update.mockResolvedValue(makeSession({ startsAt: nueva, endsAt: new Date(antes.getTime() + 3_600_000) }))
        prismaMock.reservation.updateManyAndReturn.mockResolvedValue([{ id: 'res-a' }, { id: 'res-b' }] as any)

        await updateClassSession(VENUE_ID, SESSION_ID, { startsAt: nueva.toISOString() } as any)

        expect(prismaMock.reservation.updateManyAndReturn).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ venueId: VENUE_ID, classSessionId: SESSION_ID }),
            select: { id: true },
          }),
        )
        // El aviso lleva la marca que esta edición puso en las reservas (Codex r1 #2).
        const marca = prismaMock.reservation.updateManyAndReturn.mock.calls[0][0].data.classTimeChangedAt
        expect(marca).toBeInstanceOf(Date)
        expect(movidaMock).toHaveBeenCalledWith({ venueId: VENUE_ID, reservationIds: ['res-a', 'res-b'], antes, nueva, marca })
        // hz:79185340:D6: la vigencia desde la primera clase sigue a la clase, con todas sus reservas.
        expect(recalcularVigenciaDeReservas).toHaveBeenCalledWith(prismaMock, { venueId: VENUE_ID, classSessionId: SESSION_ID })
      })

      it('cambiar sólo el fin, la capacidad o corregir una clase que ya pasó no avisa', async () => {
        const inicio = futuro(24)
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ startsAt: inicio, endsAt: new Date(inicio.getTime() + 3_600_000) })])
        prismaMock.classSession.update.mockResolvedValue(
          makeSession({ startsAt: inicio, endsAt: new Date(inicio.getTime() + 2 * 3_600_000) }),
        )
        prismaMock.reservation.updateManyAndReturn.mockResolvedValue([{ id: 'res-a' }] as any)
        jest.mocked(recalcularVigenciaDeReservas).mockClear()
        await updateClassSession(VENUE_ID, SESSION_ID, { endsAt: new Date(inicio.getTime() + 2 * 3_600_000).toISOString() } as any)
        expect(recalcularVigenciaDeReservas).not.toHaveBeenCalled() // el fin no cuenta para la vigencia (hz:79185340:D6)

        // La clase de marzo ya pasó: corregir su hora no le avisa a nadie, pero la vigencia sí la sigue (también «No llegó»).
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession()])
        prismaMock.classSession.update.mockResolvedValue(makeSession({ startsAt: new Date('2026-03-01T10:30:00Z') }))
        await updateClassSession(VENUE_ID, SESSION_ID, { startsAt: '2026-03-01T10:30:00Z' } as any)
        expect(recalcularVigenciaDeReservas).toHaveBeenCalledTimes(1)

        expect(movidaMock).not.toHaveBeenCalled()
        // Ninguna marca las reservas: cancelar después sigue con la política del negocio (Codex r1 #4). Pasar el inicio a una hora
        // que ya pasó BORRA la marca de una edición anterior.
        const datos = prismaMock.reservation.updateManyAndReturn.mock.calls.map(([args]: any[]) => args.data)
        expect(datos[0]).not.toHaveProperty('classTimeChangedAt')
        expect(datos[1].classTimeChangedAt).toBeNull()
      })

      // Decisión A del founder (8-dic): correr a más tarde una clase que ya empezó SÍ cuenta (Codex r4 #2 y #4).
      it('correr a más tarde una clase que ya empezó la marca y avisa', async () => {
        const empezo = futuro(-0.5)
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ startsAt: empezo, endsAt: futuro(0.5) })])
        prismaMock.classSession.update.mockResolvedValue(makeSession({ startsAt: futuro(1), endsAt: futuro(2) }))
        prismaMock.reservation.updateManyAndReturn.mockResolvedValue([{ id: 'res-a' }] as any)

        await updateClassSession(VENUE_ID, SESSION_ID, { startsAt: futuro(1).toISOString(), endsAt: futuro(2).toISOString() } as any)

        const marca = prismaMock.reservation.updateManyAndReturn.mock.calls[0][0].data.classTimeChangedAt
        expect(marca).toBeInstanceOf(Date)
        expect(movidaMock).toHaveBeenCalledWith(expect.objectContaining({ reservationIds: ['res-a'], antes: empezo, marca }))
      })

      it('si el guardado falla no avisa', async () => {
        const antes = futuro(24)
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ startsAt: antes, endsAt: new Date(antes.getTime() + 3_600_000) })])
        prismaMock.classSession.update.mockResolvedValue(
          makeSession({ startsAt: futuro(6), endsAt: new Date(antes.getTime() + 3_600_000) }),
        )
        prismaMock.reservation.updateManyAndReturn.mockRejectedValueOnce(Object.assign(new Error('no_overlap'), { code: '23P01' }))

        await expect(updateClassSession(VENUE_ID, SESSION_ID, { startsAt: futuro(6).toISOString() } as any)).rejects.toThrow(ConflictError)
        expect(movidaMock).not.toHaveBeenCalled()
      })
    })

    it('should update session fields successfully', async () => {
      const updatedSession = makeSession({ capacity: 15 })

      prismaMock.reservation.aggregate.mockResolvedValue({ _sum: { partySize: 5 } })
      prismaMock.classSession.update.mockResolvedValue(updatedSession)

      const result = await updateClassSession(VENUE_ID, SESSION_ID, { capacity: 15 } as any)

      expect(prismaMock.classSession.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: SESSION_ID },
          data: expect.objectContaining({ capacity: 15 }),
        }),
      )
      expect(result).toEqual(updatedSession)
    })

    it('should update startsAt, endsAt and recalculate duration', async () => {
      prismaMock.classSession.update.mockResolvedValue(makeSession())

      await updateClassSession(VENUE_ID, SESSION_ID, {
        startsAt: '2026-03-01T09:00:00Z',
        endsAt: '2026-03-01T10:30:00Z',
      } as any)

      expect(prismaMock.classSession.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            startsAt: new Date('2026-03-01T09:00:00Z'),
            endsAt: new Date('2026-03-01T10:30:00Z'),
            duration: 90,
          }),
        }),
      )
    })

    it('should throw NotFoundError when session not found', async () => {
      prismaMock.$queryRaw.mockResolvedValue([])

      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 15 } as any)).rejects.toThrow(NotFoundError)
      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 15 } as any)).rejects.toThrow('Sesión no encontrada')
    })

    it('should throw BadRequestError when session is CANCELLED', async () => {
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ status: 'CANCELLED' })])

      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 15 } as any)).rejects.toThrow(BadRequestError)
      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 15 } as any)).rejects.toThrow(
        'No se puede modificar una sesión cancelada',
      )
      expect(prismaMock.classSession.update).not.toHaveBeenCalled()
    })

    it('should throw BadRequestError when reducing capacity below current enrollment', async () => {
      // 8 people currently enrolled
      prismaMock.reservation.aggregate.mockResolvedValue({ _sum: { partySize: 8 } })

      // Trying to reduce to 5 which is below 8 enrolled
      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 5 } as any)).rejects.toThrow(BadRequestError)
      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 5 } as any)).rejects.toThrow('No se puede reducir la capacidad a 5')
    })

    it('should allow reducing capacity down to exact enrollment count', async () => {
      // 5 people enrolled
      prismaMock.reservation.aggregate.mockResolvedValue({ _sum: { partySize: 5 } })
      prismaMock.classSession.update.mockResolvedValue(makeSession({ capacity: 5 }))

      // Reducing to exactly 5 (equal to enrolled) should succeed
      const result = await updateClassSession(VENUE_ID, SESSION_ID, { capacity: 5 } as any)
      expect(result).toBeDefined()
      expect(prismaMock.classSession.update).toHaveBeenCalled()
    })

    it('tenant-locks first and validates time-only changes for the existing active staff', async () => {
      const events: string[] = []
      const locked = makeLockedSession({ assignedStaffId: STAFF_ID })
      const updated = makeSession({
        startsAt: new Date('2026-03-01T10:30:00Z'),
        endsAt: locked.endsAt,
        duration: 30,
        assignedStaffId: STAFF_ID,
      })
      prismaMock.$queryRaw.mockImplementation(async () => {
        events.push('lock')
        return [locked]
      })
      prismaMock.staffVenue.findFirst.mockImplementation(async () => {
        events.push('membership')
        return { id: 'sv-1', venue: { organizationId: ORGANIZATION_ID } }
      })
      availabilityMock.mockImplementation(async () => {
        events.push('availability')
      })
      prismaMock.classSession.update.mockImplementation(async () => {
        events.push('update')
        return updated
      })

      await updateClassSession(VENUE_ID, SESSION_ID, { startsAt: '2026-03-01T10:30:00Z' } as any)

      expect(events.slice(0, 4)).toEqual(['lock', 'membership', 'availability', 'update'])
      const lockQuery = prismaMock.$queryRaw.mock.calls[0][0] as any
      expect(lockQuery.sql).toContain('FROM "ClassSession"')
      expect(lockQuery.sql).toContain('AND "venueId" = ?')
      expect(lockQuery.sql).toContain('FOR UPDATE')
      expect(lockQuery.values).toEqual([SESSION_ID, VENUE_ID])
      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { venueId: VENUE_ID, staffId: STAFF_ID, active: true, staff: { active: true } },
        }),
      )
      expect(availabilityMock).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({
          organizationId: ORGANIZATION_ID,
          staffId: STAFF_ID,
          startsAt: new Date('2026-03-01T10:30:00Z'),
          endsAt: locked.endsAt,
          checkedAt: expect.any(Date),
          excludeClassSessionId: SESSION_ID,
        }),
      )
      expect(prismaMock.classSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ startsAt: new Date('2026-03-01T10:30:00Z'), duration: 30 }) }),
      )
      expect(lockAppointmentVenueMock).not.toHaveBeenCalled()
      expect(prismaMock.productStaff.findMany).not.toHaveBeenCalled()
      expect(prismaMock.staffSchedule.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.staffScheduleException.findMany).not.toHaveBeenCalled()
    })

    it('derives an end-only duration from the freshly locked start', async () => {
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ startsAt: new Date('2026-03-01T09:30:00Z') })])
      prismaMock.classSession.update.mockResolvedValue(makeSession())

      await updateClassSession(VENUE_ID, SESSION_ID, { endsAt: '2026-03-01T12:00:00Z' } as any)

      expect(prismaMock.classSession.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ endsAt: new Date('2026-03-01T12:00:00Z'), duration: 150 }),
        }),
      )
    })

    it('re-reads the opposite endpoint after retry and emits outbox effects once', async () => {
      const lockedRows = [
        makeLockedSession({ endsAt: new Date('2026-03-01T12:00:00Z'), assignedStaffId: STAFF_ID }),
        makeLockedSession({ endsAt: new Date('2026-03-01T13:00:00Z'), assignedStaffId: STAFF_ID }),
      ]
      let attempt = 0
      prismaMock.$queryRaw.mockImplementation(async () => [lockedRows[attempt - 1]])
      prismaMock.staffVenue.findFirst
        .mockResolvedValueOnce({ id: 'sv-1', venue: { organizationId: 'org-attempt-1' } })
        .mockResolvedValueOnce({ id: 'sv-2', venue: { organizationId: 'org-attempt-2' } })
      prismaMock.classSession.update.mockImplementation(({ data }: any) =>
        Promise.resolve(
          makeSession({
            id: `updated-attempt-${attempt}`,
            startsAt: data.startsAt,
            endsAt: lockedRows[attempt - 1].endsAt,
            duration: data.duration,
            assignedStaffId: STAFF_ID,
          }),
        ),
      )
      prismaMock.reservationSettings.findUnique.mockResolvedValue({
        googleCalendarPushEnabled: true,
        googleCalendarDualWrite: false,
      })
      prismaMock.googleCalendarConnection.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where.scope === 'STAFF_PERSONAL' ? { id: 'conn-staff' } : null),
      )
      prismaMock.calendarSyncOutbox.create.mockImplementation(({ data }: any) => Promise.resolve({ id: `outbox-${data.classSessionId}` }))
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      const result = await updateClassSession(VENUE_ID, SESSION_ID, { startsAt: '2026-03-01T11:30:00Z' } as any)

      expect(result.id).toBe('updated-attempt-2')
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
      expect(prismaMock.classSession.update).toHaveBeenCalledTimes(2)
      expect(prismaMock.classSession.update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ data: expect.objectContaining({ duration: 30 }) }),
      )
      expect(prismaMock.classSession.update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ data: expect.objectContaining({ duration: 90 }) }),
      )
      expect(availabilityMock.mock.calls.map(([, args]) => args.organizationId)).toEqual(['org-attempt-1', 'org-attempt-2'])
      expect(prismaMock.calendarSyncOutbox.create).toHaveBeenCalledTimes(2)
      expect(publishMock).toHaveBeenCalledTimes(1)
      expect(publishMock).toHaveBeenCalledWith(['outbox-updated-attempt-2'])
      // El rastro vive dentro de la tx: el intento 1 se revierte (mock: 2 escrituras), no hay logAction post-commit.
      expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(2)
      expect(logActionMock).not.toHaveBeenCalled()
    })

    it('rejects an interval inverted by a concurrent partial-end update after retry', async () => {
      const lockedRows = [
        makeLockedSession({ endsAt: new Date('2026-03-01T13:00:00Z') }),
        makeLockedSession({ endsAt: new Date('2026-03-01T11:00:00Z') }),
      ]
      let attempt = 0
      prismaMock.$queryRaw.mockImplementation(async () => [lockedRows[attempt - 1]])
      prismaMock.classSession.update.mockResolvedValue(makeSession())
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      await expect(updateClassSession(VENUE_ID, SESSION_ID, { startsAt: '2026-03-01T12:00:00Z' } as any)).rejects.toThrow(
        'La hora de inicio debe ser anterior a la hora de fin',
      )

      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
      expect(prismaMock.classSession.update).toHaveBeenCalledTimes(1)
      expect(publishMock).not.toHaveBeenCalled()
      expect(logActionMock).not.toHaveBeenCalled()
    })

    it.each([
      ['not-found', null, 'Sesión no encontrada'],
      ['cancelled', makeLockedSession({ status: 'CANCELLED' }), 'No se puede modificar una sesión cancelada'],
    ])('re-runs %s validation against the second locked state', async (_label, secondState, expectedMessage) => {
      let attempt = 0
      prismaMock.$queryRaw.mockImplementation(async () => (attempt === 1 ? [makeLockedSession()] : secondState ? [secondState] : []))
      prismaMock.classSession.update.mockResolvedValue(makeSession({ internalNotes: 'first attempt' }))
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      await expect(updateClassSession(VENUE_ID, SESSION_ID, { internalNotes: 'retry me' } as any)).rejects.toThrow(expectedMessage)

      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(2)
      expect(prismaMock.classSession.update).toHaveBeenCalledTimes(1)
      expect(logActionMock).not.toHaveBeenCalled()
    })

    it('re-counts enrollment on retry before reducing capacity', async () => {
      let attempt = 0
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession()])
      prismaMock.reservation.aggregate.mockResolvedValueOnce({ _sum: { partySize: 5 } }).mockResolvedValueOnce({ _sum: { partySize: 8 } })
      prismaMock.classSession.update.mockResolvedValue(makeSession({ capacity: 6 }))
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      await expect(updateClassSession(VENUE_ID, SESSION_ID, { capacity: 6 } as any)).rejects.toThrow('No se puede reducir la capacidad a 6')

      expect(prismaMock.reservation.aggregate).toHaveBeenCalledTimes(2)
      expect(prismaMock.classSession.update).toHaveBeenCalledTimes(1)
      expect(logActionMock).not.toHaveBeenCalled()
    })

    it('re-validates existing-staff membership on a time-change retry', async () => {
      let attempt = 0
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ assignedStaffId: STAFF_ID })])
      prismaMock.staffVenue.findFirst
        .mockResolvedValueOnce({ id: 'sv-1', venue: { organizationId: ORGANIZATION_ID } })
        .mockResolvedValueOnce(null)
      prismaMock.classSession.update.mockResolvedValue(makeSession({ assignedStaffId: STAFF_ID }))
      prismaMock.$transaction.mockImplementation(async (callback: any) => {
        attempt += 1
        const result = await callback(prismaMock)
        if (attempt === 1) throw { code: 'P2034' }
        return result
      })

      await expect(updateClassSession(VENUE_ID, SESSION_ID, { endsAt: '2026-03-01T12:00:00Z' } as any)).rejects.toThrow(
        'El staff asignado no pertenece a este negocio',
      )

      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledTimes(2)
      expect(availabilityMock).toHaveBeenCalledTimes(1)
      expect(prismaMock.classSession.update).toHaveBeenCalledTimes(1)
    })

    it('validates a newly assigned staff member and excludes the session from conflicts', async () => {
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ assignedStaffId: null })])
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', venue: { organizationId: ORGANIZATION_ID } })
      prismaMock.classSession.update.mockResolvedValue(makeSession({ assignedStaffId: STAFF_ID }))

      await updateClassSession(VENUE_ID, SESSION_ID, { assignedStaffId: STAFF_ID } as any)

      expect(availabilityMock).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({
          organizationId: ORGANIZATION_ID,
          staffId: STAFF_ID,
          startsAt: new Date('2026-03-01T10:00:00Z'),
          endsAt: new Date('2026-03-01T11:00:00Z'),
          excludeClassSessionId: SESSION_ID,
        }),
      )
      expect(prismaMock.classSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ assignedStaffId: STAFF_ID }) }),
      )
    })

    it('skips personal conflict validation for metadata-only updates', async () => {
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ assignedStaffId: STAFF_ID })])
      availabilityMock.mockRejectedValue(new ConflictError('legacy conflict'))
      prismaMock.classSession.update.mockResolvedValue(makeSession({ assignedStaffId: STAFF_ID, internalNotes: 'updated' }))

      const result = await updateClassSession(VENUE_ID, SESSION_ID, { internalNotes: 'updated' } as any)

      expect(result.internalNotes).toBe('updated')
      expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
      expect(availabilityMock).not.toHaveBeenCalled()
    })

    it('clears staff without running membership or personal conflict validation', async () => {
      prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ assignedStaffId: STAFF_ID })])
      availabilityMock.mockRejectedValue(new ConflictError('legacy conflict'))
      prismaMock.classSession.update.mockResolvedValue(makeSession({ assignedStaffId: null }))

      const result = await updateClassSession(VENUE_ID, SESSION_ID, { assignedStaffId: null } as any)

      expect(result.assignedStaffId).toBeNull()
      expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
      expect(availabilityMock).not.toHaveBeenCalled()
      expect(prismaMock.classSession.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ assignedStaffId: null }) }),
      )
    })

    describe('rastro del cambio de coach (pago por servicio, spec §6.6)', () => {
      it('escribe el ActivityLog DENTRO de la transacción con actor y antes/después', async () => {
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession({ assignedStaffId: 'staff-a' })])
        prismaMock.classSession.update.mockResolvedValue(makeSession({ assignedStaffId: 'staff-b' }))
        prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv', venue: { organizationId: 'org' } })
        await updateClassSession(VENUE_ID, SESSION_ID, { assignedStaffId: 'staff-b' } as any, 'actor-1')
        expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
          data: expect.objectContaining({
            staffId: 'actor-1',
            action: 'CLASS_SESSION_UPDATED',
            entityId: SESSION_ID,
            data: expect.objectContaining({
              antes: expect.objectContaining({ assignedStaffId: 'staff-a' }),
              despues: expect.objectContaining({ assignedStaffId: 'staff-b' }),
            }),
          }),
        })
        expect(logActionMock).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'CLASS_SESSION_UPDATED' }))
      })
      it('sin actor (llamadas viejas) sigue funcionando y deja staffId null', async () => {
        prismaMock.$queryRaw.mockResolvedValue([makeLockedSession()])
        prismaMock.classSession.update.mockResolvedValue(makeSession({ capacity: 15 }))
        prismaMock.reservation.aggregate.mockResolvedValue({ _sum: { partySize: 0 } })
        await updateClassSession(VENUE_ID, SESSION_ID, { capacity: 15 } as any)
        expect(prismaMock.activityLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ staffId: null }) })
      })
    })
  })

  // ============================================================
  // cancelClassSession
  // ============================================================

  describe('cancelClassSession', () => {
    it('reclama la transición con un UPDATE condicionado, cancela las reservas y audita con el actor dentro de la transacción', async () => {
      const cancelledSession = makeSession({ status: 'CANCELLED' })
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      prismaMock.$executeRaw.mockResolvedValueOnce(1)
      prismaMock.reservation.updateManyAndReturn.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { id: 'res-a', depositStatus: null },
        { id: 'res-b', depositStatus: null },
      ])
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.classSession.findUniqueOrThrow.mockResolvedValue(cancelledSession)
      prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })

      const result = await cancelClassSession(VENUE_ID, SESSION_ID, STAFF_ID)

      expect(prismaMock.$transaction).toHaveBeenCalled()
      const [textos, ...valores] = prismaMock.$executeRaw.mock.calls[0]
      expect((textos as string[]).join('?')).toMatch(/UPDATE "ClassSession"[\s\S]*"cancelledAt"[\s\S]*status <> 'CANCELLED'/)
      expect(valores).toEqual(expect.arrayContaining([SESSION_ID, VENUE_ID]))
      expect(prismaMock.classSession.update).not.toHaveBeenCalled()
      expect(prismaMock.reservation.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ classSessionId: SESSION_ID, status: { in: ['PENDING', 'CONFIRMED'] } }),
          data: expect.objectContaining({ status: 'CANCELLED', cancelledBy: 'SYSTEM' }),
        }),
      )
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ action: 'CLASS_SESSION_CANCELLED', staffId: STAFF_ID, entityId: SESSION_ID }),
        }),
      )
      expect(logActionMock).not.toHaveBeenCalled()
      expect(result.status).toBe('CANCELLED')
      // hz:6ecaa6e1:D2: después de guardar, el aviso a cada clienta cuya reserva se canceló con la clase.
      expect(avisarClaseCancelada).toHaveBeenCalledWith({ venueId: VENUE_ID, reservationIds: ['res-a', 'res-b'] })
      // hz:ea4f509b:D2 (Codex r12 #5): cada reserva cancelada suma al «Historial» el mismo evento que la cancelación de una sola.
      const historial = prismaMock.$executeRaw.mock.calls.find(([t]: any[]) => (t as string[]).join('?').includes('"statusLog"'))
      expect(historial).toBeDefined()
      const [textosH, ...valoresH] = historial!
      expect((textosH as string[]).join('?')).toMatch(/UPDATE "Reservation"[\s\S]*"statusLog"/)
      expect(valoresH).toEqual(
        expect.arrayContaining([STAFF_ID, 'Sesión cancelada por el negocio', expect.objectContaining({ values: ['res-a', 'res-b'] })]),
      )
      // Codex r14 #3: el panel espera 35 s. La transacción, con su espera por conexión, termina (o se deshace) antes: nunca se guarda
      // después de que RECEPCIÓN ya releyó la clase.
      const opciones = prismaMock.$transaction.mock.calls[0][1] as { timeout: number; maxWait: number }
      expect(opciones.maxWait).toBeGreaterThan(0)
      expect(opciones.maxWait + opciones.timeout).toBeLessThan(35_000)
      // Codex r13 #5: la hora del evento es la del momento de escribirlo (ya con los candados tomados), no la de antes de esperarlos:
      // si otra persona confirmó a la asistente en esa espera, el «Historial» no puede quedar «Confirmada 10:00 → Cancelada 9:59».
      expect((textosH as string[]).join('?')).toContain('clock_timestamp()')
      expect(valoresH.filter((v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v))).toEqual([])
    })

    // hz:ea4f509b:D2 (Codex r6 #3, de raíz): la devolución del depósito ya pagado se pide DENTRO de la transacción que cancela la clase.
    // Si el proceso muere antes de llegar a Stripe, la reserva queda con su devolución pedida y repetir «Cancelar» desde su liga la
    // termina (el negocio canceló: nunca se retiene).
    it('🔴 deja pedida la devolución de los depósitos ya pagados dentro de la misma transacción', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      prismaMock.$executeRaw.mockResolvedValueOnce(1)
      // Primero se pide la devolución (la de «No asistió» también, hz:0e9fdf20:D4) y luego se cancela a quien seguía.
      prismaMock.reservation.updateManyAndReturn
        .mockResolvedValueOnce([
          { id: 'res-b', depositAmount: new Prisma.Decimal(250) },
          { id: 'res-falta', depositAmount: new Prisma.Decimal(250) },
        ])
        .mockResolvedValueOnce([
          { id: 'res-a', depositStatus: null },
          { id: 'res-b', depositStatus: 'PAID' },
        ])
      prismaMock.creditTransaction.findMany.mockResolvedValue([])
      prismaMock.classSession.findUniqueOrThrow.mockResolvedValue(makeSession({ status: 'CANCELLED' }))
      prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })
      prismaMock.reservation.findFirst.mockResolvedValue(null)

      const { depositRefunds } = await cancelClassSession(VENUE_ID, SESSION_ID, STAFF_ID)

      expect(prismaMock.reservation.updateManyAndReturn.mock.calls[0][0]).toMatchObject({
        where: {
          venueId: VENUE_ID,
          classSessionId: SESSION_ID,
          status: { in: ['PENDING', 'CONFIRMED', 'NO_SHOW'] },
          depositStatus: 'PAID',
          depositProcessorRef: { not: null },
          refundStatus: null,
          depositSettledAt: null,
        },
        data: { refundStatus: 'PENDING', refundFailedReason: null },
      })
      expect(depositRefunds).toEqual({ count: 2, total: new Prisma.Decimal(500) })
    })

    describe('hz:0e9fdf20:D4: a quien pagó se le avisa después de intentar su devolución', () => {
      const devolver = jest.mocked(devolverDepositoPedido)
      /** A quién se le ha avisado hasta ahora, en su orden. */
      const avisados = () => ({
        cancelada: jest.mocked(avisarClaseCancelada).mock.calls.flatMap(([a]) => a.reservationIds),
        noAsistio: jest.mocked(avisarDecisionDelDeposito).mock.calls.flatMap(([a]) => a.reservationIds),
      })
      const unRato = () => new Promise(listo => setImmediate(listo))
      const pagada = (id: string, status: string) => ({ id, status, depositAmount: new Prisma.Decimal(250) })

      beforeEach(() => {
        jest.mocked(avisarClaseCancelada).mockClear()
        jest.mocked(avisarDecisionDelDeposito).mockClear()
        devolver.mockReset().mockResolvedValue(undefined as never)
        prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
        prismaMock.$executeRaw.mockResolvedValueOnce(1)
        prismaMock.reservation.updateManyAndReturn
          .mockResolvedValueOnce([pagada('res-b', 'CONFIRMED'), pagada('res-falta', 'NO_SHOW'), pagada('res-c', 'PENDING')])
          .mockResolvedValueOnce([
            { id: 'res-a', depositStatus: null },
            { id: 'res-b', depositStatus: 'PAID' },
            { id: 'res-c', depositStatus: 'PAID' },
          ])
        prismaMock.creditTransaction.findMany.mockResolvedValue([])
        prismaMock.classSession.findUniqueOrThrow.mockResolvedValue(makeSession({ status: 'CANCELLED' }))
        prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })
      })
      afterEach(() => jest.useRealTimers())

      it('quien no pagó se entera ya; cada quien que pagó, al terminar SU intento, también si falla', async () => {
        const fin: Record<string, { resolve: () => void; reject: (e: Error) => void }> = {}
        devolver.mockImplementation(id => new Promise((resolve, reject) => (fin[id] = { resolve: resolve as () => void, reject })))
        const cancelar = cancelClassSession(VENUE_ID, SESSION_ID, STAFF_ID)

        await unRato()
        expect(avisados()).toEqual({ cancelada: ['res-a'], noAsistio: [] })
        fin['res-b'].resolve()
        await unRato()
        expect(avisados()).toEqual({ cancelada: ['res-a', 'res-b'], noAsistio: [] })
        fin['res-falta'].reject(new Error('sin base'))
        await unRato()
        expect(avisados()).toEqual({ cancelada: ['res-a', 'res-b'], noAsistio: ['res-falta'] })
        fin['res-c'].resolve()

        expect((await cancelar).status).toBe('CANCELLED')
        expect(avisados()).toEqual({ cancelada: ['res-a', 'res-b', 'res-c'], noAsistio: ['res-falta'] })
      })

      it('🔴 con Stripe sano se intentan todas, aunque juntas pasen de 10 s', async () => {
        jest.useFakeTimers()
        const doce = Array.from({ length: 12 }, (_, i) => `res-${i}`)
        prismaMock.reservation.updateManyAndReturn
          .mockReset()
          .mockResolvedValueOnce(doce.map(id => pagada(id, 'CONFIRMED')))
          .mockResolvedValueOnce(doce.map(id => ({ id, depositStatus: 'PAID' })))
        devolver.mockImplementation(() => new Promise(listo => setTimeout(listo, 1_000)) as never)
        const contesto = jest.fn()
        void cancelClassSession(VENUE_ID, SESSION_ID, STAFF_ID).then(contesto)

        await jest.advanceTimersByTimeAsync(12_000)

        expect(devolver.mock.calls.map(([id]) => id)).toEqual(doce)
        expect(contesto).toHaveBeenCalled()
        expect(avisados()).toEqual({ cancelada: doce, noAsistio: [] })
      })

      it('🔴 con Stripe mudo sólo se espera a la primera, 10 s: las demás quedan pedidas y todos los avisos salen', async () => {
        jest.useFakeTimers()
        devolver.mockImplementation(() => new Promise(() => undefined))
        const contesto = jest.fn()
        void cancelClassSession(VENUE_ID, SESSION_ID, STAFF_ID).then(contesto)

        await jest.advanceTimersByTimeAsync(9_999)
        expect(contesto).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(1)

        expect(contesto).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED' }))
        expect(devolver.mock.calls.map(([id]) => id)).toEqual(['res-b'])
        expect(avisados()).toEqual({ cancelada: ['res-a', 'res-b', 'res-c'], noAsistio: ['res-falta'] })
      })
    })

    // Codex r8 A#8 (como D1 «B · Como Stripe»): repetir «Cancelar clase» tras perder la respuesta, o perder la carrera contra otra
    // cancelación, contesta lo que hay (la clase cancelada), sin volver a tocar reservas ni auditar. Antes: 409 «ya está cancelada».
    it('🔴 si otra solicitud ya la canceló (el reclamo no toca filas): contesta la clase cancelada, sin tocar reservas ni auditar', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession())
      prismaMock.$executeRaw.mockResolvedValueOnce(0)
      prismaMock.classSession.findUniqueOrThrow.mockResolvedValue(makeSession({ status: 'CANCELLED' }))
      await expect(cancelClassSession(VENUE_ID, SESSION_ID, STAFF_ID)).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(prismaMock.reservation.updateManyAndReturn).not.toHaveBeenCalled()
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError when session not found', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(null)

      await expect(cancelClassSession(VENUE_ID, SESSION_ID)).rejects.toThrow(NotFoundError)
      await expect(cancelClassSession(VENUE_ID, SESSION_ID)).rejects.toThrow('Sesión no encontrada')
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
    })

    it('🔴 repetir sobre una clase ya cancelada contesta la clase cancelada (éxito idempotente), sin abrir transacción', async () => {
      prismaMock.classSession.findFirst.mockResolvedValue(makeSession({ status: 'CANCELLED' }))
      prismaMock.classSession.findUniqueOrThrow.mockResolvedValue(makeSession({ status: 'CANCELLED' }))

      await expect(cancelClassSession(VENUE_ID, SESSION_ID)).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(prismaMock.$transaction).not.toHaveBeenCalled()
      expect(prismaMock.reservation.updateManyAndReturn).not.toHaveBeenCalled()
    })
  })

  // ============================================================
  // addAttendee
  // ============================================================

  describe('addAttendee', () => {
    const addAttendeeDto = {
      guestName: 'Ana Lopez',
      guestPhone: '+525551234567',
      guestEmail: null,
      partySize: 2,
      specialRequests: null,
      customerId: null,
    }

    const sessionRow = {
      id: SESSION_ID,
      productId: PRODUCT_ID,
      startsAt: new Date('2026-03-01T10:00:00Z'),
      endsAt: new Date('2026-03-01T11:00:00Z'),
      duration: 60,
      capacity: 10,
      status: 'SCHEDULED',
    }

    beforeEach(() => {
      jest.clearAllMocks()
      // Re-setup $transaction mock after clearAllMocks
      prismaMock.$transaction = jest.fn((callback: any) => callback(prismaMock))
    })

    // Helper: mock the raw SQL queries used inside the serializable transaction
    function mockSessionAndEnrolled(sessionRowData: Record<string, any> | null, enrolled: number) {
      prismaMock.$queryRaw
        .mockResolvedValueOnce(sessionRowData ? [sessionRowData] : []) // ClassSession FOR UPDATE
        .mockResolvedValueOnce([{ total: BigInt(enrolled) }]) // Enrolled count FOR UPDATE
    }

    it('should create a CONFIRMED reservation linked to the session', async () => {
      const createdReservation = makeReservation({ status: 'CONFIRMED', classSessionId: SESSION_ID })

      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.reservation.create.mockResolvedValue(createdReservation)

      const result = await addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)

      expect(prismaMock.$transaction).toHaveBeenCalled()
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            venueId: VENUE_ID,
            classSessionId: SESSION_ID,
            productId: PRODUCT_ID,
            status: 'CONFIRMED',
            channel: 'DASHBOARD',
            guestName: 'Ana Lopez',
            partySize: 2,
            createdById: STAFF_ID,
          }),
        }),
      )
      // addAttendee now returns { reservation, orderId } so the controller can
      // surface a TPV deep-link on walk-in flows. orderId stays null here
      // because checkInImmediately defaults to false in this test path.
      expect(result.orderId).toBeNull()
      expect(result.reservation.status).toBe('CONFIRMED')
      expect(result.reservation.classSessionId).toBe(SESSION_ID)
    })

    it('asistencia verificada: agregarla ya llegada la marca «a mano» por quien la agrega; sin llegada no hay método', async () => {
      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.reservation.create.mockResolvedValue(makeReservation({ status: 'CHECKED_IN', classSessionId: SESSION_ID }))
      await addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, checkInImmediately: true } as any, STAFF_ID).catch(() => undefined)
      expect(prismaMock.reservation.create.mock.calls[0][0].data).toMatchObject({
        status: 'CHECKED_IN',
        checkInMethod: 'STAFF',
        checkedInByStaffId: STAFF_ID,
      })

      jest.clearAllMocks()
      prismaMock.$transaction = jest.fn((callback: any) => callback(prismaMock))
      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.reservation.create.mockResolvedValue(makeReservation({ status: 'CONFIRMED', classSessionId: SESSION_ID }))
      await addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)
      expect(prismaMock.reservation.create.mock.calls[0][0].data.checkInMethod).toBeUndefined()
    })

    // Tarjeta de sellos, fase 3 (hz:ca384958:D4, S4): agregarla ya llegada deja la marca del sello, con la misma hora que la llegada.
    it.each([
      ['ya llegada y con cliente', { checkInImmediately: true, customerId: 'cust-1' }, true],
      ['ya llegada sin cliente', { checkInImmediately: true, customerId: undefined }, false],
      ['sin llegada', { checkInImmediately: false, customerId: 'cust-1' }, false],
    ] as const)('S4: la marca del sello %s', async (_caso, extra, marca) => {
      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.customer.findFirst.mockResolvedValue({ id: 'cust-1', firstName: 'Ana', lastName: 'Lopez' } as any)
      prismaMock.reservation.create.mockResolvedValue(makeReservation({ classSessionId: SESSION_ID }))
      await addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, ...extra } as any, STAFF_ID).catch(() => undefined)
      const data = prismaMock.reservation.create.mock.calls[0][0].data as any
      if (marca) {
        expect(data.stampEligibleAt).toBeInstanceOf(Date)
        expect(data.stampEligibleAt).toBe(data.checkedInAt)
      } else {
        expect(data.stampEligibleAt).toBeNull()
      }
    })

    it('hz:dfe25992:D15: la bitácora dice quién la inscribió, igual que una cita', async () => {
      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.reservation.create.mockResolvedValue(makeReservation())

      await addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)

      expect(logActionMock).toHaveBeenCalledTimes(1)
      expect(logActionMock).toHaveBeenCalledWith({
        staffId: STAFF_ID,
        venueId: VENUE_ID,
        action: 'RESERVATION_CREATED',
        entity: 'Reservation',
        entityId: RESERVATION_ID,
        data: { status: 'CONFIRMED', confirmationCode: 'RES-ABC123' },
      })
    })

    it('should default partySize to 1 when not specified', async () => {
      mockSessionAndEnrolled(sessionRow, 0)
      prismaMock.reservation.create.mockResolvedValue(makeReservation({ partySize: 1 }))

      await addAttendee(VENUE_ID, SESSION_ID, { guestName: 'Test' } as any, STAFF_ID)

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ partySize: 1 }),
        }),
      )
    })

    it('should throw NotFoundError when session not found', async () => {
      prismaMock.$queryRaw.mockResolvedValue([]) // Always return empty for this test

      await expect(addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)).rejects.toThrow(NotFoundError)
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError with correct message', async () => {
      prismaMock.$queryRaw.mockResolvedValue([]) // Always return empty

      await expect(addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)).rejects.toThrow('Sesión no encontrada')
    })

    it('should throw BadRequestError when session is not SCHEDULED', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ ...sessionRow, status: 'CANCELLED' }])

      await expect(addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)).rejects.toThrow(BadRequestError)
    })

    it('should throw BadRequestError when session is CANCELLED with correct message', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ ...sessionRow, status: 'CANCELLED' }])

      await expect(addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)).rejects.toThrow(
        'Solo se pueden añadir asistentes a sesiones programadas',
      )
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('should throw BadRequestError when session status is COMPLETED', async () => {
      prismaMock.$queryRaw.mockResolvedValue([{ ...sessionRow, status: 'COMPLETED' }])

      await expect(addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)).rejects.toThrow(BadRequestError)
    })

    it('should throw ConflictError when no capacity available', async () => {
      // capacity=10, 9 already enrolled, partySize=2 → would exceed by 1
      mockSessionAndEnrolled(sessionRow, 9)

      await expect(addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, partySize: 2 } as any, STAFF_ID)).rejects.toThrow(ConflictError)
    })

    it('should throw ConflictError with correct message', async () => {
      mockSessionAndEnrolled(sessionRow, 9)

      await expect(addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, partySize: 2 } as any, STAFF_ID)).rejects.toThrow(
        'Sin capacidad suficiente',
      )
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('should throw ConflictError when session is exactly full', async () => {
      // capacity=10 (from sessionRow), all 10 spots taken
      mockSessionAndEnrolled(sessionRow, 10)

      await expect(addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, partySize: 1 } as any, STAFF_ID)).rejects.toThrow(ConflictError)
    })

    // ====================================================
    // checkInImmediately (walk-in flow): reservation enters
    // CHECKED_IN and an Order is auto-built in the same TX
    // ====================================================

    // Mocks the second leg of the same TX: createOrderFromReservation()
    // querying its own data. The helper does:
    //   1. tx.order.findFirst (idempotency check)
    //   2. tx.reservation.findFirst (load reservation+modifiers)
    //   3. tx.product.findMany (load product catalog)
    //   4. tx.order.create (build the Order)
    //   5. tx.orderItem.create (one per product)
    function mockHelperHappyPath(opts: { partySize: number; price: number; orderId?: string } = { partySize: 1, price: 200 }) {
      const orderId = opts.orderId ?? 'order-walkin-001'
      prismaMock.order.findFirst.mockResolvedValueOnce(null) // no prior order — idempotent allow
      prismaMock.discount.findMany.mockResolvedValue([]) // hz:2eb4740a:D15: ningún descuento que se ponga solo
      // La reserva recién creada ya está «Llegó» (la cuenta sólo nace para una reserva que llegó; hz:ea4f509b:D2, Codex r4 #3).
      prismaMock.reservation.findFirst.mockResolvedValueOnce({
        id: RESERVATION_ID,
        status: 'CHECKED_IN',
        changedToReservationId: null,
        productId: PRODUCT_ID,
        productIds: [],
        partySize: opts.partySize,
        tableId: null,
        customerId: null,
        guestName: 'Ana Lopez',
        guestPhone: '+525551234567',
        guestEmail: null,
        specialRequests: null,
        modifiers: [],
      } as any)
      prismaMock.product.findMany.mockResolvedValueOnce([
        {
          id: PRODUCT_ID,
          name: 'Yoga Class',
          sku: 'YOGA-001',
          price: new Prisma.Decimal(opts.price),
          taxRate: 0,
          category: { name: 'Wellness' },
        } as any,
      ])
      prismaMock.$queryRaw.mockResolvedValue([]) // sin historial de precios (hz:0e9fdf20:D8): rige el de hoy
      prismaMock.order.create.mockResolvedValueOnce({ id: orderId } as any)
      prismaMock.orderItem.create.mockResolvedValue({ id: 'orderitem-001' } as any)
    }

    it('should create CHECKED_IN reservation + build Order when checkInImmediately=true', async () => {
      mockSessionAndEnrolled(sessionRow, 3)
      const checkedInReservation = makeReservation({
        status: 'CHECKED_IN',
        classSessionId: SESSION_ID,
        partySize: 1,
        checkedInAt: new Date(),
      })
      prismaMock.reservation.create.mockResolvedValue(checkedInReservation)
      mockHelperHappyPath({ partySize: 1, price: 200, orderId: 'order-abc-123' })

      const result = await addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, partySize: 1, checkInImmediately: true } as any, STAFF_ID)

      // 1) Reservation persisted as CHECKED_IN with checkedInAt set
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'CHECKED_IN',
            checkedInAt: expect.any(Date),
          }),
        }),
      )
      // 2) Helper built an Order — verified by the orderItem mock being touched
      expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
      expect(prismaMock.orderItem.create).toHaveBeenCalledTimes(1)
      // 3) Result shape carries the orderId so the controller can deep-link
      expect(result.orderId).toBe('order-abc-123')
      expect(result.reservation.status).toBe('CHECKED_IN')
    })

    it('should pass quantity=partySize to OrderItem when checkInImmediately=true and partySize>1', async () => {
      // Capacity 10, 0 enrolled, partySize=3 — full family bought in one charge.
      mockSessionAndEnrolled(sessionRow, 0)
      const familyReservation = makeReservation({
        status: 'CHECKED_IN',
        classSessionId: SESSION_ID,
        partySize: 3,
        checkedInAt: new Date(),
      })
      prismaMock.reservation.create.mockResolvedValue(familyReservation)
      mockHelperHappyPath({ partySize: 3, price: 200 })

      await addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, partySize: 3, checkInImmediately: true } as any, STAFF_ID)

      // OrderItem.quantity reflects seatCount so the cashier charges 3× the class price
      expect(prismaMock.orderItem.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            productId: PRODUCT_ID,
            quantity: 3,
          }),
        }),
      )
      // And the Order subtotal should be 3 × 200 = 600 (no modifiers, taxRate=0)
      const orderCreateCall = prismaMock.order.create.mock.calls[0][0] as any
      expect(orderCreateCall.data.subtotal.toString()).toBe('600')
      expect(orderCreateCall.data.total.toString()).toBe('600')
    })

    it('should not call the Order helper when checkInImmediately is absent (regression guard)', async () => {
      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.reservation.create.mockResolvedValue(makeReservation({ status: 'CONFIRMED' }))

      const result = await addAttendee(VENUE_ID, SESSION_ID, addAttendeeDto as any, STAFF_ID)

      // The helper's first query (order.findFirst) must NOT have fired,
      // proving the default path is unchanged for legacy callers.
      expect(prismaMock.order.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.order.create).not.toHaveBeenCalled()
      expect(prismaMock.orderItem.create).not.toHaveBeenCalled()
      expect(result.orderId).toBeNull()
    })

    it('should return orderId=null when helper cannot build the Order (productId soft-deleted)', async () => {
      mockSessionAndEnrolled(sessionRow, 3)
      prismaMock.reservation.create.mockResolvedValue(makeReservation({ status: 'CHECKED_IN', classSessionId: SESSION_ID, partySize: 1 }))
      // Helper happy path UNTIL product.findMany — return empty so the
      // helper bails out at "no products resolved" and returns null.
      prismaMock.order.findFirst.mockResolvedValueOnce(null)
      prismaMock.reservation.findFirst.mockResolvedValueOnce({
        id: RESERVATION_ID,
        productId: PRODUCT_ID,
        productIds: [],
        partySize: 1,
        tableId: null,
        customerId: null,
        guestName: 'Test',
        guestPhone: null,
        guestEmail: null,
        specialRequests: null,
        modifiers: [],
      } as any)
      prismaMock.product.findMany.mockResolvedValueOnce([]) // ← key: no product visible

      const result = await addAttendee(VENUE_ID, SESSION_ID, { ...addAttendeeDto, partySize: 1, checkInImmediately: true } as any, STAFF_ID)

      // Reservation IS still CHECKED_IN (capacity already consumed),
      // but no Order was created.
      expect(result.reservation.status).toBe('CHECKED_IN')
      expect(result.orderId).toBeNull()
      expect(prismaMock.order.create).not.toHaveBeenCalled()
    })
  })

  // ============================================================
  // removeAttendee
  // ============================================================

  describe('removeAttendee', () => {
    const cancelReservationMock = cancelReservation as jest.MockedFunction<typeof cancelReservation>

    beforeEach(() => cancelReservationMock.mockReset())

    it.each(['CONFIRMED', 'PENDING'])(
      'una reserva %s se cancela por el mismo camino que cancelar la reserva, a nombre de quien la quitó',
      async status => {
        const cancelada = makeReservation({ status: 'CANCELLED' })
        prismaMock.reservation.findFirst.mockResolvedValue(makeReservation({ status }))
        cancelReservationMock.mockResolvedValue(cancelada as any)

        const result = await removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)

        expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: RESERVATION_ID, venueId: VENUE_ID, classSessionId: SESSION_ID },
          }),
        )
        expect(cancelReservationMock).toHaveBeenCalledTimes(1)
        expect(cancelReservationMock).toHaveBeenCalledWith(VENUE_ID, RESERVATION_ID, STAFF_ID, 'Quitado de la clase por el negocio', {})
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
        expect(result).toBe(cancelada)
      },
    )

    it('should throw NotFoundError when reservation not found', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue(null)

      await expect(removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)).rejects.toThrow(NotFoundError)
      await expect(removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)).rejects.toThrow('Asistente no encontrado en esta sesión')
      expect(cancelReservationMock).not.toHaveBeenCalled()
    })

    // hz:ea4f509b:D2 (Codex r5 #2 y #4): una «×» repetida o con la lista vieja ya no dice «ya no puede ser cancelada»: va por cancelar,
    // que contesta «listo» si ya estaba cancelada o 409 con la de hoy si se cambió de clase.
    it('🔴 ya cancelada (repetida o lista vieja) → va por cancelar, que decide «listo» o 409', async () => {
      const cancelada = makeReservation({ status: 'CANCELLED' })
      prismaMock.reservation.findFirst.mockResolvedValue(cancelada)
      cancelReservationMock.mockResolvedValue({ ...cancelada, yaEstabaCancelada: true } as any)

      const result = await removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)

      expect(cancelReservationMock).toHaveBeenCalledWith(VENUE_ID, RESERVATION_ID, STAFF_ID, 'Quitado de la clase por el negocio', {})
      expect(result).toMatchObject({ status: 'CANCELLED', yaEstabaCancelada: true })
    })

    it.each(['COMPLETED', 'NO_SHOW'])('should throw BadRequestError when reservation is %s', async status => {
      prismaMock.reservation.findFirst.mockResolvedValue(makeReservation({ status }))

      await expect(removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)).rejects.toThrow(BadRequestError)
      await expect(removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)).rejects.toThrow(
        'Esta reservación ya no puede ser cancelada',
      )
      expect(cancelReservationMock).not.toHaveBeenCalled()
    })

    it('quien ya llegó no se quita: lo dice en español y no toca nada', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue(makeReservation({ status: 'CHECKED_IN' }))

      await expect(removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)).rejects.toThrow(BadRequestError)
      await expect(removeAttendee(VENUE_ID, SESSION_ID, RESERVATION_ID, STAFF_ID)).rejects.toThrow(
        'Ya llegó a la clase: no se puede quitar.',
      )
      expect(cancelReservationMock).not.toHaveBeenCalled()
    })
  })
})
