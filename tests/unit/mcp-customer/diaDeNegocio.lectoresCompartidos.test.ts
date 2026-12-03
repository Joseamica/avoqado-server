/**
 * Día de negocio (hz:117e7d39:D6, Task 3): el MCP SIEMPRE usa el día de negocio (4:00 a. m. a 3:59:59.999 a. m.), también en las
 * herramientas que comparten servicio con una ruta del panel: ese servicio recibe `diaDeNegocio: true` y, sin fechas, el «hoy» y
 * los «últimos 30 días» son de negocio (a la 1:30 a. m. todavía es ayer).
 */
import { registerPromotionTools } from '../../../src/mcp/tools/promotions'
import { registerTenderTypeTools } from '../../../src/mcp/tools/tenderTypes'
import type { McpScope } from '../../../src/mcp/scope'

const mockVenueFind = jest.fn()
const mockPromotionSales = jest.fn()
const mockTenderReport = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: () => ({}), requirePermission: () => undefined }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { venue: { findUnique: (...a: unknown[]) => mockVenueFind(...(a as [])) } },
}))
jest.mock('@/services/dashboard/promotion-sales.dashboard.service', () => ({
  getPromotionSales: (...a: unknown[]) => mockPromotionSales(...(a as [])),
}))
jest.mock('@/services/dashboard/tenderType.dashboard.service', () => ({
  listTenderTypes: jest.fn(),
  getTenderCommissionsReport: (...a: unknown[]) => mockTenderReport(...(a as [])),
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope

beforeAll(() => {
  const server = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never
  registerPromotionTools(server, scope)
  registerTenderTypeTools(server, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
  mockPromotionSales.mockResolvedValue({
    timezone: 'America/Mexico_City',
    dateRange: { startDate: new Date(0), endDate: new Date(0) },
    totals: { needsReview: 0 },
    promotions: [],
    byPeriod: undefined,
  })
  mockTenderReport.mockResolvedValue({ from: new Date(0), to: new Date(0), rows: [], totalGross: 0, totalCommission: 0, totalNet: 0 })
})
afterEach(() => jest.useRealTimers())

describe('promotion_sales', () => {
  it('con fechas, el servicio las recibe tal cual y con el día de negocio', async () => {
    await handlers.get('promotion_sales')!({ venueId: 'v1', fromDate: '2026-12-01', toDate: '2026-12-05' }, {})
    expect(mockPromotionSales).toHaveBeenCalledWith(
      'v1',
      expect.objectContaining({ startDate: '2026-12-01', endDate: '2026-12-05', diaDeNegocio: true }),
    )
  })

  it('sin fechas, a la 1:30 a. m. del 6 el rango va de hace 30 días de negocio a «hoy de negocio» (el 5), en días sueltos', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T07:30:00.000Z'), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
    await handlers.get('promotion_sales')!({ venueId: 'v1' }, {})
    expect(mockPromotionSales).toHaveBeenCalledWith(
      'v1',
      expect.objectContaining({ startDate: '2026-11-05', endDate: '2026-12-05', diaDeNegocio: true }),
    )
  })
})

describe('tender_commissions', () => {
  it('el servicio recibe el día de negocio', async () => {
    await handlers.get('tender_commissions')!({ venueId: 'v1', from: '2026-12-05', to: '2026-12-05' }, {})
    expect(mockTenderReport).toHaveBeenCalledWith('v1', { from: '2026-12-05', to: '2026-12-05', diaDeNegocio: true })
  })
})
