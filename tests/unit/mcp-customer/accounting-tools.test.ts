/**
 * Customer-MCP accounting tools — invoca los handlers REALES (capturados del registro)
 * y verifica el wiring: gate de permiso (read vs manage), gate de feature CFDI (PREMIUM)
 * y el formato de respuesta. Mock-first (servicios mockeados) → CI-safe, sin DB ni server MCP.
 */
import { registerAccountingTools } from '../../../src/mcp/tools/accounting'
import type { McpScope } from '../../../src/mcp/scope'
import { BadRequestError, ConflictError } from '../../../src/errors/AppError'
import { getBusinessSummary, getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'

const mockRequirePermission = jest.fn()
const mockPlanGate = jest.fn()
const mockGetCatalog = jest.fn()
const mockSeed = jest.fn()
const mockCreate = jest.fn()
const mockGetMappings = jest.fn()
const mockSetMapping = jest.fn()
const mockListEntries = jest.fn()
const mockCreateManual = jest.fn()
const mockTrialBalance = jest.fn()
const mockReports = jest.fn()
const mockIva = jest.fn()
const mockGenerate = jest.fn()
const mockCreateExpense = jest.fn()
const mockImportXml = jest.fn()
const mockMarkExpensePaid = jest.fn()
const mockListExpenses = jest.fn()
const mockGenExpensePolicies = jest.fn()
const mockGetDiot = jest.fn()
const mockRegisterFixedAsset = jest.fn()
const mockDisposeFixedAsset = jest.fn()
const mockSetRetention = jest.fn()
let mockYaCapturada = true
let mockSinRfc = false
const mockSetLoss = jest.fn()

jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({ venueFilter: jest.fn(), requirePermission: (...a: unknown[]) => mockRequirePermission(...(a as [])) }),
}))
jest.mock('@/mcp/planGate', () => ({ planGateMessage: (...a: unknown[]) => mockPlanGate(...(a as [])) }))
jest.mock('@/services/fiscal/chartOfAccounts.service', () => ({
  getCatalog: (...a: unknown[]) => mockGetCatalog(...(a as [])),
  seedBaseChart: (...a: unknown[]) => mockSeed(...(a as [])),
  createAccount: (...a: unknown[]) => mockCreate(...(a as [])),
}))
jest.mock('@/services/fiscal/accountMapping.service', () => ({
  getMappings: (...a: unknown[]) => mockGetMappings(...(a as [])),
  setMapping: (...a: unknown[]) => mockSetMapping(...(a as [])),
}))
jest.mock('@/services/fiscal/journalEntry.service', () => ({
  listEntries: (...a: unknown[]) => mockListEntries(...(a as [])),
  createManualEntry: (...a: unknown[]) => mockCreateManual(...(a as [])),
}))
jest.mock('@/services/fiscal/trialBalance.service', () => ({
  getTrialBalance: (...a: unknown[]) => mockTrialBalance(...(a as [])),
  currentPeriod: () => '2026-06',
}))
jest.mock('@/services/fiscal/accountingReports.service', () => ({
  getAccountingReports: (...a: unknown[]) => mockReports(...(a as [])),
}))
jest.mock('@/services/fiscal/ivaFlujo.service', () => ({
  getIvaCashflow: (...a: unknown[]) => mockIva(...(a as [])),
}))
jest.mock('@/services/fiscal/autoPosting.service', () => ({
  generatePoliciesForVenue: (...a: unknown[]) => mockGenerate(...(a as [])),
}))
jest.mock('@/services/fiscal/expense.service', () => ({
  importExpenseFromXml: (...a: unknown[]) => mockImportXml(...(a as [])),
  createExpense: (...a: unknown[]) => mockCreateExpense(...(a as [])),
  listExpenses: (...a: unknown[]) => mockListExpenses(...(a as [])),
  compradoCents: jest.requireActual('@/services/fiscal/expense.service').compradoCents,
}))
jest.mock('@/services/fiscal/expensePosting.service', () => ({
  generateExpensePoliciesForVenue: (...a: unknown[]) => mockGenExpensePolicies(...(a as [])),
  markExpensePaid: (...a: unknown[]) => mockMarkExpensePaid(...(a as [])),
}))
jest.mock('@/services/fiscal/salesRetention.service', () => ({
  getSalesRetention: async () => ({ hasEntry: mockYaCapturada, needsFiscalSetup: mockSinRfc }),
  setSalesRetention: (...a: unknown[]) => mockSetRetention(...(a as [])),
}))
jest.mock('@/services/fiscal/fiscalLoss.service', () => ({ setFiscalLoss: (...a: unknown[]) => mockSetLoss(...(a as [])) }))
jest.mock('@/services/fiscal/diot.service', () => ({
  getDiot: (...a: unknown[]) => mockGetDiot(...(a as [])),
}))
jest.mock('@/services/dashboard/accounting.dashboard.service', () => ({
  getIncomeStatement: jest.fn(),
  getBusinessSummary: jest.fn(),
  getBankAndCashSummary: jest.fn(),
}))
jest.mock('@/services/dashboard/bankReconciliation.service', () => ({ listStatements: jest.fn() }))
const mockIsr = jest.fn()
jest.mock('@/services/fiscal/isr.service', () => ({ getIsrProvisional: (...a: unknown[]) => mockIsr(...(a as [])) }))
const mockGetCoef = jest.fn()
const mockSetCoef = jest.fn()
const mockValidarCoef = jest.fn()
jest.mock('@/services/fiscal/profitCoefficient.service', () => ({
  getProfitCoefficient: (...a: unknown[]) => mockGetCoef(...(a as [])),
  setProfitCoefficient: (...a: unknown[]) => mockSetCoef(...(a as [])),
  huellaDelCoeficiente: () => 'huella',
  validarCoeficiente: (...a: unknown[]) => mockValidarCoef(...(a as [])),
}))
jest.mock('@/services/fiscal/fixedAsset.service', () => ({
  registerFixedAsset: (...a: unknown[]) => mockRegisterFixedAsset(...(a as [])),
  disposeFixedAsset: (...a: unknown[]) => mockDisposeFixedAsset(...(a as [])),
  listAssetTypes: jest.fn(() => []),
  listFixedAssets: jest.fn(),
  updateFixedAsset: jest.fn(),
}))

jest.mock('@/services/fiscal/nomina.service', () => ({ runPayroll: (...a: unknown[]) => mockRunPayroll(...a) }))
jest.mock('@/services/fiscal/nominaCfdi.service', () => ({ stampPayrollReceipts: jest.fn(async () => ({ needsFiscalSetup: true })) }))

const mockRunPayroll = jest.fn()
const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
const descripciones = new Map<string, string>()
const esquemas = new Map<string, Record<string, { safeParse: (x: unknown) => { success: boolean } }>>()
const scope = { staffId: 'staff-1', activeOrg: 'o1', allowedVenueIds: ['v1'], perVenueAccess: new Map() } as McpScope
const call = (n: string, args: Record<string, unknown>) => handlers.get(n)!(args, {})
const parse = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

beforeAll(() => {
  registerAccountingTools(
    {
      tool: (...a: unknown[]) => {
        handlers.set(a[0] as string, a[a.length - 1] as never)
        descripciones.set(a[0] as string, typeof a[1] === 'string' ? a[1] : '')
        esquemas.set(a[0] as string, a[2] as never)
      },
    } as never,
    scope,
  )
})
beforeEach(() => jest.clearAllMocks())

describe('chart_of_accounts (read) — gated CFDI + accounting:read', () => {
  it('registra el tool', () => {
    expect(handlers.has('chart_of_accounts')).toBe(true)
  })

  it('venue sin CFDI → planRequired, NO consulta el catálogo', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('chart_of_accounts', { venueId: 'v1' }))
    expect(out.ok).toBe(false)
    expect(out.planRequired).toBe(true)
    expect(out.feature).toBe('CFDI')
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(mockGetCatalog).not.toHaveBeenCalled()
  })

  it('con CFDI → devuelve las cuentas formateadas', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGetCatalog.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'TESC900101AAA',
      seeded: true,
      accounts: [
        {
          code: '101',
          name: 'Caja',
          satGroupingCode: '101',
          type: 'ACTIVO',
          nature: 'DEUDORA',
          level: 1,
          isPostable: false,
          isActive: true,
        },
      ],
    })
    const out = parse(await call('chart_of_accounts', { venueId: 'v1' }))
    expect(out.ok).toBe(true)
    expect(out.totalCuentas).toBe(1)
    expect(out.cuentas[0]).toMatchObject({ codigo: '101', codigoAgrupadorSat: '101', tipo: 'ACTIVO', afectable: false })
  })

  it('sin RFC → needsFiscalSetup', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGetCatalog.mockResolvedValue({ needsFiscalSetup: true, accounts: [] })
    const out = parse(await call('chart_of_accounts', { venueId: 'v1' }))
    expect(out.needsFiscalSetup).toBe(true)
  })
})

