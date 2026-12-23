/**
 * hz:9520ac8a:D4 · B (Codex B r1 #5): el premio de referidos es de UNA clienta. «Artículos › Cupones › Crear» no le crea un código nuevo:
 * cualquiera que lo tenga lo canjearía en otra cuenta. Lo demás del alta no cambia.
 */
import { Request, Response } from 'express'
import { prismaMock } from '../../../__helpers__/setup'
import { createCoupon } from '../../../../src/controllers/mobile/coupon.mobile.controller'
import { PREMIO_SIN_CUPON_NUEVO } from '../../../../src/services/dashboard/coupon.dashboard.service'

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response & { status: jest.Mock; json: jest.Mock }
}
const pedir = (discountId: string) =>
  ({ params: { venueId: 'venue-1' }, body: { discountId, code: 'NUEVO-1' }, authContext: { userId: 'u1' } }) as unknown as Request

describe('createCoupon (POS) sobre un premio de referidos', () => {
  it('🔴 rechaza con 400 y su texto, sin crear nada', async () => {
    prismaMock.discount.findFirst.mockResolvedValue({ id: 'premio-ana', venueId: 'venue-1', source: 'REFERRAL_TIER' } as never)
    const res = respuesta()

    await createCoupon(pedir('premio-ana'), res)

    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ success: false, message: PREMIO_SIN_CUPON_NUEVO })
    expect(prismaMock.couponCode.create).not.toHaveBeenCalled()
  })

  it('regresión: un descuento normal sigue pasando a la revisión del código', async () => {
    prismaMock.discount.findFirst.mockResolvedValue({ id: 'promo', venueId: 'venue-1', source: null } as never)
    prismaMock.couponCode.findUnique.mockResolvedValue({ id: 'ya-existe' } as never)
    const res = respuesta()

    await createCoupon(pedir('promo'), res)

    // Llega hasta la unicidad del código (el siguiente candado), no al del premio.
    expect(prismaMock.couponCode.findUnique).toHaveBeenCalled()
    expect(res.json.mock.calls[0][0].message).toContain('ya existe')
  })
})
