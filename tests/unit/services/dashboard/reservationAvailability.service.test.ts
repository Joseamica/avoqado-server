import { getAvailableSlots, checkConflicts } from '@/services/dashboard/reservationAvailability.service'
import * as assignmentService from '@/services/dashboard/appointmentStaffAssignment.service'
import { formatInTimeZone } from 'date-fns-tz'
import { prismaMock, primeReservationStaffMocks } from '@tests/__helpers__/setup'

// ---- Helpers ----

const VENUE_ID = 'venue-123'

// getAvailableSlots now filters out slots before `now` (commit eed319e6), so a
// hardcoded calendar date silently rots into the past and zeroes out every slot
// (see memory: test-hardcoded-dates-timebomb). Anchor the suite to a future day
// computed at run time, and keep every mock reservation/block on that same day.
const TEST_DAY = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
const TEST_DATE = TEST_DAY.toISOString().slice(0, 10) // YYYY-MM-DD (UTC)

/** A UTC Date at HH:MM on TEST_DATE — keeps mock reservations/blocks on the test day. */
const at = (hour: number, minute = 0) => new Date(`${TEST_DATE}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`)

const createMockTable = (overrides: Record<string, any> = {}) => ({
  id: 'table-1',
  number: '1',
  capacity: 4,
  ...overrides,
})

const createMockStaff = (overrides: Record<string, any> = {}) => ({
  id: 'staff-1',
  firstName: 'Ana',
  lastName: 'Garcia',
  ...overrides,
})

const createMockReservation = (overrides: Record<string, any> = {}) => ({
  id: 'res-existing',
  startsAt: at(12),
  endsAt: at(13),
  tableId: 'table-1',
  assignedStaffId: null,
  productId: null,
  partySize: 2,
  status: 'CONFIRMED',
  ...overrides,
})

const defaultModuleConfig = {
  scheduling: {
    slotIntervalMin: 60, // 1-hour intervals for simpler test math
    defaultDurationMin: 60,
    onlineCapacityPercent: 100,
    pacingMaxPerSlot: null,
  },
  operatingHours: {
    monday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
    tuesday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
    wednesday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
    thursday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
    friday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
    saturday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
    sunday: { enabled: true, ranges: [{ open: '08:00', close: '22:00' }] },
  },
}

const getSlots = (options: any = {}, config: any = defaultModuleConfig) => getAvailableSlots(VENUE_ID, TEST_DATE, options, config, 'UTC')

const staffAwareConfig = (pacingMaxPerSlot: number | null = null) => ({
  ...defaultModuleConfig,
  scheduling: {
    ...defaultModuleConfig.scheduling,
    capacityMode: 'per_staff' as const,
    pacingMaxPerSlot,
  },
  publicBooking: { showStaffPicker: false },
})

function primeStaffAwareAvailability(
  overrides: {
    products?: Array<{ id: string; duration: number | null; durationMinutes: number | null; bufferAfterMin?: number | null }>
    existingReservations?: any[]
    staffConflicts?: any[]
    classConflicts?: any[]
    activeHolds?: any[]
    staffHolds?: any[]
    externalBlocks?: any[]
    candidates?: any[]
    mappings?: any[]
  } = {},
) {
  const products = overrides.products ?? [{ id: 'product-1', duration: 60, durationMinutes: null }]
  const candidates = overrides.candidates ?? [
    {
      id: 'sv-a',
      staffId: 'staff-a',
      startDate: new Date('2024-01-01T00:00:00.000Z'),
      venue: { organizationId: 'org-1', timezone: 'UTC' },
      staff: { id: 'staff-a', firstName: 'Ana', lastName: 'Alfa' },
    },
  ]
  const memberships = candidates.map(candidate => ({ staffId: candidate.staffId, venueId: VENUE_ID }))
  const mappings =
    overrides.mappings ?? candidates.flatMap(candidate => products.map(product => ({ productId: product.id, staffVenueId: candidate.id })))

  prismaMock.product.findMany.mockResolvedValue(products)
  prismaMock.product.findFirst.mockResolvedValue({ eventCapacity: null, type: 'APPOINTMENTS_SERVICE' })
  prismaMock.reservation.findMany
    .mockResolvedValueOnce(overrides.existingReservations ?? [])
    .mockResolvedValueOnce(overrides.staffConflicts ?? [])
  prismaMock.table.findMany.mockResolvedValue([])
  prismaMock.staff.findMany.mockResolvedValue(candidates.map(candidate => candidate.staff))
  prismaMock.staffVenue.findMany.mockResolvedValueOnce(candidates).mockResolvedValueOnce(memberships)
  prismaMock.productStaff.findMany.mockResolvedValue(mappings)
  prismaMock.staffSchedule.findMany.mockResolvedValue([])
  prismaMock.staffScheduleException.findMany.mockResolvedValue([])
  prismaMock.classSession.findMany.mockResolvedValue(overrides.classConflicts ?? [])
  prismaMock.slotHold.findMany.mockResolvedValueOnce(overrides.activeHolds ?? []).mockResolvedValueOnce(overrides.staffHolds ?? [])
  prismaMock.externalBusyBlock.findMany.mockResolvedValue(overrides.externalBlocks ?? [])
  prismaMock.reservation.groupBy.mockResolvedValue([])
}

// staff-1 trabaja en la sucursal y no tiene clases ni apartados. Sin agenda por personal, quién está libre también lee estas tablas
// (hz:dfe25992:D38).
function primeSinOcupaciones() {
  prismaMock.staffVenue.findMany.mockResolvedValue([
    { staffId: 'staff-1', venueId: VENUE_ID, active: true, staff: { active: true } },
  ] as any)
  prismaMock.classSession.findMany.mockResolvedValue([])
  prismaMock.slotHold.findMany.mockResolvedValue([])
}

