/** «Corregir descanso» desde la IA conectada (hz:47a60776:D8): vista previa antes de escribir, y se escribe contra lo que se vio. */
import { registerStaffTools } from '@/mcp/tools/staff'
import type { McpScope } from '@/mcp/scope'

const mockRequirePermission = jest.fn()
const mockDescanso = jest.fn()
const mockCorregir = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (venueId: string) => ({ venueId: { in: [venueId] } }),
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { timeEntryBreak: { findFirst: (...a: unknown[]) => mockDescanso(...a) } },
}))
jest.mock('@/services/dashboard/descansoCorregido.service', () => ({
  revisarDescanso: jest.fn(),
  corregirDescanso: (...a: unknown[]) => mockCorregir(...a),
}))

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>
const montar = (scopes = ['mcp:read', 'mcp:write']) => {
  const handlers = new Map<string, Handler>()
  const scope = { staffId: 'gerente-1', activeOrg: 'org-1', allowedVenueIds: ['v1'], perVenueAccess: new Map(), scopes } as McpScope
  registerStaffTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as Handler) } as never, scope)
  return async (args: Record<string, unknown>) => JSON.parse((await handlers.get('correct_break')!(args, {})).content[0].text)
}
// Raúl, 15-dic en la Ciudad de México: descanso de 14:00:20 sin terminar.
const INICIO = new Date('2026-12-15T20:00:20.000Z')
const pedido = { venueId: 'v1', timeEntryId: 'te1', breakId: 'b1', end: '2026-12-15T14:30', reason: 'Olvidó terminarlo' }
const FIN = new Date('2026-12-15T20:30:00.000Z')
const VISTO = new Date('2026-12-15T20:00:21.123Z')

beforeEach(() => {
  jest.clearAllMocks()
  mockDescanso.mockResolvedValue({
    startTime: INICIO,
    endTime: null,
    updatedAt: VISTO,
    timeEntry: { staff: { firstName: 'Raúl', lastName: 'Prueba' }, venue: { timezone: 'America/Mexico_City' } },
  })
  mockCorregir.mockResolvedValue({ timeEntryId: 'te1', totalHours: 8.5, breakMinutes: 30, repetida: false })
})

it('primero enseña de quién, cómo estaba y cómo queda; al confirmar se escribe contra lo que se vio', async () => {
  const pide = montar()
  const vista = await pide(pedido)
  expect(vista).toMatchObject({
    requiresConfirmation: true,
    preview: { persona: 'Raúl Prueba', antes: '15/12/2026 14:00, sin terminar', despues: '15/12/2026 14:00 a 15/12/2026 14:30' },
  })
  expect(await pide({ ...pedido, confirm: true })).toMatchObject({ requiresConfirmation: true }) // sin decir qué vio, se enseña otra vez
  expect(mockCorregir).not.toHaveBeenCalled()

  const r = await pide({ ...pedido, confirm: true, expectedRevision: vista.expectedRevision })
  expect(r).toEqual({ ok: true, alreadyDone: false, timeEntryId: 'te1', totalHours: 8.5, breakMinutes: 30 })
  expect(mockRequirePermission).toHaveBeenCalledWith('attendance:manage', 'v1')
  expect(mockCorregir).toHaveBeenCalledWith({
    venueId: 'v1',
    timeEntryId: 'te1',
    breakId: 'b1',
    visto: VISTO,
    despues: { startTime: INICIO, endTime: FIN }, // el servicio lo guarda al minuto
    motivo: 'Olvidó terminarlo',
    actorStaffId: 'gerente-1',
    source: 'customer-mcp',
  })
})

it('quitar manda null; y con horas a la vez, o sin decir nada, no se adivina', async () => {
  const pide = montar()
  const quitar = { ...pedido, end: undefined, remove: true }
  const { preview, expectedRevision } = await pide(quitar)
  expect(preview.despues).toBe('sin ese descanso')
  await pide({ ...quitar, confirm: true, expectedRevision })
  expect(mockCorregir).toHaveBeenCalledWith(expect.objectContaining({ despues: null, visto: VISTO }))
  for (const mal of [
    { ...pedido, remove: true },
    { ...pedido, end: undefined },
    { ...pedido, end: undefined, start: '2026-12-15T14:05' },
  ]) {
    expect(await pide(mal)).toMatchObject({ ok: false, error: expect.any(String) })
  }
  expect(mockCorregir).toHaveBeenCalledTimes(1)
})

