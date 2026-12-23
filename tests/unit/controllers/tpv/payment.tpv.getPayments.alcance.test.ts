import { Request, Response } from 'express'

jest.mock('@/services/tpv/payment.tpv.service', () => ({ getPayments: jest.fn() }))
jest.mock('@/services/shared/alcanceDeHistorial', () => ({ alcanceDeHistorialDeLaPeticion: jest.fn() }))
import * as paymentTpvService from '@/services/tpv/payment.tpv.service'
import { alcanceDeHistorialDeLaPeticion } from '@/services/shared/alcanceDeHistorial'
import { getPayments } from '@/controllers/tpv/payment.tpv.controller'

it('«Pagos» de la TPV le pasa al servicio el alcance de quien pregunta, junto con sus filtros', async () => {
  const alcance = { todo: false, staffId: 'cstaffaaaaaaaaaaaaaaaaaaa' }
  ;(alcanceDeHistorialDeLaPeticion as jest.Mock).mockResolvedValue(alcance)
  ;(paymentTpvService.getPayments as jest.Mock).mockResolvedValue({ data: [], meta: {} })
  const req = {
    params: { venueId: 'cvenueaaaaaaaaaaaaaaaaaaa' },
    query: { pageSize: '10', pageNumber: '1' },
    body: { staffId: null },
    authContext: { orgId: 'o' },
    header: () => undefined,
  } as unknown as Request
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response

  await getPayments(req, res, jest.fn())

  expect(alcanceDeHistorialDeLaPeticion).toHaveBeenCalledWith(req, 'cvenueaaaaaaaaaaaaaaaaaaa')
  expect(paymentTpvService.getPayments).toHaveBeenCalledWith('cvenueaaaaaaaaaaaaaaaaaaa', 10, 1, expect.objectContaining({ alcance }), 'o')
})
