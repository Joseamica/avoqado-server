/**
 * sales_by_payment_method: returns BOTH grossCollected (tips-INCLUSIVE, net of
 * refunds, incl cancelled = the dashboard "Métodos de Pago" panel 1:1) and
 * netSales (sale value net of refunds, EXCL cancelled + EXCL tips), over a
 * venue-LOCAL window whose toDate day is fully included.
 *
 * 2026-07-03 fix (this file): the OLD net pass used includeRefunds:false, so a
 * field labeled "net of refunds" never subtracted them; and gross summed amount
 * only, so it did NOT match the tips-inclusive dashboard panel. Both corrected.
 * Regression preserved: the bare-date path used to drop the last day + shift ~6h.
 *
 * 2026-09-01: the tool no longer fetches rows — it asks Postgres for ONE row per
 * method (aggregatePaymentsByMethod). The mock therefore returns GROUPS
 * ({ method, amount, tips, count }), and the assertions on the filters/window are the
 * same ones that protected the row-based path.
 */
import { methodTotalsFromAggregates, registerSalesTools } from '../../../src/mcp/tools/sales'
import type { McpScope } from '../../../src/mcp/scope'

const mockPlanGate = jest.fn()
const mockFetch = jest.fn()
const mockLoads = jest.fn()

jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/services/legacy/mergedPayments.service', () => ({
  aggregatePaymentsByMethod: (...a: unknown[]) => mockFetch(...(a as [])),
  aggregateGiftCardLoads: (...a: unknown[]) => mockLoads(...(a as [])),
}))
jest.mock('@/mcp/chartData', () => ({ getVenueChartData: jest.fn() }))
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({
  computeSettlementProjection: jest.fn(),
  getSalesSummary: jest.fn(),
  flattenSalesSummaryForExport: jest.fn(),
  countSalesSummaryDetailRows: jest.fn(),
  fetchSalesSummaryDetailRows: jest.fn(),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v?: string) => (v ? { venueId: { in: [v] } } : { venueId: { in: ['v1'] } }),
    requirePermission: jest.fn(),
  }),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) },
    $queryRawUnsafe: jest.fn(async () => []), // sin encargos
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const scope = { staffId: 'staff-1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerSalesTools({ tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never, scope)
})
beforeEach(() => {
  jest.clearAllMocks()
  mockPlanGate.mockResolvedValue(null) // ADVANCED_REPORTS entitled
  mockLoads.mockResolvedValue({ amount: 0, count: 0 })
})

// ── Pure: one row per method from Postgres → same shape/order as summarizeByPaymentMethod ──
describe('methodTotalsFromAggregates', () => {
  it('sorts desc by total, folds tips only when asked, buckets an empty method as UNKNOWN, rounds to cents', () => {
    const rows = [
      { method: 'CASH', amount: 100.004, tips: 10, count: 3 },
      { method: 'CREDIT_CARD', amount: 150, tips: 0, count: 1 },
      { method: '', amount: 5, tips: 1, count: 1 },
    ]
    expect(methodTotalsFromAggregates(rows)).toEqual([
      { method: 'CREDIT_CARD', total: 150, count: 1 },
      { method: 'CASH', total: 100, count: 3 },
      { method: 'UNKNOWN', total: 5, count: 1 },
    ])
    expect(methodTotalsFromAggregates(rows, true).map(r => r.total)).toEqual([150, 110, 6])
  })

  it('ties are deterministic (GROUP BY has no order): alphabetical by method', () => {
    const a = methodTotalsFromAggregates([
      { method: 'DEBIT_CARD', amount: 50, tips: 0, count: 1 },
      { method: 'CASH', amount: 50, tips: 0, count: 1 },
    ])
    const b = methodTotalsFromAggregates([
      { method: 'CASH', amount: 50, tips: 0, count: 1 },
      { method: 'DEBIT_CARD', amount: 50, tips: 0, count: 1 },
    ])
    expect(a.map(r => r.method)).toEqual(['CASH', 'DEBIT_CARD'])
    expect(b).toEqual(a)
  })
})

