/**
 * 🔴 Quitar una tarjeta del plan sólo si es de ESA sucursal (hz:54570a1c:D3).
 *
 * `DELETE /dashboard/venues/:venueId/payment-methods/:paymentMethodId` desligaba en Stripe el `pm_…` que llegaba en la liga sin
 * mirar de qué cliente era: un ADMIN de su sucursal con el id de la tarjeta de OTRO negocio se la quitaba. Ahora la tarjeta se
 * lee en Stripe y sólo se desliga si su cliente es el de la sucursal; si no, 404 y no se toca nada.
 */
jest.mock('stripe', () => {
  const instancia = { paymentMethods: { retrieve: jest.fn(), detach: jest.fn() } }
  return jest.fn().mockImplementation(() => instancia)
})
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

import { NotFoundError } from '@/errors/AppError'
import { detachPaymentMethod } from '@/services/stripe.service'

const Stripe = require('stripe')
const stripe = new Stripe()

beforeEach(() => jest.clearAllMocks())

describe('detachPaymentMethod: sólo la tarjeta del cliente de la sucursal', () => {
  it('🔴 una tarjeta de otro cliente da 404 y no se desliga', async () => {
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: 'pm_ajena', customer: 'cus_otro' })

    await expect(detachPaymentMethod('cus_mio', 'pm_ajena')).rejects.toBeInstanceOf(NotFoundError)
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled()
  })

  it('🔴 una tarjeta suelta (sin cliente) da 404 y no se desliga', async () => {
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: 'pm_suelta', customer: null })

    await expect(detachPaymentMethod('cus_mio', 'pm_suelta')).rejects.toBeInstanceOf(NotFoundError)
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled()
  })

  it('🔴 un id que Stripe no conoce da 404, no 500', async () => {
    stripe.paymentMethods.retrieve.mockRejectedValue(Object.assign(new Error('No such PaymentMethod'), { code: 'resource_missing' }))

    await expect(detachPaymentMethod('cus_mio', 'pm_inventada')).rejects.toBeInstanceOf(NotFoundError)
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled()
  })

  it('🔴 un 404 de Stripe sin `resource_missing` también es 404, no 500 (Codex r1 #2)', async () => {
    stripe.paymentMethods.retrieve.mockRejectedValue(
      Object.assign(new Error('Not found'), { type: 'StripeInvalidRequestError', statusCode: 404 }),
    )

    await expect(detachPaymentMethod('cus_mio', 'pm_x')).rejects.toBeInstanceOf(NotFoundError)
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled()
  })

  it('un error de red de Stripe sigue siendo error (no se disfraza de 404)', async () => {
    stripe.paymentMethods.retrieve.mockRejectedValue(Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' }))

    await expect(detachPaymentMethod('cus_mio', 'pm_x')).rejects.not.toBeInstanceOf(NotFoundError)
    expect(stripe.paymentMethods.detach).not.toHaveBeenCalled()
  })

  it.each([
    ['el cliente como id', 'cus_mio'],
    ['el cliente expandido', { id: 'cus_mio' }],
  ])('regresión: la tarjeta propia se desliga como hoy (%s)', async (_, customer) => {
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: 'pm_mia', customer })

    await detachPaymentMethod('cus_mio', 'pm_mia')
    expect(stripe.paymentMethods.detach).toHaveBeenCalledWith('pm_mia')
  })

  // hz:b3728f6e:D1: la Bitácora dice cuál se borró; sólo marca y últimos 4.
  it.each([
    ['una tarjeta', { brand: 'visa', last4: '4242' }, 'visa ••4242'],
    ['un método que no es tarjeta', undefined, null],
  ])('dice cuál era: %s', async (_, card, esperado) => {
    stripe.paymentMethods.retrieve.mockResolvedValue({ id: 'pm_mia', customer: 'cus_mio', card })
    await expect(detachPaymentMethod('cus_mio', 'pm_mia')).resolves.toBe(esperado)
  })
})
