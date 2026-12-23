import {
  summarizeSales,
  rankTopProducts,
  rankTopStaff,
  rankCategories,
  mixConAreas,
  summarizeByPaymentMethod,
  rankChannels,
  summarizePeakHours,
  summarizeTipsByDay,
} from '../../../src/mcp/tools/sales'
import { auditTerminalConfig } from '../../../src/mcp/tools/terminals'

// Avoid ts-jest compiling the huge access.service graph (the tool modules import it
// transitively via the guard). The pure functions under test don't use it.
jest.mock('@/services/access/access.service', () => ({
  hasPermission: () => true,
  getUserAccess: jest.fn(),
  createAccessCache: jest.fn(() => ({})),
}))

describe('summarizeSales', () => {
  const rows = [
    { amount: 100, method: 'CASH', type: 'REGULAR', status: 'COMPLETED' },
    { amount: 200, method: 'CREDIT_CARD', type: 'REGULAR', status: 'COMPLETED' },
    { amount: 50, method: 'CASH', type: 'FAST', status: 'COMPLETED' },
    { amount: 999, method: 'CASH', type: 'REGULAR', status: 'FAILED' }, // excluded
  ]
  it('totals only COMPLETED payments', () => {
    const s = summarizeSales(rows)
    expect(s.completedCount).toBe(3)
    expect(s.gross).toBe(350)
  })
  it('breaks down by method and type', () => {
    const s = summarizeSales(rows)
    expect(s.byMethod.CASH).toBe(150)
    expect(s.byMethod.CREDIT_CARD).toBe(200)
    expect(s.byType.REGULAR).toBe(300)
    expect(s.byType.FAST).toBe(50)
  })
  it('handles empty', () => {
    expect(summarizeSales([])).toEqual({ completedCount: 0, gross: 0, byMethod: {}, byType: {}, byMerchantAccount: {} })
  })
  it('breaks down card payments by merchant account (skips cash/null)', () => {
    const s = summarizeSales([
      { amount: 200, method: 'CREDIT_CARD', type: 'REGULAR', status: 'COMPLETED', merchantAccountId: 'ma-A' },
      { amount: 300, method: 'DEBIT_CARD', type: 'REGULAR', status: 'COMPLETED', merchantAccountId: 'ma-A' },
      { amount: 100, method: 'CASH', type: 'REGULAR', status: 'COMPLETED', merchantAccountId: null },
    ])
    expect(s.byMerchantAccount).toEqual({ 'ma-A': 500 })
  })
  it('byMerchantAccount includes tips (bank-landing money); gross/byMethod stay amount-only', () => {
    const s = summarizeSales([
      { amount: 200, tipAmount: 30, method: 'CREDIT_CARD', type: 'REGULAR', status: 'COMPLETED', merchantAccountId: 'ma-A' },
      { amount: 100, tipAmount: null, method: 'DEBIT_CARD', type: 'REGULAR', status: 'COMPLETED', merchantAccountId: 'ma-A' },
    ])
    expect(s.byMerchantAccount).toEqual({ 'ma-A': 330 }) // 200+30 + 100+0
    expect(s.gross).toBe(300) // tips NOT in gross
    expect(s.byMethod.CREDIT_CARD).toBe(200) // nor in byMethod
  })
})

describe('auditTerminalConfig', () => {
  it('merges config.settings with configOverrides (override wins)', () => {
    const r = auditTerminalConfig({
      name: 'T1',
      serialNumber: 'A1',
      status: 'ACTIVE',
      config: { settings: { showCheckout: true, showQuickPayment: true } },
      configOverrides: { showQuickPayment: false },
      customerDisplayInverted: false,
    })
    expect(r.settings.showCheckout).toBe(true)
    expect(r.settings.showQuickPayment).toBe(false)
  })
  it('flags checkout-on / quickpay-off', () => {
    const r = auditTerminalConfig({
      name: 'T2',
      serialNumber: null,
      status: 'ACTIVE',
      config: { settings: { showCheckout: true, showQuickPayment: false } },
      configOverrides: null,
      customerDisplayInverted: false,
    })
    expect(r.flags).toContain('checkout_on_quickpay_off')
  })
  it('handles null config without throwing', () => {
    const r = auditTerminalConfig({
      name: 'T3',
      serialNumber: null,
      status: 'INACTIVE',
      config: null,
      configOverrides: null,
      customerDisplayInverted: true,
    })
    expect(r.flags).toEqual([])
    // The report echoes the flag verbatim; asserting it once keeps the field
    // from being a fixture value nothing ever reads.
    expect(r.customerDisplayInverted).toBe(true)
  })
})

