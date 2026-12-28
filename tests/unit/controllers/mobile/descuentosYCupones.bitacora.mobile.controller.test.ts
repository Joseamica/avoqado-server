/**
 * hz:2eb4740a:D3: crear, cambiar o borrar un descuento o un cupón desde la tableta queda en la Bitácora igual que desde el panel
 * (misma acción, misma entidad, mismo dato y quién fue), con su origen. Lo que se rechaza o falla no deja nada.
 */
import { Request, Response } from 'express'
import { prismaMock } from '../../../__helpers__/setup'
import * as descuentos from '@/controllers/mobile/discount.mobile.controller'
import * as cupones from '@/controllers/mobile/coupon.mobile.controller'
import { logAction } from '@/services/dashboard/activity-log.service'

const bitacora = logAction as jest.Mock

const respuesta = () => {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res as Response & { status: jest.Mock; json: jest.Mock }
}
// `staffVenueId` es la ficha persona-sucursal; la Bitácora se firma con la persona (`userId`).
const pedido = (params: Record<string, string>, body: unknown = {}) =>
  ({ params: { venueId: 'v1', ...params }, body, authContext: { userId: 'gerente-1', staffVenueId: 'ficha-1' } }) as unknown as Request

const descuento = { id: 'd1', venueId: 'v1', name: 'Martes 10 %', type: 'PERCENTAGE', value: 10, scope: 'ORDER', targetCategoryIds: [] }
const cupon = { id: 'k1', discountId: 'd1', code: 'PAN10', maxUses: null, maxUsesPerCustomer: null, active: true, discount: { value: 10 } }

const noEncontrado = Object.assign(new Error('No record'), { code: 'P2025' })
const baseCaida = new Error('base caída')

const asiento = (action: string, entity: string, entityId: string, data: object) => ({
  staffId: 'gerente-1',
  venueId: 'v1',
  action,
  entity,
  entityId,
  data: { ...data, source: 'MOBILE' },
})

beforeEach(() => {
  bitacora.mockReset()
  prismaMock.discount.findFirst.mockResolvedValue(descuento as never)
  prismaMock.couponCode.findFirst.mockResolvedValue(cupon as never)
  prismaMock.couponCode.findUnique.mockResolvedValue(null as never)
})

describe('Descuentos desde la tableta', () => {
  const nuevo = { name: '  Martes 10 % ', type: 'PERCENTAGE', value: 10 }

  it('🔴 crear queda en la Bitácora con quién y cuál', async () => {
    prismaMock.discount.create.mockResolvedValue(descuento as never)
    const res = respuesta()
    await descuentos.createDiscount(pedido({}, nuevo), res)
    expect(res.status).toHaveBeenCalledWith(201)
    expect(bitacora.mock.calls).toEqual([[asiento('DISCOUNT_CREATED', 'Discount', 'd1', { name: 'Martes 10 %' })]])
  })

  it.each([
    ['cambiar el porcentaje', { type: 'PERCENTAGE', value: 50 }],
    ['apagarlo', { active: false }],
    ['guardar sin cambios (el panel también lo anota)', { name: 'Martes 10 %' }],
  ])('🔴 %s queda como «Descuento actualizado», con el nombre que quedó', async (_caso, body) => {
    prismaMock.discount.update.mockResolvedValue({ ...descuento, ...body, name: 'Nombre que quedó' } as never)
    const res = respuesta()
    await descuentos.updateDiscount(pedido({ discountId: 'd1' }, body), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    expect(bitacora.mock.calls).toEqual([[asiento('DISCOUNT_UPDATED', 'Discount', 'd1', { name: 'Nombre que quedó' })]])
  })

  it('🔴 borrar queda con el nombre del que se borró', async () => {
    prismaMock.discount.delete.mockResolvedValue(descuento as never)
    const res = respuesta()
    await descuentos.deleteDiscount(pedido({ discountId: 'd1' }), res)
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { id: 'd1' } })
    expect(bitacora.mock.calls).toEqual([[asiento('DISCOUNT_DELETED', 'Discount', 'd1', { name: 'Martes 10 %' })]])
  })

  it('lo rechazado (400, 404, 409) o lo que la base no guardó (500) no deja nada', async () => {
    const codigos: number[] = []
    const correr = async (accion: typeof descuentos.createDiscount, req: Request) => {
      const res = respuesta()
      await accion(req, res)
      codigos.push(res.status.mock.calls[0][0])
    }
    await correr(descuentos.createDiscount, pedido({}, { ...nuevo, value: 150 }))
    prismaMock.discount.create.mockRejectedValue(baseCaida)
    await correr(descuentos.createDiscount, pedido({}, nuevo))

    await correr(descuentos.updateDiscount, pedido({ discountId: 'd1' }, { value: 150 }))
    prismaMock.discount.update.mockRejectedValueOnce(noEncontrado)
    await correr(descuentos.updateDiscount, pedido({ discountId: 'd1' }, { value: 50 }))
    prismaMock.discount.update.mockRejectedValue(baseCaida)
    await correr(descuentos.updateDiscount, pedido({ discountId: 'd1' }, { value: 50 }))
    prismaMock.discount.delete.mockRejectedValue(baseCaida)
    await correr(descuentos.deleteDiscount, pedido({ discountId: 'd1' }))

    prismaMock.discount.findFirst.mockResolvedValue(null as never)
    await correr(descuentos.updateDiscount, pedido({ discountId: 'ajeno' }, { value: 50 }))
    await correr(descuentos.deleteDiscount, pedido({ discountId: 'ajeno' }))

    expect(codigos).toEqual([400, 500, 400, 409, 500, 500, 404, 404])
    expect(bitacora).not.toHaveBeenCalled()
  })

  it('la respuesta no espera a la Bitácora', async () => {
    bitacora.mockReturnValue(new Promise(() => {}))
    prismaMock.discount.create.mockResolvedValue(descuento as never)
    const res = respuesta()
    await descuentos.createDiscount(pedido({}, nuevo), res)
    expect(res.status).toHaveBeenCalledWith(201)
  })
})

