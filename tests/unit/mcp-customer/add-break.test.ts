/** «Agregar descanso» desde la IA conectada (hz:47a60776:D7). Lo que enseña contra lo que guarda: `integration/mcp/ensena/descansos`. */
import { registerStaffTools } from '@/mcp/tools/staff'
import type { McpScope } from '@/mcp/scope'

const mockRequirePermission = jest.fn()
const mockChecada = jest.fn()
const mockRevisar = jest.fn()
const mockAgregar = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (venueId: string) => ({ venueId: { in: [venueId] } }),
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { timeEntry: { findFirst: (...a: unknown[]) => mockChecada(...a) } },
}))
jest.mock('@/services/dashboard/descansoCorregido.service', () => ({
  revisarDescanso: (...a: unknown[]) => mockRevisar(...a),
  agregarDescanso: (...a: unknown[]) => mockAgregar(...a),
}))

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>
const montar = (scopes = ['mcp:read', 'mcp:write']) => {
  const handlers = new Map<string, Handler>()
  const scope = { staffId: 'gerente-1', activeOrg: 'org-1', allowedVenueIds: ['v1'], perVenueAccess: new Map(), scopes } as McpScope
  registerStaffTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as Handler) } as never, scope)
  return async (args: Record<string, unknown>) => JSON.parse((await handlers.get('add_break')!(args, {})).content[0].text)
}
const pedido = { venueId: 'v1', timeEntryId: 'te1', start: '2026-12-15T14:00', end: '2026-12-15T14:30', reason: 'No lo marcó' }
const nuevo = { startTime: new Date('2026-12-15T20:00:00.000Z'), endTime: new Date('2026-12-15T20:30:00.000Z') }
const RAUL = { staff: { firstName: 'Raúl', lastName: 'Prueba' }, venue: { timezone: 'America/Mexico_City' } }

beforeEach(() => {
  jest.clearAllMocks()
  mockChecada.mockResolvedValue(RAUL)
  mockRevisar.mockResolvedValue({ horas: 9, nuevo, cerrada: { totalHours: 8.5, breakMinutes: 30 } })
  mockAgregar.mockResolvedValue({ timeEntryId: 'te1', totalHours: 8.5, breakMinutes: 30, repetida: false })
})

it('primero enseña de quién y cómo quedan sus horas; al confirmar lo agrega con la hora del negocio', async () => {
  const pide = montar()
  expect(await pide(pedido)).toMatchObject({
    requiresConfirmation: true,
    preview: { persona: 'Raúl Prueba', inicio: '15/12/2026 14:00', horasTrabajadas: { antes: '9 h', ahora: '8 h 30 min' } },
  })
  expect(mockAgregar).not.toHaveBeenCalled()
  expect(await pide({ ...pedido, confirm: true })).toEqual({
    ok: true,
    alreadyExisted: false,
    timeEntryId: 'te1',
    totalHours: 8.5,
    breakMinutes: 30,
  })
  expect(mockRequirePermission).toHaveBeenCalledWith('attendance:manage', 'v1')
  expect(mockAgregar).toHaveBeenCalledWith({
    venueId: 'v1',
    timeEntryId: 'te1',
    despues: nuevo,
    motivo: 'No lo marcó',
    actorStaffId: 'gerente-1',
    source: 'customer-mcp',
  })
})

it('🔴 una hora mal escrita, que no existió o que pasó dos veces no se adivina', async () => {
  const pide = montar()
  expect(await pide({ ...pedido, end: 'a las dos y media' })).toMatchObject({ ok: false, error: expect.stringContaining('AAAA-MM-DD') })
  mockChecada.mockResolvedValue({ ...RAUL, venue: { timezone: 'America/Tijuana' } })
  for (const [start, end, dice] of [
    ['2026-11-01T01:30', '2026-11-01T02:30', 'dos veces'],
    ['2026-03-08T02:30', '2026-03-08T03:30', 'no existe'],
  ]) {
    expect(await pide({ ...pedido, start, end, confirm: true })).toMatchObject({ ok: false, error: expect.stringContaining(dice) })
  }
  expect(mockAgregar).not.toHaveBeenCalled()
})

it('🔴 una conexión de sólo lectura no agrega, y una checada de otro negocio no existe', async () => {
  await expect(montar(['mcp:read'])({ ...pedido, confirm: true })).rejects.toThrow(/solo lectura/i)
  mockChecada.mockResolvedValue(null)
  expect(await montar()({ ...pedido, confirm: true })).toMatchObject({ ok: false, error: 'No encontramos esa checada.' })
  expect(mockAgregar).not.toHaveBeenCalled()
})

it('🔴 en una checada rechazada no promete que cuente en la nómina', async () => {
  mockRevisar.mockResolvedValue({ horas: 9, nuevo, cerrada: { totalHours: 8.5, breakMinutes: 30 }, rechazada: true })
  const { message } = await montar()(pedido)
  expect(message).toContain('pasan de 9 h a 8 h 30 min')
  expect(message).toContain('Está rechazada: sus horas no cuentan en la nómina.')
  expect(message).not.toContain('así cuentan')
})
