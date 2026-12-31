import { Prisma } from '@prisma/client'
import { registerPaymentTools, buildPaymentsSummary, conCostoPendiente, conCargasDeTarjetas } from '../../../src/mcp/tools/payments'
import type { McpScope } from '../../../src/mcp/scope'
import { TOOL_EFFECTS } from '../../../src/mcp/catalog'
import { DIRECTORY_TIERS } from '../../../src/mcp/directory/catalog'
import { MINDFORM_NEW_VENUE_ID } from '../../../src/services/legacy/qrPayments.legacy.service'
import logger from '../../../src/config/logger'

const mockVenueFind = jest.fn()
const mockQueryRaw = jest.fn()
const mockGroupBy = jest.fn()
const mockFindMany = jest.fn()
const mockCount = jest.fn()
const mockAggregate = jest.fn()
const mockRequirePermission = jest.fn()
const mockTienePermiso = jest.fn()
const mockFindByAmount = jest.fn()
const mockCfdiFind = jest.fn()
const mockPlanGate = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => {
      if (v === 'foreign') throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [v] } }
    },
    requirePermission: (...a: unknown[]) => mockRequirePermission(...a),
    tienePermiso: (...a: unknown[]) => mockTienePermiso(...a),
  }),
}))
// Task 12: la búsqueda por monto es de mentira; la factura usa la regla real (`invoiceStateOfOrders`) sobre `cfdi.findMany` de mentira.
jest.mock('@/services/dashboard/paymentByAmount.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/paymentByAmount.dashboard.service'),
  findPaymentsByAmount: (...a: unknown[]) => mockFindByAmount(...a),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...a) }))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: (...a: unknown[]) => mockVenueFind(...(a as [])) },
    payment: {
      groupBy: (...a: unknown[]) => mockGroupBy(...(a as [])),
      findMany: (...a: unknown[]) => mockFindMany(...(a as [])),
      count: (...a: unknown[]) => mockCount(...(a as [])),
      aggregate: (...a: unknown[]) => mockAggregate(...(a as [])),
    },
    cfdi: { findMany: (...a: unknown[]) => mockCfdiFind(...a) },
    $queryRaw: (...a: unknown[]) => mockQueryRaw(...a),
  },
}))

const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const schemas = new Map<
  string,
  Record<string, { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ message: string }> } } }>
>()
const descripciones = new Map<string, string>()
const scope = { staffId: 's1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (args: Record<string, unknown>) => handlers.get('list_payments')!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerPaymentTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        schemas.set(a[0] as string, a[2] as never)
        descripciones.set(a[0] as string, a[1] as string)
      },
    } as never,
    scope,
  )
})
beforeEach(() => {
  jest.clearAllMocks()
  mockCount.mockResolvedValue(0)
  mockAggregate.mockResolvedValue({ _sum: { amount: null }, _count: { _all: 0 } }) // sin ventas de tarjetas de regalo
  mockQueryRaw.mockResolvedValue([])
})

describe('buildPaymentsSummary (pure)', () => {
  it('splits modern refunds (COMPLETED+REFUND, negative) out of completed instead of netting them in', () => {
    const s = buildPaymentsSummary([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 3 }, _sum: { amount: 300, tipAmount: 30, feeAmount: 9, netAmount: 291 } },
      // modern refund: status COMPLETED, type REFUND, NEGATIVE — the bug netted this into completed
      { status: 'COMPLETED', type: 'REFUND', _count: { _all: 1 }, _sum: { amount: -50, tipAmount: -5, feeAmount: 0, netAmount: -50 } },
      { status: 'FAILED', type: 'REGULAR', _count: { _all: 2 }, _sum: { amount: 0, tipAmount: 0, feeAmount: 0, netAmount: 0 } },
    ] as never)
    expect(s.count).toBe(6)
    // completed = TRUE sales revenue — the refund did NOT pollute it
    expect(s.completed).toEqual({ count: 3, gross: 300, tips: 30, processorFees: 9, net: 291 })
    // refund split into its own line, kept NEGATIVE (money out)
    expect(s.refunds).toEqual({ count: 1, amount: -50, tips: -5 })
    // byStatus: COMPLETED shows sales only; a synthetic REFUND bucket carries the refund
    expect(s.byStatus.COMPLETED).toEqual({ count: 3, amount: 300, tips: 30 })
    expect(s.byStatus.REFUND).toEqual({ count: 1, amount: -50, tips: -5 })
    expect(s.byStatus.FAILED.count).toBe(2)
    // net collected reconciles: completed.gross + refunds.amount = 300 + (-50) = 250
    expect(s.completed.gross + s.refunds.amount).toBe(250)
  })

  it('also puts legacy REFUNDED+REGULAR rows in the refunds bucket', () => {
    const s = buildPaymentsSummary([
      { status: 'REFUNDED', type: 'REGULAR', _count: { _all: 1 }, _sum: { amount: -25, tipAmount: 0, feeAmount: 0, netAmount: -25 } },
    ] as never)

    expect(s.refunds).toEqual({ count: 1, amount: -25, tips: 0 })
    expect(s.byStatus.REFUND).toEqual({ count: 1, amount: -25, tips: 0 })
    expect(s.byStatus.REFUNDED).toBeUndefined()
  })

  // hz:2949dded:D3: un reembolso que falló no devolvió nada; su importe negativo tampoco se revuelve con el de los cobros fallidos.
  it('🔴 un reembolso que no se completó no suma en `refunds` ni en el redondeo: sale en su propio renglón de byStatus', () => {
    const s = buildPaymentsSummary([
      { status: 'COMPLETED', type: 'REFUND', _count: { _all: 1 }, _sum: { amount: -10, tipAmount: 0, cashRoundingAmount: -0.02 } },
      { status: 'FAILED', type: 'REFUND', _count: { _all: 1 }, _sum: { amount: -20, tipAmount: -2, cashRoundingAmount: 0.5 } },
      { status: 'PROCESSING', type: 'REFUND', _count: { _all: 1 }, _sum: { amount: -30, tipAmount: 0 } },
      { status: 'FAILED', type: 'REGULAR', _count: { _all: 1 }, _sum: { amount: 100, tipAmount: 0 } },
    ] as never)
    expect(s.count).toBe(4)
    expect(s.refunds).toEqual({ count: 1, amount: -10, tips: 0 })
    expect(s.cashRounding).toBe(-0.02)
    expect(s.byStatus).toEqual({
      REFUND: { count: 1, amount: -10, tips: 0 },
      REFUND_FAILED: { count: 1, amount: -20, tips: -2 },
      REFUND_PROCESSING: { count: 1, amount: -30, tips: 0 },
      FAILED: { count: 1, amount: 100, tips: 0 },
    })
  })

  it('accumulates multiple type rows under one status (groupBy status×type yields several)', () => {
    const s = buildPaymentsSummary([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 2 }, _sum: { amount: 200, tipAmount: 20, feeAmount: 6, netAmount: 194 } },
      { status: 'COMPLETED', type: 'FAST', _count: { _all: 1 }, _sum: { amount: 100, tipAmount: 10, feeAmount: 3, netAmount: 97 } },
    ] as never)
    // both COMPLETED rows sum together instead of the second overwriting the first
    expect(s.completed).toEqual({ count: 3, gross: 300, tips: 30, processorFees: 9, net: 291 })
    expect(s.byStatus.COMPLETED).toEqual({ count: 3, amount: 300, tips: 30 })
  })

  it('redondeo de efectivo: suma el ajuste de cobros y reembolsos (lo que entra en la fórmula del efectivo), no el de los fallidos', () => {
    const s = buildPaymentsSummary([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 2 }, _sum: { amount: 79.84, tipAmount: 0, cashRoundingAmount: 0.16 } },
      { status: 'COMPLETED', type: 'REFUND', _count: { _all: 1 }, _sum: { amount: -10, tipAmount: 0, cashRoundingAmount: -0.02 } },
      { status: 'FAILED', type: 'REGULAR', _count: { _all: 1 }, _sum: { amount: 5, tipAmount: 0, cashRoundingAmount: 0.5 } },
    ] as never)
    expect(s.cashRounding).toBe(0.14)
    expect(s.cashRoundingNote).toContain('cashRounding')
    // Sin redondeo, sin nota (el resumen de siempre).
    expect(buildPaymentsSummary([]).cashRounding).toBe(0)
    expect(buildPaymentsSummary([]).cashRoundingNote).toBeUndefined()
  })

  it('handles null sums (a status with rows but no money) without NaN', () => {
    const s = buildPaymentsSummary([
      {
        status: 'PENDING',
        type: 'REGULAR',
        _count: { _all: 0 },
        _sum: { amount: null, tipAmount: null, feeAmount: null, netAmount: null },
      },
    ] as never)
    expect(s.byStatus.PENDING).toEqual({ count: 0, amount: 0, tips: 0 })
    expect(s.completed.gross).toBe(0)
    expect(s.refunds).toEqual({ count: 0, amount: 0, tips: 0 })
  })
})

