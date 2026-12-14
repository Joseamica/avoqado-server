/**
 * hz:fa9494ad:D14: «Pagado en línea» (el anticipo de una reserva, aplicado como cobro a la cuenta de la llegada) ES venta, pero no es
 * dinero nuevo ese día. El Resumen lo cuenta en las ventas y lo resta de «Total cobrado»; no cuenta como transacción, no entra al estado
 * del periodo («Te queda», «Llega a tu banco») y las barras suman la cabecera. La prueba con Postgres de verdad la corre otra pieza.
 */
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { sqlPaymentIsNotReservationPrepayment, sqlPaymentIsReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'
import { prismaMock } from '@tests/__helpers__/setup'

const TZ = 'America/Mexico_City'
const FROM = '2026-11-11T06:00:00.000Z'
const TO = '2026-11-13T05:59:59.999Z'
const DIA_12 = new Date('2026-11-12T06:00:00.000Z')

function m(modelo: string, metodo: string, valor: unknown) {
  const p = prismaMock as any
  p[modelo] = p[modelo] ?? {}
  p[modelo][metodo] = p[modelo][metodo] ?? jest.fn()
  p[modelo][metodo].mockResolvedValue(valor)
}

/** Una cuenta de $116 cobrada con $66 de tarjeta y $50 «Pagado en línea»: la base contesta por la forma de cada consulta. */
function cuentaConAnticipo() {
  ;(prismaMock as any).$queryRawUnsafe = jest.fn().mockImplementation(async (sql: string) => {
    if (sql.includes('AS subtotal')) return [{ subtotal: 116, prepayment_applied: 50 }]
    if (sql.includes('AS tips')) return [{ tips: 0, cash_rounding: 0, cobros: 1 }]
    if (sql.includes('gross_sales')) return [{ period: DIA_12, gross_sales: 116, prepayment_applied: 50, order_count: 1 }]
    if (sql.includes('payment_amount')) return [{ period: DIA_12, payment_amount: 116, tips: 0, transaction_count: 1 }]
    return []
  })
  ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([])
  m('payment', 'aggregate', { _sum: { amount: null, tipAmount: null }, _count: 0 })
  m('order', 'aggregate', { _sum: { remainingBalance: null }, _count: 0 })
  m('commissionCalculation', 'aggregate', { _sum: { netCommission: null } })
  m('payment', 'count', 0)
  m('payment', 'groupBy', [])
  m('giftCard', 'findFirst', null)
}
const sqls = () => (prismaMock as any).$queryRawUnsafe.mock.calls.map((c: unknown[]) => String(c[0])) as string[]

describe('Resumen de ventas · «Pagado en línea» (hz:fa9494ad:D14)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    cuentaConAnticipo()
  })

  it('🔴 la cabecera: es venta ($116) pero «Total cobrado» sólo trae lo nuevo ($66), y lo aplicado sale aparte', async () => {
    const { summary } = await getSalesSummary('venue-1', { startDate: FROM, endDate: TO, timezone: TZ })
    expect(summary.netSales).toBe(116)
    expect(summary.totalCollected).toBe(66)
    expect(summary.reservationPrepaymentsApplied).toBe(50)
    expect(summary.netProfit).toBe(116) // la ganancia es de la venta, no del flujo del día
  })

  it('lo aplicado se suma por CUENTA en el mismo enunciado que las ventas, sólo de las cuentas que ya son venta', async () => {
    await getSalesSummary('venue-1', { startDate: FROM, endDate: TO, timezone: TZ })
    const brutas = sqls().find(sql => sql.includes('AS subtotal'))!
    expect(brutas).toContain('FILTER (WHERE cuenta.es_venta) AS prepayment_applied')
    expect(brutas).toContain(sqlPaymentIsReservationPrepayment('r').sql)
  })

  it('🔴 no cuenta como transacción (cabecera y barras)', async () => {
    await getSalesSummary('venue-1', { startDate: FROM, endDate: TO, timezone: TZ, reportType: 'days' })
    const cobros = sqls().find(sql => sql.includes('AS tips'))!
    expect(cobros).toContain(`AND ${sqlPaymentIsNotReservationPrepayment('p').sql}`)
    const barras = sqls().find(sql => sql.includes('payment_amount'))!
    expect(barras).toContain(`AND ${sqlPaymentIsNotReservationPrepayment('"Payment"').sql}`)
  })

  it('🔴 las barras restan lo mismo que la cabecera: suman «Total cobrado»', async () => {
    const r = await getSalesSummary('venue-1', { startDate: FROM, endDate: TO, timezone: TZ, reportType: 'days' })
    expect(r.byPeriod).toHaveLength(1)
    expect(r.byPeriod![0].metrics.totalCollected).toBe(66)
    const barras = sqls().find(sql => sql.includes('gross_sales'))!
    expect(barras).toContain('FILTER (WHERE cuenta.es_venta), 0) as prepayment_applied')
  })

  it('🔴 no entra al estado del periodo («Te queda», «Llega a tu banco») ni a sus devoluciones', async () => {
    await getSalesSummary('venue-1', { startDate: FROM, endDate: TO, timezone: TZ, includeMerchantBreakdown: true })
    const consultas = (prismaMock as any).$queryRaw.mock.calls.map((c: unknown[]) => {
      const [cadenas, ...valores] = c as [TemplateStringsArray, ...unknown[]]
      return [...cadenas, ...valores.map(v => (v as { sql?: string })?.sql ?? '')].join(' ')
    }) as string[]
    const delEstado = consultas.filter(sql => sql.includes('FROM "Payment" p') && sql.includes('GROUP BY'))
    expect(delEstado.length).toBeGreaterThan(0)
    for (const sql of delEstado) expect(sql).toContain(sqlPaymentIsNotReservationPrepayment('p').sql)
  })

  it('regresión: sin anticipo, «Total cobrado» sigue siendo las ventas netas', async () => {
    ;(prismaMock as any).$queryRawUnsafe.mockImplementation(async (sql: string) =>
      sql.includes('AS subtotal') ? [{ subtotal: 116 }] : sql.includes('AS tips') ? [{ tips: 0, cobros: 1 }] : [],
    )
    const { summary } = await getSalesSummary('venue-1', { startDate: FROM, endDate: TO, timezone: TZ })
    expect(summary.totalCollected).toBe(116)
    expect(summary.reservationPrepaymentsApplied).toBe(0)
  })
})
