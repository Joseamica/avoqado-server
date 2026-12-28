/** «Agregar checada» desde la IA conectada (hz:47a60776:D3): vista previa antes de escribir, sólo con escritura, y las horas en la zona del negocio. */
import { registerStaffTools } from '@/mcp/tools/staff'
import type { McpScope } from '@/mcp/scope'
import { Settings } from 'luxon'

const mockRequirePermission = jest.fn()
const mockPersona = jest.fn()
const mockChecada = jest.fn()
const mockAgregar = jest.fn()
const mockQuitar = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (venueId: string) => ({ venueId: { in: [venueId] } }),
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staffVenue: { findUnique: (...a: unknown[]) => mockPersona(...a) },
    timeEntry: { findFirst: (...a: unknown[]) => mockChecada(...a) },
  },
}))
jest.mock('@/services/dashboard/checadaAgregada.service', () => ({
  revisarChecadaAgregada: jest.fn(),
  // La regla es la REAL, la misma que decide el guardado.
  exigirQueSePuedaQuitar: jest.requireActual('@/services/dashboard/checadaAgregada.service').exigirQueSePuedaQuitar,
  agregarChecada: (...a: unknown[]) => mockAgregar(...a),
  quitarChecadaAgregada: (...a: unknown[]) => mockQuitar(...a),
}))

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>
const montar = (scopes: string[]) => {
  const handlers = new Map<string, Handler>()
  const scope = { staffId: 'gerente-1', activeOrg: 'org-1', allowedVenueIds: ['v1'], perVenueAccess: new Map(), scopes } as McpScope
  registerStaffTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as Handler) } as never, scope)
  return async (n: string, args: Record<string, unknown>) => JSON.parse((await handlers.get(n)!(args, {})).content[0].text)
}
const ESCRITURA = ['mcp:read', 'mcp:write']
const pedido = { venueId: 'v1', staffId: 's1', clockIn: '2026-12-18T22:00', clockOut: '2026-12-19T06:00', reason: 'Se le olvidó' }

beforeEach(() => {
  jest.clearAllMocks()
  mockPersona.mockResolvedValue({ staff: { firstName: 'Ana', lastName: 'Martínez' }, venue: { timezone: 'America/Tijuana' } })
  mockAgregar.mockResolvedValue({ timeEntryId: 'te1', totalHours: 8, repetida: false })
})

it('sin confirm enseña a quién y qué horas, y no escribe', async () => {
  const r = await montar(ESCRITURA)('add_time_entry', pedido)
  expect(r).toMatchObject({
    requiresConfirmation: true,
    preview: { persona: 'Ana Martínez', entrada: '18/12/2026 22:00', salida: '19/12/2026 06:00' },
  })
  expect(mockAgregar).not.toHaveBeenCalled()
})

it('con confirm guarda las horas en la zona del NEGOCIO, a nombre de quien está conectado', async () => {
  const r = await montar(ESCRITURA)('add_time_entry', { ...pedido, confirm: true })
  expect(r).toEqual({ ok: true, alreadyExisted: false, timeEntryId: 'te1', totalHours: 8 })
  expect(mockRequirePermission).toHaveBeenCalledWith('attendance:manage', 'v1')
  expect(mockAgregar).toHaveBeenCalledWith({
    venueId: 'v1',
    staffId: 's1',
    clockInTime: new Date('2026-12-19T06:00:00.000Z'),
    clockOutTime: new Date('2026-12-19T14:00:00.000Z'),
    motivo: 'Se le olvidó',
    actorStaffId: 'gerente-1',
    source: 'customer-mcp',
  })
})

it('una hora que no se entiende no se guarda', async () => {
  expect(await montar(ESCRITURA)('add_time_entry', { ...pedido, clockOut: 'a las seis', confirm: true })).toMatchObject({ ok: false })
  expect(mockAgregar).not.toHaveBeenCalled()
})

// Tijuana, 8-mar-2026: de las 01:59 el reloj pasa a las 03:00. Luxon convertía las 02:30 en 03:30 sin decirlo (Codex r2 #4).
// Codex r5 #1: con la zona entre corchetes confirmaba 09:00 y guardaba 07:00 (la de otra zona).
it.each([
  ['2026-12-18T09:00-06:00[America/Mexico_City]', '2026-12-18T10:00-06:00[America/Mexico_City]'],
  ['2026-11-01T01:30-08:00[America/Tijuana]', '2026-11-01T05:30'],
  ['2026-12-18T09:00[America/Mexico_City]', '2026-12-18T10:00'],
  // Codex r6 #1: con segundos confirmaba 09:10 y guardaba 09:10:59, que en Puntualidad ya es un minuto más tarde.
  ['2026-12-18T09:10:59', '2026-12-18T17:10'],
  ['2026-12-18T09:10', '2026-12-18T17:10:00.500'],
])('🔴 lo que la confirmación no puede enseñar igual, ni se enseña ni se guarda (%s)', async (clockIn, clockOut) => {
  for (const confirm of [undefined, true]) {
    const r = await montar(ESCRITURA)('add_time_entry', { ...pedido, clockIn, clockOut, confirm })
    expect(r).toMatchObject({ ok: false, error: 'Escribe las horas como AAAA-MM-DDTHH:mm.' })
    expect(r.requiresConfirmation).toBeUndefined()
  }
  expect(mockAgregar).not.toHaveBeenCalled()
})

