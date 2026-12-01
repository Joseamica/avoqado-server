import { TOPE_DEL_DESGLOSE_MS, getBasicMetricsData, getBasicMetricsDetailsPage } from '@/services/dashboard/generalStats.dashboard.service'
import { prismaMock } from '@tests/__helpers__/setup'

const mockFetchPaymentsForAnalytics = jest.fn()
const mockGetLegacyPayments = jest.fn()
const MINDFORM_VENUE_ID = 'cmisvi38o001fhr2828ygmxi2'

jest.mock('@/services/legacy/mergedPayments.service', () => ({
  fetchPaymentsForAnalytics: (...args: unknown[]) => mockFetchPaymentsForAnalytics(...args),
}))
const mockGetSalesSummary = jest.fn()
jest.mock('@/services/dashboard/sales-summary.dashboard.service', () => ({
  getSalesSummary: (...args: unknown[]) => mockGetSalesSummary(...args),
}))
jest.mock('@/services/legacy/qrPayments.legacy.service', () => ({
  MINDFORM_NEW_VENUE_ID: 'cmisvi38o001fhr2828ygmxi2',
  getLegacyPayments: (...args: unknown[]) => mockGetLegacyPayments(...args),
}))

const VENUE_ID = 'venue-compact'
const RANGE = {
  fromDate: '2026-08-01T00:00:00.000Z',
  toDate: '2026-08-31T23:59:59.999Z',
}

describe('getBasicMetricsData — aggregated-v1 is bounded and legacy-compatible', () => {
  beforeEach(() => {
    ;(prismaMock.$queryRaw as jest.Mock).mockReset()
    ;(prismaMock.payment.findMany as jest.Mock).mockReset()
    ;(prismaMock.review.findMany as jest.Mock).mockReset()
    ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ id: VENUE_ID, timezone: 'UTC' })
    mockFetchPaymentsForAnalytics.mockReset()
    mockGetLegacyPayments.mockReset()
    mockGetSalesSummary.mockReset()
    mockGetSalesSummary.mockResolvedValue({ summary: { grossSales: 520, discounts: 20, refunds: 0, netSales: 500 } })
  })

  it('returns server aggregates without materializing payment or review rows', async () => {
    ;(prismaMock.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([
        { method: 'Efectivo', weekday: 1, total: 120, count: 2, tips: 10, tipPercentageSum: 15 },
        { method: 'Tarjeta', weekday: 1, total: 80, count: 1, tips: 5, tipPercentageSum: 5 },
        { method: 'Tarjeta', weekday: 5, total: 300, count: 2, tips: 15, tipPercentageSum: 20 },
      ])
      .mockResolvedValueOnce([{ total: 7, fiveStar: 4 }])

    const data = await getBasicMetricsData(VENUE_ID, { ...RANGE, responseMode: 'aggregated-v1' })

    expect(data).toEqual({
      responseMode: 'aggregated-v1',
      payments: [],
      reviews: [],
      paymentMethodsData: [
        { method: 'Efectivo', total: 120, count: 2 },
        { method: 'Tarjeta', total: 380, count: 3 },
      ],
      summary: {
        totalAmount: 500,
        totalTransactions: 5,
        totalTips: 30,
        avgTipPercentage: 8,
      },
      reviewStats: { total: 7, fiveStar: 4 },
      // «Ventas netas/brutas» del Inicio: las mismas del Resumen de ventas (Asana 1221065540549451).
      ventas: { grossSales: 520, discounts: 20, refunds: 0, netSales: 500 },
      performanceByWeekday: [0, 200, 0, 0, 0, 300, 0],
      meta: {
        paymentsTruncated: true,
        paymentsTotal: 5,
        reviewsTruncated: true,
        reviewsTotal: 7,
      },
    })
    expect(prismaMock.payment.findMany).not.toHaveBeenCalled()
    expect(prismaMock.review.findMany).not.toHaveBeenCalled()
    expect(mockFetchPaymentsForAnalytics).not.toHaveBeenCalled()
    expect(mockGetSalesSummary).toHaveBeenCalledWith(VENUE_ID, {
      startDate: RANGE.fromDate,
      endDate: RANGE.toDate,
      timezone: 'UTC',
      skipStaffCommissions: true,
    })
  })

  // Codex r1 #4: el cálculo del Resumen es una lectura más; si truena, el Inicio no pierde sus tarjetas, sólo el desglose («—»).
  it('el Resumen de ventas truena: las tarjetas siguen y el desglose sale vacío', async () => {
    ;(prismaMock.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([{ method: 'Efectivo', weekday: 1, total: 120, count: 2, tips: 10, tipPercentageSum: 15 }])
      .mockResolvedValueOnce([{ total: 0, fiveStar: 0 }])
    mockGetSalesSummary.mockRejectedValue(new Error('statement timeout'))

    const data = await getBasicMetricsData(VENUE_ID, { ...RANGE, responseMode: 'aggregated-v1' })

    expect(data.summary.totalAmount).toBe(120)
    expect(data.ventas).toBeNull()
  })

  // Codex r2 #3: una consulta lenta del Resumen no retiene la tarjeta; pasado el tope, el desglose sale vacío.
  it('el Resumen de ventas tarda más que el tope: las tarjetas contestan y el desglose sale vacío', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    try {
      ;(prismaMock.$queryRaw as jest.Mock)
        .mockResolvedValueOnce([{ method: 'Efectivo', weekday: 1, total: 120, count: 2, tips: 10, tipPercentageSum: 15 }])
        .mockResolvedValueOnce([{ total: 0, fiveStar: 0 }])
      mockGetSalesSummary.mockReturnValue(new Promise(() => {}))

      const pendiente = getBasicMetricsData(VENUE_ID, { ...RANGE, responseMode: 'aggregated-v1' })
      await jest.advanceTimersByTimeAsync(TOPE_DEL_DESGLOSE_MS)
      const data = await pendiente

      expect(data.summary.totalAmount).toBe(120)
      expect(data.ventas).toBeNull()
    } finally {
      jest.useRealTimers()
    }
  })

  it('keeps the complete minimal compatibility rows when responseMode is absent', async () => {
    ;(prismaMock.$queryRaw as jest.Mock)
      .mockResolvedValueOnce([{ method: 'Efectivo', weekday: 6, total: 25, count: 1, tips: 3, tipPercentageSum: 12 }])
      .mockResolvedValueOnce([{ total: 1, fiveStar: 1 }])
    ;(prismaMock.payment.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'p1', amount: 25, tipAmount: 3, method: 'CASH', createdAt: new Date('2026-08-01T12:00:00Z') },
    ])
    ;(prismaMock.review.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'r1', overallRating: 5, createdAt: new Date('2026-08-01T13:00:00Z') },
    ])

    const data = await getBasicMetricsData(VENUE_ID, RANGE)

    expect(data.payments).toHaveLength(1)
    expect(data.reviews).toHaveLength(1)
    expect(data).not.toHaveProperty('responseMode')
    expect(data.performanceByWeekday).toEqual([0, 0, 0, 0, 0, 0, 25])
    expect(prismaMock.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1001 }))
    expect(prismaMock.review.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1001 }))
    expect(mockFetchPaymentsForAnalytics).not.toHaveBeenCalled()
  })
})