describe('list_payments', () => {
  it('rejects a venue outside the caller scope — no DB read (cross-tenant guard)', async () => {
    await expect(call({ venueId: 'foreign' })).rejects.toThrow('out of scope')
    expect(mockVenueFind).not.toHaveBeenCalled()
    expect(mockGroupBy).not.toHaveBeenCalled()
  })

  it('returns a per-status summary + recent payments for an in-scope venue, surfacing refunds', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 2 }, _sum: { amount: 200, tipAmount: 20, feeAmount: 6, netAmount: 194 } },
      { status: 'REFUNDED', type: 'REGULAR', _count: { _all: 1 }, _sum: { amount: -50, tipAmount: 0, feeAmount: 0, netAmount: -50 } },
    ])
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'pay1',
        status: 'REFUNDED',
        type: 'REGULAR',
        method: 'CREDIT_CARD',
        source: 'TPV',
        amount: -50,
        tipAmount: 0,
        feeAmount: 0,
        netAmount: -50,
        cardBrand: 'VISA',
        internationalityStatus: 'UNKNOWN',
        internationalitySource: 'LEGACY',
        issuerCountryCode: null,
        maskedPan: '4111******1111',
        processor: 'blumon',
        authorizationNumber: '502511',
        createdAt: new Date('2026-06-05T18:00:00Z'),
        processedBy: { firstName: 'Ana', lastName: 'López' },
        terminal: { name: 'Caja 1' },
        order: { orderNumber: 'A-1023' },
      },
    ])
    const out = parse(await call({ venueId: 'v1', status: 'all' }))
    expect(out.summary.byStatus.REFUND.count).toBe(1)
    expect(out.summary.refunds).toEqual({ count: 1, amount: -50, tips: 0 })
    expect(out.summary.completed.gross).toBe(200)
    expect(out.payments[0]).toMatchObject({
      id: 'pay1',
      status: 'REFUNDED',
      type: 'REGULAR',
      cardBrand: 'VISA',
      terminal: 'Caja 1',
      orderNumber: 'A-1023',
      processedBy: 'Ana López',
      internationalityShadow: {
        status: 'UNKNOWN',
        source: 'LEGACY',
        issuerCountryCode: null,
        authoritativeForMoney: false,
      },
    })
    // sensitive fields must NOT leak to the LLM vendor
    expect(out.payments[0].card).toBeUndefined()
    expect(out.payments[0].authorization).toBeUndefined()
    expect(JSON.stringify(out)).not.toContain('4111')
    expect(mockGroupBy).toHaveBeenCalledTimes(1)
    expect(mockFindMany).toHaveBeenCalledTimes(1)
  })

  // Redondeo de efectivo (27-nov): cada cobro dice su ajuste en PESOS con signo, nunca centavos; la venta sigue exacta.
  it('redondeo de efectivo: `cashRounding` en pesos con signo por cobro (0 si no hubo), pedido en el select', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([])
    const cobro = (id: string, cashRoundingAmount: unknown) => ({
      id,
      status: 'COMPLETED',
      type: 'REGULAR',
      method: 'CASH',
      source: 'APP',
      amount: new Prisma.Decimal('39.92'),
      tipAmount: new Prisma.Decimal('0'),
      cashRoundingAmount,
      feeAmount: null,
      netAmount: null,
      createdAt: new Date('2026-11-27T18:00:00Z'),
    })
    mockFindMany.mockResolvedValueOnce([
      cobro('arriba', new Prisma.Decimal('0.08')),
      cobro('abajo', new Prisma.Decimal('-0.42')),
      cobro('viejo', null),
    ])
    const out = parse(await call({ venueId: 'v1' }))
    expect(mockFindMany.mock.calls[0][0].select).toMatchObject({ cashRoundingAmount: true })
    expect(out.payments.map((p: { amount: number; cashRounding: number }) => [p.amount, p.cashRounding])).toEqual([
      [39.92, 0.08],
      [39.92, -0.42],
      [39.92, 0],
    ])
  })

  // Codex código r3 #2: el AGREGADO trae el redondeo de TODO el filtro (no sólo de las filas listadas). Con sólo efectivo, el cajón
  // suma 80.00. `list_payments` está en una tanda del MCP certificado: su descripción no se toca.
  it('🔴 redondeo de efectivo: dos ventas de 39.92/+0.08 con limit=1 ⇒ el agregado dice 0.16 y el cajón suma 80.00', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      {
        status: 'COMPLETED',
        type: 'REGULAR',
        _count: { _all: 2 },
        _sum: {
          amount: new Prisma.Decimal('79.84'),
          tipAmount: new Prisma.Decimal('0'),
          cashRoundingAmount: new Prisma.Decimal('0.16'),
          feeAmount: null,
          netAmount: null,
        },
      },
    ])
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'uno',
        status: 'COMPLETED',
        type: 'REGULAR',
        method: 'CASH',
        source: 'APP',
        amount: new Prisma.Decimal('39.92'),
        tipAmount: new Prisma.Decimal('0'),
        cashRoundingAmount: new Prisma.Decimal('0.08'),
        feeAmount: null,
        netAmount: null,
        createdAt: new Date('2026-11-27T18:00:00Z'),
      },
    ])
    const out = parse(await call({ venueId: 'v1', limit: 1 }))
    expect(mockGroupBy.mock.calls[0][0]._sum).toMatchObject({ cashRoundingAmount: true })
    expect(out.count).toBe(1)
    expect(out.summary.cashRounding).toBe(0.16)
    const { completed, refunds, cashRounding } = out.summary
    expect(Math.round((completed.gross + completed.tips + refunds.amount + refunds.tips + cashRounding) * 100) / 100).toBe(80)
    expect(out.summary.cashRoundingNote).toContain('cashRounding')
  })

  // Codex código r4 #1: sin filtro de método, el resumen mezcla medios. $40.00 en efectivo (39.92 + 0.08) y $100 con tarjeta: nada en la
  // respuesta puede llamar «efectivo» a $140; la nota sólo dice que el ajuste es de efectivo y cómo leerlo sin mezclar.
  it('🔴 redondeo de efectivo: $40.00 en efectivo + $100 con tarjeta ⇒ la nota no da una fórmula de efectivo que sume $140', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      {
        status: 'COMPLETED',
        type: 'REGULAR',
        _count: { _all: 2 },
        _sum: {
          amount: new Prisma.Decimal('139.92'),
          tipAmount: new Prisma.Decimal('0'),
          cashRoundingAmount: new Prisma.Decimal('0.08'),
          feeAmount: null,
          netAmount: null,
        },
      },
    ])
    const fila = (id: string, method: string, amount: string, cashRoundingAmount: string | null) => ({
      id,
      status: 'COMPLETED',
      type: 'REGULAR',
      method,
      source: 'APP',
      amount: new Prisma.Decimal(amount),
      tipAmount: new Prisma.Decimal('0'),
      cashRoundingAmount: cashRoundingAmount === null ? null : new Prisma.Decimal(cashRoundingAmount),
      feeAmount: null,
      netAmount: null,
      createdAt: new Date('2026-11-27T18:00:00Z'),
    })
    mockFindMany.mockResolvedValueOnce([fila('efectivo', 'CASH', '39.92', '0.08'), fila('tarjeta', 'CREDIT_CARD', '100.00', null)])
    const out = parse(await call({ venueId: 'v1' }))
    expect(out.summary.cashRounding).toBe(0.08)
    const nota: string = out.summary.cashRoundingNote
    expect(nota).toContain('CASH')
    expect(nota).not.toMatch(/completed\.gross\s*\+/)
    expect(nota).not.toMatch(/efectivo que entró/i)
    expect(JSON.stringify(out)).not.toMatch(/\b140(\.0+)?\b/)
  })

  // Codex código r5 #1: con method=cash, la máquina de efectivo también es CASH pero no está en el cajón. $40.00 de cajón (39.92 + 0.08)
  // y $100 de la máquina: nada puede sugerir $140 como cajón, ni mandar a filtrar por method=cash para obtenerlo.
  it('🔴 redondeo de efectivo: $40.00 de cajón + $100 de la máquina con method=cash ⇒ la nota manda a la herramienta de caja', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      {
        status: 'COMPLETED',
        type: 'REGULAR',
        _count: { _all: 2 },
        _sum: {
          amount: new Prisma.Decimal('139.92'),
          tipAmount: new Prisma.Decimal('0'),
          cashRoundingAmount: new Prisma.Decimal('0.08'),
          feeAmount: null,
          netAmount: null,
        },
      },
    ])
    const fila = (id: string, amount: string, cashRoundingAmount: string | null, source: string) => ({
      id,
      status: 'COMPLETED',
      type: 'REGULAR',
      method: 'CASH',
      source,
      amount: new Prisma.Decimal(amount),
      tipAmount: new Prisma.Decimal('0'),
      cashRoundingAmount: cashRoundingAmount === null ? null : new Prisma.Decimal(cashRoundingAmount),
      feeAmount: null,
      netAmount: null,
      createdAt: new Date('2026-11-27T18:00:00Z'),
    })
    mockFindMany.mockResolvedValueOnce([fila('cajon', '39.92', '0.08', 'APP'), fila('maquina', '100.00', null, 'DESKTOP')])
    const out = parse(await call({ venueId: 'v1', method: 'cash' }))
    const nota: string = out.summary.cashRoundingNote
    expect(nota).not.toMatch(/method\s*=\s*cash/i)
    expect(nota).toMatch(/máquina de efectivo/)
    expect(nota).toContain('get_cash_drawer_status')
    expect(nota).toContain('cash_closeout')
    expect(JSON.stringify(out)).not.toMatch(/\b140(\.0+)?\b/)
  })

  // D3 (10-nov-2026) · Codex r1-4: la respuesta dice si la clasificación por país DECIDIÓ la tarifa de ese cobro.
  it('D3: `authoritativeForMoney` es true sólo desde la versión 2 y con país conocido; lo viejo y lo UNKNOWN siguen siendo observación', async () => {
    const fila = (id: string, extra: Record<string, unknown>) => ({
      id,
      status: 'COMPLETED',
      type: 'REGULAR',
      method: 'CREDIT_CARD',
      source: 'TPV',
      amount: 100,
      tipAmount: 0,
      feeAmount: 3,
      netAmount: 97,
      cardBrand: 'VISA',
      processor: 'angelpay',
      createdAt: new Date('2026-11-10T18:00:00Z'),
      processedBy: null,
      terminal: null,
      order: null,
      ...extra,
    })
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([])
    mockFindMany.mockResolvedValueOnce([
      fila('decidio', {
        internationalityStatus: 'INTERNATIONAL',
        internationalitySource: 'EMV_5F28',
        issuerCountryCode: '840',
        internationalityClassificationVersion: 2,
      }),
      fila('vieja', {
        internationalityStatus: 'INTERNATIONAL',
        internationalitySource: 'EMV_5F28',
        issuerCountryCode: '840',
        internationalityClassificationVersion: 1,
      }),
      fila('sin-pais', {
        internationalityStatus: 'UNKNOWN',
        internationalitySource: 'LEGACY',
        issuerCountryCode: null,
        internationalityClassificationVersion: 2,
      }),
      fila('solo-procesador', {
        internationalityStatus: 'INTERNATIONAL',
        internationalitySource: 'PROCESSOR',
        issuerCountryCode: 'US',
        internationalityClassificationVersion: 2,
      }),
      fila('bin-verificado', {
        internationalityStatus: 'DOMESTIC',
        internationalitySource: 'BIN_REGISTRY',
        issuerCountryCode: '484',
        internationalityClassificationVersion: 2,
      }),
    ])
    const out = parse(await call({ venueId: 'v1', status: 'all' }))
    const porId = Object.fromEntries(out.payments.map((p: any) => [p.id, p.internationalityShadow.authoritativeForMoney]))
    expect(porId).toEqual({ decidio: true, vieja: false, 'sin-pais': false, 'solo-procesador': false, 'bin-verificado': true })
  })

  it('status=refunded matches both modern and legacy refunds and exposes payment type', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([])
    mockFindMany.mockResolvedValueOnce([
      {
        id: 'refund-modern',
        status: 'COMPLETED',
        type: 'REFUND',
        method: 'CREDIT_CARD',
        source: 'TPV',
        amount: -50,
        tipAmount: -5,
        feeAmount: 0,
        netAmount: -50,
        cardBrand: 'VISA',
        processor: 'blumon',
        createdAt: new Date('2026-06-05T18:00:00Z'),
        processedBy: null,
        terminal: null,
        order: { orderNumber: 'A-1023' },
      },
    ])

    const out = parse(await call({ venueId: 'v1', status: 'refunded' }))
    const groupWhere = mockGroupBy.mock.calls[0][0].where
    const listArgs = mockFindMany.mock.calls[0][0]

    expect(groupWhere.OR).toEqual([{ type: 'REFUND', status: 'COMPLETED' }, { status: 'REFUNDED' }])
    expect(listArgs.where.OR).toEqual([{ type: 'REFUND', status: 'COMPLETED' }, { status: 'REFUNDED' }])
    expect(listArgs.select.type).toBe(true)
    expect(out.payments[0]).toMatchObject({ id: 'refund-modern', status: 'COMPLETED', type: 'REFUND' })
  })

  it('status=completed excludes modern refund rows', async () => {
    mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([])
    mockFindMany.mockResolvedValueOnce([])

    await call({ venueId: 'v1', status: 'completed' })

    // Un cobro viejo sin tipo (NULL) también es venta: `not` a secas lo escondía (hz:2949dded:D5).
    const ventas = { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] }
    expect(mockGroupBy.mock.calls[0][0].where).toMatchObject(ventas)
    expect(mockFindMany.mock.calls[0][0].where).toMatchObject(ventas)
  })
})

