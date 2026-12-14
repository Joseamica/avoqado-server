/**
 * D8 (Codex b1b r12 #2): con un plan local vigente, «Reintentar pago» de una factura clásica no la cobra (p. ej. la renovación anual de
 * un Pro cancelado por impago, que cubre parte de la cortesía). Sin planes locales —hoy, con el interruptor apagado— igual que develop.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockRetry = jest.fn()
jest.mock('@/services/stripe.service', () => ({ retryInvoicePayment: (...a: unknown[]) => mockRetry(...a) }))
const mockHayLocal = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  hayObligacionLocal: (...a: unknown[]) => mockHayLocal(...a),
  PLAN_LOCAL_VIGENTE: 'PLAN_LOCAL_VIGENTE',
}))

import { retryInvoicePayment } from '@/controllers/dashboard/venueFeature.dashboard.controller'

const correr = async () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  await retryInvoicePayment({ params: { venueId: 'cvenue1', invoiceId: 'in_1' } } as never, res as never, next)
  return { res, next }
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'cvenue1', stripeCustomerId: 'cus_1' } as never)
  mockRetry.mockResolvedValue({ amount_due: 100, status: 'paid' })
})

describe('retryInvoicePayment con planes libres', () => {
  it('🔴 con un plan local vigente → 409 PLAN_LOCAL_VIGENTE y Stripe no cobra', async () => {
    mockHayLocal.mockResolvedValue(true)
    const { res, next } = await correr()
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'PLAN_LOCAL_VIGENTE' }))
    expect(mockRetry).not.toHaveBeenCalled()
    expect(res.status).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: sin plan local (hoy) → cobra como siempre', async () => {
    mockHayLocal.mockResolvedValue(false)
    const { res } = await correr()
    expect(mockRetry).toHaveBeenCalledWith('in_1', 'cus_1')
    expect(res.status).toHaveBeenCalledWith(200)
  })
})
