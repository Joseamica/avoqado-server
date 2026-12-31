/**
 * hz:0e225ce4:D3 — quitar una checada agregada a mano y corregir un descanso, POR EL CATÁLOGO real, como los usa un asistente: vista previa y
 * luego exactamente lo que el catálogo firmó. Llamando al handler directo no se veía que el paso 2 volvía a pedir confirmación, sin fin.
 */
import { conectarPorElCatalogo } from '@tests/__helpers__/mcp-por-el-catalogo'
import { registerStaffTools } from '@/mcp/tools/staff'
import type { McpScope } from '@/mcp/scope'

const mockQuitar = jest.fn()
const mockCorregir = jest.fn()
const mockChecada = jest.fn()
const VISTO = new Date('2026-12-15T20:00:21.123Z')
const deRaul = { staff: { firstName: 'Raúl', lastName: 'Prueba' }, venue: { timezone: 'America/Mexico_City' } }

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    tienePermiso: () => true,
    venueFilter: (venueId: string) => ({ venueId: { in: [venueId] } }),
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    timeEntry: { findFirst: (...a: unknown[]) => mockChecada(...a) },
    timeEntryBreak: {
      findFirst: async () => ({ startTime: new Date('2026-12-15T20:00:20.000Z'), endTime: null, updatedAt: VISTO, timeEntry: deRaul }),
    },
  },
}))
jest.mock('@/services/dashboard/checadaAgregada.service', () => ({
  revisarChecadaAgregada: jest.fn(),
  exigirQueSePuedaQuitar: jest.fn(),
  quitarChecadaAgregada: (...a: unknown[]) => mockQuitar(...a),
}))
jest.mock('@/services/dashboard/descansoCorregido.service', () => ({
  revisarDescanso: async (_tx: unknown, p: { despues: unknown }) => ({ nuevo: p.despues }), // las horas que se guardarían
  corregirDescanso: (...a: unknown[]) => mockCorregir(...a),
}))

let c: Awaited<ReturnType<typeof conectarPorElCatalogo>>
const checada = (validationStatus: string) =>
  mockChecada.mockResolvedValue({
    ...deRaul,
    clockInTime: new Date('2026-12-15T15:00:00.000Z'),
    clockOutTime: new Date('2026-12-15T23:00:00.000Z'),
    agregadaAMano: true,
    validationStatus,
    notes: 'Olvidó checar',
  })
beforeEach(async () => {
  jest.clearAllMocks()
  checada('PENDING')
  mockQuitar.mockResolvedValue(undefined)
  mockCorregir.mockResolvedValue({ timeEntryId: 'te1', totalHours: 8.5, breakMinutes: 30, repetida: false })
  const scope = {
    staffId: 'gerente-1',
    activeOrg: 'org-1',
    allowedVenueIds: ['v1'],
    perVenueAccess: new Map(),
    scopes: ['mcp:read', 'mcp:write'],
  } as unknown as McpScope
  c = await conectarPorElCatalogo(server => registerStaffTools(server, scope), scope)
})
afterEach(() => c.close())

const vista = async (nombre: string, args: Record<string, unknown>) => {
  const v = await c.call(nombre, args)
  expect(v).toMatchObject({ requiresConfirmation: true, confirmationToken: expect.any(String) })
  return { ...v.confirmationArguments, confirm: true, confirmationToken: v.confirmationToken }
}

it('🔴 quitar una checada agregada a mano termina al confirmar, contra la revisión que se vio', async () => {
  const firmado = await vista('remove_added_time_entry', { venueId: 'v1', timeEntryId: 'te1' })
  expect(mockQuitar).not.toHaveBeenCalled()
  checada('APPROVED') // la aprobaron mientras tanto: el servicio recibe lo que se VIO y decide
  expect(await c.call('remove_added_time_entry', firmado)).toEqual({ ok: true })
  expect(mockQuitar).toHaveBeenCalledWith(expect.objectContaining({ timeEntryId: 'te1', vista: 'PENDING' }))
})

it.each([
  ['corregirlo', { end: '2026-12-15T14:30' }, { startTime: expect.any(Date), endTime: new Date('2026-12-15T20:30:00.000Z') }],
  ['quitarlo', { remove: true }, null],
])('🔴 un descanso: %s termina al confirmar, contra la versión que se vio', async (_caso, cambio, despues) => {
  const pedido = { venueId: 'v1', timeEntryId: 'te1', breakId: 'b1', reason: 'Olvidó terminarlo', ...cambio }
  const firmado = await vista('correct_break', pedido)
  expect(mockCorregir).not.toHaveBeenCalled()
  expect(await c.call('correct_break', firmado)).toMatchObject({ ok: true, totalHours: 8.5 })
  expect(mockCorregir).toHaveBeenCalledWith(expect.objectContaining({ breakId: 'b1', visto: VISTO, despues }))
})

it('🔴 cambiar algo de lo firmado no escribe nada', async () => {
  const firmado = await vista('correct_break', {
    venueId: 'v1',
    timeEntryId: 'te1',
    breakId: 'b1',
    end: '2026-12-15T14:30',
    reason: 'Olvidó',
  })
  expect(await c.call('correct_break', { ...firmado, end: '2026-12-15T15:30' })).toMatchObject({ needsInput: true })
  expect(mockCorregir).not.toHaveBeenCalled()
})