describe('Codex R1 · P2: el costo PENDIENTE (Payment nacido del webhook) se declara, no se publica como definitivo', () => {
  it('conCostoPendiente (pura): cuenta los pendientes y marca el neto como provisional sólo si hay alguno', () => {
    const base = buildPaymentsSummary([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 2 }, _sum: { amount: 200, tipAmount: 0, feeAmount: 3, netAmount: 197 } },
    ] as never)
    expect(conCostoPendiente(base, 0).completed).toMatchObject({ count: 2, net: 197, costPendingCount: 0, netProvisional: false })
    expect(conCostoPendiente(base, 1).completed).toMatchObject({ count: 2, net: 197, costPendingCount: 1, netProvisional: true })
    // Un conteo ilegible (mock viejo, NaN) nunca se publica como número: cae a 0 y no provisional.
    expect(conCostoPendiente(base, Number.NaN).completed).toMatchObject({ costPendingCount: 0, netProvisional: false })
  })

  it('list_payments cuenta los COMPLETED con `costPending` en la base (mismo `where` del listado) y lo expone en el resumen', async () => {
    mockVenueFind.mockResolvedValue({ id: 'v1', timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 3 }, _sum: { amount: 300, tipAmount: 0, feeAmount: 0, netAmount: 300 } },
    ])
    mockFindMany.mockResolvedValueOnce([])
    mockCount.mockResolvedValueOnce(2)

    const r = parse(await call({ venueId: 'v1', from: '2026-09-01', to: '2026-09-13' }))

    expect(mockCount).toHaveBeenCalledTimes(1)
    // El MISMO filtro que el resumen (en `AND`, no encima): con `status=failed` no anuncia pendientes que la respuesta no trae, y sin la
    // misma ventana contaría los de otros días (hz:2949dded:D5).
    expect(mockCount.mock.calls[0][0].where.AND).toEqual([
      mockGroupBy.mock.calls[0][0].where,
      { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
      { processorData: { path: ['costPending'], equals: true } },
    ])
    expect(r.summary.completed).toMatchObject({ count: 3, net: 300, costPendingCount: 2, netProvisional: true })
  })

  // Codex R12-16: el agregado dice cuántos netos son provisionales, pero no CUÁLES. Cada fila lleva su propio `costPending`
  // (y `feeProvisional`): una fila «$100 / fee $0» convergida y otra que sigue esperando se distinguen una por una.
  it('list_payments marca POR PAGO cuál sigue con el costo pendiente (fee/net provisionales) y cuál ya convergió', async () => {
    mockVenueFind.mockResolvedValue({ id: 'v1', timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 2 }, _sum: { amount: 200, tipAmount: 0, feeAmount: 3, netAmount: 197 } },
    ])
    const fila = (id: string, feeAmount: number, netAmount: number, processorData: unknown) => ({
      id,
      status: 'COMPLETED',
      type: 'REGULAR',
      method: 'CREDIT_CARD',
      source: 'TPV',
      amount: 100,
      tipAmount: 0,
      feeAmount,
      netAmount,
      cardBrand: 'VISA',
      internationalityStatus: null,
      internationalitySource: null,
      issuerCountryCode: null,
      processor: 'angelpay',
      createdAt: new Date('2026-09-13T12:00:00Z'),
      processedBy: null,
      terminal: null,
      order: { orderNumber: 'ORD-1' },
      processorData,
    })
    mockFindMany.mockResolvedValueOnce([
      fila('pendiente', 0, 100, { costPending: true, pricing: {} }),
      fila('convergido', 3, 97, { costPending: false, pricing: {} }),
      fila('legacy', 0, 100, null),
    ])
    mockCount.mockResolvedValueOnce(1)

    const r = parse(await call({ venueId: 'v1', from: '2026-09-01', to: '2026-09-13' }))

    // La selección pide `processorData` (de ahí sale la marca), pero la salida NO lo expone entero: sólo la marca.
    expect(mockFindMany.mock.calls[0][0].select).toMatchObject({ processorData: true })
    const porId = Object.fromEntries(r.payments.map((p: { id: string }) => [p.id, p]))
    expect(porId.pendiente).toMatchObject({ processorFee: 0, net: 100, costPending: true, feeProvisional: true })
    expect(porId.convergido).toMatchObject({ processorFee: 3, net: 97, costPending: false, feeProvisional: false })
    expect(porId.legacy).toMatchObject({ processorFee: 0, net: 100, costPending: false, feeProvisional: false })
    expect(porId.pendiente).not.toHaveProperty('processorData')
  })
})