describe('seed_chart_of_accounts (write) — gated CFDI + accounting:manage', () => {
  it('exige accounting:manage (no read)', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockSeed.mockResolvedValue({ rfc: 'RFC', accounts: [{}, {}] })
    await call('seed_chart_of_accounts', { venueId: 'v1' })
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
  })

  it('venue sin CFDI → planRequired, NO siembra', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('seed_chart_of_accounts', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockSeed).not.toHaveBeenCalled()
  })

  it('con CFDI → siembra (auto-audita) y devuelve el total', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockSeed.mockResolvedValue({ rfc: 'RFC', accounts: new Array(86).fill({}) })
    const out = parse(await call('seed_chart_of_accounts', { venueId: 'v1' }))
    expect(mockSeed).toHaveBeenCalledWith('v1', { staffId: 'staff-1' })
    expect(out.ok).toBe(true)
    expect(out.totalCuentas).toBe(86)
  })
})

describe('add_ledger_account (write) — gated CFDI + accounting:manage', () => {
  it('crea una cuenta con el staff del scope como actor', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockCreate.mockResolvedValue({
      code: '999.01',
      name: 'X',
      satGroupingCode: '601',
      type: 'GASTO',
      nature: 'DEUDORA',
      level: 2,
      isPostable: true,
    })
    const out = parse(await call('add_ledger_account', { venueId: 'v1', code: '999.01', name: 'X', satGroupingCode: '601', type: 'GASTO' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    expect(mockCreate).toHaveBeenCalledWith('v1', expect.objectContaining({ code: '999.01', type: 'GASTO', parentCode: null }), {
      staffId: 'staff-1',
    })
    expect(out.ok).toBe(true)
    expect(out.cuenta).toMatchObject({ codigo: '999.01', tipo: 'GASTO' })
  })

  it('venue sin CFDI → planRequired, NO crea', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('add_ledger_account', { venueId: 'v1', code: '1', name: 'x', satGroupingCode: '1', type: 'GASTO' }))
    expect(out.planRequired).toBe(true)
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

describe('account_mapping (read) — gated CFDI + accounting:read', () => {
  it('venue sin CFDI → planRequired, NO consulta', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('account_mapping', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(mockGetMappings).not.toHaveBeenCalled()
  })

  it('con CFDI → devuelve los mapeos formateados', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGetMappings.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'TESC900101AAA',
      catalogSeeded: true,
      mappings: [
        {
          movementType: 'SALES_REVENUE',
          label: 'Ingreso por ventas',
          side: 'CREDIT',
          group: 'INGRESOS',
          defaultCode: '401.01',
          account: { id: 'x', code: '401.01', name: 'Ventas', satGroupingCode: '401', isActive: true },
        },
        {
          movementType: 'COST_OF_GOODS_SOLD',
          label: 'Costo de venta',
          side: 'DEBIT',
          group: 'COSTOS_GASTOS',
          defaultCode: '501.01',
          account: null,
        },
      ],
    })
    const out = parse(await call('account_mapping', { venueId: 'v1' }))
    expect(out.ok).toBe(true)
    expect(out.catalogoSembrado).toBe(true)
    expect(out.mapeos.find((m: any) => m.movimiento === 'SALES_REVENUE').cuenta).toBe('401.01 Ventas')
    expect(out.mapeos.find((m: any) => m.movimiento === 'COST_OF_GOODS_SOLD').cuenta).toBeNull()
  })
})

describe('set_account_mapping (write) — gated CFDI + accounting:manage', () => {
  it('exige accounting:manage y reasigna el movimiento', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockSetMapping.mockResolvedValue({
      movementType: 'SALES_REVENUE',
      label: 'Ingreso por ventas',
      side: 'CREDIT',
      group: 'INGRESOS',
      defaultCode: '401.01',
      account: { id: 'a', code: '401.04', name: 'Ventas 0%', satGroupingCode: '401', isActive: true },
    })
    const out = parse(await call('set_account_mapping', { venueId: 'v1', movementType: 'SALES_REVENUE', ledgerAccountId: 'a' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    expect(mockSetMapping).toHaveBeenCalledWith('v1', 'SALES_REVENUE', 'a', { staffId: 'staff-1' })
    expect(out.ok).toBe(true)
    expect(out.mapeo.cuenta).toBe('401.04 Ventas 0%')
  })

  it('venue sin CFDI → planRequired, NO reasigna', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('set_account_mapping', { venueId: 'v1', movementType: 'SALES_REVENUE', ledgerAccountId: 'a' }))
    expect(out.planRequired).toBe(true)
    expect(mockSetMapping).not.toHaveBeenCalled()
  })
})

describe('journal_entries (read) — gated CFDI + accounting:read', () => {
  it('con CFDI → devuelve las pólizas con líneas', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockListEntries.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'TESC900101AAA',
      entries: [
        {
          id: 'je1',
          date: '2026-06-15',
          period: '2026-06',
          folio: 1,
          type: 'DIARIO',
          source: 'MANUAL',
          status: 'POSTED',
          concept: 'Venta',
          totalDebitCents: 11600,
          totalCreditCents: 11600,
          lines: [
            {
              id: 'l1',
              ledgerAccountId: 'a',
              accountCode: '101.01',
              accountName: 'Caja',
              debitCents: 11600,
              creditCents: 0,
              description: null,
            },
          ],
        },
      ],
    })
    const out = parse(await call('journal_entries', { venueId: 'v1' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(out.ok).toBe(true)
    expect(out.polizas[0].folio).toBe(1)
    expect(out.polizas[0].lineas[0].cuenta).toBe('101.01 Caja')
  })
})

describe('add_journal_entry (write) — gated CFDI + accounting:manage', () => {
  it('crea una póliza manual con el staff del scope', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockCreateManual.mockResolvedValue({
      id: 'je1',
      folio: 5,
      date: '2026-06-15',
      concept: 'Ajuste',
      totalDebitCents: 5000,
      totalCreditCents: 5000,
      lines: [{}, {}],
    })
    const lines = [
      { ledgerAccountId: 'a', debitCents: 5000, creditCents: 0 },
      { ledgerAccountId: 'b', debitCents: 0, creditCents: 5000 },
    ]
    const out = parse(await call('add_journal_entry', { venueId: 'v1', date: '2026-06-15', concept: 'Ajuste', lines }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    expect(mockCreateManual).toHaveBeenCalledWith('v1', { date: '2026-06-15', concept: 'Ajuste', lines }, { staffId: 'staff-1' })
    expect(out.ok).toBe(true)
    expect(out.poliza.folio).toBe(5)
  })

  it('venue sin CFDI → planRequired, NO crea', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(
      await call('add_journal_entry', {
        venueId: 'v1',
        date: '2026-06-15',
        concept: 'x',
        lines: [
          { ledgerAccountId: 'a', debitCents: 1, creditCents: 0 },
          { ledgerAccountId: 'b', debitCents: 0, creditCents: 1 },
        ],
      }),
    )
    expect(out.planRequired).toBe(true)
    expect(mockCreateManual).not.toHaveBeenCalled()
  })
})

describe('trial_balance (read) — gated CFDI + accounting:read', () => {
  it('con CFDI → devuelve la balanza con el cuadre', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockTrialBalance.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'TESC900101AAA',
      period: '2026-06',
      rows: [
        {
          code: '101.01',
          name: 'Caja',
          type: 'ACTIVO',
          nature: 'DEUDORA',
          saldoInicialCents: 1000,
          debeCents: 3000,
          haberCents: 0,
          saldoFinalCents: 4000,
        },
      ],
      totals: {
        debeCents: 3000,
        haberCents: 3000,
        saldoInicialDeudorCents: 1000,
        saldoInicialAcreedorCents: 1000,
        saldoFinalDeudorCents: 4000,
        saldoFinalAcreedorCents: 4000,
      },
      balanced: { movements: true, balances: true },
    })
    const out = parse(await call('trial_balance', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(mockTrialBalance).toHaveBeenCalledWith('v1', '2026-06')
    expect(out.ok).toBe(true)
    expect(out.cuadra).toBe(true)
    expect(out.cuentas[0].cuenta).toBe('101.01 Caja')
  })

  it('sin period usa el mes actual (currentPeriod)', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockTrialBalance.mockResolvedValue({ needsFiscalSetup: true, rows: [], totals: {}, balanced: { movements: true, balances: true } })
    await call('trial_balance', { venueId: 'v1' })
    expect(mockTrialBalance).toHaveBeenCalledWith('v1', '2026-06')
  })

  it('venue sin CFDI → planRequired', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('trial_balance', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockTrialBalance).not.toHaveBeenCalled()
  })
})

