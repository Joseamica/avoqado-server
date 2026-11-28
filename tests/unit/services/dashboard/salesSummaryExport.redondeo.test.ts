/**
 * 🔴 DINERO — Redondeo de efectivo en el ARCHIVO del Resumen de ventas (Codex código r1 #2 y #6).
 *
 * Una venta de $39.92 cobrada en $40.00: la venta sigue exacta, pero el «Estado del periodo» dice dónde está el DINERO, y en el cajón
 * hay $40.00. Y «Por periodo» no pierde los ajustes de cada día aunque su neto sea 0.
 */
jest.mock('../../../../src/utils/prismaClient', () => ({ __esModule: true, default: {} }))
import * as svc from '../../../../src/services/dashboard/sales-summary.dashboard.service'

const resumen = {
  grossSales: 39.92,
  items: 1,
  serviceCosts: 0,
  discounts: 0,
  refunds: 0,
  netSales: 39.92,
  deferredSales: 0,
  taxes: 0,
  tips: 0,
  platformFees: 0,
  staffCommissions: 0,
  commissions: 0,
  totalCollected: 39.92,
  netProfit: 39.92,
  transactionCount: 1,
}
const base: svc.SalesSummaryResponse = {
  dateRange: { startDate: new Date('2026-11-11'), endDate: new Date('2026-11-12') },
  reportType: 'summary',
  summary: resumen,
  filtered: false,
}
const vacio = (): svc.MoneyDestination => ({
  collected: 0,
  refunds: 0,
  refundCount: 0,
  platformFee: 0,
  netToReceive: 0,
  transactionCount: 0,
})

describe('Estado del periodo · redondeo de efectivo', () => {
  it('🔴 «Ya en tu mano» y «Te queda» con $40.00 (venta + ajuste); «Cobraste» sigue con la venta exacta', () => {
    const report: svc.SalesSummaryResponse = {
      ...base,
      summary: { ...resumen, cashRounding: 0.08 },
      statementDestinations: {
        drawer: {
          collected: 39.92,
          refunds: 0,
          refundCount: 0,
          platformFee: 0,
          netToReceive: 39.92,
          transactionCount: 1,
          cashRounding: 0.08,
        },
        terminal: vacio(),
        online: vacio(),
        other: vacio(),
        tenderCommissions: 0,
      },
    }
    const { rows } = svc.flattenSalesSummaryForExport(report, ['statement'])
    const monto = (label: string) => rows.find(r => r.label === label)?.amount
    expect(monto('Cobraste')).toBe(39.92)
    expect(monto('Redondeo de efectivo (en el cajón, no es venta)')).toBe(0.08)
    expect(monto('Te queda')).toBe(40)
    expect(monto('Ya en tu mano (efectivo)')).toBe(40)
  })

  it('🔴 cuenta que queda debiendo 2¢ (Codex código r2 #2): el ajuste sale de los cobros del cajón, no del Resumen', () => {
    // $98.98 «hacia abajo» (−0.48) en una cuenta abierta: el Resumen la excluye (cashRounding 0), pero el cajón recibió $98.50.
    const report: svc.SalesSummaryResponse = {
      ...base,
      summary: { ...resumen, cashRounding: 0 },
      statementDestinations: {
        drawer: {
          collected: 98.98,
          refunds: 0,
          refundCount: 0,
          platformFee: 0,
          netToReceive: 98.98,
          transactionCount: 1,
          cashRounding: -0.48,
        },
        terminal: vacio(),
        online: vacio(),
        other: vacio(),
        tenderCommissions: 0,
      },
    }
    const { rows } = svc.flattenSalesSummaryForExport(report, ['statement'])
    const monto = (label: string) => rows.find(r => r.label === label)?.amount
    expect(monto('Ya en tu mano (efectivo)')).toBe(98.5)
    expect(monto('Te queda')).toBe(98.5)
    expect(monto('Redondeo de efectivo (en el cajón, no es venta)')).toBe(-0.48)
  })

  it('sin ajuste (o un servidor de antes sin el campo): las filas de siempre, sin renglón de redondeo', () => {
    const report: svc.SalesSummaryResponse = {
      ...base,
      statementDestinations: {
        drawer: { collected: 40, refunds: 0, refundCount: 0, platformFee: 0, netToReceive: 40, transactionCount: 1 },
        terminal: vacio(),
        online: vacio(),
        other: vacio(),
        tenderCommissions: 0,
      },
    }
    const { rows } = svc.flattenSalesSummaryForExport(report, ['statement'])
    expect(rows.some(r => r.label.startsWith('Redondeo'))).toBe(false)
    expect(rows.find(r => r.label === 'Ya en tu mano (efectivo)')?.amount).toBe(40)
  })
})

describe('Por periodo · redondeo de efectivo', () => {
  const dia = (period: string, cashRounding: number) => ({
    period,
    periodLabel: period,
    metrics: { ...resumen, cashRounding },
  })
  const report: svc.SalesSummaryResponse = {
    ...base,
    reportType: 'days',
    summary: { ...resumen, cashRounding: 0 },
    byPeriod: [dia('2026-11-11', 0.08), dia('2026-11-12', -0.08), dia('2026-11-13', 0)],
  }

  it('🔴 cada día con ajuste lleva su renglón de redondeo; el día sin ajuste no', () => {
    const { rows } = svc.flattenSalesSummaryForExport(report, ['byPeriod'])
    const redondeos = rows.filter(r => r.section === 'byPeriod' && r.label.includes('Redondeo de efectivo'))
    expect(redondeos.map(r => [r.label.split(' · ')[0], r.amount])).toEqual([
      ['2026-11-11', 0.08],
      ['2026-11-12', -0.08],
    ])
  })

  it('🔴 +$0.08 un día y −$0.08 otro: el renglón de «Totales» sale aunque el neto sea 0', () => {
    const { rows } = svc.flattenSalesSummaryForExport(report, ['totals', 'byPeriod'])
    expect(rows.find(r => r.section === 'totals' && r.label.startsWith('Redondeo de efectivo'))).toMatchObject({ amount: 0 })
  })

  it('sin ajuste en ningún periodo, ni el renglón de totales ni los de periodo', () => {
    const sin = { ...report, byPeriod: [dia('2026-11-11', 0)] }
    const { rows } = svc.flattenSalesSummaryForExport(sin, ['totals', 'byPeriod'])
    expect(rows.some(r => r.label.includes('Redondeo'))).toBe(false)
  })
})