// Pendientes 1a · tarea 1: la lista de cobros es dinero (la venta de tarjetas de regalo se queda), pero su resumen dice cuánto del bruto es eso.
describe('list_payments · tarjetas de regalo vendidas dentro del bruto', () => {
  const base = () =>
    buildPaymentsSummary([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 3 }, _sum: { amount: 1000, tipAmount: 0, feeAmount: 0, netAmount: 1000 } },
    ])

  it('conCargasDeTarjetas (pura): con alguna carga dice cuántas y cuánto, y la nota; sin ninguna, ceros y sin nota', () => {
    const con = conCargasDeTarjetas(base(), { count: 1, amount: 500 })
    expect(con.giftCardLoads).toEqual({ count: 1, amount: 500 })
    // Dice lo que de verdad cuenta: TODO cobro de cuentas de tarjetas (abonos incluidos), antes de sus devoluciones.
    expect(con.note).toBe(
      'completed.gross incluye $500.00 cobrados en cuentas de tarjetas de regalo (abonos incluidos; sus devoluciones van en refunds); eso no es venta.',
    )
    // El monto, con el formateador de pesos del resto del MCP (separador de miles).
    expect(conCargasDeTarjetas(base(), { count: 2, amount: 1500 }).note).toContain('$1,500.00')
    expect(con.completed.gross).toBe(1000) // el bruto es dinero: no se toca

    const sin = conCargasDeTarjetas(base(), { count: 0, amount: 0 })
    expect(sin.giftCardLoads).toEqual({ count: 0, amount: 0 })
    expect(sin).not.toHaveProperty('note')
    // Un conteo ilegible nunca se publica como número.
    expect(conCargasDeTarjetas(base(), { count: Number.NaN, amount: 50 }).giftCardLoads).toEqual({ count: 0, amount: 0 })
  })

  it('list_payments agrega las cargas con el MISMO filtro del listado y sólo de cuentas de tarjetas (COMPLETED, no reembolsos)', async () => {
    mockVenueFind.mockResolvedValue({ id: 'v1', timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValueOnce([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 3 }, _sum: { amount: 1000, tipAmount: 0, feeAmount: 0, netAmount: 1000 } },
    ])
    mockFindMany.mockResolvedValueOnce([])
    mockAggregate.mockResolvedValueOnce({ _sum: { amount: 500 }, _count: { _all: 1 } })

    const r = parse(await call({ venueId: 'v1' }))

    expect(r.summary.giftCardLoads).toEqual({ count: 1, amount: 500 })
    expect(r.summary.note).toContain('$500.00')
    expect(r.summary.completed.gross).toBe(1000)
    const { where } = mockAggregate.mock.calls[0][0]
    expect(where.AND[0]).toEqual(mockGroupBy.mock.calls[0][0].where) // el mismo filtro que el resumen
    expect(where.AND.slice(1)).toEqual([
      { status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] },
      { order: { items: { some: { giftCardId: { not: null } } } } },
    ])
  })
})