describe('getBasicMetricsDetailsPage — explicit exports page through all rows', () => {
  beforeEach(() => {
    ;(prismaMock.payment.findMany as jest.Mock).mockReset()
    ;(prismaMock.review.findMany as jest.Mock).mockReset()
    ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ id: VENUE_ID, timezone: 'UTC' })
    mockGetLegacyPayments.mockReset()
  })

  it('returns at most 500 transformed payments plus a cursor for the next page', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({
      id: `payment-${index.toString().padStart(3, '0')}`,
      amount: index + 1,
      tipAmount: 1,
      method: 'CREDIT_CARD',
      createdAt: new Date(`2026-08-${String(31 - (index % 28)).padStart(2, '0')}T12:00:00Z`),
    }))
    ;(prismaMock.payment.findMany as jest.Mock).mockResolvedValueOnce(rows)

    const page = await getBasicMetricsDetailsPage(VENUE_ID, {
      ...RANGE,
      kind: 'payments',
      limit: 500,
    })

    expect(page.items).toHaveLength(500)
    expect(page.nextCursor).toBe('payment-499')
    expect(prismaMock.payment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 501,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    )
  })

  it('applies the supplied cursor and bounds review export pages too', async () => {
    ;(prismaMock.review.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'review-2', overallRating: 4, createdAt: new Date('2026-08-02T12:00:00Z') },
    ])

    const page = await getBasicMetricsDetailsPage(VENUE_ID, {
      ...RANGE,
      kind: 'reviews',
      cursor: 'review-1',
      limit: 500,
    })

    expect(page.nextCursor).toBeNull()
    expect(page.items).toEqual([{ id: 'review-2', stars: 4, createdAt: '2026-08-02T12:00:00.000Z' }])
    expect(prismaMock.review.findMany).toHaveBeenCalledWith(expect.objectContaining({ cursor: { id: 'review-1' }, skip: 1, take: 501 }))
  })

  it('pagina las dos bases de MindForm sin materializar su historial completo', async () => {
    ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ id: MINDFORM_VENUE_ID, timezone: 'America/Mexico_City' })
    ;(prismaMock.payment.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'native-1', amount: 10, tipAmount: 0, method: 'CASH', createdAt: new Date('2026-08-20T12:00:00Z') },
    ])
    mockGetLegacyPayments.mockResolvedValueOnce({
      rows: [{ id: 'legacy-1', amount: 20, tipAmount: 1, method: 'CARD', createdAt: new Date('2026-08-19T12:00:00Z') }],
      total: 1,
    })

    const page = await getBasicMetricsDetailsPage(MINDFORM_VENUE_ID, { ...RANGE, kind: 'payments', limit: 1 })

    expect(page.items.map(item => item.id)).toEqual(['native-1'])
    expect(page.nextCursor).toEqual(expect.stringMatching(/^mf:/))
    expect(prismaMock.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 2 }))
    expect(mockGetLegacyPayments).toHaveBeenCalledWith(expect.objectContaining({ limit: 2 }))
    expect(mockFetchPaymentsForAnalytics).not.toHaveBeenCalled()
  })
})
