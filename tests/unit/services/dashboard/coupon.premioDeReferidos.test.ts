/**
 * hz:9520ac8a:D4 · B (Codex B r3 #2): ningún alta administrativa de cupones (panel uno por uno, en lote, MCP) le crea un código nuevo a un
 * premio de referidos: es de UNA clienta y el código lo canjearía cualquiera. El de un uso lo emite el motor de referidos por su cuenta.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { BadRequestError } from '../../../../src/errors/AppError'
import {
  bulkGenerateCouponCodes,
  createCouponCode,
  esPremioDeReferidos,
  PREMIO_SIN_CUPON_NUEVO,
} from '../../../../src/services/dashboard/coupon.dashboard.service'

const premio = { id: 'premio-ana', venueId: 'venue-1', source: 'REFERRAL_TIER' }

describe('alta de cupones sobre un premio de referidos', () => {
  beforeEach(() => jest.clearAllMocks())

  it('🔴 uno por uno (panel y MCP): 400 con su texto, sin crear nada', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(premio as never)

    const intento = createCouponCode('venue-1', { discountId: 'premio-ana', code: 'NUEVO-1' } as never)

    await expect(intento).rejects.toThrow(BadRequestError)
    await expect(createCouponCode('venue-1', { discountId: 'premio-ana', code: 'NUEVO-1' } as never)).rejects.toThrow(
      PREMIO_SIN_CUPON_NUEVO,
    )
    expect(prismaMock.couponCode.create).not.toHaveBeenCalled()
  })

  it('🔴 en lote: 400 con su texto, sin crear nada', async () => {
    prismaMock.discount.findFirst.mockResolvedValue(premio as never)

    await expect(bulkGenerateCouponCodes('venue-1', { discountId: 'premio-ana', quantity: 5 } as never)).rejects.toThrow(
      PREMIO_SIN_CUPON_NUEVO,
    )
    expect(prismaMock.couponCode.createMany).not.toHaveBeenCalled()
    expect(prismaMock.couponCode.create).not.toHaveBeenCalled()
  })

  it('regresión: un descuento normal no es premio', () => {
    expect(esPremioDeReferidos({ source: null })).toBe(false)
    expect(esPremioDeReferidos({ source: 'OTRO' })).toBe(false)
    expect(esPremioDeReferidos({ source: 'REFERRAL_TIER' })).toBe(true)
  })
})