// Task 12 (la B, MCP en sync): la tool de C2 + C7, sólo en el modo libre.
describe('find_payment_by_amount', () => {
  const find = (args: Record<string, unknown>) => handlers.get('find_payment_by_amount')!(args, {})
  const row = (over: Record<string, unknown> = {}) => ({
    createdAt: new Date('2026-11-01T20:05:00Z'),
    amount: new Prisma.Decimal('800.00'),
    tipAmount: new Prisma.Decimal('50.00'),
    method: 'CREDIT_CARD',
    cardBrand: 'VISA',
    last4: '4242',
    tenderSystemKind: null,
    status: 'COMPLETED',
    orderId: 'ord-secret-1',
    ...over,
  })
  it('find_payment_by_amount is registered, read-only and outside the certified catalog', () => {
    expect(handlers.has('find_payment_by_amount')).toBe(true)
    expect(TOOL_EFFECTS.find_payment_by_amount).toBe('read')
    expect(DIRECTORY_TIERS.flatMap(tier => [...tier.tools])).not.toContain('find_payment_by_amount')
  })

  it('rejects a venue out of scope before reading, and asks for payments:read', async () => {
    await expect(find({ venueId: 'foreign', amount: 850 })).rejects.toThrow('out of scope')
    mockRequirePermission.mockImplementationOnce(() => {
      throw new Error('Missing permission payments:read for venue v1')
    })
    await expect(find({ venueId: 'v1', amount: 850 })).rejects.toThrow('payments:read')
    expect(mockRequirePermission).toHaveBeenCalledWith('payments:read', 'v1')
    expect(mockVenueFind).not.toHaveBeenCalled()
    expect(mockFindByAmount).not.toHaveBeenCalled()
    expect(mockCfdiFind).not.toHaveBeenCalled()
  })

  it('passes the venue, the exact amount and one day, and returns pesos and the card brand without any card digit or reference', async () => {
    mockTienePermiso.mockReturnValue(false) // sin facturas: el campo no viene
    // El día que cambia la hora en Tijuana: 1-nov-2026 dura 25 h (PDT → PST) y 8-mar-2026 dura 23 h (PST → PDT). La zona del PROCESO no
    // cambia dentro de jest (`process.env.TZ` va en un sandbox): este archivo se corre con TZ=UTC (producción), TZ=America/Tijuana y
    // TZ=America/Santiago, que se salta la medianoche del 6-sep-2026 (00:00 → 01:00): un día armado con la medianoche del proceso se
    // corre una hora ahí.
    // Día de NEGOCIO (hz:117e7d39:D6), de 4:00 a. m. a 3:59:59.999 a. m.: en Tijuana la hora repetida del 1-nov (2:00 → 1:00) es del día
    // de negocio del 31-oct (25 h) y la saltada del 8-mar (2:00 → 3:00), del 7-mar (23 h).
    const days = [
      {
        tz: 'America/Tijuana',
        date: '2026-10-31',
        from: '2026-10-31T11:00:00.000Z',
        to: '2026-11-01T11:59:59.999Z',
        hours: 25,
        at: '2026-10-31T20:05:00Z',
        time: '13:05',
      },
      {
        tz: 'America/Tijuana',
        date: '2026-03-07',
        from: '2026-03-07T12:00:00.000Z',
        to: '2026-03-08T10:59:59.999Z',
        hours: 23,
        at: '2026-03-07T20:05:00Z',
        time: '12:05',
      },
      {
        tz: 'America/Mexico_City',
        date: '2026-09-06',
        from: '2026-09-06T10:00:00.000Z',
        to: '2026-09-07T09:59:59.999Z',
        hours: 24,
        at: '2026-09-06T20:05:00Z',
        time: '14:05',
      },
    ]
    for (const day of days) {
      mockFindByAmount.mockClear()
      mockVenueFind.mockResolvedValueOnce({ timezone: day.tz })
      mockFindByAmount.mockResolvedValueOnce({ total: 1, rows: [row({ createdAt: new Date(day.at) })] })
      const out = parse(await find({ venueId: 'v1', amount: 850.5, date: day.date }))
      const [venueId, input] = mockFindByAmount.mock.calls[0]
      expect(venueId).toBe('v1')
      expect(input.amount.toFixed(2)).toBe('850.50')
      expect(input.take).toBe(5)
      expect(input.windows).toHaveLength(1)
      expect(input.windows[0].from.toISOString()).toBe(day.from)
      expect(input.windows[0].to.toISOString()).toBe(day.to)
      expect(Math.round((input.windows[0].to - input.windows[0].from) / 3_600_000)).toBe(day.hours)
      // Pesos como números, la hora de la sucursal; sin id del cobro, de la venta, folio ni referencia.
      expect(out).toEqual({
        amount: 850.5,
        date: day.date,
        total: 1,
        payments: [{ time: day.time, amount: 800, tip: 50, method: 'CREDIT_CARD', cardBrand: 'VISA', status: 'COMPLETED' }],
      })
      expect(JSON.stringify(out)).not.toContain('ord-secret')
      // Como `list_payments`: la marca sí, ningún dígito de la tarjeta (ni los últimos 4) va al proveedor de IA.
      for (const field of ['last4', 'maskedPan', 'cardNumber', 'pan', 'bin']) expect(out.payments[0]).not.toHaveProperty(field)
      expect(JSON.stringify(out)).not.toContain('4242')
    }
  })

  it('without date it searches today in the venue timezone, not in the process timezone', async () => {
    mockTienePermiso.mockReturnValue(false)
    // 06:30 UTC del 2-nov = 22:30 del 1-nov en Tijuana: «hoy» es el 1-nov.
    jest.useFakeTimers({ now: new Date('2026-11-02T06:30:00Z') })
    try {
      mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Tijuana' })
      mockFindByAmount.mockResolvedValueOnce({ total: 0, rows: [] })
      const out = parse(await find({ venueId: 'v1', amount: 850 }))
      expect(out).toEqual({ amount: 850, date: '2026-11-01', total: 0, payments: [] })
      expect(mockFindByAmount.mock.calls[0][1].windows[0].from.toISOString()).toBe('2026-11-01T12:00:00.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  it('🔴 sin fecha a la 1:30 a. m. del 6 (CDMX) busca en el día de negocio del 5, que incluye el cobro de la 1:30 (hz:117e7d39:D6)', async () => {
    mockTienePermiso.mockReturnValue(false)
    jest.useFakeTimers({ now: new Date('2026-12-06T07:30:00Z') })
    try {
      mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
      mockFindByAmount.mockResolvedValueOnce({ total: 0, rows: [] })
      const out = parse(await find({ venueId: 'v1', amount: 850 }))
      expect(out.date).toBe('2026-12-05')
      const [ventana] = mockFindByAmount.mock.calls[0][1].windows
      expect([ventana.from.toISOString(), ventana.to.toISOString()]).toEqual(['2026-12-05T10:00:00.000Z', '2026-12-06T09:59:59.999Z'])
    } finally {
      jest.useRealTimers()
    }
  })

  it('rejects impossible dates and amounts out of range before reading', () => {
    const shape = schemas.get('find_payment_by_amount')!
    expect(shape.date.safeParse('2026-02-28').success).toBe(true)
    const feb30 = shape.date.safeParse('2026-02-30')
    expect(feb30.success).toBe(false)
    expect(feb30.error!.issues[0].message).toBe('Esa fecha no existe')
    expect(shape.date.safeParse('2026-13-40').success).toBe(false)
    expect(shape.date.safeParse('2026-2-3').success).toBe(false)
    expect(shape.amount.safeParse(0).success).toBe(false)
    expect(shape.amount.safeParse(10_000_000).success).toBe(false)
    expect(shape.amount.safeParse(9_999_999.99).success).toBe(true)
    // Más de 2 decimales se rechaza: 0.004 no se vuelve una búsqueda de $0.00, ni 850.505 una de $850.51.
    expect(shape.amount.safeParse(0.004).success).toBe(false)
    expect(shape.amount.safeParse(850.505).success).toBe(false)
    expect(shape.amount.safeParse(850.5).success).toBe(true)
    expect(shape.amount.safeParse(0.01).success).toBe(true)
  })

  it('invoice comes only with orders:read, cfdi:view and the CFDI feature; without any of them the field is absent and no invoice is read', async () => {
    const rows = [row({ orderId: 'o1' }), row({ orderId: 'o2' }), row({ orderId: 'o3' }), row({ orderId: 'o1' })]
    const ask = async (perms: string[], gate: string | null, found = { total: rows.length, rows }) => {
      jest.clearAllMocks()
      mockTienePermiso.mockImplementation((p: string, v: string) => v === 'v1' && perms.includes(p))
      mockPlanGate.mockResolvedValue(gate)
      mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
      mockFindByAmount.mockResolvedValueOnce(found)
      mockCfdiFind.mockResolvedValue([
        { orderId: 'o1', id: 'c1', replacesCfdiId: null, status: 'STAMPED', cancelStatus: null },
        { orderId: 'o2', id: 'c2', replacesCfdiId: null, status: 'STAMPED', cancelStatus: 'REQUESTED' },
      ])
      return parse(await find({ venueId: 'v1', amount: 850, date: '2026-11-17' }))
    }

    const all = await ask(['orders:read', 'cfdi:view'], null)
    expect(all.payments.map((p: { invoice: string }) => p.invoice)).toEqual(['VIGENTE', 'EN_CANCELACION', 'NONE', 'VIGENTE'])
    expect(mockCfdiFind).toHaveBeenCalledTimes(1)
    expect(mockCfdiFind.mock.calls[0][0].where).toMatchObject({ venueId: 'v1', orderId: { in: ['o1', 'o2', 'o3'] } })
    expect(mockPlanGate).toHaveBeenCalledWith('v1', 'CFDI', expect.any(String))
    expect(JSON.stringify(all)).not.toMatch(/c1|c2|o1|o2|o3/)

    const plan = 'La facturación no está incluida en el plan actual de este local (requiere CFDI).'
    const sixRows = { total: 6, rows: [row(), row(), row(), row(), row()] }
    for (const [perms, gate, found] of [
      [['cfdi:view'], null, undefined],
      [['orders:read'], null, undefined],
      [['orders:read', 'cfdi:view'], plan, undefined],
      [['orders:read', 'cfdi:view'], null, sixRows], // más de 5: no se lee ninguna factura (C7)
    ] as Array<[string[], string | null, typeof sixRows | undefined]>) {
      const out = await ask(perms, gate, found)
      expect(out.payments.length).toBeGreaterThan(0)
      for (const p of out.payments) expect(p).not.toHaveProperty('invoice')
      expect(mockCfdiFind).not.toHaveBeenCalled()
    }
  })

  it('if the plan gate throws, the payments are still listed without invoice, and only the error name is logged', async () => {
    class PoolTimeout extends Error {
      name = 'PoolTimeout'
    }
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger)
    try {
      mockTienePermiso.mockReturnValue(true)
      mockPlanGate.mockRejectedValueOnce(new PoolTimeout('timeout postgres://user:secreto@db/av'))
      mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
      mockFindByAmount.mockResolvedValueOnce({ total: 2, rows: [row({ orderId: 'o1' }), row({ orderId: 'o2' })] })
      const out = parse(await find({ venueId: 'v1', amount: 850, date: '2026-11-17' }))
      expect(out.total).toBe(2)
      expect(out.payments).toHaveLength(2)
      for (const p of out.payments) expect(p).not.toHaveProperty('invoice')
      expect(mockCfdiFind).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      const logged = JSON.stringify(warn.mock.calls[0])
      expect(logged).toContain('PoolTimeout')
      expect(logged).not.toMatch(/secreto|postgres|timeout/)
    } finally {
      warn.mockRestore()
    }
  })

  it('says it does not include the old system QR payments only for the bridge venue', async () => {
    mockTienePermiso.mockReturnValue(false)
    for (const [venueId, note] of [
      [MINDFORM_NEW_VENUE_ID, 'No incluye los cobros QR del sistema anterior.'],
      ['v1', undefined],
    ] as Array<[string, string | undefined]>) {
      mockVenueFind.mockResolvedValueOnce({ timezone: 'America/Mexico_City' })
      mockFindByAmount.mockResolvedValueOnce({ total: 0, rows: [] })
      const out = parse(await find({ venueId, amount: 850, date: '2026-11-17' }))
      expect(out.note).toBe(note)
    }
  })
})

describe('payments_by_device — día de negocio (hz:117e7d39:D6)', () => {
  it('el «5 dic» va de las 4:00 del 5 a las 3:59:59.999 del 6: la venta de la 1:30 del 6 cuenta el 5', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockQueryRaw.mockResolvedValue([])
    const out = parse(await handlers.get('payments_by_device')!({ venueId: 'v1', fromDate: '2026-12-05', toDate: '2026-12-05' }, {}))
    expect(out.window).toEqual({ from: '2026-12-05T10:00:00.000Z', to: '2026-12-06T09:59:59.999Z', timezone: 'America/Mexico_City' })
    // El SQL recibe ese mismo rango (la venta de las 07:30Z del 6 queda dentro).
    const valores: unknown[] = (mockQueryRaw.mock.calls[0] as unknown[]).flatMap(arg => (arg as { values?: unknown[] })?.values ?? [])
    const fechas = valores.filter((x): x is Date => x instanceof Date)
    expect(fechas.map(d => d.toISOString())).toEqual(['2026-12-05T10:00:00.000Z', '2026-12-06T09:59:59.999Z'])
  })
})