describe('Reservation Availability Service', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    primeReservationStaffMocks()
    // Default: no external busy blocks. Tests opt in by overriding.
    prismaMock.externalBusyBlock.findMany.mockResolvedValue([])
    primeSinOcupaciones()
    // Default: el catálogo no resuelve ningún servicio de cita, así que la
    // duración canónica no aplica y manda la que pidió el caller. Los tests de
    // citas lo sobrescriben con sus productos.
    prismaMock.product.findMany.mockResolvedValue([])
  })

  // `resetAllMocks` deja los `spyOn` puestos y sin implementación: la siguiente prueba correría sin la función real.
  afterEach(() => jest.restoreAllMocks())

  // ==========================================
  // getAvailableSlots
  // ==========================================

  describe('getAvailableSlots', () => {
    it('should generate slots within operating hours (8:00-22:00 UTC)', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])

      const result = await getSlots()

      // With 60min interval + 60min duration, slots from 8:00 to 21:00 = 14 slots
      expect(result.length).toBe(14)

      // First slot starts at 8:00
      expect(result[0].startsAt.getUTCHours()).toBe(8)
      expect(result[0].endsAt.getUTCHours()).toBe(9)

      // Last slot starts at 21:00, ends at 22:00
      expect(result[result.length - 1].startsAt.getUTCHours()).toBe(21)
      expect(result[result.length - 1].endsAt.getUTCHours()).toBe(22)
      expect(result.every(slot => !('available' in slot) && !('reason' in slot))).toBe(true)
    })

    it('should exclude slots where all tables are booked', async () => {
      const tables = [createMockTable({ id: 'table-1', capacity: 4 })]

      // Reservation occupying 12:00-13:00
      const existingRes = [createMockReservation({ tableId: 'table-1' })]

      prismaMock.reservation.findMany.mockResolvedValue(existingRes)
      prismaMock.table.findMany.mockResolvedValue(tables)
      prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])

      const result = await getSlots({ partySize: 2 })

      // The 12:00 slot should be excluded (only table is booked)
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeUndefined()

      // Other slots should still be available
      const elevenAm = result.find(s => s.startsAt.getUTCHours() === 11)
      expect(elevenAm).toBeDefined()
    })

    it('blocks an earlier slot when its own post-service buffer reaches a later reservation', async () => {
      prismaMock.product.findMany.mockResolvedValue([{ id: 'product-1', duration: 60, durationMinutes: null, bufferAfterMin: 30 }] as any)
      prismaMock.product.findFirst.mockResolvedValue({ eventCapacity: null, type: 'APPOINTMENTS_SERVICE' } as any)
      prismaMock.reservation.findMany.mockResolvedValue([
        createMockReservation({
          startsAt: at(13, 15),
          endsAt: at(14, 15),
          blockedEndsAt: at(14, 15),
          tableId: null,
          productId: 'product-1',
          product: { type: 'APPOINTMENTS_SERVICE' },
        }),
      ])
      prismaMock.table.findMany.mockResolvedValue([])
      prismaMock.staff.findMany.mockResolvedValue([])
      prismaMock.slotHold.findMany.mockResolvedValue([])

      const result = await getSlots({ productId: 'product-1' })

      expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeUndefined()
      expect(result.find(slot => slot.startsAt.getUTCHours() === 11)).toBeDefined()
    })

    it('should include slots with available tables even when others are booked', async () => {
      const tables = [createMockTable({ id: 'table-1', capacity: 4 }), createMockTable({ id: 'table-2', number: '2', capacity: 6 })]

      // Only table-1 is booked at 12:00
      const existingRes = [createMockReservation({ tableId: 'table-1' })]

      prismaMock.reservation.findMany.mockResolvedValue(existingRes)
      prismaMock.table.findMany.mockResolvedValue(tables)
      prismaMock.staff.findMany.mockResolvedValue([])

      const result = await getSlots({ partySize: 2 })

      // 12:00 slot should still exist because table-2 is available
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeDefined()
      expect(noon!.availableTables).toHaveLength(1)
      expect(noon!.availableTables[0].id).toBe('table-2')
    })

    it('should respect pacing limits (pacingMaxPerSlot)', async () => {
      const config = {
        scheduling: {
          ...defaultModuleConfig.scheduling,
          pacingMaxPerSlot: 2,
        },
      }

      // 2 reservations already at 12:00
      const existingRes = [
        createMockReservation({ id: 'res-1', tableId: 'table-1' }),
        createMockReservation({ id: 'res-2', tableId: 'table-2' }),
      ]

      prismaMock.reservation.findMany.mockResolvedValue(existingRes)
      prismaMock.table.findMany.mockResolvedValue([
        createMockTable({ id: 'table-1' }),
        createMockTable({ id: 'table-2' }),
        createMockTable({ id: 'table-3', number: '3' }),
      ])
      prismaMock.staff.findMany.mockResolvedValue([])

      const result = await getSlots({}, config)

      // 12:00 slot should be excluded due to pacing limit (2 already at slot)
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeUndefined()
    })

    it('should check specific table availability when tableId provided', async () => {
      // Table-1 is booked at 12:00
      const existingRes = [createMockReservation({ tableId: 'table-1' })]

      prismaMock.reservation.findMany.mockResolvedValue(existingRes)
      prismaMock.table.findMany.mockResolvedValue([createMockTable({ id: 'table-1' }), createMockTable({ id: 'table-2', number: '2' })])
      prismaMock.staff.findMany.mockResolvedValue([])

      const result = await getSlots({ tableId: 'table-1' })

      // 12:00 slot for table-1 should be excluded
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeUndefined()
    })

    it('should check specific staff availability when staffId provided', async () => {
      // Staff-1 has a reservation at 14:00
      const existingRes = [
        createMockReservation({
          startsAt: at(14),
          endsAt: at(15),
          assignedStaffId: 'staff-1',
          tableId: null,
        }),
      ]

      prismaMock.reservation.findMany.mockResolvedValue(existingRes)
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([createMockStaff({ id: 'staff-1' })])

      const result = await getSlots({ staffId: 'staff-1' })

      // 14:00 slot for staff-1 should be excluded
      const twoPm = result.find(s => s.startsAt.getUTCHours() === 14)
      expect(twoPm).toBeUndefined()
    })

    describe('hz:dfe25992:D38: ocupado en otra sucursal a las 12', () => {
      const conDosPersonas = () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff({ id: 'staff-1' }), createMockStaff({ id: 'staff-2' })])
        return jest
          .spyOn(assignmentService, 'findLegacyStaffAvailabilityForDayWindows')
          .mockImplementation(async (_db, args) =>
            args.windows.map(window => new Set(args.staffIds.filter(id => id !== 'staff-1' || window.startsAt.getUTCHours() !== 12))),
          )
      }
      const alas = (slots: Awaited<ReturnType<typeof getSlots>>, hour: number) => slots.find(slot => slot.startsAt.getUTCHours() === hour)

      it('sin elegir persona, la hora sale y sólo se quita a quien está ocupado', async () => {
        const quienEstaLibre = conDosPersonas()
        const result = await getSlots()

        expect(alas(result, 12)!.availableStaff.map(member => member.id)).toEqual(['staff-2'])
        expect(alas(result, 11)!.availableStaff.map(member => member.id)).toEqual(['staff-1', 'staff-2'])
        expect(quienEstaLibre).toHaveBeenCalledTimes(1)
        expect(quienEstaLibre.mock.calls[0][1].staffIds).toEqual(['staff-1', 'staff-2'])
      })

      it('con esa persona elegida, la hora no sale; con la otra, sí', async () => {
        conDosPersonas()
        expect(alas(await getSlots({ staffId: 'staff-1' }), 12)).toBeUndefined()
        expect(alas(await getSlots({ staffId: 'staff-1' }), 11)).toBeDefined()
        expect(alas(await getSlots({ staffId: 'staff-2' }), 12)).toBeDefined()
      })
    })

    it('should respect product capacity and onlineCapacityPercent', async () => {
      // Product with capacity 10, online at 50% = effective 5
      // 5 reservations × partySize 2 = 10 occupied >> 5 effective capacity
      prismaMock.reservation.findMany.mockResolvedValue(
        Array.from({ length: 5 }, (_, i) =>
          createMockReservation({
            id: `res-${i}`,
            productId: 'prod-1',
            tableId: null,
          }),
        ),
      )
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([])
      prismaMock.product.findFirst.mockResolvedValue({ id: 'prod-1', eventCapacity: 10 })

      const config = {
        scheduling: {
          ...defaultModuleConfig.scheduling,
          onlineCapacityPercent: 50,
        },
      }

      const result = await getSlots({ productId: 'prod-1' }, config)

      // 12:00 slot: 10 occupied (5×2), capacity 5 (50% of 10) -> should be excluded
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeUndefined()
    })

    it('should sum partySize (not count reservations) for product capacity', async () => {
      // 20 bikes class: 3 reservations with partySize 1 = 3 occupied, 17 remaining
      prismaMock.reservation.findMany.mockResolvedValue(
        Array.from({ length: 3 }, (_, i) =>
          createMockReservation({
            id: `res-${i}`,
            productId: 'prod-bikes',
            tableId: null,
            partySize: 1,
          }),
        ),
      )
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([])
      prismaMock.product.findFirst.mockResolvedValue({ id: 'prod-bikes', eventCapacity: 20 })

      const result = await getSlots({ productId: 'prod-bikes', partySize: 4 })

      // 3 occupied + 4 requested = 7 ≤ 20 → slot should be available
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeDefined()
    })

    it('should reject when requested partySize exceeds remaining product capacity', async () => {
      // 20 bikes class: 18 occupied (9 reservations × partySize 2), requesting 4 more
      prismaMock.reservation.findMany.mockResolvedValue(
        Array.from({ length: 9 }, (_, i) =>
          createMockReservation({
            id: `res-${i}`,
            productId: 'prod-bikes',
            tableId: null,
            partySize: 2,
          }),
        ),
      )
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([])
      prismaMock.product.findFirst.mockResolvedValue({ id: 'prod-bikes', eventCapacity: 20 })

      const result = await getSlots({ productId: 'prod-bikes', partySize: 4 })

      // 18 occupied + 4 requested = 22 > 20 → slot excluded
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeUndefined()
    })

    it('should allow when requested partySize fits remaining product capacity', async () => {
      // 20 bikes class: 18 occupied, requesting 2 more
      prismaMock.reservation.findMany.mockResolvedValue(
        Array.from({ length: 9 }, (_, i) =>
          createMockReservation({
            id: `res-${i}`,
            productId: 'prod-bikes',
            tableId: null,
            partySize: 2,
          }),
        ),
      )
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([])
      prismaMock.product.findFirst.mockResolvedValue({ id: 'prod-bikes', eventCapacity: 20 })

      const result = await getSlots({ productId: 'prod-bikes', partySize: 2 })

      // 18 occupied + 2 requested = 20 ≤ 20 → slot available
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeDefined()
    })

    it('should return empty when no tables match party size', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.table.findMany.mockResolvedValue([createMockTable({ capacity: 2 })]) // Only 2-seat table
      prismaMock.staff.findMany.mockResolvedValue([])

      const result = await getSlots({ partySize: 6 })

      // No tables can seat 6 people
      expect(result).toHaveLength(0)
    })

    it('should filter booked tables even when no partySize or tableId is provided (Bug 4)', async () => {
      const tables = [createMockTable({ id: 'table-1', capacity: 4 }), createMockTable({ id: 'table-2', number: '2', capacity: 4 })]

      // table-1 is booked at 12:00
      const existingRes = [createMockReservation({ tableId: 'table-1' })]

      prismaMock.reservation.findMany.mockResolvedValue(existingRes)
      prismaMock.table.findMany.mockResolvedValue(tables)
      prismaMock.staff.findMany.mockResolvedValue([])

      // No partySize, no tableId
      const result = await getSlots()

      // 12:00 slot should exist but only show table-2 as available (table-1 is booked)
      const noon = result.find(s => s.startsAt.getUTCHours() === 12)
      expect(noon).toBeDefined()
      expect(noon!.availableTables).toHaveLength(1)
      expect(noon!.availableTables[0].id).toBe('table-2')
    })

    describe('D110 · el aviso mínimo es de las reservas en línea, no del personal', () => {
      const conAviso = { ...defaultModuleConfig, scheduling: { ...defaultModuleConfig.scheduling, minNoticeMin: 120 } }
      beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
        jest.setSystemTime(new Date(`${TEST_DATE}T08:30:00.000Z`))
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([])
      })
      afterEach(() => jest.useRealTimers())

      it('en línea: a las 08:30 con 2 h de aviso, el primer horario es 11:00', async () => {
        const result = await getSlots({}, conAviso)
        expect(result[0].startsAt.toISOString()).toBe(`${TEST_DATE}T11:00:00.000Z`)
      })

      it('el personal (panel): el primer horario es 09:00, sólo se esconde lo que ya pasó', async () => {
        const result = await getSlots({ ignoreMinNotice: true }, conAviso)
        expect(result[0].startsAt.toISOString()).toBe(`${TEST_DATE}T09:00:00.000Z`)
      })

      it('«Crear cita» del panel: con `includePast`, la hora que ya empezó sale con las mesas libres de ese momento', async () => {
        jest.setSystemTime(new Date(`${TEST_DATE}T11:02:00.000Z`))
        const once = `${TEST_DATE}T11:00:00.000Z`
        const horas = (slots: { startsAt: Date }[]) => slots.map(slot => slot.startsAt.toISOString())
        expect(horas(await getSlots({ ignoreMinNotice: true }, conAviso))).not.toContain(once)

        const result = await getSlots({ ignoreMinNotice: true, includePast: true }, conAviso)
        expect(result[0].startsAt.toISOString()).toBe(`${TEST_DATE}T08:00:00.000Z`)
        expect(result.find(slot => slot.startsAt.toISOString() === once)?.availableTables).toHaveLength(1)
      })
    })

    it('con los turnos del día guardados al revés (primero la tarde), sigue viendo las citas que ya hay', async () => {
      const ranges = [
        { open: '16:00', close: '20:00' },
        { open: '09:00', close: '13:00' },
      ]
      const operatingHours = Object.fromEntries(
        Object.keys(defaultModuleConfig.operatingHours).map(dia => [dia, { enabled: true, ranges }]),
      )
      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([])

      const result = await getSlots({}, { ...defaultModuleConfig, operatingHours })

      expect(result[0].startsAt.toISOString()).toBe(`${TEST_DATE}T09:00:00.000Z`)
      const { where } = prismaMock.reservation.findMany.mock.calls[0][0] as any
      expect(where.blockedEndsAt.gt.toISOString()).toBe(`${TEST_DATE}T09:00:00.000Z`)
      expect(where.startsAt.lt.toISOString()).toBe(`${TEST_DATE}T20:00:00.000Z`)
    })

    describe('hz:dfe25992:D33 · un bar que cierra a las 2 de la mañana', () => {
      const TZ = 'America/Mexico_City'
      const VIERNES = '2027-01-15'
      const SABADO = '2027-01-16'
      const cerrado = { enabled: false, ranges: [] }
      const bar = (dias: Record<string, unknown> = {}) => ({
        scheduling: { ...defaultModuleConfig.scheduling, slotIntervalMin: 60 },
        operatingHours: {
          monday: cerrado,
          tuesday: cerrado,
          wednesday: cerrado,
          thursday: cerrado,
          friday: { enabled: true, ranges: [{ open: '21:00', close: '02:00' }] },
          saturday: cerrado,
          sunday: cerrado,
          ...dias,
        },
      })
      const horas = async (dia: string, options: any = {}, config: any = bar()) =>
        (await getAvailableSlots(VENUE_ID, dia, options, config, TZ)).map(slot => formatInTimeZone(slot.startsAt, TZ, "yyyy-MM-dd'T'HH:mm"))

      beforeEach(() => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
        jest.setSystemTime(new Date('2027-01-10T18:00:00.000Z'))
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([])
      })
      afterEach(() => jest.useRealTimers())

      it('sin pedir nada (POS, panel, página vieja): cada hora sale en su fecha verdadera', async () => {
        expect(await horas(VIERNES)).toEqual(['2027-01-15T21:00', '2027-01-15T22:00', '2027-01-15T23:00'])
        expect(await horas(SABADO)).toEqual(['2027-01-16T00:00', '2027-01-16T01:00'])
      })

      it('la página nueva (`serviceDay`): el viernes trae su noche completa y el sábado cerrado no trae nada', async () => {
        expect(await horas(VIERNES, { serviceDay: true })).toEqual([
          '2027-01-15T21:00',
          '2027-01-15T22:00',
          '2027-01-15T23:00',
          '2027-01-16T00:00',
          '2027-01-16T01:00',
        ])
        expect(await horas(SABADO, { serviceDay: true })).toEqual([])
      })

      it('`serviceDay` a las 00:10 del sábado: «hoy» todavía ofrece lo que queda de la noche del viernes', async () => {
        jest.setSystemTime(new Date('2027-01-16T06:10:00.000Z'))
        expect(await horas(SABADO, { serviceDay: true })).toEqual(['2027-01-16T01:00'])
      })

      it('una cita larga no se pasa de las 2:00', async () => {
        expect(await horas(SABADO, { fixedDurationMin: 90 })).toEqual(['2027-01-16T00:00'])
      })

      it('busca las reservas de toda la noche, también después de la medianoche', async () => {
        await horas(VIERNES, { serviceDay: true })
        const { where } = prismaMock.reservation.findMany.mock.calls[0][0] as any
        expect(where.blockedEndsAt.gt.toISOString()).toBe('2027-01-16T03:00:00.000Z')
        expect(where.startsAt.lt.toISOString()).toBe('2027-01-16T08:00:00.000Z')
      })

      it('🔴 con máximo 5 días de anticipación, la noche del último día no ofrece las horas que el alta rechazaría', async () => {
        // «Ahora» es domingo 10 a las 12:00; el viernes 15 a mediodía es el tope.
        const base = bar({ friday: { enabled: true, ranges: [{ open: '11:00', close: '14:00' }] } })
        const config = { ...base, scheduling: { ...base.scheduling, maxAdvanceDays: 5 } }
        expect(await horas(VIERNES, {}, config)).toEqual(['2027-01-15T11:00', '2027-01-15T12:00'])
        expect(await horas(VIERNES, { ignoreMinNotice: true }, config)).toHaveLength(3)
      })

      it('al atrasarse el reloj en la frontera, la 1:30 que pasa dos veces sale una sola vez', async () => {
        jest.setSystemTime(new Date('2027-11-01T18:00:00.000Z'))
        const config = bar({ saturday: { enabled: true, ranges: [{ open: '23:30', close: '03:00' }] } })
        const slots = await getAvailableSlots(VENUE_ID, '2027-11-06', { serviceDay: true } as any, config, 'America/Tijuana')
        expect(slots.map(slot => formatInTimeZone(slot.startsAt, 'America/Tijuana', 'HH:mm'))).toEqual(['23:30', '00:30', '01:30'])
      })

      it('🔴 y si la primera 1:30 ya está ocupada, se ofrece la segunda, que está libre', async () => {
        jest.setSystemTime(new Date('2027-11-01T18:00:00.000Z'))
        const config = bar({ sunday: { enabled: true, ranges: [{ open: '00:30', close: '03:00' }] } })
        prismaMock.reservation.findMany.mockResolvedValue([
          createMockReservation({
            startsAt: new Date('2027-11-07T08:30:00.000Z'),
            endsAt: new Date('2027-11-07T09:30:00.000Z'),
            blockedEndsAt: new Date('2027-11-07T09:30:00.000Z'),
          }),
        ])
        const slots = await getAvailableSlots(VENUE_ID, '2027-11-07', { partySize: 2 }, config as any, 'America/Tijuana')
        expect(slots.map(slot => slot.startsAt.toISOString())).toEqual(['2027-11-07T07:30:00.000Z', '2027-11-07T09:30:00.000Z'])
      })

      it.each(['2027-13-01', '2027-02-29', '2027-04-31'])('%s no existe: «fecha inválida», no un error del servidor', async fecha => {
        await expect(horas(fecha)).rejects.toThrow('Fecha de disponibilidad inválida')
      })

      it('el 29 de febrero de un año bisiesto sí existe', async () => {
        const config = bar({ tuesday: { enabled: true, ranges: [{ open: '09:00', close: '10:00' }] } })
        config.scheduling = { ...config.scheduling, maxAdvanceDays: 0 } as any
        expect(await horas('2028-02-29', {}, config)).toEqual(['2028-02-29T09:00'])
      })

      it('la última hora del día que cierra a la medianoche', async () => {
        const config = bar({ friday: { enabled: true, ranges: [{ open: '21:00', close: '00:00' }] } })
        expect(await horas(VIERNES, {}, config)).toEqual(['2027-01-15T21:00', '2027-01-15T22:00', '2027-01-15T23:00'])
        expect(await horas(SABADO, {}, config)).toEqual([])
      })

      it('regresión: sin madrugada, pedir con o sin `serviceDay` da lo mismo', async () => {
        const config = bar({ friday: { enabled: true, ranges: [{ open: '09:00', close: '12:00' }] } })
        const esperado = ['2027-01-15T09:00', '2027-01-15T10:00', '2027-01-15T11:00']
        expect(await horas(VIERNES, {}, config)).toEqual(esperado)
        expect(await horas(VIERNES, { serviceDay: true }, config)).toEqual(esperado)
      })
    })

    it('should use custom slot interval from module config', async () => {
      const config = {
        scheduling: {
          slotIntervalMin: 30, // 30-minute intervals
          defaultDurationMin: 60,
          onlineCapacityPercent: 100,
          pacingMaxPerSlot: null,
        },
        operatingHours: defaultModuleConfig.operatingHours,
      }

      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([])

      const result = await getSlots({}, config)

      // With 30min interval + 60min duration: 8:00 to 21:30 = 28 slots
      // (Last possible start: 21:00 because 21:30 + 60min = 22:30 > 22:00)
      expect(result.length).toBe(27)
    })

    describe('legacy reschedule staff eligibility', () => {
      it('filters aligned slots through organization-wide legacy conflicts', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff({ id: 'staff-1' })])
        const organizationWindows = jest
          .spyOn(assignmentService, 'findLegacyStaffAvailabilityForDayWindows')
          .mockImplementation(async (_db, args) =>
            args.windows.map(window => new Set(window.startsAt.getUTCHours() === 12 ? [] : args.staffIds)),
          )

        const result = await getSlots({
          staffId: 'staff-1',
          fixedDurationMin: 60,
          excludeReservationId: 'reservation-self',
        })

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeUndefined()
        expect(result.find(slot => slot.startsAt.getUTCHours() === 11)).toBeDefined()
        expect(organizationWindows).toHaveBeenCalledWith(
          prismaMock,
          expect.objectContaining({
            venueId: VENUE_ID,
            staffIds: ['staff-1'],
            excludeReservationId: 'reservation-self',
          }),
        )
      })

      it('returns no slots when the current staff venue membership is inactive', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([])
        // Prisma excludes this staff member because the existing relation filter
        // requires an active StaffVenue membership.
        prismaMock.staff.findMany.mockResolvedValue([])

        const result = await getSlots({ staffId: 'staff-1', fixedDurationMin: 60 })

        expect(result).toEqual([])
        expect(prismaMock.staff.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              venues: { some: { venueId: VENUE_ID, active: true } },
            }),
          }),
        )
      })

      it('returns no slots when the current staff account is inactive', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([])
        // Simulate Prisma query semantics: without Staff.active=true the legacy
        // query returns the inactive account; with the guard it returns none.
        prismaMock.staff.findMany.mockImplementation(({ where }: any) =>
          Promise.resolve(where?.active === true ? [] : [createMockStaff({ id: 'staff-1' })]),
        )

        const result = await getSlots({ staffId: 'staff-1', fixedDurationMin: 60 })

        expect(result).toEqual([])
        expect(prismaMock.staff.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              id: 'staff-1',
              active: true,
              venues: { some: { venueId: VENUE_ID, active: true } },
            }),
          }),
        )
      })
    })

    // ============================================================
    // ExternalBusyBlock integration (Phase 1 — Task 27)
    // ============================================================

    describe('external busy blocks (Google Calendar)', () => {
      it('excludes slots covered by a venue-master ExternalBusyBlock', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
        prismaMock.externalBusyBlock.findMany.mockResolvedValue([
          {
            startsAt: at(12),
            endsAt: at(13),
            staffId: null,
            venueId: VENUE_ID,
          },
        ])

        const result = await getSlots()

        // The 12:00 slot should be excluded — venue-master block is in force
        const noon = result.find(s => s.startsAt.getUTCHours() === 12)
        expect(noon).toBeUndefined()
        // Adjacent and non-overlapping slots are still available
        const eleven = result.find(s => s.startsAt.getUTCHours() === 11)
        expect(eleven).toBeDefined()
        const onePm = result.find(s => s.startsAt.getUTCHours() === 13)
        expect(onePm).toBeDefined()
      })

      it('excludes slots when a staff-personal block applies and staffId is requested', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff({ id: 'staff-1' })])
        prismaMock.externalBusyBlock.findMany.mockResolvedValue([
          {
            startsAt: at(14),
            endsAt: at(15),
            staffId: 'staff-1',
            venueId: null,
          },
        ])

        const result = await getSlots({ staffId: 'staff-1' })

        // 14:00 slot blocked by the staff-personal external event
        const twoPm = result.find(s => s.startsAt.getUTCHours() === 14)
        expect(twoPm).toBeUndefined()
        expect(result.find(s => s.startsAt.getUTCHours() === 13)).toBeDefined() // y sólo ésa
      })

      it('sin persona elegida, lo que esconde la hora es sólo el calendario del negocio (el de cada quien sólo la quita de la lista)', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
        prismaMock.externalBusyBlock.findMany.mockResolvedValue([])

        await getSlots()

        const findArg = prismaMock.externalBusyBlock.findMany.mock.calls[0][0]
        // OR should only contain the venue clause when staffId is not provided
        expect(findArg.where.OR).toHaveLength(1)
        expect(findArg.where.OR[0].venueId).toBe(VENUE_ID)
      })

      it('queries staff-personal blocks when staffId is requested', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff({ id: 'staff-1' })])
        prismaMock.externalBusyBlock.findMany.mockResolvedValue([])

        await getSlots({ staffId: 'staff-1' })

        const findArg = prismaMock.externalBusyBlock.findMany.mock.calls[0][0]
        expect(findArg.where.OR).toHaveLength(2)
        expect(findArg.where.OR[0].venueId).toBe(VENUE_ID)
        expect(findArg.where.OR[1].staffId).toBe('staff-1')
      })

      it('REGRESSION: empty externalBusyBlock list does not affect normal availability', async () => {
        prismaMock.reservation.findMany.mockResolvedValue([])
        prismaMock.table.findMany.mockResolvedValue([createMockTable()])
        prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
        prismaMock.externalBusyBlock.findMany.mockResolvedValue([])

        const result = await getSlots()

        expect(result.length).toBe(14) // unchanged from the baseline
      })
    })

    describe('staff-aware availability', () => {
      it.each([undefined, 'base' as const])(
        'floors an advisory five-minute duration to a canonical sixty-minute service (windowSemantics=%s)',
        async windowSemantics => {
          primeStaffAwareAvailability()

          const result = await getSlots(
            { duration: 5, productId: 'product-1', productIds: ['product-1'], windowSemantics },
            staffAwareConfig(),
          )

          expect(result).toHaveLength(14)
          expect(result[0].endsAt.getTime() - result[0].startsAt.getTime()).toBe(60 * 60_000)
        },
      )

      it('sums canonical multi-service duration before applying the advisory floor', async () => {
        primeStaffAwareAvailability({
          products: [
            { id: 'product-1', duration: 30, durationMinutes: null },
            { id: 'product-2', duration: 45, durationMinutes: null },
          ],
        })

        const result = await getSlots({ duration: 5, productId: 'product-1', productIds: ['product-1', 'product-2'] }, staffAwareConfig())

        expect(result[0].endsAt.getTime() - result[0].startsAt.getTime()).toBe(75 * 60_000)
      })

      it('rejects a canonical duration above 1440 minutes', async () => {
        primeStaffAwareAvailability({ products: [{ id: 'product-1', duration: 1441, durationMinutes: null }] })

        await expect(getSlots({ productId: 'product-1', productIds: ['product-1'] }, staffAwareConfig())).rejects.toMatchObject({
          statusCode: 400,
        })
      })

      it.each([30, 120])(
        'uses fixedDurationMin=%i without catalog recanonicalization when the stored duration differs in either direction',
        async fixedDurationMin => {
          primeStaffAwareAvailability()
          const result = await getSlots({ productId: 'product-1', productIds: ['product-1'], fixedDurationMin }, staffAwareConfig())
          expect(result[0].endsAt.getTime() - result[0].startsAt.getTime()).toBe(fixedDurationMin * 60_000)
          expect(prismaMock.product.findMany).toHaveBeenCalledTimes(1)
          expect(prismaMock.product.findMany).toHaveBeenCalledWith({
            where: { id: { in: ['product-1'] }, venueId: VENUE_ID, type: 'APPOINTMENTS_SERVICE' },
            select: { bufferAfterMin: true },
          })
        },
      )

      it('validates the internal fixedDurationMin 1..1440 range', async () => {
        primeStaffAwareAvailability()
        await expect(
          getSlots({ productId: 'product-1', productIds: ['product-1'], fixedDurationMin: 1441 }, staffAwareConfig()),
        ).rejects.toMatchObject({ statusCode: 400 })
      })

      it('returns FULL only when pacing is the sole failed gate and includeFull is opted in', async () => {
        const appointment = createMockReservation({
          assignedStaffId: null,
          productId: 'product-1',
          product: { type: 'APPOINTMENTS_SERVICE' },
          tableId: null,
        })
        primeStaffAwareAvailability({ existingReservations: [appointment] })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'], includeFull: true }, staffAwareConfig(1))

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toMatchObject({ available: false, reason: 'FULL' })
        expect(result.find(slot => slot.startsAt.getUTCHours() === 11)).not.toHaveProperty('available')
      })

      it('hz:dfe25992:D33 · la 1:30 que pasa dos veces, con la primera llena y la segunda libre: el panel ve una, la libre', async () => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
        jest.setSystemTime(new Date('2027-11-01T18:00:00.000Z'))
        try {
          const llena = createMockReservation({
            startsAt: new Date('2027-11-07T08:30:00.000Z'),
            endsAt: new Date('2027-11-07T09:30:00.000Z'),
            productId: 'product-1',
            product: { type: 'APPOINTMENTS_SERVICE' },
            tableId: null,
          })
          primeStaffAwareAvailability({
            existingReservations: [llena],
            candidates: [
              {
                id: 'sv-a',
                staffId: 'staff-a',
                startDate: new Date('2024-01-01T00:00:00.000Z'),
                venue: { organizationId: 'org-1', timezone: 'America/Tijuana' },
                staff: { id: 'staff-a', firstName: 'Ana', lastName: 'Alfa' },
              },
            ],
          })
          const domingo = { enabled: true, ranges: [{ open: '01:30', close: '03:30' }] }
          const config = { ...staffAwareConfig(1), operatingHours: { ...defaultModuleConfig.operatingHours, sunday: domingo } }
          const slots = await getAvailableSlots(
            VENUE_ID,
            '2027-11-07',
            { productId: 'product-1', productIds: ['product-1'], includeFull: true },
            config as any,
            'America/Tijuana',
          )
          expect(slots.map(s => [s.startsAt.toISOString(), s.available ?? true])).toEqual([
            ['2027-11-07T09:30:00.000Z', true],
            ['2027-11-07T10:30:00.000Z', true],
          ])
        } finally {
          jest.useRealTimers()
        }
      })

      it('omits a pacing-full slot without includeFull', async () => {
        const appointment = createMockReservation({
          assignedStaffId: null,
          productId: 'product-1',
          product: { type: 'APPOINTMENTS_SERVICE' },
          tableId: null,
        })
        primeStaffAwareAvailability({ existingReservations: [appointment] })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'] }, staffAwareConfig(1))

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeUndefined()
      })

      it('omits rather than mislabels FULL when the requested staff also has a hard conflict', async () => {
        const conflict = {
          assignedStaffId: 'staff-a',
          startsAt: at(12),
          endsAt: at(13),
        }
        primeStaffAwareAvailability({
          existingReservations: [
            createMockReservation({
              assignedStaffId: 'staff-a',
              productId: 'product-1',
              product: { type: 'APPOINTMENTS_SERVICE' },
              tableId: null,
            }),
          ],
          staffConflicts: [conflict],
        })

        const result = await getSlots(
          { productId: 'product-1', productIds: ['product-1'], staffId: 'staff-a', includeFull: true },
          staffAwareConfig(1),
        )

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeUndefined()
      })

      it('removes a requested staff slot when its own buffer reaches a later appointment', async () => {
        primeStaffAwareAvailability({
          products: [{ id: 'product-1', duration: 60, durationMinutes: null, bufferAfterMin: 30 }],
          staffConflicts: [
            {
              assignedStaffId: 'staff-a',
              startsAt: at(13, 15),
              endsAt: at(14, 15),
              blockedEndsAt: at(14, 15),
            },
          ],
        })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'], staffId: 'staff-a' }, staffAwareConfig(null))

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeUndefined()
      })

      it('omits rather than mislabels FULL when a requested table does not exist', async () => {
        primeStaffAwareAvailability({
          existingReservations: [
            createMockReservation({
              assignedStaffId: null,
              productId: 'product-1',
              product: { type: 'APPOINTMENTS_SERVICE' },
              tableId: null,
            }),
          ],
        })

        const result = await getSlots(
          { productId: 'product-1', productIds: ['product-1'], tableId: 'missing-table', includeFull: true },
          staffAwareConfig(1),
        )

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeUndefined()
      })

      it('treats null staff-aware pacing as unlimited', async () => {
        primeStaffAwareAvailability({
          existingReservations: [
            createMockReservation({
              assignedStaffId: null,
              productId: 'product-1',
              product: { type: 'APPOINTMENTS_SERVICE' },
              tableId: null,
            }),
          ],
        })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'] }, staffAwareConfig(null))

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeDefined()
      })

      it('does not let table or event reservations consume appointment pacing', async () => {
        primeStaffAwareAvailability({
          existingReservations: [
            createMockReservation({ productId: null, product: null, tableId: 'table-1' }),
            createMockReservation({ id: 'event', productId: 'event-1', product: { type: 'EVENT' }, tableId: null }),
          ],
        })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'] }, staffAwareConfig(1))

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)).toBeDefined()
      })

      it('ignores Product.eventCapacity for appointment availability', async () => {
        primeStaffAwareAvailability()
        prismaMock.product.findFirst.mockResolvedValue({ eventCapacity: 1, type: 'APPOINTMENTS_SERVICE' })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'], partySize: 2 }, staffAwareConfig())

        expect(result.length).toBeGreaterThan(0)
      })

      // hz:bea1acdf:D2 (28-dic): antes contaba 2 en los dos casos, a propósito (spec 2026-07-20-seleccion-profesionista-horarios-design, §13).
      it.each([
        ['one after the other count as one', 45, undefined],
        ['at the same time count as two', 10, 'FULL'],
      ])('two staggered appointments %s against a limit of two', async (_caso, minutoDeLaSegunda, reason) => {
        const deCita = { productId: 'product-1', product: { type: 'APPOINTMENTS_SERVICE' }, tableId: null }
        primeStaffAwareAvailability({
          existingReservations: [
            createMockReservation({ id: 'early', startsAt: at(11, 30), endsAt: at(12, 15), ...deCita }),
            createMockReservation({ id: 'late', startsAt: at(12, minutoDeLaSegunda), endsAt: at(13, 30), ...deCita }),
          ],
        })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'], includeFull: true }, staffAwareConfig(2))

        const slot = result.find(slot => slot.startsAt.getUTCHours() === 12)
        expect(slot).toBeDefined()
        expect(slot?.reason).toBe(reason)
      })

      it('keeps an automatic slot when another eligible candidate remains free', async () => {
        const candidates = [
          {
            id: 'sv-a',
            staffId: 'staff-a',
            startDate: new Date('2024-01-01T00:00:00.000Z'),
            venue: { organizationId: 'org-1', timezone: 'UTC' },
            staff: { id: 'staff-a', firstName: 'Ana', lastName: 'Alfa' },
          },
          {
            id: 'sv-b',
            staffId: 'staff-b',
            startDate: new Date('2024-01-01T00:00:00.000Z'),
            venue: { organizationId: 'org-1', timezone: 'UTC' },
            staff: { id: 'staff-b', firstName: 'Beto', lastName: 'Bravo' },
          },
        ]
        primeStaffAwareAvailability({
          candidates,
          staffConflicts: [{ assignedStaffId: 'staff-a', startsAt: at(12), endsAt: at(13) }],
        })

        const result = await getSlots({ productId: 'product-1', productIds: ['product-1'] }, staffAwareConfig())

        expect(result.find(slot => slot.startsAt.getUTCHours() === 12)?.availableStaff).toEqual([
          { id: 'staff-b', firstName: 'Beto', lastName: 'Bravo' },
        ])
      })
    })
  })

  // ==========================================
  // checkConflicts
  // ==========================================

  describe('checkConflicts', () => {
    it('should return no conflicts when none exist', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])

      const result = await checkConflicts(VENUE_ID, new Date('2026-03-01T14:00:00Z'), new Date('2026-03-01T15:00:00Z'), {})

      expect(result.hasConflict).toBe(false)
      expect(result.conflicts).toHaveLength(0)
    })

    it('should detect overlapping reservations', async () => {
      const conflicting = {
        id: 'res-conflict',
        confirmationCode: 'RES-CONF',
        startsAt: new Date('2026-03-01T14:30:00Z'),
        endsAt: new Date('2026-03-01T15:30:00Z'),
        status: 'CONFIRMED',
      }

      prismaMock.reservation.findMany.mockResolvedValue([conflicting])

      const result = await checkConflicts(VENUE_ID, new Date('2026-03-01T14:00:00Z'), new Date('2026-03-01T15:00:00Z'), {})

      expect(result.hasConflict).toBe(true)
      expect(result.conflicts).toHaveLength(1)
      expect(result.conflicts[0].id).toBe('res-conflict')
    })

    it('should filter by tableId when provided', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])

      await checkConflicts(VENUE_ID, new Date('2026-03-01T14:00:00Z'), new Date('2026-03-01T15:00:00Z'), { tableId: 'table-1' })

      expect(prismaMock.reservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tableId: 'table-1',
          }),
        }),
      )
    })

    it('should filter by staffId when provided', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])

      await checkConflicts(VENUE_ID, new Date('2026-03-01T14:00:00Z'), new Date('2026-03-01T15:00:00Z'), { staffId: 'staff-1' })

      expect(prismaMock.reservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            assignedStaffId: 'staff-1',
          }),
        }),
      )
    })

    it('should exclude a specific reservation when checking for reschedule', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])

      await checkConflicts(VENUE_ID, new Date('2026-03-01T14:00:00Z'), new Date('2026-03-01T15:00:00Z'), {
        excludeReservationId: 'res-1',
      })

      expect(prismaMock.reservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { not: 'res-1' },
          }),
        }),
      )
    })
  })

  // ==========================================
  // REGRESSION TESTS
  // ==========================================

  describe('Regression', () => {
    it('should only consider active statuses for conflicts (not CANCELLED/COMPLETED/NO_SHOW)', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])

      await checkConflicts(VENUE_ID, new Date('2026-03-01T14:00:00Z'), new Date('2026-03-01T15:00:00Z'), {})

      expect(prismaMock.reservation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
          }),
        }),
      )
    })
  })

  // ==========================================
  // Ventana canónica en el camino legacy (Amaena, 2026-08-05)
  // ==========================================

  describe('getAvailableSlots — la duración la manda el catálogo, no el cliente', () => {
    // El widget suma las duraciones en el navegador. Cuando un servicio no
    // tiene duración le suma cero, así que pedía disponibilidad de 35 min para
    // una cita que dura 2 h 5 min: ofrecía las 12:45 aunque a la 1:30 ya
    // hubiera otra cosa, y el siguiente cliente acababa encimado.
    type LegacyServiceRow = { id: string; duration: number | null; durationMinutes: number | null; type: string }

    const twoServices: LegacyServiceRow[] = [
      { id: 'manicure-pedicure-spa-gel', duration: 90, durationMinutes: null, type: 'APPOINTMENTS_SERVICE' },
      { id: 'retiro-geles-duros', duration: 35, durationMinutes: null, type: 'APPOINTMENTS_SERVICE' },
    ]

    const primeLegacyAppointment = (products: LegacyServiceRow[] = twoServices) => {
      prismaMock.product.findMany.mockResolvedValue(products as any)
      prismaMock.product.findFirst.mockResolvedValue({ eventCapacity: null, type: 'APPOINTMENTS_SERVICE' } as any)
      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.table.findMany.mockResolvedValue([])
      prismaMock.staff.findMany.mockResolvedValue([])
      prismaMock.classSession.findMany.mockResolvedValue([])
      prismaMock.slotHold.findMany.mockResolvedValue([])
      prismaMock.reservation.groupBy.mockResolvedValue([] as any)
    }

    const bookedIds = twoServices.map(s => s.id)

    it('genera la rejilla con los 125 min reales, no con los 35 que pidió el cliente', async () => {
      primeLegacyAppointment()

      const result = await getSlots({ duration: 35, productIds: bookedIds })

      // 08:00–22:00 con paso de 60 min: con 125 min el último inicio que cabe
      // es 19:00 (12 slots). Con los 35 min del cliente serían 14 — y las dos
      // últimas citas no cabrían en el horario del negocio.
      expect(result.length).toBe(12)
      expect(Math.max(...result.map(s => s.startsAt.getUTCHours()))).toBe(19)
    })

    it('descarta un horario donde el evento del Google Calendar del negocio cae DENTRO de la cita completa', async () => {
      primeLegacyAppointment()
      // Su propio evento de las 14:00: queda fuera de una ventana de 35 min
      // (12:00–12:35) pero DENTRO de la real (12:00–14:05).
      prismaMock.externalBusyBlock.findMany.mockResolvedValue([
        { startsAt: at(14), endsAt: at(15), staffId: null, venueId: VENUE_ID },
      ] as any)

      const result = await getSlots({ duration: 35, productIds: bookedIds })

      expect(result.find(s => s.startsAt.getUTCHours() === 12)).toBeUndefined()
    })

    it('rellena con el default del venue el servicio sin duración en vez de contarlo como cero', async () => {
      primeLegacyAppointment([
        { id: 'manicure-pedicure-spa-gel', duration: null, durationMinutes: null, type: 'APPOINTMENTS_SERVICE' },
        { id: 'retiro-geles-duros', duration: 35, durationMinutes: null, type: 'APPOINTMENTS_SERVICE' },
      ])

      const result = await getSlots({ duration: 35, productIds: bookedIds })

      // 60 (default) + 35 = 95 min → último inicio 20:00 = 13 slots.
      expect(result.length).toBe(13)
    })

    // ── REGRESIÓN ──────────────────────────────────────────────────────────
    it('respeta una duración pedida MÁS LARGA que el catálogo', async () => {
      primeLegacyAppointment([{ id: 'manicure-pedicure-spa-gel', duration: 60, durationMinutes: null, type: 'APPOINTMENTS_SERVICE' }])

      const result = await getSlots({ duration: 180, productIds: ['manicure-pedicure-spa-gel'] })

      expect(result.length).toBe(12) // 08:00–19:00 con 180 min
    })

    it('no cambia nada cuando no se piden servicios de cita (reserva de mesa)', async () => {
      prismaMock.reservation.findMany.mockResolvedValue([])
      prismaMock.table.findMany.mockResolvedValue([createMockTable()])
      prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
      prismaMock.product.findMany.mockResolvedValue([])

      const result = await getSlots({ duration: 60 })

      expect(result.length).toBe(14)
    })
  })
})