it('🔴 lo que se confirma es lo que se enseñó: con otra hora, otro motivo, o quitarlo, se enseña otra vez', async () => {
  const pide = montar()
  const { expectedRevision } = await pide(pedido)
  for (const otro of [
    { ...pedido, end: '2026-12-15T14:45' },
    { ...pedido, end: undefined, remove: true },
    { ...pedido, reason: 'Lo marcó por error' },
  ]) {
    const r = await pide({ ...otro, confirm: true, expectedRevision })
    expect(r).toMatchObject({ requiresConfirmation: true })
    expect(r.expectedRevision).not.toBe(expectedRevision)
  }
  expect(mockCorregir).not.toHaveBeenCalled()
})

it('🔴 sólo dijo la hora de fin y otra persona movió el inicio antes del «sí»: enseña otra vez, no dice «ya estaba»', async () => {
  const pide = montar()
  const { expectedRevision } = await pide(pedido)
  const ahora = await mockDescanso()
  mockDescanso.mockResolvedValue({ ...ahora, startTime: new Date('2026-12-15T19:50:00.000Z'), endTime: FIN, updatedAt: new Date() })
  expect(await pide({ ...pedido, confirm: true, expectedRevision })).toMatchObject({
    requiresConfirmation: true,
    preview: { despues: '15/12/2026 13:50 a 15/12/2026 14:30' },
  })
  expect(mockCorregir).not.toHaveBeenCalled()
})

it('y si el que se perdió fue el «sí» de esta misma corrección, repetirlo contesta que ya estaba', async () => {
  const pide = montar()
  const { expectedRevision } = await pide(pedido)
  const ahora = await mockDescanso()
  // Así lo dejó el servicio: al minuto, con otra versión.
  mockDescanso.mockResolvedValue({ ...ahora, startTime: new Date('2026-12-15T20:00:00.000Z'), endTime: FIN, updatedAt: new Date() })
  mockCorregir.mockResolvedValueOnce({ ...(await mockCorregir()), repetida: true })
  expect(await pide({ ...pedido, confirm: true, expectedRevision })).toMatchObject({ ok: true, alreadyDone: true })
})

it('🔴 si la rechazan justo al guardar, contesta con lo que quedó: sus horas no cuentan en la nómina', async () => {
  const pide = montar()
  const { expectedRevision, message } = await pide(pedido)
  expect(message).toContain('Cambia sus horas en la nómina.')
  mockCorregir.mockResolvedValueOnce({ ...(await mockCorregir()), rechazada: true })
  expect(await pide({ ...pedido, confirm: true, expectedRevision })).toMatchObject({
    ok: true,
    message: expect.stringContaining('Está rechazada'),
  })
})

it('🔴 una hora que pasó dos veces (la noche en que se atrasa el reloj) no se adivina: se corrige en el panel', async () => {
  mockDescanso.mockResolvedValue({
    startTime: new Date('2026-11-01T07:50:00.000Z'),
    endTime: new Date('2026-11-01T09:40:00.000Z'),
    updatedAt: VISTO,
    timeEntry: { staff: { firstName: 'Raúl', lastName: 'Prueba' }, venue: { timezone: 'America/Tijuana' } },
  })
  const pide = montar()
  expect(await pide({ ...pedido, end: '2026-11-01T01:30' })).toMatchObject({ ok: false, error: expect.stringContaining('dos veces') })
  expect(await pide({ ...pedido, end: '2026-11-01T02:30' })).toMatchObject({ requiresConfirmation: true })
})

it('🔴 una conexión de sólo lectura no corrige', async () => {
  await expect(montar(['mcp:read'])({ ...pedido, confirm: true, expectedRevision: 'x' })).rejects.toThrow(/solo lectura/i)
  expect(mockCorregir).not.toHaveBeenCalled()
})