// hz:fa9494ad:D14 (hallazgo #10): el check-in desde la tablet estampa su aparato en «Pagado en línea»; ese dinero no lo cobró ningún
// aparato (se pagó al reservar), así que no cuenta en ninguna fila.
describe('payments_by_device — «Pagado en línea» no es de ningún aparato (hz:fa9494ad:D14)', () => {
  it('🔴 el SQL deja fuera el anticipo y la descripción lo dice', async () => {
    const { sqlPaymentIsNotReservationPrepayment } = jest.requireActual('@/services/reservation/reservationPrepaymentMarks')
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockQueryRaw.mockResolvedValue([])
    await handlers.get('payments_by_device')!({ venueId: 'v1' }, {})
    const [cadenas, ...valores] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]]
    const sql = [...cadenas, ...valores.map(v => (v as { sql?: string })?.sql ?? '')].join(' ')
    expect(sql).toContain(sqlPaymentIsNotReservationPrepayment('p').sql)
    expect(descripciones.get('payments_by_device')).toContain('Pagado en línea')
  })
})

describe('list_payments y list_refunds — «Pagado en línea» no es dinero que se movió (hz:fa9494ad:D14)', () => {
  const { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } = jest.requireActual('@/services/reservation/reservationPrepaymentMarks')
  const filaDePago = (o: Record<string, unknown>) => ({
    id: 'p',
    status: 'COMPLETED',
    type: 'REGULAR',
    method: 'OTHER',
    source: 'OTHER',
    amount: 300,
    tipAmount: 0,
    feeAmount: 0,
    netAmount: 300,
    createdAt: new Date('2026-12-05T18:00:00Z'),
    processedBy: null,
    terminal: null,
    order: { orderNumber: 'R-1' },
    ...o,
  })

  it('🔴 el resumen (y su conteo) deja fuera el anticipo y su reverso; la lista los conserva, sin chocar con el OR de «refunded»', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValue([])
    mockFindMany.mockResolvedValue([])
    await call({ venueId: 'v1', status: 'refunded' })
    const resumen = mockGroupBy.mock.calls[0][0].where
    expect(resumen.AND).toEqual([WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT])
    expect(resumen.OR).toEqual([{ type: 'REFUND', status: 'COMPLETED' }, { status: 'REFUNDED' }]) // el filtro de estado sigue intacto
    expect(mockFindMany.mock.calls[0][0].where).not.toHaveProperty('AND') // el renglón se queda en la lista
    expect(mockAggregate.mock.calls[0][0].where.AND[0]).toEqual(resumen) // tarjetas de regalo: el mismo filtro que el resumen
  })

  it('el renglón del anticipo sale marcado y el resumen dice por qué no lo suma; los demás renglones no cambian', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValue([
      { status: 'COMPLETED', type: 'REGULAR', _count: { _all: 1 }, _sum: { amount: 116, tipAmount: 0, feeAmount: 3, netAmount: 113 } },
    ])
    mockFindMany.mockResolvedValue([
      filaDePago({ id: 'anticipo', tenderType: { systemKind: 'RESERVATION_PREPAYMENT' } }),
      filaDePago({ id: 'tarjeta', method: 'CREDIT_CARD', amount: 116, tenderType: null }),
    ])
    const r = parse(await call({ venueId: 'v1' }))
    expect(r.summary.completed.gross).toBe(116)
    expect(r.payments.find((p: { id: string }) => p.id === 'anticipo').prepaidOnline).toBe(true)
    expect(r.payments.find((p: { id: string }) => p.id === 'tarjeta')).not.toHaveProperty('prepaidOnline')
    expect(r.summary.prepaidOnlineNote).toContain('Pagado en línea')
  })

  it('🔴 hz:86fd7984:D1: un cobro «other» dice con qué se pagó; los demás no llevan la llave', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValue([])
    mockFindMany.mockResolvedValue([
      filaDePago({ id: 'regalo', method: 'OTHER', tenderLabel: 'Tarjeta de regalo', tenderType: null }),
      filaDePago({ id: 'efectivo', method: 'CASH', tenderLabel: null, tenderType: null }),
    ])
    const r = parse(await call({ venueId: 'v1' }))
    expect(mockFindMany.mock.calls[0][0].select).toMatchObject({ tenderLabel: true, externalSource: true })
    expect(r.payments[0]).toMatchObject({ method: 'OTHER', tenderLabel: 'Tarjeta de regalo' })
    expect(r.payments[1]).not.toHaveProperty('tenderLabel')
  })

  it('🔴 hz:4583764e:D3: un cobro a meses dice a cuántos; el de contado no lleva la llave, y `processorData` sigue sin salir', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValue([])
    mockFindMany.mockResolvedValue([
      filaDePago({ id: 'meses', method: 'CREDIT_CARD', processorData: { installments: 3 }, tenderType: null }),
      filaDePago({ id: 'contado', method: 'CREDIT_CARD', processorData: { cardBrand: 'VISA' }, tenderType: null }),
    ])
    const r = parse(await call({ venueId: 'v1' }))
    expect(r.payments[0]).toMatchObject({ method: 'CREDIT_CARD', installments: 3 })
    expect(r.payments[0]).not.toHaveProperty('processorData')
    expect(r.payments[1]).not.toHaveProperty('installments')
  })

  it('regresión — sin anticipos en la lista no hay marca ni nota', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValue([])
    mockFindMany.mockResolvedValue([filaDePago({ id: 'efectivo', method: 'CASH', tenderType: null })])
    const r = parse(await call({ venueId: 'v1' }))
    expect(r.payments[0]).not.toHaveProperty('prepaidOnline')
    expect(r.summary).not.toHaveProperty('prepaidOnlineNote')
  })

  it('🔴 list_refunds espeja el reporte «Reembolsos»: el reverso del anticipo no le devolvió nada al cliente', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockFindMany.mockResolvedValue([])
    await handlers.get('list_refunds')!({ venueId: 'v1' }, {})
    expect(mockFindMany.mock.calls[0][0].where.AND).toEqual([WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT])
  })

  it('🔴 hz:2949dded:D3: list_refunds sólo trae los reembolsos completados, como el reporte (el que falló no devolvió nada)', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockFindMany.mockResolvedValue([])
    await handlers.get('list_refunds')!({ venueId: 'v1' }, {})
    expect(mockFindMany.mock.calls[0][0].where).toMatchObject({ type: 'REFUND', status: 'COMPLETED' })
  })
})

