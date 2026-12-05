/**
 * Unit tests (mock-first) para ISR — pago provisional (Capa B).
 *  - RESICO: ingresos del mes × tasa por tramo (1%–2.5%), sin deducciones.
 *  - GENERAL: (ingresos − deducciones) acumulado × tarifa art-96 acumulada − pagos previos.
 *  - tope RESICO $3.5M anual; periodo inválido → 400.
 */
import { BadRequestError, ConflictError, ServiceUnavailableError, ValidationError } from '../../../src/errors/AppError'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findMany: jest.fn(), findUnique: jest.fn() },
    expense: { aggregate: jest.fn() },
  },
}))
jest.mock('../../../src/services/fiscal/chartOfAccounts.service', () => ({ resolveScopeOrNull: jest.fn() }))
// B4b (fallo 1 de la ronda 8): el ISR corre en UNA foto; el doble pasa una «transacción» y delega en el mismo `getIncomeStatement`,
// así que las pruebas de siempre no cambian.
jest.mock('../../../src/services/dashboard/accounting.dashboard.service', () => {
  const getIncomeStatement = jest.fn()
  return {
    getIncomeStatement,
    LIMITES_DEL_REPORTE: { tiempoMaximoMs: 120_000, maxOrdenes: 300_000 },
    MENSAJE_MES_NO_CALCULADO: 'No pudimos calcular este mes de una vez; vuelve a intentarlo en unos minutos o escríbenos a soporte.',
    conFotoDeReporte: jest.fn((_contexto: unknown, fn: (tx: unknown) => unknown) => fn({ foto: 'del ISR' })),
    estadoDeResultadosEnFoto: jest.fn((_tx: unknown, venue: { id: string }, filters: unknown) => getIncomeStatement(venue.id, filters)),
  }
})
jest.mock('../../../src/services/fiscal/salesRetention.service', () => ({
  getSalesRetentionCents: jest.fn(),
  isrRetenidoPorMes: jest.fn(),
}))
// D18b: el coeficiente de utilidad que el contador captura «desde» un mes (sólo sociedades en GENERAL).
jest.mock('../../../src/services/fiscal/profitCoefficient.service', () => ({
  ...jest.requireActual('../../../src/services/fiscal/profitCoefficient.service'),
  coeficientesDelEjercicio: jest.fn(),
}))
jest.mock('../../../src/services/fiscal/cogs.service', () => ({ computePeriodCogsCentsRange: jest.fn() }))
jest.mock('../../../src/services/fiscal/fixedAssetDepreciation.service', () => ({ getYearDepreciationCents: jest.fn() }))
jest.mock('../../../src/services/fiscal/fiscalLoss.service', () => ({ getPendingLossCents: jest.fn() }))
// B4 r1 (fix 2): lo que el ISR dice de las tarjetas de regalo sale de su propio módulo (en la misma foto); aquí, un doble.
jest.mock('../../../src/services/fiscal/tarjetasDeRegaloEnElIsr', () => ({ tarjetasDeRegaloEnFoto: jest.fn() }))

import prisma from '../../../src/utils/prismaClient'
import { resolveScopeOrNull } from '../../../src/services/fiscal/chartOfAccounts.service'
import {
  conFotoDeReporte,
  estadoDeResultadosEnFoto,
  getIncomeStatement,
} from '../../../src/services/dashboard/accounting.dashboard.service'
import { getSalesRetentionCents, isrRetenidoPorMes } from '../../../src/services/fiscal/salesRetention.service'
import { coeficientesDelEjercicio } from '../../../src/services/fiscal/profitCoefficient.service'
import { computePeriodCogsCentsRange } from '../../../src/services/fiscal/cogs.service'
import { getYearDepreciationCents } from '../../../src/services/fiscal/fixedAssetDepreciation.service'
import { getPendingLossCents } from '../../../src/services/fiscal/fiscalLoss.service'
import {
  applyTariff,
  getIsrProvisional,
  tarifaArt96Acumulada,
  tarifaArt96Mensual,
  TIEMPO_MAXIMO_DEL_ISR_MS,
} from '../../../src/services/fiscal/isr.service'
import { tarjetasDeRegaloEnFoto } from '../../../src/services/fiscal/tarjetasDeRegaloEnElIsr'

const mTarjetas = tarjetasDeRegaloEnFoto as jest.Mock
const SIN_TARJETAS = { cargasCents: 0, pagadoConSaldoSinIvaCents: 0 }
beforeEach(() => mTarjetas.mockResolvedValue(SIN_TARJETAS))

const p = prisma as unknown as {
  venue: { findMany: jest.Mock; findUnique: jest.Mock }
  expense: { aggregate: jest.Mock }
}
const mScope = resolveScopeOrNull as jest.Mock
const mIncome = getIncomeStatement as jest.Mock
const mSalesRet = getSalesRetentionCents as jest.Mock
const mCogs = computePeriodCogsCentsRange as jest.Mock
const mDeprec = getYearDepreciationCents as jest.Mock
const mLoss = getPendingLossCents as jest.Mock
const mRetPorMes = isrRetenidoPorMes as jest.Mock
const mCoef = coeficientesDelEjercicio as jest.Mock

// La base de ISR es SIN IVA → el monto representa `taxableBaseCents` (lo que ISR usa como ingreso).
const income = (baseCents: number, salesCount = 1) => {
  const rev = {
    grossSalesCents: baseCents,
    refundsCents: 0,
    netRevenueCents: baseCents,
    taxableBaseCents: baseCents,
    ivaCents: 0,
    taxByRate: {} as Record<string, number>,
  }
  // Sin exclusiones de alcance → la vista fiscal espeja la gerencial (ISR lee fiscalRevenue).
  return {
    revenue: rev,
    fiscalRevenue: rev,
    tips: { totalCents: 0 },
    metrics: { salesCount, refundCount: 0, averageTicketCents: 0 },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  // RFC de 13 caracteres = persona física (RFC de pruebas del SAT): la tarifa del art. 96. La sociedad (12) tiene su bloque (D18b).
  mScope.mockResolvedValue({ organizationId: 'org1', rfc: 'CACX7605101P8', venueType: 'AUTO_SERVICE' })
  p.venue.findMany.mockResolvedValue([{ id: 'v1', organizationId: 'org1' }])
  p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 0, descuentoCents: 0, iepsCents: 0 } })
  mSalesRet.mockResolvedValue(null) // sin retención capturada por default
  mCogs.mockResolvedValue(0) // sin costo de ventas por default (RESICO lo ignora)
  mDeprec.mockResolvedValue(0) // sin depreciación por default
  mLoss.mockResolvedValue(0) // sin pérdidas de ejercicios anteriores por default
  mRetPorMes.mockResolvedValue({}) // sin retenciones capturadas en el ejercicio
  mCoef.mockResolvedValue([]) // sin coeficiente de utilidad capturado
})