describe('accounting_reports (read) — gated CFDI + accounting:read', () => {
  it('registra el tool', () => {
    expect(handlers.has('accounting_reports')).toBe(true)
  })

  it('con CFDI → devuelve estado de resultados + balance general en pesos', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockReports.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'TESC900101AAA',
      period: '2026-06',
      fiscalYearStart: '2026-01',
      incomeStatement: {
        ingresos: { lines: [], totalCents: 10000 },
        costos: { lines: [], totalCents: 4000 },
        utilidadBrutaCents: 6000,
        gastos: { lines: [], totalCents: 2000 },
        resultadoCents: 4000,
      },
      balanceSheet: {
        activo: { lines: [], totalCents: 5600 },
        pasivo: { lines: [], totalCents: 1600 },
        capital: { lines: [], totalCents: 4000 },
        resultadoEjercicioCents: 4000,
        balanced: true,
      },
    })
    const out = parse(await call('accounting_reports', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(mockReports).toHaveBeenCalledWith('v1', '2026-06')
    expect(out.ok).toBe(true)
    expect(out.estadoDeResultados.resultado).toBeCloseTo(40)
    expect(out.balanceGeneral.activo).toBeCloseTo(56)
    expect(out.balanceGeneral.cuadra).toBe(true)
  })

  it('sin period usa el mes actual (currentPeriod)', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockReports.mockResolvedValue({ needsFiscalSetup: true })
    await call('accounting_reports', { venueId: 'v1' })
    expect(mockReports).toHaveBeenCalledWith('v1', '2026-06')
  })

  it('venue sin CFDI → planRequired, NO consulta', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('accounting_reports', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(out.feature).toBe('CFDI')
    expect(mockReports).not.toHaveBeenCalled()
  })
})

describe('accounting_iva_cashflow (read) — gated CFDI + accounting:read', () => {
  it('registra el tool', () => {
    expect(handlers.has('accounting_iva_cashflow')).toBe(true)
  })

  it('con CFDI → IVA trasladado − acreditable de gastos, IVA retenido a proveedores aparte', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockIva.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'EKU9003173C9',
      period: '2026-06',
      venueIds: ['v1', 'v2'],
      baseGravableCents: 111638,
      ivaTrasladadoCobradoCents: 17862,
      ivaTrasladadoPorTasaCents: { '0.16': 17862 },
      ivaAmparadoPorCfdiCents: 0,
      cfdiCount: 0,
      acreditablePagadoCents: 10000,
      retenidoMesAnteriorCents: 300,
      retenidoPorAcreditarCents: 500,
      retencionesCents: null,
      ivaRetenidoTercerosCents: 500,
      saldoAFavorAplicadoCents: null,
      ivaAPagarPreliminarCents: 7862,
      saldoAFavorDelPeriodoCents: 0,
      computedAt16Percent: false,
      acreditableDisponible: true,
      diotDisponible: true,
      incompletoPorFaltaDeGastos: false,
      rfcSpansMultipleOrgs: false,
      zeroActivity: false,
      diot: { disponible: true, motivo: 'DIOT' },
      movimientosConIvaAproximado: 3,
    })
    const out = parse(await call('accounting_iva_cashflow', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(mockIva).toHaveBeenCalledWith('v1', '2026-06')
    expect(out.ok).toBe(true)
    expect(out.ivaTrasladadoCobrado).toBeCloseTo(178.62)
    expect(out.localesIncluidos).toBe(2)
    expect(out.ivaAcreditablePagado).toBeCloseTo(100) // 10000 centavos
    expect(out.ivaRetenidoAProveedores).toBeCloseTo(5) // obligación aparte
    expect(out.incluyeRetenidoDelMesAnterior).toBeCloseTo(3) // hz:f2a864fc:D2 · ya sumado en el acreditable
    expect(out.retenidoQueSeAcreditaElMesSiguiente).toBeCloseTo(5)
    expect(out.ivaAPagarPreliminar).toBeCloseTo(78.62) // 17862 − 10000
    expect(out.ivaTrasladadoPorTasa).toEqual({ '16%': 178.62 }) // desglose por tasa en pesos
    expect(out.estimadoAl16Pct).toBe(false) // IVA por tasa real
    expect(out.acreditableDisponible).toBe(true)
    expect(out.diotDisponible).toBe(true)
    expect(out.movimientosConIvaAproximado).toBe(3)
  })

  it.each([
    ['lo capturó', 2500, 25],
    ['no lo capturó: null, no 0', null, null],
  ])('🔴 dice el IVA que le retuvieron sus clientes, que ya restó (hz:45f9fb9c:D2): %s', async (_caso, retencionesCents, esperado) => {
    mockPlanGate.mockResolvedValue(null)
    mockIva.mockResolvedValue({ needsFiscalSetup: false, venueIds: ['v1'], retencionesCents, ivaTrasladadoPorTasaCents: {} })
    const out = parse(await call('accounting_iva_cashflow', { venueId: 'v1', period: '2026-06' }))
    expect(out.ivaRetenidoPorClientes).toBe(esperado)
    expect(out.nota).not.toContain('no incluye IVA que clientes')
  })

  it('sin period usa el mes actual (currentPeriod)', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockIva.mockResolvedValue({ needsFiscalSetup: true })
    await call('accounting_iva_cashflow', { venueId: 'v1' })
    expect(mockIva).toHaveBeenCalledWith('v1', '2026-06')
  })

  it('venue sin CFDI → planRequired, NO calcula', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('accounting_iva_cashflow', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(out.feature).toBe('CFDI')
    expect(mockIva).not.toHaveBeenCalled()
  })
})