describe('list_refunds — el resumen es de TODO el periodo, no de los renglones listados (hz:2949dded:D5)', () => {
  const reembolso = (id: string) => ({
    id,
    status: 'COMPLETED',
    method: 'CASH',
    amount: -10,
    tipAmount: -1,
    createdAt: new Date('2026-12-05T18:00:00Z'),
    processorData: { refundReason: 'OTHER' },
    processedBy: null,
    order: null,
  })
  const pedir = async (args: Record<string, unknown> = {}) => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    return parse(await handlers.get('list_refunds')!({ venueId: 'v1', ...args }, {}))
  }

  it('🔴 con 40 reembolsos y 2 en la lista, dice 40 y su total, y avisa que la lista viene cortada', async () => {
    mockFindMany.mockResolvedValue([reembolso('r1'), reembolso('r2')])
    mockQueryRaw.mockResolvedValue([
      { reason: 'RETURNED_GOODS', count: 30, amount: '300.10' },
      { reason: 'UNKNOWN', count: 10, amount: '140.25' },
    ])
    const out = await pedir({ limit: 2 })
    expect(out.summary).toMatchObject({
      count: 40,
      totalRefunded: 440.35,
      byReason: { RETURNED_GOODS: { count: 30, amount: 300.1 }, UNKNOWN: { count: 10, amount: 140.25 } },
    })
    expect(out.count).toBe(2) // los renglones de la lista, como siempre
    expect(out.refunds).toHaveLength(2)
    expect(out.summary.note).toContain('2 más recientes de 40')
    expect(out.summary.note).toContain('limit mayor')
  })

  it('🔴 con 100 en la lista ya no sugiere un limit mayor: no se puede', async () => {
    mockFindMany.mockResolvedValue(Array.from({ length: 100 }, (_, i) => reembolso(`r${i}`)))
    mockQueryRaw.mockResolvedValue([{ reason: 'OTHER', count: 130, amount: '1430' }])
    const out = await pedir({ limit: 100 })
    expect(out.summary.note).toContain('100 más recientes de 130')
    expect(out.summary.note).toContain('rango de fechas más corto')
    expect(out.summary.note).not.toContain('limit')
  })

  it('regresión — si caben todos no hay aviso, y sin reembolsos el resumen queda en cero', async () => {
    mockFindMany.mockResolvedValue([reembolso('r1')])
    mockQueryRaw.mockResolvedValue([{ reason: 'OTHER', count: 1, amount: '11' }])
    const uno = await pedir()
    expect(uno.summary).toEqual({ count: 1, totalRefunded: 11, byReason: { OTHER: { count: 1, amount: 11 } } })

    mockFindMany.mockResolvedValue([])
    mockQueryRaw.mockResolvedValue([])
    expect((await pedir()).summary).toEqual({ count: 0, totalRefunded: 0, byReason: {} })
  })
})

