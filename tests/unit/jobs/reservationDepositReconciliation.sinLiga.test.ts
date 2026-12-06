import { ReservationDepositReconciliationJob } from '@/jobs/reservation-deposit-reconciliation.job'
import * as providerRegistry from '@/services/payments/provider-registry'
import { MOTIVO_PLAZO_VENCIDO } from '@/services/payments/cobroDelDeposito'

import { prismaMock } from '../../__helpers__/setup'

// hz:cf6cbc51:D1 r4 #5: Stripe rechaza una liga que vence a menos de 30 min de crearla. Una cita cuyo pago quedó sin liga y ya no
// tiene ese tiempo nunca podrá pagarse: se vence en ese mismo barrido en vez de apartar el horario hasta la siguiente hora.
describe('recuperación de ligas de depósito · sin tiempo para una liga nueva', () => {
  const huerfana = (minutosParaVencer: number) => ({
    id: 'res-1',
    venueId: 'venue-1',
    ecommerceMerchantId: null,
    depositAmount: '400',
    depositExpiresAt: new Date(Date.now() + minutosParaVencer * 60_000),
    idempotencyKey: 'llave-1',
    confirmationCode: 'RES-1',
    guestEmail: null,
    venue: { id: 'venue-1', name: 'Venue', slug: 'venue' },
  })
  const recuperar = () => (new ReservationDepositReconciliationJob() as any).recoverOrphanCheckoutSessions()

  beforeEach(() => jest.clearAllMocks())

  it('le quedan 20 min → no pide liga a Stripe y la vence como el barrido (sólo si sigue sin liga y pendiente)', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(20)] as any)
    prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 })
    const getProvider = jest.spyOn(providerRegistry, 'getProvider')

    await recuperar()

    expect(getProvider).not.toHaveBeenCalled()
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 'res-1', depositStatus: 'PENDING', checkoutSessionId: null, status: { not: 'CANCELLED' } },
      data: expect.objectContaining({
        status: 'CANCELLED',
        cancelledBy: 'SYSTEM',
        cancellationReason: MOTIVO_PLAZO_VENCIDO,
        depositStatus: 'EXPIRED',
      }),
    })
  })

  it('ya la había cancelado una persona → sólo vence el depósito y conserva quién la canceló', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(10)] as any)
    prismaMock.reservation.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })

    await recuperar()

    expect(prismaMock.reservation.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'res-1', depositStatus: 'PENDING', checkoutSessionId: null, status: 'CANCELLED' },
      data: { depositStatus: 'EXPIRED' },
    })
  })

  it('regresión: le quedan 60 min → sigue intentando crear la liga, no la vence', async () => {
    prismaMock.reservation.findMany.mockResolvedValue([huerfana(60)] as any)
    prismaMock.ecommerceMerchant.findFirst.mockResolvedValue(null)

    await recuperar()

    expect(prismaMock.ecommerceMerchant.findFirst).toHaveBeenCalled()
    expect(prismaMock.reservation.updateMany).not.toHaveBeenCalled()
  })
})