describe('rankTopProducts', () => {
  const products = [
    { id: 'p1', name: 'Tacos', type: 'FOOD', quantity: 5, price: 30 },
    { id: 'p2', name: 'Carnitas', type: 'FOOD', quantity: 20, price: 120 },
    { id: 'p3', name: 'Agua', type: 'BEVERAGE', quantity: 12, price: 25 },
  ]
  it('ranks by units sold (desc) and reshapes to name/unitsSold/unitPrice/type', () => {
    const top = rankTopProducts(products)
    expect(top.map(p => p.name)).toEqual(['Carnitas', 'Agua', 'Tacos'])
    expect(top[0]).toEqual({ name: 'Carnitas', unitsSold: 20, unitPrice: 120, type: 'FOOD' })
  })
  it('applies the limit', () => {
    expect(rankTopProducts(products, 2).map(p => p.name)).toEqual(['Carnitas', 'Agua'])
  })
  it('does not mutate the input array', () => {
    const copy = [...products]
    rankTopProducts(products)
    expect(products).toEqual(copy)
  })
  it('handles empty', () => {
    expect(rankTopProducts([])).toEqual([])
  })
})

describe('rankTopStaff', () => {
  const rows = [
    { name: 'Ana', revenue: 1000, orders: 3, tips: 50, averageTicket: 333.3333 },
    { name: 'Beto', revenue: 3000, orders: 20, tips: 120, averageTicket: 150 },
    { name: 'Cata', revenue: 2000, orders: 8, tips: 80.126, averageTicket: 250 },
  ]
  it('ranks by revenue (desc) and applies the limit', () => {
    expect(rankTopStaff(rows, 2).map(s => s.name)).toEqual(['Beto', 'Cata'])
  })
  it('rounds money fields to 2 decimals', () => {
    expect(rankTopStaff([rows[0]])[0].averageTicket).toBe(333.33)
    expect(rankTopStaff([rows[2]])[0].tips).toBe(80.13)
  })
  it('passes name/orders through and does not mutate input', () => {
    const copy = JSON.parse(JSON.stringify(rows))
    const top = rankTopStaff(rows)
    expect(top.find(s => s.name === 'Beto')).toEqual({ name: 'Beto', revenue: 3000, orders: 20, tips: 120, averageTicket: 150 })
    expect(rows).toEqual(copy)
  })
  it('handles empty', () => {
    expect(rankTopStaff([])).toEqual([])
  })
})

describe('rankCategories', () => {
  const rows = [
    { category: 'Bebidas', revenue: 500.126, quantity: 40, percentage: 25.004 },
    { category: 'Tacos', revenue: 1500, quantity: 100, percentage: 75 },
  ]
  it('ranks by revenue (desc) and applies the limit', () => {
    const out = rankCategories(rows, 1)
    expect(out).toHaveLength(1)
    expect(out[0].category).toBe('Tacos')
  })
  it('rounds revenue + percentage to 2 decimals', () => {
    const [bebidas] = rankCategories([rows[0]])
    expect(bebidas.revenue).toBe(500.13)
    expect(bebidas.percentage).toBe(25)
    expect(bebidas.quantity).toBe(40)
  })
  it('handles empty', () => expect(rankCategories([])).toEqual([]))
})

