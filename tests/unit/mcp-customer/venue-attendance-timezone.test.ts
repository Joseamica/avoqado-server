import { registerStaffTools } from '@/mcp/tools/staff'
import type { McpScope } from '@/mcp/scope'

const mockVenueFindUnique = jest.fn()
const mockTimeEntryFindMany = jest.fn()
const mockToques = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (venueId: string) => ({ venueId: { in: [venueId] } }),
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: (...args: unknown[]) => mockVenueFindUnique(...(args as [])) },
    timeEntry: { findMany: (...args: unknown[]) => mockTimeEntryFindMany(...(args as [])) },
    toqueDeDescanso: { findMany: (...args: unknown[]) => mockToques(...(args as [])) },
  },
}))

const handlers = new Map<string, (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 'actor-1', activeOrg: 'org-1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope

beforeAll(() => {
  registerStaffTools({ tool: (...args: unknown[]) => handlers.set(args[0] as string, args[args.length - 1] as never) } as never, scope)
})

beforeEach(() => {
  jest.clearAllMocks()
  mockVenueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  mockTimeEntryFindMany.mockResolvedValue([])
})

it('venue_attendance convierte el día local del venue a límites UTC', async () => {
  await handlers.get('venue_attendance')!({ venueId: 'v1', startDate: '2026-08-27', endDate: '2026-08-27' }, {})

  const range = mockTimeEntryFindMany.mock.calls[0][0].where.clockInTime
  expect(range.gte).toEqual(new Date('2026-08-27T06:00:00.000Z'))
  expect(range.lte).toEqual(new Date('2026-08-28T05:59:59.999Z'))
})

it('hz:45c542ef:D4 · dice cuándo la hora es la del reloj de la caja (sin internet) y no se pudo confirmar', async () => {
  const checada = { clockInTime: new Date(), clockOutTime: new Date(), breaks: [], staff: { firstName: 'Ana', lastName: 'Checadora' } }
  mockTimeEntryFindMany.mockResolvedValue([
    { ...checada, id: 'te-1', clockInOrigenHora: 'RELOJ_DEL_CELULAR', clockOutOrigenHora: 'RELOJ_ANCLADO', _count: { breaks: 0 } },
    { ...checada, id: 'te-2', clockInOrigenHora: null, clockOutOrigenHora: 'RELOJ_DEL_CELULAR', _count: { breaks: 1 } },
  ])

  const r = await handlers.get('venue_attendance')!({ venueId: 'v1' }, {})

  expect(mockTimeEntryFindMany.mock.calls[0][0].select).toMatchObject({ clockInOrigenHora: true, clockOutOrigenHora: true })
  expect(
    JSON.parse(r.content[0].text).entries.map((e: Record<string, unknown>) => [
      e.clockInFromDeviceClock,
      e.clockOutFromDeviceClock,
      e.breaksFromDeviceClock,
    ]),
  ).toEqual([
    [true, false, false],
    [false, true, true],
  ])
})

it('hz:c2377907 · dice cuál descanso es la comida y si se cerró sola; al normal no le agrega nada', async () => {
  const [inicio, tope] = [new Date('2026-12-28T20:00:00Z'), new Date('2026-12-28T20:45:00Z')]
  const b = { startTime: inicio, corregidoAt: null }
  mockTimeEntryFindMany.mockResolvedValue([
    {
      id: 'te-1',
      clockInTime: inicio,
      clockOutTime: tope,
      _count: { breaks: 0 },
      staff: { firstName: 'Ana', lastName: 'Checadora' },
      breaks: [
        { ...b, id: 'b1', llaveInicio: 'comida', llaveFin: null, endTime: tope },
        { ...b, id: 'b2', llaveInicio: 'normal', llaveFin: 'fin', endTime: tope },
      ],
    },
  ])
  mockToques.mockResolvedValue([{ llave: 'comida', tope }])

  const r = await handlers.get('venue_attendance')!({ venueId: 'v1' }, {})

  const tramo = { start: inicio.toISOString(), end: tope.toISOString() }
  expect(JSON.parse(r.content[0].text).entries[0].breaks).toEqual([
    { breakId: 'b1', ...tramo, meal: true, mealClosedItself: true },
    { breakId: 'b2', ...tramo },
  ])
})
