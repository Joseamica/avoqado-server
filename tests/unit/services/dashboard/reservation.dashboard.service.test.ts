import {
  createReservation,
  getReservations,
  getReservationById,
  getReservationByCancelSecret,
  getReservationStats,
  confirmReservation,
  completeReservation,
  markNoShow,
  PASS_ARRIVAL_PENDING,
  cancelReservation,
  updateReservation,
  rescheduleReservation,
  rescheduleAppointmentReservation,
  getReservationsCalendar,
  NO_SHOW_REFUND_REASON_PREFIX,
} from '@/services/dashboard/reservation.dashboard.service'
import { countAppointmentOccupancy } from '@/services/dashboard/reservationAvailability.service'
import { huellaDelCambio } from '@/services/reservation/classBooking.service'
import * as reservationAvailabilityService from '@/services/dashboard/reservationAvailability.service'
import * as appointmentStaffAssignmentService from '@/services/dashboard/appointmentStaffAssignment.service'
import * as calendarOutboxService from '@/services/google-calendar/outbox.service'
import * as reservationSettingsService from '@/services/dashboard/reservationSettings.service'
import * as creditPackPublicService from '@/services/dashboard/creditPack.public.service'
import * as creditRedemptionService from '@/services/reservation/creditRedemption.service'
import * as customerBookingAccessService from '@/services/public/customerBookingAccess.service'
import * as appointmentWindowService from '@/services/reservation/resolveAppointmentWindow'
import * as appointmentSlotHoldService from '@/services/reservation/appointmentSlotHold.service'
import * as basePlanService from '@/services/access/basePlan.service'
import * as rabbitCalendarPublisher from '@/communication/rabbitmq/gcal-push-consumer'
import * as activityLogService from '@/services/dashboard/activity-log.service'
import * as whatsappService from '@/services/whatsapp.service'
import emailService from '@/services/email.service'
import { getDefaultOperatingHours, type ReservationConfig } from '@/services/dashboard/reservationSettings.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import * as devolucionDelDeposito from '@/services/payments/devolucionDelDeposito'
import { avisarClaseCancelada } from '@/services/reservation/avisosDeClase'
import { recalcularVigenciaDeReservas } from '@/services/credits/vigenciaDesdePrimeraClase'
import { updateReservationBodySchema } from '@/schemas/dashboard/reservation.schema'

// hz:79185340:D6: la vigencia desde la primera clase se prueba contra la base real; aquí sólo importa quién la recalcula.
jest.mock('@/services/customers/clienteVivo', () => ({ exigirClienteVivo: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/credits/vigenciaDesdePrimeraClase', () => ({
  ...jest.requireActual('@/services/credits/vigenciaDesdePrimeraClase'),
  recalcularVigenciaDeReservas: jest.fn(async () => undefined),
}))
jest.mock('@/services/reservation/avisosDeClase', () => ({ avisarClaseCancelada: jest.fn().mockResolvedValue(undefined) }))

// Valores de prueba armados por una función, para que ningún escáner los tome por secretos.
const fijo = (n: string) => `Fijo-${n}-1!`

// ---- Helpers ----

const VENUE_ID = 'venue-123'
const STAFF_ID = 'staff-456'
const DASHBOARD_WRITE = { writeOrigin: 'DASHBOARD' as const }
const PUBLIC_WRITE = { writeOrigin: 'PUBLIC' as const } // el depósito sólo se pide en línea (hz:0adff0ce:D6)

