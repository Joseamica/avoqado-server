/**
 * hz:e37ffebf:D4 · `POST /orders/:orderId/pay` acepta la calificación del cliente (`reviewRating`, texto como en `/fast`). Es opcional y
 * nunca rechaza un cobro: lo que no se entiende se ignora.
 */
import type { NextFunction, Request, Response } from 'express'

import { payCash } from '@/controllers/mobile/order.mobile.controller'
import * as orderMobileService from '@/services/mobile/order.mobile.service'

jest.mock('@/services/mobile/order.mobile.service', () => ({ payCashOrder: jest.fn() }))

const payMock = orderMobileService.payCashOrder as jest.Mock

function buildRes() {
  const res = {} as Response & { statusCode?: number }
  res.status = jest.fn().mockImplementation((code: number) => {
    res.statusCode = code
    return res
  }) as unknown as Response['status']
  res.json = jest.fn().mockReturnValue(res) as unknown as Response['json']
  return res
}

beforeEach(() => {
  jest.clearAllMocks()
  payMock.mockResolvedValue({ paymentId: 'pay-1' })
})

it.each([
  ['texto, como la manda la caja', '4', 4],
  ['número', 5, 5],
  ['ausente (app vieja)', undefined, undefined],
  ['nula', null, undefined],
  ['vacía', '', undefined],
  ['cero', '0', undefined],
  ['fuera de rango', '6', undefined],
  ['con decimales', '4.5', undefined],
  ['que no es calificación', ['5', '5'], undefined],
])('calificación %s: el cobro sigue', async (_caso, reviewRating, esperado) => {
  const res = buildRes()
  const req = {
    params: { venueId: 'venue-1', orderId: 'order-1' },
    body: { amount: 5000, staffId: 'staff-1', reviewRating },
    authContext: { userId: 'staff-1' },
    headers: {},
  } as unknown as Request
  await payCash(req, res, jest.fn() as NextFunction)
  expect(res.statusCode).toBe(200)
  expect(payMock.mock.calls[0][2].reviewRating).toBe(esperado)
})
