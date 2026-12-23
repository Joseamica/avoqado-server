/**
 * hz:e81bf885:D4 — `reservations` y `reservation_detail` no revisaban el plan: un negocio sin RESERVATIONS recibía 403 en
 * la API y en `reservation_settings`, pero estas dos le devolvían sus reservaciones. Ahora responden como sus vecinas.
 */
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'

const mockGate = jest.fn()
const mockEntitled = jest.fn()
const mockFindMany = jest.fn()
const mockFindFirst = jest.fn()

const mockTexto = jest.fn()
jest.mock('@/mcp/planGate', () => ({
  planGateMessage: (...a: unknown[]) => mockGate(...(a as [])),
  textoDePlanRequerido: async (code: string, capability: string, venueId?: unknown) => {
    mockTexto(code, capability, venueId)
    return `${capability} no está incluido en el plan actual (requiere ${code}).`
  },
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venuesWithFeatureAccess: (...a: unknown[]) => mockEntitled(...(a as [])),
}))
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  hasPermission: () => true,
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  createReservation: jest.fn(),
  rescheduleAppointmentReservation: jest.fn(),
  cancelReservation: jest.fn(),
  confirmReservation: jest.fn(),
  checkInReservation: jest.fn(),
  completeReservation: jest.fn(),
  markNoShow: jest.fn(),
}))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn() }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: {
      findMany: (...a: unknown[]) => mockFindMany(...(a as [])),
      findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])),
    },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['pro', 'free'],
  perVenueAccess: new Map([
    ['pro', {}],
    ['free', {}],
  ]),
} as unknown as McpScope
const call = async (tool: string, args: Record<string, unknown>) => JSON.parse((await handlers.get(tool)!(args, {})).content[0].text)
const NO_PLAN = 'Las reservaciones no está incluido en el plan actual (requiere RESERVATIONS).'
const ROW = { id: 'r1', confirmationCode: 'ABC', status: 'CONFIRMED', startsAt: '2026-12-10T20:00:00.000Z', partySize: 2 }

beforeAll(() => {
  registerReservationTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockGate.mockImplementation(async (venueId: string) => (venueId === 'free' ? NO_PLAN : null))
  mockEntitled.mockImplementation(async (ids: string[]) => new Set(ids.filter(id => id !== 'free')))
  mockFindMany.mockResolvedValue([ROW])
})

describe('reservations — candado del plan', () => {
  it('un negocio sin RESERVATIONS recibe planRequired y no se lee nada', async () => {
    const out = await call('reservations', { venueId: 'free', includePast: false, limit: 15 })
    expect(out).toEqual({ ok: false, planRequired: true, error: NO_PLAN })
    expect(mockGate).toHaveBeenCalledWith('free', 'RESERVATIONS', 'Las reservaciones')
    expect(mockFindMany).not.toHaveBeenCalled()
  })

  it('un negocio con RESERVATIONS recibe la lista como hoy', async () => {
    const out = await call('reservations', { venueId: 'pro', includePast: false, limit: 15 })
    expect(out).toEqual({ count: 1, upcoming: true, reservations: [ROW] })
    expect(mockFindMany.mock.calls[0][0].where.venueId).toEqual({ in: ['pro'] })
  })

  it('todas las sucursales: sólo lee las que traen RESERVATIONS y dice cuántas dejó fuera', async () => {
    const out = await call('reservations', { includePast: false, limit: 15 })
    expect(mockEntitled).toHaveBeenCalledWith(['pro', 'free'], 'RESERVATIONS')
    expect(mockFindMany.mock.calls[0][0].where.venueId).toEqual({ in: ['pro'] })
    expect(out).toEqual({ count: 1, upcoming: true, reservations: [ROW], excludedByPlan: 1 })
  })

  it('todas las sucursales sin RESERVATIONS: planRequired y no se lee nada', async () => {
    mockEntitled.mockResolvedValue(new Set())
    const out = await call('reservations', { includePast: false, limit: 15 })
    expect(out).toEqual({ ok: false, planRequired: true, error: NO_PLAN })
    expect(mockFindMany).not.toHaveBeenCalled()
    // Ola r6 (H): el texto lleva las sucursales que leyó (con una sola, es su negocio).
    expect(mockTexto).toHaveBeenCalledWith('RESERVATIONS', 'Las reservaciones', ['pro', 'free'])
  })
})

describe('reservation_detail — candado del plan', () => {
  it('un negocio sin RESERVATIONS recibe planRequired y no se lee nada', async () => {
    const out = await call('reservation_detail', { venueId: 'free', confirmationCode: 'ABC' })
    expect(out).toEqual({ ok: false, planRequired: true, error: NO_PLAN })
    expect(mockFindFirst).not.toHaveBeenCalled()
  })

  it('un negocio con RESERVATIONS sigue leyendo la reservación', async () => {
    mockFindFirst.mockResolvedValueOnce(null)
    const out = await call('reservation_detail', { venueId: 'pro', confirmationCode: 'NOPE' })
    expect(out.found).toBe(false)
    expect(mockFindFirst).toHaveBeenCalled()
  })
})