describe('generate_journal_entries (write) — gated CFDI + accounting:manage', () => {
  it('exige accounting:manage (no read) y postea con el staff del scope', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGenerate.mockResolvedValue({
      needsFiscalSetup: false,
      missingMappings: [],
      period: '2026-06',
      candidates: 22,
      posted: 22,
      alreadyPosted: 0,
      skipped: 2,
    })
    const out = parse(await call('generate_journal_entries', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    expect(mockGenerate).toHaveBeenCalledWith('v1', { period: '2026-06', actorStaffId: 'staff-1' })
    expect(out.ok).toBe(true)
    expect(out.polizasGeneradas).toBe(22)
    expect(out.omitidos).toBe(2)
  })

  it('tarjetas de regalo (spec §7, fase 1): responde cuántos cobros quedaron pendientes de revisión contable, sin pólizas', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGenerate.mockResolvedValue({
      needsFiscalSetup: false,
      missingMappings: [],
      period: '2026-10',
      candidates: 5,
      posted: 3,
      alreadyPosted: 0,
      skipped: 0,
      pendientesDeRevision: 2,
    })
    const out = parse(await call('generate_journal_entries', { venueId: 'v1', period: '2026-10' }))
    expect(out).toMatchObject({ ok: true, pagosElegibles: 5, polizasGeneradas: 3, yaEstaban: 0, omitidos: 0, pendientesDeRevision: 2 })
    expect(out.nota).toContain('tarjetas de regalo')
  })

  it('faltan mapeos → needsMapping, NO ok', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGenerate.mockResolvedValue({
      needsFiscalSetup: false,
      missingMappings: ['IVA_OUTPUT'],
      period: '2026-06',
      candidates: 0,
      posted: 0,
      alreadyPosted: 0,
      skipped: 0,
    })
    const out = parse(await call('generate_journal_entries', { venueId: 'v1' }))
    expect(out.ok).toBe(false)
    expect(out.needsMapping).toBe(true)
    expect(out.faltanMapeos).toContain('IVA_OUTPUT')
  })

  it('venue sin CFDI → planRequired, NO postea', async () => {
    mockPlanGate.mockResolvedValue('CFDI no activo')
    const out = parse(await call('generate_journal_entries', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('D24: dice en llano cuántos pagos esperan su comisión (y cuáles tienen el cálculo detenido); sin pendientes, sin aviso', async () => {
    mockPlanGate.mockResolvedValue(null)
    const base = { needsFiscalSetup: false, missingMappings: [], period: '2026-11', candidates: 4, alreadyPosted: 0, skipped: 0 }
    mockGenerate.mockResolvedValue({ ...base, posted: 1, pendientesDeRevision: 0, pendientesDeCosto: 3, costoSinCalcular: 1 })
    const out = parse(await call('generate_journal_entries', { venueId: 'v1', period: '2026-11' }))
    expect(out).toMatchObject({ ok: true, polizasGeneradas: 1, esperanSuComision: 3, comisionSinCalcular: 1 })
    expect(out.aviso).toContain('3 pago(s) con tarjeta todavía esperan que se calcule su comisión')
    expect(out.aviso).toContain('1 tienen el cálculo de la comisión detenido')

    mockGenerate.mockResolvedValue({ ...base, posted: 4, pendientesDeRevision: 0, pendientesDeCosto: 0, costoSinCalcular: 0 })
    const limpio = parse(await call('generate_journal_entries', { venueId: 'v1', period: '2026-11' }))
    expect(limpio).toMatchObject({ ok: true, polizasGeneradas: 4, esperanSuComision: 0, comisionSinCalcular: 0 })
    expect(limpio.aviso).toBeUndefined()
  })

  it('D16: dice qué pedidos cancelados esperan anularse y qué cuenta reactivar; sin ellos, sin aviso', async () => {
    mockPlanGate.mockResolvedValue(null)
    const base = { needsFiscalSetup: false, missingMappings: [], period: '2026-11', candidates: 0, alreadyPosted: 0, skipped: 0 }
    const contadores = { pendientesDeRevision: 0, pendientesDeCosto: 0, costoSinCalcular: 0 }
    mockGenerate.mockResolvedValue({
      ...base,
      ...contadores,
      posted: 1,
      espejosPendientesPorCuentaInactiva: { pendientes: 2, cuentas: ['205.06 Propinas'] },
    })
    const out = parse(await call('generate_journal_entries', { venueId: 'v1', period: '2026-11' }))
    expect(out).toMatchObject({ ok: true, polizasGeneradas: 1, pedidosCanceladosSinAnular: 2, cuentasPorReactivar: ['205.06 Propinas'] })
    expect(out.avisoCuentaInactiva).toContain('2 pedido(s) cancelado(s)')
    expect(out.avisoCuentaInactiva).toContain('205.06 Propinas')
    expect(out.avisoCuentaInactiva).toContain('vuelve a generar')
    // El panel no tiene botón para reactivar una cuenta: el aviso no manda a buscarlo.
    expect(out.avisoCuentaInactiva).toContain('Pide a soporte de Avoqado que la reactive')
    expect(out.avisoCuentaInactiva).not.toMatch(/catálogo/i)

    mockGenerate.mockResolvedValue({ ...base, ...contadores, posted: 1 })
    const limpio = parse(await call('generate_journal_entries', { venueId: 'v1', period: '2026-11' }))
    expect(limpio.pedidosCanceladosSinAnular).toBeUndefined()
    expect(limpio.avisoCuentaInactiva).toBeUndefined()
  })
})

describe('bank_reconciliation_summary — D24: depósitos que esperan la comisión de su día', () => {
  const listStatements = jest.requireMock('@/services/dashboard/bankReconciliation.service').listStatements as jest.Mock
  const estado = (id: string, porDecidir?: number) => ({
    id,
    fileName: `${id}.csv`,
    status: 'PARSED',
    periodStart: null,
    periodEnd: null,
    lineCount: 3,
    matchedCount: 1,
    createdAt: new Date('2026-11-20T12:00:00Z'),
    ...(porDecidir === undefined ? {} : { _count: { lines: porDecidir } }),
  })

  it('cuenta por estado de cuenta las líneas por decidir y lo explica; sin ninguna, sin nota', async () => {
    mockPlanGate.mockResolvedValue(null)
    listStatements.mockResolvedValue([estado('a', 2), estado('b', 0)])
    const out = parse(await call('bank_reconciliation_summary', { venueId: 'v1' }))
    expect(out.estadosDeCuenta.map((s: { esperanComision: number }) => s.esperanComision)).toEqual([2, 0])
    expect(out.nota).toContain('esperan a que se calcule la comisión')

    listStatements.mockResolvedValue([estado('c')])
    const limpio = parse(await call('bank_reconciliation_summary', { venueId: 'v1' }))
    expect(limpio.estadosDeCuenta[0]).toMatchObject({ conciliados: 1, esperanComision: 0 })
    expect(limpio.nota).toBeUndefined()
  })
})

describe('isr_provisional · tarjetas de regalo (B4 r1, fix 2): la diferencia con la base, sólo cuando la hay', () => {
  const isr = (extra: Record<string, unknown>) => ({
    needsFiscalSetup: false,
    rfc: 'EKU9003173C9',
    period: '2026-10',
    regime: 'RESICO',
    ingresosMesCents: 27241,
    ingresosAcumCents: 27241,
    tasaResico: 0.01,
    excedeTopeResico: false,
    isrCausadoCents: 272,
    retencionesIsrCents: 0,
    isrAPagarCents: 272,
    zeroActivity: false,
    tarjetasCobradasNoIncluidasCents: 0,
    pagadoConSaldoIncluidoCents: 0,
    ...extra,
  })

  it('con tarjetas: los dos importes en pesos y el aviso para el contador', async () => {
    mockPlanGate.mockResolvedValue(null)
    const aviso =
      'El ISR estimado no incluye $500.00 de tarjetas de regalo cobradas en el periodo y sí incluye $100.00 pagado con saldo de tarjetas; tu contador debe ajustarlo con el reporte de tarjetas.'
    mockIsr.mockResolvedValue(
      isr({ tarjetasCobradasNoIncluidasCents: 50000, pagadoConSaldoIncluidoCents: 10000, avisoTarjetasDeRegalo: aviso }),
    )
    const out = parse(await call('isr_provisional', { venueId: 'v1', period: '2026-10' }))
    expect(out.tarjetasDeRegalo).toEqual({ cobradasNoIncluidas: 500, pagadoConSaldoIncluido: 100, aviso })
    expect(out.isrAPagarEstimado).toBe(2.72) // la base y el ISR, sin recalcular
  })

  it('sin tarjetas: la respuesta de siempre, sin la sección', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockIsr.mockResolvedValue(isr({}))
    const out = parse(await call('isr_provisional', { venueId: 'v1', period: '2026-10' }))
    expect(out).not.toHaveProperty('tarjetasDeRegalo')
    expect(out.ok).toBe(true)
  })
})

describe('hz:7dc9092c:D18 (D18b) · ISR de una sociedad y su coeficiente de utilidad en el MCP', () => {
  const sociedad = {
    needsFiscalSetup: false,
    rfc: 'EKU9003173C9',
    period: '2026-07',
    regime: 'GENERAL',
    personaMoral: true,
    coeficienteDeUtilidad: 0.1234,
    coeficienteDesde: '2026-01',
    ptuPagadaCents: 0,
    ptuAplicadaCents: 0,
    ingresosMesCents: 100_000_00,
    ingresosAcumCents: 700_000_00,
    deduccionesAcumCents: 0,
    costoVentasAcumCents: 0,
    deduccionInversionesAcumCents: 0,
    perdidasFiscalesAplicadaCents: 0,
    utilidadFiscalCents: 86_380_00,
    tasaResico: null,
    isrCausadoCents: 25_914_00,
    pagosProvisionalesPreviosCents: 22_212_00,
    retencionesIsrCents: 0,
    retencionesIsrAcumCents: 1_500_00,
    isrAPagarCents: 3_702_00,
    zeroActivity: false,
  }

  it('🔴 isr_provisional de una sociedad dice qué coeficiente usó y desde qué mes; las deducciones quedan en 0 para quien ya las leía', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockIsr.mockResolvedValue(sociedad)
    const out = parse(await call('isr_provisional', { venueId: 'v1', period: '2026-07', regime: 'GENERAL' }))
    expect(out).toMatchObject({
      ok: true,
      coeficienteDeUtilidad: 0.1234,
      coeficienteDesde: '2026-01',
      ptuAplicada: 0,
      utilidadFiscal: 86_380,
      isrCausado: 25_914,
      pagosProvisionalesPrevios: 22_212,
      isrAPagarEstimado: 3_702,
    })
    // Compatibilidad (Codex código r1 #10): los tres campos de deducciones siguen, en 0; la retención acreditada es la del ejercicio.
    expect(out).toMatchObject({ deduccionesAcumuladas: 0, costoDeVentasAcumulado: 0, deduccionInversionesAcumulada: 0 })
    // La retención del mes conserva su campo; la acumulada que se acredita va aparte (Codex código r2 #8).
    expect(out).toMatchObject({ retencionesIsrVentas: 0, retencionesIsrAcumuladasDelEjercicio: 1_500 })
    expect(out.nota).toContain('sociedad')
  })

  it('🔴 sin coeficiente de enero: dato pendiente con código y periodo, sin ningún importe', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockIsr.mockRejectedValue(
      new ConflictError('Falta el coeficiente de utilidad de enero de 2026…', 'FALTA_COEFICIENTE_DE_UTILIDAD', { periodo: '2026-01' }),
    )
    const out = parse(await call('isr_provisional', { venueId: 'v1', period: '2026-07', regime: 'GENERAL' }))
    expect(out).toEqual({
      ok: false,
      code: 'FALTA_COEFICIENTE_DE_UTILIDAD',
      error: 'Falta el coeficiente de utilidad de enero de 2026…',
      periodoSinCoeficiente: '2026-01',
    })
  })

  it('set_profit_coefficient pide accounting:manage y el plan; una persona física no lo usa', async () => {
    mockPlanGate.mockResolvedValue('Requiere PREMIUM')
    expect(parse(await call('set_profit_coefficient', { venueId: 'v1', desde: '2026-01', coeficiente: 0.1 }))).toMatchObject({
      planRequired: true,
    })
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    mockPlanGate.mockResolvedValue(null)
    mockGetCoef.mockResolvedValue({ needsFiscalSetup: false, personaMoral: false, rfc: 'CACX7605101P8' })
    expect(parse(await call('set_profit_coefficient', { venueId: 'v1', desde: '2026-01', coeficiente: 0.1 }))).toMatchObject({
      ok: false,
      code: 'NO_ES_SOCIEDAD',
    })
    expect(mockSetCoef).not.toHaveBeenCalled()
  })

  it('🔴 captura inválida o RFC en varias organizaciones: se dice ANTES de la vista previa, nunca después de confirmar (Codex código r1 #2 y #6)', async () => {
    mockPlanGate.mockResolvedValue(null)
    const vigente = {
      needsFiscalSetup: false,
      personaMoral: true,
      rfc: 'EKU9003173C9',
      coeficiente: 0.1,
      desde: '2026-01',
      ptuPagadaCents: 0,
    }
    mockGetCoef.mockResolvedValue(vigente)
    mockValidarCoef.mockImplementation(() => {
      throw new BadRequestError('El coeficiente de utilidad va de 0 a 9999.9999, con hasta 4 decimales (Reglamento de la LISR, art. 10).')
    })
    const invalida = parse(await call('set_profit_coefficient', { venueId: 'v1', desde: '2026-03', coeficiente: 0.12345 }))
    expect(invalida).toMatchObject({ ok: false, code: 'CAPTURA_INVALIDA' })
    expect(invalida).not.toHaveProperty('requiresConfirmation')
    mockValidarCoef.mockReset()
    const ptuConMilesimos = parse(
      await call('set_profit_coefficient', { venueId: 'v1', desde: '2026-03', coeficiente: 0.12, ptuPagada: 1.005 }),
    )
    expect(ptuConMilesimos).toMatchObject({ ok: false, code: 'CAPTURA_INVALIDA' }) // no se vuelve $1.00 en silencio (Codex código r2 #10)
    mockGetCoef.mockResolvedValue({ ...vigente, rfcEnVariasOrganizaciones: true })
    const varias = parse(await call('set_profit_coefficient', { venueId: 'v1', desde: '2026-03', coeficiente: 0.12 }))
    expect(varias).toMatchObject({ ok: false, code: 'RFC_EN_VARIAS_ORGANIZACIONES' })
    expect(varias).not.toHaveProperty('requiresConfirmation')
    expect(mockSetCoef).not.toHaveBeenCalled()
  })

  it('si el coeficiente cambió entre la vista previa y el confirm: no guarda y lo dice', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGetCoef.mockResolvedValue({
      needsFiscalSetup: false,
      personaMoral: true,
      rfc: 'EKU9003173C9',
      coeficiente: 0.1,
      desde: '2026-01',
      ptuPagadaCents: 0,
    })
    mockSetCoef.mockRejectedValue(
      new ConflictError('El coeficiente de ese mes cambió desde la vista previa; vuelve a pedirla.', 'EL_COEFICIENTE_CAMBIO'),
    )
    const out = parse(
      await call('set_profit_coefficient', {
        venueId: 'v1',
        desde: '2026-07',
        coeficiente: 0.15,
        confirm: true,
        expectedSourceFingerprint: 'vieja',
      }),
    )
    expect(out).toMatchObject({ ok: false, code: 'EL_COEFICIENTE_CAMBIO' })
  })
})

