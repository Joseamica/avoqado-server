import { Prisma } from '@prisma/client'
import { getBasicMetricsData, getBasicMetricsDetailsPage, getChartData } from '@/services/dashboard/generalStats.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'

// El Inicio también trae las ventas del Resumen (Asana 1221065540549451); aquí no se prueban.
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({
  getSalesSummary: jest.fn().mockResolvedValue({ summary: { grossSales: 0, discounts: 0, refunds: 0, netSales: 0 } }),
}))
jest.mock('@/services/legacy/qrPayments.legacy.service', () => ({
  MINDFORM_NEW_VENUE_ID: 'cmisvi38o001fhr2828ygmxi2',
  getLegacyPayments: jest.fn(),
  forEachLegacyPaymentPage: jest.fn(),
}))

const RANGO = { fromDate: '2026-10-14T06:00:00.000Z', toDate: '2026-10-15T05:59:59.999Z' }
/**
 * Texto de una llamada a `$queryRaw` con plantilla: las cadenas y los fragmentos `Prisma.Sql` que lleva dentro. Se reconocen por su
 * forma (`strings`), no con `instanceof Prisma.Sql`: el cliente generado exporta `Sql` sólo como tipo, en ejecución es `undefined`.
 */
const esFragmentoSql = (v: unknown): v is Prisma.Sql => !!v && typeof v === 'object' && Array.isArray((v as { strings?: unknown }).strings)
const textoDe = (llamada: unknown[]) => {
  const [cadenas, ...valores] = llamada as [TemplateStringsArray, ...unknown[]]
  return [...cadenas, ...valores.map(v => (esFragmentoSql(v) ? v.sql : ''))].join(' ')
}

beforeEach(() => {
  ;(prismaMock.$queryRaw as jest.Mock).mockReset()
  ;(prismaMock.payment.findMany as jest.Mock).mockReset()
  ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ id: 'v1', timezone: 'UTC' })
})

describe('Inicio (basic-metrics) · tarjetas de regalo', () => {
  it('🔴 el KPI se suma en SQL sin las cuentas de tarjetas', async () => {
    ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0, fiveStar: 0 }])
    await getBasicMetricsData('v1', { ...RANGO, responseMode: 'aggregated-v1' })
    expect(textoDe((prismaMock.$queryRaw as jest.Mock).mock.calls[0])).toContain(
      'gc_oi."orderId" = p."orderId" AND gc_oi."giftCardId" IS NOT NULL',
    )
  })

  it('el detalle (exportar) usa el mismo filtro que el KPI', async () => {
    ;(prismaMock.payment.findMany as jest.Mock).mockResolvedValue([])
    await getBasicMetricsDetailsPage('v1', { ...RANGO, kind: 'payments', limit: 10 })
    // D2: el filtro va dentro del AND de la hora real del cobro.
    expect((prismaMock.payment.findMany as jest.Mock).mock.calls[0][0].where.AND[0].order).toEqual({
      status: { not: 'CANCELLED' },
      items: { none: { giftCardId: { not: null } } },
    })
  })
})

describe('gráficas por orden (staff_ranking, channel_mix, peak_hours…) · tarjetas de regalo', () => {
  // Todas comparten `orderScope`: la cuenta de tarjetas es una orden pero no una venta.
  it.each(['staff-ranking', 'channel-mix', 'peak-hours', 'category-mix', 'revenue-trends'])(
    '🔴 %s se agrega en SQL sin las cuentas de tarjetas',
    async tipo => {
      ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([])
      await getChartData('v1', tipo, RANGO)
      const consultas = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(textoDe)
      expect(consultas.length).toBeGreaterThan(0)
      for (const sql of consultas) {
        expect(sql).toContain('gc_oi."orderId" = o.id AND gc_oi."giftCardId" IS NOT NULL')
      }
    },
  )
})
