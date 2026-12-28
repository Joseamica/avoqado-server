const mockCreate = jest.fn()
const mockComplete = jest.fn()
jest.mock('@/services/dashboard/paymentLink.service', () => ({
  createCheckoutSession: (...a: unknown[]) => mockCreate(...a),
  completeCharge: (...a: unknown[]) => mockComplete(...a),
}))

import { createCheckout, completeCharge } from '@/controllers/public/paymentLink.public.controller'
import { BadRequestError, ConflictError, PaymentOutcomeUnknownError } from '@/errors/AppError'

const res = () => {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}

it('🔴 liga con un cobro en vuelo: el 409 lo dice con un código, sin el identificador de OTRO pagador', async () => {
  mockCreate.mockRejectedValue(new ConflictError('Hay un pago en proceso…', 'PAYMENT_IN_FLIGHT'))
  const r = res()
  await createCheckout({ params: { shortCode: 'abc' }, body: {} } as any, r)
  expect(r.status).toHaveBeenCalledWith(409)
  const body = r.json.mock.calls[0][0]
  expect(body).toMatchObject({ success: false, code: 'PAYMENT_IN_FLIGHT' })
  expect(body).not.toHaveProperty('sessionId')
})

it('🔴 resultado desconocido al cobrar: el 502 devuelve la sesión que quedó retenida', async () => {
  mockComplete.mockRejectedValue(new PaymentOutcomeUnknownError())
  const r = res()
  await completeCharge({ params: { shortCode: 'abc' }, body: { sessionId: 'cs_pl_s1' } } as any, r)
  expect(r.status).toHaveBeenCalledWith(502)
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'PAYMENT_OUTCOME_UNKNOWN', sessionId: 'cs_pl_s1' }))
})

it('regresión: un error común sigue igual (sin campos nuevos que no apliquen)', async () => {
  mockComplete.mockRejectedValue(new Error('boom'))
  const r = res()
  await completeCharge({ params: { shortCode: 'abc' }, body: { sessionId: 'cs_pl_s1' } } as any, r)
  expect(r.json).toHaveBeenCalledWith({ success: false, error: 'boom' })
})

it('🔴 un rechazo definitivo llega con su código, y otro 400 («ya fue procesado») sin él (hz:77a30fe8:D4)', async () => {
  const r = res()
  mockComplete.mockRejectedValueOnce(new BadRequestError('Fondos insuficientes', 'PAYMENT_NOT_CHARGED'))
  await completeCharge({ params: { shortCode: 'abc' }, body: { sessionId: 'cs_pl_s1' } } as any, r)
  expect(r.status).toHaveBeenLastCalledWith(400)
  expect(r.json).toHaveBeenLastCalledWith({ success: false, error: 'Fondos insuficientes', code: 'PAYMENT_NOT_CHARGED' })

  // El negocio se suspendió entre abrir el cobro y cobrar: tampoco se cobró, y la página conserva este texto.
  mockComplete.mockRejectedValueOnce(
    new BadRequestError('Este negocio no está recibiendo pagos en línea por ahora.', 'VENUE_NOT_OPERATIONAL'),
  )
  await completeCharge({ params: { shortCode: 'abc' }, body: { sessionId: 'cs_pl_s1' } } as any, r)
  expect(r.json).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'VENUE_NOT_OPERATIONAL' }))

  mockComplete.mockRejectedValueOnce(new BadRequestError('Este pago ya fue procesado'))
  await completeCharge({ params: { shortCode: 'abc' }, body: { sessionId: 'cs_pl_s1' } } as any, r)
  expect(r.json).toHaveBeenLastCalledWith({ success: false, error: 'Este pago ya fue procesado' })
})
