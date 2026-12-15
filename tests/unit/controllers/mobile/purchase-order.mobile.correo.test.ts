/**
 * «Mandar por correo» desde la tablet (hz:99a60f18:D1): la llave va en `Idempotency-Key`, como los demás envíos con llave de la app
 * (`EnvioConLlave` de ANDROID), y la respuesta trae la orden al día para que la ficha no deduzca nada.
 */
const mockMandar = jest.fn()
const mockLeer = jest.fn()
jest.mock('@/services/dashboard/correoDeLaOrden.service', () => ({ mandarCorreoDeLaOrden: (...a: unknown[]) => mockMandar(...a) }))
jest.mock('@/services/mobile/purchase-order.mobile.service', () => ({ getPurchaseOrder: (...a: unknown[]) => mockLeer(...a) }))

import { mandarPorCorreo } from '@/controllers/mobile/purchase-order.mobile.controller'

const LLAVE = '7d0c1c8e-0f6b-4d38-9a43-2f1c4b9e0a11'
const cuerpo = { updatedAt: '2026-12-15T18:00:00.000Z', correo: 'compras@proveedor.mx' }

async function llamar(llave?: string) {
  const res = { json: jest.fn() }
  const next = jest.fn()
  await mandarPorCorreo(
    {
      params: { venueId: 'v1', poId: 'po1' },
      body: cuerpo,
      header: (h: string) => (h === 'Idempotency-Key' ? llave : undefined),
      authContext: { userId: 's1' },
    } as never,
    res as never,
    next,
  )
  return { res, next }
}

describe('mandarPorCorreo', () => {
  beforeEach(() => {
    mockMandar.mockReset().mockResolvedValue({ estado: 'ENVIADO', correo: cuerpo.correo })
    mockLeer.mockReset().mockResolvedValue({ id: 'po1', correoAlProveedor: { ultimo: { estado: 'ENVIADO' } } })
  })

  it('manda con la llave del encabezado y contesta con la orden ya releída', async () => {
    const { res, next } = await llamar(LLAVE)

    expect(next).not.toHaveBeenCalled()
    expect(mockMandar).toHaveBeenCalledWith(expect.objectContaining({ confirmationKey: LLAVE, vista: cuerpo.updatedAt, staffId: 's1' }))
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: { estado: 'ENVIADO', correo: cuerpo.correo, orden: { id: 'po1', correoAlProveedor: { ultimo: { estado: 'ENVIADO' } } } },
    })
    expect(mockMandar.mock.invocationCallOrder[0]).toBeLessThan(mockLeer.mock.invocationCallOrder[0])
  })

  it('si la relectura falla, el correo que ya salió se contesta igual, sin la orden', async () => {
    mockLeer.mockRejectedValueOnce(new Error('la base no contestó'))
    const { res, next } = await llamar(LLAVE)

    expect(next).not.toHaveBeenCalled()
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { estado: 'ENVIADO', correo: cuerpo.correo, orden: null } })
  })

  it.each([undefined, '', 'no-es-una-llave'])('sin una llave válida (%j) no manda nada', async llave => {
    const { next } = await llamar(llave)

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringContaining('llave del envío') }))
    expect(mockMandar).not.toHaveBeenCalled()
  })
})
