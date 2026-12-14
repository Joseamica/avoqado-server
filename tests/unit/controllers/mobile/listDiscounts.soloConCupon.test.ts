/**
 * hz:3f9045b4:D2: la lista de descuentos del POS (ANDROID/WINDOWS) marca `soloConCupon` en los que tienen un cupón ACTIVO, para que la
 * caja no los ofrezca (se dan con su código, la regla de D4). Lo demás de la respuesta no cambia (la pantalla de Artículos la usa).
 */
import { Request, Response } from 'express'
import { prismaMock } from '../../../__helpers__/setup'
import { listDiscounts } from '../../../../src/controllers/mobile/discount.mobile.controller'

const fila = (id: string) => ({
  id,
  venueId: 'venue-1',
  name: id,
  value: 10,
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  getDiscountPercent: null,
})

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response & { json: jest.Mock }
}

describe('listDiscounts (POS): soloConCupon', () => {
  it('🔴 marca sólo los que tienen un cupón activo, con una sola consulta de cupones', async () => {
    prismaMock.discount.findMany.mockResolvedValue([fila('con-cupon'), fila('libre')] as never)
    prismaMock.couponCode.groupBy.mockResolvedValue([{ discountId: 'con-cupon' }] as never)
    const res = respuesta()

    await listDiscounts({ params: { venueId: 'venue-1' }, query: {} } as unknown as Request, res)

    const { data } = res.json.mock.calls[0][0]
    expect(data.map((d: any) => [d.id, d.soloConCupon])).toEqual([
      ['con-cupon', true],
      ['libre', false],
    ])
    expect(prismaMock.couponCode.groupBy).toHaveBeenCalledTimes(1)
    expect(prismaMock.couponCode.groupBy.mock.calls[0][0]).toMatchObject({
      where: { discountId: { in: ['con-cupon', 'libre'] }, active: true },
    })
  })

  it('regresión: los demás campos siguen igual (valor en número)', async () => {
    prismaMock.discount.findMany.mockResolvedValue([fila('libre')] as never)
    prismaMock.couponCode.groupBy.mockResolvedValue([] as never)
    const res = respuesta()

    await listDiscounts({ params: { venueId: 'venue-1' }, query: {} } as unknown as Request, res)

    expect(res.json.mock.calls[0][0]).toEqual({
      success: true,
      data: [expect.objectContaining({ id: 'libre', value: 10, soloConCupon: false })],
    })
  })

  it('🔴 hz:9520ac8a:D4: no trae los premios de referidos (son de UNA clienta; a ella le llegan por su ficha)', async () => {
    prismaMock.discount.findMany.mockResolvedValue([fila('libre')] as never)
    prismaMock.couponCode.groupBy.mockResolvedValue([] as never)

    await listDiscounts({ params: { venueId: 'venue-1' }, query: { active: 'true' } } as unknown as Request, respuesta())

    expect(prismaMock.discount.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-1',
      active: true,
      OR: [{ source: null }, { source: { not: 'REFERRAL_TIER' } }],
    })
  })
})