describe('register_expense (write) — gated CFDI + accounting:manage', () => {
  it('registra el tool', () => {
    expect(handlers.has('register_expense')).toBe(true)
  })

  it('venue sin CFDI → planRequired, NO crea', async () => {
    mockPlanGate.mockResolvedValue('Requiere PREMIUM')
    const out = parse(
      await call('register_expense', {
        venueId: 'v1',
        proveedorRfc: 'AAA010101AAA',
        proveedorNombre: 'X',
        fechaEmision: '2026-06-10',
        subtotalCents: 10000,
        ivaCents: 1600,
        totalCents: 11600,
      }),
    )
    expect(out.planRequired).toBe(true)
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    expect(mockCreateExpense).not.toHaveBeenCalled()
  })

  it('con CFDI → crea el gasto y devuelve resumen en pesos', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockCreateExpense.mockResolvedValue({
      id: 'exp1',
      proveedorRfc: 'AAA010101AAA',
      proveedorNombre: 'Café',
      fechaEmision: '2026-06-10',
      subtotalCents: 100000,
      ivaCents: 16000,
      totalCents: 116000,
      metodoPago: 'PUE',
      paymentStatus: 'PAID',
      paidPeriod: '2026-06',
      deducible: true,
      ivaAcreditable: true,
    })
    const out = parse(
      await call('register_expense', {
        venueId: 'v1',
        proveedorRfc: 'AAA010101AAA',
        proveedorNombre: 'Café',
        fechaEmision: '2026-06-10',
        subtotalCents: 100000,
        ivaCents: 16000,
        totalCents: 116000,
        formaPago: '03',
      }),
    )
    expect(out.ok).toBe(true)
    expect(out.gasto.total).toBeCloseTo(1160)
    expect(out.gasto.estatusPago).toBe('PAID')
    expect(mockCreateExpense).toHaveBeenCalled()
  })
})

describe('register_expense · a qué tasa se compró (hz:45f9fb9c:D1)', () => {
  const GASTO = {
    venueId: 'v1',
    proveedorRfc: 'AAA010101AAA',
    proveedorNombre: 'Abarrotes',
    fechaEmision: '2026-06-10',
    subtotalCents: 100000,
    ivaCents: 8000,
    totalCents: 108000,
    formaPago: '03',
  }
  beforeEach(() => {
    mockPlanGate.mockResolvedValue(null)
    mockCreateExpense.mockImplementation(async (_v: string, g: object) => ({
      ...{ iva16BaseCents: 0, iva8BaseCents: 0, iva0BaseCents: 0, exentoBaseCents: 0 },
      ...g,
    }))
  })

  it.each([
    ['el IVA no es el 16 % de todo: pudo ser 8 %, o la mitad al 0 %', {}],
    ['sin IVA: pudo ser tasa 0 % o exento', { ivaCents: 0, totalCents: 100000 }],
  ])('🔴 no lo supone, pregunta: %s', async (_caso, cambio) => {
    const out = parse(await call('register_expense', { ...GASTO, ...cambio }))
    expect(out).toMatchObject({ ok: false, faltaTasaDeIva: true })
    expect(mockCreateExpense).not.toHaveBeenCalled()
  })

  it('con lo que compró a cada tasa, lo guarda y contesta cómo quedó', async () => {
    const out = parse(await call('register_expense', { ...GASTO, iva8BaseCents: 100000 }))
    expect(mockCreateExpense.mock.calls[0][1]).toMatchObject({ iva8BaseCents: 100000, iva16BaseCents: 0 })
    expect(out.gasto.compradoPorTasa).toEqual({ '16%': 0, '8%': 1000, '0%': 0, exento: 0 })
  })

  it('lo que el usuario confirmó de su factura llega al alta', async () => {
    await call('register_expense', { ...GASTO, iva16BaseCents: 100000, ivaComoEnLaFactura: true })
    expect(mockCreateExpense.mock.calls[0][1]).toMatchObject({ ivaCents: 8000, iva16BaseCents: 100000, ivaComoEnLaFactura: true })
  })

  it.each([
    ['todo al 16 %', { ivaCents: 16000, totalCents: 116000 }, 100000],
    ['nada causa IVA', { ivaCents: 0, totalCents: 100000, noObjetoBaseCents: 100000 }, 0],
  ])('no pregunta de más: %s', async (_caso, cambio, iva16BaseCents) => {
    const out = parse(await call('register_expense', { ...GASTO, ...cambio }))
    expect(out.ok).toBe(true)
    expect(mockCreateExpense.mock.calls[0][1]).toMatchObject({ iva16BaseCents })
  })
})