describe('getIsrProvisional — RESICO', () => {
  it('periodo inválido → BadRequestError', async () => {
    await expect(getIsrProvisional('v1', '2026-13', 'RESICO')).rejects.toThrow(BadRequestError)
  })

  it('sin RFC → needsFiscalSetup', async () => {
    mScope.mockResolvedValue(null)
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.needsFiscalSetup).toBe(true)
  })

  it('$20,000/mes → tasa 1% → ISR $200', async () => {
    mIncome.mockResolvedValue(income(20_000_00))
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.tasaResico).toBe(0.01)
    expect(r.isrCausadoCents).toBe(200_00)
    expect(r.isrAPagarCents).toBe(200_00)
  })

  it('resta la retención de ISR en ventas capturada del periodo', async () => {
    mIncome.mockResolvedValue(income(20_000_00)) // ISR causado $200
    mSalesRet.mockResolvedValue({ isrRetenidoCents: 50_00, ivaRetenidoCents: 0 }) // le retuvieron $50
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.retencionesIsrCents).toBe(50_00)
    expect(r.isrAPagarCents).toBe(150_00) // 200 − 50
  })

  it('$60,000/mes → tasa 1.5% → ISR $900', async () => {
    mIncome.mockResolvedValue(income(60_000_00))
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.tasaResico).toBe(0.015)
    expect(r.isrCausadoCents).toBe(900_00)
  })

  it('marca excedeTopeResico si los ingresos ACUMULADOS rebasan $3.5M', async () => {
    mIncome.mockResolvedValue(income(4_000_000_00))
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.excedeTopeResico).toBe(true)
  })

  it('sin ventas → zeroActivity, ISR 0', async () => {
    mIncome.mockResolvedValue(income(0, 0))
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.zeroActivity).toBe(true)
    expect(r.isrCausadoCents).toBe(0)
  })
})

describe('getIsrProvisional — RESICO tabla de tasas por tramo (fronteras exactas)', () => {
  // `resicoTasa` usa `<=`: la frontera (tope) pertenece al tramo INFERIOR; un centavo más salta al siguiente.
  // Tabla 2024/2025: ≤25k→1% · ≤50k→1.1% · ≤83,333.33→1.5% · ≤208,333.33→2% · resto→2.5%.
  const casos: [string, number, number][] = [
    ['$1 (piso)', 1_00, 0.01],
    ['$25,000 exacto → tope del 1%', 25_000_00, 0.01],
    ['$25,000.01 → salta a 1.1%', 25_000_01, 0.011],
    ['$40,000 → dentro del 1.1%', 40_000_00, 0.011],
    ['$50,000 exacto → tope del 1.1%', 50_000_00, 0.011],
    ['$50,000.01 → salta a 1.5%', 50_000_01, 0.015],
    ['$83,333.33 exacto → tope del 1.5%', 83_333_33, 0.015],
    ['$83,333.34 → salta a 2%', 83_333_34, 0.02],
    ['$208,333.33 exacto → tope del 2%', 208_333_33, 0.02],
    ['$208,333.34 → salta a 2.5%', 208_333_34, 0.025],
    ['$300,000 → dentro del 2.5%', 300_000_00, 0.025],
  ]
  it.each(casos)('%s', async (_label, ingresoCents, tasaEsperada) => {
    mIncome.mockResolvedValue(income(ingresoCents))
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.tasaResico).toBe(tasaEsperada)
    expect(r.isrCausadoCents).toBe(Math.round(ingresoCents * tasaEsperada))
    expect(r.excedeTopeResico).toBe(false) // ningún caso rebasa el tope anual $3.5M
  })
})

