// hz:77a30fe8:D1 · Los dos «pagar» de Mercado Pago dicen con un código que el negocio no recibe pagos: con él, el checkout sabe que ESTE
// envío no cobró y suelta el intento. Sólo sale el código nuestro; uno interno (Prisma, el procesador) nunca llega a la página.
const mockLiga = jest.fn()
const mockSucursal = jest.fn()
jest.mock('@/services/dashboard/paymentLink.service', () => ({
  executeMercadoPagoPaymentForPaymentLink: (...a: unknown[]) => mockLiga(...a),
}))
jest.mock('@/services/dashboard/venueCheckout.service', () => ({
  executeMercadoPagoPaymentForVenue: (...a: unknown[]) => mockSucursal(...a),
}))

import { executeMercadoPagoPayment as pagarLiga } from '@/controllers/public/paymentLink.public.controller'
import { executeMercadoPagoPayment as pagarSucursal } from '@/controllers/public/venueCheckout.public.controller'
import { BadRequestError } from '@/errors/AppError'

describe.each([
  ['liga', pagarLiga, mockLiga],
  ['botón de pago', pagarSucursal, mockSucursal],
])('mp-pay · %s', (_n, pagar, servicio) => {
  async function responder(error: unknown) {
    servicio.mockRejectedValue(error)
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
    await pagar({ params: { shortCode: 'abc12345', venueSlug: 'centro' }, body: { sessionId: 'cs-1' } } as any, res)
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] }
  }

  it('🔴 sucursal suspendida: 400 con el mensaje y el código', async () => {
    expect(await responder(new BadRequestError('No recibe pagos', 'VENUE_NOT_OPERATIONAL'))).toEqual({
      status: 400,
      body: { success: false, error: 'No recibe pagos', code: 'VENUE_NOT_OPERATIONAL' },
    })
  })

  it.each(['P2028', 'cc_rejected_other_reason'])('regresión · el código interno %s no se publica', async code => {
    const { body } = await responder(Object.assign(new Error('falló'), { code }))
    expect(body).toEqual({ success: false, error: 'falló' })
  })
})