describe('sales_by_payment_method — gross vs net, venue-local window', () => {
  it('denied when ADVANCED_REPORTS gate returns a message', async () => {
    mockPlanGate.mockResolvedValueOnce('Los reportes avanzados no...')
    const out = parse(await call('sales_by_payment_method', { venueId: 'v1', fromDate: '2026-06-02', toDate: '2026-06-15' }))
    expect(out.planRequired).toBe(true)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('runs TWO analytics passes and correctly labels gross (tips-incl, net of refunds) vs net sales', async () => {
    // Same group on BOTH passes (the mock controls each return): Postgres already summed
    // a sale of $100 + $15 tip and a partial refund of -$10 + -$2 tip (refunds are
    // negative rows) into ONE CASH row: amount 90, tips 13, count 2.
    const rows = [{ method: 'CASH', amount: 90, tips: 13, count: 2 }]
    mockFetch.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows)

    const out = parse(await call('sales_by_payment_method', { venueId: 'v1', fromDate: '2026-06-02', toDate: '2026-06-15' }))

    expect(mockFetch).toHaveBeenCalledTimes(2)
    // gross pass mirrors the dashboard panel: refunds subtracted (includeRefunds) + cancelled kept.
    expect(mockFetch.mock.calls[0][1]).toMatchObject({ includeRefunds: true, excludeCancelledOrders: false })
    // net pass MUST also include refunds so "net of refunds" actually subtracts them (the bug was false here).
    expect(mockFetch.mock.calls[1][1]).toMatchObject({ includeRefunds: true, excludeCancelledOrders: true })
    // both passes get real Date boundaries (not the buggy bare-date path)
    expect(mockFetch.mock.calls[0][1].fromDate).toBeInstanceOf(Date)
    const to = mockFetch.mock.calls[0][1].toDate as Date
    expect(to.getTime()).toBeGreaterThan((mockFetch.mock.calls[0][1].fromDate as Date).getTime())
    expect(to.toISOString()).toMatch(/59:59\.999Z$/) // whole last day included

    // gross is tips-INCLUSIVE and nets the refund: (100+15) + (-10-2) = 103
    expect(out.grossCollected.byMethod[0]).toMatchObject({ method: 'CASH', total: 103, count: 2 })
    // net is amount-only (tips excluded) and nets the refund: 100 + (-10) = 90
    expect(out.netSales.byMethod[0]).toMatchObject({ method: 'CASH', total: 90, count: 2 })
    // the whole point: gross > net by exactly the net tips (13), and net actually subtracted the refund
    expect(out.grossCollected.total - out.netSales.total).toBeCloseTo(13, 2)
    expect(out.window).toMatchObject({ timezone: 'America/Mexico_City' })
    expect(out.note).toMatch(/propinas/)
  })
})

describe('sales_by_payment_method — día de negocio (hz:117e7d39:D6)', () => {
  afterEach(() => jest.useRealTimers())

  it('🔴 «el 5» va de las 4:00 a. m. del 5 a las 3:59:59.999 del 6: cuenta el cobro de la 1:30 a. m. del 6', async () => {
    mockFetch.mockResolvedValue([])
    const out = parse(await call('sales_by_payment_method', { venueId: 'v1', fromDate: '2026-12-05', toDate: '2026-12-05' }))
    for (const [, filtros] of mockFetch.mock.calls) {
      expect((filtros.fromDate as Date).toISOString()).toBe('2026-12-05T10:00:00.000Z')
      expect((filtros.toDate as Date).toISOString()).toBe('2026-12-06T09:59:59.999Z')
    }
    expect(out.window).toEqual({ from: '2026-12-05T10:00:00.000Z', to: '2026-12-06T09:59:59.999Z', timezone: 'America/Mexico_City' })
  })

  it('sin fechas, a la 1:30 a. m. del 6: los 7 días de negocio anteriores y hoy de negocio (el 5)', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-06T07:30:00.000Z'), doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
    mockFetch.mockResolvedValue([])
    const out = parse(await call('sales_by_payment_method', { venueId: 'v1' }))
    expect(out.window).toEqual({ from: '2026-11-28T10:00:00.000Z', to: '2026-12-06T09:59:59.999Z', timezone: 'America/Mexico_City' })
  })
})