describe('getIsrProvisional — GENERAL (art 96)', () => {
  it('enero: utilidad = ingresos − deducciones; ISR por tarifa art-96 (exacto)', async () => {
    mIncome.mockResolvedValue(income(30_000_00)) // ingresos acum ene = $30,000
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 10_000_00, descuentoCents: 0, iepsCents: 0 } }) // deducciones $10,000
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.deduccionesAcumCents).toBe(10_000_00)
    expect(r.utilidadFiscalCents).toBe(20_000_00) // $20,000
    // tarifa mensual 2026 (Anexo 8): renglón limInf $17,533.65 cuota $1,856.84 21.36%
    // ISR = 185,684 + (2,000,000 − 1,753,365) × 0.2136 = 238,365 centavos = $2,383.65 (D31; con la de 2025 salía $2,604.00)
    expect(r.isrCausadoCents).toBe(238_365)
    expect(r.pagosProvisionalesPreviosCents).toBe(0) // enero no tiene previos
    expect(r.isrAPagarCents).toBe(238_365)
  })

  it('utilidad 0 (deducciones ≥ ingresos) → ISR 0', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 15_000_00, descuentoCents: 0, iepsCents: 0 } })
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.utilidadFiscalCents).toBe(0)
    expect(r.isrCausadoCents).toBe(0)
  })

  // hz:fadcb147:D30: la persona física no resta el costo de lo vendido (D18), así que un regreso de mercancía no le deja ISR. El caso
  // de la sociedad (un mes sin ventas que sí deja ISR) vive en el bloque D18b, con el coeficiente.
  it('control · un mes sin ventas (sólo regresó mercancía): sin ventas y sin ISR, como siempre', async () => {
    mIncome.mockResolvedValue(income(-20_00, 0))
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.isrAPagarCents).toBe(0)
    expect(r.zeroActivity).toBe(true)
  })

  it('la depreciación de activos fijos (deducción de inversiones) reduce la utilidad fiscal', async () => {
    mIncome.mockResolvedValue(income(30_000_00)) // ingresos $30,000
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 10_000_00, descuentoCents: 0, iepsCents: 0 } }) // gastos $10,000
    mDeprec.mockResolvedValue(3_000_00) // depreciación del ejercicio $3,000
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.deduccionInversionesAcumCents).toBe(3_000_00)
    expect(r.utilidadFiscalCents).toBe(17_000_00) // 30,000 − 10,000 − 0 COGS − 3,000 depreciación
  })

  it('las pérdidas de ejercicios anteriores reducen la utilidad fiscal', async () => {
    mIncome.mockResolvedValue(income(30_000_00)) // ingresos $30,000
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 10_000_00, descuentoCents: 0, iepsCents: 0 } }) // gastos $10,000
    mLoss.mockResolvedValue(8_000_00) // pérdidas pendientes $8,000
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.perdidasFiscalesAplicadaCents).toBe(8_000_00)
    expect(r.utilidadFiscalCents).toBe(12_000_00) // 30,000 − 10,000 − 8,000
  })

  it('control — T6 M1 (revisión final) · marzo con ingresos de $1,000 / $2,000 / $3,000: los pagos previos son la tarifa acumulada de DOS meses sobre enero + febrero ($3,000), no otro tramo de meses', async () => {
    const porMes: Record<string, number> = { '2026-01-01': 1_000_00, '2026-02-01': 2_000_00, '2026-03-01': 3_000_00 }
    mIncome.mockImplementation(async (_venueId: string, { from }: { from: string }) => income(porMes[from]))
    const r = await getIsrProvisional('v1', '2026-03', 'GENERAL')
    // Tabla de febrero 2026 (Anexo 8): renglón 2, límInf $1,689.19, cuota $32.44 ⇒ 3,244 + (300,000 − 168,919) × 0.064 = 11,633.18 ⇒ 11,633 ¢.
    expect(applyTariff(3_000_00, tarifaArt96Acumulada(2026, 2))).toBe(11_633)
    expect(r.pagosProvisionalesPreviosCents).toBe(11_633)
    // Tabla de marzo 2026: límInf $2,533.78, cuota $48.66 ⇒ 4,866 + (600,000 − 253,378) × 0.064 = 27,049.81 ⇒ 27,050 ¢.
    expect(r.ingresosAcumCents).toBe(6_000_00)
    expect(r.isrCausadoCents).toBe(27_050)
    expect(r.isrAPagarCents).toBe(27_050 - 11_633)
    mIncome.mockReset() // `clearAllMocks` no borra un mockImplementation
  })

  // hz:fadcb147:D31 — Anexo 8 de la RMF 2026 (DOF), apartado B, fracción V: la tarifa mensual del art. 96, copiada renglón
  // por renglón (límite inferior, cuota fija, %). Fuente guardada en el workspace: docs/audit/2026-12-04-d31-tarifa-isr-2026/fuente-dof.txt
  it('D31 · la tarifa de 2026 trae los 11 renglones del Anexo 8, al centavo', () => {
    const DOF_2026: [number, number, number][] = [
      [0.01, 0.0, 1.92],
      [844.6, 16.22, 6.4],
      [7_168.52, 420.95, 10.88],
      [12_598.03, 1_011.68, 16.0],
      [14_644.65, 1_339.14, 17.92],
      [17_533.65, 1_856.84, 21.36],
      [35_362.84, 5_665.16, 23.52],
      [55_736.69, 10_457.09, 30.0],
      [106_410.51, 25_659.23, 32.0],
      [141_880.67, 37_009.69, 34.0],
      [425_642.0, 133_488.54, 35.0],
    ]
    const renglones = tarifaArt96Mensual(2026).map(r => [r.limInfCents / 100, r.cuotaFijaCents / 100, Math.round(r.pct * 10_000) / 100])
    expect(renglones).toEqual(DOF_2026)
  })

  // hz:fadcb147:D31 (Codex r1, hallazgo 1) — el Anexo 8 publica una tabla por mes. De enero a noviembre el límite inferior
  // es (límite superior mensual del renglón anterior) × meses + 1¢ y la cuota, cuota mensual × meses; diciembre es la tabla
  // ANUAL (art. 152), que no es la mensual × 12. Valores copiados del PDF del DOF (28-dic-2025), apartado B, fracción VI y C.
  it('D31 · las tablas acumuladas de 2026 son las publicadas (febrero, noviembre y diciembre = anual)', () => {
    const fila = (anio: number, meses: number, i: number) => {
      const r = tarifaArt96Acumulada(anio, meses)[i]
      return [r.limInfCents, r.cuotaFijaCents, r.pct]
    }
    expect(fila(2026, 1, 1)).toEqual([844_60, 16_22, 0.064])
    expect(fila(2026, 2, 1)).toEqual([1_689_19, 32_44, 0.064])
    expect(fila(2026, 2, 10)).toEqual([851_283_99, 266_977_08, 0.35])
    expect(fila(2026, 11, 1)).toEqual([9_290_50, 178_42, 0.064])
    expect(fila(2026, 11, 10)).toEqual([4_682_061_90, 1_468_373_94, 0.35])
    const anual2026 = tarifaArt96Acumulada(2026, 12).map(r => [r.limInfCents, r.cuotaFijaCents, r.pct])
    expect(anual2026).toEqual([
      [1, 0, 0.0192],
      [10_135_12, 194_59, 0.064],
      [86_022_12, 5_051_37, 0.1088],
      [151_176_20, 12_140_13, 0.16],
      [175_735_67, 16_069_64, 0.1792],
      [210_403_70, 22_282_14, 0.2136],
      [424_353_98, 67_981_92, 0.2352],
      [668_840_15, 125_485_07, 0.3],
      [1_276_925_99, 307_910_81, 0.32],
      [1_702_567_98, 444_116_23, 0.34],
      [5_107_703_93, 1_601_862_46, 0.35],
    ])
    // 2025: diciembre es la tabla anual de 2025 (Anexo 8 de 2026, apartado C, fracción I).
    expect(fila(2025, 12, 1)).toEqual([8_952_50, 171_88, 0.064])
    expect(fila(2025, 12, 10)).toEqual([4_511_707_38, 1_414_947_85, 0.35])
  })

  it('D31 · diciembre 2026: $90,000 de utilidad hasta noviembre y $10,000 en diciembre ⇒ $728.98 a pagar', async () => {
    const porMes: Record<string, number> = { '2026-01-01': 90_000_00, '2026-12-01': 10_000_00 }
    mIncome.mockImplementation(async (_venueId: string, { from }: { from: string }) => income(porMes[from] ?? 0))
    const r = await getIsrProvisional('v1', '2026-12', 'GENERAL')
    // Diciembre (anual): 505,137 + (10,000,000 − 8,602,212) × 0.1088 = 657,216 ¢; noviembre: 463,045 + (9,000,000 − 7,885,362) × 0.1088 = 584,318 ¢.
    expect(r.ingresosAcumCents).toBe(100_000_00)
    expect(r.isrCausadoCents).toBe(657_216)
    expect(r.pagosProvisionalesPreviosCents).toBe(584_318)
    expect(r.isrAPagarCents).toBe(728_98)
    mIncome.mockReset() // `clearAllMocks` no borra un mockImplementation
  })

  it('D31 · $880 de utilidad en enero de 2026 da $18.49 (con la tabla de 2025 salía $22.89)', async () => {
    expect(applyTariff(880_00, tarifaArt96Mensual(2026))).toBe(18_49) // 16.22 + (880 − 844.60) × 6.40 %
    expect(applyTariff(880_00, tarifaArt96Mensual(2025))).toBe(22_89) // 14.32 + (880 − 746.05) × 6.40 %
    mIncome.mockResolvedValue(income(880_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 0, descuentoCents: 0, iepsCents: 0 } })
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.utilidadFiscalCents).toBe(880_00)
    expect(r.isrCausadoCents).toBe(18_49)
  })

  it('D31 · un periodo de 2025 se sigue calculando con la tarifa de 2025', async () => {
    mIncome.mockResolvedValue(income(30_000_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 10_000_00, descuentoCents: 0, iepsCents: 0 } })
    const r = await getIsrProvisional('v1', '2025-01', 'GENERAL')
    // 2025: renglón $15,487.72 · $1,640.18 · 21.36 % ⇒ 164,018 + (2,000,000 − 1,548,772) × 0.2136 = 260,400 ¢
    expect(r.isrCausadoCents).toBe(260_400)
  })

  it('las pérdidas se TOPAN a la utilidad (no la vuelven negativa)', async () => {
    mIncome.mockResolvedValue(income(30_000_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 25_000_00, descuentoCents: 0, iepsCents: 0 } }) // utilidad antes = $5,000
    mLoss.mockResolvedValue(20_000_00) // pérdidas $20,000 > utilidad
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.perdidasFiscalesAplicadaCents).toBe(5_000_00) // solo se aplica lo que cabe
    expect(r.utilidadFiscalCents).toBe(0)
    expect(r.isrCausadoCents).toBe(0)
  })
})

describe('getIsrProvisional — RESICO ignora deducciones de GENERAL', () => {
  it('RESICO grava ingresos brutos: NI el COGS NI la depreciación reducen el ISR', async () => {
    mIncome.mockResolvedValue(income(20_000_00)) // ISR causado $200 (1%)
    mCogs.mockResolvedValue(5_000_00) // aunque haya costo de ventas...
    mDeprec.mockResolvedValue(3_000_00) // ...depreciación...
    mLoss.mockResolvedValue(9_000_00) // ...y pérdidas de años anteriores...
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.costoVentasAcumCents).toBe(0) // ...RESICO no los considera
    expect(r.deduccionInversionesAcumCents).toBe(0)
    expect(r.perdidasFiscalesAplicadaCents).toBe(0)
    expect(r.isrCausadoCents).toBe(200_00)
  })
})