describe('con qué se pagó un gasto (hz:57ef22f9:D3)', () => {
  const GASTO = {
    venueId: 'v1',
    proveedorRfc: 'AAA010101AAA',
    proveedorNombre: 'Taller',
    fechaEmision: '2026-06-10',
    subtotalCents: 250000,
    ivaCents: 40000,
    totalCents: 290000,
  }
  beforeEach(() => mockPlanGate.mockResolvedValue(null))

  it('register_expense manda la forma de pago y contesta con qué quedó', async () => {
    mockCreateExpense.mockResolvedValue({ ...GASTO, paymentStatus: 'PAID', formaPago: '01', deducible: false, ivaAcreditable: false })
    const out = parse(await call('register_expense', { ...GASTO, formaPago: '01' }))
    expect(mockCreateExpense.mock.calls[0][1]).toMatchObject({ formaPago: '01' })
    expect(out.gasto).toMatchObject({ formaPago: '01', deducible: false })
    expect(out.faltaFormaDePago).toBeUndefined()
  })

  it('register_expense pagado y sin decir con qué → NO lo guarda: pide el dato', async () => {
    const out = parse(await call('register_expense', GASTO))
    expect(out).toMatchObject({ ok: false, faltaFormaDePago: true })
    expect(mockCreateExpense).not.toHaveBeenCalled()
  })

  it('register_expense que queda no deducible → su nota no promete un IVA acreditable', async () => {
    mockCreateExpense.mockResolvedValue({ ...GASTO, paymentStatus: 'PAID', formaPago: '01', deducible: false, ivaAcreditable: false })
    const { nota } = parse(await call('register_expense', { ...GASTO, formaPago: '01' }))
    expect(nota).toMatch(/no se acredita/)
    expect(nota).not.toMatch(/se vuelve acreditable/)
  })

  it('register_expense no deducible a petición → tampoco promete IVA, aunque el dato venga suelto', async () => {
    mockCreateExpense.mockResolvedValue({ ...GASTO, paymentStatus: 'PAID', formaPago: '03', deducible: false, ivaAcreditable: true })
    expect(parse(await call('register_expense', { ...GASTO, formaPago: '03', deducible: false })).nota).toMatch(/no se acredita/)
  })

  it('import_expense_xml dice con qué se pagó y si no es deducible', async () => {
    mockImportXml.mockResolvedValue({
      ...GASTO,
      metodoPago: 'PUE',
      paymentStatus: 'PAID',
      formaPago: '01',
      deducible: false,
      ivaAcreditable: false,
    })
    const out = parse(await call('import_expense_xml', { venueId: 'v1', xml: '<x/>' }))
    expect(out.gasto).toMatchObject({ formaPago: '01', deducible: false, ivaAcreditable: false })
    expect(out.nota).toMatch(/no es deducible/)
  })

  it('🔴 import_expense_xml de una nota de crédito no manda generar una póliza que no existe (hz:f2a864fc, Codex código r2 #3)', async () => {
    mockImportXml.mockResolvedValue({ ...GASTO, comprobanteTipo: 'EGRESO', metodoPago: 'PUE', paymentStatus: 'PAID', deducible: true })
    const out = parse(await call('import_expense_xml', { venueId: 'v1', xml: '<x/>' }))
    expect(out.nota).toMatch(/nota de crédito/)
    expect(out.nota).not.toMatch(/generate_expense_policies/)
  })

  it('import_expense_xml de contado que no dice con qué se pagó → avisa que quedó pendiente', async () => {
    mockImportXml.mockResolvedValue({
      ...GASTO,
      metodoPago: 'PUE',
      paymentStatus: 'UNPAID',
      formaPago: null,
      deducible: true,
      ivaAcreditable: true,
    })
    const out = parse(await call('import_expense_xml', { venueId: 'v1', xml: '<x/>' }))
    expect(out.nota).toMatch(/no dice con qué se pagó/)
    expect(out.nota).toMatch(/mark_expense_paid/)
  })

  it.each(['register_expense', 'mark_expense_paid'])('%s sólo acepta claves que existen en el catálogo del SAT', tool => {
    const pasa = (f: unknown) => esquemas.get(tool)!.formaPago.safeParse(f).success
    expect(['01', '03', '28', '31'].map(pasa)).toEqual([true, true, true, true])
    expect(['99', '00', '98', '1', 'efectivo', ''].map(pasa)).toEqual([false, false, false, false, false, false])
  })

  it('register_expense que todavía no se paga → no pide con qué', async () => {
    mockCreateExpense.mockResolvedValue({ ...GASTO, paymentStatus: 'UNPAID', formaPago: null, deducible: true, ivaAcreditable: true })
    expect(parse(await call('register_expense', { ...GASTO, metodoPago: 'PPD' })).ok).toBe(true)
    expect(parse(await call('register_expense', { ...GASTO, paid: false })).ok).toBe(true)
  })

  it('mark_expense_paid sin decir con qué → NO lo marca: pide el dato', async () => {
    const out = parse(await call('mark_expense_paid', { venueId: 'v1', expenseId: 'e1', fechaPago: '2026-07-05' }))
    expect(out).toMatchObject({ ok: false, faltaFormaDePago: true })
    expect(mockMarkExpensePaid).not.toHaveBeenCalled()
  })

  const PAGO = { needsFiscalSetup: false, notFound: false, alreadyPaid: false, marked: true, paymentPosted: false, missingMappings: [] }
  const pagar = () => call('mark_expense_paid', { venueId: 'v1', expenseId: 'e1', fechaPago: '2026-07-05', formaPago: '01' })

  it('mark_expense_paid que queda no deducible → NO dice que el IVA ya es acreditable', async () => {
    mockMarkExpensePaid.mockResolvedValue({ ...PAGO, deducible: false })
    const out = parse(await pagar())
    expect(out).toMatchObject({ ok: true, deducible: false })
    expect(out.nota).toMatch(/no es deducible/)
    expect(out.nota).not.toMatch(/ya es acreditable/)
  })

  it('mark_expense_paid deducible → el IVA ya es acreditable', async () => {
    mockMarkExpensePaid.mockResolvedValue({ ...PAGO, deducible: true, ivaAcreditable: true })
    expect(parse(await pagar()).nota).toMatch(/ya es acreditable/)
  })

  it('mark_expense_paid deducible pero con IVA que no se acredita → no afirma que sí', async () => {
    mockMarkExpensePaid.mockResolvedValue({ ...PAGO, deducible: true, ivaAcreditable: false })
    expect(parse(await pagar()).nota).not.toMatch(/ya es acreditable/)
  })

  it('mark_expense_paid al que le falta una cuenta → dice que NO se marcó', async () => {
    mockMarkExpensePaid.mockResolvedValue({ ...PAGO, marked: false, missingMappings: ['CASH_RECEIPT'], deducible: true })
    const out = parse(await pagar())
    expect(out).toMatchObject({ ok: false, marcadoPagado: false, faltanMapeos: ['CASH_RECEIPT'] })
    expect(out.nota).toMatch(/no se marcó/i)
  })
})

describe('expenses (read) — gated CFDI + accounting:read', () => {
  it('con CFDI → lista + resumen en pesos', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockListExpenses.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'EKU9003173C9',
      summary: { count: 2, totalCents: 17400, ivaCents: 2400, deducibleCents: 15000 },
      expenses: [
        {
          id: 'e1',
          proveedorRfc: 'AAA010101AAA',
          proveedorNombre: 'X',
          fechaEmision: '2026-06-10',
          totalCents: 11600,
          ivaCents: 1600,
          metodoPago: 'PUE',
          paymentStatus: 'PAID',
          posted: false,
        },
      ],
    })
    const out = parse(await call('expenses', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(out.resumen.total).toBeCloseTo(174)
    expect(out.gastos).toHaveLength(1)
  })

  it('si la lista no cabe entera, lo dice y da cómo pedir lo demás', async () => {
    mockPlanGate.mockResolvedValue(null)
    const pagina = { needsFiscalSetup: false, rfc: 'EKU9003173C9', summary: { count: 201 }, expenses: [] }
    mockListExpenses.mockResolvedValueOnce({ ...pagina, nextCursor: 'c1' }).mockResolvedValueOnce({ ...pagina, nextCursor: null })
    const primera = parse(await call('expenses', { venueId: 'v1' }))
    expect(primera).toMatchObject({ nextCursor: 'c1', nota: expect.stringMatching(/faltan más/i) })
    const ultima = parse(await call('expenses', { venueId: 'v1', cursor: primera.nextCursor }))
    expect(mockListExpenses).toHaveBeenLastCalledWith('v1', expect.objectContaining({ cursor: 'c1' }))
    expect(ultima).not.toHaveProperty('nota')
  })
})

