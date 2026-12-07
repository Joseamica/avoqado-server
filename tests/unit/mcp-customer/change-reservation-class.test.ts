import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'

// hz:ea4f509b:D2: change_reservation_class = el «Cambiar a otra clase» del panel, en dos pasos (vista previa y confirmación).
const mockChange = jest.fn()
const mockFindFirst = jest.fn()
const mockClassFindFirst = jest.fn()
const mockAudit = jest.fn()

jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  rescheduleClassReservation: (...a: unknown[]) => mockChange(...a),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
    classSession: { findFirst: (...a: unknown[]) => mockClassFindFirst(...a) },
  },
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...a) }))
jest.mock('@/mcp/confirmation', () => ({
  CONFIRMATION_TTL: 600,
  issueConfirmation: (_s: unknown, tool: string, args: unknown) => `${tool}:${JSON.stringify(args)}`,
  validConfirmation: (token: unknown, _s: unknown, tool: string, args: unknown) => token === `${tool}:${JSON.stringify(args)}`,
}))

const handlers = new Map<string, (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const llamar = async (args: Record<string, unknown>) =>
  JSON.parse((await handlers.get('change_reservation_class')!({ venueId: 'v1', confirmationCode: 'RES-1', ...args }, {})).content[0].text)

beforeAll(() => {
  const srv = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) }
  registerReservationTools(srv as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockFindFirst.mockResolvedValue({
    id: 'r1',
    venueId: 'v1',
    classSessionId: 'old',
    startsAt: new Date('2026-12-10T15:00:00Z'),
    spotIds: ['0-0'],
  })
  mockClassFindFirst.mockResolvedValue({ startsAt: new Date('2026-12-10T19:00:00Z'), product: { name: 'Reformer' } })
  mockChange.mockResolvedValue({
    id: 'r2',
    confirmationCode: 'RES-2',
    classSessionId: 'new',
    startsAt: new Date('2026-12-10T19:00:00Z'),
    endsAt: new Date('2026-12-10T20:00:00Z'),
    status: 'CONFIRMED',
    partySize: 1,
    spotIds: ['1-1'],
  })
})

describe('change_reservation_class', () => {
  it('sin confirmationToken no escribe nada y devuelve la vista previa con su token', async () => {
    const r = await llamar({ classSessionId: 'new', spotIds: ['1-1'] })
    expect(r).toMatchObject({ ok: false, requiresConfirmation: true, preview: { className: 'Reformer', spotIds: ['1-1'] } })
    expect(r.confirmationToken).toBeTruthy()
    expect(mockChange).not.toHaveBeenCalled()
  })

  it('con el token de la vista previa cambia la reserva a nombre de quien conectó y lo audita', async () => {
    const vista = await llamar({ classSessionId: 'new', spotIds: ['1-1'] })
    const r = await llamar({ classSessionId: 'new', spotIds: ['1-1'], confirmationToken: vista.confirmationToken })
    expect(mockChange).toHaveBeenCalledWith({
      venueId: 'v1',
      reservationId: 'r1',
      newClassSessionId: 'new',
      newSpotIds: ['1-1'],
      rescheduledBy: 's1',
      audiencia: 'PERSONAL',
    })
    expect(r).toMatchObject({
      ok: true,
      previousConfirmationCode: 'RES-1',
      reservation: { confirmationCode: 'RES-2', classSessionId: 'new' },
    })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'RESERVATION_RESCHEDULED', entityId: 'r2' }))
  })

  it('un token de OTRA clase no sirve', async () => {
    const vista = await llamar({ classSessionId: 'new' })
    const r = await llamar({ classSessionId: 'otra', confirmationToken: vista.confirmationToken })
    expect(r).toMatchObject({ ok: false, code: 'CLASS_CHANGE_CONFIRMATION_INVALID' })
    expect(mockChange).not.toHaveBeenCalled()
  })

  it('una cita no se cambia aquí', async () => {
    mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: null, startsAt: new Date(), spotIds: [] })
    const r = await llamar({ classSessionId: 'new' })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/reschedule_reservation/)
  })

  it('el error del servicio llega con su código (sin cupo, nada cambió)', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    mockChange.mockRejectedValue(
      new ConflictError('No hay cupo en la nueva clase. Disponibles: 0, necesitas: 1', 'CLASS_FULL', { available: 0 }),
    )
    const vista = await llamar({ classSessionId: 'new' })
    const r = await llamar({ classSessionId: 'new', confirmationToken: vista.confirmationToken })
    expect(r).toMatchObject({ ok: false, code: 'CLASS_FULL', details: { available: 0 } })
  })
})
