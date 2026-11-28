/**
 * r5 #1 (fichas de barra): «Unir» del POS (`POST /mobile/venues/:venueId/orders/:orderId/merge`). El POS nuevo manda `porCuenta: true`;
 * la ruta se lo pasa a la fusión, que rechaza con 409 una ficha con dos cuentas vivas sin la marca (POS viejo).
 */
import type { NextFunction, Request, Response } from 'express'

import { mergeOrders } from '@/controllers/mobile/order.mobile.controller'
import * as orderMobileService from '@/services/mobile/order.mobile.service'

jest.mock('@/services/mobile/order.mobile.service', () => ({ mergeOrders: jest.fn() }))

const mergeMock = orderMobileService.mergeOrders as jest.Mock

function res() {
  const r = {} as Response
  r.status = jest.fn().mockReturnValue(r) as unknown as Response['status']
  r.json = jest.fn().mockReturnValue(r) as unknown as Response['json']
  return r
}

const req = (body: Record<string, unknown>) =>
  ({ params: { venueId: 'venue-1', orderId: 'destino' }, body, authContext: { userId: 's' } }) as unknown as Request

describe('Unir del POS: porCuenta', () => {
  const next = jest.fn() as NextFunction
  beforeEach(() => {
    jest.clearAllMocks()
    mergeMock.mockResolvedValue({ ok: true })
  })

  it.each([
    ['con porCuenta: true', { porCuenta: true }, true],
    ['sin la marca (POS viejo)', {}, false],
    ['con otro valor', { porCuenta: 'true' }, false],
  ])('%s ⇒ la fusión recibe porCuenta: %s', async (_caso, extra, esperado) => {
    await mergeOrders(req({ sourceOrderId: 'origen', ...extra }), res(), next)
    expect(next).not.toHaveBeenCalled()
    expect(mergeMock).toHaveBeenCalledWith('venue-1', 'destino', 'origen', 's', { porCuenta: esperado })
  })
})