function makeReservationSettings(
  overrides: {
    autoConfirm?: boolean
    minNoticeMin?: number
    onlineCapacityPercent?: number
    capacityMode?: 'pacing' | 'per_staff'
    pacingMaxPerSlot?: number | null
    showStaffPicker?: boolean
    deposits?: Partial<ReservationConfig['deposits']>
  } = {},
): ReservationConfig {
  return {
    scheduling: {
      slotIntervalMin: 15,
      defaultDurationMin: 60,
      autoConfirm: overrides.autoConfirm ?? true,
      maxAdvanceDays: 365,
      minNoticeMin: overrides.minNoticeMin ?? 0,
      noShowGraceMin: 15,
      tableDurationMin: null,
      nightlyOutreachEnabled: false, // Prisma: @default(false) — el aviso nocturno nace apagado
      pacingMaxPerSlot: overrides.pacingMaxPerSlot ?? null,
      onlineCapacityPercent: overrides.onlineCapacityPercent ?? 100,
      capacityMode: overrides.capacityMode ?? 'pacing',
    },
    deposits: {
      enabled: false,
      mode: 'none',
      percentageOfTotal: null,
      fixedAmount: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: 24,
      ...overrides.deposits,
    },
    payments: { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' },
    cancellation: {
      allowCustomerCancel: true,
      minHoursBeforeStart: null,
      forfeitDeposit: false,
      noShowFeePercent: null,
      creditRefundMode: 'TIME_BASED',
      creditFreeRefundHoursBefore: 24,
      creditLateRefundPercent: 0,
      creditNoShowRefund: false,
      allowCustomerReschedule: true,
    },
    waitlist: { enabled: false, maxSize: 20, priorityMode: 'fifo', notifyWindowMin: 15 },
    reminders: { enabled: false, channels: [], minutesBefore: [] },
    publicBooking: {
      enabled: true,
      requirePhone: false,
      requireEmail: false,
      requireAccount: false,
      showStaffPicker: overrides.showStaffPicker ?? false,
      requireCustomerApproval: false,
      customerApprovalNotificationRoles: [],
    },
    googleCalendar: {
      pushEnabled: false,
      dualWrite: false,
      eventDetailLevel: 'FULL',
      removeCancelled: false,
      classRosterInDescription: false,
    },
    operatingHours: getDefaultOperatingHours(),
  }
}

const createMockReservation = (overrides: Record<string, any> = {}) => ({
  id: 'res-1',
  venueId: VENUE_ID,
  confirmationCode: 'RES-ABC123',
  cancelSecret: fijo('cancel-secret-uuid'),
  status: 'CONFIRMED',
  channel: 'DASHBOARD',
  startsAt: new Date('2026-03-01T14:00:00Z'),
  endsAt: new Date('2026-03-01T15:00:00Z'),
  duration: 60,
  customerId: null,
  guestName: 'Juan Perez',
  guestPhone: '+525551234567',
  guestEmail: null,
  partySize: 2,
  tableId: 'table-1',
  productId: null,
  productIds: [],
  modifiers: [],
  classSessionId: null,
  assignedStaffId: null,
  depositAmount: null,
  depositStatus: null,
  depositPaidAt: null,
  depositPaymentRef: null,
  createdById: STAFF_ID,
  confirmedAt: new Date('2026-03-01T10:00:00Z'),
  checkedInAt: null,
  completedAt: null,
  cancelledAt: null,
  noShowAt: null,
  cancelledBy: null,
  cancellationReason: null,
  specialRequests: null,
  internalNotes: null,
  tags: [],
  statusLog: [{ status: 'CONFIRMED', at: '2026-03-01T10:00:00.000Z', by: STAFF_ID }],
  createdAt: new Date('2026-03-01T10:00:00Z'),
  updatedAt: new Date('2026-03-01T10:00:00Z'),
  customer: null,
  table: { id: 'table-1', number: '5', capacity: 4 },
  product: null,
  assignedStaff: null,
  createdBy: { id: STAFF_ID, firstName: 'Admin', lastName: 'User' },
  ...overrides,
})

describe('Reservation Dashboard Service', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(makeReservationSettings())
    // Otro giro: estas pruebas no son de la mesa en línea (hz:dfe25992:D22), que tiene las suyas.
    prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ type: 'OTHER', timezone: 'UTC' } as any)
    // El horario del negocio tiene sus pruebas en horario-con-la-pagina-abierta (hz:7adb287b:D1).
    jest.spyOn(appointmentSlotHoldService, 'exigirHorarioDelNegocio').mockResolvedValue()
    // resetAllMocks borra el default del setup: sin conexiones de pases, el gancho de sincronización no escribe nada.
    prismaMock.aggregatorConnection.findMany.mockResolvedValue([])
    // Cancelar devuelve el paquete dentro de su transacción: sin canjes, no hay nada que devolver.
    prismaMock.creditTransaction.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([]) // hz:2eb4740a:D15: sin descuentos que se pongan solos
    // D6: el detalle le pone nombre a los autores del historial; sin personal en la base, ninguno.
    prismaMock.staff.findMany.mockResolvedValue([])
    prismaMock.$transaction.mockImplementation(async (arg: any) => {
      if (typeof arg === 'function') return arg(prismaMock)
      return arg
    })
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.table.findFirst.mockResolvedValue({ id: 'table-1' })
    prismaMock.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      staffId: STAFF_ID,
      venue: { organizationId: 'org-1' },
    } as any)
    prismaMock.product.findFirst.mockResolvedValue({
      id: 'prod-1',
      price: new Prisma.Decimal(100),
      eventCapacity: 20,
    })
    // transitionReservation now uses an atomic guarded updateMany + a findUniqueOrThrow
    // re-read for the race-condition fix. Default both to "happy path" so old tests that
    // only mocked .update keep working — individual tests can override findUniqueOrThrow
    // when they want a specific shape returned to the caller.
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
    // Task 4: resolveModifierSelections calls productModifierGroup.findMany in all reservation creations.
    // Default to empty array to maintain backward compatibility with existing tests that don't mock this.
    prismaMock.productModifierGroup.findMany.mockResolvedValue([])
    // Buffer post-servicio: resolveBufferAfterMin hace su propio product.findMany
    // en los caminos legacy de creación y reprogramación. Default a lista vacía
    // = sin buffer, que es el comportamiento previo a esa columna. Los tests que
    // necesitan filas concretas lo sobrescriben abajo.
    prismaMock.product.findMany.mockResolvedValue([])
    jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'resolveStaffAssignment').mockResolvedValue(STAFF_ID)
    jest.spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability').mockResolvedValue()
  })

  // ==========================================
  // CREATE RESERVATION
  // ==========================================

  describe('createReservation', () => {
    it('atomically persists the canonical lead and an explicitly supplied ordered product list', async () => {
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'prod-1', price: new Prisma.Decimal(100), eventCapacity: null, type: 'APPOINTMENTS_SERVICE' },
        { id: 'prod-2', price: new Prisma.Decimal(200), eventCapacity: null, type: 'APPOINTMENTS_SERVICE' },
      ] as any)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          productId: 'prod-1',
          productIds: [' prod-1 ', 'prod-2', 'prod-1'],
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ productId: 'prod-1', productIds: ['prod-1', 'prod-2'] }),
        }),
      )
    })

    it.each([
      ['legacy scalar', { productId: 'prod-1' }, []],
      ['explicit singleton', { productId: 'prod-1', productIds: ['prod-1'] }, ['prod-1']],
    ])('preserves %s productIds storage compatibility', async (_label, productInput, expectedProductIds) => {
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'prod-1', price: new Prisma.Decimal(100), eventCapacity: null, type: 'APPOINTMENTS_SERVICE' },
      ] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          ...productInput,
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ productId: 'prod-1', productIds: expectedProductIds }) }),
      )
    })

    it.each([
      ['lead mismatch', { productId: 'prod-2', productIds: ['prod-1', 'prod-2'] }],
      ['explicit empty mismatch', { productId: 'prod-1', productIds: [] }],
      ['more than twenty', { productIds: Array.from({ length: 21 }, (_, index) => `prod-${index}`) }],
    ])('rejects %s before any transactional write', async (_label, productInput) => {
      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            ...productInput,
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toBeInstanceOf(BadRequestError)

      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.reservationModifier.createMany).not.toHaveBeenCalled()
      expect(prismaMock.calendarSyncOutbox.create).not.toHaveBeenCalled()
    })

    it.each([
      ['foreign second service', [{ id: 'prod-1', price: new Prisma.Decimal(100), eventCapacity: null, type: 'APPOINTMENTS_SERVICE' }]],
      [
        'class in list',
        [
          { id: 'prod-1', price: new Prisma.Decimal(100), eventCapacity: null, type: 'APPOINTMENTS_SERVICE' },
          { id: 'prod-2', price: new Prisma.Decimal(100), eventCapacity: null, type: 'CLASS' },
        ],
      ],
    ])('rejects an explicit list containing a %s with zero writes', async (_label, rows) => {
      prismaMock.product.findMany.mockResolvedValue(rows as any)

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            productId: 'prod-1',
            productIds: ['prod-1', 'prod-2'],
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toBeInstanceOf(BadRequestError)

      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.reservationModifier.createMany).not.toHaveBeenCalled()
      expect(prismaMock.calendarSyncOutbox.create).not.toHaveBeenCalled()
    })

    it('returns a recoverable conflict for a stale base window before any write', async () => {
      prismaMock.product.findMany.mockResolvedValue([
        {
          id: 'prod-1',
          duration: 60,
          durationMinutes: null,
          price: new Prisma.Decimal(100),
          eventCapacity: null,
          type: 'APPOINTMENTS_SERVICE',
        },
      ] as any)

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T14:05:00Z'),
            duration: 5,
            productId: 'prod-1',
            productIds: ['prod-1'],
          },
          { ...DASHBOARD_WRITE, windowSemantics: 'base' },
          STAFF_ID,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'APPOINTMENT_WINDOW_CHANGED',
        details: { expectedBaseDurationMin: 60, expectedBaseEndsAt: '2026-03-01T15:00:00.000Z' },
      })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.reservationModifier.createMany).not.toHaveBeenCalled()
      expect(prismaMock.calendarSyncOutbox.create).not.toHaveBeenCalled()
    })

    it.each([
      ['raw interval', 60, new Date('2026-03-01T14:05:00Z')],
      ['declared duration', 5, new Date('2026-03-01T15:00:00Z')],
      ['exact raw interval', 60, new Date('2026-03-01T14:59:31Z')],
    ])('rejects when the %s is below the staff-aware legacy floor', async (_label, duration, endsAt) => {
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([{ id: 'prod-1', duration: 60, durationMinutes: null }] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff' }))

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt,
            duration,
            productId: 'prod-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toMatchObject({ statusCode: 409, code: 'APPOINTMENT_WINDOW_CHANGED' })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.reservationModifier.createMany).not.toHaveBeenCalled()
      expect(prismaMock.calendarSyncOutbox.create).not.toHaveBeenCalled()
    })

    it('keeps a longer raw interval valid when its declared duration meets the staff-aware floor', async () => {
      const endsAt = new Date('2026-03-01T15:15:00Z')
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([{ id: 'prod-1', duration: 60, durationMinutes: null }] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff' }))

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt,
            duration: 60,
            productId: 'prod-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).resolves.toBeDefined()

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ duration: 60, endsAt }),
        }),
      )
    })

    it('persists a canonical one-minute appointment under base semantics', async () => {
      prismaMock.product.findMany.mockResolvedValue([
        {
          id: 'prod-1',
          duration: 1,
          durationMinutes: null,
          price: new Prisma.Decimal(100),
          eventCapacity: null,
          type: 'APPOINTMENTS_SERVICE',
        },
      ] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T14:01:00Z'),
            duration: 1,
            productId: 'prod-1',
            productIds: ['prod-1'],
          },
          { ...DASHBOARD_WRITE, windowSemantics: 'base' },
          STAFF_ID,
        ),
      ).resolves.toBeDefined()

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ duration: 1, endsAt: new Date('2026-03-01T14:01:00Z') }),
        }),
      )
    })

    it('keeps the same five-minute legacy appointment under default settings and rejects raw 481', async () => {
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T14:05:00Z'),
            duration: 5,
            productId: 'prod-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).resolves.toBeDefined()
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ duration: 5, endsAt: new Date('2026-03-01T14:05:00Z') }) }),
      )

      jest.clearAllMocks()
      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T22:01:00Z'),
            duration: 481,
            productId: 'prod-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toBeInstanceOf(BadRequestError)
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('reads authoritative settings from the transaction and keeps actor attribution separate from write context', async () => {
      const settings = makeReservationSettings({ autoConfirm: false })
      const settingsSpy = jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(settings)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(settingsSpy).toHaveBeenCalledWith(VENUE_ID, prismaMock)
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'PENDING', createdById: STAFF_ID }),
        }),
      )
    })

    it('re-reads settings after P2034 and commits only the successful attempt policy', async () => {
      const firstAttempt = makeReservationSettings({ autoConfirm: true })
      const secondAttempt = makeReservationSettings({
        autoConfirm: false,
        deposits: { enabled: true, mode: 'deposit', fixedAmount: 175, paymentWindowHrs: 45 },
      })
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValueOnce(firstAttempt)
        .mockResolvedValueOnce(secondAttempt)
      const serializationError = Object.assign(new Error('serialization conflict'), { code: 'P2034' })
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create
        .mockRejectedValueOnce(serializationError)
        .mockImplementationOnce(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          partySize: 2,
        },
        PUBLIC_WRITE,
        STAFF_ID,
      )

      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(settingsSpy).toHaveBeenNthCalledWith(1, VENUE_ID, prismaMock)
      expect(settingsSpy).toHaveBeenNthCalledWith(2, VENUE_ID, prismaMock)
      expect(prismaMock.reservation.create).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PENDING',
            depositAmount: new Prisma.Decimal(175),
            depositStatus: 'PENDING',
            createdById: STAFF_ID,
          }),
        }),
      )
    })

    it('emits the successful create log once when a completed transaction attempt is retried', async () => {
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValueOnce(makeReservationSettings({ autoConfirm: true }))
        .mockResolvedValueOnce(makeReservationSettings({ autoConfirm: false }))
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => logger)
      const serializationError = Object.assign(new Error('serialization conflict'), { code: 'P2034' })
      let attempts = 0
      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        const result = await fn(prismaMock)
        attempts += 1
        if (attempts === 1) throw serializationError
        return result
      })
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(prismaMock.reservation.create).toHaveBeenCalledTimes(2)
      expect(infoSpy.mock.calls.filter(([message]) => String(message).includes('[RESERVATION] Created'))).toHaveLength(1)
    })

    it('honors only the trusted deposits override and ignores policy-shaped body/context extras', async () => {
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ autoConfirm: true, minNoticeMin: 0 }))
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          partySize: 1,
          paymentPolicyOverride: { deposits: { enabled: false, mode: 'none' } },
          moduleConfig: { scheduling: { autoConfirm: false } },
        } as any,
        {
          writeOrigin: 'PUBLIC',
          paymentPolicyOverride: {
            deposits: {
              enabled: true,
              mode: 'prepaid',
              fixedAmount: 225,
              percentageOfTotal: null,
              requiredForPartySizeGte: null,
              paymentWindowHrs: 60,
            },
            scheduling: { autoConfirm: false },
          } as any,
        },
      )

      expect(settingsSpy).toHaveBeenCalledWith(VENUE_ID, prismaMock)
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PENDING',
            depositAmount: new Prisma.Decimal(225),
            depositStatus: 'PENDING',
          }),
        }),
      )
    })

    // hz:cf6cbc51:D1 («Guardar lo aceptado»): la cita guarda lo que la clienta aceptó en la MISMA escritura; sólo el alta pública.
    it.each([
      ['PUBLIC', true],
      ['DASHBOARD', false],
    ] as const)('D1 · alta %s con lo aceptado en el contexto → lo guarda: %s', async (writeOrigin, guarda) => {
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ autoConfirm: true, minNoticeMin: 0 }))
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      const cobroAceptado = { v: 1, total: '650.00', hoy: '400.00', enLaCita: '250.00', precioVariable: false }

      await createReservation(
        VENUE_ID,
        { startsAt: new Date('2026-03-01T14:00:00Z'), endsAt: new Date('2026-03-01T15:00:00Z'), duration: 60, partySize: 1 },
        { writeOrigin, cobroAceptado } as any,
        STAFF_ID,
      )

      const data = (prismaMock.reservation.create.mock.calls[0][0] as any).data
      if (guarda) expect(data.cobroAceptado).toEqual(cobroAceptado)
      else expect(data).not.toHaveProperty('cobroAceptado')
    })

    it('keeps WALK_IN exempt from transactional minimum-notice settings', async () => {
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ minNoticeMin: 240 }))
      const startsAt = new Date(Date.now() + 30 * 60_000)
      const endsAt = new Date(startsAt.getTime() + 60 * 60_000)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await expect(
        createReservation(VENUE_ID, { startsAt, endsAt, duration: 60, channel: 'WALK_IN' }, DASHBOARD_WRITE, STAFF_ID),
      ).resolves.toBeDefined()

      expect(settingsSpy).toHaveBeenCalledWith(VENUE_ID, prismaMock)
    })

    it('D110 · el personal (panel) agenda dentro del aviso mínimo: es regla de las reservas en línea, como Square', async () => {
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(makeReservationSettings({ minNoticeMin: 60 }))
      const startsAt = new Date(Date.now() + 15 * 60_000)
      const endsAt = new Date(startsAt.getTime() + 60 * 60_000)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await expect(
        createReservation(VENUE_ID, { startsAt, endsAt, duration: 60, channel: 'DASHBOARD' }, DASHBOARD_WRITE, STAFF_ID),
      ).resolves.toBeDefined()
    })

    it('D110 · una reserva en línea dentro del aviso mínimo se sigue rechazando', async () => {
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(makeReservationSettings({ minNoticeMin: 60 }))
      const startsAt = new Date(Date.now() + 15 * 60_000)
      const endsAt = new Date(startsAt.getTime() + 60 * 60_000)

      await expect(
        createReservation(VENUE_ID, { startsAt, endsAt, duration: 60, channel: 'WEB' }, { writeOrigin: 'PUBLIC' }),
      ).rejects.toThrow('60 minutos de anticipación')
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    async function arrangeStaffAwareAppointment(
      overrides: {
        pacingMaxPerSlot?: number | null
        showStaffPicker?: boolean
        resolvedStaffId?: string
        occupancy?: { reservations: number; holds: number }
      } = {},
    ) {
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(
        makeReservationSettings({
          capacityMode: 'per_staff',
          pacingMaxPerSlot: overrides.pacingMaxPerSlot,
          showStaffPicker: overrides.showStaffPicker,
        }),
      )
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        duration: 60,
        durationMinutes: null,
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([
        {
          id: 'prod-1',
          duration: 60,
          durationMinutes: null,
          price: new Prisma.Decimal(100),
          eventCapacity: null,
          type: 'APPOINTMENTS_SERVICE',
        },
      ] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      const lock = jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
      const resolveStaff = jest
        .spyOn(appointmentStaffAssignmentService, 'resolveStaffAssignment')
        .mockResolvedValue(overrides.resolvedStaffId ?? 'staff-resolved')
      const occupancy = jest
        .spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')
        .mockResolvedValue(overrides.occupancy ?? { reservations: 0, holds: 0 })
      return { lock, resolveStaff, occupancy }
    }

    const appointmentInput = {
      startsAt: new Date('2026-03-01T14:00:00Z'),
      endsAt: new Date('2026-03-01T15:00:00Z'),
      duration: 60,
      productId: 'prod-1',
      productIds: ['prod-1'],
    }

    it('fails closed when a normal appointment candidate token is attached to a non-appointment create', async () => {
      prismaMock.product.findMany.mockResolvedValue([
        {
          id: 'prod-1',
          price: new Prisma.Decimal(100),
          eventCapacity: 20,
          type: 'REGULAR',
        },
      ] as any)

      await expect(
        createReservation(VENUE_ID, appointmentInput, {
          writeOrigin: 'CONSUMER',
          appointmentHoldId: 'hold-candidate',
        }),
      ).rejects.toMatchObject({ statusCode: 409, message: expect.any(String) })

      expect(appointmentStaffAssignmentService.lockAppointmentVenue).not.toHaveBeenCalled()
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    })

    it.each([
      ['missing', [], 'base', undefined],
      ['foreign', [], 'base', undefined],
      ['expired', [{ expiresAt: new Date('2000-01-01T00:00:00.000Z') }], 'base', undefined],
      ['class', [{ classSessionId: 'class-1' }], 'base', undefined],
      ['new reschedule', [{ heldForReservationId: 'reservation-1' }], 'base', undefined],
      ['marker upgrade', [{ windowSemantics: null }], 'base', undefined],
      ['marker downgrade', [{}], undefined, undefined],
      ['product order', [{ productIds: ['prod-2', 'prod-1'] }], 'base', undefined],
      ['explicit staff mismatch', [{ staffId: 'staff-held' }], 'base', 'staff-requested'],
    ] as const)(
      'rejects the full-create %s token case with zero booking writes and no hold deletion',
      async (_label, rowOverrides, semantics, assignedStaffId) => {
        const matrixProducts = [
          {
            id: 'prod-1',
            duration: 30,
            durationMinutes: null,
            price: new Prisma.Decimal(100),
            eventCapacity: null,
            type: 'APPOINTMENTS_SERVICE',
          },
          {
            id: 'prod-2',
            duration: 30,
            durationMinutes: null,
            price: new Prisma.Decimal(100),
            eventCapacity: null,
            type: 'APPOINTMENTS_SERVICE',
          },
        ]
        prismaMock.product.findMany.mockResolvedValue(matrixProducts as any)
        jest.spyOn(appointmentWindowService, 'resolveAppointmentWindow').mockResolvedValue({
          startsAt: appointmentInput.startsAt,
          baseEndsAt: appointmentInput.endsAt,
          finalEndsAt: appointmentInput.endsAt,
          canonicalBaseDurationMin: 60,
          bufferAfterMin: 0,
          modifierDurationDelta: 0,
          finalDurationMin: 60,
          productIds: ['prod-1', 'prod-2'],
          modifierRows: [],
          modifierPriceDelta: new Prisma.Decimal(0),
          blockedEndsAt: appointmentInput.endsAt,
        })
        const liveRow = {
          id: 'hold-matrix',
          venueId: VENUE_ID,
          startsAt: appointmentInput.startsAt,
          endsAt: appointmentInput.endsAt,
          productIds: ['prod-1', 'prod-2'],
          classSessionId: null,
          staffId: null,
          heldForReservationId: null,
          windowSemantics: 'base',
          expiresAt: new Date('2099-03-01T13:00:00.000Z'),
        }
        prismaMock.$queryRaw.mockResolvedValue(rowOverrides.length === 0 ? [] : ([{ ...liveRow, ...rowOverrides[0] }] as any))
        const enqueue = jest.spyOn(calendarOutboxService, 'enqueuePush').mockResolvedValue([])

        await expect(
          createReservation(
            VENUE_ID,
            {
              ...appointmentInput,
              productIds: ['prod-1', 'prod-2'],
              ...(assignedStaffId ? { assignedStaffId } : {}),
            },
            {
              writeOrigin: 'PUBLIC',
              ...(semantics === 'base' ? { windowSemantics: semantics } : {}),
              appointmentHoldId: 'hold-matrix',
            },
          ),
        ).rejects.toMatchObject({ statusCode: 409, message: expect.any(String) })

        expect(prismaMock.reservation.create).not.toHaveBeenCalled()
        expect(prismaMock.reservationModifier.createMany).not.toHaveBeenCalled()
        expect(enqueue).not.toHaveBeenCalled()
        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
      },
    )

    it('locks the appointment venue before resource authority, pacing, and writes and captures checkedAt after the lock', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-02-01T10:00:00Z'))
      try {
        const { lock, resolveStaff, occupancy } = await arrangeStaffAwareAppointment({ pacingMaxPerSlot: 2, showStaffPicker: true })
        lock.mockImplementation(async () => {
          jest.setSystemTime(new Date('2026-02-01T10:00:01Z'))
        })

        await createReservation(VENUE_ID, { ...appointmentInput, assignedStaffId: 'staff-requested' }, {
          writeOrigin: 'PUBLIC',
          windowSemantics: 'base',
        } as any)

        expect(lock).toHaveBeenCalledTimes(1)
        expect(resolveStaff).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({
            requestedStaffId: 'staff-requested',
            checkedAt: new Date('2026-02-01T10:00:01Z'),
            excludeHoldId: undefined,
          }),
        )
        expect(occupancy).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ checkedAt: new Date('2026-02-01T10:00:01Z') }))
        expect(lock.mock.invocationCallOrder[0]).toBeLessThan(resolveStaff.mock.invocationCallOrder[0])
        expect(resolveStaff.mock.invocationCallOrder[0]).toBeLessThan(occupancy.mock.invocationCallOrder[0])
        expect(occupancy.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.reservation.create.mock.invocationCallOrder[0])
      } finally {
        jest.useRealTimers()
      }
    })

    it('row-locks and atomically consumes a normal hold after reservation and outbox writes', async () => {
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        duration: 60,
        durationMinutes: null,
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([
        {
          id: 'prod-1',
          duration: 60,
          durationMinutes: null,
          price: new Prisma.Decimal(100),
          eventCapacity: null,
          type: 'APPOINTMENTS_SERVICE',
        },
      ] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      const lock = jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
      const occupancy = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy').mockResolvedValue({
        reservations: 0,
        holds: 0,
      })
      const holdId = 'hold-normal'
      const holdRow = {
        id: holdId,
        venueId: VENUE_ID,
        startsAt: appointmentInput.startsAt,
        endsAt: appointmentInput.endsAt,
        productIds: ['prod-1'],
        classSessionId: null,
        staffId: null,
        heldForReservationId: null,
        windowSemantics: 'base',
        expiresAt: new Date('2099-03-01T13:00:00.000Z'),
      }
      prismaMock.$queryRaw.mockResolvedValueOnce([holdRow] as any).mockResolvedValue([])
      jest.spyOn(appointmentWindowService, 'resolveAppointmentWindow').mockResolvedValue({
        startsAt: appointmentInput.startsAt,
        baseEndsAt: appointmentInput.endsAt,
        finalEndsAt: appointmentInput.endsAt,
        canonicalBaseDurationMin: 60,
        bufferAfterMin: 0,
        modifierDurationDelta: 0,
        finalDurationMin: 60,
        productIds: ['prod-1'],
        modifierRows: [
          {
            productId: 'prod-1',
            modifierId: 'modifier-1',
            name: 'Extra',
            quantity: 1,
            price: new Prisma.Decimal(10),
          },
        ],
        modifierPriceDelta: new Prisma.Decimal(10),
        blockedEndsAt: appointmentInput.endsAt,
      })
      prismaMock.reservationModifier.createMany.mockResolvedValue({ count: 1 } as any)
      const targets = jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([{ id: 'connection-1' }] as any)
      const enqueue = jest.spyOn(calendarOutboxService, 'enqueuePush').mockResolvedValue(['outbox-1'])

      await createReservation(VENUE_ID, { ...appointmentInput, modifierSelections: [{ productId: 'prod-1', modifierId: 'modifier-1' }] }, {
        writeOrigin: 'PUBLIC',
        windowSemantics: 'base',
        appointmentHoldId: holdId,
      } as any)

      expect(lock).toHaveBeenCalledTimes(1)
      expect(prismaMock.$queryRaw).toHaveBeenCalled()
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.$queryRaw.mock.invocationCallOrder[0])
      expect(occupancy).not.toHaveBeenCalled()
      expect(appointmentStaffAssignmentService.resolveStaffAssignment).not.toHaveBeenCalled()
      expect(targets).toHaveBeenCalled()
      expect(enqueue).toHaveBeenCalled()
      expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { id: holdId, venueId: VENUE_ID } })
      expect(prismaMock.reservation.create.mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0],
      )
      expect(prismaMock.reservationModifier.createMany.mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0],
      )
      expect(enqueue.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0])
    })

    it('revalidates the exact held staff without allocator or global occupancy', async () => {
      const { resolveStaff: allocator, occupancy } = await arrangeStaffAwareAppointment({
        pacingMaxPerSlot: 1,
        showStaffPicker: true,
      })
      const eligible = jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligible').mockResolvedValue()
      prismaMock.$queryRaw
        .mockResolvedValueOnce([
          {
            id: 'hold-staff',
            venueId: VENUE_ID,
            startsAt: appointmentInput.startsAt,
            endsAt: appointmentInput.endsAt,
            productIds: ['prod-1'],
            classSessionId: null,
            staffId: 'staff-held',
            heldForReservationId: null,
            windowSemantics: 'base',
            expiresAt: new Date('2099-03-01T13:00:00.000Z'),
          },
        ] as any)
        .mockResolvedValue([])

      const created = await createReservation(VENUE_ID, appointmentInput, {
        writeOrigin: 'PUBLIC',
        windowSemantics: 'base',
        appointmentHoldId: 'hold-staff',
      })

      expect(eligible).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ staffId: 'staff-held', excludeHoldId: 'hold-staff' }))
      expect(allocator).not.toHaveBeenCalled()
      expect(occupancy).not.toHaveBeenCalled()
      expect(created.assignedStaffId).toBe('staff-held')
    })

    it('repeats the locked hold and exact staff/external authority after a serialization retry', async () => {
      const {
        lock,
        resolveStaff: allocator,
        occupancy,
      } = await arrangeStaffAwareAppointment({
        pacingMaxPerSlot: 1,
        showStaffPicker: true,
      })
      const settingsSpy = jest.mocked(reservationSettingsService.getReservationSettings)
      const eligible = jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligible').mockResolvedValue()
      const holdRow = {
        id: 'hold-retry',
        venueId: VENUE_ID,
        startsAt: appointmentInput.startsAt,
        endsAt: appointmentInput.endsAt,
        productIds: ['prod-1'],
        classSessionId: null,
        staffId: 'staff-held',
        heldForReservationId: null,
        windowSemantics: 'base',
        expiresAt: new Date('2099-03-01T13:00:00.000Z'),
      }
      prismaMock.$queryRaw
        .mockResolvedValueOnce([holdRow] as any)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([holdRow] as any)
        .mockResolvedValueOnce([])
      prismaMock.reservation.create
        .mockRejectedValueOnce(Object.assign(new Error('retry'), { code: 'P2034' }))
        .mockImplementationOnce(async ({ data }: any) => createMockReservation(data))

      const created = await createReservation(VENUE_ID, appointmentInput, {
        writeOrigin: 'PUBLIC',
        windowSemantics: 'base',
        appointmentHoldId: 'hold-retry',
      })

      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(lock).toHaveBeenCalledTimes(2)
      expect(eligible).toHaveBeenCalledTimes(2)
      expect(prismaMock.externalBusyBlock.findFirst).toHaveBeenCalledTimes(2)
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(4)
      expect(allocator).not.toHaveBeenCalled()
      expect(occupancy).not.toHaveBeenCalled()
      expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledTimes(1)
      expect(created.assignedStaffId).toBe('staff-held')
    })

    it.each(['P2034', '55P03'])('repeats settings, lock, clock, and assignment after a %s retry', async code => {
      const settingsSpy = jest.spyOn(reservationSettingsService, 'getReservationSettings')
      const { lock, resolveStaff } = await arrangeStaffAwareAppointment({ pacingMaxPerSlot: 2 })
      const retryable = Object.assign(new Error('retryable create'), { code })
      prismaMock.reservation.create
        .mockRejectedValueOnce(retryable)
        .mockImplementationOnce(async ({ data }: any) => createMockReservation(data))

      await createReservation(VENUE_ID, appointmentInput, { writeOrigin: 'MCP', windowSemantics: 'base' })

      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(lock).toHaveBeenCalledTimes(2)
      expect(resolveStaff).toHaveBeenCalledTimes(2)
      expect(resolveStaff.mock.calls[0][1].checkedAt).not.toBe(resolveStaff.mock.calls[1][1].checkedAt)
    })

    it('uses the resolved Staff.id for persistence, calendar targets, response, and the post-commit log', async () => {
      const { resolveStaff } = await arrangeStaffAwareAppointment({ resolvedStaffId: 'staff-effective', pacingMaxPerSlot: 2 })
      const targets = jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([])
      const info = jest.spyOn(logger, 'info').mockImplementation(() => logger)

      const created = await createReservation(VENUE_ID, appointmentInput, { writeOrigin: 'MCP', windowSemantics: 'base' })

      expect(resolveStaff).toHaveBeenCalled()
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ assignedStaffId: 'staff-effective' }) }),
      )
      expect(targets).toHaveBeenCalledWith(prismaMock, { venueId: VENUE_ID, assignedStaffId: 'staff-effective' })
      expect(created.assignedStaffId).toBe('staff-effective')
      expect(info).toHaveBeenCalledWith(expect.stringContaining('staff=staff-effective'))
    })

    it('keeps legacy dashboard appointment creates ungated and ignores consent', async () => {
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', pacingMaxPerSlot: 1 }))
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      const occupancy = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')

      const result = await createReservation(
        VENUE_ID,
        { ...appointmentInput, productIds: undefined },
        { writeOrigin: 'DASHBOARD', allowOverCapacity: true },
      )

      expect(occupancy).not.toHaveBeenCalled()
      expect(result).not.toHaveProperty('overCapacity')
    })

    it.each(['PUBLIC', 'CONSUMER', 'MCP'] as const)(
      'floors legacy null pacing to one and runs a hard non-confirmable occupancy gate for %s',
      async writeOrigin => {
        jest
          .spyOn(reservationSettingsService, 'getReservationSettings')
          .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', pacingMaxPerSlot: null }))
        const servicio = { id: 'prod-1', price: new Prisma.Decimal(100), eventCapacity: null, type: 'APPOINTMENTS_SERVICE', duration: 60 }
        prismaMock.product.findFirst.mockResolvedValue(servicio as any)
        prismaMock.product.findMany.mockResolvedValue([servicio] as any)
        prismaMock.reservation.findUnique.mockResolvedValue(null)
        prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
        const occupancy = jest
          .spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')
          .mockResolvedValue({ reservations: 1, holds: 0 })

        const error = await createReservation(VENUE_ID, { ...appointmentInput, productIds: undefined }, { writeOrigin }).catch(
          reason => reason,
        )

        expect(error).toMatchObject({ statusCode: 409, code: undefined, details: undefined })
        expect(error.message).toMatch(/horario/i)
        expect(occupancy).toHaveBeenCalled()
        expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      },
    )

    it('treats staff-aware null pacing as unlimited without combining it with the resource gate', async () => {
      const { occupancy } = await arrangeStaffAwareAppointment({ pacingMaxPerSlot: null, resolvedStaffId: 'staff-b' })

      const result = await createReservation(VENUE_ID, appointmentInput, { writeOrigin: 'PUBLIC', windowSemantics: 'base' })

      expect(result.assignedStaffId).toBe('staff-b')
      expect(occupancy).not.toHaveBeenCalled()
      expect(result).not.toHaveProperty('overCapacity')
    })

    it('allows A-busy/B-free assignment at pacing two and keeps resource and global capacity independent', async () => {
      const { occupancy } = await arrangeStaffAwareAppointment({
        pacingMaxPerSlot: 2,
        resolvedStaffId: 'staff-b',
        occupancy: { reservations: 1, holds: 0 },
      })

      const result = await createReservation(VENUE_ID, appointmentInput, { writeOrigin: 'PUBLIC', windowSemantics: 'base' })

      expect(occupancy).toHaveBeenCalled()
      expect(result.assignedStaffId).toBe('staff-b')
    })

    it('rejects busy requested staff before the confirmable global gate even with dashboard consent', async () => {
      const { resolveStaff, occupancy } = await arrangeStaffAwareAppointment({
        pacingMaxPerSlot: 1,
        occupancy: { reservations: 1, holds: 0 },
      })
      resolveStaff.mockRejectedValue(new ConflictError('El profesionista no está disponible en ese horario'))

      await expect(
        createReservation(
          VENUE_ID,
          { ...appointmentInput, assignedStaffId: 'staff-busy' },
          { writeOrigin: 'DASHBOARD', windowSemantics: 'base', allowOverCapacity: true },
        ),
      ).rejects.toThrow(/profesionista/i)

      expect(occupancy).not.toHaveBeenCalled()
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('returns the exact dashboard confirmation conflict before writes when staff-aware global pacing is full', async () => {
      await arrangeStaffAwareAppointment({ pacingMaxPerSlot: 2, occupancy: { reservations: 1, holds: 1 } })

      const error = await createReservation(VENUE_ID, appointmentInput, {
        writeOrigin: 'DASHBOARD',
        windowSemantics: 'base',
      }).catch(reason => reason)

      expect(error).toMatchObject({
        statusCode: 409,
        message: 'El horario está lleno. Confirma si deseas sobre-agendar.',
        code: 'OVER_CAPACITY_CONFIRMATION_REQUIRED',
        details: {
          preview: {
            startsAt: appointmentInput.startsAt,
            endsAt: appointmentInput.endsAt,
            occupancy: 2,
            limit: 2,
          },
        },
      })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(prismaMock.reservationModifier.createMany).not.toHaveBeenCalled()
      expect(prismaMock.calendarSyncOutbox.create).not.toHaveBeenCalled()
    })

    it('returns overCapacity only when a staff-aware dashboard explicitly consents to an actually full global slot', async () => {
      await arrangeStaffAwareAppointment({ pacingMaxPerSlot: 1, occupancy: { reservations: 1, holds: 0 } })

      const result = await createReservation(VENUE_ID, appointmentInput, {
        writeOrigin: 'DASHBOARD',
        windowSemantics: 'base',
        allowOverCapacity: true,
      })

      expect(result).toMatchObject({ assignedStaffId: 'staff-resolved', overCapacity: true })
    })

    it.each(['PUBLIC', 'CONSUMER', 'MCP'] as const)(
      'returns a hard non-confirmable staff-aware 409 for full %s creates',
      async writeOrigin => {
        await arrangeStaffAwareAppointment({ pacingMaxPerSlot: 1, occupancy: { reservations: 1, holds: 0 } })

        const error = await createReservation(VENUE_ID, appointmentInput, {
          writeOrigin,
          windowSemantics: 'base',
        }).catch(reason => reason)

        expect(error).toMatchObject({ statusCode: 409, code: undefined, details: undefined })
        expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      },
    )

    it('keeps WALK_IN subject to staff and global capacity despite its notice exemption', async () => {
      await arrangeStaffAwareAppointment({ pacingMaxPerSlot: 1, occupancy: { reservations: 1, holds: 0 } })

      await expect(
        createReservation(VENUE_ID, { ...appointmentInput, channel: 'WALK_IN' }, { writeOrigin: 'DASHBOARD', windowSemantics: 'base' }),
      ).rejects.toMatchObject({ code: 'OVER_CAPACITY_CONFIRMATION_REQUIRED' })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it.each(['PUBLIC', 'CONSUMER'] as const)('rejects %s staff selection when the authoritative picker is off', async writeOrigin => {
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff', showStaffPicker: false }))
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([{ id: 'prod-1', duration: 60, durationMinutes: null }] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await expect(
        createReservation(VENUE_ID, { ...appointmentInput, productIds: undefined, assignedStaffId: 'staff-requested' }, { writeOrigin }),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it.each([
      ['DASHBOARD', 0],
      ['MCP', 1],
    ] as const)(
      'keeps legacy %s staff selection but applies the organization-wide personal gate',
      async (writeOrigin, expectedOccupancyCalls) => {
        jest
          .spyOn(reservationSettingsService, 'getReservationSettings')
          .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', showStaffPicker: false }))
        prismaMock.product.findFirst.mockResolvedValue({
          id: 'prod-1',
          price: new Prisma.Decimal(100),
          eventCapacity: null,
          type: 'APPOINTMENTS_SERVICE',
        } as any)
        prismaMock.staffVenue.findFirst.mockResolvedValue({
          id: 'sv-1',
          staffId: 'staff-operated',
          venue: { organizationId: 'org-1' },
        } as any)
        prismaMock.reservation.findUnique.mockResolvedValue(null)
        prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
        const organizationGate = jest.spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability').mockResolvedValue()
        const assignment = jest.spyOn(appointmentStaffAssignmentService, 'resolveStaffAssignment')
        const occupancy = jest
          .spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')
          .mockResolvedValue({ reservations: 0, holds: 0 })

        await createReservation(
          VENUE_ID,
          { ...appointmentInput, productIds: undefined, assignedStaffId: 'staff-operated' },
          { writeOrigin },
        )

        expect(organizationGate).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({ organizationId: 'org-1', staffId: 'staff-operated' }),
        )
        expect(occupancy).toHaveBeenCalledTimes(expectedOccupancyCalls)
        expect(assignment).not.toHaveBeenCalled()
        expect(prismaMock.productStaff.findMany).not.toHaveBeenCalled()
        expect(prismaMock.staffSchedule.findFirst).not.toHaveBeenCalled()
      },
    )

    it('gives assigned non-appointments only the legacy membership and organization-wide personal gate', async () => {
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff', pacingMaxPerSlot: 1 }))
      prismaMock.staffVenue.findFirst.mockResolvedValue({
        id: 'sv-1',
        staffId: 'staff-table',
        venue: { organizationId: 'org-1' },
      } as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))
      const organizationGate = jest.spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability').mockResolvedValue()
      const lock = jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue')
      const assignment = jest.spyOn(appointmentStaffAssignmentService, 'resolveStaffAssignment')
      const occupancy = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')

      await createReservation(
        VENUE_ID,
        {
          startsAt: appointmentInput.startsAt,
          endsAt: appointmentInput.endsAt,
          duration: 60,
          tableId: 'table-1',
          assignedStaffId: 'staff-table',
        },
        DASHBOARD_WRITE,
      )

      expect(organizationGate).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({
          organizationId: 'org-1',
          staffId: 'staff-table',
          startsAt: appointmentInput.startsAt,
          endsAt: appointmentInput.endsAt,
        }),
      )
      expect(lock).not.toHaveBeenCalled()
      expect(assignment).not.toHaveBeenCalled()
      expect(occupancy).not.toHaveBeenCalled()
    })

    it('una ficha de barra (isTabSlot) no se reserva: 400 sin escribir', async () => {
      prismaMock.table.findFirst.mockResolvedValue({ id: 'ficha-1', isTabSlot: true })
      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            guestName: 'Juan Perez',
            guestPhone: '+525551234567',
            partySize: 2,
            tableId: 'ficha-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NOT_ALLOWED' })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('should create a reservation with auto-confirm (default)', async () => {
      const mockCreated = createMockReservation()

      // $transaction calls the callback with the tx client (which is prismaMock)
      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        if (typeof fn === 'function') return fn(prismaMock)
        // Array transaction (for getReservations)
        return fn
      })
      prismaMock.$queryRaw.mockResolvedValue([]) // No conflicts
      prismaMock.reservation.findUnique.mockResolvedValue(null) // Code is unique
      prismaMock.reservation.create.mockResolvedValue(mockCreated)

      const result = await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          guestName: 'Juan Perez',
          guestPhone: '+525551234567',
          partySize: 2,
          tableId: 'table-1',
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(result).toBeDefined()
      expect(result.confirmationCode).toBe('RES-ABC123')
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            venueId: VENUE_ID,
            status: 'CONFIRMED',
            partySize: 2,
            tableId: 'table-1',
          }),
        }),
      )
    })

    it('uses the new reservation blocked end in table overlap checks', async () => {
      const startsAt = new Date('2026-03-01T14:00:00Z')
      const endsAt = new Date('2026-03-01T15:00:00Z')
      const blockedEndsAt = new Date('2026-03-01T15:30:00Z')
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 30 }] as any)
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockImplementation(async ({ data }: any) => createMockReservation(data))

      await createReservation(
        VENUE_ID,
        { startsAt, endsAt, duration: 60, productId: 'prod-1', tableId: 'table-1' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      const tableOverlapCall = prismaMock.$queryRaw.mock.calls.find((call: unknown[]) =>
        String((call[0] as TemplateStringsArray).join('?')).includes('AND "tableId" = ?'),
      )
      // The overlap predicate is a nested Prisma.sql fragment (reservationOverlapSql): its binds
      // are the NEW blocked end and start, each wrapped in AT TIME ZONE 'UTC'.
      expect(tableOverlapCall?.slice(1)).toEqual([VENUE_ID, expect.objectContaining({ values: [blockedEndsAt, startsAt] }), 'table-1'])
      expect((tableOverlapCall?.[2] as Prisma.Sql).strings.join('?')).toMatch(
        /"startsAt" < \(\? AT TIME ZONE 'UTC'\) AND "blockedEndsAt" > \(\? AT TIME ZONE 'UTC'\)/,
      )
    })

    it('should create a PENDING reservation when autoConfirm is false', async () => {
      const mockCreated = createMockReservation({ status: 'PENDING', confirmedAt: null })
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(makeReservationSettings({ autoConfirm: false }))

      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        if (typeof fn === 'function') return fn(prismaMock)
        return fn
      })
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockResolvedValue(mockCreated)

      const result = await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          guestName: 'Maria Lopez',
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(result.status).toBe('PENDING')
      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'PENDING',
            confirmedAt: null,
          }),
        }),
      )
    })

    it('should throw ConflictError when table has a conflict', async () => {
      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        if (typeof fn === 'function') return fn(prismaMock)
        return fn
      })
      // Table conflict found
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'existing-res' }])

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            tableId: 'table-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(ConflictError)
    })

    it('should throw ConflictError when staff has a conflict', async () => {
      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        if (typeof fn === 'function') return fn(prismaMock)
        return fn
      })
      // No table conflict (no tableId), but staff conflict
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'existing-res' }])

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            assignedStaffId: 'staff-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(ConflictError)
    })

    it('should throw ConflictError when product capacity is full', async () => {
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ onlineCapacityPercent: 100 }))
      prismaMock.product.findFirst.mockResolvedValueOnce({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: 2,
      })
      prismaMock.$queryRaw.mockResolvedValueOnce([
        { partySize: 2, startsAt: new Date('2026-03-01T14:00:00Z'), blockedEndsAt: new Date('2026-03-01T15:00:00Z') },
      ]) // Already full

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            productId: 'prod-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(ConflictError)
    })

    // ============================================================
    // ExternalBusyBlock integration (Phase 1 — Task 24)
    // ============================================================

    it('should throw ConflictError when ExternalBusyBlock overlaps (venue-master)', async () => {
      prismaMock.externalBusyBlock.findFirst.mockResolvedValue({
        id: 'block-1',
        venueId: VENUE_ID,
        staffId: null,
        startsAt: new Date('2026-03-01T14:00:00Z'),
        endsAt: new Date('2026-03-01T15:00:00Z'),
      })

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            tableId: 'table-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(ConflictError)
      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            tableId: 'table-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(/calendario externo/)
    })

    it('should throw ConflictError when ExternalBusyBlock overlaps (staff-personal)', async () => {
      prismaMock.externalBusyBlock.findFirst.mockResolvedValueOnce({
        id: 'block-2',
        venueId: null,
        staffId: 'staff-1',
        startsAt: new Date('2026-03-01T14:00:00Z'),
        endsAt: new Date('2026-03-01T15:00:00Z'),
      })

      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T15:00:00Z'),
            duration: 60,
            assignedStaffId: 'staff-1',
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(ConflictError)
    })

    it('REGRESSION: succeeds when no ExternalBusyBlock matches', async () => {
      prismaMock.externalBusyBlock.findFirst.mockResolvedValueOnce(null)
      const mockCreated = createMockReservation()
      prismaMock.reservation.create.mockResolvedValue(mockCreated)
      prismaMock.reservation.findUnique.mockResolvedValue(null) // unique code

      const result = await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          tableId: 'table-1',
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(result).toBeDefined()
      expect(prismaMock.reservation.create).toHaveBeenCalled()
    })

    it('should calculate deposit when config requires it', async () => {
      const mockCreated = createMockReservation({
        depositAmount: new Prisma.Decimal(200),
        depositStatus: 'PENDING',
      })

      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        if (typeof fn === 'function') return fn(prismaMock)
        return fn
      })
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockResolvedValue(mockCreated)
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(
        makeReservationSettings({
          deposits: {
            enabled: true,
            mode: 'deposit',
            fixedAmount: 200,
            percentageOfTotal: null,
            requiredForPartySizeGte: 5,
          },
        }),
      )

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          partySize: 6,
        },
        PUBLIC_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            depositAmount: new Prisma.Decimal(200),
            depositStatus: 'PENDING',
          }),
        }),
      )
    })

    it('should not require deposit when party size is below threshold', async () => {
      const mockCreated = createMockReservation({ depositAmount: null, depositStatus: null })

      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        if (typeof fn === 'function') return fn(prismaMock)
        return fn
      })
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create.mockResolvedValue(mockCreated)
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(
        makeReservationSettings({
          deposits: {
            enabled: true,
            mode: 'deposit',
            fixedAmount: 200,
            percentageOfTotal: null,
            requiredForPartySizeGte: 5,
          },
        }),
      )

      await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
          partySize: 2,
        },
        PUBLIC_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            depositAmount: null,
            depositStatus: null,
          }),
        }),
      )
    })

    it('should retry on P2034 serialization conflict', async () => {
      const serializationError = Object.assign(new Error('Serialization conflict'), { code: 'P2034' })
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValueOnce(makeReservationSettings({ autoConfirm: true }))
        .mockResolvedValueOnce(makeReservationSettings({ autoConfirm: false }))
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.reservation.findUnique.mockResolvedValue(null)
      prismaMock.reservation.create
        .mockRejectedValueOnce(serializationError)
        .mockImplementationOnce(async ({ data }: any) => createMockReservation(data))

      const result = await createReservation(
        VENUE_ID,
        {
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 60,
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(result).toBeDefined()
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(prismaMock.reservation.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING' }) }),
      )
    })
  })

  // ==========================================
  // LIST / GET
  // ==========================================

  describe('getReservations', () => {
    it('should return paginated results', async () => {
      const mockData = [createMockReservation()]

      prismaMock.$transaction.mockResolvedValue([mockData, 1])

      const result = await getReservations(VENUE_ID, {}, 1, 50)

      expect(result.data).toHaveLength(1)
      expect(result.meta).toEqual({
        total: 1,
        page: 1,
        pageSize: 50,
        totalPages: 1,
      })
    })

    it('should filter by status array', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0])

      await getReservations(VENUE_ID, { status: ['PENDING', 'CONFIRMED'] as any })

      // The findMany call should include status filter
      expect(prismaMock.reservation.findMany).toHaveBeenCalled()
    })

    it('should support search across guest name, phone, and confirmation code', async () => {
      prismaMock.$transaction.mockResolvedValue([[], 0])

      await getReservations(VENUE_ID, { search: 'Juan' })

      expect(prismaMock.reservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([expect.objectContaining({ guestName: { contains: 'Juan', mode: 'insensitive' } })]),
          }),
        }),
      )
    })
  })

  describe('getReservationById', () => {
    it('should return reservation when found', async () => {
      const mockRes = createMockReservation()
      prismaMock.reservation.findFirst.mockResolvedValue(mockRes)

      const result = await getReservationById(VENUE_ID, 'res-1')

      expect(result.id).toBe('res-1')
      expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'res-1', venueId: VENUE_ID },
        }),
      )
    })

    // D6 (16-nov): el historial dice QUIÉN. `byName` es nuevo y opcional; `by` (lo que leen las apps) no cambia.
    it('D6: cada entrada del historial trae el nombre corto de la persona; el kiosco y los ids desconocidos quedan sin nombre', async () => {
      const mockRes = {
        ...createMockReservation(),
        statusLog: [
          { status: 'CONFIRMED', at: '2026-11-16T10:00:00.000Z', by: 'staff-ana' },
          { status: 'CHECKED_IN', at: '2026-11-16T14:05:00.000Z', by: 'service:kiosk', method: 'PHONE' },
          { status: 'CHECKED_IN', at: '2026-11-16T14:06:00.000Z', by: 'staff-borrado' },
          { status: 'PENDING', at: '2026-11-16T09:00:00.000Z', by: null },
        ],
      }
      prismaMock.reservation.findFirst.mockResolvedValue(mockRes as any)
      prismaMock.staff.findMany.mockResolvedValue([{ id: 'staff-ana', firstName: 'Ana', lastName: 'Pérez' }] as any)

      const result: any = await getReservationById(VENUE_ID, 'res-1')

      expect(result.statusLog).toEqual([
        { status: 'CONFIRMED', at: '2026-11-16T10:00:00.000Z', by: 'staff-ana', byName: 'Ana P.' },
        { status: 'CHECKED_IN', at: '2026-11-16T14:05:00.000Z', by: 'service:kiosk', method: 'PHONE' },
        { status: 'CHECKED_IN', at: '2026-11-16T14:06:00.000Z', by: 'staff-borrado' },
        { status: 'PENDING', at: '2026-11-16T09:00:00.000Z', by: null },
      ])
      // Una sola lectura acotada, y sólo de ids de personas (no de «service:…»).
      const args = prismaMock.staff.findMany.mock.calls[0][0] as any
      expect(args.where.id.in.sort()).toEqual(['staff-ana', 'staff-borrado'])
      expect(args.take).toBeLessThanOrEqual(50)
    })

    it('D6: sin entradas de personas no lee Staff', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue({ ...createMockReservation(), statusLog: [] } as any)
      await getReservationById(VENUE_ID, 'res-1')
      expect(prismaMock.staff.findMany).not.toHaveBeenCalled()
    })

    it('should throw NotFoundError when reservation does not exist', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue(null)

      await expect(getReservationById(VENUE_ID, 'nonexistent')).rejects.toThrow(NotFoundError)
    })

    describe('D4 · la corrección de un «No asistió» en el detalle', () => {
      const base = { pending: ['CLASS_UNPAID'], resolvedAt: null, source: 'DASHBOARD', createdAt: new Date('2026-10-28T15:00:00Z') }
      const detalle = (correccion: unknown) =>
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CHECKED_IN', noShowCorrection: correccion }))

      it('trae la corrección y SU autor («Ana G.»), con una sola consulta extra y acotada', async () => {
        detalle({ ...base, actorStaffId: 'staff-1' })
        prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Ana', lastName: 'gómez' } as any)

        const result = await getReservationById(VENUE_ID, 'res-1')

        expect(result.noShowCorrection).toEqual({ ...base, actorName: 'Ana G.' })
        expect(result.noShowCorrection).not.toHaveProperty('actorStaffId')
        const { include } = prismaMock.reservation.findFirst.mock.calls[0][0]
        expect(include.noShowCorrection).toEqual({
          select: { pending: true, resolvedAt: true, source: true, createdAt: true, actorStaffId: true },
        })
        expect(include.customer).toBeDefined() // el resto del detalle no cambia
        expect(prismaMock.staff.findUnique).toHaveBeenCalledTimes(1)
        expect(prismaMock.staff.findUnique).toHaveBeenCalledWith({ where: { id: 'staff-1' }, select: { firstName: true, lastName: true } })
      })

      it('el nombre lleva la inicial en mayúscula y sin apellido queda sólo el nombre', async () => {
        detalle({ ...base, actorStaffId: 'staff-1' })
        prismaMock.staff.findUnique.mockResolvedValue({ firstName: ' Ana ', lastName: ' gómez ruiz ' } as any)
        expect((await getReservationById(VENUE_ID, 'res-1')).noShowCorrection?.actorName).toBe('Ana G.')

        detalle({ ...base, actorStaffId: 'staff-1' })
        prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Ana', lastName: '' } as any)
        expect((await getReservationById(VENUE_ID, 'res-1')).noShowCorrection?.actorName).toBe('Ana')
      })

      it('🔴 si la corrigió el kiosco (sin actorStaffId) el autor es null y no consulta personal', async () => {
        detalle({ ...base, source: 'KIOSK', actorStaffId: null })

        const result = await getReservationById(VENUE_ID, 'res-1')

        expect(result.noShowCorrection).toEqual({ ...base, source: 'KIOSK', actorName: null })
        expect(prismaMock.staff.findUnique).not.toHaveBeenCalled()
      })

      it('si el personal ya no existe, el autor es null (no truena el detalle)', async () => {
        detalle({ ...base, actorStaffId: 'staff-borrado' })
        prismaMock.staff.findUnique.mockResolvedValue(null)

        expect((await getReservationById(VENUE_ID, 'res-1')).noShowCorrection).toEqual({ ...base, actorName: null })
      })

      it('una reserva sin corrección no consulta personal y no inventa la llave', async () => {
        detalle(null)

        const result = await getReservationById(VENUE_ID, 'res-1')

        expect(result.noShowCorrection).toBeNull()
        expect(prismaMock.staff.findUnique).not.toHaveBeenCalled()
      })
    })

    // Regression — multi-service appointments store the lead service in
    // productId and the full ordered list in productIds[] (scalar text[], not a
    // relation). Before `attachServices`, only the lead `product` was returned
    // so the 2nd service silently disappeared from the dashboard detail.
    it('resolves the full ordered service list from productIds (multi-service)', async () => {
      const mockRes = createMockReservation({
        productId: 'p-baby',
        productIds: ['p-baby', 'p-manipedi'],
        product: { id: 'p-baby', name: 'Baby Boomer', price: new Prisma.Decimal(150) },
      })
      prismaMock.reservation.findFirst.mockResolvedValue(mockRes)
      // findMany returns unordered — attachServices must re-order to productIds
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'p-manipedi', name: 'Manicure + Pedicure + Spa', price: new Prisma.Decimal(800), duration: 70 },
        { id: 'p-baby', name: 'Baby Boomer', price: new Prisma.Decimal(150), duration: 25 },
      ] as any)

      const result = await getReservationById(VENUE_ID, 'res-1')

      expect(result.services.map(s => s.name)).toEqual(['Baby Boomer', 'Manicure + Pedicure + Spa'])
      expect(result.services.map(s => s.duration)).toEqual([25, 70])
      expect(prismaMock.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['p-baby', 'p-manipedi'] } } }))
    })

    it('falls back to the single productId when productIds is empty (legacy single-service)', async () => {
      const mockRes = createMockReservation({
        productId: 'p-legacy',
        product: { id: 'p-legacy', name: 'Corte', price: new Prisma.Decimal(200) },
      })
      prismaMock.reservation.findFirst.mockResolvedValue(mockRes)
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'p-legacy', name: 'Corte', price: new Prisma.Decimal(200), duration: 30 },
      ] as any)

      const result = await getReservationById(VENUE_ID, 'res-1')

      expect(result.services.map(s => s.name)).toEqual(['Corte'])
      expect(prismaMock.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['p-legacy'] } } }))
    })

    it('returns an empty service list for table-only reservations (no product lookup)', async () => {
      const mockRes = createMockReservation() // productId null, no productIds
      prismaMock.reservation.findFirst.mockResolvedValue(mockRes)

      const result = await getReservationById(VENUE_ID, 'res-1')

      expect(result.services).toEqual([])
      expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    })
  })

  describe('getReservationByCancelSecret', () => {
    it('should find reservation by cancel secret (public route)', async () => {
      const mockRes = createMockReservation()
      prismaMock.reservation.findFirst.mockResolvedValue(mockRes)

      const result = await getReservationByCancelSecret('venue-slug', fijo('cancel-secret-uuid'))

      expect(result).toBeDefined()
      expect(prismaMock.reservation.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { cancelSecret: fijo('cancel-secret-uuid'), venue: { slug: 'venue-slug' } },
        }),
      )
    })

    it('should throw NotFoundError for invalid cancel secret', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue(null)

      await expect(getReservationByCancelSecret('venue-slug', 'bad-secret')).rejects.toThrow(NotFoundError)
    })

    // hz:ea4f509b:D2: la liga de una reserva cambiada de clase abre la VIGENTE (siguiendo la cadena) y dice de cuál vino.
    it('la liga de una reserva cambiada de clase abre la vigente: la cadena entera en UNA consulta, sin tope de cambios (Codex r4 #7)', async () => {
      const cadena = Array.from({ length: 25 }, (_, i) => ({ id: `r${i + 1}` }))
      prismaMock.$queryRaw.mockResolvedValue(cadena as any)
      prismaMock.reservation.findFirst
        .mockResolvedValueOnce(
          createMockReservation({ id: 'r1', confirmationCode: 'RES-1', venueId: VENUE_ID, changedToReservationId: 'r2' }),
        )
        .mockResolvedValueOnce(
          createMockReservation({ id: 'r25', confirmationCode: 'RES-25', venueId: VENUE_ID, changedToReservationId: null }),
        )

      const result = await getReservationByCancelSecret('venue-slug', fijo('liga-vieja'))

      expect(result).toMatchObject({ id: 'r25', confirmationCode: 'RES-25', abiertaConLigaDe: 'RES-1', idDeLaLiga: 'r1' })
      expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
      expect(prismaMock.reservation.findFirst).toHaveBeenCalledTimes(2)
      expect(prismaMock.reservation.findFirst.mock.calls[1][0]).toMatchObject({ where: { id: 'r25', venueId: VENUE_ID } })
    })

    it('la liga de una reserva que no se cambió es ella misma (abiertaConLigaDe null), sin buscar cadena', async () => {
      prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ id: 'r1', changedToReservationId: null }))
      expect(await getReservationByCancelSecret('venue-slug', fijo('liga'))).toMatchObject({ abiertaConLigaDe: null, idDeLaLiga: 'r1' })
      expect(prismaMock.reservation.findFirst).toHaveBeenCalledTimes(1)
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })
  })

  // hz:ea4f509b:D2 (dirección del founder, 7-dic): cada acción manda la reserva que la persona VIO.
  describe('reservaVista (la reserva que la persona vio, desde su liga)', () => {
    const liga = { venueId: VENUE_ID, idDeLaLiga: 'r1' }

    it('sin código (una página vieja): la de su propia liga, no la vigente', async () => {
      const { reservaVista } = await import('@/services/dashboard/reservation.dashboard.service')
      expect(await reservaVista(liga, undefined)).toBe('r1')
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    })

    it('con el código que vio, si es de la cadena de esa liga: ésa', async () => {
      const { reservaVista } = await import('@/services/dashboard/reservation.dashboard.service')
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }] as any)
      prismaMock.reservation.findFirst.mockResolvedValue({ id: 'r2' } as any)

      expect(await reservaVista(liga, 'RES-2')).toBe('r2')
      expect(prismaMock.reservation.findFirst.mock.calls[0][0]).toMatchObject({
        where: { venueId: VENUE_ID, confirmationCode: 'RES-2', id: { in: ['r1', 'r2'] } },
      })
    })

    it('🔴 un código que no es de esa liga → 409 RESERVATION_CHANGED con la de hoy (nunca actúa sobre otra reserva)', async () => {
      const { reservaVista } = await import('@/services/dashboard/reservation.dashboard.service')
      prismaMock.$queryRaw.mockResolvedValue([{ id: 'r1' }, { id: 'r2' }] as any)
      prismaMock.reservation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
        id: 'r2',
        confirmationCode: 'RES-2',
        status: 'CONFIRMED',
        startsAt: new Date('2026-12-12T16:00:00Z'),
        product: { name: 'Yoga' },
        venue: { timezone: 'America/Mexico_City' },
      } as any)

      const err = await reservaVista(liga, 'RES-AJENA').catch(e => e)

      expect(err).toBeInstanceOf(ConflictError)
      expect(err).toMatchObject({
        code: 'RESERVATION_CHANGED',
        details: { reservationId: 'r2', confirmationCode: 'RES-2', status: 'CONFIRMED', className: 'Yoga' },
      })
      expect(err.message).toBe('La reserva cambió: ahora es Yoga sáb 12 de dic, 10:00 (RES-2). Revisa y vuelve a intentarlo.')
    })
  })

  // ==========================================
  // STATE TRANSITIONS
  // ==========================================

  describe('State Transitions', () => {
    describe('confirmReservation', () => {
      it('should transition PENDING -> CONFIRMED', async () => {
        const mockPending = createMockReservation({ status: 'PENDING' })
        const mockConfirmed = createMockReservation({ status: 'CONFIRMED' })

        prismaMock.reservation.findFirst.mockResolvedValue(mockPending)
        prismaMock.reservation.update.mockResolvedValue(mockConfirmed)
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(mockConfirmed)

        const result = await confirmReservation(VENUE_ID, 'res-1', STAFF_ID)

        expect(result.status).toBe('CONFIRMED')
        expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'CONFIRMED',
              confirmedAt: expect.any(Date),
            }),
          }),
        )
      })

      it('should reject CHECKED_IN -> CONFIRMED (invalid)', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CHECKED_IN' }))

        await expect(confirmReservation(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow(BadRequestError)
      })
    })

    // Fase 0.C: el check-in vive en src/services/reservation/checkIn.service.ts (comando puro +
    // wrapper que abre la orden). PENDING → CHECKED_IN ahora es válido (las apps mandan PENDING)
    // y es idempotente. Sus tests: tests/unit/services/reservation/checkIn.*.test.ts.

    describe('completeReservation', () => {
      it('si ya estaba completada, el error lleva código y estado, con el mismo texto de siempre', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'COMPLETED' }))

        await expect(completeReservation(VENUE_ID, 'r1', 'staff-1')).rejects.toMatchObject({
          message: 'No se puede cambiar de COMPLETED a COMPLETED. Transiciones validas: ninguna',
          code: 'RESERVATION_INVALID_TRANSITION',
          details: { status: 'COMPLETED' },
        })
      })

      it('should transition CHECKED_IN -> COMPLETED', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CHECKED_IN' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'COMPLETED' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'COMPLETED' }))

        const result = await completeReservation(VENUE_ID, 'res-1', 'staff-1')

        expect(result.status).toBe('COMPLETED')
        // hz:00e03653:D9: la Bitácora dice quién la completó.
        expect(activityLogService.logAction).toHaveBeenCalledWith(
          expect.objectContaining({ action: 'RESERVATION_COMPLETED', staffId: 'staff-1' }),
        )
        expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'COMPLETED',
              completedAt: expect.any(Date),
            }),
          }),
        )
      })

      // hz:97e5caff:D1: los casos con dinero de verdad van en tests/integration/reservations/completar-cuenta-sin-cobrar.
      it('🔴 dice la cuenta que sigue sin cobrar; si no se pudo leer, no inventa que no debe nada', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CHECKED_IN' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'COMPLETED' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'COMPLETED' }))
        const cuenta = {
          id: 'o-1',
          orderNumber: 'RES-1',
          status: 'PENDING',
          paymentStatus: 'PENDING',
          subtotal: 200,
          discountAmount: 0,
          serviceChargeAmount: 0,
          taxAmount: 0,
          contratoDePrecio: null,
          thirdPartyCashDue: null,
          cashTipDue: null,
          tableId: null,
          payments: [],
        }
        prismaMock.order.findFirst
          .mockResolvedValueOnce(null) // no se juntó con otra
          .mockResolvedValueOnce({ id: 'o-1' })
          .mockResolvedValueOnce(cuenta)
        expect(await completeReservation(VENUE_ID, 'res-1', 'staff-1')).toMatchObject({
          status: 'COMPLETED',
          unpaidOrder: { id: 'o-1', orderNumber: 'RES-1', amountDueCents: 20000, isTableOrder: false },
        })

        prismaMock.order.findFirst.mockReset()
        prismaMock.order.findFirst.mockRejectedValueOnce(new Error('sin base'))
        const res = await completeReservation(VENUE_ID, 'res-1', 'staff-1')
        expect(res.status).toBe('COMPLETED')
        expect(res).not.toHaveProperty('unpaidOrder')
      })

      it('should reject CONFIRMED -> COMPLETED (must check in first)', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CONFIRMED' }))

        await expect(completeReservation(VENUE_ID, 'res-1', 'staff-1')).rejects.toThrow(BadRequestError)
      })
    })

    describe('markNoShow del sistema con una llegada de pase por confirmar', () => {
      it('no cierra la reserva si su visita de pase sigue pendiente y vigente (bajo el candado de la fila)', async () => {
        prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'res-1' }])
        prismaMock.aggregatorVisit.count.mockResolvedValueOnce(1)

        await expect(markNoShow(VENUE_ID, 'res-1', 'SYSTEM')).rejects.toMatchObject({ code: PASS_ARRIVAL_PENDING })
        expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
        // El candado de la fila (FOR UPDATE) se toma ANTES de contar las visitas: sin eso la ingesta podría colarse entre medio.
        const sqlDe = (call: unknown[]) => (Array.isArray(call[0]) ? (call[0] as string[]).join('?') : String(call[0]))
        const candado = prismaMock.$queryRaw.mock.calls.findIndex((call: unknown[]) => sqlDe(call).includes('FOR UPDATE'))
        expect(candado).toBeGreaterThanOrEqual(0)
        expect(prismaMock.$queryRaw.mock.invocationCallOrder[candado]).toBeLessThan(
          prismaMock.aggregatorVisit.count.mock.invocationCallOrder[0],
        )
      })

      // hz:ea4f509b:D2 (Codex r1 #8): el cierre automático eligió la reserva y, antes de su candado, recepción la movió a otra clase.
      it('🔴 la reserva ya está en una clase que no ha empezado ⇒ el cierre automático no la marca', async () => {
        prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'res-1', startsAt: new Date(Date.now() + 3_600_000) }])

        await expect(markNoShow(VENUE_ID, 'res-1', 'SYSTEM')).rejects.toMatchObject({ code: 'NO_SHOW_NOT_DUE' })
        expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
      })

      it('🔴 la movieron a una clase que YA empezó (dentro de su tolerancia) ⇒ tampoco la marca: la hora no es la que vio el job (Codex r2 #3)', async () => {
        const vista = new Date(Date.now() - 3 * 3_600_000)
        prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'res-1', startsAt: new Date(Date.now() - 60_000) }])

        await expect(markNoShow(VENUE_ID, 'res-1', 'SYSTEM', { startsAtVisto: vista })).rejects.toMatchObject({ code: 'NO_SHOW_NOT_DUE' })
        expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
      })

      it('con la misma hora que vio el job, la marca como siempre', async () => {
        const vista = new Date(Date.now() - 3 * 3_600_000)
        prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'res-1', startsAt: vista }])
        prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 1 } as any)
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValueOnce(createMockReservation({ status: 'NO_SHOW' }))

        const err = await markNoShow(VENUE_ID, 'res-1', 'SYSTEM', { startsAtVisto: vista }).then(
          () => null,
          e => e,
        )

        expect(err?.code).not.toBe('NO_SHOW_NOT_DUE')
        expect(prismaMock.reservation.updateMany).toHaveBeenCalled()
      })

      it('el no-show manual no consulta visitas', async () => {
        prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 1 } as any)
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValueOnce(createMockReservation({ status: 'NO_SHOW' }))

        await markNoShow(VENUE_ID, 'res-1', STAFF_ID).catch(() => undefined)

        expect(prismaMock.aggregatorVisit.count).not.toHaveBeenCalled()
      })
    })

    describe('markNoShow', () => {
      it('devuelve la clase en la misma transacción que la marca (hz:2790c379:D5)', async () => {
        jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue({
          ...makeReservationSettings(),
          cancellation: { ...makeReservationSettings().cancellation, creditNoShowRefund: true },
        })
        const refund = jest
          .spyOn(creditPackPublicService, 'refundCreditsForReservation')
          .mockResolvedValue({ creditsRefunded: 1, policyApplied: 'ALWAYS' })
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'NO_SHOW' }))

        await markNoShow(VENUE_ID, 'res-1', STAFF_ID)

        expect(refund).toHaveBeenCalledWith(
          expect.objectContaining({ venueId: VENUE_ID, reservationId: 'res-1' }),
          prismaMock, // la conexión de la transacción: sin ella, la devolución correría aparte
        )
        // D4: «Sí llegó» re-descuenta lo que se devolvió con ESTE prefijo; renombrarlo en un solo lado lo rompería en silencio.
        expect(NO_SHOW_REFUND_REASON_PREFIX).toBe('No-show refund')
        expect(refund.mock.calls[0][0].reasonPrefix).toBe(NO_SHOW_REFUND_REASON_PREFIX)
      })

      it('should transition CONFIRMED -> NO_SHOW', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'NO_SHOW' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'NO_SHOW' }))

        const result = await markNoShow(VENUE_ID, 'res-1', STAFF_ID)

        expect(result.status).toBe('NO_SHOW')
        expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'NO_SHOW',
              noShowAt: expect.any(Date),
            }),
          }),
        )
      })

      // PENDING -> NO_SHOW is intentionally allowed so the auto-no-show worker
      // can mark unconfirmed reservations whose customer never arrived (e.g.
      // autoConfirm=false venues, or unpaid-deposit reservations past startsAt).
      it('should transition PENDING -> NO_SHOW (unconfirmed customer never arrived)', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'PENDING' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'NO_SHOW' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'NO_SHOW' }))

        const result = await markNoShow(VENUE_ID, 'res-1', STAFF_ID)

        expect(result.status).toBe('NO_SHOW')
        expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'NO_SHOW',
              noShowAt: expect.any(Date),
            }),
          }),
        )
      })
    })

    describe('cancelReservation', () => {
      it('should transition PENDING -> CANCELLED with reason', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'PENDING' }))
        prismaMock.reservation.update.mockResolvedValue(
          createMockReservation({
            status: 'CANCELLED',
            cancelledBy: 'CUSTOMER',
            cancellationReason: 'Changed plans',
          }),
        )
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(
          createMockReservation({
            status: 'CANCELLED',
            cancelledBy: 'CUSTOMER',
            cancellationReason: 'Changed plans',
          }),
        )

        const result = await cancelReservation(VENUE_ID, 'res-1', 'CUSTOMER', 'Changed plans')

        expect(result.status).toBe('CANCELLED')
        expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              status: 'CANCELLED',
              cancelledAt: expect.any(Date),
              cancelledBy: 'CUSTOMER',
              cancellationReason: 'Changed plans',
            }),
          }),
        )
      })

      // hz:cc60a312:D2: quien cancela es el negocio ⇒ la clienta recibe el aviso (correo y WhatsApp); si cancela ella, no.
      it('avisa a la clienta cuando cancela el personal, una sola vez, como reservación suelta', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'CANCELLED' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'CANCELLED' }))

        await cancelReservation(VENUE_ID, 'res-1', STAFF_ID, 'Cancelada por staff')

        expect(avisarClaseCancelada).toHaveBeenCalledTimes(1)
        expect(avisarClaseCancelada).toHaveBeenCalledWith({ venueId: VENUE_ID, reservationIds: ['res-1'], tipo: 'RESERVACION' })
      })

      it('no la avisa cuando cancela ella misma', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'CANCELLED' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'CANCELLED' }))

        await cancelReservation(VENUE_ID, 'res-1', 'CUSTOMER')

        expect(avisarClaseCancelada).not.toHaveBeenCalled()
      })

      it('should transition CONFIRMED -> CANCELLED', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CONFIRMED' }))
        prismaMock.reservation.update.mockResolvedValue(createMockReservation({ status: 'CANCELLED' }))
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'CANCELLED' }))

        const result = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID)
        expect(result.status).toBe('CANCELLED')
      })

      it('si falla resolver el depósito, la reserva ya cancelada no se contesta como error (Codex r1 #2 de D10)', async () => {
        const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger)
        prismaMock.reservation.findFirst
          .mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' })) // la transición
          .mockRejectedValueOnce(new Error('base caída')) // el depósito
        // Pagado al cancelar: sólo ése pasa por el manejo del depósito (el que se cobra después lo devuelve el camino del cobro).
        prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(createMockReservation({ status: 'CANCELLED', depositStatus: 'PAID' }))

        const result = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID)

        expect(result.status).toBe('CANCELLED')
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[RESERVATION DEPOSIT]'), expect.any(Error))
      })

      it('should reject COMPLETED -> CANCELLED (terminal state)', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'COMPLETED' }))

        await expect(cancelReservation(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow(BadRequestError)
      })

      it('should reject NO_SHOW -> CANCELLED (terminal state)', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'NO_SHOW' }))

        await expect(cancelReservation(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow(BadRequestError)
      })

      // hz:ea4f509b:D2 (Codex r5 #4, founder 7-dic «como D1»): RECEPCIÓN o el MCP repiten «Cancelar» tras perder la respuesta.
      it('🔴 ya estaba cancelada (sin cambio de clase) → «listo» con lo que quedó, sin cancelar ni devolver otra vez', async () => {
        const refund = jest.spyOn(creditPackPublicService, 'refundCreditsForReservation')
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: 'CANCELLED', changedToReservationId: null }))

        const result = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID)

        expect(result).toMatchObject({ status: 'CANCELLED', creditsRefunded: 0, yaEstabaCancelada: true })
        expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
        expect(refund).not.toHaveBeenCalled()
      })

      // Codex r5 #4: dos cancelaciones a la vez (o la repetida con la primera todavía en camino): la que pierde también es «listo».
      it('🔴 pierde la carrera contra otra cancelación → «listo» con lo que quedó, sin devolver otra vez', async () => {
        const refund = jest.spyOn(creditPackPublicService, 'refundCreditsForReservation')
        prismaMock.reservation.findFirst
          .mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
          .mockResolvedValueOnce(createMockReservation({ status: 'CANCELLED', changedToReservationId: null }))
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 0 })

        const result = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID)

        expect(result).toMatchObject({ status: 'CANCELLED', creditsRefunded: 0, yaEstabaCancelada: true })
        expect(refund).not.toHaveBeenCalled()
      })

      // Codex r5 #2: el panel pierde la carrera contra un cambio de clase: 409 con la de hoy (la pantalla relee), no «Recarga».
      it('🔴 pierde la carrera contra un cambio de clase → 409 RESERVATION_CHANGED con la de hoy', async () => {
        prismaMock.reservation.findFirst
          .mockResolvedValueOnce(createMockReservation({ id: 'res-1', status: 'CONFIRMED' }))
          .mockResolvedValueOnce(createMockReservation({ id: 'res-1', status: 'CANCELLED', changedToReservationId: 'res-2' }))
          .mockResolvedValueOnce({
            id: 'res-2',
            confirmationCode: 'RES-2',
            status: 'CONFIRMED',
            startsAt: new Date('2026-12-12T17:00:00Z'),
            product: { name: 'Yoga' },
            venue: { timezone: 'America/Mexico_City' },
          } as any)
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 0 })
        prismaMock.$queryRaw.mockResolvedValue([{ id: 'res-1' }, { id: 'res-2' }] as any)

        const err = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID).catch(e => e)

        expect(err).toBeInstanceOf(ConflictError)
        expect(err).toMatchObject({ code: 'RESERVATION_CHANGED', details: { reservationId: 'res-2', confirmationCode: 'RES-2' } })
      })

      it('pierde la carrera contra otro cambio (llegó) → sigue el error de siempre', async () => {
        prismaMock.reservation.findFirst
          .mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
          .mockResolvedValueOnce(createMockReservation({ status: 'CHECKED_IN', changedToReservationId: null }))
        prismaMock.reservation.updateMany.mockResolvedValue({ count: 0 })

        await expect(cancelReservation(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow('ya fue modificada por otro proceso')
      })

      // hz:ea4f509b:D2 (Codex r4 #1): el panel, el MCP o la página que todavía enseñan la reserva de antes de un cambio de clase.
      it('🔴 una reserva que se cambió de clase → 409 RESERVATION_CHANGED con la de hoy, sin tocar nada', async () => {
        prismaMock.reservation.findFirst
          .mockResolvedValueOnce(createMockReservation({ id: 'res-1', status: 'CANCELLED', changedToReservationId: 'res-2' }))
          .mockResolvedValueOnce({
            id: 'res-3',
            confirmationCode: 'RES-3',
            status: 'CONFIRMED',
            startsAt: new Date('2026-12-12T17:00:00Z'),
            product: { name: 'Yoga' },
            venue: { timezone: 'America/Mexico_City' },
          } as any)
        prismaMock.$queryRaw.mockResolvedValue([{ id: 'res-1' }, { id: 'res-2' }, { id: 'res-3' }] as any)

        const err = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID).catch(e => e)

        expect(err).toBeInstanceOf(ConflictError)
        expect(err).toMatchObject({ code: 'RESERVATION_CHANGED', details: { reservationId: 'res-3', confirmationCode: 'RES-3' } })
        expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
      })

      // hz:ea4f509b:D2 (dirección A, 7-dic): lo del depósito pagado se decide DENTRO de la cancelación y la devolución la hace un solo
      // dueño (`devolucionDelDeposito.ts`). Repetir «Cancelar» ya no llama a Stripe: contesta lo que hay.
      describe('depósito pagado: se decide con la cancelación; la devolución es de su dueño', () => {
        const pagada = (extra: Record<string, any> = {}) =>
          createMockReservation({ status: 'CANCELLED', depositStatus: 'PAID', depositProcessorRef: 'pi_1', refundStatus: null, ...extra })
        let errorSpy: jest.SpyInstance
        let devolver: jest.SpyInstance
        beforeEach(() => {
          errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger)
          devolver = jest.spyOn(devolucionDelDeposito, 'devolverDepositoPedido').mockResolvedValue(undefined)
          prismaMock.reservation.update.mockImplementation((async ({ data }: any) => pagada(data)) as any)
        })
        afterEach(() => {
          errorSpy.mockRestore()
          devolver.mockRestore()
        })
        /** Las lecturas de una cancelación con algo que decidir: la transición, la de `decidirDeposito` y, si llega, la final. */
        const decidiendo = (suya: any) =>
          prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' })).mockResolvedValueOnce(suya)

        it('🔴 a tiempo: la devolución queda pedida en la MISMA transacción que la cancelación', async () => {
          const suya = pagada({ startsAt: new Date(Date.now() + 72 * 3_600_000) })
          decidiendo(suya)
          devolver.mockRejectedValue(new Error('base caída')) // lo de después no llega: la cancelación sigue en pie
          prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(suya)

          const result = await cancelReservation(VENUE_ID, 'res-1', 'CUSTOMER')

          expect(result).toMatchObject({ status: 'CANCELLED', yaEstabaCancelada: false })
          expect(prismaMock.reservation.update).toHaveBeenCalledWith({
            where: { id: 'res-1', venueId: VENUE_ID },
            data: expect.objectContaining({ refundStatus: 'PENDING', refundRequestedAt: expect.any(Date), refundRetryCount: 0 }),
          })
        })

        // Codex r8 A#7: si la lectura final falla, la respuesta no puede salir de la copia de ANTES de pedir la devolución («Pago
        // recibido» con el dinero en camino de regreso).
        it.each([
          ['a tiempo', 72, { depositStatus: 'PAID', refundStatus: 'PENDING' }],
          ['tarde y el negocio podría quedárselo', 1, { depositStatus: 'PAID', refundStatus: null }],
        ])('🔴 %s y falla la lectura final: la respuesta ya dice lo que se decidió', async (_caso, horas, esperado) => {
          jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue({
            ...makeReservationSettings(),
            cancellation: { ...makeReservationSettings().cancellation, forfeitDeposit: true, minHoursBeforeStart: 24 },
          })
          const suya = pagada({ startsAt: new Date(Date.now() + horas * 3_600_000) })
          if (esperado.refundStatus) decidiendo(suya)
          else prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' })) // sólo la transición
          prismaMock.reservation.findFirst.mockRejectedValueOnce(new Error('la base no contestó')) // la lectura final
          prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(suya)

          const result = await cancelReservation(VENUE_ID, 'res-1', 'CUSTOMER')

          expect(result).toMatchObject({ status: 'CANCELLED', ...esperado })
        })

        it('🔴 tras guardar intenta la devolución UNA vez y contesta lo que quedó, leído al final', async () => {
          const suya = pagada({ startsAt: new Date(Date.now() + 72 * 3_600_000) })
          decidiendo(suya).mockResolvedValueOnce({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED', refundFailedReason: null } as any) // la final
          prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(suya)

          const result = await cancelReservation(VENUE_ID, 'res-1', 'CUSTOMER')

          expect(devolver).toHaveBeenCalledTimes(1)
          expect(devolver).toHaveBeenCalledWith('res-1', VENUE_ID)
          expect(result).toMatchObject({ depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' })
        })

        // hz:0e9fdf20:D4: antes lo retenía el sistema.
        it('🔴 tarde y el negocio podría quedárselo: nadie contestó, no se escribe nada sobre el depósito', async () => {
          jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue({
            ...makeReservationSettings(),
            cancellation: { ...makeReservationSettings().cancellation, forfeitDeposit: true, minHoursBeforeStart: 24 },
          })
          prismaMock.reservation.findFirst.mockResolvedValueOnce(createMockReservation({ status: 'CONFIRMED' }))
          prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(pagada({ startsAt: new Date(Date.now() + 3_600_000) }))

          await cancelReservation(VENUE_ID, 'res-1', 'CUSTOMER')

          expect(prismaMock.reservation.update).not.toHaveBeenCalled()
        })

        it.each([
          ['devolución en proceso', { refundStatus: 'PENDING' }],
          ['devolución fallida (la ve el dueño)', { refundStatus: 'FAILED' }],
          ['sin devolución pedida', { refundStatus: null }],
          ['devolución terminada', { refundStatus: 'SUCCEEDED', depositStatus: 'REFUNDED' }],
          ['depósito ya retenido', { depositStatus: 'FORFEITED' }],
        ])('🔴 repetir «Cancelar» (%s) no llama a Stripe y contesta lo que hay', async (_caso, extra) => {
          prismaMock.reservation.findFirst.mockResolvedValueOnce(pagada(extra)).mockResolvedValueOnce(pagada(extra))

          const result = await cancelReservation(VENUE_ID, 'res-1', STAFF_ID)

          expect(devolver).not.toHaveBeenCalled()
          expect(result).toMatchObject({ status: 'CANCELLED', yaEstabaCancelada: true, ...extra })
        })
      })
    })

    describe('transition - reservation not found', () => {
      it('should throw NotFoundError when reservation does not exist', async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(null)

        await expect(confirmReservation(VENUE_ID, 'nonexistent', STAFF_ID)).rejects.toThrow(NotFoundError)
        await expect(completeReservation(VENUE_ID, 'nonexistent', 'staff-1')).rejects.toThrow(NotFoundError)
        await expect(markNoShow(VENUE_ID, 'nonexistent', STAFF_ID)).rejects.toThrow(NotFoundError)
        await expect(cancelReservation(VENUE_ID, 'nonexistent', STAFF_ID)).rejects.toThrow(NotFoundError)
      })
    })
  })

  // ==========================================
  // UPDATE
  // ==========================================

  describe('updateReservation', () => {
    const lockedReservation = (overrides: Record<string, unknown> = {}) => {
      const reservation = createMockReservation({ tableId: null, productIds: [], ...overrides })
      return {
        id: reservation.id,
        venueId: reservation.venueId,
        startsAt: reservation.startsAt,
        endsAt: reservation.endsAt,
        // `blockedEndsAt` es NOT NULL y su backfill documentado en el schema es `endsAt`
        // (sin buffer, el bloque del negocio termina cuando termina el servicio).
        blockedEndsAt: (reservation as { blockedEndsAt?: Date }).blockedEndsAt ?? reservation.endsAt,
        duration: reservation.duration,
        productId: reservation.productId,
        productIds: reservation.productIds,
        tableId: reservation.tableId,
        assignedStaffId: reservation.assignedStaffId,
        partySize: reservation.partySize,
        classSessionId: reservation.classSessionId,
        customerId: reservation.customerId ?? null,
        status: reservation.status,
        createdAt: reservation.createdAt,
        politicaDesde: null,
        updatedAt: reservation.updatedAt,
      }
    }

    const mockProductTypes = (types: Record<string, string>) => {
      prismaMock.product.findFirst.mockImplementation(async (args: any) => {
        const id = args.where.id as string
        const type = types[id]
        return type
          ? {
              id,
              price: new Prisma.Decimal(100),
              eventCapacity: null,
              type,
            }
          : null
      })
    }

    beforeEach(() => {
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedReservation())
      jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligibleForPersistedProducts').mockResolvedValue()
      jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([])
      prismaMock.reservation.update.mockResolvedValue(createMockReservation({ tableId: null }))
    })

    it('rejects a foreign Staff.id on a legacy appointment update before any write', async () => {
      const existing = createMockReservation({
        tableId: null,
        productId: 'legacy-appointment',
        productIds: [],
        assignedStaffId: 'staff-current',
      })
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', showStaffPicker: false }))
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'legacy-appointment',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.staffVenue.findFirst.mockResolvedValue(null)

      await expect(
        updateReservation(VENUE_ID, existing.id, { assignedStaffId: 'foreign-staff' }, DASHBOARD_WRITE, STAFF_ID),
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/no pertenece/i) })

      expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledWith({
        where: { staffId: 'foreign-staff', venueId: VENUE_ID, active: true, staff: { active: true } },
        select: { venue: { select: { organizationId: true } } },
      })
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    })

    // hz:01434b10:D5: la app elegía a otro cliente, el SERVIDOR tiraba su id y contestaba bien: «¡Reserva actualizada!» con el de antes.
    describe('el cliente de una reserva no se cambia al editarla', () => {
      const deCliente = (customerId: string | null) => {
        const existing = createMockReservation({ tableId: null, productIds: [], productId: null, customerId })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        return existing
      }
      const editar = (id: string, customerId: string | null | undefined) =>
        updateReservation(VENUE_ID, id, { customerId, internalNotes: 'Trae a su hija' }, DASHBOARD_WRITE, STAFF_ID)

      it.each([
        ['de un cliente a otro', 'cust-ana'],
        ['de un invitado a un cliente', null],
      ])('%s ⇒ 400 con qué hacer, y no se guarda nada de ese envío', async (_caso, actual) => {
        const existing = deCliente(actual)
        prismaMock.customer.findFirst.mockResolvedValue({ juntadaConId: null } as any)

        await expect(editar(existing.id, 'cust-rosa')).rejects.toMatchObject({
          statusCode: 400,
          code: 'RESERVATION_CUSTOMER_LOCKED',
          message: expect.stringMatching(/cancélala y agenda otra/i),
        })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it.each([
        ['el mismo cliente (las apps instaladas lo mandan siempre)', 'cust-ana'],
        ['sin cliente', undefined],
        ['cliente nulo', null],
      ])('%s ⇒ guarda lo demás y nunca escribe el cliente', async (_caso, mandado) => {
        const existing = deCliente('cust-ana')

        await editar(existing.id, mandado)

        const { data } = prismaMock.reservation.update.mock.calls[0][0] as any
        expect(data.internalNotes).toBe('Trae a su hija')
        expect(data).not.toHaveProperty('customerId')
      })

      it('el id viejo de una ficha que se juntó con la de la reserva ⇒ es la misma persona: guarda', async () => {
        const existing = deCliente('cust-ana')
        prismaMock.customer.findFirst.mockResolvedValue({ juntadaConId: 'cust-ana' } as any)

        await editar(existing.id, 'cust-ana-repetida')

        expect(prismaMock.customer.findFirst).toHaveBeenCalledWith({
          where: { id: 'cust-ana-repetida', venueId: VENUE_ID },
          select: { juntadaConId: true },
        })
        expect(prismaMock.reservation.update).toHaveBeenCalled()
      })

      // «Continuar como invitado» en las apps ya instaladas: el nombre y ningún cliente (su JSON omite los nulos, Codex r4).
      it.each([
        ['la app la pasa a invitado ⇒ 400', { guestName: 'Beto', partySize: 2 }, true, true],
        ['la app la pasa a quien se llama igual ⇒ 400', { guestName: 'Ana G', guestEmail: 'otra@example.com' }, true, true],
        ['la app manda el cliente nulo y un nombre ⇒ 400', { customerId: null, guestName: 'Beto' }, true, true],
        ['la app conserva al cliente ⇒ guarda', { customerId: 'cust-ana', partySize: 2 }, true, false],
        [
          'la app la pasa a un nombre invisible, que para Kotlin no es vacío (Codex r5) ⇒ 400',
          { guestName: '\uFEFF', guestEmail: 'b@example.com' },
          true,
          true,
        ],
        ['la app manda el nombre nulo ⇒ guarda', { guestName: null, partySize: 2 }, true, false],
        ['corregir sólo su contacto ⇒ guarda', { guestPhone: '5599990000' }, true, false],
        ['fuera de la app, corregir su nombre ⇒ guarda', { guestName: 'Otra' }, undefined, false],
      ] as const)('con cliente, %s', async (_caso, datos, desdeLaApp, seNiega) => {
        const existing = deCliente('cust-ana')
        const intento = updateReservation(VENUE_ID, existing.id, datos as any, DASHBOARD_WRITE, STAFF_ID, { desdeLaApp })
        if (seNiega) await expect(intento).rejects.toMatchObject({ statusCode: 400, code: 'RESERVATION_CUSTOMER_LOCKED' })
        else await intento
        expect(prismaMock.reservation.update).toHaveBeenCalledTimes(seNiega ? 0 : 1)
      })

      it('la de un invitado sí cambia de nombre', async () => {
        const existing = deCliente(null)
        await updateReservation(VENUE_ID, existing.id, { guestName: 'Rosa' }, DASHBOARD_WRITE, STAFF_ID, { desdeLaApp: true })
        expect((prismaMock.reservation.update.mock.calls[0][0] as any).data.guestName).toBe('Rosa')
      })

      it('el esquema deja pasar el cliente: si lo tira, el SERVIDOR no puede avisar', () => {
        expect(updateReservationBodySchema.parse({ customerId: 'cust-rosa' })).toEqual({ customerId: 'cust-rosa' })
        expect(updateReservationBodySchema.parse({ customerId: null })).toEqual({ customerId: null })
      })
    })

    // hz:ea4f509b:D2: una reserva de CLASE no cambia de hora sola. El «Reagendar» de citas (panel, POS y MCP) le cambiaba la hora
    // y la dejaba en la clase vieja (lista y lugares). Se mueve a otra clase con rescheduleClassReservation.
    describe('reserva de clase: la hora no se cambia aquí (hz:ea4f509b:D2)', () => {
      const clase = () => createMockReservation({ tableId: null, productIds: [], classSessionId: 'sesion-vieja', productId: 'prod-clase' })

      it('«Reagendar» con otra hora ⇒ 400 con el aviso de mover a otra clase, sin escribir', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)
        const startsAt = new Date(existing.startsAt.getTime() + 2 * 3_600_000)

        const err = await rescheduleReservation(
          VENUE_ID,
          existing.id,
          { startsAt, endsAt: new Date(startsAt.getTime() + existing.duration * 60_000) },
          DASHBOARD_WRITE,
          STAFF_ID,
        ).catch(e => e)

        expect(err).toBeInstanceOf(BadRequestError)
        expect(err).toMatchObject({ code: 'CLASS_RESERVATION_RESCHEDULE_BY_SESSION' })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('editar sólo la duración de una clase ⇒ el mismo aviso', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))

        const err = await updateReservation(VENUE_ID, existing.id, { duration: existing.duration + 30 }, DASHBOARD_WRITE, STAFF_ID).catch(
          e => e,
        )

        expect(err).toMatchObject({ code: 'CLASS_RESERVATION_RESCHEDULE_BY_SESSION' })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('🔴 cambiarle el servicio a una reserva de clase ⇒ 400 sin escribir (Codex r1 #2)', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))

        const err = await updateReservation(VENUE_ID, existing.id, { productId: 'otro-servicio' }, DASHBOARD_WRITE, STAFF_ID).catch(e => e)

        expect(err).toMatchObject({ code: 'CLASS_RESERVATION_PRODUCT_FIXED' })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      // Codex r1 #2: la edición no elige lugares; con lugares, otras personas dejarían lugares ≠ personas.
      it('cambiar las personas de una clase con lugares ⇒ 400 CLASS_RESERVATION_SPOTS_FIXED, sin escribir', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findUnique.mockResolvedValue({
          spotIds: ['A1'],
          product: { layoutConfig: { spots: [{ id: 'A1', enabled: true }] } },
        })

        const err = await updateReservation(VENUE_ID, existing.id, { partySize: existing.partySize + 1 }, DASHBOARD_WRITE, STAFF_ID).catch(
          e => e,
        )

        expect(err).toMatchObject({ code: 'CLASS_RESERVATION_SPOTS_FIXED' })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('con el mapa ya apagado, los lugares viejos no frenan cambiar las personas (Codex r2 #6)', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findUnique.mockResolvedValue({
          spotIds: ['A1'],
          product: { layoutConfig: { spots: [{ id: 'A1', enabled: false }] } },
        })

        const err = await updateReservation(VENUE_ID, existing.id, { partySize: existing.partySize + 1 }, DASHBOARD_WRITE, STAFF_ID).catch(
          e => e,
        )

        expect(err?.code).not.toBe('CLASS_RESERVATION_SPOTS_FIXED')
      })

      it('sin lugares (clase sin mapa) cambiar las personas no lo dispara', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findUnique.mockResolvedValue({ spotIds: [] })

        const err = await updateReservation(VENUE_ID, existing.id, { partySize: existing.partySize + 1 }, DASHBOARD_WRITE, STAFF_ID).catch(
          e => e,
        )

        expect(err?.code).not.toBe('CLASS_RESERVATION_SPOTS_FIXED')
      })

      it('mandar la MISMA hora con otros datos (la edición de siempre) no lo dispara', async () => {
        const existing = clase()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))

        const err = await updateReservation(
          VENUE_ID,
          existing.id,
          { startsAt: existing.startsAt, endsAt: existing.endsAt, duration: existing.duration, specialRequests: 'ventana' },
          DASHBOARD_WRITE,
          STAFF_ID,
        ).catch(e => e)

        expect(err?.code).not.toBe('CLASS_RESERVATION_RESCHEDULE_BY_SESSION')
      })
    })

    it('applies the organization-wide personal gate to a moved non-appointment reservation', async () => {
      const existing = createMockReservation({
        tableId: null,
        productId: null,
        productIds: [],
        assignedStaffId: 'staff-legacy',
      })
      const targetStartsAt = new Date(existing.startsAt.getTime() + 24 * 60 * 60_000)
      const targetEndsAt = new Date(targetStartsAt.getTime() + existing.duration * 60_000)
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.staffVenue.findFirst.mockResolvedValue({
        id: 'sv-legacy',
        staffId: 'staff-legacy',
        venue: { organizationId: 'org-1' },
      } as any)
      const organizationGate = jest
        .spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability')
        .mockRejectedValue(new ConflictError('El profesionista no está disponible en ese horario'))

      await expect(
        updateReservation(
          VENUE_ID,
          existing.id,
          { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: existing.duration },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toMatchObject({ statusCode: 409 })

      expect(organizationGate).toHaveBeenCalledWith(prismaMock, {
        organizationId: 'org-1',
        staffId: 'staff-legacy',
        startsAt: targetStartsAt,
        endsAt: targetEndsAt,
        blockedEndsAt: targetEndsAt,
        checkedAt: expect.any(Date),
        excludeReservationId: existing.id,
      })
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    })

    describe('duration rollback bridge', () => {
      it('uses the locked row as authority and keeps a stored 600-minute appointment metadata-editable after opt-out', async () => {
        const startsAt = new Date('2026-03-01T14:00:00Z')
        const authoritative = createMockReservation({
          tableId: null,
          productId: 'apt-old',
          productIds: [],
          startsAt,
          endsAt: new Date(startsAt.getTime() + 600 * 60_000),
          duration: 600,
        })
        const stale = createMockReservation({ tableId: null, productId: 'apt-old', productIds: [], duration: 60 })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(authoritative))
        prismaMock.reservation.findFirst.mockResolvedValue(stale)
        prismaMock.reservation.update.mockResolvedValue(authoritative)
        mockProductTypes({ 'apt-old': 'APPOINTMENTS_SERVICE' })

        await updateReservation(VENUE_ID, authoritative.id, { guestName: 'Metadata' }, DASHBOARD_WRITE, STAFF_ID)

        expect(appointmentStaffAssignmentService.lockAppointmentVenue).not.toHaveBeenCalled()
        expect(appointmentSlotHoldService.lockReservationForReschedule).toHaveBeenCalledTimes(1)
        expect(prismaMock.reservation.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ duration: 600, guestName: 'Metadata' }) }),
        )
        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
      })

      it.each([
        ['moves and preserves 600', 600, 600, true, true],
        ['shrinks 600 to 480', 600, 480, true, false],
        ['rejects growth from 600 to 700', 600, 700, false, false],
        ['rejects growth from legacy 60 to 600', 60, 600, false, false],
      ])('%s while staff-aware mode is off', async (_label, storedDuration, requestedDuration, allowed, move) => {
        const startsAt = new Date('2026-03-01T14:00:00Z')
        const requestedStartsAt = move ? new Date(startsAt.getTime() + 24 * 60 * 60_000) : startsAt
        const existing = createMockReservation({
          tableId: null,
          productId: 'apt-old',
          productIds: [],
          startsAt,
          endsAt: new Date(startsAt.getTime() + storedDuration * 60_000),
          duration: storedDuration,
        })
        const input = {
          ...(move && { startsAt: requestedStartsAt }),
          endsAt: new Date(requestedStartsAt.getTime() + requestedDuration * 60_000),
          duration: requestedDuration,
        }
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)
        prismaMock.reservation.update.mockResolvedValue({ ...existing, ...input } as any)
        mockProductTypes({ 'apt-old': 'APPOINTMENTS_SERVICE' })

        const operation = updateReservation(VENUE_ID, existing.id, input, DASHBOARD_WRITE, STAFF_ID)
        if (allowed) {
          await expect(operation).resolves.toBeDefined()
        } else {
          await expect(operation).rejects.toThrow(BadRequestError)
          expect(prismaMock.reservation.update).not.toHaveBeenCalled()
        }
      })

      it('never grants the 1440-minute staff-aware allowance to a non-appointment row', async () => {
        jest
          .spyOn(reservationSettingsService, 'getReservationSettings')
          .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff' }))
        const startsAt = new Date('2026-03-01T14:00:00Z')
        const existing = createMockReservation({
          tableId: null,
          productId: 'regular-old',
          productIds: [],
          startsAt,
          endsAt: new Date(startsAt.getTime() + 60 * 60_000),
          duration: 60,
        })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)
        mockProductTypes({ 'regular-old': 'REGULAR' })

        await expect(
          updateReservation(
            VENUE_ID,
            existing.id,
            { endsAt: new Date(startsAt.getTime() + 600 * 60_000), duration: 600 },
            DASHBOARD_WRITE,
            STAFF_ID,
          ),
        ).rejects.toThrow(BadRequestError)
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('checks the persisted effective interval against duration even for metadata-only updates', async () => {
        const existing = createMockReservation({
          tableId: null,
          startsAt: new Date('2026-03-01T14:00:00Z'),
          endsAt: new Date('2026-03-01T15:00:00Z'),
          duration: 90,
        })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)

        await expect(
          updateReservation(VENUE_ID, existing.id, { guestName: 'No debe escribirse' }, DASHBOARD_WRITE, STAFF_ID),
        ).rejects.toThrow(/duración no coincide/i)
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it.each([
        ['accepts the exact one-minute tolerance boundary', 60_000, true],
        ['rejects one millisecond beyond the one-minute tolerance', 60_001, false],
      ])('%s', async (_label, intervalDeltaMs, allowed) => {
        const startsAt = new Date('2026-03-01T14:00:00Z')
        const existing = createMockReservation({
          tableId: null,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 60 * 60_000),
          duration: 60,
        })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.update.mockResolvedValue(existing)

        const operation = updateReservation(
          VENUE_ID,
          existing.id,
          { endsAt: new Date(startsAt.getTime() + 60 * 60_000 + intervalDeltaMs), duration: 60 },
          DASHBOARD_WRITE,
          STAFF_ID,
        )
        if (allowed) {
          await expect(operation).resolves.toBeDefined()
        } else {
          await expect(operation).rejects.toThrow(/duración no coincide/i)
          expect(prismaMock.reservation.update).not.toHaveBeenCalled()
        }
      })

      it('rejects an effective interval over the hard 1440-minute ceiling even at the tolerance boundary', async () => {
        const startsAt = new Date('2026-03-01T14:00:00Z')
        const existing = createMockReservation({
          tableId: null,
          productId: 'apt-old',
          productIds: [],
          startsAt,
          endsAt: new Date(startsAt.getTime() + 60 * 60_000),
          duration: 60,
        })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        mockProductTypes({ 'apt-old': 'APPOINTMENTS_SERVICE' })
        jest
          .spyOn(reservationSettingsService, 'getReservationSettings')
          .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff' }))

        await expect(
          updateReservation(
            VENUE_ID,
            existing.id,
            {
              endsAt: new Date(startsAt.getTime() + 1_441 * 60_000),
              duration: 1_440,
            },
            DASHBOARD_WRITE,
            STAFF_ID,
          ),
        ).rejects.toThrow(/no puede exceder 1440/i)
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })
    })

    describe('product identity synchronization', () => {
      it.each([
        ['old appointment → new regular', 'apt-old', 'regular-new'],
        ['old regular → new appointment', 'regular-old', 'apt-new'],
      ])('classifies both sides and rejects %s in staff-aware mode with zero writes', async (_label, oldProductId, newProductId) => {
        jest
          .spyOn(reservationSettingsService, 'getReservationSettings')
          .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff' }))
        const existing = createMockReservation({ tableId: null, productId: oldProductId, productIds: [] })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)
        mockProductTypes({
          'apt-old': 'APPOINTMENTS_SERVICE',
          'apt-new': 'APPOINTMENTS_SERVICE',
          'regular-old': 'REGULAR',
          'regular-new': 'REGULAR',
        })

        await expect(updateReservation(VENUE_ID, existing.id, { productId: newProductId }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(
          BadRequestError,
        )
        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it.each([
        ['legacy scalar-only', [], 'apt-new', []],
        ['legacy singleton array', ['apt-old'], 'apt-new', ['apt-new']],
        ['clear scalar-only', [], null, []],
        ['clear singleton array', ['apt-old'], null, []],
      ])('updates the exact %s representation atomically', async (_label, storedProductIds, nextProductId, expectedProductIds) => {
        const existing = createMockReservation({ tableId: null, productId: 'apt-old', productIds: storedProductIds })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)
        prismaMock.reservation.update.mockResolvedValue({
          ...existing,
          productId: nextProductId,
          productIds: expectedProductIds,
        } as any)
        mockProductTypes({ 'apt-old': 'APPOINTMENTS_SERVICE', 'apt-new': 'APPOINTMENTS_SERVICE' })

        await updateReservation(VENUE_ID, existing.id, { productId: nextProductId }, DASHBOARD_WRITE, STAFF_ID)

        expect(prismaMock.reservation.update).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ productId: nextProductId, productIds: expectedProductIds }),
          }),
        )
        expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
          where: { venueId: VENUE_ID, heldForReservationId: existing.id },
        })
      })

      it('rejects a multi-service lead change without deleting holds or writing a lossy representation', async () => {
        const existing = createMockReservation({
          tableId: null,
          productId: 'apt-old',
          productIds: ['apt-old', 'apt-second'],
        })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.reservation.findFirst.mockResolvedValue(existing)
        mockProductTypes({
          'apt-old': 'APPOINTMENTS_SERVICE',
          'apt-second': 'APPOINTMENTS_SERVICE',
          'apt-new': 'APPOINTMENTS_SERVICE',
        })

        await expect(updateReservation(VENUE_ID, existing.id, { productId: 'apt-new' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(
          BadRequestError,
        )
        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('uses the locked singleton identity to preserve holds for a real product no-op', async () => {
        const authoritative = createMockReservation({ tableId: null, productId: 'apt-old', productIds: ['apt-old'] })
        const stale = createMockReservation({ tableId: null, productId: 'apt-stale', productIds: ['apt-stale'] })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(authoritative))
        prismaMock.reservation.findFirst.mockResolvedValue(stale)
        prismaMock.reservation.update.mockResolvedValue(authoritative)
        mockProductTypes({ 'apt-old': 'APPOINTMENTS_SERVICE', 'apt-stale': 'APPOINTMENTS_SERVICE' })

        await updateReservation(VENUE_ID, authoritative.id, { productId: 'apt-old' }, DASHBOARD_WRITE, STAFF_ID)

        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
        expect(
          prismaMock.$queryRaw.mock.calls.some((call: unknown[]) =>
            (call[0] as TemplateStringsArray).join('?').match(/FROM "SlotHold"[\s\S]*heldForReservationId/i),
          ),
        ).toBe(false)
      })

      it('uses the locked singleton identity to invalidate holds and persist synchronized productIds on a real change', async () => {
        const authoritative = createMockReservation({ tableId: null, productId: 'apt-old', productIds: ['apt-old'] })
        const stale = createMockReservation({ tableId: null, productId: 'apt-new', productIds: ['apt-new'] })
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(authoritative))
        prismaMock.reservation.findFirst.mockResolvedValue(stale)
        prismaMock.reservation.update.mockResolvedValue({ ...authoritative, productId: 'apt-new', productIds: ['apt-new'] } as any)
        mockProductTypes({ 'apt-old': 'APPOINTMENTS_SERVICE', 'apt-new': 'APPOINTMENTS_SERVICE' })

        await updateReservation(VENUE_ID, authoritative.id, { productId: 'apt-new' }, DASHBOARD_WRITE, STAFF_ID)

        expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
          where: { venueId: VENUE_ID, heldForReservationId: authoritative.id },
        })
        expect(prismaMock.reservation.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ productId: 'apt-new', productIds: ['apt-new'] }) }),
        )
      })
    })

    it.each([
      ['startsAt', { startsAt: new Date('2026-03-01T13:30:00Z') }],
      ['endsAt', { endsAt: new Date('2026-03-01T15:30:00Z') }],
      ['duration', { duration: 61 }],
      ['productId', { productId: 'prod-1' }],
      ['assignedStaffId', { assignedStaffId: 'staff-2' }],
    ])('invalidates tagged reschedule holds atomically when effective %s changes', async (_field, input) => {
      const existing = createMockReservation()
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.reservation.update.mockResolvedValue({ ...existing, ...input } as any)

      await updateReservation(VENUE_ID, 'res-1', input, DASHBOARD_WRITE, STAFF_ID)

      const venueLock = appointmentStaffAssignmentService.lockAppointmentVenue as jest.Mock
      const reservationLock = appointmentSlotHoldService.lockReservationForReschedule as jest.Mock
      const siblingCallIndex = prismaMock.$queryRaw.mock.calls.findIndex((call: unknown[]) =>
        (call[0] as TemplateStringsArray).join('?').match(/FROM "SlotHold"[\s\S]*heldForReservationId[\s\S]*ORDER BY id[\s\S]*FOR UPDATE/i),
      )
      expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
      expect(siblingCallIndex).toBeGreaterThanOrEqual(0)
      expect(prismaMock.$queryRaw.mock.calls[siblingCallIndex].slice(1)).toEqual([VENUE_ID, 'res-1'])
      expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
        where: { venueId: VENUE_ID, heldForReservationId: 'res-1' },
      })
      expect(venueLock.mock.invocationCallOrder[0]).toBeLessThan(reservationLock.mock.invocationCallOrder[0])
      expect(reservationLock.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.$queryRaw.mock.invocationCallOrder[siblingCallIndex])
      expect(prismaMock.$queryRaw.mock.invocationCallOrder[siblingCallIndex]).toBeLessThan(
        prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0],
      )
      expect(prismaMock.slotHold.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.reservation.update.mock.invocationCallOrder[0],
      )
    })

    it('keeps tagged holds when supplied identity fields have the same effective values', async () => {
      const existing = createMockReservation()
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.reservation.update.mockResolvedValue(existing)

      await updateReservation(
        VENUE_ID,
        'res-1',
        {
          startsAt: existing.startsAt,
          endsAt: existing.endsAt,
          duration: existing.duration,
          productId: existing.productId,
          assignedStaffId: existing.assignedStaffId,
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(appointmentStaffAssignmentService.lockAppointmentVenue).toHaveBeenCalledTimes(1)
      expect(appointmentSlotHoldService.lockReservationForReschedule).toHaveBeenCalledTimes(1)
      expect(
        prismaMock.$queryRaw.mock.calls.some((call: unknown[]) =>
          (call[0] as TemplateStringsArray).join('?').match(/FROM "SlotHold"[\s\S]*heldForReservationId/i),
        ),
      ).toBe(false)
      expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    })

    it.each([
      ['metadata', { guestName: 'Nombre actualizado' }],
      ['party size', { partySize: 3 }],
    ])('preserves tagged holds for a %s-only update', async (_label, input) => {
      const existing = createMockReservation()
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.reservation.update.mockResolvedValue({ ...existing, ...input } as any)

      await updateReservation(VENUE_ID, 'res-1', input, DASHBOARD_WRITE, STAFF_ID)

      expect(appointmentStaffAssignmentService.lockAppointmentVenue).not.toHaveBeenCalled()
      expect(appointmentSlotHoldService.lockReservationForReschedule).toHaveBeenCalledTimes(1)
      expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
    })

    describe('staff-aware capacity policy', () => {
      const targetStartsAt = new Date('2026-03-02T14:00:00.000Z')
      const targetEndsAt = new Date('2026-03-02T15:00:00.000Z')

      function arrangeStaffAwareAppointment(eventCapacity: number | null = null) {
        const existing = createMockReservation({
          tableId: null,
          productId: 'prod-1',
          productIds: [],
          assignedStaffId: 'staff-1',
          partySize: 2,
        })
        jest
          .spyOn(reservationSettingsService, 'getReservationSettings')
          .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff', pacingMaxPerSlot: 1 }))
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        prismaMock.product.findFirst.mockResolvedValue({
          id: 'prod-1',
          price: new Prisma.Decimal(100),
          eventCapacity,
          type: 'APPOINTMENTS_SERVICE',
        })
        prismaMock.reservation.update.mockResolvedValue({
          ...existing,
          startsAt: targetStartsAt,
          endsAt: targetEndsAt,
        } as any)
        return existing
      }

      it('returns a confirmable dashboard conflict when only the global pacing gate is full', async () => {
        arrangeStaffAwareAppointment()
        const occupancy = jest
          .spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')
          .mockResolvedValue({ reservations: 1, holds: 0 })

        await expect(
          updateReservation(VENUE_ID, 'res-1', { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: 60 }, DASHBOARD_WRITE, STAFF_ID),
        ).rejects.toMatchObject({
          statusCode: 409,
          code: 'OVER_CAPACITY_CONFIRMATION_REQUIRED',
          details: { preview: { startsAt: targetStartsAt, endsAt: targetEndsAt, occupancy: 1, limit: 1 } },
        })

        expect(appointmentStaffAssignmentService.assertStaffEligibleForPersistedProducts).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({
            staffId: 'staff-1',
            productIds: ['prod-1'],
            excludeReservationId: 'res-1',
          }),
        )
        expect(occupancy).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({ excludeReservationId: 'res-1', startsAt: targetStartsAt, endsAt: targetEndsAt }),
        )
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('writes with overCapacity only after trusted dashboard consent, while MCP remains a hard conflict', async () => {
        arrangeStaffAwareAppointment()
        jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 1, holds: 0 })

        const confirmed = await updateReservation(
          VENUE_ID,
          'res-1',
          { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: 60 },
          { writeOrigin: 'DASHBOARD', allowOverCapacity: true },
          STAFF_ID,
        )
        expect(confirmed).toMatchObject({ overCapacity: true })

        jest.clearAllMocks()
        arrangeStaffAwareAppointment()
        jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 1, holds: 0 })
        await expect(
          updateReservation(
            VENUE_ID,
            'res-1',
            { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: 60 },
            { writeOrigin: 'MCP', allowOverCapacity: true },
            STAFF_ID,
          ),
        ).rejects.toMatchObject({ statusCode: 409, code: undefined })
      })

      it('ignores Product.eventCapacity for appointment updates', async () => {
        arrangeStaffAwareAppointment(1)
        jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })

        await expect(
          updateReservation(VENUE_ID, 'res-1', { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: 60 }, DASHBOARD_WRITE, STAFF_ID),
        ).resolves.toBeDefined()
      })

      it('does not re-count capacity when supplied window fields are effective no-ops', async () => {
        const existing = arrangeStaffAwareAppointment()
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
        const occupancy = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')

        await updateReservation(
          VENUE_ID,
          existing.id,
          { startsAt: existing.startsAt, endsAt: existing.endsAt, duration: existing.duration },
          DASHBOARD_WRITE,
          STAFF_ID,
        )

        expect(occupancy).not.toHaveBeenCalled()
        expect(appointmentStaffAssignmentService.assertStaffEligibleForPersistedProducts).not.toHaveBeenCalled()
      })

      it('requires the locked appointment to retain an exact staff assignment', async () => {
        const existing = arrangeStaffAwareAppointment()
        const lockedWithoutStaff = { ...existing, assignedStaffId: null }
        ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(lockedWithoutStaff))

        await expect(
          updateReservation(
            VENUE_ID,
            existing.id,
            { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: 60 },
            DASHBOARD_WRITE,
            STAFF_ID,
          ),
        ).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/profesionista/i) })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      })

      it('returns overCapacity only from the successful serialization attempt', async () => {
        arrangeStaffAwareAppointment()
        const serializationError = Object.assign(new Error('serialization conflict'), { code: 'P2034' })
        jest
          .spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')
          .mockResolvedValueOnce({ reservations: 1, holds: 0 })
          .mockResolvedValueOnce({ reservations: 0, holds: 0 })
        prismaMock.externalBusyBlock.findFirst.mockRejectedValueOnce(serializationError).mockResolvedValueOnce(null)

        const result = await updateReservation(
          VENUE_ID,
          'res-1',
          { startsAt: targetStartsAt, endsAt: targetEndsAt, duration: 60 },
          { writeOrigin: 'DASHBOARD', allowOverCapacity: true },
          STAFF_ID,
        )

        expect(result).not.toHaveProperty('overCapacity')
        expect(reservationAvailabilityService.countAppointmentOccupancy).toHaveBeenCalledTimes(2)
      })
    })

    it('re-reads settings after a retry before applying the successful event-capacity policy', async () => {
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValueOnce(makeReservationSettings({ onlineCapacityPercent: 25 }))
        .mockResolvedValueOnce(makeReservationSettings({ onlineCapacityPercent: 100 }))
      const serializationError = Object.assign(new Error('serialization conflict'), { code: 'P2034' })
      const existing = createMockReservation({ status: 'CONFIRMED', tableId: null, productId: 'prod-1', partySize: 20 })
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: 100,
      })
      prismaMock.externalBusyBlock.findFirst.mockRejectedValueOnce(serializationError).mockResolvedValueOnce(null)
      prismaMock.$queryRaw.mockResolvedValue([{ partySize: 35 }])
      prismaMock.reservation.update.mockResolvedValue(existing)

      await expect(updateReservation(VENUE_ID, 'res-1', { guestName: 'Updated' }, DASHBOARD_WRITE, STAFF_ID)).resolves.toBeDefined()

      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(prismaMock.reservation.update).toHaveBeenCalledTimes(1)
    })

    it('emits the successful update log once when a completed transaction attempt is retried', async () => {
      const settingsSpy = jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValueOnce(makeReservationSettings({ onlineCapacityPercent: 75 }))
        .mockResolvedValueOnce(makeReservationSettings({ onlineCapacityPercent: 100 }))
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => logger)
      const serializationError = Object.assign(new Error('serialization conflict'), { code: 'P2034' })
      const existing = createMockReservation({ status: 'CONFIRMED', tableId: null, productId: null, assignedStaffId: null })
      let attempts = 0
      prismaMock.$transaction.mockImplementation(async (fn: any) => {
        const result = await fn(prismaMock)
        attempts += 1
        if (attempts === 1) throw serializationError
        return result
      })
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.reservation.update.mockResolvedValue(existing)

      await updateReservation(VENUE_ID, 'res-1', { guestName: 'Updated' }, DASHBOARD_WRITE, STAFF_ID)

      expect(settingsSpy).toHaveBeenCalledTimes(2)
      expect(prismaMock.reservation.update).toHaveBeenCalledTimes(2)
      expect(infoSpy.mock.calls.filter(([message]) => String(message).includes('[RESERVATION] Updated'))).toHaveLength(1)
    })

    it('should update allowed fields on CONFIRMED reservation', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED' })
      const updated = createMockReservation({ status: 'CONFIRMED', guestName: 'Updated Name', partySize: 4 })

      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.reservation.update.mockResolvedValue(updated)
      prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(updated)

      const result = await updateReservation(VENUE_ID, 'res-1', { guestName: 'Updated Name', partySize: 4 }, DASHBOARD_WRITE, STAFF_ID)

      expect(result.guestName).toBe('Updated Name')
      expect(result.partySize).toBe(4)
    })

    // hz:cf6cbc51:D1: con otras personas u otro servicio, lo que la clienta aceptó ya no es esta cita y se deja de enseñar.
    it('D1 · cambiar las personas borra lo aceptado; cambiar sólo el nombre lo conserva', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED', partySize: 2 })
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(existing)

      await updateReservation(VENUE_ID, 'res-1', { partySize: 3 }, DASHBOARD_WRITE, STAFF_ID)
      expect((prismaMock.reservation.update.mock.calls[0][0] as any).data.cobroAceptado).toBe(Prisma.DbNull)

      prismaMock.reservation.update.mockClear()
      await updateReservation(VENUE_ID, 'res-1', { guestName: 'Otra', partySize: 2 }, DASHBOARD_WRITE, STAFF_ID)
      expect((prismaMock.reservation.update.mock.calls[0][0] as any).data).not.toHaveProperty('cobroAceptado')
    })

    it('should reject updates on CHECKED_IN reservation', async () => {
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation({ status: 'CHECKED_IN' }))

      await expect(updateReservation(VENUE_ID, 'res-1', { guestName: 'New' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(BadRequestError)
    })

    it('should reject updates on COMPLETED reservation', async () => {
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation({ status: 'COMPLETED' }))

      await expect(updateReservation(VENUE_ID, 'res-1', { guestName: 'New' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(BadRequestError)
    })

    it('should reject updates on CANCELLED reservation', async () => {
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation({ status: 'CANCELLED' }))

      await expect(updateReservation(VENUE_ID, 'res-1', { guestName: 'New' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(BadRequestError)
    })

    it('should check table conflicts when changing table', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED', tableId: 'table-1' })

      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'other-res', confirmationCode: 'RES-OTHER' }])

      await expect(updateReservation(VENUE_ID, 'res-1', { tableId: 'table-2' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(ConflictError)
    })

    it('uses the moved reservation blocked end in update overlap checks', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED', tableId: 'table-1', productId: 'prod-1', productIds: [] })
      const startsAt = new Date('2026-03-02T14:00:00Z')
      const endsAt = new Date('2026-03-02T15:00:00Z')
      const blockedEndsAt = new Date('2026-03-02T15:30:00Z')
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 30 }] as any)
      prismaMock.reservation.update.mockResolvedValue({ ...existing, startsAt, endsAt } as any)

      await updateReservation(VENUE_ID, existing.id, { startsAt, endsAt, duration: 60 }, DASHBOARD_WRITE, STAFF_ID)

      const tableOverlapCall = prismaMock.$queryRaw.mock.calls.find((call: unknown[]) =>
        String((call[0] as TemplateStringsArray).join('?')).includes('AND "tableId" = ?'),
      )
      // The overlap predicate is a nested Prisma.sql fragment (reservationOverlapSql) bound to
      // the MOVED blocked end and start.
      expect(tableOverlapCall?.slice(1)).toEqual([
        VENUE_ID,
        'table-1',
        existing.id,
        expect.objectContaining({ values: [blockedEndsAt, startsAt] }),
      ])
    })

    it('should check staff conflicts when changing staff', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED', assignedStaffId: null })

      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.$queryRaw
        .mockResolvedValueOnce([]) // table conflict check
        .mockResolvedValueOnce([{ id: 'other-res', confirmationCode: 'RES-OTHER' }]) // staff conflict check

      await expect(updateReservation(VENUE_ID, 'res-1', { assignedStaffId: 'staff-2' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(
        ConflictError,
      )
    })

    it('should throw NotFoundError for nonexistent reservation', async () => {
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockRejectedValue(
        new NotFoundError('Reservación no encontrada'),
      )

      await expect(updateReservation(VENUE_ID, 'nonexistent', { guestName: 'New' }, DASHBOARD_WRITE, STAFF_ID)).rejects.toThrow(
        NotFoundError,
      )
    })

    // ============================================================
    // ExternalBusyBlock integration (Phase 1 — Task 25)
    // ============================================================

    it('should throw ConflictError when reschedule lands on an ExternalBusyBlock', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED' })
      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.externalBusyBlock.findFirst.mockResolvedValueOnce({
        id: 'block-3',
        venueId: VENUE_ID,
        staffId: null,
        startsAt: new Date('2026-03-01T16:00:00Z'),
        endsAt: new Date('2026-03-01T17:00:00Z'),
      })

      await expect(
        updateReservation(
          VENUE_ID,
          'res-1',
          {
            startsAt: new Date('2026-03-01T16:00:00Z'),
            endsAt: new Date('2026-03-01T17:00:00Z'),
            duration: 60,
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(ConflictError)
    })

    it('REGRESSION: succeeds when no ExternalBusyBlock matches the new time', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED' })
      const updated = createMockReservation({
        status: 'CONFIRMED',
        startsAt: new Date('2026-03-01T16:00:00Z'),
        endsAt: new Date('2026-03-01T17:00:00Z'),
      })

      ;(appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mockResolvedValue(lockedReservation(existing))
      prismaMock.externalBusyBlock.findFirst.mockResolvedValueOnce(null)
      prismaMock.reservation.update.mockResolvedValue(updated)
      prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(updated)

      const result = await updateReservation(
        VENUE_ID,
        'res-1',
        {
          startsAt: new Date('2026-03-01T16:00:00Z'),
          endsAt: new Date('2026-03-01T17:00:00Z'),
          duration: 60,
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(result).toBeDefined()
      // hz:79185340:D6: la cita cambió de hora → la vigencia desde la primera clase la sigue.
      expect(recalcularVigenciaDeReservas).toHaveBeenCalledWith(prismaMock, { id: 'res-1', venueId: VENUE_ID })
    })
  })

  // ==========================================
  // RESCHEDULE
  // ==========================================

  describe('rescheduleReservation', () => {
    it('should update startsAt, endsAt, and recalculate duration', async () => {
      const existing = createMockReservation({ status: 'CONFIRMED' })
      const rescheduled = createMockReservation({
        startsAt: new Date('2026-03-02T16:00:00Z'),
        endsAt: new Date('2026-03-02T17:30:00Z'),
        duration: 90,
      })
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue({
        id: existing.id,
        venueId: existing.venueId,
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        // backfill documentado en el schema: sin buffer, el bloque termina con el servicio.
        blockedEndsAt: existing.endsAt,
        duration: existing.duration,
        productId: existing.productId,
        productIds: existing.productIds,
        tableId: existing.tableId,
        assignedStaffId: existing.assignedStaffId,
        partySize: existing.partySize,
        classSessionId: null,
        customerId: existing.customerId ?? null,
        status: existing.status,
        createdAt: existing.createdAt,
        politicaDesde: null,
        updatedAt: existing.updatedAt,
      })

      prismaMock.reservation.findFirst
        .mockResolvedValueOnce(existing) // 1st: pre-update snapshot in rescheduleReservation
        .mockResolvedValueOnce(existing) // 2nd: lookup inside updateReservation transaction
      prismaMock.$queryRaw.mockResolvedValueOnce([]) // table conflict check
      prismaMock.reservation.update.mockResolvedValue(rescheduled)
      prismaMock.reservation.findUniqueOrThrow.mockResolvedValue(rescheduled)

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        {
          startsAt: new Date('2026-03-02T16:00:00Z'),
          endsAt: new Date('2026-03-02T17:30:00Z'),
        },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            startsAt: new Date('2026-03-02T16:00:00Z'),
            endsAt: new Date('2026-03-02T17:30:00Z'),
            duration: 90,
          }),
        }),
      )
    })

    it.each([
      ['catalog grew after booking', 60, 90],
      ['catalog shrank after booking', 90, 60],
    ])('preserves the locked historical duration when staff-aware and the %s', async (_label, storedDuration, clientDuration) => {
      const oldStart = new Date('2026-03-01T14:00:00.000Z')
      const targetStart = new Date('2026-03-02T16:00:00.000Z')
      const existing = createMockReservation({
        tableId: null,
        productId: 'prod-1',
        productIds: [],
        assignedStaffId: 'staff-1',
        startsAt: oldStart,
        endsAt: new Date(oldStart.getTime() + storedDuration * 60_000),
        duration: storedDuration,
      })
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff' }))
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue({
        id: existing.id,
        venueId: existing.venueId,
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        // backfill documentado en el schema: sin buffer, el bloque termina con el servicio.
        blockedEndsAt: existing.endsAt,
        duration: existing.duration,
        productId: existing.productId,
        productIds: existing.productIds,
        tableId: existing.tableId,
        assignedStaffId: existing.assignedStaffId,
        partySize: existing.partySize,
        classSessionId: existing.classSessionId,
        customerId: existing.customerId ?? null,
        status: existing.status,
        createdAt: existing.createdAt,
        politicaDesde: null,
        updatedAt: existing.updatedAt,
      })
      jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligibleForPersistedProducts').mockResolvedValue()
      jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([])
      prismaMock.reservation.findFirst.mockResolvedValue(existing)
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'prod-1',
        price: new Prisma.Decimal(100),
        eventCapacity: null,
        type: 'APPOINTMENTS_SERVICE',
      } as any)
      const expectedEnd = new Date(targetStart.getTime() + storedDuration * 60_000)
      prismaMock.reservation.update.mockResolvedValue({ ...existing, startsAt: targetStart, endsAt: expectedEnd } as any)

      await rescheduleReservation(
        VENUE_ID,
        existing.id,
        { startsAt: targetStart, endsAt: new Date(targetStart.getTime() + clientDuration * 60_000) },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ startsAt: targetStart, endsAt: expectedEnd, duration: storedDuration }),
        }),
      )
    })
  })

  // ==========================================
  // RESCHEDULE: hora del negocio y aviso al cliente (encargo e781ce)
  // ==========================================

  describe('rescheduleReservation — hora del negocio y aviso al cliente', () => {
    function prepararReagendar(overrides: Record<string, any> = {}) {
      const existing = createMockReservation({
        status: 'CONFIRMED',
        venue: { name: 'Estética Luna', timezone: 'America/Mexico_City' },
        ...overrides,
      })
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue({
        id: existing.id,
        venueId: existing.venueId,
        startsAt: existing.startsAt,
        endsAt: existing.endsAt,
        blockedEndsAt: existing.endsAt,
        duration: existing.duration,
        productId: existing.productId,
        productIds: existing.productIds,
        tableId: existing.tableId,
        assignedStaffId: existing.assignedStaffId,
        partySize: existing.partySize,
        classSessionId: null,
        customerId: existing.customerId ?? null,
        status: existing.status,
        createdAt: existing.createdAt,
        politicaDesde: null,
        updatedAt: existing.updatedAt,
      })
      prismaMock.reservation.findFirst.mockResolvedValue(existing)
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.reservation.update.mockImplementation(async (args: any) => {
        const guardada = { ...existing, ...args.data }
        prismaMock.reservation.findFirst.mockResolvedValue(guardada)
        prismaMock.reservation.count.mockResolvedValue(1) // sigue como la dejó este cambio
        return guardada
      })
      prismaMock.reservation.findUniqueOrThrow.mockImplementation(async () => existing)
      jest.spyOn(whatsappService, 'sendReservationRescheduleWhatsApp').mockResolvedValue(true)
      jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockResolvedValue(true)
      return existing
    }

    it('una hora SIN zona del DASHBOARD se lee en la zona del negocio (15:00 CDMX = 21:00Z), no en la del proceso', async () => {
      prepararReagendar()

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T15:00', endsAt: '2026-11-12T16:00', notificationChannel: 'none' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            startsAt: new Date('2026-11-12T21:00:00.000Z'),
            endsAt: new Date('2026-11-12T22:00:00.000Z'),
            duration: 60,
          }),
        }),
      )
    })

    // naa485b3: Tijuana sigue el horario de verano de EE. UU.; el 14-mar-2027 el reloj salta de 02:00 a 03:00.
    it('una hora sin zona que NO existe por el cambio de horario se rechaza en español y no mueve la cita', async () => {
      prepararReagendar({ venue: { name: 'Barbería Frontera', timezone: 'America/Tijuana' } })

      await expect(
        rescheduleReservation(
          VENUE_ID,
          'res-1',
          { startsAt: '2027-03-14T02:30', endsAt: '2027-03-14T03:30', notificationChannel: 'none' },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow('Esa hora no existe por el cambio de horario; elige otra')
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    })

    it('la hora que pasa dos veces (noviembre en Tijuana) sí se acepta', async () => {
      prepararReagendar({ venue: { name: 'Barbería Frontera', timezone: 'America/Tijuana' } })

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-01T01:30', endsAt: '2026-11-01T02:30', notificationChannel: 'none' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })

    it('una hora con Z (ANDROID e iOS) se respeta tal cual', async () => {
      prepararReagendar()

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'none' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ startsAt: new Date('2026-11-12T21:00:00.000Z') }),
        }),
      )
    })

    it('el WhatsApp sale con la hora que se escogió (15:00), no corrida', async () => {
      prepararReagendar()

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T15:00', endsAt: '2026-11-12T16:00', notificationChannel: 'whatsapp' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledWith(
        '+525551234567',
        expect.objectContaining({ time: '15:00', date: '12 de noviembre de 2026' }),
      )
    })

    it('«push» (lo que traen marcado ANDROID e iOS) avisa por WhatsApp si hay teléfono', async () => {
      prepararReagendar()

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'push' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledTimes(1)
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(activityLogService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'RESERVATION_RESCHEDULED',
          data: expect.objectContaining({ notificationChannel: 'push', notificationSentVia: 'whatsapp' }),
        }),
      )
    })

    // hz:4088e050:D3: al alargarla, el cliente leía «cambió de horario» con la misma hora dos veces.
    it('si sólo cambia el fin, el aviso dice a qué hora termina ahora', async () => {
      const cita = { startsAt: new Date('2026-11-12T21:00:00.000Z'), endsAt: new Date('2026-11-12T22:00:00.000Z') }
      const alargar = (notificationChannel: 'whatsapp' | 'email', customMessage?: string) =>
        rescheduleReservation(
          VENUE_ID,
          'res-1',
          { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:30:00.000Z', duration: 90, notificationChannel, customMessage },
          DASHBOARD_WRITE,
          STAFF_ID,
        )
      prepararReagendar({ ...cita, guestEmail: 'juan@example.com' })

      await alargar('whatsapp')
      await alargar('whatsapp', 'Te hacemos también el peinado.')
      expect(jest.mocked(whatsappService.sendReservationRescheduleWhatsApp).mock.calls.map(c => c[1].message)).toEqual([
        'Ahora termina a las 16:30.',
        'Ahora termina a las 16:30. Te hacemos también el peinado.',
      ])

      await alargar('email')
      expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledWith(
        'juan@example.com',
        expect.objectContaining({
          oldDateTime: '12 de noviembre de 2026, 15:00 a 16:00',
          newDateTime: '12 de noviembre de 2026, 15:00 a 16:30',
        }),
      )
    })

    it('«push» sin teléfono avisa por correo', async () => {
      prepararReagendar({ guestPhone: null, guestEmail: 'juan@example.com' })

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'push' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
      expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledWith(
        'juan@example.com',
        expect.objectContaining({ newDateTime: '12 de noviembre de 2026, 15:00' }),
      )
    })

    it('«push» con WhatsApp caído cae al correo', async () => {
      prepararReagendar({ guestEmail: 'juan@example.com' })
      jest.spyOn(whatsappService, 'sendReservationRescheduleWhatsApp').mockRejectedValue(new Error('template not approved'))

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'push' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledTimes(1)
      expect(activityLogService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ notificationSentVia: 'email' }) }),
      )
    })

    it('«WhatsApp» elegido a mano NO cae al correo si falla (se respeta lo que escogió)', async () => {
      prepararReagendar({ guestEmail: 'juan@example.com' })
      jest.spyOn(whatsappService, 'sendReservationRescheduleWhatsApp').mockRejectedValue(new Error('caído'))

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'whatsapp' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(activityLogService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ notificationSentVia: null }) }),
      )
    })

    it('el correo que Resend rechaza (false) no se anota como enviado', async () => {
      prepararReagendar({ guestPhone: null, guestEmail: 'juan@example.com' })
      jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockResolvedValue(false)

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'push' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(activityLogService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ notificationSentVia: null }) }),
      )
    })

    // Reenvío de la cola sin red: la cita YA está a las 21:00Z y el último reagendar de ESTE movimiento ya avisó.
    const yaMovidaA21 = { startsAt: new Date('2026-11-12T21:00:00.000Z'), endsAt: new Date('2026-11-12T22:00:00.000Z') }
    const avisoPrevio = (data: Record<string, unknown>) =>
      prismaMock.activityLog.findFirst.mockResolvedValue({
        data: { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', ...data },
      } as any)
    const reagendarA21 = (endsAt = '2026-11-12T22:00:00.000Z', notificationChannel: any = 'push') =>
      rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt, notificationChannel },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

    it('repetir el mismo reagendar que YA avisó (cola sin red que reenvía) no vuelve a avisar', async () => {
      prepararReagendar({ ...yaMovidaA21, guestEmail: 'juan@example.com' })
      avisoPrevio({ notificationSentVia: 'whatsapp' })

      await reagendarA21()

      expect(prismaMock.activityLog.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ venueId: VENUE_ID, entityId: 'res-1', action: 'RESERVATION_RESCHEDULED' }),
        }),
      )
      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(activityLogService.logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ notificationSentVia: null, notificationSkipped: 'ALREADY_NOTIFIED' }),
        }),
      )
    })

    it('el 3.er reenvío idéntico tampoco avisa (el 2.º, que se saltó el aviso, conserva la evidencia)', async () => {
      prepararReagendar(yaMovidaA21)
      avisoPrevio({ notificationSentVia: null, notificationSkipped: 'ALREADY_NOTIFIED' })

      await reagendarA21()

      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
    })

    it('mismo inicio pero OTRO fin sí avisa (es un cambio real)', async () => {
      prepararReagendar(yaMovidaA21)
      avisoPrevio({ notificationSentVia: 'whatsapp' })

      await reagendarA21('2026-11-12T23:00:00.000Z')

      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledTimes(1)
    })

    it('mismo movimiento cuyo aviso anterior NO salió (o fue «Sin notificación») sí avisa ahora', async () => {
      prepararReagendar(yaMovidaA21)
      avisoPrevio({ notificationSentVia: null })

      await reagendarA21()

      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledTimes(1)
    })

    it('si la cita se movió de verdad, no consulta el historial', async () => {
      prepararReagendar()

      await reagendarA21()

      expect(prismaMock.activityLog.findFirst).not.toHaveBeenCalled()
      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledTimes(1)
    })

    it('«Sin notificación» no avisa a nadie', async () => {
      prepararReagendar({ guestEmail: 'juan@example.com' })

      await rescheduleReservation(
        VENUE_ID,
        'res-1',
        { startsAt: '2026-11-12T21:00:00.000Z', endsAt: '2026-11-12T22:00:00.000Z', notificationChannel: 'none' },
        DASHBOARD_WRITE,
        STAFF_ID,
      )

      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
    })
  })

  // ==========================================
  // RESCHEDULE CLASS RESERVATION (public-facing)
  // ==========================================

  // hz:ea4f509b:D2 · dirección elegida por el founder (6-dic): cambiar de clase = cancelar y reservar en UN paso. La reserva nunca
  // cambia de clase: la vieja queda cancelada apuntando a la nueva, sin multa, y lo que pagó (clases del paquete, depósito) pasa a la nueva.
  describe('rescheduleClassReservation (cancelar y reservar)', () => {
    const futureBase = Date.now() + 24 * 3_600_000
    const oldStart = new Date(futureBase)
    const oldEnd = new Date(futureBase + 60 * 60_000)
    const newStart = new Date(futureBase + 4 * 3_600_000)
    const newEnd = new Date(futureBase + 5 * 3_600_000)

    const dado = {
      iconType: 'reformer',
      rows: 3,
      cols: 3,
      spots: [
        { id: '0-0', row: 0, col: 0, label: '1', enabled: true },
        { id: '0-1', row: 0, col: 1, label: '', enabled: false },
        { id: '0-2', row: 0, col: 2, label: '2', enabled: true },
        { id: '1-1', row: 1, col: 1, label: '3', enabled: true },
        { id: '2-0', row: 2, col: 0, label: '4', enabled: true },
        { id: '2-2', row: 2, col: 2, label: '5', enabled: true },
      ],
    }

    function makeClassReservation(overrides: Record<string, any> = {}) {
      return createMockReservation({
        id: 'res-class-1',
        confirmationCode: 'RES-VIEJA1',
        classSessionId: 'old-session',
        productId: 'prod-class',
        tableId: null,
        partySize: 2,
        spotIds: ['0-0', '0-2'],
        startsAt: oldStart,
        endsAt: oldEnd,
        customerId: 'cust-1',
        guestEmail: 'clienta@example.com',
        changedToReservationId: null,
        ...overrides,
      })
    }

    type Preparar = {
      reserva?: Record<string, any>
      sesion?: Record<string, any>
      ocupados?: number
      layout?: unknown
      /** Reservas vivas de la clase nueva que ya tienen alguno de los lugares pedidos. */
      lugaresTomados?: string[][]
      /** Canjes de la reserva vieja (REDEEM). */
      canjes?: { creditItemBalanceId: string; customerId: string; quantity: number }[]
      /** Pases Ilimitados con los que se pagó (pasesDeLaReserva). */
      pases?: { customerId: string; creditPackPurchaseId: string; creditPackPurchase: { expiresAt: Date | null } }[]
      yaCambiada?: Record<string, any> | null
      /** La cadena de cambios desde la reserva vista (la consulta recursiva); sin ella, sólo la vista. */
      cadena?: string[]
      /** La reserva de hoy (la última de la cadena), como la lee el 409. */
      hoy?: Record<string, any>
    }

    let refund: jest.SpyInstance
    let redeem: jest.SpyInstance

    function preparar(p: Preparar = {}) {
      const reserva = makeClassReservation(p.reserva)
      const sesion = {
        id: 'new-session',
        productId: 'prod-class',
        startsAt: newStart,
        endsAt: newEnd,
        duration: 60,
        capacity: 10,
        status: 'SCHEDULED',
        assignedStaffId: null,
        ...p.sesion,
      }
      prismaMock.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) => {
        const sql = Array.from(strings ?? []).join('?')
        if (sql.includes('WITH RECURSIVE')) return (p.cadena ?? [reserva.id]).map(id => ({ id }))
        if (sql.includes('FROM "ClassSession"')) return [sesion]
        if (sql.includes('SUM("partySize")')) return [{ total: BigInt(p.ocupados ?? 0) }]
        if (sql.includes('FROM "Reservation"') && sql.includes('FOR UPDATE')) return [{ id: reserva.id }]
        return []
      }) as any)
      prismaMock.reservation.findFirst.mockImplementation((async ({ where }: any) =>
        p.hoy && where?.id === p.hoy.id ? p.hoy : reserva) as any)
      prismaMock.aggregatorBooking.findFirst.mockResolvedValue(null)
      prismaMock.product.findFirst.mockResolvedValue({ layoutConfig: 'layout' in p ? p.layout : dado } as any)
      prismaMock.reservation.findMany.mockResolvedValue((p.lugaresTomados ?? []).map(spotIds => ({ spotIds })) as any)
      prismaMock.creditTransaction.findMany.mockImplementation((async (q: any) =>
        q?.where?.creditItemBalance?.unlimited ? (p.pases ?? []) : (p.canjes ?? [])) as any)
      prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
      prismaMock.reservation.create.mockImplementation((async ({ data }: any) => ({
        ...data,
        id: 'res-nueva',
        cancelSecret: fijo('secreto-nuevo'),
      })) as any)
      prismaMock.reservation.findUniqueOrThrow.mockImplementation((async ({ where }: any) => {
        if (p.yaCambiada && where.id === p.yaCambiada.id) return p.yaCambiada
        const creada = prismaMock.reservation.create.mock.results.at(-1)?.value
        return { ...(await creada), product: { id: 'prod-class', name: 'Reformer', price: 250, layoutConfig: dado }, customer: null }
      }) as any)
      prismaMock.venue.findUnique.mockResolvedValue({ name: 'Estudio', slug: 'estudio', timezone: 'America/Mexico_City' } as any)
      refund = jest.spyOn(creditPackPublicService, 'refundCreditsForReservation').mockResolvedValue({
        creditsRefunded: 0,
        policyApplied: 'ALWAYS',
      })
      redeem = jest
        .spyOn(creditRedemptionService, 'redeemCreditsForReservation')
        .mockResolvedValue({ creditsUsed: 1, redeemed: true, balances: [] })
      jest.spyOn(emailService, 'sendReservationConfirmedEmail').mockResolvedValue(true)
      jest.spyOn(whatsappService, 'sendReservationConfirmationWhatsApp').mockResolvedValue(true)
      jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockResolvedValue(true)
      jest.spyOn(whatsappService, 'sendReservationRescheduleWhatsApp').mockResolvedValue(true)
      return reserva
    }
    /** La reserva de hoy como la lee el 409 (con su clase y la zona del negocio). */
    const comoHoy = (r: Record<string, any>) => ({ ...r, product: { name: 'Reformer' }, venue: { timezone: 'America/Mexico_City' } })

    const cambiar = async (args: Record<string, unknown> = {}) => {
      const reservationService = await import('@/services/dashboard/reservation.dashboard.service')
      return reservationService.rescheduleClassReservation({
        venueId: VENUE_ID,
        reservationId: 'res-class-1',
        newClassSessionId: 'new-session',
        newSpotIds: ['1-1', '2-0'],
        rescheduledBy: STAFF_ID,
        ...args,
      } as any)
    }
    const fallo = (args: Record<string, unknown> = {}) => cambiar(args).catch(e => e)
    const sinEscribir = () => {
      expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
      expect(refund).not.toHaveBeenCalled()
    }

    // hz:ea4f509b:D2 (Codex r14 #3): el panel y la página esperan 15 s. Todos los reintentos juntos, con su espera por conexión, caben
    // en 10 s: el cambio nunca se guarda después de que quien espera ya se rindió y releyó.
    it('🔴 la transacción del cambio, con todos sus reintentos, cabe en un tope total de 10 s (menos que los 15 s de quien espera)', async () => {
      preparar()

      await cambiar()

      const opciones = prismaMock.$transaction.mock.calls[0][1] as { timeout: number; maxWait: number }
      expect(opciones.maxWait).toBeGreaterThan(0)
      expect(opciones.timeout).toBeLessThanOrEqual(10_000)
      expect(opciones.timeout).toBeGreaterThan(9_000)
    })

    it('cancela la vieja y crea la nueva en la clase elegida: misma clienta, mismas personas, los lugares elegidos', async () => {
      preparar()

      const nueva = await cambiar()

      // La vieja: cancelada UNA vez (condicionada a su estado), por quien la cambió, con el motivo del cambio.
      expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'res-class-1', status: 'CONFIRMED' },
          data: expect.objectContaining({ status: 'CANCELLED', cancelledBy: STAFF_ID, cancellationReason: 'Cambio a otra clase' }),
        }),
      )
      // La nueva: en la clase nueva, con la hora de la clase, la misma clienta y personas y los lugares elegidos.
      const creada = prismaMock.reservation.create.mock.calls[0][0].data as any
      expect(creada).toMatchObject({
        venueId: VENUE_ID,
        classSessionId: 'new-session',
        productId: 'prod-class',
        startsAt: newStart,
        endsAt: newEnd,
        status: 'CONFIRMED',
        customerId: 'cust-1',
        guestName: 'Juan Perez',
        guestEmail: 'clienta@example.com',
        partySize: 2,
        spotIds: ['1-1', '2-0'],
      })
      expect(creada.confirmationCode).not.toBe('RES-VIEJA1')
      // La vieja apunta a la nueva: es la marca del cambio.
      expect(prismaMock.reservation.update).toHaveBeenCalledWith({
        where: { id: 'res-class-1' },
        data: { changedToReservationId: 'res-nueva' },
      })
      // Los extras que pidió al reservar van con ella.
      expect(prismaMock.reservationModifier.updateMany).toHaveBeenCalledWith({
        where: { reservationId: 'res-class-1' },
        data: { reservationId: 'res-nueva' },
      })
      // Su cuenta también (Codex r3 #1): una llegada deshecha no deja dos cuentas.
      expect(prismaMock.order.updateMany).toHaveBeenCalledWith({
        where: { reservationId: 'res-class-1', venueId: VENUE_ID },
        data: { reservationId: 'res-nueva' },
      })
      expect(nueva).toMatchObject({ id: 'res-nueva', classSessionId: 'new-session', previousReservationId: 'res-class-1' })
    })

    it('🔴 sin multa: la clase del paquete regresa completa y se vuelve a canjear en la nueva, en el mismo paso y en ese orden', async () => {
      preparar({
        canjes: [
          { creditItemBalanceId: 'saldo-1', customerId: 'cust-1', quantity: -1 },
          { creditItemBalanceId: 'saldo-1', customerId: 'cust-1', quantity: -1 },
        ],
      })

      await cambiar()

      expect(refund).toHaveBeenCalledWith(
        expect.objectContaining({
          venueId: VENUE_ID,
          reservationId: 'res-class-1',
          policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
        }),
        prismaMock,
      )
      expect(redeem).toHaveBeenCalledTimes(1)
      expect(redeem).toHaveBeenCalledWith(
        prismaMock,
        expect.objectContaining({
          reservationId: 'res-nueva',
          balanceIds: ['saldo-1'],
          creditsPerBalance: 2,
          customerId: 'cust-1',
          expectedProductIds: ['prod-class'],
          contexto: 'CLASE',
        }),
      )
      expect(refund.mock.invocationCallOrder[0]).toBeLessThan(redeem.mock.invocationCallOrder[0])
      // hz:79185340:D6: la nueva y la liga de la vieja van ANTES de devolver, para que la devolución sepa si la vieja ya había empezado.
      const liga = prismaMock.reservation.update.mock.calls.findIndex(([a]: any) => a.data?.changedToReservationId === 'res-nueva')
      expect(prismaMock.reservation.create.mock.invocationCallOrder[0]).toBeLessThan(refund.mock.invocationCallOrder[0])
      expect(prismaMock.reservation.update.mock.invocationCallOrder[liga]).toBeLessThan(refund.mock.invocationCallOrder[0])
    })

    it('🔴 si la nueva no se puede pagar (canje rechazado), el error sale y no se avisa nada (la transacción no se guarda)', async () => {
      preparar({ canjes: [{ creditItemBalanceId: 'saldo-1', customerId: 'cust-1', quantity: -1 }] })
      redeem.mockRejectedValueOnce(new BadRequestError('Los créditos han expirado'))

      const err = await fallo()

      expect(err).toBeInstanceOf(BadRequestError)
      expect(err.message).toBe('Los créditos han expirado')
      // Sólo la liga (va antes de devolver, hz:79185340:D6), dentro de la transacción que no se guarda; nada después del canje.
      expect(prismaMock.reservation.update).toHaveBeenCalledTimes(1)
      expect(prismaMock.reservation.update).toHaveBeenCalledWith({
        where: { id: 'res-class-1' },
        data: { changedToReservationId: 'res-nueva' },
      })
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
    })

    it('🔴 depósito pagado: pasa a la nueva y sale de la vieja, sin devolverlo ni cobrarlo otra vez', async () => {
      const paidAt = new Date('2026-12-01T10:00:00Z')
      preparar({
        reserva: {
          depositAmount: new Prisma.Decimal(250),
          depositStatus: 'PAID',
          depositProcessorRef: 'pi_123',
          depositPaidAt: paidAt,
          checkoutSessionId: 'cs_123',
          ecommerceMerchantId: 'em-1',
        },
      })
      const provider = jest.spyOn(require('@/services/payments/provider-registry'), 'getProvider')

      await cambiar()

      expect(prismaMock.reservation.create.mock.calls[0][0].data).toMatchObject({
        depositStatus: 'PAID',
        depositProcessorRef: 'pi_123',
        depositPaidAt: paidAt,
        checkoutSessionId: 'cs_123',
        ecommerceMerchantId: 'em-1',
      })
      expect(Number((prismaMock.reservation.create.mock.calls[0][0].data as any).depositAmount)).toBe(250)
      expect(prismaMock.reservation.updateMany.mock.calls[0][0].data).toMatchObject({
        depositAmount: null,
        depositStatus: null,
        depositProcessorRef: null,
        depositPaidAt: null,
        checkoutSessionId: null,
        ecommerceMerchantId: null,
      })
      expect(provider).not.toHaveBeenCalled()
    })

    it.each<[string, string, Record<string, unknown>?]>([
      ['PENDING', 'Esta reserva todavía espera su pago en línea: cámbiala de clase cuando esté pagada.'],
      ['DISPUTED', 'El cliente reclamó este pago a su banco: mientras se resuelve no se puede cambiar de clase.'],
      ['DISPUTED', 'Reclamaste este pago a tu banco: mientras se resuelve no puedes cambiar de clase.', { rescheduledBy: 'CUSTOMER' }],
    ])('depósito %s → 409 «%s», sin tocar nada', async (depositStatus, message, quien = {}) => {
      preparar({ reserva: { depositStatus, depositAmount: new Prisma.Decimal(250) } })
      const err = await fallo(quien)
      expect(err).toBeInstanceOf(ConflictError)
      expect(err).toMatchObject({ code: 'DEPOSIT_NOT_SETTLED', message })
      sinEscribir()
    })

    // hz:ea4f509b:D2 (dirección B, 7-dic; Codex r9 #4–#6, como Stripe): el mismo cambio se reconoce por su llave Y la huella de lo que
    // se pidió con ella (la reserva vista, la clase, la hora que se vio y los lugares). La misma llave con otra huella es otro pedido.
    const huellaPedida = (extra: Record<string, unknown> = {}) =>
      huellaDelCambio({ reservationId: 'res-class-1', classSessionId: 'new-session', startsAt: null, spotIds: ['2-0', '1-1'], ...extra })
    const nuevaConLlave = (extra: Record<string, unknown> = {}) =>
      makeClassReservation({
        id: 'res-nueva',
        classSessionId: 'new-session',
        confirmationCode: 'RES-NUEVA1',
        spotIds: ['1-1', '2-0'],
        changeRequestKey: 'llave-1',
        changeRequestFingerprint: huellaPedida(),
        ...extra,
      })

    it('🔴 el cambio guarda su llave y la huella de lo que se pidió en la nueva', async () => {
      preparar()
      await cambiar({ llaveDelCambio: 'llave-1', startsAtEsperado: newStart })
      expect(prismaMock.reservation.create.mock.calls[0][0].data).toMatchObject({
        changeRequestKey: 'llave-1',
        changeRequestFingerprint: huellaPedida({ startsAt: newStart }),
      })
    })

    it('la huella no depende del orden de los lugares', () => {
      expect(huellaPedida({ spotIds: ['1-1', '2-0'] })).toBe(huellaPedida({ spotIds: ['2-0', '1-1'] }))
    })

    it('🔴 repetir con la MISMA llave tras perder la respuesta devuelve la misma nueva, sin escribir ni avisar otra vez', async () => {
      preparar({ reserva: { status: 'CANCELLED', changedToReservationId: 'res-nueva' }, yaCambiada: nuevaConLlave() })

      const res = await cambiar({ llaveDelCambio: 'llave-1' })

      expect(res).toMatchObject({ id: 'res-nueva', previousReservationId: 'res-class-1' })
      sinEscribir()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
    })

    // Codex r5 #5: la respuesta se perdió y RECEPCIÓN ya marcó la llegada en la nueva; repetir el mismo cambio sigue siendo «listo».
    it.each(['CHECKED_IN', 'COMPLETED'])('repetir con su llave con la nueva ya %s → «listo», sin escribir', async status => {
      preparar({ reserva: { status: 'CANCELLED', changedToReservationId: 'res-nueva' }, yaCambiada: nuevaConLlave({ status }) })

      await expect(cambiar({ llaveDelCambio: 'llave-1' })).resolves.toMatchObject({ id: 'res-nueva' })
      sinEscribir()
    })

    // La llave no compara lo que pasó DESPUÉS (el negocio quitó el lugar del mapa): sólo lo que se pidió con ella.
    it('🔴 repetir con su llave lo MISMO aunque el negocio quitó del mapa los lugares → «listo», sin escribir', async () => {
      preparar({ reserva: { status: 'CANCELLED', changedToReservationId: 'res-nueva' }, yaCambiada: nuevaConLlave(), layout: null })
      await expect(cambiar({ llaveDelCambio: 'llave-1' })).resolves.toMatchObject({ id: 'res-nueva' })
      sinEscribir()
    })

    // Codex r9 #5 y #6: la misma llave con otra hora, otros lugares u otra clase es OTRO pedido (Stripe: «if the parameters differ,
    // error»). Antes contestaba «listo» con la reserva de la hora vieja o del lugar de antes.
    it.each([
      ['otra hora (la clase se movió y se volvió a elegir)', { startsAtEsperado: new Date(newStart.getTime() + 3_600_000) }],
      ['otros lugares (el MCP con la confirmación anterior)', { newSpotIds: ['5-5', '1-1'] }],
      ['otra clase', { newClassSessionId: 'otra-clase' }],
    ])('🔴 la MISMA llave con %s → 409 CHANGE_KEY_REUSED, sin tocar nada', async (_caso, args) => {
      preparar({ reserva: { status: 'CANCELLED', changedToReservationId: 'res-nueva' }, yaCambiada: nuevaConLlave() })

      const err = await fallo({ llaveDelCambio: 'llave-1', ...args })

      expect(err).toMatchObject({ statusCode: 409, code: 'CHANGE_KEY_REUSED' })
      sinEscribir()
    })

    it.each([
      ['otra llave (otro cambio de una pestaña vieja), aunque sea a la misma clase y lugares', { llaveDelCambio: 'llave-2' }],
      ['sin llave (pantalla ya publicada): la repetición', {}],
    ])('🔴 sobre una reserva ya cambiada, %s → 409 con la de hoy, sin tocar nada', async (_caso, args) => {
      const yaCambiada = nuevaConLlave()
      preparar({
        reserva: { status: 'CANCELLED', changedToReservationId: 'res-nueva' },
        yaCambiada,
        cadena: ['res-class-1', 'res-nueva'],
        hoy: comoHoy(yaCambiada),
      })

      const err = await fallo(args)

      expect(err).toMatchObject({ code: 'RESERVATION_CHANGED', details: { reservationId: 'res-nueva' } })
      sinEscribir()
    })

    // Codex r8 B#11: dos cambios a la vez con la misma llave pasan la lectura previa; el índice único deja escribir sólo a uno y el
    // otro recibe P2002. Nunca un 500: se relee quién tiene la llave.
    describe('la llave choca en el índice al guardar (P2002)', () => {
      const p2002 = () =>
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`venueId`,`changeRequestKey`)', {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['venueId', 'changeRequestKey'] },
        })

      it('🔴 la tiene otra reserva → 409 CHANGE_KEY_REUSED', async () => {
        preparar()
        prismaMock.reservation.create.mockRejectedValueOnce(p2002())
        // La lectura previa no la ve (la otra transacción aún no confirma); después del choque, sí.
        const yaChoco = () => prismaMock.reservation.create.mock.calls.length > 0
        prismaMock.reservation.findUnique.mockImplementation((async ({ where }: any) =>
          where?.venueId_changeRequestKey && yaChoco()
            ? makeClassReservation({ id: 'res-otra', classSessionId: 'new-session' })
            : null) as any)

        const err = await fallo({ llaveDelCambio: 'llave-1' })

        expect(err).toMatchObject({ statusCode: 409, code: 'CHANGE_KEY_REUSED' })
      })

      it('🔴 la tiene la nueva del mismo pedido pero con OTRA huella (otros lugares) → 409 CHANGE_KEY_REUSED', async () => {
        const reserva = preparar()
        prismaMock.reservation.create.mockRejectedValueOnce(p2002())
        const ganadora = nuevaConLlave({ changeRequestFingerprint: huellaPedida({ spotIds: ['3-3', '4-4'] }) })
        const yaChoco = () => prismaMock.reservation.create.mock.calls.length > 0
        prismaMock.reservation.findUnique.mockImplementation((async ({ where }: any) =>
          where?.venueId_changeRequestKey && yaChoco() ? ganadora : null) as any)
        prismaMock.reservation.findFirst.mockImplementation((async () =>
          yaChoco() ? { ...reserva, status: 'CANCELLED', changedToReservationId: 'res-nueva' } : reserva) as any)

        await expect(fallo({ llaveDelCambio: 'llave-1' })).resolves.toMatchObject({ statusCode: 409, code: 'CHANGE_KEY_REUSED' })
      })

      it('🔴 la tiene la nueva de ESTE mismo cambio (la otra petición ganó) → «listo» con ésa', async () => {
        const reserva = preparar()
        prismaMock.reservation.create.mockRejectedValueOnce(p2002())
        const ganadora = nuevaConLlave()
        const yaChoco = () => prismaMock.reservation.create.mock.calls.length > 0
        prismaMock.reservation.findUnique.mockImplementation((async ({ where }: any) =>
          where?.venueId_changeRequestKey && yaChoco() ? ganadora : null) as any)
        prismaMock.reservation.findFirst.mockImplementation((async () =>
          yaChoco() ? { ...reserva, status: 'CANCELLED', changedToReservationId: 'res-nueva' } : reserva) as any)

        await expect(cambiar({ llaveDelCambio: 'llave-1' })).resolves.toMatchObject({
          id: 'res-nueva',
          previousReservationId: 'res-class-1',
        })
      })
    })

    it('🔴 una llave que ya trae OTRA reserva → 409 CHANGE_KEY_REUSED, sin crear la nueva (nunca un 500)', async () => {
      preparar()
      prismaMock.reservation.findUnique.mockImplementation((async ({ where }: any) =>
        where?.venueId_changeRequestKey?.changeRequestKey === 'llave-usada' ? { id: 'res-otra' } : null) as any)
      const err = await fallo({ llaveDelCambio: 'llave-usada' })
      expect(err).toMatchObject({ statusCode: 409, code: 'CHANGE_KEY_REUSED' })
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })

    it('sin llave (pantalla ya publicada), un primer cambio sigue funcionando', async () => {
      preparar()
      await expect(cambiar()).resolves.toMatchObject({ id: 'res-nueva' })
      expect(prismaMock.reservation.create.mock.calls[0][0].data).toMatchObject({ changeRequestKey: null })
    })

    // Codex r4 #2: la respuesta se perdió, RECEPCIÓN la cambió después a otra clase, y la página repite su cambio original.
    it('🔴 repetir con su llave cuando la nueva YA se cambió otra vez → 409 con la de hoy; no deshace el cambio posterior', async () => {
      const yaCambiada = nuevaConLlave({ status: 'CANCELLED', changedToReservationId: 'res-hoy' })
      const hoy = comoHoy(makeClassReservation({ id: 'res-hoy', confirmationCode: 'RES-HOY1', classSessionId: 'clase-11' }))
      preparar({
        reserva: { status: 'CANCELLED', changedToReservationId: 'res-nueva' },
        yaCambiada,
        cadena: ['res-class-1', 'res-nueva', 'res-hoy'],
        hoy,
      })

      const err = await fallo({ llaveDelCambio: 'llave-1' })

      expect(err).toBeInstanceOf(ConflictError)
      expect(err).toMatchObject({ code: 'RESERVATION_CHANGED', details: { reservationId: 'res-hoy', confirmationCode: 'RES-HOY1' } })
      sinEscribir()
    })

    it('🔴 una reserva que alguien canceló (sin cambio) → 409 RESERVATION_CHANGED «ahora está cancelada», sin tocar nada', async () => {
      preparar({ reserva: { status: 'CANCELLED' }, hoy: comoHoy(makeClassReservation({ status: 'CANCELLED' })) })

      const err = await fallo()

      expect(err).toMatchObject({ code: 'RESERVATION_CHANGED', details: { reservationId: 'res-class-1', status: 'CANCELLED' } })
      expect(err.message).toBe('La reserva cambió: ahora está cancelada.')
      sinEscribir()
    })

    // Codex r4 #5: el MCP confirmó la clase de las 9; alguien la movió a las 10 antes de que el cambio tomara su candado.
    it('🔴 la clase cambió de hora entre la confirmación y el candado → 409 CLASS_TIME_CHANGED, sin tocar nada', async () => {
      preparar()
      const err = await fallo({ startsAtEsperado: new Date(newStart.getTime() - 3_600_000) })
      expect(err).toMatchObject({ statusCode: 409, code: 'CLASS_TIME_CHANGED' })
      sinEscribir()

      preparar()
      await expect(cambiar({ startsAtEsperado: newStart })).resolves.toMatchObject({ id: 'res-nueva' })
    })

    it('🔴 ya se cambió a OTRA clase → 409 con la reserva nueva para abrirla', async () => {
      const yaCambiada = makeClassReservation({ id: 'res-otra', classSessionId: 'otra-clase' })
      preparar({
        reserva: { status: 'CANCELLED', changedToReservationId: 'res-otra' },
        yaCambiada,
        cadena: ['res-class-1', 'res-otra'],
        hoy: comoHoy(yaCambiada),
      })

      const err = await fallo()

      expect(err).toBeInstanceOf(ConflictError)
      expect(err).toMatchObject({ code: 'RESERVATION_CHANGED', details: { reservationId: 'res-otra' } })
      sinEscribir()
    })

    it('a la misma clase en la que ya está → 400, sin tocar nada', async () => {
      preparar()
      const err = await fallo({ newClassSessionId: 'old-session' })
      expect(err).toMatchObject({ code: 'ALREADY_IN_CLASS' })
      sinEscribir()
    })

    it.each(['CHECKED_IN', 'COMPLETED', 'NO_SHOW'])('una reserva %s no se cambia', async status => {
      preparar({ reserva: { status } })
      const err = await fallo()
      expect(err).toBeInstanceOf(BadRequestError)
      sinEscribir()
    })

    it.each([
      ['TOTALPASS', 'Esta reserva llegó por TotalPass: el socio la cambia desde la app de TotalPass.'],
      ['WELLHUB', 'Esta reserva llegó por Wellhub: el socio la cambia desde la app de Wellhub.'],
    ])('reserva de un socio de pase (%s) ⇒ 409 sin cambiarla', async (provider, message) => {
      preparar()
      prismaMock.aggregatorBooking.findFirst.mockResolvedValue({ provider } as any)
      const err = await fallo()
      expect(err).toMatchObject({ statusCode: 409, code: 'PASS_RESERVATION_NOT_RESCHEDULABLE', message })
      sinEscribir()
    })

    it('a una clase de otro servicio → 400 claro', async () => {
      preparar({ sesion: { productId: 'OTRO' } })
      const err = await fallo()
      expect(err.message).toMatch(/mismo servicio/i)
      sinEscribir()
    })

    it('a una clase cancelada → 400', async () => {
      preparar({ sesion: { status: 'CANCELLED' } })
      const err = await fallo()
      expect(err).toBeInstanceOf(BadRequestError)
      sinEscribir()
    })

    it('🔴 sin cupo en la nueva → 409 CLASS_FULL y la vieja sigue viva', async () => {
      preparar({ sesion: { capacity: 5 }, ocupados: 4 })
      const err = await fallo()
      expect(err).toBeInstanceOf(ConflictError)
      expect(err).toMatchObject({ code: 'CLASS_FULL', details: { available: 1 } })
      sinEscribir()
    })

    it('la clienta cuenta el cupo en línea del negocio; recepción, el cupo completo', async () => {
      jest
        .spyOn(reservationSettingsService, 'getReservationSettings')
        .mockResolvedValue(makeReservationSettings({ onlineCapacityPercent: 50 }))
      preparar({ sesion: { capacity: 10 }, ocupados: 4 })
      expect(await fallo({ rescheduledBy: 'CUSTOMER' })).toMatchObject({ code: 'CLASS_FULL' })

      preparar({ sesion: { capacity: 10 }, ocupados: 4 })
      await expect(cambiar()).resolves.toMatchObject({ id: 'res-nueva' })
    })

    // Codex r3 #5: lo mismo que pide el alta en línea.
    it('🔴 la clienta pasa por la aprobación de clientas del negocio; recepción no', async () => {
      const gate = jest
        .spyOn(customerBookingAccessService, 'assertCustomerCanCreateReservation')
        .mockRejectedValue(new ConflictError('Tu cuenta todavía no está aprobada', 'CUSTOMER_NOT_APPROVED'))
      preparar()
      expect(await fallo({ rescheduledBy: 'CUSTOMER' })).toMatchObject({ code: 'CUSTOMER_NOT_APPROVED' })
      expect(gate).toHaveBeenCalledWith(expect.anything(), { customerId: 'cust-1', venueId: VENUE_ID })
      sinEscribir()

      gate.mockClear()
      preparar()
      await expect(cambiar()).resolves.toMatchObject({ id: 'res-nueva' })
      expect(gate).not.toHaveBeenCalled()
    })

    it('🔴 la clienta no cae en una hora bloqueada por el calendario externo', async () => {
      jest.spyOn(customerBookingAccessService, 'assertCustomerCanCreateReservation').mockResolvedValue(undefined)
      preparar()
      prismaMock.externalBusyBlock.findFirst.mockResolvedValue({ id: 'blk-1' } as any)
      const err = await fallo({ rescheduledBy: 'CUSTOMER' })
      expect(err).toBeInstanceOf(ConflictError)
      expect(err.message).toMatch(/calendario externo/)
      sinEscribir()
    })

    it('la clienta respeta la anticipación mínima del negocio, como al reservar', async () => {
      jest.spyOn(reservationSettingsService, 'getReservationSettings').mockResolvedValue(makeReservationSettings({ minNoticeMin: 3000 }))
      preparar()
      const err = await fallo({ rescheduledBy: 'CUSTOMER' })
      expect(err.message).toMatch(/minutos de anticipación/)
      sinEscribir()
    })

    describe('lugares', () => {
      it('un lugar que el mapa ya no ofrece → 409 SPOTS_TAKEN, como uno ocupado: la página regresa al mapa (hz:02940462:D2)', async () => {
        preparar({ reserva: { partySize: 1, spotIds: ['0-0'] } })
        const err = await fallo({ newSpotIds: ['0-1'] })
        expect(err).toMatchObject({ code: 'SPOTS_TAKEN', details: { takenSpotIds: ['0-1'] } })
        sinEscribir()
      })

      it('un lugar que ya tiene otra reserva de la clase nueva → 409 SPOTS_TAKEN', async () => {
        preparar({ lugaresTomados: [['2-0']] })
        const err = await fallo()
        expect(err).toMatchObject({ code: 'SPOTS_TAKEN', details: { takenSpotIds: ['2-0'] } })
        sinEscribir()
      })

      it('el mismo lugar dos veces → SPOT_REPEATED', async () => {
        preparar()
        expect(await fallo({ newSpotIds: ['1-1', '1-1'] })).toMatchObject({ code: 'SPOT_REPEATED' })
        sinEscribir()
      })

      it.each([
        [2, ['1-1'], 'Elige 2 lugares: la reserva es para 2 personas.'],
        [1, ['1-1', '2-0'], 'Elige 1 lugar: la reserva es para 1 persona.'],
      ])('reserva de %s con los lugares %j → SPOT_COUNT_MISMATCH', async (personas, lugares, texto) => {
        preparar({ reserva: { partySize: personas, spotIds: [] } })
        expect(await fallo({ newSpotIds: lugares })).toMatchObject({ code: 'SPOT_COUNT_MISMATCH', message: texto })
        sinEscribir()
      })

      it('con el mapa apagado, los lugares que lleguen no se guardan', async () => {
        preparar({ layout: null })
        await cambiar()
        expect(prismaMock.reservation.create.mock.calls[0][0].data).toMatchObject({ spotIds: [] })
      })

      it('sin lugares nuevos y con los de antes libres en la clase nueva → la nueva se queda con esos', async () => {
        preparar()
        await cambiar({ newSpotIds: undefined })
        expect(prismaMock.reservation.create.mock.calls[0][0].data).toMatchObject({ spotIds: ['0-0', '0-2'] })
      })

      it('sin lugares nuevos y uno de antes ocupado ahí → pide elegir', async () => {
        preparar({ lugaresTomados: [['0-0']] })
        expect(await fallo({ newSpotIds: undefined })).toMatchObject({
          code: 'SPOT_SELECTION_REQUIRED',
          message: 'Elige 2 lugares en la nueva clase.',
        })
        sinEscribir()
      })

      it('Ilimitado con dos lugares → gana el aviso del Ilimitado (para recepción)', async () => {
        preparar({
          reserva: { partySize: 1, spotIds: ['0-0'] },
          pases: [{ customerId: 'cust-1', creditPackPurchaseId: 'compra-1', creditPackPurchase: { expiresAt: null } }],
        })
        const err = await fallo({ newSpotIds: ['1-1', '1-1'], audiencia: 'PERSONAL' })
        expect(err.code).toBe('CREDIT_UNLIMITED_ONE_SEAT')
        sinEscribir()
      })
    })

    it('🔴 queda en la bitácora DENTRO del paso, con quién lo hizo', async () => {
      preparar()
      await cambiar()
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          staffId: STAFF_ID,
          venueId: VENUE_ID,
          action: 'RESERVATION_RESCHEDULED',
          entity: 'Reservation',
          entityId: 'res-nueva',
          data: expect.objectContaining({ fromReservationId: 'res-class-1', from: 'old-session', to: 'new-session', by: STAFF_ID }),
        }),
      })
    })

    it('desde el MCP: la MISMA entrada lleva de dónde vino (una sola entrada)', async () => {
      preparar()
      await cambiar({ procedencia: { source: 'customer-mcp', mcpClientId: 'app-1' } })
      expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(1)
      expect(prismaMock.activityLog.create.mock.calls[0][0].data.data).toMatchObject({
        by: STAFF_ID,
        source: 'customer-mcp',
        mcpClientId: 'app-1',
      })
    })

    it('la clienta desde su liga: la bitácora lo dice sin inventar un empleado', async () => {
      preparar()
      await cambiar({ rescheduledBy: 'CUSTOMER' })
      expect(prismaMock.activityLog.create.mock.calls[0][0].data).toMatchObject({
        staffId: null,
        data: expect.objectContaining({ by: 'CUSTOMER' }),
      })
    })

    // Dirección del founder (7-dic): un aviso de CAMBIO, no una confirmación genérica, lo haga quien lo haga.
    it('🔴 le llega el aviso de CAMBIO por correo y WhatsApp: de qué hora a cuál, con el código y la liga NUEVOS', async () => {
      preparar()
      await cambiar()
      const codigo = (prismaMock.reservation.create.mock.calls[0][0].data as any).confirmationCode
      const liga = `/estudio?manage=${encodeURIComponent(fijo('secreto-nuevo'))}`
      const hora = (d: Date) =>
        new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/Mexico_City' }).format(d)
      expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledWith(
        'clienta@example.com',
        expect.objectContaining({
          venueName: 'Estudio',
          serviceName: 'Reformer',
          confirmationCode: codigo,
          oldDateTime: expect.stringContaining(hora(oldStart)),
          newDateTime: expect.stringContaining(hora(newStart)),
          manageUrl: expect.stringContaining(liga),
        }),
      )
      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledWith(
        '+525551234567',
        expect.objectContaining({
          venueName: 'Estudio',
          time: hora(newStart),
          message: expect.stringMatching(new RegExp(`Antes: Reformer .*${hora(oldStart)}.*${codigo}.*${liga.replace(/[?]/g, '\\?')}`)),
        }),
      )
      expect(emailService.sendReservationConfirmedEmail).not.toHaveBeenCalled()
      expect(whatsappService.sendReservationConfirmationWhatsApp).not.toHaveBeenCalled()
    })

    it('una reserva PENDIENTE (el negocio confirma a mano) no recibe aviso: le llega al confirmarla, como al reservar', async () => {
      preparar({ reserva: { status: 'PENDING' } })
      await cambiar()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
    })

    it('si el correo falla, el cambio sigue hecho (y el WhatsApp sale igual)', async () => {
      preparar()
      jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockRejectedValue(new Error('resend caído'))
      await expect(cambiar()).resolves.toMatchObject({ id: 'res-nueva' })
      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalled()
    })

    // Codex r6 #6: el aviso se prepara ANTES de guardar. Si falla leer el negocio, no se guarda nada y el reintento lo hace completo
    // (antes: el cambio quedaba hecho, el reintento salía por «repetido» y la clienta se quedaba sin correo ni WhatsApp).
    it('🔴 si falla leer el negocio para el aviso, no se guarda nada (el reintento lo hace completo, con su aviso)', async () => {
      preparar()
      prismaMock.venue.findUnique.mockRejectedValue(new Error('base caída'))
      expect(await fallo()).toMatchObject({ message: 'base caída' })
      sinEscribir()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
    })

    // Codex r5 #9a: dos cambios seguidos; el aviso del primero no sale si su reserva ya no es la vigente (su código ya no sirve).
    it.each([
      ['la cambiaron otra vez', { status: 'CANCELLED', changedToReservationId: 'res-otra' }],
      ['la cancelaron', { status: 'CANCELLED', changedToReservationId: null }],
    ])('🔴 si antes de mandar el aviso %s, no se manda (ni correo ni WhatsApp)', async (_caso, despues) => {
      preparar()
      prismaMock.reservation.findFirst.mockImplementation((async ({ where }: any) =>
        where?.id === 'res-nueva' ? { ...despues } : makeClassReservation()) as any)
      await expect(cambiar()).resolves.toMatchObject({ id: 'res-nueva' })
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
    })

    it('si el correo sale y luego la cambian otra vez, el WhatsApp de este cambio ya no sale', async () => {
      preparar()
      let vigente = true
      jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockImplementation(async () => {
        vigente = false
        return true
      })
      prismaMock.reservation.findFirst.mockImplementation((async ({ where }: any) =>
        where?.id === 'res-nueva'
          ? { status: vigente ? 'CONFIRMED' : 'CANCELLED', changedToReservationId: vigente ? null : 'res-otra' }
          : makeClassReservation()) as any)
      await cambiar()
      expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledTimes(1)
      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
    })

    it('si otro proceso la cambió entre la lectura y la escritura → error, sin crear la nueva', async () => {
      preparar()
      prismaMock.reservation.updateMany.mockResolvedValue({ count: 0 } as any)
      const err = await fallo()
      expect(err.message).toMatch(/otro proceso/i)
      expect(prismaMock.reservation.create).not.toHaveBeenCalled()
    })
  })

  // ==========================================
  // STATS
  // ==========================================

  describe('getReservationStats', () => {
    it('should return aggregated stats', async () => {
      prismaMock.$transaction.mockResolvedValue([
        25, // total
        [
          { status: 'CONFIRMED', _count: { _all: 15 } },
          { status: 'CANCELLED', _count: { _all: 5 } },
          { status: 'NO_SHOW', _count: { _all: 5 } },
        ],
        [
          { channel: 'DASHBOARD', _count: { _all: 10 } },
          { channel: 'WEB', _count: { _all: 15 } },
        ],
      ])

      const result = await getReservationStats(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-31'))

      expect(result.total).toBe(25)
      expect(result.byStatus['CONFIRMED']).toBe(15)
      expect(result.byStatus['NO_SHOW']).toBe(5)
      expect(result.byChannel['WEB']).toBe(15)
      expect(result.noShowRate).toBe(20) // 5/25 * 100
    })

    it('hz:ea4f509b:D2: el folio que se cambió de clase no cuenta; cada alumna cuenta una vez', async () => {
      prismaMock.$transaction.mockResolvedValue([0, [], []])

      await getReservationStats(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-31'))

      for (const llamada of [
        prismaMock.reservation.count.mock.calls[0][0],
        ...prismaMock.reservation.groupBy.mock.calls.map((c: unknown[]) => c[0]),
      ]) {
        expect((llamada as any).where).toMatchObject({ venueId: VENUE_ID, changedToReservationId: null })
      }
      expect(prismaMock.reservation.groupBy).toHaveBeenCalledTimes(2)
    })

    it('should handle zero reservations gracefully', async () => {
      prismaMock.$transaction.mockResolvedValue([0, [], []])

      const result = await getReservationStats(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-31'))

      expect(result.total).toBe(0)
      expect(result.noShowRate).toBe(0)
    })
  })

  // ==========================================
  // CALENDAR VIEW
  // ==========================================

  describe('getReservationsCalendar', () => {
    it('should return flat list when no groupBy', async () => {
      const mockReservations = [createMockReservation({ id: 'res-1' }), createMockReservation({ id: 'res-2' })]

      prismaMock.reservation.findMany.mockResolvedValue(mockReservations)

      const result = await getReservationsCalendar(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-02'))

      expect(result.reservations).toHaveLength(2)
      expect(result).not.toHaveProperty('grouped')
    })

    it('D112 · el panel que lo pide recibe también terminadas, «no llegó» y canceladas', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])
      await getReservationsCalendar(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-02'), undefined, { todosLosEstados: true })
      const where = (prismaMock.reservation.findMany.mock.calls[0][0] as any).where
      expect([...where.status.in].sort()).toEqual(['CANCELLED', 'CHECKED_IN', 'COMPLETED', 'CONFIRMED', 'NO_SHOW', 'PENDING'])
    })

    it('D112 · sin pedirlo (apps del POS ya instaladas) sigue con las activas de siempre', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])
      await getReservationsCalendar(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-02'), 'staff')
      const where = (prismaMock.reservation.findMany.mock.calls[0][0] as any).where
      expect([...where.status.in].sort()).toEqual(['CHECKED_IN', 'CONFIRMED', 'PENDING'])
    })

    it('should group by table when specified', async () => {
      const mockReservations = [
        createMockReservation({ id: 'res-1', tableId: 'table-1' }),
        createMockReservation({ id: 'res-2', tableId: 'table-2' }),
        createMockReservation({ id: 'res-3', tableId: 'table-1' }),
      ]

      prismaMock.reservation.findMany.mockResolvedValue(mockReservations)

      const result = await getReservationsCalendar(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-02'), 'table')

      expect(result.grouped!['table-1']).toHaveLength(2)
      expect(result.grouped!['table-2']).toHaveLength(1)
    })

    it('should group by staff when specified', async () => {
      const mockReservations = [
        createMockReservation({ id: 'res-1', assignedStaffId: 'staff-1' }),
        createMockReservation({ id: 'res-2', assignedStaffId: null }),
      ]

      prismaMock.reservation.findMany.mockResolvedValue(mockReservations)

      const result = await getReservationsCalendar(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-02'), 'staff')

      expect(result.grouped!['staff-1']).toHaveLength(1)
      expect(result.grouped!['unassigned']).toHaveLength(1)
    })

    // Regression — the calendar must resolve the FULL service list per booking
    // (multi-service appointments) in ONE batched product query, order preserved.
    it('attaches per-reservation services with a single batched product query', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([
        createMockReservation({ id: 'res-multi', productId: 'p-baby', productIds: ['p-baby', 'p-manipedi'] }),
        createMockReservation({ id: 'res-single', productId: 'p-corte', productIds: [] }),
      ])
      prismaMock.product.findMany.mockResolvedValue([
        { id: 'p-corte', name: 'Corte', price: new Prisma.Decimal(200), duration: 30 },
        { id: 'p-manipedi', name: 'Manicure + Pedicure + Spa', price: new Prisma.Decimal(800), duration: 70 },
        { id: 'p-baby', name: 'Baby Boomer', price: new Prisma.Decimal(150), duration: 25 },
      ] as any)

      const result = await getReservationsCalendar(VENUE_ID, new Date('2026-03-01'), new Date('2026-03-02'))

      // ONE query for the whole page, not one per reservation
      expect(prismaMock.product.findMany).toHaveBeenCalledTimes(1)
      const [multi, single] = result.reservations as any[]
      expect(multi.services.map((s: any) => s.name)).toEqual(['Baby Boomer', 'Manicure + Pedicure + Spa'])
      expect(single.services.map((s: any) => s.name)).toEqual(['Corte'])
    })
  })

  // ==========================================
  // TIME INVARIANT VALIDATION (Bug 7)
  // ==========================================

  describe('Time invariant validation', () => {
    it('should reject reservation where endsAt <= startsAt', async () => {
      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T15:00:00Z'),
            endsAt: new Date('2026-03-01T14:00:00Z'), // Before startsAt
            duration: 60,
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(BadRequestError)
    })

    it('should reject reservation where endsAt equals startsAt', async () => {
      await expect(
        createReservation(
          VENUE_ID,
          {
            startsAt: new Date('2026-03-01T14:00:00Z'),
            endsAt: new Date('2026-03-01T14:00:00Z'), // Same as startsAt
            duration: 0,
          },
          DASHBOARD_WRITE,
          STAFF_ID,
        ),
      ).rejects.toThrow(BadRequestError)
    })
  })

  // ==========================================
  // REGRESSION TESTS — State machine completeness
  // ==========================================

  describe('Regression: all terminal states reject transitions', () => {
    const terminalStates = ['COMPLETED', 'CANCELLED', 'NO_SHOW'] as const

    for (const terminal of terminalStates) {
      it(`should reject all transitions from ${terminal}`, async () => {
        prismaMock.reservation.findFirst.mockResolvedValue(createMockReservation({ status: terminal }))

        await expect(confirmReservation(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow(BadRequestError)
        await expect(completeReservation(VENUE_ID, 'res-1', 'staff-1')).rejects.toThrow(BadRequestError)
        await expect(markNoShow(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow(BadRequestError)
        // Cancelar una ya cancelada es «listo» sin tocar nada (hz:ea4f509b:D2, Codex r5 #4); las demás terminales sí rechazan.
        if (terminal === 'CANCELLED') {
          await expect(cancelReservation(VENUE_ID, 'res-1', STAFF_ID)).resolves.toMatchObject({ yaEstabaCancelada: true })
          expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
        } else {
          await expect(cancelReservation(VENUE_ID, 'res-1', STAFF_ID)).rejects.toThrow(BadRequestError)
        }
      })
    }
  })
})

// ==========================================
// RESCHEDULE APPOINTMENT RESERVATION (public-facing + ops/MCP)
// ==========================================

describe('rescheduleAppointmentReservation', () => {
  const VENUE = 'venue-123'
  const oldStart = new Date('2026-09-01T15:00:00.000Z')
  const oldEnd = new Date('2026-09-01T16:00:00.000Z')
  const newStart = new Date('2026-09-02T15:00:00.000Z')
  const newEnd = new Date('2026-09-02T16:00:00.000Z')

  function makeAppt(overrides: Record<string, any> = {}) {
    return {
      id: 'res-appt-1',
      venueId: VENUE,
      confirmationCode: 'RES-APPT1',
      status: 'CONFIRMED',
      customerId: null as string | null,
      classSessionId: null,
      productId: 'product-1',
      productIds: ['product-1', 'product-2'],
      tableId: null,
      assignedStaffId: 'staff-1',
      duration: 60,
      partySize: 2,
      startsAt: oldStart,
      endsAt: oldEnd,
      guestName: 'Ana',
      guestPhone: null,
      guestEmail: null,
      customer: { firstName: 'Ana', lastName: 'Paz', phone: null, email: null },
      product: { name: 'Servicio' },
      venue: { name: 'Amaena', timezone: 'America/Mexico_City' },
      ...overrides,
    }
  }

  function lockedIdentity(overrides: Record<string, any> = {}) {
    const reservation = makeAppt(overrides)
    return {
      id: reservation.id,
      venueId: reservation.venueId,
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
      // backfill documentado en el schema: sin buffer, el bloque termina con el servicio.
      blockedEndsAt: (reservation as { blockedEndsAt?: Date }).blockedEndsAt ?? reservation.endsAt,
      duration: reservation.duration,
      productId: reservation.productId,
      productIds: reservation.productIds,
      tableId: reservation.tableId,
      assignedStaffId: reservation.assignedStaffId,
      partySize: reservation.partySize,
      classSessionId: reservation.classSessionId,
      customerId: reservation.customerId ?? null,
      status: reservation.status,
      createdAt: reservation.startsAt,
      politicaDesde: null,
      updatedAt: reservation.startsAt,
    }
  }

  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : arg))
    jest.spyOn(basePlanService, 'venueHasFeatureAccess').mockResolvedValue(true)
    jest
      .spyOn(reservationSettingsService, 'getReservationSettings')
      .mockResolvedValue(makeReservationSettings({ capacityMode: 'per_staff', showStaffPicker: true }))
    jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'assertOrganizationStaffAvailability').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'assertLegacyStaffEligible').mockResolvedValue()
    jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligibleForPersistedProducts').mockResolvedValue()
    prismaMock.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      staffId: 'staff-1',
      venue: { organizationId: 'org-1' },
    } as any)
    jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity())
    jest.spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold').mockResolvedValue({
      id: 'h1',
      checkedAt: new Date('2026-08-01T10:00:00.000Z'),
      endsAt: newEnd,
      productIds: ['product-1', 'product-2'],
      staffId: 'staff-1',
    })
    prismaMock.reservation.findUnique.mockResolvedValue(makeAppt() as any)
    prismaMock.reservation.update.mockResolvedValue(makeAppt({ startsAt: newStart, endsAt: newEnd }) as any)
    // D679: cambiar de horario revisa los pases Ilimitados de la cita; sin canjes, no hay ninguno.
    prismaMock.creditTransaction.findMany.mockResolvedValue([])
    // Buffer post-servicio: la reprogramación recalcula el fin de bloque y para
    // eso consulta el catálogo. Lista vacía = sin buffer (comportamiento previo).
    prismaMock.product.findMany.mockResolvedValue([])
    prismaMock.slotHold.deleteMany.mockResolvedValue({ count: 1 } as any)
    jest.spyOn(calendarOutboxService, 'resolveReservationPushTargets').mockResolvedValue([{ id: 'connection-1' }] as any)
    jest.spyOn(calendarOutboxService, 'enqueuePush').mockResolvedValue(['outbox-1'])
    jest.spyOn(rabbitCalendarPublisher, 'publishPushNotification').mockResolvedValue(undefined as never)
    jest.spyOn(whatsappService, 'sendReservationRescheduleWhatsApp').mockResolvedValue(undefined as never)
    jest.spyOn(emailService, 'sendReservationRescheduledEmail').mockResolvedValue(undefined as never)
  })

  it('uses the locked historical duration and performs no-hold capacity authority inside the transaction', async () => {
    const stalePresentation = makeAppt({ duration: 60, endsAt: oldEnd })
    const lockedDuration = 90
    const lockedEnd = new Date(oldStart.getTime() + lockedDuration * 60_000)
    const authoritative = makeAppt({ duration: lockedDuration, endsAt: lockedEnd })
    const targetEnd = new Date(newStart.getTime() + lockedDuration * 60_000)
    prismaMock.reservation.findFirst.mockResolvedValue(stalePresentation as any)
    jest
      .spyOn(appointmentSlotHoldService, 'lockReservationForReschedule')
      .mockResolvedValue(lockedIdentity({ duration: lockedDuration, endsAt: lockedEnd }))
    prismaMock.product.findFirst.mockResolvedValue({
      id: 'product-1',
      type: 'APPOINTMENTS_SERVICE',
      eventCapacity: null,
      price: new Prisma.Decimal(100),
    } as any)
    prismaMock.$queryRaw.mockResolvedValue([])
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)
    prismaMock.reservation.update.mockResolvedValue({ ...authoritative, startsAt: newStart, endsAt: targetEnd } as any)
    const occupancy = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')

    await rescheduleAppointmentReservation({
      venueId: VENUE,
      reservationId: authoritative.id,
      newStartsAt: newStart,
      rescheduledBy: 'staff-admin',
      writeOrigin: 'MCP',
    })

    expect(appointmentStaffAssignmentService.lockAppointmentVenue).toHaveBeenCalled()
    expect(appointmentSlotHoldService.lockReservationForReschedule).toHaveBeenCalled()
    expect(occupancy).not.toHaveBeenCalled()
    expect(prismaMock.reservation.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ startsAt: newStart, endsAt: targetEnd, duration: lockedDuration }),
      }),
    )
  })

  it('rejects a class from the locked row even when the presentation pre-read looked like an appointment', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(makeAppt() as any)
    jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ classSessionId: 'class-1' }))
    prismaMock.product.findFirst.mockResolvedValue({
      id: 'product-1',
      type: 'APPOINTMENTS_SERVICE',
      eventCapacity: null,
      price: new Prisma.Decimal(100),
    } as any)
    jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy').mockResolvedValue({ reservations: 0, holds: 0 })

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        rescheduledBy: 'staff-admin',
        writeOrigin: 'DASHBOARD',
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/solo para citas|clase/i) }) // hz:ea4f509b:D2: el aviso de clase gana
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
  })

  it('keeps legacy no-hold pacing hard and checks it only after the venue and reservation locks', async () => {
    jest
      .spyOn(reservationSettingsService, 'getReservationSettings')
      .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', showStaffPicker: false, pacingMaxPerSlot: null }))
    prismaMock.reservation.findFirst.mockResolvedValue(makeAppt() as any)
    prismaMock.product.findFirst.mockResolvedValue({
      id: 'product-1',
      type: 'APPOINTMENTS_SERVICE',
      eventCapacity: null,
      price: new Prisma.Decimal(100),
    } as any)
    const occupancy = jest
      .spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')
      .mockResolvedValue({ reservations: 1, holds: 0 })

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        rescheduledBy: 'staff-admin',
        writeOrigin: 'DASHBOARD',
        allowOverCapacity: true,
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(appointmentStaffAssignmentService.lockAppointmentVenue).toHaveBeenCalled()
    expect(appointmentSlotHoldService.lockReservationForReschedule).toHaveBeenCalled()
    expect((appointmentStaffAssignmentService.lockAppointmentVenue as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      occupancy.mock.invocationCallOrder[0],
    )
    expect((appointmentSlotHoldService.lockReservationForReschedule as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      occupancy.mock.invocationCallOrder[0],
    )
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
  })

  it('checks Feature before one transaction and consumes R+H atomically in venue→R→hold order without pacing', async () => {
    const settingsSpy = jest.spyOn(reservationSettingsService, 'getReservationSettings')
    const venueLock = jest.spyOn(appointmentStaffAssignmentService, 'lockAppointmentVenue')
    const reservationLock = jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule')
    const holdLock = jest.spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold')
    const staffGate = jest.spyOn(appointmentStaffAssignmentService, 'assertStaffEligibleForPersistedProducts')
    const capacity = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')

    const result = await rescheduleAppointmentReservation({
      venueId: VENUE,
      reservationId: 'res-appt-1',
      newStartsAt: newStart,
      holdId: 'h1',
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })

    expect(basePlanService.venueHasFeatureAccess).toHaveBeenCalledWith(VENUE, 'RESERVATIONS')
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(settingsSpy.mock.invocationCallOrder[0]).toBeLessThan(venueLock.mock.invocationCallOrder[0])
    expect(venueLock.mock.invocationCallOrder[0]).toBeLessThan(reservationLock.mock.invocationCallOrder[0])
    expect(reservationLock.mock.invocationCallOrder[0]).toBeLessThan(holdLock.mock.invocationCallOrder[0])
    expect(holdLock).toHaveBeenCalledWith(prismaMock, {
      venueId: VENUE,
      holdId: 'h1',
      reservation: lockedIdentity(),
      requestedStartsAt: newStart,
      settings: makeReservationSettings({ capacityMode: 'per_staff', showStaffPicker: true }),
    })
    expect(staffGate).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        venueId: VENUE,
        staffId: 'staff-1',
        productIds: ['product-1', 'product-2'],
        startsAt: newStart,
        endsAt: newEnd,
        excludeReservationId: 'res-appt-1',
        excludeHoldId: 'h1',
      }),
    )
    expect(capacity).not.toHaveBeenCalled()
    expect(prismaMock.reservation.findFirst).not.toHaveBeenCalled()
    // hz:ea4f509b:D7 F5: la única lectura de apartados es la de los apartados de pago (sin recontar el cupo).
    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledTimes(1)
    expect(prismaMock.reservation.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ startsAt: newStart, endsAt: newEnd, duration: 60 }) }),
    )
    expect(calendarOutboxService.enqueuePush).toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({
      where: {
        venueId: VENUE,
        OR: [{ id: 'h1' }, { heldForReservationId: 'res-appt-1' }],
      },
    })
    expect(result.confirmationCode).toBe('RES-APPT1')
    expect(recalcularVigenciaDeReservas).toHaveBeenCalledWith(prismaMock, { id: 'res-appt-1', venueId: VENUE })
  })

  it.each([
    ['class reservation', { classSessionId: 'class-1' }],
    ['non-reschedulable status', { status: 'CANCELLED' }],
  ])('keeps the locked %s rejection inside the transaction and preserves H', async (_label, reservationOverride) => {
    jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity(reservationOverride))
    jest
      .spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold')
      .mockRejectedValue(new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'))

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId: 'h1',
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  // hz:ea4f509b:D7 F5 (T2 m3): otra clienta paga su cita de las 16:00 con la misma profesionista (apartado de pago hasta su fin con
  // preparación). Mover esta cita a 15:00–16:00 con 15 min de preparación invade ese apartado: su bloque completo termina a las 16:15.
  it('F5: el bloque completo (con preparación) cruza el apartado de pago de otra cita por pagar → 409 sin mover la cita', async () => {
    prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 15 }] as any)
    prismaMock.slotHold.findFirst.mockResolvedValue({ id: 'apartado-de-pago' } as any)

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId: 'h1',
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'El profesionista no está disponible en ese horario' })

    expect(prismaMock.slotHold.findFirst).toHaveBeenCalledWith({
      where: {
        venue: { organization: { venues: { some: { id: VENUE } } } },
        staffId: 'staff-1',
        expiresAt: { gt: new Date('2026-08-01T10:00:00.000Z') },
        startsAt: { lt: new Date(newEnd.getTime() + 15 * 60_000) },
        endsAt: { gt: newStart },
        reservationCheckout: { is: { status: 'ESPERANDO_PAGO' } },
      },
      select: { id: true },
    })
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('F5 regresión: sin apartado de pago en el bloque → se mueve como siempre', async () => {
    prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 15 }] as any)
    prismaMock.slotHold.findFirst.mockResolvedValue(null)

    await rescheduleAppointmentReservation({
      venueId: VENUE,
      reservationId: 'res-appt-1',
      newStartsAt: newStart,
      holdId: 'h1',
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })

    expect(prismaMock.reservation.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ blockedEndsAt: new Date(newEnd.getTime() + 15 * 60_000) }) }),
    )
  })

  it('rejects Feature downgrade before the transaction and leaves R/H untouched for later reactivation', async () => {
    jest.spyOn(basePlanService, 'venueHasFeatureAccess').mockResolvedValue(false)

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId: 'h1',
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: 'PLAN_REQUIRED', message: expect.stringMatching(/reservaciones/i) })

    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('preserves the candidate on locked mismatch with zero move/outbox writes', async () => {
    jest
      .spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold')
      .mockRejectedValue(new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'))

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId: 'h1',
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 409 })

    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(calendarOutboxService.enqueuePush).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('rechecks venue-wide external busy blocks when a legacy hold has no staff, without recounting pacing', async () => {
    jest
      .spyOn(reservationSettingsService, 'getReservationSettings')
      .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', showStaffPicker: false }))
    jest.spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold').mockResolvedValue({
      id: 'legacy-null-staff',
      checkedAt: new Date('2026-08-01T10:00:00.000Z'),
      endsAt: newEnd,
      productIds: ['product-1', 'product-2'],
      staffId: null,
    })
    jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ assignedStaffId: null }))
    prismaMock.externalBusyBlock.findFirst.mockResolvedValue({ id: 'venue-master-block' } as any)
    const capacity = jest.spyOn(reservationAvailabilityService, 'countAppointmentOccupancy')

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId: 'legacy-null-staff',
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({
      statusCode: 409,
      message: 'Este horario fue bloqueado por un evento de calendario externo',
    })

    expect(prismaMock.externalBusyBlock.findFirst).toHaveBeenCalledWith({
      where: {
        OR: [{ venueId: VENUE }],
        startsAt: { lt: newEnd },
        endsAt: { gt: newStart },
      },
    })
    expect(appointmentStaffAssignmentService.assertStaffEligibleForPersistedProducts).not.toHaveBeenCalled()
    expect(capacity).not.toHaveBeenCalled()
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('consumes an assigned legacy hold with membership and organization conflicts, without ProductStaff or schedules', async () => {
    jest
      .spyOn(reservationSettingsService, 'getReservationSettings')
      .mockResolvedValue(makeReservationSettings({ capacityMode: 'pacing', showStaffPicker: false }))

    await rescheduleAppointmentReservation({
      venueId: VENUE,
      reservationId: 'res-appt-1',
      newStartsAt: newStart,
      holdId: 'h1',
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })

    expect(appointmentStaffAssignmentService.assertLegacyStaffEligible).toHaveBeenCalledWith(prismaMock, {
      venueId: VENUE,
      staffId: 'staff-1',
      startsAt: newStart,
      endsAt: newEnd,
      blockedEndsAt: newEnd, // sin preparación, ocupa hasta que termina (hz:bea1acdf:D1)
      checkedAt: new Date('2026-08-01T10:00:00.000Z'),
      excludeReservationId: 'res-appt-1',
      excludeHoldId: 'h1',
    })
    expect(appointmentStaffAssignmentService.assertStaffEligibleForPersistedProducts).not.toHaveBeenCalled()
  })

  it('revalidates the exact table of a hybrid appointment inside the locked consume transaction', async () => {
    jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ tableId: 'table-1' }))
    prismaMock.product.findMany.mockResolvedValue([{ bufferAfterMin: 30 }] as any)
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'other-reservation', confirmationCode: 'RES-OTHER' }])

    await expect(
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId: 'h1',
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: 'Mesa tiene conflicto con reservación RES-OTHER' })

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    // The overlap predicate is a nested Prisma.sql fragment (reservationOverlapSql), hence the
    // bare `AND ?` in the outer template; its own binds are the blocked end and the new start.
    expect((prismaMock.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?')).toMatch(
      /FROM "Reservation"[\s\S]*"venueId" = \?[\s\S]*"tableId" = \?[\s\S]*id <> \?[\s\S]*AND \?[\s\S]*FOR UPDATE NOWAIT/i,
    )
    expect(prismaMock.$queryRaw.mock.calls[0].slice(1)).toEqual([
      VENUE,
      'table-1',
      'res-appt-1',
      expect.objectContaining({ values: [new Date('2026-09-02T16:30:00.000Z'), newStart] }),
    ])
    expect((prismaMock.$queryRaw.mock.calls[0][4] as Prisma.Sql).strings.join('?')).toMatch(
      /"startsAt" < \(\? AT TIME ZONE 'UTC'\) AND "blockedEndsAt" > \(\? AT TIME ZONE 'UTC'\)/,
    )
    expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
  })

  it('emits external side effects once after a serialization retry and no Release A grace metric', async () => {
    jest.spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold').mockResolvedValue({
      id: 'legacy-hold',
      checkedAt: new Date('2026-08-01T10:00:00.000Z'),
      endsAt: newEnd,
      productIds: ['product-1', 'product-2'],
      staffId: 'staff-1',
    })
    prismaMock.reservation.findUnique.mockResolvedValue(
      makeAppt({ customer: { firstName: 'Ana', lastName: 'Paz', phone: '+5215512345678', email: 'ana@example.com' } }) as any,
    )
    prismaMock.reservation.update.mockRejectedValueOnce(Object.assign(new Error('serialization'), { code: 'P2034' })).mockResolvedValueOnce(
      makeAppt({
        startsAt: newStart,
        endsAt: newEnd,
        customer: { firstName: 'Ana', lastName: 'Paz', phone: '+5215512345678', email: 'ana@example.com' },
      }) as any,
    )

    await rescheduleAppointmentReservation({
      venueId: VENUE,
      reservationId: 'res-appt-1',
      newStartsAt: newStart,
      holdId: 'legacy-hold',
      rescheduledBy: 'CUSTOMER',
      writeOrigin: 'PUBLIC',
    })

    expect(reservationSettingsService.getReservationSettings).toHaveBeenCalledTimes(2)
    expect(appointmentStaffAssignmentService.lockAppointmentVenue).toHaveBeenCalledTimes(2)
    expect(appointmentSlotHoldService.lockReservationForReschedule).toHaveBeenCalledTimes(2)
    expect(appointmentSlotHoldService.lockAndValidateRescheduleAppointmentHold).toHaveBeenCalledTimes(2)
    expect(prismaMock.reservation.update).toHaveBeenCalledTimes(2)
    const metricCalls = (logger.warn as jest.Mock).mock.calls.filter(
      ([message]) => message === '[slot-hold] Release A legacy reschedule hold consumed',
    )
    expect(metricCalls).toEqual([])
    expect(rabbitCalendarPublisher.publishPushNotification).toHaveBeenCalledTimes(1)
    expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledTimes(1)
    expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledTimes(1)
    expect(activityLogService.logAction).toHaveBeenCalledTimes(1)
  })

  // hz:dfe25992:D31: la confirmación que llega dos veces, y la que repite la hora que ya tiene. Contra Postgres: tests/integration/reservations/slot-holds.
  describe('D31 · confirmar otra vez', () => {
    const customer = { firstName: 'Ana', lastName: 'Paz', phone: '+5215512345678', email: 'ana@example.com' }
    const yaMovida = { startsAt: newStart, endsAt: newEnd, customer }
    const comoEsta = { confirmationCode: 'RES-APPT1', status: 'CONFIRMED', startsAt: newStart, endsAt: newEnd }
    const confirmar = (holdId?: string) =>
      rescheduleAppointmentReservation({
        venueId: VENUE,
        reservationId: 'res-appt-1',
        newStartsAt: newStart,
        holdId,
        rescheduledBy: 'CUSTOMER',
        writeOrigin: 'PUBLIC',
      })
    const laReservaEs = (cita: Record<string, unknown>) => {
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity(cita))
      prismaMock.reservation.findUnique.mockResolvedValue(makeAppt(cita) as any)
    }
    const elApartadoYaNoVale = () =>
      jest
        .spyOn(appointmentSlotHoldService, 'lockAndValidateRescheduleAppointmentHold')
        .mockRejectedValue(new ConflictError('Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'))
    const nadieRecibeOtroAviso = () => {
      expect(whatsappService.sendReservationRescheduleWhatsApp).not.toHaveBeenCalled()
      expect(emailService.sendReservationRescheduledEmail).not.toHaveBeenCalled()
      expect(calendarOutboxService.enqueuePush).not.toHaveBeenCalled()
      expect(activityLogService.logAction).not.toHaveBeenCalled()
    }

    it('al moverla anota con qué apartado se movió', async () => {
      await confirmar('h1')
      expect(prismaMock.reservation.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ startsAt: newStart, changeRequestKey: 'h1' }) }),
      )
    })

    it.each(['CONFIRMED', 'PENDING'])(
      'la misma confirmación (%s): contesta como está, sin guardar, avisar ni tocar otro apartado',
      async status => {
        laReservaEs({ ...yaMovida, changeRequestKey: 'h1', status })
        elApartadoYaNoVale() // la primera ya lo gastó

        await expect(confirmar('h1')).resolves.toEqual({ ...comoEsta, status })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
        nadieRecibeOtroAviso()
      },
    )

    it.each(['CANCELLED', 'NO_SHOW', 'CHECKED_IN', 'COMPLETED'])('si mientras tanto quedó %s, repetirla ya no es «listo»', async status => {
      laReservaEs({ ...yaMovida, changeRequestKey: 'h1', status })
      elApartadoYaNoVale()

      await expect(confirmar('h1')).rejects.toMatchObject({ statusCode: 409 })
      nadieRecibeOtroAviso()
    })

    it('apartó otra vez la hora que ya tiene: gasta ese apartado y no vuelve a avisar', async () => {
      laReservaEs({ ...yaMovida, changeRequestKey: 'h0' })

      await expect(confirmar('h1')).resolves.toEqual(comoEsta)
      expect(prismaMock.reservation.update).toHaveBeenCalledTimes(1)
      expect(prismaMock.reservation.update).toHaveBeenCalledWith({ where: { id: 'res-appt-1' }, data: { changeRequestKey: 'h1' } })
      expect(prismaMock.slotHold.deleteMany).toHaveBeenCalledWith({ where: { venueId: VENUE, heldForReservationId: 'res-appt-1' } })
      nadieRecibeOtroAviso()
    })

    it.each([null, 'h0'])(
      'ya está a esa hora pero no la dejó este apartado (%s): si ya no vale, 409 sin tocar nada',
      async changeRequestKey => {
        laReservaEs({ ...yaMovida, changeRequestKey })
        elApartadoYaNoVale()

        await expect(confirmar('h1')).rejects.toMatchObject({ statusCode: 409 })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
        expect(prismaMock.slotHold.deleteMany).not.toHaveBeenCalled()
        nadieRecibeOtroAviso()
      },
    )

    // Sin apartado (asistente conectado o página vieja), la lectura previa no va bajo candado: no sirve para decidir que «no cambió nada».
    it('sin apartado: avisa del cambio aunque la lectura previa ya dijera esa hora', async () => {
      jest.spyOn(appointmentSlotHoldService, 'exigirHorarioDelNegocio').mockResolvedValue()
      prismaMock.reservation.findFirst.mockResolvedValue(makeAppt(yaMovida) as any)
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ customer }))
      prismaMock.reservation.update.mockResolvedValue(makeAppt(yaMovida) as any)
      prismaMock.product.findFirst.mockResolvedValue({
        id: 'product-1',
        type: 'APPOINTMENTS_SERVICE',
        eventCapacity: null,
        price: new Prisma.Decimal(100),
      } as any)
      prismaMock.$queryRaw.mockResolvedValue([])
      prismaMock.externalBusyBlock.findFirst.mockResolvedValue(null)

      await expect(confirmar()).resolves.toEqual(comoEsta)
      expect(whatsappService.sendReservationRescheduleWhatsApp).toHaveBeenCalledTimes(1)
      expect(emailService.sendReservationRescheduledEmail).toHaveBeenCalledTimes(1)
    })
  })

  // D687 (hz:73e6a32c:D687): el texto del Ilimitado le habla a quien lo ve. Widget y app de clientes: «Tu Ilimitado…»; DASHBOARD,
  // POS y MCP, sin posesivo. El código no cambia. El pase vence a la 01:22 del 2-sep y la cita se mueve a las 09:00 del mismo día.
  describe('D687 · a quién le habla el texto del Ilimitado', () => {
    const vence = new Date('2026-09-02T07:22:00.000Z')
    const CLIENTA = 'Tu Ilimitado vence el 2 de septiembre, antes de este horario.'
    const PERSONAL = 'Este Ilimitado vence el 2 de septiembre, antes de este horario.'

    beforeEach(() => {
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ partySize: 1 }))
      prismaMock.reservation.findFirst.mockResolvedValue(makeAppt({ partySize: 1 }) as any)
      prismaMock.creditTransaction.findMany.mockResolvedValue([
        { customerId: 'cust-1', creditPackPurchaseId: 'compra-1', creditPackPurchase: { expiresAt: vence } },
      ] as any)
      prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    })

    it.each([
      ['widget con apartado', 'PUBLIC', 'h1', CLIENTA],
      ['widget sin apartado', 'PUBLIC', undefined, CLIENTA],
      ['MCP', 'MCP', undefined, PERSONAL],
    ] as const)('%s → %s', async (_caso, writeOrigin, holdId, mensaje) => {
      await expect(
        rescheduleAppointmentReservation({
          venueId: VENUE,
          reservationId: 'res-appt-1',
          newStartsAt: newStart,
          holdId,
          rescheduledBy: writeOrigin === 'PUBLIC' ? 'CUSTOMER' : 'SYSTEM',
          writeOrigin,
        }),
      ).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_AFTER_EXPIRY', message: mensaje })
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    })

    it('reagendar desde el DASHBOARD → texto del personal', async () => {
      await expect(
        rescheduleReservation(VENUE, 'res-appt-1', { startsAt: newStart, endsAt: newEnd }, { writeOrigin: 'DASHBOARD' }, 'staff-1'),
      ).rejects.toMatchObject({ code: 'CREDIT_UNLIMITED_AFTER_EXPIRY', message: PERSONAL })
    })

    it('subirle personas desde el DASHBOARD → ONE_SEAT con el texto del personal', async () => {
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 2 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')).rejects.toMatchObject(
        {
          code: 'CREDIT_UNLIMITED_ONE_SEAT',
          message: 'El Ilimitado es personal: cubre 1 lugar por reserva, a nombre de quien lo compró. Los demás lugares se pagan aparte.',
        },
      )
    })
  })

  // hz:cf6cbc51:D1 r5 #2: con el anticipo en línea pendiente, la liga de Stripe cobra lo de la cita ORIGINAL. Cambiarle personas o
  // servicios dejaba viva una liga de $800 para una cita de una persona: se frena con su porqué hasta que pague o venza.
  describe('D1 r5 #2 · cita con anticipo en línea pendiente', () => {
    const TEXTO =
      'Esta cita tiene un anticipo en línea pendiente de pago: no se le pueden cambiar los servicios ni el número de personas hasta que el cliente pague o venza su liga. Si hace falta cambiarla ya, cancélala y vuelve a agendarla.'

    beforeEach(() => {
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ partySize: 2 }))
      prismaMock.reservation.findFirst.mockResolvedValue(makeAppt({ partySize: 2 }) as any)
      prismaMock.$queryRaw.mockResolvedValue([] as any)
      prismaMock.product.findFirst.mockResolvedValue({ id: 'product-1', type: 'APPOINTMENTS_SERVICE', eventCapacity: null } as any)
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: null } } as any)
    })

    it.each(['DASHBOARD', 'MCP'] as const)(
      'desde %s, de 2 a 1 personas con el anticipo pendiente → no se puede y no escribe nada',
      async origen => {
        prismaMock.reservation.findUnique.mockResolvedValue({
          depositStatus: 'PENDING',
          checkoutSessionId: 'cs_1',
          cobroAceptado: null,
        } as any)
        await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 1 }, { writeOrigin: origen }, 'staff-1')).rejects.toMatchObject({
          code: 'DEPOSIT_PENDING_EDIT_LOCKED',
          message: TEXTO,
        })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      },
    )

    it.each([
      ['ya pagado', 'PAID'],
      ['sin anticipo', null],
    ])('regresión: %s, cambiar las personas sigue funcionando', async (_caso, depositStatus) => {
      prismaMock.reservation.findUnique.mockResolvedValue({ depositStatus } as any)
      await updateReservation(VENUE, 'res-appt-1', { partySize: 1 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')
      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })

    // r6 #4: la reserva en línea todavía sin liga (lo aceptado ya guardado) también se frena: la liga puede instalarse enseguida.
    it('reserva en línea sin liga todavía (lo aceptado guardado) → también se frena', async () => {
      prismaMock.reservation.findUnique.mockResolvedValue({
        depositStatus: 'PENDING',
        checkoutSessionId: null,
        cobroAceptado: { v: 1, total: '800.00', hoy: '400.00', enLaCita: '400.00', precioVariable: false },
      } as any)
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 1 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')).rejects.toMatchObject(
        {
          code: 'DEPOSIT_PENDING_EDIT_LOCKED',
        },
      )
    })

    // r7 #3: una reserva hecha en la página (clase o mesa) mientras Stripe prepara su liga todavía no tiene liga ni lo aceptado:
    // también se frena, o la liga cobraría las personas de antes.
    it('r7 #3: reserva de la página sin liga todavía (clase o mesa, sin lo aceptado) → también se frena', async () => {
      prismaMock.reservation.findUnique.mockResolvedValue({
        depositStatus: 'PENDING',
        checkoutSessionId: null,
        cobroAceptado: null,
        channel: 'WEB',
      } as any)
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 1 }, { writeOrigin: 'MCP' }, 'staff-1')).rejects.toMatchObject({
        code: 'DEPOSIT_PENDING_EDIT_LOCKED',
      })
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    })

    // r6 #4: RECEPCIÓN creó la reserva en el panel en un negocio con depósito fijo: queda «anticipo pendiente» pero sin liga que la
    // clienta pueda pagar. Cambiarle las personas debe seguir funcionando (y la cola sin red de ANDROID no debe caer en cuarentena).
    it('r6 #4: reserva hecha en el panel con depósito fijo (sin liga ni lo aceptado) → cambiar las personas sigue funcionando', async () => {
      prismaMock.reservation.findUnique.mockResolvedValue({
        depositStatus: 'PENDING',
        checkoutSessionId: null,
        cobroAceptado: null,
        channel: 'DASHBOARD',
      } as any)
      await updateReservation(VENUE, 'res-appt-1', { partySize: 1 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')
      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })

    it('regresión: con el anticipo pendiente, mover sólo el horario o una nota no se frena', async () => {
      prismaMock.reservation.findUnique.mockResolvedValue({ depositStatus: 'PENDING' } as any)
      await updateReservation(VENUE, 'res-appt-1', { partySize: 2, specialRequests: 'Ventana' }, { writeOrigin: 'DASHBOARD' }, 'staff-1')
      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })
  })

  // hz:62375354:D3: la reserva que ya tiene su cuenta viva no cambia de personas ni de servicio (la llegada reutiliza esa cuenta).
  describe('D3 · personas de una reserva que ya tiene cuenta', () => {
    beforeEach(() => {
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ partySize: 1 }))
      prismaMock.reservation.findFirst.mockResolvedValue(makeAppt({ partySize: 1 }) as any)
      prismaMock.$queryRaw.mockResolvedValue([] as any)
      prismaMock.product.findFirst.mockResolvedValue({ id: 'product-1', type: 'APPOINTMENTS_SERVICE', eventCapacity: null } as any)
    })

    const conCuenta = () =>
      prismaMock.order.findFirst.mockImplementation((async ({ where }: any) =>
        where.mergedIntoOrderId ? null : { id: 'order-1', orderNumber: 'RES-14508324' }) as any)

    it.each(['DASHBOARD', 'MCP'] as const)('desde %s: se niega con la cuenta en el aviso y no escribe nada', async writeOrigin => {
      conCuenta()
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 2 }, { writeOrigin }, 'staff-1')).rejects.toMatchObject({
        statusCode: 400,
        code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED',
        message:
          'Esta reserva ya tiene su cuenta RES-14508324, que no cambiaría sola: ya no se le pueden cambiar las personas ni el servicio. Para sumar a alguien, agenda otra reserva.',
      })
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
    })

    // hz:01434b10:D5, Codex r1 #2: «cancélala y agenda otra» también dejaría la cuenta suelta.
    it.each([{ customerId: 'cust-otra' }, { customerId: 'cust-otra', partySize: 2 }])(
      'con cuenta y otro cliente (%j): manda el aviso de la cuenta',
      async cambio => {
        conCuenta()
        await expect(updateReservation(VENUE, 'res-appt-1', cambio, { writeOrigin: 'DASHBOARD' }, 'staff-1')).rejects.toMatchObject({
          code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED',
          message:
            'Esta reserva ya tiene su cuenta RES-14508324, a nombre de su cliente: no puede cambiar de cliente. Revisa esa cuenta antes de cancelarla.',
        })
        expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      },
    )

    // Codex r1 #5: el freno del paquete manda a cancelar la reserva, y su cuenta se quedaría suelta.
    it('pagada con paquete y con cuenta: manda el aviso de la cuenta', async () => {
      conCuenta()
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: -1 } } as any)
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 2 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')).rejects.toMatchObject(
        {
          code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED',
        },
      )
    })

    // Codex r2 #2: «Cancela y crea una nueva» (varios servicios) y «cancélala y reserva de nuevo» (clase) también dejarían la cuenta suelta.
    it.each([
      ['varios servicios', { productIds: ['product-1', 'product-2'] }],
      ['una clase', { classSessionId: 'session-1' }],
    ])('de %s y con cuenta, cambiar el servicio: manda el aviso de la cuenta', async (_caso, reserva) => {
      conCuenta()
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ partySize: 1, ...reserva }))
      await expect(
        updateReservation(VENUE, 'res-appt-1', { productId: 'product-9' }, { writeOrigin: 'DASHBOARD' }, 'staff-1'),
      ).rejects.toMatchObject({ code: 'RESERVATION_HAS_ORDER_EDIT_LOCKED' })
    })

    // Codex r2 #4: unida a una cuenta que ya no se encuentra (cadena larga, borrada): tampoco nace otra, así que se niega sin número.
    it('unida a una cuenta que ya no se encuentra: se niega igual', async () => {
      prismaMock.order.findFirst.mockImplementation((async ({ where }: any) =>
        where.mergedIntoOrderId ? { mergedIntoOrderId: 'perdida' } : null) as any)
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 2 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')).rejects.toThrow(
        'Esta reserva ya tiene su cuenta, que no cambiaría sola',
      )
    })

    it('reenviar las mismas personas no consulta la cuenta', async () => {
      prismaMock.order.findFirst.mockClear()
      await updateReservation(VENUE, 'res-appt-1', { partySize: 1, specialRequests: 'Ventana' }, { writeOrigin: 'DASHBOARD' }, 'staff-1')
      expect(prismaMock.order.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })
  })

  // hz:cf6cbc51:D2 (deuda 2026-12-06, Codex r1 #6): la cita pagada con créditos de un paquete normal cobró sus lugares al
  // reservar. Cambiarle las personas desde el panel o el MCP no ajustaba el canje: de 2 a 3 quedaba el cobro de 2 (una persona
  // gratis); de 2 a 1 no devolvía nada. Como el Ilimitado: se frena con su porqué y no se escribe nada.
  describe('D2 · personas de una reserva pagada con paquete', () => {
    const texto = (creditos: string) =>
      `Esta reserva se pagó con ${creditos} de un paquete: no se le puede cambiar el número de personas. Para sumar a alguien, agenda otra reserva. Para quitar a alguien, cancélala (los créditos regresan según la política de cancelación del negocio) y vuelve a agendarla.`
    const TEXTO = texto('2 créditos')

    beforeEach(() => {
      jest.spyOn(appointmentSlotHoldService, 'lockReservationForReschedule').mockResolvedValue(lockedIdentity({ partySize: 2 }))
      prismaMock.reservation.findFirst.mockResolvedValue(makeAppt({ partySize: 2 }) as any)
      prismaMock.$queryRaw.mockResolvedValue([] as any)
      prismaMock.product.findFirst.mockResolvedValue({ id: 'product-1', type: 'APPOINTMENTS_SERVICE', eventCapacity: null } as any)
    })

    it.each([3, 1])('con 2 créditos canjeados, de 2 a %s personas → no se puede, con su porqué, y no escribe nada', async personas => {
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: -2 } } as any)
      await expect(
        updateReservation(VENUE, 'res-appt-1', { partySize: personas }, { writeOrigin: 'DASHBOARD' }, 'staff-1'),
      ).rejects.toMatchObject({ code: 'CREDIT_PACK_PARTY_SIZE_LOCKED', message: TEXTO })
      expect(prismaMock.reservation.update).not.toHaveBeenCalled()
      expect(prismaMock.creditTransaction.aggregate).toHaveBeenCalledWith({
        where: { venueId: VENUE, reservationId: 'res-appt-1', type: { in: ['REDEEM', 'REFUND'] } },
        _sum: { quantity: true },
      })
    })

    // Codex r1 #4: el aviso dice lo que de verdad se canjeó (la suma), no las personas de hoy, que pudieron ya no cuadrar.
    it.each([
      [-3, '3 créditos'],
      [-1, '1 crédito'],
    ])('con una suma de %s, el aviso dice «%s»', async (suma, creditos) => {
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: suma } } as any)
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 1 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')).rejects.toMatchObject(
        { code: 'CREDIT_PACK_PARTY_SIZE_LOCKED', message: texto(creditos) },
      )
    })

    it('el MCP recibe el mismo freno', async () => {
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: -2 } } as any)
      await expect(updateReservation(VENUE, 'res-appt-1', { partySize: 3 }, { writeOrigin: 'MCP' }, 'staff-1')).rejects.toMatchObject({
        code: 'CREDIT_PACK_PARTY_SIZE_LOCKED',
      })
    })

    // Regresiones: lo que hoy funciona sigue igual.
    it('reenviar las mismas personas (un formulario que manda todo) no es cambiarlas: ni consulta el canje', async () => {
      await updateReservation(VENUE, 'res-appt-1', { partySize: 2, specialRequests: 'Ventana' }, { writeOrigin: 'DASHBOARD' }, 'staff-1')
      expect(prismaMock.creditTransaction.aggregate).not.toHaveBeenCalled()
      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })

    it.each([
      ['sin canjes', null],
      ['con el canje ya devuelto (canje + devolución = 0)', 0],
    ])('%s, cambiar las personas sigue funcionando', async (_caso, suma) => {
      prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity: suma } } as any)
      await updateReservation(VENUE, 'res-appt-1', { partySize: 3 }, { writeOrigin: 'DASHBOARD' }, 'staff-1')
      expect(prismaMock.reservation.update).toHaveBeenCalled()
    })
  })
})

