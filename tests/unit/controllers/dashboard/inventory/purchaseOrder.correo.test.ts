/**
 * «Mandar por correo» desde el panel (hz:bac16d16:D1): la misma función que la tablet, con lo que enseñaba la ficha. Antes el panel abría el
 * programa de correo con un texto en inglés y la liga de una pantalla que el proveedor no puede abrir.
 */
const mockMandar = jest.fn()
const mockCorreo = jest.fn()
const mockOrden = jest.fn()
jest.mock('@/services/dashboard/correoDeLaOrden.service', () => ({
  mandarCorreoDeLaOrden: (...a: unknown[]) => mockMandar(...a),
  correoDeLaOrden: (...a: unknown[]) => mockCorreo(...a),
}))
jest.mock('@/services/dashboard/autoReorderDispatch.service', () => ({ getPurchaseOrderWithReview: (...a: unknown[]) => mockOrden(...a) }))

import { getPurchaseOrder, mandarPorCorreo } from '@/controllers/dashboard/inventory/purchaseOrder.controller'

const params = { venueId: 'v1', purchaseOrderId: 'po1' }

async function llamar(accion: typeof mandarPorCorreo, req: object) {
  const res = { json: jest.fn() }
  const next = jest.fn()
  await accion({ params, ...req } as never, res as never, next)
  return { res, next }
}

beforeEach(() => jest.resetAllMocks())

it('manda con lo que vio quien confirma y contesta con lo que la ficha enseña ahora', async () => {
  const data = { estado: 'ENVIADO', correo: 'compras@proveedor.mx', correoAlProveedor: { revision: 4 } }
  mockMandar.mockResolvedValue(data)
  const body = { updatedAt: '2026-12-15T18:00:00.000Z', correo: 'compras@proveedor.mx', revision: 2 }
  const { res, next } = await llamar(mandarPorCorreo, { body, authContext: { userId: 's1' } })

  expect(next).not.toHaveBeenCalled()
  expect(mockMandar).toHaveBeenCalledWith({
    venueId: 'v1',
    purchaseOrderId: 'po1',
    staffId: 's1',
    vista: body.updatedAt,
    correo: body.correo,
    revision: 2,
    provenance: { source: 'DASHBOARD' },
  })
  expect(res.json).toHaveBeenCalledWith({ success: true, data })
})

it('sin sesión no manda nada', async () => {
  const { next } = await llamar(mandarPorCorreo, { body: {} })
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 401 }))
  expect(mockMandar).not.toHaveBeenCalled()
})

it('la ficha trae a dónde iría el correo y cómo terminó el último', async () => {
  const orden = { id: 'po1', supplier: { email: 'compras@proveedor.mx' } }
  mockOrden.mockResolvedValue(orden)
  mockCorreo.mockResolvedValue({ revision: 1 })
  const { res } = await llamar(getPurchaseOrder, {})

  expect(mockCorreo).toHaveBeenCalledWith(orden)
  expect(res.json).toHaveBeenCalledWith({ success: true, data: { ...orden, correoAlProveedor: { revision: 1 } } })
})
