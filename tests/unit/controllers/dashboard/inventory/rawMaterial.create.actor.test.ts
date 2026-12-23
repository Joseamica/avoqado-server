// hz:b269897f:D8 · S2: el alta de insumo desde el panel audita a quien la hizo: el controller pasa el userId del token al servicio.
jest.mock('@/services/dashboard/rawMaterial.service', () => ({ createRawMaterial: jest.fn() }))

import { createRawMaterial } from '@/controllers/dashboard/inventory/rawMaterial.controller'
import * as rawMaterialService from '@/services/dashboard/rawMaterial.service'

const serviceMock = rawMaterialService.createRawMaterial as jest.MockedFunction<typeof rawMaterialService.createRawMaterial>

it('createRawMaterial pasa { staffId } del token al servicio y sigue contestando 201', async () => {
  const creado = { id: 'rm-1', name: 'Harina', ivaCompra: 'IVA_0' }
  serviceMock.mockResolvedValue(creado as any)
  const body = { name: 'Harina', ivaCompra: 'IVA_0' }
  const req = { params: { venueId: 'venue-1' }, body, authContext: { userId: 'staff-1' } } as any
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as any
  const next = jest.fn()

  await createRawMaterial(req, res, next)

  expect(next).not.toHaveBeenCalled()
  expect(serviceMock).toHaveBeenCalledWith('venue-1', body, { staffId: 'staff-1' })
  expect(res.status).toHaveBeenCalledWith(201)
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: creado }))
})