describe('countAppointmentOccupancy — reschedule self-exclusion', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
    jest.resetAllMocks()
    prismaMock.reservation.groupBy.mockResolvedValue([])
    prismaMock.slotHold.findMany.mockResolvedValue([])
  })

  it('excludes the moving reservation from the active-reservation count', async () => {
    await countAppointmentOccupancy(prismaMock, {
      venueId: 'v1',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 60_000),
      excludeReservationId: 'res-self',
    })
    expect(prismaMock.reservation.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { not: 'res-self' } }) }),
    )
  })

  it('adds no id filter when no exclusion is passed (booking path unchanged)', async () => {
    await countAppointmentOccupancy(prismaMock, {
      venueId: 'v1',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 60_000),
    })
    const where = prismaMock.reservation.groupBy.mock.calls[0][0].where
    expect(where.id).toBeUndefined()
  })

  it('counts only active appointment-service reservations, the ones that coincide and not one after the other (hz:bea1acdf:D2)', async () => {
    const hora = (hhmm: string) => new Date(`2026-07-21T${hhmm}:00.000Z`)
    prismaMock.reservation.groupBy.mockResolvedValue([
      { startsAt: hora('14:30'), endsAt: hora('15:30'), blockedEndsAt: hora('15:45'), _count: 1 },
      { startsAt: hora('15:30'), endsAt: hora('16:30'), blockedEndsAt: hora('16:30'), _count: 2 },
    ])
    const startsAt = new Date('2026-07-21T15:00:00.000Z')
    const endsAt = new Date('2026-07-21T16:00:00.000Z')

    await expect(countAppointmentOccupancy(prismaMock, { venueId: 'v1', startsAt, endsAt })).resolves.toEqual({
      reservations: 2,
      holds: 0,
    })

    expect(prismaMock.reservation.groupBy).toHaveBeenCalledWith({
      by: ['startsAt', 'endsAt', 'blockedEndsAt'],
      _count: true,
      where: {
        venueId: 'v1',
        status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
        classSessionId: null,
        product: { is: { type: 'APPOINTMENTS_SERVICE' } },
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
      },
    })
  })

  it('classifies normal and reschedule holds with one captured checkedAt', async () => {
    const checkedAt = new Date('2026-07-21T14:00:00.000Z')
    const rato = { startsAt: new Date('2026-07-21T15:00:00.000Z'), endsAt: new Date('2026-07-21T16:00:00.000Z') }
    const apartados = [
      {
        id: 'normal-live',
        expiresAt: new Date('2026-07-21T14:10:00.000Z'),
        heldForReservationId: null,
        heldForReservation: null,
      },
      {
        id: 'pending-live',
        expiresAt: new Date('2026-07-21T14:10:00.000Z'),
        heldForReservationId: 'pending',
        heldForReservation: { status: 'PENDING' },
      },
      {
        id: 'confirmed-live',
        expiresAt: new Date('2026-07-21T14:10:00.000Z'),
        heldForReservationId: 'confirmed',
        heldForReservation: { status: 'CONFIRMED' },
      },
      {
        id: 'cancelled-parent',
        expiresAt: new Date('2026-07-21T14:10:00.000Z'),
        heldForReservationId: 'cancelled',
        heldForReservation: { status: 'CANCELLED' },
      },
      {
        id: 'expired',
        expiresAt: checkedAt,
        heldForReservationId: null,
        heldForReservation: null,
      },
    ]
    prismaMock.slotHold.findMany.mockResolvedValue(apartados.map(apartado => ({ ...apartado, ...rato })))

    await expect(countAppointmentOccupancy(prismaMock, { venueId: 'v1', ...rato, checkedAt })).resolves.toEqual({
      reservations: 0,
      holds: 3,
    })
  })

  it('retains hold exclusion and requests only the parent fields needed for liveness', async () => {
    const startsAt = new Date('2026-07-21T15:00:00.000Z')
    const endsAt = new Date('2026-07-21T16:00:00.000Z')
    const checkedAt = new Date('2026-07-21T14:00:00.000Z')

    await countAppointmentOccupancy(prismaMock, {
      venueId: 'v1',
      startsAt,
      endsAt,
      checkedAt,
      excludeHoldId: 'hold-self',
    })

    expect(prismaMock.slotHold.findMany).toHaveBeenCalledWith({
      where: {
        venueId: 'v1',
        classSessionId: null,
        expiresAt: { gt: checkedAt },
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
        id: { not: 'hold-self' },
      },
      select: {
        startsAt: true,
        endsAt: true,
        expiresAt: true,
        productIds: true,
        heldForReservationId: true,
        heldForReservation: { select: { status: true, product: { select: { type: true } }, venue: { select: { type: true } } } },
        reservationCheckout: { select: { id: true } },
      },
    })
  })
})
