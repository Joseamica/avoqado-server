/**
 * `sales_per_labor_hour` (hz:117e7d39:D5): la tarjeta «Ventas por hora laboral» por el MCP, con los MISMOS permisos que la web
 * (`analytics:read` y `attendance:read`, Codex r1 #9) y el día de negocio de las 4:00 a. m.
 */
import { registerSalesPerLaborHourTools } from '../../../src/mcp/tools/salesPerLaborHour'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TIERS } from '../../../src/mcp/directory/catalog'
import type { McpScope } from '../../../src/mcp/scope'

const mockLeer = jest.fn()
const mockRequirePermission = jest.fn()
const mockVenueFilter = jest.fn()

jest.mock('@/services/dashboard/ventasPorHoraLaboral.service', () => ({
  getVentasPorHoraLaboral: (...a: unknown[]) => mockLeer(...a),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (...a: unknown[]) => mockVenueFilter(...a),
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) } },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 'staff-1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('sales_per_labor_hour')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

const periodo = (o: Record<string, unknown> = {}) => ({
  inicio: new Date('2026-11-02T10:00:00.000Z'),
  fin: new Date('2026-11-03T10:00:00.000Z'),
  enCurso: false,
  cobrado: 1200,
  segundos: 14400,
  checadas: 3,
  porRevisar: 0,
  ...o,
})

beforeAll(() => {
  registerSalesPerLaborHourTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  // mar 3-nov-2026, 2:00 a. m. en la Ciudad de México: todavía corre el día de negocio del lunes 2.
  jest.useFakeTimers({ now: new Date('2026-11-03T08:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] })
  jest.clearAllMocks()
  mockRequirePermission.mockReset()
  mockLeer.mockReset().mockResolvedValue({ checadorApagado: false, actual: periodo(), anterior: periodo({ cobrado: 0, segundos: 0 }) })
})
afterEach(() => jest.useRealTimers())

it('es de lectura y va sólo al catálogo libre (no al certificado)', () => {
  expect(TOOL_EFFECTS.sales_per_labor_hour).toBe('read')
  expect(DIRECTORY_TIERS.flatMap(t => [...t.tools])).not.toContain('sales_per_labor_hour')
})

it('🔒 Codex r1 #9: pide los MISMOS permisos que la web (`analytics:read` y `attendance:read`) y el venue de la conexión', async () => {
  await call({ venueId: 'v1', fromDate: '2026-11-02', toDate: '2026-11-02' })
  expect(mockVenueFilter).toHaveBeenCalledWith('v1')
  expect(mockRequirePermission).toHaveBeenCalledWith('analytics:read', 'v1')
  expect(mockRequirePermission).toHaveBeenCalledWith('attendance:read', 'v1')
})

it('🔒 sin `attendance:read` no se lee nada', async () => {
  mockRequirePermission.mockImplementation((p: string) => {
    if (p === 'attendance:read') throw new Error('Missing permission attendance:read for venue v1')
  })
  await expect(call({ venueId: 'v1' })).rejects.toThrow('attendance:read')
  expect(mockLeer).not.toHaveBeenCalled()
})

it('sin fechas, el día de negocio en curso: a las 2:00 a. m. todavía es el de ayer', async () => {
  await call({ venueId: 'v1' })
  expect(mockLeer).toHaveBeenCalledWith('v1', '2026-11-02', '2026-11-02')
})

it('trae la cuenta y la cifra por hora; sin horas, la cifra es null (no $0)', async () => {
  const out = parse(await call({ venueId: 'v1', fromDate: '2026-11-02', toDate: '2026-11-02' }))
  expect(out.actual).toMatchObject({ cobrado: 1200, horas: 4, ventasPorHora: 300 })
  expect(out.anterior).toMatchObject({ cobrado: 0, horas: 0, ventasPorHora: null })
})

it('Codex código r1 #3: la cifra se redondea al centavo sin el error del punto flotante ($146.73 en 2 h = $73.37/h)', async () => {
  mockLeer.mockResolvedValue({ checadorApagado: false, actual: periodo({ cobrado: 146.73, segundos: 7200 }), anterior: null })
  const out = parse(await call({ venueId: 'v1', fromDate: '2026-11-02', toDate: '2026-11-02' }))
  expect(out.actual).toMatchObject({ horas: 2, ventasPorHora: 73.37 })
})

it('Codex código r1 #1: con el checador apagado o con cobros del QR anterior sin leer no hay cifra (null), sólo los datos', async () => {
  mockLeer.mockResolvedValue({ checadorApagado: true, actual: periodo(), anterior: periodo() })
  const apagado = parse(await call({ venueId: 'v1', fromDate: '2026-11-02', toDate: '2026-11-02' }))
  expect(apagado.actual).toMatchObject({ cobrado: 1200, segundos: 14400, ventasPorHora: null })
  expect(apagado.anterior).toMatchObject({ ventasPorHora: null })

  mockLeer.mockResolvedValue({ checadorApagado: false, actual: periodo({ legacyUnavailable: true }), anterior: periodo() })
  const qr = parse(await call({ venueId: 'v1', fromDate: '2026-11-02', toDate: '2026-11-02' }))
  expect(qr.actual).toMatchObject({ legacyUnavailable: true, ventasPorHora: null })
  expect(qr.anterior).toMatchObject({ ventasPorHora: 300 })
})
