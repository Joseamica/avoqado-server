/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4), S8: el MCP dice que la llegada con paquete sella y que deshacerla quita el sello,
 * en el modo libre y en el certificado (sólo `undo_check_in`: su efecto cambió). La vista previa de `undo_no_show` no cambia
 * (la cubre `reservation-undo-no-show.test.ts`). El deshacer en sí está probado contra Postgres; aquí, su cableado en la tool.
 */
import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import { registerLoyaltyTools } from '../../../src/mcp/tools/loyalty'
import { DIRECTORY_DESCRIPTIONS } from '../../../src/mcp/directory/descriptions'
import { ConflictError } from '../../../src/errors/AppError'
import type { McpScope } from '../../../src/mcp/scope'

const mockFindFirst = jest.fn()
const mockTransaction = jest.fn()
const mockUndoConSello = jest.fn()
const mockAudit = jest.fn()
const TX = { tx: true }

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])), findMany: jest.fn() },
    $transaction: (...a: unknown[]) => mockTransaction(...(a as [])),
  },
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null), textoDePlanRequerido: jest.fn() }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: (...a: unknown[]) => mockAudit(...(a as [])) }))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: () => ({ venueId: { in: ['v1'] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/services/reservation/checkIn.service', () => ({
  ...jest.requireActual('@/services/reservation/checkIn.service'),
  undoCheckInConSello: (...a: unknown[]) => mockUndoConSello(...(a as [])),
}))

const LLEGADA_SELLA =
  "An arrival (check-in) to a class or appointment whose place was paid with one of the venue's packages also earns one stamp when that class or service is on these lists, within the same daily stamp limit."
const DESHACER_QUITA =
  'If the check-in earned a stamp-card stamp, that stamp is removed with the same rule as a refund. Refused while a reward that would lose that stamp is applied to an unpaid order.'
const SI_LLEGO = 'The marked arrival follows the stamp-card rules of any check-in (see loyalty_status).'

const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map(),
  scopes: ['mcp:read', 'mcp:write'],
} as unknown as McpScope
const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descriptions = new Map<string, string>()
const shapes = new Map<string, Record<string, { description?: string }>>()

beforeAll(() => {
  const server = {
    tool: (...a: unknown[]) => {
      handlers.set(a[0] as string, a[a.length - 1] as never)
      if (typeof a[1] === 'string') descriptions.set(a[0] as string, a[1])
      if (a.length >= 4 && typeof a[2] === 'object') shapes.set(a[0] as string, a[2] as never)
    },
  } as never
  registerReservationTools(server, scope)
  registerLoyaltyTools(server, scope)
})

beforeEach(() => {
  jest.clearAllMocks()
  mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', status: 'CHECKED_IN' })
  mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(TX))
})

describe('S8 · las descripciones dicen qué pasa con el sello de la llegada', () => {
  it('loyalty_status y la lista de qué da sello de configure_loyalty: la llegada con paquete también sella, con el mismo tope', () => {
    expect(descriptions.get('loyalty_status')).toContain(LLEGADA_SELLA)
    expect(shapes.get('configure_loyalty')!.stampEarnProductIds.description).toContain(LLEGADA_SELLA)
    expect(shapes.get('configure_loyalty')!.stampEarnCategoryIds.description).toContain(LLEGADA_SELLA)
  })

  it('undo_check_in (libre y certificado): deshacer quita el sello con la regla de la devolución y su freno', () => {
    expect(descriptions.get('undo_check_in')).toContain(DESHACER_QUITA)
    expect(DIRECTORY_DESCRIPTIONS.undo_check_in).toContain(DESHACER_QUITA)
  })

  it('undo_no_show: la llegada marcada sigue las reglas de cualquier check-in', () => {
    expect(descriptions.get('undo_no_show')).toContain(SI_LLEGO)
  })
})

describe('S8 · undo_check_in del MCP pasa por el deshacer con sello', () => {
  const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

  it('con el premio en una cuenta abierta devuelve ok:false con el texto del freno y no audita nada', async () => {
    mockUndoConSello.mockRejectedValue(
      new ConflictError('Quita el premio de la cuenta antes de deshacer la llegada.', 'CHECK_IN_UNDO_NOT_APPLICABLE', { orderId: 'o9' }),
    )
    const out = parse(await handlers.get('undo_check_in')!({ venueId: 'v1', confirmationCode: 'RES-1' }, {}))
    expect(out).toEqual({ ok: false, error: 'Quita el premio de la cuenta antes de deshacer la llegada.' })
    expect(mockUndoConSello).toHaveBeenCalledWith(TX, expect.objectContaining({ reservationId: 'r1', venueId: 'v1', source: 'MCP' }))
    expect(mockTransaction).toHaveBeenCalledWith(expect.any(Function), { maxWait: 10_000, timeout: 15_000 })
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it('sin premio de por medio deshace y audita como hoy', async () => {
    mockUndoConSello.mockResolvedValue({ outcome: 'UNDONE', reservation: { id: 'r1' } })
    const out = parse(await handlers.get('undo_check_in')!({ venueId: 'v1', confirmationCode: 'RES-1' }, {}))
    expect(out).toMatchObject({ ok: true, outcome: 'UNDONE' })
    expect(mockAudit).toHaveBeenCalledWith(scope, expect.objectContaining({ action: 'RESERVATION_CHECK_IN_UNDONE', entityId: 'r1' }))
  })
})