describe('Cupones desde la tableta', () => {
  const nuevo = { discountId: 'd1', code: 'pan10' }

  it('🔴 crear queda en la Bitácora con quién y qué código', async () => {
    prismaMock.couponCode.create.mockResolvedValue(cupon as never)
    const res = respuesta()
    await cupones.createCoupon(pedido({}, nuevo), res)
    expect(res.status).toHaveBeenCalledWith(201)
    expect(bitacora.mock.calls).toEqual([[asiento('COUPON_CREATED', 'Coupon', 'k1', { code: 'PAN10' })]])
  })

  it('🔴 cambiarlo o apagarlo queda como «Cupón actualizado», con el código que quedó', async () => {
    prismaMock.couponCode.update.mockResolvedValue({ ...cupon, code: 'PAN20', active: false } as never)
    const res = respuesta()
    await cupones.updateCoupon(pedido({ couponId: 'k1' }, { code: 'pan20', active: false }), res)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }))
    expect(bitacora.mock.calls).toEqual([[asiento('COUPON_UPDATED', 'Coupon', 'k1', { code: 'PAN20' })]])
  })

  it('🔴 borrar queda con el código del que se borró', async () => {
    prismaMock.couponCode.delete.mockResolvedValue(cupon as never)
    const res = respuesta()
    await cupones.deleteCoupon(pedido({ couponId: 'k1' }), res)
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { id: 'k1' } })
    expect(bitacora.mock.calls).toEqual([[asiento('COUPON_DELETED', 'Coupon', 'k1', { code: 'PAN10' })]])
  })

  it('lo rechazado (400, 404, 409) o lo que la base no guardó (500) no deja nada', async () => {
    const codigos: number[] = []
    const correr = async (accion: typeof cupones.createCoupon, req: Request) => {
      const res = respuesta()
      await accion(req, res)
      codigos.push(res.status.mock.calls[0][0])
    }
    await correr(cupones.createCoupon, pedido({}, { ...nuevo, maxUses: 0 }))
    prismaMock.couponCode.create.mockRejectedValue(baseCaida)
    await correr(cupones.createCoupon, pedido({}, nuevo))

    await correr(cupones.updateCoupon, pedido({ couponId: 'k1' }, { maxUses: -1 }))
    prismaMock.couponCode.update.mockRejectedValueOnce(noEncontrado)
    await correr(cupones.updateCoupon, pedido({ couponId: 'k1' }, { maxUses: 5 }))
    prismaMock.couponCode.update.mockRejectedValue(baseCaida)
    await correr(cupones.updateCoupon, pedido({ couponId: 'k1' }, { maxUses: 5 }))
    prismaMock.couponCode.delete.mockRejectedValue(baseCaida)
    await correr(cupones.deleteCoupon, pedido({ couponId: 'k1' }))

    prismaMock.couponCode.findFirst.mockResolvedValue(null as never)
    await correr(cupones.updateCoupon, pedido({ couponId: 'ajeno' }, { maxUses: 5 }))
    await correr(cupones.deleteCoupon, pedido({ couponId: 'ajeno' }))

    expect(codigos).toEqual([400, 500, 400, 409, 500, 500, 404, 404])
    expect(bitacora).not.toHaveBeenCalled()
  })

  it('«Validar cupón» sólo lee: no deja nada', async () => {
    await cupones.validateCoupon(pedido({}, { code: 'PAN10' }), respuesta())
    expect(bitacora).not.toHaveBeenCalled()
  })
})