// hz:5fad4f26:D1 — área de reportes en el mix por categoría.
describe('mixConAreas', () => {
  const rows = [
    { category: 'Bebidas calientes', revenue: 500, quantity: 20, percentage: 50 },
    { category: 'Bizcochero', revenue: 300, quantity: 30, percentage: 30 },
    { category: 'Francesero', revenue: 100, quantity: 10, percentage: 10 },
    { category: 'Souvenirs', revenue: 100, quantity: 2, percentage: 10 },
  ]
  // Nombre EXACTO de la categoría → su área (como lo arma `areasDelNegocio`).
  const areas = new Map([
    ['Bizcochero', 'Panadería'],
    ['Francesero', 'Panadería'],
    ['Bebidas calientes', 'Cafetería'],
  ])

  it('regresión: un negocio sin áreas recibe lo de siempre, sin campos nuevos', () => {
    const out = mixConAreas(rows, new Map(), 20)
    expect(out).toEqual({ categories: rankCategories(rows, 20) })
    expect(out).not.toHaveProperty('reportAreas')
    for (const c of out.categories) expect(Object.keys(c)).toEqual(['category', 'revenue', 'quantity', 'percentage'])
  })

  it('con áreas, cada categoría trae la suya (null = sin área) sin mover sus números', () => {
    const out = mixConAreas(rows, areas, 20)
    expect(out.categories.map(c => [c.category, c.reportArea])).toEqual([
      ['Bebidas calientes', 'Cafetería'],
      ['Bizcochero', 'Panadería'],
      ['Francesero', 'Panadería'],
      ['Souvenirs', null],
    ])
    expect(out.categories.map(({ reportArea: _a, ...resto }) => resto)).toEqual(rankCategories(rows, 20))
  })

  it('el total por área sale de TODAS las categorías aunque `limit` liste menos, con «sin área» al final', () => {
    const out = mixConAreas(rows, areas, 1)
    expect(out.categories).toHaveLength(1)
    expect(out.reportAreas).toEqual([
      { reportArea: 'Cafetería', revenue: 500, quantity: 20, percentage: 50, categories: 1 },
      { reportArea: 'Panadería', revenue: 400, quantity: 40, percentage: 40, categories: 2 },
      { reportArea: null, revenue: 100, quantity: 2, percentage: 10, categories: 1 },
    ])
  })

  it('el total por área suma lo que se ve en cada categoría (centavos enteros): dos de $1.004 dan $2.00', () => {
    const porPeso = [
      { category: 'Bizcochero', revenue: 1.004, quantity: 1, percentage: 50 },
      { category: 'Francesero', revenue: 1.004, quantity: 1, percentage: 50 },
    ]
    const out = mixConAreas(porPeso, areas, 20)
    expect(out.categories.map(c => c.revenue)).toEqual([1, 1])
    expect(out.reportAreas).toEqual([{ reportArea: 'Panadería', revenue: 2, quantity: 2, percentage: 100, categories: 2 }])
  })
  it('🔴 las ventas SIN categoría (el dato en null) van sin área y una categoría real «Sin categoría» conserva la suya; juntas, las primeras se enseñan «Ventas sin categoría»', () => {
    const filas = [
      { category: 'Sin categoría', revenue: 500, quantity: 5, percentage: 50 }, // una categoría del negocio que se llama así
      { category: null, revenue: 400, quantity: 4, percentage: 40 }, // un «Otro importe»
      { category: 'Bizcochero', revenue: 100, quantity: 1, percentage: 10 },
    ]
    const out = mixConAreas(
      filas,
      new Map([
        ['Sin categoría', 'Cafetería'],
        ['Bizcochero', 'Panadería'],
      ]),
      20,
    )

    expect(out.categories.map(c => [c.category, c.revenue, c.reportArea])).toEqual([
      ['Sin categoría', 500, 'Cafetería'],
      ['Ventas sin categoría', 400, null],
      ['Bizcochero', 100, 'Panadería'],
    ])
    expect(out.reportAreas!.map(a => [a.reportArea, a.revenue])).toEqual([
      ['Cafetería', 500],
      ['Panadería', 100],
      [null, 400],
    ])
  })

  it('sin una categoría real con ese nombre, las ventas sin categoría se enseñan «Sin categoría», como siempre', () => {
    const out = mixConAreas(
      [
        { category: 'Bizcochero', revenue: 100, quantity: 1, percentage: 20 },
        { category: null, revenue: 400, quantity: 4, percentage: 80 },
      ],
      new Map([['Bizcochero', 'Panadería']]),
      20,
    )

    expect(out.categories.map(c => [c.category, c.reportArea])).toEqual([
      ['Sin categoría', null],
      ['Bizcochero', 'Panadería'],
    ])
  })
})

