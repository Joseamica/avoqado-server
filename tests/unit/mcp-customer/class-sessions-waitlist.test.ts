/**
 * Read tools for two RESERVATIONS-feature capabilities that shipped without MCP coverage
 * (coverage-gap sweep, 2026-06-29): group classes and the reservation waitlist.
 *
 *   - list_class_sessions  — upcoming classes with capacity / enrolled / available
 *   - class_session_detail — the attendee roster of one session
 *   - class_attendance_report — enrolled vs arrived per class (hz:99e19f75:D4)
 *   - list_waitlist        — the live queue (waiting + notified)
 *
 * All three are reads gated by the PRO RESERVATIONS feature (same gate as every other
 * reservation tool — mirrors checkFeatureAccess('RESERVATIONS') on the dashboard route).
 */
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'
import { NotFoundError } from '../../../src/errors/AppError'

const mockGetClassSession = jest.fn()
const mockGetWaitlist = jest.fn()
const mockPlanGate = jest.fn()
const mockSessionFindMany = jest.fn()
const mockAsistencia = jest.fn()
const mockPermiso = jest.fn()

jest.mock('@/services/dashboard/classSession.dashboard.service', () => ({
  getClassSession: (...a: unknown[]) => mockGetClassSession(...(a as [])),
}))
jest.mock('@/services/dashboard/asistenciaAClases.service', () => ({
  leerAsistenciaAClases: (...a: unknown[]) => mockAsistencia(...(a as [])),
}))
jest.mock('@/services/dashboard/reservationWaitlist.service', () => ({
  getWaitlist: (...a: unknown[]) => mockGetWaitlist(...(a as [])),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  createReservation: jest.fn(),
  rescheduleAppointmentReservation: jest.fn(),
  cancelReservation: jest.fn(),
  confirmReservation: jest.fn(),
  checkInReservation: jest.fn(),
  completeReservation: jest.fn(),
  markNoShow: jest.fn(),
  updateReservation: jest.fn(),
}))
jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  getReservationSettings: jest.fn(),
  updateReservationSettings: jest.fn(),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => {
      if (v && v !== 'v1') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: ['v1'] } }
    },
    requirePermission: (...a: unknown[]) => mockPermiso(...(a as [])),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    classSession: { findMany: (...a: unknown[]) => mockSessionFindMany(...(a as [])) },
    venue: { findUniqueOrThrow: async () => ({ timezone: 'America/Mexico_City' }) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerReservationTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null) // entitled (PRO) by default
})