describe('sales_by_payment_method · tarjetas de regalo', () => {
  // r1 (Fix 1): grossCollected es la vista de DINERO (lo que entró: la carga de una tarjeta se queda en su método real y lo pagado
  // con saldo NO es dinero nuevo); netSales es la vista de VENTAS (sin la carga; lo pagado con saldo como GIFT_CARD).
  // Ejemplo del revisor: $300 en efectivo + $500 de una tarjeta vendida con tarjeta bancaria + $200 pagados con saldo.
  it('🔴 r1 · grossCollected = dinero ($300 CASH + $500 CREDIT_CARD, sin GIFT_CARD); netSales = ventas ($300 CASH + $200 GIFT_CARD)', async () => {
    mockFetch
      .mockResolvedValueOnce([
        { method: 'CASH', amount: 300, tips: 0, count: 1 },
        { method: 'CREDIT_CARD', amount: 500, tips: 0, count: 1 },
      ])
      .mockResolvedValueOnce([
        { method: 'CASH', amount: 300, tips: 0, count: 1 },
        { method: 'GIFT_CARD', amount: 200, tips: 0, count: 1 },
      ])
    mockLoads.mockResolvedValueOnce({ amount: 500, count: 1 })
    const out = parse(await call('sales_by_payment_method', { venueId: 'v1', fromDate: '2026-10-14', toDate: '2026-10-14' }))
    // Cada cifra pide SU vista: el dinero (gross) y las ventas (net).
    expect(mockFetch.mock.calls[0][2]).toBe('dinero')
    expect(mockFetch.mock.calls[1][2]).toBe('ventas')
    expect(out.grossCollected).toEqual({
      total: 800,
      byMethod: [
        { method: 'CREDIT_CARD', total: 500, count: 1 },
        { method: 'CASH', total: 300, count: 1 },
      ],
    })
    expect(out.netSales).toEqual({
      total: 500,
      byMethod: [
        { method: 'CASH', total: 300, count: 1 },
        { method: 'GIFT_CARD', total: 200, count: 1 },
      ],
    })
    expect(out.giftCardLoads).toEqual({ total: 500, count: 1 })
  })
})

// Está en el catálogo certificado: para quien no usa encargos no cambia ni una letra, tampoco en el orden de los campos.
it('🔴 sin encargos la respuesta es la de siempre, letra por letra (hz:57ef22f9)', async () => {
  mockFetch.mockResolvedValue([{ method: 'CASH', amount: 90, tips: 13, count: 2 }])
  const r = await call('sales_by_payment_method', { venueId: 'v1', fromDate: '2026-06-02', toDate: '2026-06-15' })
  const deSiempre = {
    venueId: 'v1',
    window: { from: '2026-06-02T10:00:00.000Z', to: '2026-06-16T09:59:59.999Z', timezone: 'America/Mexico_City' },
    grossCollected: { total: 103, byMethod: [{ method: 'CASH', total: 103, count: 2 }] },
    netSales: { total: 90, byMethod: [{ method: 'CASH', total: 90, count: 2 }] },
    giftCardLoads: { total: 0, count: 0 },
    note: 'grossCollected = todo lo que entró por método INCLUYENDO propinas, ya neteados los reembolsos (filas negativas) e incluyendo órdenes canceladas — cuadra 1:1 con el panel "Métodos de Pago" del dashboard. netSales = ventas netas: valor de venta menos reembolsos, SIN canceladas y SIN propinas. Tarjetas de regalo: grossCollected es dinero, así que la venta de una tarjeta se queda en el método con que se pagó y lo pagado con saldo no entra (no es dinero nuevo); netSales es venta, así que deja fuera la venta de tarjetas (va aparte en giftCardLoads) y muestra lo pagado con saldo como GIFT_CARD. Por eso, con tarjetas de regalo, la diferencia entre las dos cifras también incluye las tarjetas vendidas (sólo en grossCollected) y lo pagado con saldo (sólo en netSales).',
  }
  expect(r.content[0].text).toBe(JSON.stringify(deSiempre, null, 2))
})