describe('generate_expense_policies (write) — gated CFDI + accounting:manage', () => {
  it('con CFDI → postea y reporta el conteo', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGenExpensePolicies.mockResolvedValue({
      needsFiscalSetup: false,
      missingMappings: [],
      period: '2026-06',
      candidates: 3,
      posted: 3,
      alreadyPosted: 0,
      skipped: 0,
    })
    const out = parse(await call('generate_expense_policies', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:manage', 'v1')
    expect(out.ok).toBe(true)
    expect(out.polizasGeneradas).toBe(3)
  })

  it('faltan mapeos → ok:false con faltanMapeos', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGenExpensePolicies.mockResolvedValue({
      needsFiscalSetup: false,
      missingMappings: ['IVA_INPUT'],
      period: '2026-06',
      candidates: 1,
      posted: 0,
      alreadyPosted: 0,
      skipped: 1,
    })
    const out = parse(await call('generate_expense_policies', { venueId: 'v1' }))
    expect(out.ok).toBe(false)
    expect(out.faltanMapeos).toContain('IVA_INPUT')
  })
})

describe('diot (read) — gated CFDI + accounting:read', () => {
  it('con CFDI → DIOT por proveedor + totales + cuadre', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockGetDiot.mockResolvedValue({
      needsFiscalSetup: false,
      rfc: 'EKU9003173C9',
      period: '2026-06',
      rows: [
        {
          proveedorRfc: 'AAA010101AAA',
          proveedorNombre: 'X',
          tipoTercero: 'NACIONAL',
          tipoTerceroCodigo: '04',
          base16Cents: 100000,
          iva16Cents: 16000,
          base8Cents: 0,
          iva8Cents: 0,
          base0Cents: 0,
          exentoCents: 0,
          ivaRetenidoCents: 0,
          ivaAcreditableCents: 16000,
          iva16NoAcreditableCents: 40000,
          iva8NoAcreditableCents: 800,
          ivaNoAcreditableCents: 40800,
          comprobantes: 1,
        },
      ],
      totals: {
        proveedores: 1,
        comprobantes: 1,
        base16Cents: 100000,
        iva16Cents: 16000,
        base8Cents: 0,
        iva8Cents: 0,
        base0Cents: 0,
        exentoCents: 0,
        ivaRetenidoCents: 0,
        ivaAcreditableCents: 16000,
        iva16NoAcreditableCents: 40000,
        iva8NoAcreditableCents: 800,
        ivaNoAcreditableCents: 40800,
        comprobantesSinTasa: 1,
      },
      cuadraConIvaFlujo: true,
    })
    const out = parse(await call('diot', { venueId: 'v1', period: '2026-06' }))
    expect(mockRequirePermission).toHaveBeenCalledWith('accounting:read', 'v1')
    expect(out.ok).toBe(true)
    expect(out.totales.ivaAcreditable).toBeCloseTo(160)
    expect(out.cuadraConIvaFlujo).toBe(true)
    expect(out.proveedores[0].tipoTercero).toBe('04 NACIONAL')
    expect(out.totales.ivaNoAcreditable).toBeCloseTo(408)
    expect(out.totales.comprobantesSinTasa).toBe(1)
    expect(out.proveedores[0]).toMatchObject({ ivaAcreditable: 160, iva16NoAcreditable: 400, iva8NoAcreditable: 8, ivaNoAcreditable: 408 })
  })

  it('venue sin CFDI → planRequired', async () => {
    mockPlanGate.mockResolvedValue('Requiere PREMIUM')
    const out = parse(await call('diot', { venueId: 'v1' }))
    expect(out.planRequired).toBe(true)
    expect(mockGetDiot).not.toHaveBeenCalled()
  })
})

// IVA por producto, plan 4: con IVA mixto la póliza del activo se pausa. La nota al operador dice ESE motivo; la de
// «re-siembra el catálogo» sólo aplica cuando de verdad faltan cuentas.
describe('activos fijos con la contabilidad pausada por IVA mixto', () => {
  const MOTIVO =
    'La contabilidad de Avoqado todavía no maneja ventas con IVA distinto de 16 %. Como este negocio ya tuvo productos con otra tasa, las pólizas y el cierre de periodo están pausados. Escríbenos a hola@avoqado.io si lo necesitas.'
  const activo = (extra: Record<string, unknown>) => ({
    id: 'fa1',
    description: 'Laptop Dell',
    assetTypeLabel: 'Equipo de cómputo',
    moiCents: 30_000_00,
    depreciableBaseCents: 30_000_00,
    annualRate: 0.3,
    ...extra,
  })
  const alta = { venueId: 'v1', descripcion: 'Laptop Dell', tipo: 'EQUIPO_COMPUTO', monto: 30_000, fechaAdquisicion: '2026-06-15' }

  it('register_fixed_asset: la nota dice el motivo, no «re-siembra el catálogo»', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockRegisterFixedAsset.mockResolvedValue(activo({ ledgerPosted: false, ledgerReason: 'ivaMixto', ledgerMessage: MOTIVO }))
    const out = parse(await call('register_fixed_asset', alta))
    expect(out).toMatchObject({ ok: true, polizaAlta: false })
    expect(out.nota).toContain(MOTIVO)
    expect(out.nota).not.toMatch(/siembra/i)
  })

  it('register_fixed_asset sin cuentas sigue sugiriendo re-sembrar el catálogo (regresión)', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockRegisterFixedAsset.mockResolvedValue(activo({ ledgerPosted: false, ledgerReason: 'missingAccounts' }))
    const out = parse(await call('register_fixed_asset', alta))
    expect(out.nota).toMatch(/re-siembra el catálogo/)
  })

  it('dispose_fixed_asset: la nota conserva el resultado contable y dice el motivo de la pausa', async () => {
    mockPlanGate.mockResolvedValue(null)
    mockDisposeFixedAsset.mockResolvedValue({
      asset: activo({ status: 'DISPOSED' }),
      accumulatedDepreciationCents: 12_000_00,
      bookValueCents: 18_000_00,
      proceedsCents: 20_000_00,
      gainLossCents: 2_000_00,
      ledgerPosted: false,
      ledgerReason: 'ivaMixto',
      ledgerMessage: MOTIVO,
    })
    const out = parse(await call('dispose_fixed_asset', { venueId: 'v1', assetId: 'fa1', fechaBaja: '2026-06-30', precioVenta: 20_000 }))
    expect(out).toMatchObject({ ok: true, polizaBaja: false, gananciaOPerdida: 2_000 })
    expect(out.nota).toContain('Ganancia contable')
    expect(out.nota).toContain(MOTIVO)
  })
})