describe('hz:7dc9092c:D18 · GENERAL (persona física): la mercancía se resta UNA vez, por la compra pagada (LISR 103-II y 105-I)', () => {
  // RFC de 13 caracteres (persona física), el de todos los bloques salvo el de la sociedad.
  const avisoCosto = (monto: string) =>
    `El ISR estimado no resta el costo de lo vendido (${monto} en lo que va del ejercicio): como persona física deduces tus compras de mercancía e insumos cuando las pagas, así que sólo cuentan las que están pagadas y deducibles en tu Buzón de CFDIs.`

  it('🔴 el caso de la tarjeta: compra de $120 pagada en el Buzón y esas piezas vendidas (costo $120) → la utilidad baja $120, no $240', async () => {
    mIncome.mockResolvedValue(income(1_000_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 120_00, descuentoCents: 0, iepsCents: 0 } }) // «Costo de mercancía»
    mCogs.mockResolvedValue(120_00) // las mismas piezas, ya vendidas
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.deduccionesAcumCents).toBe(120_00)
    expect(r.costoVentasAcumCents).toBe(0)
    expect(r.utilidadFiscalCents).toBe(880_00) // 1,000 − 120 (antes: 1,000 − 120 − 120 = 760)
    expect(r.isrCausadoCents).toBe(applyTariff(880_00, tarifaArt96Acumulada(2026, 1)))
    expect(r.avisoTarjetasDeRegalo).toBe(avisoCosto('$120.00'))
    expect(r.costoDeVentasNoRestadoCents).toBe(120_00) // la cifra del aviso, para decirlo en el idioma del panel
  })

  it('🔴 caso borde · vende sin costo de lo vendido registrado ($0): su compra del Buzón SIGUE restando (no se excluye por categoría)', async () => {
    mIncome.mockResolvedValue(income(1_000_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 120_00, descuentoCents: 0, iepsCents: 0 } })
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.utilidadFiscalCents).toBe(880_00)
    expect(r.avisoTarjetasDeRegalo).toBeUndefined() // sin costo de lo vendido, nada que avisar
    expect(r.costoDeVentasNoRestadoCents).toBeUndefined()
    // La consulta de deducciones no filtra por categoría: «Costo de mercancía» cuenta como cualquier gasto deducible pagado.
    for (const [args] of p.expense.aggregate.mock.calls) expect(args.where).not.toHaveProperty('categoria')
  })

  it('🔴 sin compras en el Buzón: el costo de lo vendido NO se resta, y el aviso dice cuánto y por qué', async () => {
    mIncome.mockResolvedValue(income(30_000_00))
    p.expense.aggregate.mockResolvedValue({ _sum: { subtotalCents: 10_000_00, descuentoCents: 0, iepsCents: 0 } }) // otros gastos
    mCogs.mockResolvedValue(5_000_00)
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r.costoVentasAcumCents).toBe(0)
    expect(r.utilidadFiscalCents).toBe(20_000_00) // 30,000 − 10,000 (antes 15,000)
    expect(r.avisoTarjetasDeRegalo).toBe(avisoCosto('$5,000.00'))
  })

  it('🔴 los pagos provisionales previos tampoco restan el costo de lo vendido (misma fórmula para el mes anterior)', async () => {
    mIncome.mockResolvedValue(income(10_000_00)) // $10,000 cada mes
    mCogs.mockResolvedValue(4_000_00)
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    const dosMeses = tarifaArt96Acumulada(2026, 2)
    expect(r.isrCausadoCents).toBe(applyTariff(20_000_00, dosMeses))
    expect(r.pagosProvisionalesPreviosCents).toBe(applyTariff(10_000_00, tarifaArt96Acumulada(2026, 1)))
  })

  it('con devoluciones a saldo y costo de lo vendido: los dos avisos, uno tras otro', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    const mEstado = estadoDeResultadosEnFoto as jest.Mock
    const delegar = mEstado.getMockImplementation()!
    mEstado.mockImplementation(async (tx: unknown, v: { id: string }, f: unknown, l: unknown, alDevolverASaldo?: (c: number) => void) => {
      alDevolverASaldo?.(80_00)
      return delegar(tx, v, f, l)
    })
    mCogs.mockResolvedValue(300_00)
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    mEstado.mockImplementation(delegar)
    expect(r.avisoTarjetasDeRegalo).toBe(
      'El ISR estimado resta $80.00 de devoluciones que se dieron como saldo a favor en lo que va del ejercicio; si tributas por flujo de efectivo, tu contador puede restarlas hasta que tu cliente gaste ese saldo. ' +
        avisoCosto('$300.00'),
    )
    expect([r.devueltoASaldoAvisadoCents, r.costoDeVentasNoRestadoCents]).toEqual([80_00, 300_00])
  })

  it('RESICO no lleva el aviso del costo de lo vendido (no deduce nada, LISR 113-E)', async () => {
    mIncome.mockResolvedValue(income(20_000_00))
    mCogs.mockResolvedValue(5_000_00)
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.avisoTarjetasDeRegalo).toBeUndefined()
    expect(r.costoDeVentasNoRestadoCents).toBeUndefined()
    expect(r.isrCausadoCents).toBe(200_00)
  })
})

