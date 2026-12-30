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
import { BadRequestError, ConflictError } from '@/errors/AppError'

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

  // hz:57ef22f9:D4 — la página que ya está abierta sólo entiende este código; con otro diría «no se pudo confirmar» de un pago que no se envió.
  it('🔴 un pago que ya no se puede cobrar sale con el código que las páginas abiertas entienden', async () => {
    expect(await responder(new ConflictError('Esta liga de pago ya fue utilizada', 'PAYMENT_NOT_CHARGED'))).toEqual({
      status: 409,
      body: {
        success: false,
        error: 'Esta liga de pago ya fue utilizada',
        code: 'VENUE_NOT_OPERATIONAL',
        details: { notCharged: true },
      },
    })
  })

  // hz:3e3883b6:D5
  it('🔴 Mercado Pago no aceptó un dato: sale con su código, y con él la página deja corregirlo', async () => {
    expect(await responder(new BadRequestError('No aceptó tu correo', 'PAYMENT_DATA_REJECTED'))).toEqual({
      status: 400,
      body: { success: false, error: 'No aceptó tu correo', code: 'PAYMENT_DATA_REJECTED' },
    })
  })

  it('🔴 un pago que ya se está revisando sale con su código: con él la página sabe que no debe ofrecer otro envío', async () => {
    expect(await responder(new ConflictError('Hay un pago en proceso', 'PAYMENT_IN_FLIGHT'))).toEqual({
      status: 409,
      body: { success: false, error: 'Hay un pago en proceso', code: 'PAYMENT_IN_FLIGHT' },
    })
  })
})
