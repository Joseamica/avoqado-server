import { prismaMock } from '@tests/__helpers__/setup'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '@/services/reservation/reservationPrepaymentMarks'

/**
 * hz:fa9494ad:D14 · pieza 4 — el reporte «Reembolsos» dice cuánto se le devolvió al cliente. «Deshacer llegada» anula el anticipo
 * «Pagado en línea» con una fila REFUND que hereda su medio, pero ese dinero NO sale: se queda en la reserva (su cancelación lo
 * devuelve aparte). Contarla aquí inflaría «Total reembolsado» con dinero que nadie devolvió.
 */
describe('Reporte de reembolsos · el reverso del anticipo pagado en línea', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.exchange.count.mockResolvedValue(0)
    prismaMock.payment.aggregate.mockResolvedValue({ _sum: { amount: null } })
    prismaMock.payment.findMany.mockResolvedValue([])
  })

  it('🔴 deja fuera las filas REFUND del medio «Pagado en línea»', async () => {
    const { getRefundsReport } = await import('@/services/dashboard/refunds.dashboard.service')

    await getRefundsReport('venue-1', { startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-31T23:59:59.999Z' })

    const where = prismaMock.payment.findMany.mock.calls[0][0].where
    expect(where.AND).toEqual(expect.arrayContaining([WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT]))
    // Y sólo los completados: uno que falló no devolvió nada, y la pantalla no enseña el estado de la fila (hz:2949dded:D3).
    expect(where).toMatchObject({ venueId: 'venue-1', type: 'REFUND', status: 'COMPLETED' })
  })

  it('sigue sumando un reembolso normal', async () => {
    prismaMock.payment.findMany.mockResolvedValue([
      {
        id: 'ref-1',
        amount: '-100.00',
        tipAmount: '-10.00',
        status: 'COMPLETED',
        method: 'CASH',
        createdAt: new Date('2026-12-10T18:00:00Z'),
        processorData: { originalPaymentId: 'pay-1', refundReason: 'RETURNED_GOODS' },
        processedBy: null,
        order: { orderNumber: 'A-1' },
      },
    ])
    const { getRefundsReport } = await import('@/services/dashboard/refunds.dashboard.service')

    const r = await getRefundsReport('venue-1', { startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-31T23:59:59.999Z' })

    expect(r.totals).toMatchObject({ count: 1, totalRefunded: 110, totalSale: 100, totalTips: 10 })
  })
})