it('🔴 una hora que ese día no existió no se cambia por otra: se dice', async () => {
  const noche = { ...pedido, clockIn: '2026-03-07T22:00', clockOut: '2026-03-08T02:30' }
  for (const confirm of [false, true]) {
    const r = await montar(ESCRITURA)('add_time_entry', { ...noche, confirm })
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('02:30') })
    expect(r.requiresConfirmation).toBeUndefined()
  }
  expect(mockAgregar).not.toHaveBeenCalled()
})

// El 1-nov-2026 las 01:30 pasan dos veces: con su desfase se dice cuál (Codex r2 #5).
it.each(['-08:00', '-0800', '-08'])('una hora que ese día pasó dos veces se puede precisar con su desfase (%s)', async desfase => {
  const noche = { ...pedido, clockIn: `2026-11-01T01:30${desfase}`, clockOut: '2026-11-01T05:30', confirm: true }
  expect(await montar(ESCRITURA)('add_time_entry', noche)).toMatchObject({ ok: true })
  expect(mockAgregar).toHaveBeenCalledWith(expect.objectContaining({ clockInTime: new Date('2026-11-01T09:30:00.000Z') }))
})

// Sin desfase, Luxon elegía la primera o la segunda según la hora en que se pedía: repetir la misma guardaba otra (Codex r3 #2).
it('🔴 y sin desfase es siempre la primera, se pida cuando se pida', async () => {
  const noche = { ...pedido, clockIn: '2026-11-01T01:10', clockOut: '2026-11-01T01:50', confirm: true }
  const deVerdad = Settings.now
  try {
    for (const ahora of ['2026-11-01T08:56:00Z', '2026-11-01T09:56:00Z', '2026-12-01T18:00:00Z']) {
      Settings.now = () => Date.parse(ahora)
      await montar(ESCRITURA)('add_time_entry', noche)
      expect(mockAgregar).toHaveBeenLastCalledWith(
        expect.objectContaining({ clockInTime: new Date('2026-11-01T08:10:00.000Z'), clockOutTime: new Date('2026-11-01T08:50:00.000Z') }),
      )
    }
  } finally {
    Settings.now = deVerdad
  }
})

it('🔴 una conexión de sólo lectura no agrega ni quita', async () => {
  const soloLee = montar(['mcp:read'])
  await expect(soloLee('add_time_entry', { ...pedido, confirm: true })).rejects.toThrow(/solo lectura/i)
  await expect(soloLee('remove_added_time_entry', { venueId: 'v1', timeEntryId: 'te1', confirm: true })).rejects.toThrow(/solo lectura/i)
  expect(mockAgregar).not.toHaveBeenCalled()
  expect(mockQuitar).not.toHaveBeenCalled()
})

it('quitar: enseña cuál es antes de quitarla, y no ofrece quitar la que marcó la persona', async () => {
  const fila = {
    clockInTime: new Date('2026-12-19T06:00:00.000Z'),
    clockOutTime: new Date('2026-12-19T14:00:00.000Z'),
    notes: 'Agregada a mano por Luis',
    staff: { firstName: 'Ana', lastName: 'Martínez' },
    venue: { timezone: 'America/Tijuana' },
  }
  const pide = montar(ESCRITURA)
  mockChecada.mockResolvedValue({ ...fila, agregadaAMano: true })
  expect(await pide('remove_added_time_entry', { venueId: 'v1', timeEntryId: 'te1' })).toMatchObject({
    requiresConfirmation: true,
    preview: { persona: 'Ana Martínez', entrada: '18/12/2026 22:00' },
  })
  mockChecada.mockResolvedValue({ ...fila, agregadaAMano: false })
  expect(await pide('remove_added_time_entry', { venueId: 'v1', timeEntryId: 'te1' })).toMatchObject({
    ok: false,
    error: expect.any(String),
  })
  expect(mockQuitar).not.toHaveBeenCalled()
  // Confirmar sin decir cómo se vio la vuelve a enseñar: pudo cambiar desde la vista previa (Codex r3 #1).
  mockChecada.mockResolvedValue({ ...fila, agregadaAMano: true, validationStatus: 'REJECTED' })
  expect(await pide('remove_added_time_entry', { venueId: 'v1', timeEntryId: 'te1', confirm: true })).toMatchObject({
    requiresConfirmation: true,
    expectedRevision: 'REJECTED',
    message: expect.stringContaining("expectedRevision:'REJECTED'"),
  })
  expect(mockQuitar).not.toHaveBeenCalled()
  await pide('remove_added_time_entry', { venueId: 'v1', timeEntryId: 'te1', confirm: true, expectedRevision: 'REJECTED' })
  expect(mockQuitar).toHaveBeenCalledWith({
    venueId: 'v1',
    timeEntryId: 'te1',
    actorStaffId: 'gerente-1',
    vista: 'REJECTED',
    source: 'customer-mcp',
  })
})