describe('B4b · los movimientos con IVA aproximado llegan al MCP (desconocido ≠ 0)', () => {
  const ingresos = (o: Record<string, unknown> = {}) => ({
    grossSalesCents: 18600,
    refundsCents: 0,
    netRevenueCents: 18600,
    taxableBaseCents: 17082,
    tasa0BaseCents: 7592,
    exentoBaseCents: 0,
    noObjetoBaseCents: 0,
    ingresosSinIvaCents: 17082,
    ivaCents: 1518,
    taxByRate: { '0.16': 1518 },
    ...o,
  })
  const base = {
    venueName: 'X',
    venueId: 'v1',
    currency: 'MXN',
    timezone: 'America/Mexico_City',
    period: { from: '2026-06-01', to: '2026-06-30' },
    taxRateAssumed: 0.16,
  }
  const metricas = { salesCount: 1, refundCount: 0, averageTicketCents: 18600 }
  const periodo = { venueId: 'v1', from: '2026-06-01', to: '2026-06-30' }

  it('🔴 accounting_income_statement los cuenta en ingresos e ingresoFiscal; el campo de siempre se queda', async () => {
    ;(getIncomeStatement as jest.Mock).mockResolvedValue({
      ...base,
      revenue: ingresos({ movimientosConIvaAproximado: 2 }),
      fiscalRevenue: ingresos({ movimientosConIvaAproximado: 1 }),
      tips: { totalCents: 0 },
      metrics: metricas,
    })
    const out = parse(await call('accounting_income_statement', periodo))
    expect(out.ingresos.movimientosConIvaAproximado).toBe(2)
    expect(out.ingresoFiscal.movimientosConIvaAproximado).toBe(1)
    expect(out.ivaRateAssumed).toBe(0.16)
  })

  it('🔴 un servicio que no manda el campo responde null, no 0 (no se afirma exactitud)', async () => {
    ;(getIncomeStatement as jest.Mock).mockResolvedValue({
      ...base,
      revenue: ingresos(),
      fiscalRevenue: ingresos(),
      tips: { totalCents: 0 },
      metrics: metricas,
    })
    const out = parse(await call('accounting_income_statement', periodo))
    expect(out.ingresos.movimientosConIvaAproximado).toBeNull()
    expect(out.ingresoFiscal.movimientosConIvaAproximado).toBeNull()
  })

  it('🔴 accounting_business_summary también', async () => {
    ;(getBusinessSummary as jest.Mock).mockResolvedValue({
      ...base,
      revenue: ingresos({ movimientosConIvaAproximado: 3 }),
      invoicing: {
        stampedCount: 0,
        stampedTotalCents: 0,
        nominativeCount: 0,
        globalCount: 0,
        invoicedApproxCents: 0,
        uninvoicedApproxCents: 18600,
        invoicedPct: 0,
      },
      collection: { cashCents: 0, electronicCents: 18600, cashPct: 0 },
      costs: { processingFeesCents: 0 },
      result: { netAfterFeesCents: 18600, cogsCents: 0, grossProfitCents: 18600 },
      tips: { totalCents: 0 },
      reconciliation: { statements: 0, lineCount: 0, matchedCount: 0 },
      metrics: metricas,
    })
    expect(parse(await call('accounting_business_summary', periodo)).ingresos.movimientosConIvaAproximado).toBe(3)
  })

  // Tarea 6 (prueba extra, no venía en el brief): `devoluciones` es parte del contrato del IVA en flujo y nada la vigilaba.
  it('🔴 accounting_iva_cashflow dice cuántas devoluciones tuvo el periodo (R5-10) y responde null, no 0, si el servicio no lo trae', async () => {
    mockPlanGate.mockResolvedValue(null)
    const flujo = {
      needsFiscalSetup: false,
      rfc: 'EKU9003173C9',
      period: '2026-06',
      venueIds: ['v1'],
      baseGravableCents: 0,
      ivaTrasladadoCobradoCents: 0,
      ivaTrasladadoPorTasaCents: {},
      ivaAmparadoPorCfdiCents: 0,
      cfdiCount: 0,
      acreditablePagadoCents: 0,
      retencionesCents: null,
      ivaRetenidoTercerosCents: 0,
      saldoAFavorAplicadoCents: null,
      ivaAPagarPreliminarCents: 0,
      saldoAFavorDelPeriodoCents: 0,
      computedAt16Percent: false,
      acreditableDisponible: true,
      diotDisponible: true,
      incompletoPorFaltaDeGastos: false,
      rfcSpansMultipleOrgs: false,
      zeroActivity: false,
      diot: { disponible: true, motivo: 'DIOT' },
    }
    mockIva.mockResolvedValueOnce({ ...flujo, refundCount: 2, movimientosConIvaAproximado: 0 })
    const con = parse(await call('accounting_iva_cashflow', { venueId: 'v1', period: '2026-06' }))
    expect(con).toMatchObject({ devoluciones: 2, movimientosConIvaAproximado: 0, sinVentasRecuerdaDeclararEnCeros: false })
    mockIva.mockResolvedValueOnce(flujo)
    const sin = parse(await call('accounting_iva_cashflow', { venueId: 'v1', period: '2026-06' }))
    expect(sin.devoluciones).toBeNull()
    expect(sin.movimientosConIvaAproximado).toBeNull()
  })

  it('🔴 T6 M3 (revisión final) · la descripción de accounting_iva_cashflow dice que devoluciones es CUÁNTAS (un conteo, no pesos)', () => {
    const desc = descripciones.get('accounting_iva_cashflow')!
    expect(desc).toMatch(/devoluciones dice cu[aá]ntas devoluciones/i)
    expect(desc).toMatch(/un conteo, no pesos/i)
  })
})

// hz:39ee10e9:D4 (Codex r3 #2): con `ok: true`, al repetir la confirmación el asistente decía «ya estaba hecha» de una nómina que no se corrió.
it.each([['payroll_run', { fechaPago: '2026-12-31' }]])('%s sin emisor fiscal no dice que quedó', async (tool, args) => {
  mockRunPayroll.mockResolvedValue({ needsFiscalSetup: true })
  mockPlanGate.mockResolvedValue(null)
  const out = parse(await call(tool, { venueId: 'v1', confirm: true, ...args }))
  expect(out).toEqual({ ok: false, needsFiscalSetup: true, error: expect.stringContaining('aún no tiene RFC/emisor fiscal') })
})

it('payroll_run sin empleados de esa periodicidad no dice que quedó (Codex r4 #6)', async () => {
  mockPlanGate.mockResolvedValue(null)
  mockRunPayroll.mockResolvedValue({
    needsFiscalSetup: false,
    missingMappings: [],
    alreadyExists: false,
    payrollRunId: null,
    posted: false,
  })
  const out = parse(await call('payroll_run', { venueId: 'v1', confirm: true, fechaPago: '2026-12-31' }))
  expect(out).toMatchObject({
    ok: false,
    polizaPosteada: false,
    error: expect.stringContaining('no hay empleados activos con pago MENSUAL'),
  })
})

describe('set_sales_retention y set_fiscal_loss: lo que el usuario no dijo no se manda, y se conserva', () => {
  it('🔴 «me retuvieron $30 de ISR» no pone en $0 el IVA retenido ni borra la nota', async () => {
    mockYaCapturada = true
    mockSetRetention.mockResolvedValue({ period: '2026-12', isrRetenidoCents: 3000, ivaRetenidoCents: 8000, note: null })
    const out = parse(await call('set_sales_retention', { venueId: 'v1', period: '2026-12', isrRetenido: 30 }))
    expect(mockSetRetention).toHaveBeenCalledWith('v1', '2026-12', { isrRetenidoCents: 3000 }, 'staff-1')
    expect(esquemas.get('set_sales_retention')!.ivaRetenido.safeParse(undefined).success).toBe(true)
    expect(out).toMatchObject({ ok: true, isrRetenido: 30, ivaRetenido: 80 })
  })
  it.each([
    ['sin ningún importe', true, {}],
    ['con sólo una nota', true, { nota: 'Falta la constancia' }],
    ['la primera vez del mes con un solo impuesto: el otro no se da por $0', false, { isrRetenido: 30 }],
  ])('🔴 %s pregunta y no guarda', async (_caso, yaCapturada, args) => {
    mockYaCapturada = yaCapturada
    const out = parse(await call('set_sales_retention', { venueId: 'v1', period: '2026-12', ...args }))
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/pregunta/) })
    expect(mockSetRetention).not.toHaveBeenCalled()
  })
  it('🔴 sin RFC configurado dice lo que falta y no intenta guardar: si lo configuran en ese instante, el IVA no queda en $0', async () => {
    mockYaCapturada = false
    mockSinRfc = true
    const out = parse(await call('set_sales_retention', { venueId: 'v1', period: '2026-12', isrRetenido: 30 }))
    mockSinRfc = false
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/RFC/) })
    expect(mockSetRetention).not.toHaveBeenCalled()
  })
  it('la primera vez del mes con los dos importes sí guarda', async () => {
    mockYaCapturada = false
    mockSetRetention.mockResolvedValue({ period: '2026-12', isrRetenidoCents: 3000, ivaRetenidoCents: 0, note: null })
    const out = parse(await call('set_sales_retention', { venueId: 'v1', period: '2026-12', isrRetenido: 30, ivaRetenido: 0 }))
    expect(out.ok).toBe(true)
    expect(mockSetRetention).toHaveBeenCalledWith('v1', '2026-12', { isrRetenidoCents: 3000, ivaRetenidoCents: 0 }, 'staff-1')
  })
  it('un saldo de pérdidas sin nota conserva la que había', async () => {
    mockSetLoss.mockResolvedValue({ pendingCents: 50_000_00 })
    await call('set_fiscal_loss', { venueId: 'v1', saldo: 50000 })
    expect(mockSetLoss).toHaveBeenCalledWith('v1', { pendingCents: 50_000_00 }, 'staff-1')
  })
})
