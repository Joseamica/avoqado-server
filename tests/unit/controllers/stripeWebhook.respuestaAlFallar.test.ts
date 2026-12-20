/**
 * hz:e5b93316:D4 · Un aviso de Stripe que falla al procesarse no se pierde.
 *
 * Antes, si procesar el aviso tronaba, el SERVIDOR contestaba 200 y Stripe no lo volvía a mandar. Si lo que tronó fue guardar
 * la fila del aviso (la base no contestó), no quedaba nada que el conciliador pudiera repetir: el aviso se perdía.
 * Ahora, como piden Stripe, Shopify y GitHub (mercado-webhooks.md): si el aviso NO quedó guardado, 500 y Stripe lo reintenta;
 * si SÍ quedó guardado, 200 aunque su proceso haya fallado, porque esa fila la repite el conciliador
 * (`stripe-webhook-reconciliation.job.ts`). Así un aviso que falla no hace que Stripe marque el endpoint como caído.
 */
const mockConstructEvent = jest.fn()
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ webhooks: { constructEvent: mockConstructEvent } })))
const mockHandle = jest.fn()
const mockGuardado = jest.fn()
jest.mock('@/services/stripe.webhook.service', () => ({
  handleStripeWebhookEvent: (...a: unknown[]) => mockHandle(...a),
  avisoQuedoGuardado: (e: unknown) => mockGuardado(e),
}))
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
  mockGuardado.mockReset().mockReturnValue(false)
})

it('si el aviso no se pudo guardar, contesta 500 para que Stripe lo reintente', async () => {
  mockHandle.mockRejectedValue(new Error("Can't reach database server"))
  const res = await llamar()
  expect(res.status).toHaveBeenCalledWith(500)
  expect(res.status).not.toHaveBeenCalledWith(200)
})

it('si el aviso quedó guardado y su proceso falló, contesta 200: lo repite el conciliador', async () => {
  const falla = new Error('handler blew up')
  mockHandle.mockRejectedValue(falla)
  mockGuardado.mockImplementation(e => e === falla)
  const res = await llamar()
  expect(res.status).toHaveBeenCalledWith(200)
  expect(res.status).not.toHaveBeenCalledWith(500)
})

it('si el aviso se procesó (o era repetido y se saltó), contesta 200', async () => {
  mockHandle.mockResolvedValue(undefined)
  const res = await llamar()
  expect(res.status).toHaveBeenCalledWith(200)
})
