import { Request, Response } from 'express'

jest.mock('@/services/mobile/order.mobile.service', () => ({ listOrders: jest.fn() }))
jest.mock('@/services/shared/alcanceDeHistorial', () => ({ alcanceDeHistorialDeLaPeticion: jest.fn() }))
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import { alcanceDeHistorialDeLaPeticion } from '@/services/shared/alcanceDeHistorial'
import { listOrders } from '@/controllers/mobile/order.mobile.controller'

it('«Pedidos» del POS le pasa al servicio el alcance de quien pregunta, en esa sucursal', async () => {
  const alcance = { todo: false, staffId: 'cstaffaaaaaaaaaaaaaaaaaaa' }
  ;(alcanceDeHistorialDeLaPeticion as jest.Mock).mockResolvedValue(alcance)
  ;(orderMobileService.listOrders as jest.Mock).mockResolvedValue({ data: [], meta: {} })
  const req = { params: { venueId: 'cvenueaaaaaaaaaaaaaaaaaaa' }, query: { search: '1042' }, header: () => undefined } as unknown as Request
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response

  await listOrders(req, res, jest.fn())

  expect(alcanceDeHistorialDeLaPeticion).toHaveBeenCalledWith(req, 'cvenueaaaaaaaaaaaaaaaaaaa')
  expect(orderMobileService.listOrders).toHaveBeenCalledWith(
    'cvenueaaaaaaaaaaaaaaaaaaa',
    expect.objectContaining({ search: '1042', alcance }),
  )
})
