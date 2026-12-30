import { registerReservationTools } from '../../../src/mcp/tools/reservations'
import type { McpScope } from '../../../src/mcp/scope'
import { ConflictError } from '../../../src/errors/AppError'

// hz:02940462:D1: change_reservation_seat = «Cambiar lugar» del panel, con los nombres que se ven en el mapa.
const mockCambiar = jest.fn()
const mockFindFirst = jest.fn()
const mockPermiso = jest.fn()

jest.mock('@/services/reservation/cambiarLugar.service', () => ({ cambiarLugarEnLaClase: (...a: unknown[]) => mockCambiar(...a) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    reservation: { findFirst: (...a: unknown[]) => mockFindFirst(...a), findMany: async () => [{ spotIds: ['a'] }, { spotIds: ['b'] }] },
  },
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: (...a: unknown[]) => mockPermiso(...a),
  }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: jest.fn(), mcpProvenance: async () => ({ source: 'customer-mcp' }) }))

const handlers = new Map<string, (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const LEIDA = '2026-12-30T10:00:00.000Z'
const llamar = async (seats: string[], version: string | null = LEIDA) => {
  const args = { venueId: 'v1', confirmationCode: 'RES-1', seats, version: version ?? undefined }
  return JSON.parse((await handlers.get('change_reservation_seat')!(args, {})).content[0].text)
}

const spots = [
  { id: 'a', label: '1', enabled: true },
  { id: 'b', label: '2', enabled: true },
  { id: 'c', label: 'Ventana', enabled: true },
  { id: 'd', label: '4', enabled: false },
]
const reserva = {
  id: 'r1',
  venueId: 'v1',
  classSessionId: 'k1',
  spotIds: ['a'],
  updatedAt: new Date(LEIDA),
  product: { layoutConfig: { rows: 1, cols: 4, spots } },
}
beforeAll(() => {
  registerReservationTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockFindFirst.mockResolvedValue(reserva)
  mockCambiar.mockResolvedValue({ id: 'r1', spotIds: ['c'], previousSpotIds: ['a'] })
})

it('cambia por el nombre que se ve en el mapa y contesta con nombres', async () => {
  await expect(llamar(['ventana'])).resolves.toEqual({ ok: true, confirmationCode: 'RES-1', previousSeats: ['1'], seats: ['Ventana'] })
  expect(mockPermiso).toHaveBeenCalledWith('reservations:update', 'v1')
  expect(mockCambiar).toHaveBeenCalledWith({
    venueId: 'v1',
    reservationId: 'r1',
    spotIds: ['c'],
    previousSpotIds: ['a'],
    staffId: 's1',
    procedencia: { source: 'customer-mcp' },
  })
})

it('un lugar apagado o que no existe no se adivina: dice cuáles están libres', async () => {
  await expect(llamar(['4'])).resolves.toMatchObject({ ok: false, code: 'SEAT_NOT_FOUND', freeSeats: ['Ventana'] })
  expect(mockCambiar).not.toHaveBeenCalled()
})

it('ocupado: el error del servicio y los libres', async () => {
  mockCambiar.mockRejectedValue(new ConflictError('El lugar 2 ya está ocupado: elige otro.', 'SPOTS_TAKEN', { takenSpotIds: ['b'] }))
  await expect(llamar(['2'])).resolves.toMatchObject({ ok: false, code: 'SPOTS_TAKEN', freeSeats: ['Ventana'] })
})

it('sin la versión que leyó no cambia nada, y se la contesta', async () => {
  await expect(llamar(['Ventana'], null)).resolves.toMatchObject({
    code: 'VERSION_REQUIRED',
    version: LEIDA,
    currentSeats: ['1'],
    freeSeats: ['Ventana'],
  })
  expect(mockCambiar).not.toHaveBeenCalled()
})

it('🔴 repetir la llamada no deshace lo que otra persona corrigió después, ni si la regresó al lugar de antes; si ya quedó, es «listo»', async () => {
  const despues = new Date('2026-12-30T10:05:00.000Z')
  for (const spotIds of [['b'], ['a']]) {
    mockFindFirst.mockResolvedValue({ ...reserva, spotIds, updatedAt: despues })
    await expect(llamar(['Ventana'])).resolves.toMatchObject({ ok: false, code: 'RESERVATION_CHANGED', version: despues.toISOString() })
  }
  expect(mockCambiar).not.toHaveBeenCalled()
  mockFindFirst.mockResolvedValue({ ...reserva, spotIds: ['c'], updatedAt: despues })
  await expect(llamar(['Ventana'])).resolves.toMatchObject({ ok: true })
})

it('una clase sin mapa y una cita se dicen', async () => {
  mockFindFirst.mockResolvedValue({ ...reserva, product: { layoutConfig: null } })
  await expect(llamar(['1'])).resolves.toMatchObject({ code: 'CLASS_WITHOUT_MAP' })
  mockFindFirst.mockResolvedValue({ ...reserva, classSessionId: null, product: null })
  await expect(llamar(['1'])).resolves.toMatchObject({ ok: false })
})
