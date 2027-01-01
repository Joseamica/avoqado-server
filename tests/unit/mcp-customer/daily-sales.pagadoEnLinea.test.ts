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
import { sqlCuentaQueEsVenta } from '../../../src/services/dashboard/salesSummaryPoblacion'

const mockGroupBy = jest.fn()
const mockQueryRaw = jest.fn()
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
    $queryRawUnsafe: async () => [], // sin encargos
    payment: { groupBy: (...a: unknown[]) => mockGroupBy(...(a as [])) },
    $queryRaw: (...a: unknown[]) => mockQueryRaw(...(a as [])),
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
type Anticipo = { amount: number; cuentaEsVenta: boolean }
/**
 * La base contesta como Postgres: sin la marca que lo excluye, el grupo trae el anticipo (o su reverso); la suma de lo aplicado
 * trae todas las cuentas vivas salvo que pida la MISMA bandera de venta del panel (c3 #4).
 */
function baseCon(cobros: ReturnType<typeof fila>[], anticipos: Anticipo[]) {
  mockGroupBy.mockImplementation(async ({ by, where }: { by: string[]; where: unknown }) => {
    if (by.includes('tenderTypeId'))
      return json(where).includes('{"not":"RESERVATION_PREPAYMENT"}') ? cobros.filter(c => c.tenderTypeId !== 'tender-anticipo') : cobros
    // Un filtro de Prisma sólo ve «cuenta viva»: no sabe si la cuenta ya es venta.
    if (json(where).includes('"systemKind":"RESERVATION_PREPAYMENT"') && anticipos.length)
      return [{ venueId: 'v1', _sum: { amount: anticipos.reduce((s, x) => s + x.amount, 0) } }]
    return []
  })
  mockQueryRaw.mockImplementation(async (consulta: { sql: string }) => {
    if (!consulta.sql.includes("'RESERVATION_PREPAYMENT'")) return []
    const cuentan = consulta.sql.includes(sqlCuentaQueEsVenta('o')) ? anticipos.filter(a => a.cuentaEsVenta) : anticipos
    return cuentan.length ? [{ venueId: 'v1', aplicado: cuentan.reduce((s, a) => s + a.amount, 0) }] : []
  })
}

beforeEach(() => {
  mockGroupBy.mockReset()
  mockQueryRaw.mockReset()
  mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City', currency: 'MXN' })
})

it('🔴 el día de la llegada: lo cobrado no trae el anticipo y lo aplicado sale aparte', async () => {
  // Cuenta de $116: $50 los pagó la clienta en línea al reservar, $66 en efectivo al llegar.
  baseCon([fila('CASH', 'REGULAR', 66, null), fila('OTHER', 'REGULAR', 50, 'tender-anticipo')], [{ amount: 50, cuentaEsVenta: true }])
  const out = parse(await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-10' }, {}))
  expect(out.gross).toBe(66)
  expect(out.byMethod).toEqual({ CASH: 66 })
  expect(out.completedCount).toBe(1)
  expect(out.reservationPrepaymentsApplied).toBe(50)
  expect(out.totalsByCurrency[0]).toMatchObject({ currency: 'MXN', gross: 66, reservationPrepaymentsApplied: 50 })
})

it('🔴 «Deshacer llegada» otro día no resta dinero de ese día', async () => {
  baseCon([fila('OTHER', 'REFUND', -50, 'tender-anticipo')], [])
  const out = parse(await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-11' }, {}))
  expect(out.gross).toBe(0)
  expect(out.byMethod).toEqual({})
  expect(out.completedCount).toBe(0)
  expect(out.reservationPrepaymentsApplied).toBe(0)
})

it('🔴 una cuenta de $880 con $300 de anticipo que todavía debe ⇒ lo aplicado da 0, como el panel (c3 #4)', async () => {
  baseCon([fila('OTHER', 'REGULAR', 300, 'tender-anticipo')], [{ amount: 300, cuentaEsVenta: false }])
  const out = parse(await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-10' }, {}))
  expect(out.gross).toBe(0)
  expect(out.reservationPrepaymentsApplied).toBe(0)
  expect(out.totalsByCurrency[0]).toMatchObject({ reservationPrepaymentsApplied: 0 })
})

it('🔴 la misma cuenta ya cubierta ($580 en caja) ⇒ lo aplicado da 300', async () => {
  baseCon([fila('CASH', 'REGULAR', 580, null), fila('OTHER', 'REGULAR', 300, 'tender-anticipo')], [{ amount: 300, cuentaEsVenta: true }])
  const out = parse(await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-10' }, {}))
  expect(out.gross).toBe(580)
  expect(out.reservationPrepaymentsApplied).toBe(300)
})

it('lo aplicado: la bandera de venta del panel (una llegada deshecha o una cuenta que debe no es venta), en la ventana del día', async () => {
  baseCon([], [])
  await handlers.get('daily_sales')!({ venueId: 'v1', date: '2026-12-10' }, {})
  const consulta = mockQueryRaw.mock.calls.find(([c]) => c.sql.includes("'RESERVATION_PREPAYMENT'"))?.[0]
  expect(consulta).toBeDefined()
  expect(consulta.sql).toContain(sqlCuentaQueEsVenta('o'))
  expect(consulta.sql).toContain(`o.status NOT IN ('CANCELLED', 'DELETED')`)
  expect(consulta.sql).toContain(`p.status = 'COMPLETED'`)
  expect(consulta.values).toContain('v1')
})
