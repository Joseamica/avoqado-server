/**
 * S0.2 (tarjetas 1b): el resumen de la TPV (`getShiftsSummary`) no cuenta la cuenta de tarjetas como orden: su conteo lleva
 * `WHERE_ORDEN_SIN_TARJETAS`, el mismo predicado del resto de los reportes. El `totalSales` sin tarjetas lo fija
 * `shift.totalSalesSinTarjetas.test.ts`.
 */
import { getShiftsSummary } from '@/services/tpv/shift.tpv.service'
import { prismaMock } from '@tests/__helpers__/setup'

describe('getShiftsSummary · órdenes sin la cuenta de tarjetas (S0.2)', () => {
  it('getShiftsSummary no cuenta cuentas de tarjetas en ordersCount', async () => {
    prismaMock.shift.findMany.mockResolvedValue([])
    prismaMock.payment.findMany.mockResolvedValue([])
    prismaMock.order.count.mockResolvedValue(0)
    prismaMock.review.count.mockResolvedValue(0)
    await getShiftsSummary('venue-1', {})
    const sinTarjetas = { items: { none: { giftCardId: { not: null } } } }
    expect(prismaMock.order.count.mock.calls[0][0].where.AND[0]).toMatchObject({
      venueId: 'venue-1',
      status: 'COMPLETED',
      ...sinTarjetas,
    })
  })
})
