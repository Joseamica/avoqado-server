import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'

// Isolate the dispatch logic of set_reservation_status. Scope/permission enforcement
// is covered by guard.test.ts, so we stub the guard; we mock the reservation services,
// prisma, and the audit writer to assert the status → service mapping + audit.
const mockConfirm = jest.fn(async () => ({ id: 'r1', status: 'CONFIRMED' }))
const mockCheckIn = jest.fn(async () => ({ id: 'r1', status: 'CHECKED_IN' }))
const mockComplete = jest.fn(async () => ({ id: 'r1', status: 'COMPLETED' }))
const mockNoShow = jest.fn(async () => ({ id: 'r1', status: 'NO_SHOW' }))
const mockReschedule = jest.fn(async () => ({ id: 'r1', status: 'CONFIRMED' }))
const mockCancel = jest.fn(async () => ({ id: 'r1', status: 'CANCELLED' }))
const mockFindFirst = jest.fn(async () => ({ id: 'r1', venueId: 'v1', status: 'PENDING' }))
const mockLogAction = jest.fn()

jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  rescheduleAppointmentReservation: (...a: unknown[]) => mockReschedule(...(a as [])),
  cancelReservation: (...a: unknown[]) => mockCancel(...(a as [])),
  clasesAlCancelar: async () => [],
  confirmReservation: (...a: unknown[]) => mockConfirm(...(a as [])),
  completeReservation: (...a: unknown[]) => mockComplete(...(a as [])),
  markNoShow: (...a: unknown[]) => mockNoShow(...(a as [])),
}))
// Fase 0.C: el check-in vive en su propio módulo (comando puro + wrapper que abre la orden).
jest.mock('@/services/reservation/checkIn.service', () => ({
  checkInReservationAndOpenOrder: (...a: unknown[]) => mockCheckIn(...(a as [])),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])) },
    venue: { findUnique: jest.fn(async () => ({ timezone: 'UTC' })) },
  },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => mockLogAction(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))

const handlers = new Map<string, (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (status: string) => handlers.get('set_reservation_status')!({ venueId: 'v1', confirmationCode: 'RES-1', status }, {})
const reschedule = (extra = {}) =>
  handlers.get('reschedule_reservation')!(
    { venueId: 'v1', confirmationCode: 'RES-1', newStartsAt: '2026-08-21T15:00:00.000Z', ...extra },
    {},
  )

beforeAll(() => {
  const srv = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) }
  registerReservationTools(srv as never, scope)
})
beforeEach(() => jest.clearAllMocks())

describe('set_reservation_status dispatch', () => {
  it('reschedule_reservation declares MCP origin', async () => {
    await reschedule()
    expect(mockReschedule).toHaveBeenCalledWith({
      venueId: 'v1',
      reservationId: 'r1',
      newStartsAt: new Date('2026-08-21T15:00:00.000Z'),
      rescheduledBy: 's1',
      writeOrigin: 'MCP',
    })
  })
  // hz:4088e050:D3
  it('reschedule_reservation pasa la duración que pidió la persona', async () => {
    await reschedule({ newDurationMinutes: 90 })
    expect(mockReschedule).toHaveBeenCalledWith(expect.objectContaining({ newDurationMin: 90 }))
  })
  // hz:00e03653:D9: quien pide el cambio es la persona de la conexión; con 'SYSTEM' la Bitácora la borraba.
  it('cancel_reservation firma la persona de la conexión', async () => {
    mockFindFirst.mockResolvedValueOnce({
      ...{ id: 'r1', venueId: 'v1', status: 'PENDING', startsAt: new Date('2099-01-01T18:00:00Z'), partySize: 1 },
      venue: { timezone: 'America/Mexico_City' },
    } as never)
    await handlers.get('cancel_reservation')!({ venueId: 'v1', confirmationCode: 'RES-1', reason: 'Lo pidió', confirm: true }, {})
    expect(mockCancel).toHaveBeenCalledWith('v1', 'r1', 's1', 'Lo pidió', {
      deposit: undefined,
      clasesVistas: 0,
      decididaEn: expect.any(Date),
      startsAtVisto: new Date('2099-01-01T18:00:00Z'),
    })
  })
  it("'confirmed' → confirmReservation(venueId, id, staff de la conexión)", async () => {
    await call('confirmed')
    expect(mockConfirm).toHaveBeenCalledWith('v1', 'r1', 's1')
    expect(mockCheckIn).not.toHaveBeenCalled()
  })
  it("'checked_in' → checkInReservationAndOpenOrder con actor HUMAN = staff de la conexión y source=MCP (Fase 0.C)", async () => {
    await call('checked_in')
    expect(mockCheckIn).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationId: 'r1',
        venueId: 'v1',
        actor: { type: 'HUMAN', staffId: 's1' },
        source: 'MCP',
        now: expect.any(Date),
      }),
    )
  })
  it("'completed' → completeReservation con el staff de la conexión", async () => {
    await call('completed')
    expect(mockComplete).toHaveBeenCalledWith('v1', 'r1', 's1')
  })
  it("'no_show' → markNoShow con el staff de la conexión (manual), no 'SYSTEM'", async () => {
    await call('no_show')
    expect(mockNoShow).toHaveBeenCalledWith('v1', 'r1', 's1', { deposit: undefined })
    expect(mockNoShow).not.toHaveBeenCalledWith('v1', 'r1', 'SYSTEM')
  })
  it('no_show de quien reclamó el pago a su banco: se marca y lo dice (hz:0e9fdf20:D5)', async () => {
    mockNoShow.mockResolvedValueOnce({ id: 'r1', status: 'NO_SHOW', depositStatus: 'DISPUTED', refundStatus: null } as never)
    const r = JSON.parse((await call('no_show')).content[0].text)
    expect(r).toMatchObject({ ok: true, message: 'Quedó como «No se presentó». El cliente reclamó este pago a su banco.' })
  })
  it('audits RESERVATION_<STATUS> with from/to + source=customer-mcp, attributed to the staff', async () => {
    await call('no_show')
    expect(mockLogAction).toHaveBeenCalledTimes(1)
    expect(mockLogAction.mock.calls[0][0]).toMatchObject({
      action: 'RESERVATION_NO_SHOW',
      entity: 'Reservation',
      entityId: 'r1',
      staffId: 's1',
      venueId: 'v1',
      data: { confirmationCode: 'RES-1', from: 'PENDING', to: 'no_show', source: 'customer-mcp' },
    })
  })
  it('returns ok:false (and calls no service) when the reservation is not found', async () => {
    mockFindFirst.mockResolvedValueOnce(null as never)
    const res = await call('confirmed')
    expect(JSON.parse(res.content[0].text).ok).toBe(false)
    expect(mockConfirm).not.toHaveBeenCalled()
    expect(mockLogAction).not.toHaveBeenCalled()
  })
})