describe('hz:7dc9092c:D18 (D18b) · sociedad (RFC de 12) en GENERAL: coeficiente de utilidad (LISR 14 y 9)', () => {
  const SOCIEDAD = { organizationId: 'org1', rfc: 'EKU9003173C9', venueType: 'AUTO_SERVICE' }
  beforeEach(() => mScope.mockResolvedValue(SOCIEDAD))
  /** $100,000 sin IVA cada mes (o lo que diga `porMes`). */
  const ingresos = (porMes: Record<number, number> = {}) =>
    mIncome.mockImplementation(async (_v: string, { from }: { from: string }) => income(porMes[Number(from.slice(5, 7))] ?? 100_000_00))
  /** Filas «desde este mes»: [periodo, coeficiente, PTU pagada en centavos]. */
  const coef = (...filas: Array<[string, number, number?]>) =>
    mCoef.mockResolvedValue(filas.map(([period, coefficient, ptuPaidCents = 0]) => ({ period, coefficient, ptuPaidCents })))
  afterEach(() => mIncome.mockReset())

  it('🔴 0.1234 desde enero, en julio ($700,000 acumulados): utilidad $86,380, causado $25,914, previos $22,212, a pagar $3,702', async () => {
    ingresos()
    coef(['2026-01', 0.1234])
    const r = await getIsrProvisional('v1', '2026-07', 'GENERAL')
    expect(r).toMatchObject({
      personaMoral: true,
      coeficienteDeUtilidad: 0.1234,
      coeficienteDesde: '2026-01',
      ingresosAcumCents: 700_000_00,
      deduccionesAcumCents: 0,
      costoVentasAcumCents: 0,
      deduccionInversionesAcumCents: 0,
      ptuAplicadaCents: 0,
      perdidasFiscalesAplicadaCents: 0,
      utilidadFiscalCents: 86_380_00, // 700,000 × 0.1234
      isrCausadoCents: 25_914_00, // × 30 %
      pagosProvisionalesPreviosCents: 22_212_00, // junio: 600,000 × 0.1234 × 30 %
      retencionesIsrCents: 0,
      isrAPagarCents: 3_702_00,
    })
    // La sociedad no usa deducciones ni costo de lo vendido: ni se consultan.
    expect(p.expense.aggregate).not.toHaveBeenCalled()
    expect(mCogs).not.toHaveBeenCalled()
    expect(mDeprec).not.toHaveBeenCalled()
    expect(mCoef).toHaveBeenCalledWith('org1', 'EKU9003173C9', '2026-07')
  })

  it('🔴 PTU pagada de $40,000 (capturada desde mayo): mayo resta 1/8 ($5,000) y diciembre 8/8 ($40,000)', async () => {
    ingresos()
    coef(['2026-01', 0.1234], ['2026-05', 0.1234, 40_000_00])
    const mayo = await getIsrProvisional('v1', '2026-05', 'GENERAL')
    // 500,000 × 0.1234 = 61,700 − 5,000 = 56,700 × 30 % = 17,010; abril: 400,000 × 0.1234 × 30 % = 14,808.
    expect(mayo).toMatchObject({
      ptuPagadaCents: 40_000_00,
      ptuAplicadaCents: 5_000_00,
      utilidadFiscalCents: 56_700_00,
      isrCausadoCents: 17_010_00,
      pagosProvisionalesPreviosCents: 14_808_00,
      isrAPagarCents: 2_202_00,
    })
    const diciembre = await getIsrProvisional('v1', '2026-12', 'GENERAL')
    // 1,200,000 × 0.1234 = 148,080 − 40,000 = 108,080 × 30 % = 32,424; noviembre: 135,740 − 35,000 = 100,740 × 30 % = 30,222.
    expect(diciembre).toMatchObject({
      ptuAplicadaCents: 40_000_00,
      utilidadFiscalCents: 108_080_00,
      isrCausadoCents: 32_424_00,
      pagosProvisionalesPreviosCents: 30_222_00,
      isrAPagarCents: 2_202_00,
    })
  })

  // hz:fadcb147:D30 reescrita para el coeficiente (D18b): la sociedad ya no resta costo, así que lo que deja ISR en un mes sin ventas
  // es un coeficiente nuevo desde ese mes. «Sin ventas: no se causa ISR» sólo si de verdad no queda ISR.
  const conVentas = (porMes: Record<number, [number, number]>) =>
    mIncome.mockImplementation(async (_v: string, { from }: { from: string }) => income(...(porMes[Number(from.slice(5, 7))] ?? [0, 0])))

  it('🔴 D30 · febrero sin ventas con coeficiente nuevo desde febrero deja ISR estimado: no dice «no se causa ISR»', async () => {
    conVentas({ 1: [10_000_00, 3], 2: [0, 0] })
    coef(['2026-01', 0.1], ['2026-02', 0.2])
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    // 10,000 × 0.2 × 30 % = 600; enero pagó 10,000 × 0.1 × 30 % = 300.
    expect(r).toMatchObject({ isrCausadoCents: 600_00, pagosProvisionalesPreviosCents: 300_00, isrAPagarCents: 300_00, zeroActivity: false })
  })

  it('control · D30 · el mismo febrero sin ventas y con el coeficiente de enero: nada que pagar, «sin ventas»', async () => {
    conVentas({ 1: [10_000_00, 3], 2: [0, 0] })
    coef(['2026-01', 0.1])
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    expect(r).toMatchObject({ isrCausadoCents: 300_00, pagosProvisionalesPreviosCents: 300_00, isrAPagarCents: 0, zeroActivity: true })
  })

  it('D30 · enero sin ventas al que sólo le regresó mercancía: con coeficiente el costo no entra y no queda ISR', async () => {
    conVentas({ 1: [-20_00, 0] })
    mCogs.mockResolvedValue(-40_00)
    coef(['2026-01', 0.1])
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r).toMatchObject({ utilidadFiscalCents: 0, isrAPagarCents: 0, zeroActivity: true })
    expect(mCogs).not.toHaveBeenCalled()
  })

  it('la PTU se topa a la utilidad del pago (no la vuelve negativa)', async () => {
    ingresos({ 5: 10_000_00, 1: 0, 2: 0, 3: 0, 4: 0 })
    coef(['2026-01', 0.1], ['2026-05', 0.1, 80_000_00])
    const r = await getIsrProvisional('v1', '2026-05', 'GENERAL')
    expect(r).toMatchObject({ ptuAplicadaCents: 1_000_00, utilidadFiscalCents: 0, isrCausadoCents: 0, isrAPagarCents: 0 })
  })

  it('🔴 pérdida pendiente de $20,000, en marzo: se resta y se topa en cada mes (enero queda en 0)', async () => {
    ingresos()
    coef(['2026-01', 0.1234])
    mLoss.mockResolvedValue(20_000_00)
    const r = await getIsrProvisional('v1', '2026-03', 'GENERAL')
    // marzo: 37,020 − 20,000 = 17,020 × 30 % = 5,106; febrero: 24,680 − 20,000 = 4,680 × 30 % = 1,404; enero: 12,340 − 12,340 = 0.
    expect(r).toMatchObject({
      perdidasFiscalesAplicadaCents: 20_000_00,
      utilidadFiscalCents: 17_020_00,
      isrCausadoCents: 5_106_00,
      pagosProvisionalesPreviosCents: 1_404_00,
      isrAPagarCents: 3_702_00,
    })
  })

  it('🔴 medio centavo: $1,002.50 × 0.0180 = $18.045 sube a $18.05 y el 30 % ($5.415) a $5.42 (Codex código r1 #3)', async () => {
    ingresos({ 1: 1_002_50 })
    coef(['2026-01', 0.018])
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r).toMatchObject({ utilidadFiscalCents: 18_05, isrCausadoCents: 5_42, isrAPagarCents: 5_42 })
  })

  it('🔴 importes grandes: $90,072,150.01 × 99.9999 sin perder el centavo (el producto pasa de 2^53; Codex código r2 #3)', async () => {
    ingresos({ 1: 9_007_215_001 })
    coef(['2026-01', 99.9999])
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r).toMatchObject({ utilidadFiscalCents: 900_720_599_378, isrCausadoCents: 270_216_179_813 })
  })

  it('🔴 coeficiente 0 (primer año de operaciones): no hay pago, todo en 0', async () => {
    ingresos()
    coef(['2026-01', 0])
    const r = await getIsrProvisional('v1', '2026-06', 'GENERAL')
    expect(r).toMatchObject({ coeficienteDeUtilidad: 0, utilidadFiscalCents: 0, isrCausadoCents: 0, isrAPagarCents: 0 })
  })

  it('segundo ejercicio: 0 desde enero y el del primero desde marzo ⇒ marzo cubre enero a marzo, sin previos (LISR 14-I)', async () => {
    ingresos()
    coef(['2026-01', 0], ['2026-03', 0.12])
    const r = await getIsrProvisional('v1', '2026-03', 'GENERAL')
    // 300,000 × 0.12 = 36,000 × 30 % = 10,800; enero y febrero con 0 no pagaron.
    expect(r).toMatchObject({
      coeficienteDesde: '2026-03',
      isrCausadoCents: 10_800_00,
      pagosProvisionalesPreviosCents: 0,
      isrAPagarCents: 10_800_00,
    })
  })

  it('🔴 sin coeficiente de enero: error 409 con código, ANTES de calcular los ingresos (nunca un número inventado)', async () => {
    ingresos()
    for (const filas of [[], [['2026-03', 0.1]]] as Array<Array<[string, number]>>) {
      coef(...filas)
      const e = await getIsrProvisional('v1', '2026-07', 'GENERAL').catch((x: unknown) => x)
      expect(e).toBeInstanceOf(ConflictError)
      expect(e).toMatchObject({ statusCode: 409, code: 'FALTA_COEFICIENTE_DE_UTILIDAD', details: { periodo: '2026-01' } })
      expect((e as Error).message).toContain('enero de 2026')
    }
    expect(mIncome).not.toHaveBeenCalled()
  })

  it('🔴 coeficiente que baja en marzo (0.30 → 0.10): abril no vuelve a cobrar lo ya pagado (Codex plan r1 #5)', async () => {
    ingresos()
    coef(['2026-01', 0.3], ['2026-03', 0.1])
    const r = await getIsrProvisional('v1', '2026-04', 'GENERAL')
    // Pagado: enero 9,000; febrero 9,000 (18,000 acumulado); marzo 300,000 × 0.1 × 30 % = 9,000 causado ⇒ 0. Abril: 12,000 causado.
    expect(r).toMatchObject({ coeficienteDeUtilidad: 0.1, coeficienteDesde: '2026-03', isrCausadoCents: 12_000_00 })
    expect(r.pagosProvisionalesPreviosCents).toBe(18_000_00)
    expect(r.isrAPagarCents).toBe(0)
  })

  it('🔴 la retención que se acredita es la ACUMULADA del ejercicio (Codex plan r1 #6); la del mes sigue en su campo (Codex código r2 #8)', async () => {
    ingresos()
    coef(['2026-01', 0.25])
    mRetPorMes.mockResolvedValue({ '2026-01': 2_000_00 })
    mSalesRet.mockResolvedValue(null) // febrero no tiene retención propia
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    // enero: 100,000 × 0.25 × 30 % = 7,500 − 2,000 retenidos ⇒ pagó 5,500. Febrero: 15,000 − 2,000 − 5,500 = 7,500.
    expect(r).toMatchObject({
      isrCausadoCents: 15_000_00,
      retencionesIsrCents: 0, // febrero no tuvo retención
      retencionesIsrAcumCents: 2_000_00, // la que se acredita
      pagosProvisionalesPreviosCents: 5_500_00,
      isrAPagarCents: 7_500_00,
    })
    expect(mRetPorMes).toHaveBeenCalledWith('org1', 'EKU9003173C9', '2026-02')
  })

  it('🔴 la utilidad tiene piso en 0: con ingresos acumulados negativos la PTU aplicada no sale negativa (Codex plan r2 #9)', async () => {
    ingresos({ 1: -30_000_00, 2: 0, 3: 0, 4: 0, 5: 20_000_00 })
    coef(['2026-01', 0.1, 80_000_00])
    const r = await getIsrProvisional('v1', '2026-05', 'GENERAL')
    expect(r).toMatchObject({
      ingresosAcumCents: -10_000_00,
      ptuAplicadaCents: 0,
      perdidasFiscalesAplicadaCents: 0,
      utilidadFiscalCents: 0,
      isrCausadoCents: 0,
    })
  })

  it('🔴 sociedad con el RFC en dos organizaciones: 409 sin número (no se sabe cuál coeficiente vale; Codex plan r2 #6)', async () => {
    p.venue.findMany.mockResolvedValue([
      { id: 'v1', organizationId: 'org1' },
      { id: 'v2', organizationId: 'org2' },
    ])
    ingresos()
    coef(['2026-01', 0.1])
    const e = await getIsrProvisional('v1', '2026-03', 'GENERAL').catch((x: unknown) => x)
    expect(e).toMatchObject({ statusCode: 409, code: 'RFC_EN_VARIAS_ORGANIZACIONES' })
    expect(mIncome).not.toHaveBeenCalled()
  })

  it('un RFC de sociedad capturado con guiones o espacios sigue siendo de sociedad', async () => {
    mScope.mockResolvedValue({ ...SOCIEDAD, rfc: 'EKU-900317 3C9' })
    ingresos()
    coef(['2026-01', 0.1234])
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r).toMatchObject({ personaMoral: true, isrCausadoCents: 3_702_00 })
  })

  it('🔴 RESICO de una sociedad no cambia: tasa por tramo, sin coeficiente ni error', async () => {
    ingresos({ 6: 20_000_00 })
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.isrCausadoCents).toBe(200_00)
    expect(mCoef).not.toHaveBeenCalled()
  })

  it('🔴 la persona física en GENERAL no cambia: tarifa del art. 96 y sin leer coeficientes', async () => {
    mScope.mockResolvedValue({ ...SOCIEDAD, rfc: 'CACX7605101P8' })
    ingresos({ 1: 30_000_00 })
    const r = await getIsrProvisional('v1', '2026-01', 'GENERAL')
    expect(r).toMatchObject({
      personaMoral: false,
      coeficienteDeUtilidad: null,
      isrCausadoCents: applyTariff(30_000_00, tarifaArt96Acumulada(2026, 1)),
    })
    expect(mCoef).not.toHaveBeenCalled()
  })
})

