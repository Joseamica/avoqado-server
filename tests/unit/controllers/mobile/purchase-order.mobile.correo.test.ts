/**
 * «Mandar por correo» desde la tablet (hz:99a60f18:D1): el cuerpo trae lo que enseñaba la ficha (versión de la orden, dirección y revisión
 * del correo) y la respuesta, lo que la ficha enseña ahora, para que no deduzca nada.
 */
const mockMandar = jest.fn()
jest.mock('@/services/dashboard/correoDeLaOrden.service', () => ({ mandarCorreoDeLaOrden: (...a: unknown[]) => mockMandar(...a) }))
jest.mock('@/services/mobile/purchase-order.mobile.service', () => ({}))

import { mandarPorCorreo } from '@/controllers/mobile/purchase-order.mobile.controller'

const cuerpo = { updatedAt: '2026-12-15T18:00:00.000Z', correo: 'compras@proveedor.mx', revision: 2 }

async function llamar(body: object) {
  const res = { json: jest.fn() }
  const next = jest.fn()
  await mandarPorCorreo({ params: { venueId: 'v1', poId: 'po1' }, body, authContext: { userId: 's1' } } as never, res as never, next)
  return { res, next }
}

describe('mandarPorCorreo', () => {
  beforeEach(() => mockMandar.mockReset())

  it('manda con lo que vio quien confirma y contesta con lo que dice el servicio', async () => {
    const data = { estado: 'ENVIADO', correo: cuerpo.correo, correoAlProveedor: { revision: 4 } }
    mockMandar.mockResolvedValue(data)
    const { res, next } = await llamar(cuerpo)

    expect(next).not.toHaveBeenCalled()
    expect(mockMandar).toHaveBeenCalledWith({
      venueId: 'v1',
      purchaseOrderId: 'po1',
      staffId: 's1',
      vista: cuerpo.updatedAt,
      correo: cuerpo.correo,
      revision: 2,
      provenance: { source: 'MOBILE' },
    })
    expect(res.json).toHaveBeenCalledWith({ success: true, data })
  })

  it.each([undefined, -1, 1.5, '2'])('sin una revisión válida (%j) no manda nada', async revision => {
    const { next } = await llamar({ ...cuerpo, revision })

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringContaining('versión del correo') }))
    expect(mockMandar).not.toHaveBeenCalled()
  })
})