describe('list_payments y list_refunds — día de negocio (hz:117e7d39:D6)', () => {
  it('🔴 «el 5» va de las 4:00 a. m. del 5 a las 3:59:59.999 del 6: cuentan el cobro y el reembolso de la 1:30 a. m. del 6', async () => {
    mockVenueFind.mockResolvedValue({ timezone: 'America/Mexico_City' })
    mockGroupBy.mockResolvedValue([])
    mockFindMany.mockResolvedValue([])
    const DEL_5 = { gte: new Date('2026-12-05T10:00:00.000Z'), lte: new Date('2026-12-06T09:59:59.999Z') }

    const pagos = parse(await call({ venueId: 'v1', fromDate: '2026-12-05', toDate: '2026-12-05' }))
    expect(pagos.window).toEqual({ start: '2026-12-05T10:00:00.000Z', end: '2026-12-06T09:59:59.999Z' })
    expect(mockGroupBy.mock.calls[0][0].where.createdAt).toEqual(DEL_5)

    mockFindMany.mockClear()
    const reembolsos = parse(await handlers.get('list_refunds')!({ venueId: 'v1', fromDate: '2026-12-05', toDate: '2026-12-05' }, {}))
    expect(reembolsos.window).toEqual({ start: '2026-12-05T10:00:00.000Z', end: '2026-12-06T09:59:59.999Z' })
    expect(mockFindMany.mock.calls[0][0].where.createdAt).toEqual(DEL_5)
  })
})
