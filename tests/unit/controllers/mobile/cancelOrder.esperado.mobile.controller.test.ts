/**
 * Ola 4: «Anular» del POS (`DELETE /mobile/venues/:venueId/orders/:orderId`) manda dónde vio la cuenta (`esperado.tableId`). La ruta lo
 * pasa a la anulación, que lo compara bajo su candado (409 ORDER_MOVED). Sin `esperado`, como hoy; mal formado ⇒ 400 sin anular.
 */
import type { NextFunction, Request, Response } from 'express'

import { cancelOrder } from '@/controllers/mobile/order.mobile.controller'
import * as orderMobileService from '@/services/mobile/order.mobile.service'

jest.mock('@/services/mobile/order.mobile.service', () => ({ cancelOrder: jest.fn() }))

const cancelMock = orderMobileService.cancelOrder as jest.Mock

function res() {
  const r = {} as Response
  r.status = jest.fn().mockReturnValue(r) as unknown as Response['status']
  r.json = jest.fn().mockReturnValue(r) as unknown as Response['json']
  return r
}

const req = (body: Record<string, unknown>) =>
  ({ params: { venueId: 'venue-1', orderId: 'o-1' }, body, authContext: { userId: 's' } }) as unknown as Request

describe('Anular del POS: esperado', () => {
  const next = jest.fn() as NextFunction
  beforeEach(() => {
    jest.clearAllMocks()
    cancelMock.mockResolvedValue(undefined)
  })

  it('con esperado ⇒ la anulación lo recibe', async () => {
    await cancelOrder(req({ reason: 'x', esperado: { tableId: 'mesa-3' } }), res(), next)
    expect(next).not.toHaveBeenCalled()
    expect(cancelMock).toHaveBeenCalledWith('venue-1', 'o-1', 'x', 's', undefined, { tableId: 'mesa-3' })
  })

  it('sin esperado ⇒ la llamada de hoy', async () => {
    await cancelOrder(req({ reason: 'x' }), res(), next)
    expect(cancelMock.mock.calls[0]).toEqual(['venue-1', 'o-1', 'x', 's'])
  })

  it('mal formado ⇒ 400 INVALID_PAYLOAD y no anula', async () => {
    await cancelOrder(req({ reason: 'x', esperado: { tableId: '' } }), res(), next)
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, code: 'INVALID_PAYLOAD' }))
    expect(cancelMock).not.toHaveBeenCalled()
  })
})

// Ola 5 (r9 #7): el recibo terminal de ORDER_MOVED contesta con sus `details` (el reenvío dice lo mismo que la primera vez).
describe('recibo REJECTED con details', () => {
  it('sendHttpOperationReply incluye details del rechazo', () => {
    const { sendHttpOperationReply } = jest.requireActual('@/controllers/mobile/http-operation.mobile.controller')
    const r = res()
    const op = { version: 1, id: 'op', deviceId: 'dev' }
    sendHttpOperationReply(r, op, {
      kind: 'TERMINAL',
      envelope: {
        outcome: 'REJECTED',
        rejection: {
          status: 409,
          code: 'ORDER_MOVED',
          message: 'Esa cuenta cambió de lugar; vuelve a elegirla.',
          details: { orderIds: ['o-1'] },
        },
      },
    })
    expect(r.status).toHaveBeenCalledWith(409)
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'ORDER_MOVED', details: { orderIds: ['o-1'] } }))
  })
})
