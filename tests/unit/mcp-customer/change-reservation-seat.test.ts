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
const llamar = async (seats: string[], currentSeats: string[] | undefined = ['1']) =>
  JSON.parse(
    (await handlers.get('change_reservation_seat')!({ venueId: 'v1', confirmationCode: 'RES-1', seats, currentSeats }, {})).content[0].text,
  )

const spots = [
  { id: 'a', label: '1', enabled: true },
  { id: 'b', label: '2', enabled: true },
  { id: 'c', label: 'Ventana', enabled: true },
  { id: 'd', label: '4', enabled: false },
]
beforeAll(() => {
  registerReservationTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: 'k1', spotIds: ['a'], product: { layoutConfig: { spots } } })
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

it('sin decir de dónde la mueve no cambia nada, y se lo contesta', async () => {
  const { content } = await handlers.get('change_reservation_seat')!({ venueId: 'v1', confirmationCode: 'RES-1', seats: ['Ventana'] }, {})
  expect(JSON.parse(content[0].text)).toMatchObject({ code: 'CURRENT_SEATS_REQUIRED', currentSeats: ['1'], freeSeats: ['Ventana'] })
  expect(mockCambiar).not.toHaveBeenCalled()
})

it('repetir la llamada no deshace el cambio que otra persona hizo después; si ya quedó, es «listo»', async () => {
  mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: 'k1', spotIds: ['b'], product: { layoutConfig: { spots } } })
  await expect(llamar(['Ventana'])).resolves.toMatchObject({ ok: false, code: 'SPOTS_CHANGED', currentSeats: ['2'] })
  expect(mockCambiar).not.toHaveBeenCalled()
  mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: 'k1', spotIds: ['c'], product: { layoutConfig: { spots } } })
  await expect(llamar(['Ventana'])).resolves.toMatchObject({ ok: true })
})

it('una clase sin mapa y una cita se dicen', async () => {
  mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: 'k1', spotIds: [], product: { layoutConfig: null } })
  await expect(llamar(['1'])).resolves.toMatchObject({ code: 'CLASS_WITHOUT_MAP' })
  mockFindFirst.mockResolvedValue({ id: 'r1', venueId: 'v1', classSessionId: null, spotIds: [], product: null })
  await expect(llamar(['1'])).resolves.toMatchObject({ ok: false })
})