describe('plan 4b · el ingreso del ISR es TODO el ingreso sin IVA (criterio 3)', () => {
  it('exento y no objeto incluidos: usa ingresosSinIvaCents, no la base gravable', async () => {
    const base = income(10000)
    mIncome.mockResolvedValue({ ...base, fiscalRevenue: { ...base.fiscalRevenue, ingresosSinIvaCents: 15000 } })
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.ingresosMesCents).toBe(15000)
    expect(r.isrCausadoCents).toBe(150) // 1 %
  })

  it('sin el campo (Ruling 4b-R9) usa la base gravable, como hoy', async () => {
    mIncome.mockResolvedValue(income(10000))
    expect((await getIsrProvisional('v1', '2026-06', 'RESICO')).ingresosMesCents).toBe(10000)
  })
})

describe('B4b · el ISR acumulado, mes por mes y en UNA foto (fallos 2 de la ronda 7 y 1 de la ronda 8; Codex r5 R5-9, r6 R6-2, r7 R7-1)', () => {
  it('🔴 T7-I1 · el tiempo máximo del ISR queda bajo el corte de 100 s del proxy de Cloudflare, para que REPORT_TIMEOUT llegue al navegador (un 524 nunca trae nuestro código)', () => {
    const CORTE_DEL_PROXY_MS = 100_000
    expect(TIEMPO_MAXIMO_DEL_ISR_MS).toBeLessThan(CORTE_DEL_PROXY_MS)
  })

  it('🔴 fallo 1 de la ronda 8 (Codex r7 R7-1) · todos los meses y locales en UNA foto, con el tiempo del ISR y el texto mensual', async () => {
    p.venue.findMany.mockResolvedValue([
      { id: 'v1', organizationId: 'org1', name: 'X', timezone: null },
      { id: 'v2', organizationId: 'org1', name: 'Y', timezone: null },
    ])
    mIncome.mockResolvedValue(income(10_000_00))
    await getIsrProvisional('v1', '2026-03', 'GENERAL')
    expect(conFotoDeReporte).toHaveBeenCalledTimes(1)
    expect((conFotoDeReporte as jest.Mock).mock.calls[0][0]).toMatchObject({
      venueName: 'X',
      from: '2026-01-01',
      to: '2026-03-31',
      tiempoMaximoMs: TIEMPO_MAXIMO_DEL_ISR_MS,
      mensajeDeTiempo: 'No pudimos calcular este mes de una vez; vuelve a intentarlo en unos minutos o escríbenos a soporte.',
    })
    expect(TIEMPO_MAXIMO_DEL_ISR_MS).toBe(90_000) // T7-I1: bajo el corte de 100 s de Cloudflare
    const llamadas = (estadoDeResultadosEnFoto as jest.Mock).mock.calls
    expect(llamadas).toHaveLength(6) // 3 meses × 2 locales
    expect(new Set(llamadas.map(c => c[0])).size).toBe(1) // la MISMA transacción para todos
    expect(llamadas[0][0]).toEqual({ foto: 'del ISR' })
  })

  it('🔴 fallo 2 de la ronda 7 (Codex r6 R6-2) · 30,000 órdenes al mes: noviembre y su acumulado salen exactos, mes por mes, sin chocar con el tope de 300,000', async () => {
    // El doble aplica el tope como el reporte real: un rango de N meses tiene 30,000 × N órdenes.
    const mesesDe = (from: string, to: string) =>
      (Number(to.slice(0, 4)) - Number(from.slice(0, 4))) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1
    let enCurso = 0
    let maximo = 0
    mIncome.mockImplementation(async (_venueId: string, { from, to }: { from: string; to: string }) => {
      const meses = mesesDe(from, to)
      if (30_000 * meses > 300_000) throw new ValidationError('El periodo tiene más de 300,000 ventas…', 'REPORT_TOO_LARGE')
      enCurso += 1
      maximo = Math.max(maximo, enCurso)
      await new Promise(r => setTimeout(r, 1))
      enCurso -= 1
      return income(1_000_00 * Number(from.slice(5, 7)), 30_000) // cada mes, un ingreso distinto: $1,000 × número de mes
    })
    const r = await getIsrProvisional('v1', '2026-11', 'RESICO')
    expect(r.ingresosMesCents).toBe(11_000_00)
    expect(r.ingresosAcumCents).toBe(66_000_00) // 1 + 2 + … + 11 miles: exacto
    expect(mIncome).toHaveBeenCalledTimes(11) // enero a noviembre, y noviembre se reusa como «el mes»
    expect(mIncome.mock.calls.every(c => mesesDe(c[1].from, c[1].to) === 1)).toBe(true) // nunca un rango de más de un mes
    expect(maximo).toBe(1) // uno tras otro
    mIncome.mockReset()
  })

  it('🔴 fallo 2 de la ronda 7 · GENERAL: el ISR causado del mes y el del mes anterior salen de la MISMA lista de meses, sin pedir uno más', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    await getIsrProvisional('v1', '2026-03', 'GENERAL')
    expect(mIncome).toHaveBeenCalledTimes(3) // enero, febrero y marzo, una vez cada uno
  })

  it('🔴 B4b · Codex r5 R5-9 y fallo 1 de la ronda 8: con cinco locales del RFC, uno a la vez dentro de la foto del ISR (una sola conexión)', async () => {
    p.venue.findMany.mockResolvedValue(['v1', 'v2', 'v3', 'v4', 'v5'].map(id => ({ id, organizationId: 'org1', name: id, timezone: null })))
    let enCurso = 0
    let maximo = 0
    mIncome.mockImplementation(async () => {
      enCurso += 1
      maximo = Math.max(maximo, enCurso)
      await new Promise(r => setTimeout(r, 5))
      enCurso -= 1
      return income(2_000_000)
    })
    await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(maximo).toBe(1)
    mIncome.mockReset() // `clearAllMocks` no borra un mockImplementation
  })
})

