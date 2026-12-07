import { prismaMock } from '@tests/__helpers__/setup'

import { createDepositCheckoutForConsumer } from '@/services/consumer/reservation.consumer.service'
import * as providerRegistry from '@/services/payments/provider-registry'

// hz:cf6cbc51:D1 (revisión de compatibilidad r3 #2): una cita que se paga EN EL LOCAL guarda su saldo en `depositAmount` (para
// recepción), pero no tiene anticipo en línea (`depositStatus` vacío). La app vieja de clientes lo leía como depósito y ofrecía
// «Pagar depósito» por todo el saldo. El SERVIDOR sólo hace liga de un anticipo de verdad: pendiente o vencido.
describe('createDepositCheckoutForConsumer · sólo un anticipo en línea', () => {
  const reserva = (depositStatus: string | null, cobroAceptado: unknown = { v: 1, total: '255.00', hoy: '0.00', enLaCita: '255.00' }) => ({
    id: 'res-1',
    confirmationCode: 'RES-1',
    status: 'CONFIRMED',
    guestEmail: null,
    depositAmount: '255',
    depositStatus,
    depositExpiresAt: null,
    checkoutSessionId: null,
    cobroAceptado,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue-1', slug: 'venue', name: 'Venue' } as any)
    prismaMock.customer.findMany.mockResolvedValue([{ id: 'cust-1' }] as any)
  })

  it('cita que se paga en el local (saldo $255, sin anticipo en línea) → no hace liga de pago', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(reserva(null) as any)
    const getProvider = jest.spyOn(providerRegistry, 'getProvider')

    await expect(createDepositCheckoutForConsumer('cons-1', 'venue', 'secreto')).rejects.toMatchObject({ statusCode: 400 })
    expect(getProvider).not.toHaveBeenCalled()
    expect(prismaMock.ecommerceMerchant.findFirst).not.toHaveBeenCalled()
  })

  // Codex compat r1 (integración D20 0b): una reserva sin `cobroAceptado` (antes de D1) y sin anticipo sigue pudiendo pagarse
  // si el negocio conectó pagos después: el candado no la toca y sigue al cobro de siempre.
  it('regresión: reserva sin cobro aceptado (antes de D1) y sin estado de depósito → no la frena este candado', async () => {
    prismaMock.reservation.findFirst.mockResolvedValue(reserva(null, null) as any)

    await expect(createDepositCheckoutForConsumer('cons-1', 'venue', 'secreto')).rejects.not.toThrow(
      'Esta reserva se paga en el negocio, no desde la app',
    )
  })
})
