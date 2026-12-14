/**
 * hz:fa9494ad:D14 (Codex c2 #6) · `daily_sales` y «Pagado en línea».
 *
 * La llegada de una reserva con anticipo registra lo que la clienta pagó en línea como un cobro del día de la llegada, y «Deshacer
 * llegada» lo revierte con una devolución interna. Ninguno de los dos es dinero que entró o salió ese día. Como en el Resumen de
 * ventas del panel: lo cobrado por forma de pago no los trae, y lo aplicado se reporta aparte (`reservationPrepaymentsApplied`),
 * para que «ventas del día» = lo cobrado + lo aplicado.
 */
import { registerSalesTools } from '../../../src/mcp/tools/sales'
import type { McpScope } from '../../../src/mcp/scope'

const mockGroupBy = jest.fn()
const mockVenueFind = jest.fn()

jest.mock('@/services/access/access.service', () => ({
  hasPermission: () => true,
  getUserAccess: jest.fn(),
  createAccessCache: jest.fn(() => ({})),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: (v?: string) => ({ venueId: { in: [v ?? 'v1'] } }), requirePermission: jest.fn() }),
}))
jest.mock('@/mcp/chartData', () => ({ getVenueChartData: jest.fn() }))
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({
  computeSettlementProjection: jest.fn(),
  getSalesSummary: jest.fn(),
  flattenSalesSummaryForExport: jest.fn(),
  countSalesSummaryDetailRows: jest.fn(),
  fetchSalesSummaryDetailRows: jest.fn(),
}))
jest.mock('@/services/legacy/mergedPayments.service', () => ({ fetchPaymentsForAnalytics: jest.fn() }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    payment: { groupBy: (...a: unknown[]) => mockGroupBy(...(a as [])) },
    venue: { findUnique: (...a: unknown[]) => mockVenueFind(...(a as [])), findMany: jest.fn() },
    venueTenderType: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = {
  staffId: 's1',
  activeOrg: 'o1',
  allowedVenueIds: ['v1'],
  perVenueAccess: new Map([['v1', { role: 'OWNER' }]]),
} as unknown as McpScope
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerSalesTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})

const fila = (method: string, type: string, amount: number, tenderTypeId: string | null) => ({
  venueId: 'v1',
  method,
  type,
  merchantAccountId: null,
  tenderTypeId,
  _sum: { amount, tipAmount: 0 },
  _count: { _all: 1 },
})
const json = (w: unknown) => JSON.stringify(w)
/** La base contesta como Postgres: sin la marca que lo excluye, el grupo trae el anticipo (o su reverso). */
function baseCon(cobros: ReturnType<typeof fila>[], aplicadoVivo: number) {
  mockGroupBy.mockImplementation(async ({ by, where }: { by: string[]; where: unknown }) => {
    if (by.includes('tenderTypeId'))
      return json(where).includes('{"not":"RESERVATION_PREPAYMENT"}') ? cobros.filter(c => c.tenderTypeId !== 'tender-anticipo') : cobros
    if (json(where).includes('"systemKind":"RESERVATION_PREPAYMENT"'))
      return aplicadoVivo ? [{ venueId: 'v1', _sum: { amount: aplicadoVivo } }] : []
    return []
  })
}

beforeEach(() => {
  mockGroupBy.mockReset()
  mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City', currency: 'MXN' })
})

it('🔴 el día de la llegada: lo cobrado no trae el anticipo y lo aplicado sale aparte', async () => {
  // Cuenta de $116: $50 los pagó la clienta en línea al reservar, $66 en efectivo al llegar.
  baseCon([fila('CASH', 'REGULAR', 66, null), fila('OTHER', 'REGULAR', 50, 'tender-anticipo')], 50)
  const out = parse(await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-10' }, {}))
  expect(out.gross).toBe(66)
  expect(out.byMethod).toEqual({ CASH: 66 })
  expect(out.completedCount).toBe(1)
  expect(out.reservationPrepaymentsApplied).toBe(50)
  expect(out.totalsByCurrency[0]).toMatchObject({ currency: 'MXN', gross: 66, reservationPrepaymentsApplied: 50 })
})

it('🔴 «Deshacer llegada» otro día no resta dinero de ese día', async () => {
  baseCon([fila('OTHER', 'REFUND', -50, 'tender-anticipo')], 0)
  const out = parse(await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-11' }, {}))
  expect(out.gross).toBe(0)
  expect(out.byMethod).toEqual({})
  expect(out.completedCount).toBe(0)
  expect(out.reservationPrepaymentsApplied).toBe(0)
})

it('lo aplicado sólo cuenta cuentas vivas (una llegada deshecha no es venta)', async () => {
  baseCon([], 0)
  await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-10' }, {})
  const consulta = mockGroupBy.mock.calls.find(([a]) => json(a.where).includes('"systemKind":"RESERVATION_PREPAYMENT"'))
  expect(consulta).toBeDefined()
  expect(json(consulta![0].where)).toContain('"status":{"notIn":["CANCELLED","DELETED"]}')
})