describe('B4b · T6 M5 (revisión final): el ISR es de UN mes, así que su error dice el texto mensual (salvo el de una venta)', () => {
  const MENSUAL = 'No pudimos calcular este mes de una vez; vuelve a intentarlo en unos minutos o escríbenos a soporte.'
  const RANGO = 'El periodo es muy grande para calcularlo de una vez; elige un rango más corto.'
  afterEach(() => mIncome.mockReset())

  it('🔴 un REPORT_TIMEOUT de adentro (con el texto del rango) sale con el texto mensual, mismo código y 503', async () => {
    mIncome.mockRejectedValue(new ServiceUnavailableError(RANGO, 'REPORT_TIMEOUT'))
    await expect(getIsrProvisional('v1', '2026-06', 'RESICO')).rejects.toMatchObject({
      message: MENSUAL,
      code: 'REPORT_TIMEOUT',
      statusCode: 503,
    })
  })

  it('🔴 un REPORT_TOO_LARGE del PERIODO (más de 300,000 órdenes) sale con el texto mensual; conserva código, 422 y details', async () => {
    const details = { motivo: 'PERIODO', limite: 300_000 }
    mIncome.mockRejectedValue(
      new ValidationError(
        'El periodo tiene más de 300,000 ventas y no se puede calcular de una vez; elige un rango más corto.',
        'REPORT_TOO_LARGE',
        details,
      ),
    )
    await expect(getIsrProvisional('v1', '2026-06', 'GENERAL')).rejects.toMatchObject({
      message: MENSUAL,
      code: 'REPORT_TOO_LARGE',
      statusCode: 422,
      details,
    })
  })

  it('control — un REPORT_TOO_LARGE de una VENTA conserva su texto, que nombra el folio', async () => {
    const porVenta = new ValidationError(
      'La venta F-1234 tiene demasiados renglones, descuentos o devoluciones para calcular este reporte. Escríbenos a soporte con ese folio.',
      'REPORT_TOO_LARGE',
      { motivo: 'ORDEN', folio: 'F-1234' },
    )
    mIncome.mockRejectedValue(porVenta)
    await expect(getIsrProvisional('v1', '2026-06', 'RESICO')).rejects.toBe(porVenta)
  })
})

/**
 * B4 r1 (fix 2; dictamen §3, fallo del contador = opción b para la fase 1): el ISR se causa al COBRAR, así que la venta de una tarjeta es
 * ingreso del mes en que se cobra; el estado de resultados (la base) la deja fuera e incluye lo pagado con saldo. La base NO se recalcula:
 * la respuesta dice cuánto falta y cuánto sobra, sobre el mismo tramo que usa la base (el mes en RESICO, el ejercicio en GENERAL).
 */