describe('summarizeByPaymentMethod', () => {
  const payments = [
    { amount: 100, method: 'CASH' },
    { amount: 200, method: 'CREDIT_CARD' },
    { amount: 50.5, method: 'CASH' },
    { amount: 25, method: '' }, // empty method → UNKNOWN
  ]
  it('aggregates total + count per method', () => {
    const out = summarizeByPaymentMethod(payments)
    expect(out.find(m => m.method === 'CASH')).toEqual({ method: 'CASH', total: 150.5, count: 2 })
    expect(out.find(m => m.method === 'CREDIT_CARD')).toEqual({ method: 'CREDIT_CARD', total: 200, count: 1 })
    expect(out.find(m => m.method === 'UNKNOWN')).toEqual({ method: 'UNKNOWN', total: 25, count: 1 })
  })
  it('ranks methods by total (desc)', () => {
    expect(summarizeByPaymentMethod(payments).map(m => m.method)).toEqual(['CREDIT_CARD', 'CASH', 'UNKNOWN'])
  })
  it('accepts Decimal-like amounts (toString)', () => {
    const out = summarizeByPaymentMethod([{ amount: { toString: () => '99.99' }, method: 'CASH' }])
    expect(out[0].total).toBe(99.99)
  })
  it('handles empty', () => expect(summarizeByPaymentMethod([])).toEqual([]))
})

describe('rankChannels', () => {
  const rows = [
    { channel: 'TAKEOUT', revenue: 300.126, count: 12, percentage: 30.004 },
    { channel: 'DINE_IN', revenue: 700, count: 40, percentage: 70 },
  ]
  it('ranks by revenue (desc), limits, rounds revenue + percentage', () => {
    const out = rankChannels(rows, 1)
    expect(out).toHaveLength(1)
    expect(out[0].channel).toBe('DINE_IN')
  })
  it('rounds money + percentage, passes count through', () => {
    const [takeout] = rankChannels([rows[0]])
    expect(takeout.revenue).toBe(300.13)
    expect(takeout.percentage).toBe(30)
    expect(takeout.count).toBe(12)
  })
  it('handles empty', () => expect(rankChannels([])).toEqual([]))
})

describe('summarizePeakHours', () => {
  const rows = [
    { hour: 14, sales: 500.126, transactions: 20 },
    { hour: 9, sales: 200, transactions: 8 },
    { hour: 21, sales: 350, transactions: 15 },
  ]
  it('orders by hour ascending and rounds sales', () => {
    const out = summarizePeakHours(rows)
    expect(out.map(h => h.hour)).toEqual([9, 14, 21])
    expect(out.find(h => h.hour === 14)).toEqual({ hour: 14, sales: 500.13, transactions: 20 })
  })
  it('does not mutate input and handles empty', () => {
    const copy = JSON.parse(JSON.stringify(rows))
    summarizePeakHours(rows)
    expect(rows).toEqual(copy)
    expect(summarizePeakHours([])).toEqual([])
  })
})

describe('summarizeTipsByDay', () => {
  const tz = 'America/Mexico_City' // UTC-6, no DST → chosen times bucket the same either way
  const payments = [
    { createdAt: '2026-06-04T02:00:00.000Z', tips: [{ amount: 20 }] }, // 2026-06-03 local
    { createdAt: '2026-06-04T18:00:00.000Z', tips: [{ amount: 30 }] }, // 2026-06-04 local
    { createdAt: '2026-06-04T19:00:00.000Z', tips: [{ amount: 10.5 }] }, // 2026-06-04 local
    { createdAt: '2026-06-04T20:00:00.000Z', tips: [{ amount: 0 }] }, // no tip → skipped
  ]
  it('buckets tips by venue-local day, totals, and counts tipped txns only', () => {
    const r = summarizeTipsByDay(payments, tz)
    expect(r.total).toBe(60.5)
    expect(r.count).toBe(3)
    expect(r.byDay).toEqual([
      { date: '2026-06-03', tips: 20, count: 1 },
      { date: '2026-06-04', tips: 40.5, count: 2 },
    ])
  })
  it('treats null tip amounts as zero', () => {
    expect(summarizeTipsByDay([{ createdAt: '2026-06-04T18:00:00.000Z', tips: [{ amount: null }] }], tz)).toEqual({
      total: 0,
      count: 0,
      byDay: [],
    })
  })
  it('handles empty', () => expect(summarizeTipsByDay([], tz)).toEqual({ total: 0, count: 0, byDay: [] }))
})