describe('list_class_sessions (read, PRO-gated)', () => {
  it('rejects an out-of-scope venue', async () => {
    await expect(call('list_class_sessions', { venueId: 'foreign' })).rejects.toThrow('out of scope')
  })

  it('fires the PRO gate when the venue lacks RESERVATIONS', async () => {
    mockPlanGate.mockResolvedValueOnce('Las reservaciones requieren el plan PRO')
    const out = parse(await call('list_class_sessions', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockSessionFindMany).not.toHaveBeenCalled()
  })

  it('computes enrolled / available from seat-occupying bookings', async () => {
    mockSessionFindMany.mockResolvedValueOnce([
      {
        id: 'cs1',
        startsAt: new Date('2026-07-01T18:00:00Z'),
        endsAt: new Date('2026-07-01T19:00:00Z'),
        duration: 60,
        capacity: 10,
        status: 'SCHEDULED',
        product: { name: 'Yoga' },
        assignedStaff: { firstName: 'Ana', lastName: 'Ruiz' },
        reservations: [{ partySize: 2 }, { partySize: 1 }],
      },
    ])
    const out = parse(await call('list_class_sessions', { venueId: 'v1' }))
    expect(out.count).toBe(1)
    expect(out.sessions[0]).toMatchObject({
      sessionId: 'cs1',
      className: 'Yoga',
      capacity: 10,
      enrolled: 3,
      available: 7,
      instructor: 'Ana Ruiz',
      status: 'SCHEDULED',
    })
    // upcoming-only by default → the query filters startsAt >= now
    const where = mockSessionFindMany.mock.calls[0][0].where
    expect(where.startsAt).toHaveProperty('gte')
  })

  it('includePast drops the upcoming-only time filter', async () => {
    mockSessionFindMany.mockResolvedValueOnce([])
    await call('list_class_sessions', { venueId: 'v1', includePast: true })
    expect(mockSessionFindMany.mock.calls[0][0].where.startsAt).toBeUndefined()
  })
})

describe('class_session_access (hz:99e19f75:D14)', () => {
  const persona = (extra: object) => ({ partySize: 1, status: 'CONFIRMED', guestName: null, customer: null, arrivedAt: null, ...extra })

  it('dice quién llegó y con qué entró; las completadas y las faltas también', async () => {
    mockGetClassSession.mockResolvedValueOnce({
      id: 'cs1',
      product: { name: 'Yoga' },
      startsAt: new Date('2026-07-01T18:00:00Z'),
      capacity: 10,
      status: 'SCHEDULED',
      reservations: [persona({ guestName: 'Luis', access: { kind: 'NONE' } })],
      completed: [
        persona({
          customer: { firstName: 'Mar', lastName: null },
          status: 'COMPLETED',
          arrivedAt: new Date('2026-07-01T17:55:00Z'),
          access: { kind: 'CREDIT_PACK', packName: 'Paquete 8 clases', coveredSeats: 1 },
        }),
      ],
      noShows: [persona({ guestName: 'Eva', status: 'NO_SHOW', access: { kind: 'PASS', provider: 'WELLHUB' } })],
      noShowsTotal: 1,
      completedTotal: 1,
    })
    const out = parse(await call('class_session_access', { venueId: 'v1', sessionId: 'cs1' }))
    expect(out.people).toEqual([
      { name: 'Luis', partySize: 1, status: 'CONFIRMED', arrivedAt: null, access: { kind: 'NONE' } },
      {
        name: 'Mar',
        partySize: 1,
        status: 'COMPLETED',
        arrivedAt: '2026-07-01T17:55:00.000Z',
        access: { kind: 'CREDIT_PACK', packName: 'Paquete 8 clases', coveredSeats: 1 },
      },
      { name: 'Eva', partySize: 1, status: 'NO_SHOW', arrivedAt: null, access: { kind: 'PASS', provider: 'WELLHUB' } },
    ])
  })

  it('sin el plan no lee nada, y una clase que no existe se dice; otro error no se disfraza de «no existe»', async () => {
    mockPlanGate.mockResolvedValueOnce('Necesitas Pro')
    expect(parse(await call('class_session_access', { venueId: 'v1', sessionId: 'cs1' }))).toMatchObject({ planRequired: true })
    expect(mockGetClassSession).not.toHaveBeenCalled()
    mockGetClassSession.mockRejectedValueOnce(new NotFoundError('Sesión no encontrada'))
    expect(parse(await call('class_session_access', { venueId: 'v1', sessionId: 'x' }))).toMatchObject({ found: false })
    mockGetClassSession.mockRejectedValueOnce(new Error('se cayó la base'))
    await expect(call('class_session_access', { venueId: 'v1', sessionId: 'x' })).rejects.toThrow('se cayó la base')
  })
})

describe('class_session_detail (read, PRO-gated)', () => {
  it('returns the attendee roster', async () => {
    mockGetClassSession.mockResolvedValueOnce({
      id: 'cs1',
      product: { name: 'Yoga' },
      startsAt: new Date('2026-07-01T18:00:00Z'),
      endsAt: new Date('2026-07-01T19:00:00Z'),
      duration: 60,
      capacity: 10,
      enrolled: 3,
      available: 7,
      assignedStaff: { firstName: 'Ana', lastName: 'Ruiz' },
      status: 'SCHEDULED',
      cancelRefunds: { count: 2, total: '500', noShowCount: 1 },
      reservations: [
        { confirmationCode: 'RES-AAA', status: 'CONFIRMED', partySize: 2, guestName: 'Luis', guestPhone: '555', customer: null },
        {
          confirmationCode: 'RES-BBB',
          status: 'CHECKED_IN',
          checkInMethod: 'KIOSK_CODE',
          partySize: 1,
          guestName: null,
          guestPhone: null,
          customer: { firstName: 'Mar', lastName: 'Lopez', phone: '999' },
        },
      ],
    })
    const out = parse(await call('class_session_detail', { venueId: 'v1', sessionId: 'cs1' }))
    expect(out.found).toBe(true)
    expect(out.session).toMatchObject({ sessionId: 'cs1', enrolled: 3, available: 7, instructor: 'Ana Ruiz' })
    expect(JSON.stringify(out)).not.toContain('cancelRefunds') // está certificada: no contesta nada nuevo (hz:0e9fdf20:D4)
    expect(out.attendees).toEqual([
      { name: 'Luis', phone: '555', partySize: 2, status: 'CONFIRMED', confirmationCode: 'RES-AAA', checkInMethod: null, pass: null },
      {
        name: 'Mar Lopez',
        phone: '999',
        partySize: 1,
        status: 'CHECKED_IN',
        confirmationCode: 'RES-BBB',
        checkInMethod: 'KIOSK_CODE',
        pass: null,
      },
    ])
  })

  it('dice qué asistentes vienen por un pase, el estado de su visita y si espera al estudio', async () => {
    const deadlineAt = new Date('2026-07-01T18:30:00Z')
    mockGetClassSession.mockResolvedValueOnce({
      id: 'cs1',
      product: { name: 'Yoga' },
      startsAt: new Date('2026-07-01T18:00:00Z'),
      endsAt: new Date('2026-07-01T19:00:00Z'),
      duration: 60,
      capacity: 10,
      enrolled: 2,
      available: 8,
      assignedStaff: null,
      status: 'SCHEDULED',
      reservations: [
        {
          confirmationCode: 'RES-PAS',
          status: 'CONFIRMED',
          partySize: 1,
          guestName: 'Ana',
          guestPhone: null,
          customer: null,
          aggregatorBooking: { id: 'b1', provider: 'TOTALPASS' },
          passVisit: { id: 'v1', status: 'PENDING', deadlineAt, awaitingVenue: true },
        },
        {
          confirmationCode: 'RES-OWN',
          status: 'CONFIRMED',
          partySize: 1,
          guestName: 'Luis',
          guestPhone: null,
          customer: null,
          aggregatorBooking: null,
          passVisit: null,
        },
      ],
    })
    const out = parse(await call('class_session_detail', { venueId: 'v1', sessionId: 'cs1' }))
    expect(out.attendees[0].pass).toEqual({ provider: 'TOTALPASS', visitStatus: 'PENDING', awaitingVenueUntil: deadlineAt.toISOString() })
    expect(out.attendees[1].pass).toBeNull()
  })

  it('returns found:false when the session is not in this venue', async () => {
    mockGetClassSession.mockRejectedValueOnce(new Error('Sesión no encontrada'))
    const out = parse(await call('class_session_detail', { venueId: 'v1', sessionId: 'nope' }))
    expect(out.found).toBe(false)
  })
})

describe('class_attendance_report (read, PRO-gated)', () => {
  const resumen = { clases: 1, canceladas: 0, cupo: 10, inscritos: 6, llegaron: 3, noLlegaron: 1, sinMarcar: 2 }
  const lectura = {
    from: new Date('2026-12-01T10:00:00Z'),
    to: new Date('2026-12-08T09:59:59.999Z'),
    conClases: true,
    clases: [{ id: 'yoga', name: 'Yoga' }],
    instructores: [],
    resumen,
    rows: [{ id: 'cs1', empieza: new Date('2026-12-02T15:00:00Z'), clase: 'Yoga', instructor: null, cancelada: false, llegaron: 3 }],
    pagination: { page: 1, pageSize: 50, total: 1, totalPages: 1 },
  }

  it('dice la misma lectura que el DASHBOARD, con horas del negocio y día de negocio', async () => {
    mockAsistencia.mockResolvedValueOnce(lectura)
    const out = parse(await call('class_attendance_report', { venueId: 'v1', from: '2026-12-01', to: '2026-12-07', staffId: 'luz' }))
    expect(mockAsistencia).toHaveBeenCalledWith('v1', { from: '2026-12-01', to: '2026-12-07', staffId: 'luz', diaDeNegocio: true })
    expect(mockPermiso).toHaveBeenCalledWith('reports:read', 'v1')
    expect(out).toMatchObject({
      ok: true,
      periodo: { from: '2026-12-01 04:00', to: '2026-12-08 03:59' },
      resumen,
      rows: [{ id: 'cs1', empieza: '2026-12-02 09:00', llegaron: 3 }],
      pagination: { total: 1 },
    })
  })

  it('sin el plan no lee nada, y sin clases lo dice', async () => {
    mockPlanGate.mockResolvedValueOnce('Las reservaciones requieren el plan PRO')
    expect(parse(await call('class_attendance_report', { venueId: 'v1' })).planRequired).toBe(true)
    expect(mockAsistencia).not.toHaveBeenCalled()
    mockAsistencia.mockResolvedValueOnce({ ...lectura, conClases: false })
    expect(parse(await call('class_attendance_report', { venueId: 'v1' })).mensaje).toContain('todavía no ha tenido clases')
  })
})

describe('list_waitlist (read, PRO-gated)', () => {
  it('returns the queue in position order with resolved names', async () => {
    mockGetWaitlist.mockResolvedValueOnce([
      {
        position: 1,
        customer: { firstName: 'Mar', lastName: 'Lopez', phone: '999' },
        guestName: null,
        guestPhone: null,
        partySize: 2,
        desiredStartAt: new Date('2026-07-01T20:00:00Z'),
        status: 'WAITING',
        promotedReservation: null,
      },
      {
        position: 2,
        customer: null,
        guestName: 'Pedro',
        guestPhone: '777',
        partySize: 4,
        desiredStartAt: new Date('2026-07-01T21:00:00Z'),
        status: 'NOTIFIED',
        promotedReservation: { confirmationCode: 'RES-CCC' },
      },
    ])
    const out = parse(await call('list_waitlist', { venueId: 'v1' }))
    expect(out.count).toBe(2)
    expect(out.waitlist[0]).toMatchObject({ position: 1, name: 'Mar Lopez', phone: '999', status: 'WAITING' })
    expect(out.waitlist[1]).toMatchObject({ position: 2, name: 'Pedro', phone: '777', promotedReservation: 'RES-CCC' })
    // default (no status) → the service is asked for the live queue (undefined status)
    expect(mockGetWaitlist).toHaveBeenCalledWith('v1', undefined)
  })

  it('forwards a specific status filter, mapped to the enum', async () => {
    mockGetWaitlist.mockResolvedValueOnce([])
    await call('list_waitlist', { venueId: 'v1', status: 'promoted' })
    expect(mockGetWaitlist).toHaveBeenCalledWith('v1', 'PROMOTED')
  })

  it('fires the PRO gate when the venue lacks RESERVATIONS', async () => {
    mockPlanGate.mockResolvedValueOnce('Las reservaciones requieren el plan PRO')
    const out = parse(await call('list_waitlist', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockGetWaitlist).not.toHaveBeenCalled()
  })
})
