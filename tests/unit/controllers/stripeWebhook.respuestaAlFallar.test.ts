/**
 * hz:e5b93316:D4 · Un aviso de Stripe que falla al procesarse no se pierde.
 *
 * Antes, si procesar el aviso tronaba, el SERVIDOR contestaba 200 y Stripe no lo volvía a mandar. Si lo que tronó fue guardar
 * la fila del aviso (la base no contestó), no quedaba nada que el conciliador pudiera repetir: el aviso se perdía.
 * Ahora contesta 500 y Stripe lo reintenta. Si la fila sí quedó guardada, el reintento choca con su llave (P2002), se salta y
 * contesta 200; esa fila la repite el conciliador (`stripe-webhook-reconciliation.job.ts`).
 */
const mockConstructEvent = jest.fn()
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ webhooks: { constructEvent: mockConstructEvent } })))
const mockHandle = jest.fn()
jest.mock('@/services/stripe.webhook.service', () => ({ handleStripeWebhookEvent: (...a: unknown[]) => mockHandle(...a) }))
jest.mock('@/services/payments/providers/stripe-connect.provider', () => ({ StripeConnectProvider: jest.fn() }))
jest.mock('@/services/payments/reservation-deposit-webhook.service', () => ({ processStripeConnectWebhookEvent: jest.fn() }))

import { Request, Response } from 'express'
import { handleStripeWebhook } from '@/controllers/webhook.controller'

const evento = { id: 'evt_1', type: 'invoice.payment_failed' }

function llamar() {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response
  const req = { headers: { 'stripe-signature': 't=1,v1=x' }, body: Buffer.from('{}') } as unknown as Request
  return handleStripeWebhook(req, res, jest.fn()).then(() => res)
}

beforeEach(() => {
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test'
  mockConstructEvent.mockReset().mockReturnValue(evento)
  mockHandle.mockReset()
})

it('si procesar el aviso truena, contesta 500 para que Stripe lo reintente', async () => {
  mockHandle.mockRejectedValue(new Error("Can't reach database server"))
  const res = await llamar()
  expect(res.status).toHaveBeenCalledWith(500)
  expect(res.status).not.toHaveBeenCalledWith(200)
})

it('si el aviso se procesó (o era repetido y se saltó), contesta 200', async () => {
  mockHandle.mockResolvedValue(undefined)
  const res = await llamar()
  expect(res.status).toHaveBeenCalledWith(200)
})