describe('B4 r1 (fix 2) · tarjetas de regalo en el ISR estimado: la diferencia, explícita y aditiva', () => {
  it('🔴 sin tarjetas: los dos importes en 0 y SIN aviso; la base y el ISR, como siempre', async () => {
    mIncome.mockResolvedValue(income(20_000_00))
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect([r.tarjetasCobradasNoIncluidasCents, r.pagadoConSaldoIncluidoCents, r.avisoTarjetasDeRegalo]).toEqual([0, 0, undefined])
    expect([r.ingresosMesCents, r.isrCausadoCents]).toEqual([20_000_00, 200_00])
  })

  it('🔴 RESICO: los importes del MES pedido, en la misma foto y por local; el aviso los dice; la base no cambia', async () => {
    p.venue.findMany.mockResolvedValue([
      { id: 'v1', organizationId: 'org1', name: 'X', timezone: null },
      { id: 'v2', organizationId: 'org1', name: 'Y', timezone: null },
    ])
    mIncome.mockResolvedValue(income(10_000_00))
    // marzo: v1 vendió $500 en tarjetas y cobró $100 sin IVA con saldo; v2, $250 y $0. Enero y febrero traen otros importes.
    mTarjetas.mockImplementation(async (_tx: unknown, v: { id: string }, f: { from: string }) =>
      f.from === '2026-03-01'
        ? v.id === 'v1'
          ? { cargasCents: 500_00, pagadoConSaldoSinIvaCents: 100_00 }
          : { cargasCents: 250_00, pagadoConSaldoSinIvaCents: 0 }
        : { cargasCents: 1_000_00, pagadoConSaldoSinIvaCents: 1_00 },
    )
    const r = await getIsrProvisional('v1', '2026-03', 'RESICO')
    expect([r.tarjetasCobradasNoIncluidasCents, r.pagadoConSaldoIncluidoCents]).toEqual([750_00, 100_00])
    expect(r.avisoTarjetasDeRegalo).toBe(
      'El ISR estimado no incluye $750.00 de tarjetas de regalo cobradas en el periodo y sí incluye $100.00 pagado con saldo de tarjetas; tu contador debe ajustarlo con el reporte de tarjetas.',
    )
    expect(r.ingresosMesCents).toBe(20_000_00) // 2 locales × $10,000: la base es la de siempre
    // ⭐ (B4 r1): RESICO usa sólo el MES pedido, así que sólo ése se lee (enero y febrero no): una llamada por local, con la MISMA
    // transacción del ISR y el rango del mes. El resultado es el mismo que cuando se leían los tres meses.
    expect(mTarjetas).toHaveBeenCalledTimes(2)
    expect(mTarjetas.mock.calls.every(c => c[2].from === '2026-03-01')).toBe(true)
    expect(new Set(mTarjetas.mock.calls.map(c => c[0])).size).toBe(1)
    expect(mTarjetas.mock.calls[0][0]).toEqual({ foto: 'del ISR' })
    expect(mTarjetas).toHaveBeenCalledWith(
      { foto: 'del ISR' },
      expect.objectContaining({ id: 'v2' }),
      { from: '2026-03-01', to: '2026-03-31' },
      expect.anything(),
    )
  })

  it('🔴 GENERAL: los importes del EJERCICIO (enero → mes), porque la base es acumulada; el aviso lo dice', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    mTarjetas.mockImplementation(async (_tx: unknown, _v: unknown, f: { from: string }) =>
      f.from === '2026-02-01'
        ? { cargasCents: 300_00, pagadoConSaldoSinIvaCents: 50_00 }
        : { cargasCents: 200_00, pagadoConSaldoSinIvaCents: 0 },
    )
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    expect([r.tarjetasCobradasNoIncluidasCents, r.pagadoConSaldoIncluidoCents]).toEqual([500_00, 50_00])
    expect(mTarjetas).toHaveBeenCalledTimes(2) // GENERAL sí lee enero y febrero: su base es acumulada
    expect(r.avisoTarjetasDeRegalo).toBe(
      'El ISR estimado no incluye $500.00 de tarjetas de regalo cobradas en lo que va del ejercicio y sí incluye $50.00 pagado con saldo de tarjetas; tu contador debe ajustarlo con el reporte de tarjetas.',
    )
  })

  it('🔴 un mes con sólo la devolución de una tarjeta vendida antes: importe negativo y aviso (el hueco también existe)', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    mTarjetas.mockImplementation(async (_tx: unknown, _v: unknown, f: { from: string }) =>
      f.from === '2026-06-01' ? { cargasCents: -300_00, pagadoConSaldoSinIvaCents: 0 } : SIN_TARJETAS,
    )
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.tarjetasCobradasNoIncluidasCents).toBe(-300_00)
    // ⭐ (B4 r1): con monto negativo el aviso dice «devueltas» y el monto en positivo, nunca «no incluye -$300.00 … cobradas».
    expect(r.avisoTarjetasDeRegalo).toBe(
      'El ISR estimado no descuenta $300.00 de tarjetas de regalo devueltas en el periodo y sí incluye $0.00 pagado con saldo de tarjetas; tu contador debe ajustarlo con el reporte de tarjetas.',
    )
  })

  it('⭐ (B4 r1) lo pagado con saldo NEGATIVO (más devoluciones que cobros) también se dice como devuelto', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    mTarjetas.mockImplementation(async (_tx: unknown, _v: unknown, f: { from: string }) =>
      f.from === '2026-06-01' ? { cargasCents: 200_00, pagadoConSaldoSinIvaCents: -50_00 } : SIN_TARJETAS,
    )
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.avisoTarjetasDeRegalo).toBe(
      'El ISR estimado no incluye $200.00 de tarjetas de regalo cobradas en el periodo y sí resta $50.00 de devoluciones de lo pagado con saldo de tarjetas; tu contador debe ajustarlo con el reporte de tarjetas.',
    )
  })
})

/**
 * S8b ronda 1 (ruling del controlador, investigación docs/audit/2026-10-30-saldo-a-favor/isr-devolucion-a-saldo.md): la devolución a saldo
 * resta en su mes (diseño de hoy). En persona física con actividad empresarial a flujo de efectivo (LISR 105 fr. I, «efectivamente
 * erogadas») podría no restar hasta que la clienta gaste el saldo: el estimado lo AVISA al contador, en el mismo texto de avisos. De los
 * dos regímenes de `IsrRegime`, ese es GENERAL (RESICO no lleva el aviso: el SAT resta los CFDI de egreso en su prellenado).
 */
describe('S8b · aviso de devoluciones a saldo a favor (GENERAL, flujo de efectivo)', () => {
  const mEstado = estadoDeResultadosEnFoto as jest.Mock
  const delegar = mEstado.getMockImplementation()!
  afterEach(() => mEstado.mockImplementation(delegar))
  /** Cada mes avisa, por el gancho del estado de resultados, lo que su base restó de devoluciones a saldo (sin IVA). */
  const conDevolucionesASaldo = (porMes: Record<string, number>) =>
    mEstado.mockImplementation(
      async (tx: unknown, v: { id: string }, f: { from: string }, l: unknown, alDevolverASaldo?: (c: number) => void) => {
        if (porMes[f.from]) alDevolverASaldo?.(porMes[f.from])
        return delegar(tx, v, f, l)
      },
    )
  const AVISO = (monto: string) =>
    `El ISR estimado resta ${monto} de devoluciones que se dieron como saldo a favor en lo que va del ejercicio; si tributas por flujo de efectivo, tu contador puede restarlas hasta que tu cliente gaste ese saldo.`

  it('🔴 (a) GENERAL con devoluciones a saldo en el ejercicio: el aviso dice cuánto restó; la base no cambia', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    conDevolucionesASaldo({ '2026-01-01': 100_00, '2026-02-01': 50_00 })
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    expect(r.avisoTarjetasDeRegalo).toBe(AVISO('$150.00'))
    expect(r.devueltoASaldoAvisadoCents).toBe(150_00) // la cifra del aviso, para decirlo en el idioma del panel
    expect(r.ingresosAcumCents).toBe(20_000_00)
    // Ningún campo nuevo: los importes de tarjetas siguen en 0.
    expect([r.tarjetasCobradasNoIncluidasCents, r.pagadoConSaldoIncluidoCents]).toEqual([0, 0])
  })

  it('(a) con tarjetas de regalo también: los dos avisos, uno tras otro, en el mismo texto', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    mTarjetas.mockImplementation(async (_tx: unknown, _v: unknown, f: { from: string }) =>
      f.from === '2026-02-01' ? { cargasCents: 300_00, pagadoConSaldoSinIvaCents: 0 } : SIN_TARJETAS,
    )
    conDevolucionesASaldo({ '2026-02-01': 80_00 })
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    expect(r.avisoTarjetasDeRegalo).toBe(
      'El ISR estimado no incluye $300.00 de tarjetas de regalo cobradas en lo que va del ejercicio y sí incluye $0.00 pagado con saldo de tarjetas; tu contador debe ajustarlo con el reporte de tarjetas. ' +
        AVISO('$80.00'),
    )
  })

  it('🔴 (b) RESICO no lo lleva aunque haya devoluciones a saldo en el mes', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    conDevolucionesASaldo({ '2026-06-01': 100_00 })
    const r = await getIsrProvisional('v1', '2026-06', 'RESICO')
    expect(r.avisoTarjetasDeRegalo).toBeUndefined()
    expect(r.devueltoASaldoAvisadoCents).toBeUndefined()
  })

  it('🔴 (c) GENERAL sin devoluciones a saldo: sin aviso', async () => {
    mIncome.mockResolvedValue(income(10_000_00))
    const r = await getIsrProvisional('v1', '2026-02', 'GENERAL')
    expect(r.avisoTarjetasDeRegalo).toBeUndefined()
  })
})