describe('Reservation Availability · fichas de barra (isTabSlot)', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    primeReservationStaffMocks()
    primeSinOcupaciones()
    prismaMock.externalBusyBlock.findMany.mockResolvedValue([])
    prismaMock.product.findMany.mockResolvedValue([])
  })

  it('la disponibilidad no ofrece fichas: la lista de mesas las deja fuera', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([])
    prismaMock.table.findMany.mockResolvedValue([createMockTable()])
    prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
    await getSlots()
    expect(prismaMock.table.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ isTabSlot: false }) }),
    )
  })

  // r5 #7: en el modo anterior (sin staff-aware) la consulta por id con una lista vacía seguía ofreciendo horarios; guardar con
  // esa ficha da 400. Pedir una ficha por id ⇒ ningún horario.
  it('pedir una ficha por id ⇒ ningún horario', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([])
    prismaMock.table.findMany.mockResolvedValue([createMockTable()])
    prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
    prismaMock.table.findFirst.mockResolvedValue({ id: 'ficha-1' })
    expect(await getSlots({ tableId: 'ficha-1', duration: 60 })).toEqual([])
    expect(prismaMock.table.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'ficha-1', venueId: VENUE_ID, isTabSlot: true }) }),
    )
  })

  it('regresión: pedir una mesa normal por id ⇒ sus horarios como siempre', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([])
    prismaMock.table.findMany.mockResolvedValue([createMockTable()])
    prismaMock.staff.findMany.mockResolvedValue([createMockStaff()])
    prismaMock.table.findFirst.mockResolvedValue(null)
    expect((await getSlots({ tableId: 'table-1', duration: 60 })).length).toBe(14)
  })
})
