/**
 * hz:2eb4740a:D3: crear y cambiar un descuento o un cupón queda en la Bitácora igual desde el panel y desde la tableta: quién fue, el valor
 * al crear y qué cambió al cambiar; la tableta agrega su origen. Lo que se rechaza o falla no deja nada.
 * Borrar un DESCUENTO no va aquí: lo anota la misma transacción que lo borra (hz:2eb4740a:D1).
 */
import { Request, Response } from 'express'
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import * as movilDescuentos from '@/controllers/mobile/discount.mobile.controller'
import * as movilCupones from '@/controllers/mobile/coupon.mobile.controller'
import * as descuentos from '@/services/dashboard/discount.dashboard.service'
import * as cupones from '@/services/dashboard/coupon.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'

type Cuerpo = Record<string, unknown>
const bitacora = logAction as jest.Mock
const D = (n: number) => new Prisma.Decimal(n)

const descuento = {
  id: 'd1',
  venueId: 'v1',
  name: 'Martes',
  type: 'PERCENTAGE',
  value: D(10),
  scope: 'ORDER',
  targetItemIds: ['p1'],
  targetCategoryIds: [],
  customerGroupId: null,
  minPurchaseAmount: null,
  validFrom: null,
  validUntil: null,
  active: true,
}
const cupon = {
  id: 'k1',
  discountId: 'd1',
  code: 'PAN10',
  maxUses: null,
  maxUsesPerCustomer: null,
  minPurchaseAmount: D(100),
  validFrom: null,
  validUntil: null,
  active: true,
  discount: { id: 'd1', name: 'Martes', type: 'PERCENTAGE', value: D(10) },
}

/** Por la tableta: el código con que contestó. La Bitácora se firma con la persona (`userId`), no con su ficha en la sucursal. */
const movil = async (accion: (req: Request, res: Response) => unknown, params: Cuerpo, body: Cuerpo = {}): Promise<number> => {
  const res: any = { statusCode: 200, status: (n: number) => ((res.statusCode = n), res), json: () => res }
  const authContext = { userId: 'gerente-1', staffVenueId: 'ficha-1' }
  await accion({ params: { venueId: 'v1', ...params }, body, authContext } as unknown as Request, res)
  return res.statusCode
}
const enLaTableta = {
  crearDescuento: (body: Cuerpo) => movil(movilDescuentos.createDiscount, {}, body),
  cambiarDescuento: (body: Cuerpo) => movil(movilDescuentos.updateDiscount, { discountId: 'd1' }, body),
  crearCupon: (body: Cuerpo) => movil(movilCupones.createCoupon, {}, body),
  cambiarCupon: (body: Cuerpo) => movil(movilCupones.updateCoupon, { couponId: 'k1' }, body),
  borrarCupon: () => movil(movilCupones.deleteCoupon, { couponId: 'k1' }),
}
const enElPanel = {
  crearDescuento: (body: Cuerpo) => descuentos.createDiscount('v1', body as any, undefined, 'gerente-1'),
  cambiarDescuento: (body: Cuerpo) => descuentos.updateDiscount('v1', 'd1', body as any),
  crearCupon: (body: Cuerpo) => cupones.createCouponCode('v1', body as any),
  cambiarCupon: (body: Cuerpo) => cupones.updateCouponCode('v1', 'k1', body as any),
}
const PUERTAS = [
  ['panel', enElPanel, {}],
  ['tableta', enLaTableta, { source: 'MOBILE' }],
] as const

beforeEach(() => {
  bitacora.mockReset()
  prismaMock.discount.findFirst.mockResolvedValue(descuento as never)
  prismaMock.customerGroup.findFirst.mockResolvedValue({ id: 'g1' } as never)
  prismaMock.couponCode.findFirst.mockResolvedValue(cupon as never)
  prismaMock.couponCode.findUnique.mockResolvedValue(null as never)
  prismaMock.discount.create.mockResolvedValue(descuento as never)
  prismaMock.couponCode.create.mockResolvedValue(cupon as never)
  prismaMock.couponCode.delete.mockResolvedValue(cupon as never)
  // La base guarda lo que hay + lo que se le manda; el grupo vuelve con su nombre.
  const customerGroup = { id: 'g1', name: 'Frecuentes' }
  prismaMock.discount.update.mockImplementation((({ data }: any) => Promise.resolve({ ...descuento, ...data, customerGroup })) as never)
  prismaMock.couponCode.update.mockImplementation((({ data }: any) => Promise.resolve({ ...cupon, ...data })) as never)
})

describe.each(PUERTAS)('desde %s', (_puerta, puerta, origen) => {
  const datos = () => bitacora.mock.calls.map(([asiento]) => asiento.data)

  it('🔴 crear anota el valor: el del descuento y, en un cupón, el de su descuento', async () => {
    await puerta.crearDescuento({ name: 'Martes', type: 'PERCENTAGE', value: 10 })
    await puerta.crearCupon({ discountId: 'd1', code: 'pan10' })
    expect(datos()).toEqual([
      { name: 'Martes', ...origen, value: '10 %' },
      { code: 'PAN10', ...origen, value: '10 %' },
    ])
  })

  it.each<[string, Cuerpo, object]>([
    ['de 10 % a 50 %', { value: 50 }, { changes: [{ value: '10 % → 50 %' }] }],
    [
      'el formulario completo anota sólo lo que cambió',
      { name: 'Martes', type: 'PERCENTAGE', value: 10, scope: 'ORDER', targetItemIds: ['p1', 'p2'], active: false },
      { changes: [{ active: false }, { productIds: '1 → 2 (+1)' }] },
    ],
    ['el grupo de clientes, por su nombre', { customerGroupId: 'g1' }, { changes: [{ customerGroup: 'Frecuentes' }] }],
    ['guardar sin cambiar nada queda sin lista de cambios', { name: 'Martes', value: 10 }, {}],
  ])('🔴 cambiar un descuento: %s', async (_caso, body, cambios) => {
    await puerta.cambiarDescuento(body)
    expect(datos()).toEqual([{ name: 'Martes', ...origen, ...cambios }])
  })

  it.each<[string, Cuerpo, object]>([
    [
      'código, tope y mínimo',
      { code: 'pan20', maxUses: 50, minPurchaseAmount: 200, active: true },
      { code: 'PAN20', changes: [{ code: 'PAN10 → PAN20' }, { minSpend: '$100.00 → $200.00' }, { maxUses: '— → 50' }] },
    ],
    ['guardar sin cambiar nada queda sin lista de cambios', { code: 'pan10', active: true }, { code: 'PAN10' }],
  ])('🔴 cambiar un cupón: %s', async (_caso, body, dato) => {
    await puerta.cambiarCupon(body)
    expect(datos()).toEqual([{ ...origen, ...dato }])
  })
})

describe.each(PUERTAS)('hz:3d4be3d8:D3 · las dos horas o ninguna, desde %s', (_puerta, puerta) => {
  /** El panel avisa con un error; la tableta, con su código. */
  const codigo = (r: Promise<unknown>) => r.then(n => (typeof n === 'number' ? n : 200)).catch(e => e.statusCode)

  it('🔴 no queda con una sola, ni al crear ni al cambiar; con las dos, sí', async () => {
    const nuevo = { name: 'Martes', type: 'PERCENTAGE', value: 10 }
    expect(await codigo(puerta.crearDescuento({ ...nuevo, timeFrom: '18:00' }))).toBe(400)
    expect(await codigo(puerta.cambiarDescuento({ timeUntil: '22:00' }))).toBe(400)
    expect(prismaMock.discount.create).not.toHaveBeenCalled()
    expect(prismaMock.discount.update).not.toHaveBeenCalled()
    expect(await codigo(puerta.cambiarDescuento({ timeFrom: '18:00', timeUntil: '22:00' }))).toBe(200)
  })

  it('🔴 si alguien las movió en ese instante, se escribe sólo sobre lo leído', async () => {
    prismaMock.discount.findFirst.mockResolvedValue({ ...descuento, timeFrom: '18:00', timeUntil: '22:00' } as never)
    await puerta.cambiarDescuento({ timeFrom: '17:00' })
    expect(prismaMock.discount.update.mock.calls[0][0].where).toEqual({ id: 'd1', timeFrom: '18:00', timeUntil: '22:00' })
  })
})

describe('desde la tableta', () => {
  it('🔴 cada asiento dice quién, qué hizo y sobre cuál', async () => {
    await enLaTableta.crearDescuento({ name: 'Martes', type: 'PERCENTAGE', value: 10 })
    await enLaTableta.cambiarDescuento({ active: false })
    await enLaTableta.crearCupon({ discountId: 'd1', code: 'PAN10' })
    await enLaTableta.cambiarCupon({ active: false })
    await enLaTableta.borrarCupon()
    expect(bitacora.mock.calls.map(([a]) => [a.staffId, a.venueId, a.action, a.entity, a.entityId])).toEqual([
      ['gerente-1', 'v1', 'DISCOUNT_CREATED', 'Discount', 'd1'],
      ['gerente-1', 'v1', 'DISCOUNT_UPDATED', 'Discount', 'd1'],
      ['gerente-1', 'v1', 'COUPON_CREATED', 'Coupon', 'k1'],
      ['gerente-1', 'v1', 'COUPON_UPDATED', 'Coupon', 'k1'],
      ['gerente-1', 'v1', 'COUPON_DELETED', 'Coupon', 'k1'],
    ])
    expect(bitacora.mock.calls[4][0].data).toEqual({ code: 'PAN10', source: 'MOBILE' })
  })

  it('lo rechazado (400, 404, 409) o lo que la base no guardó (500) no deja nada', async () => {
    const [noEncontrado, baseCaida] = [Object.assign(new Error('No record'), { code: 'P2025' }), new Error('base caída')]
    const nuevo = { name: 'Martes', type: 'PERCENTAGE', value: 10 }
    const codigos = [await enLaTableta.crearDescuento({ ...nuevo, value: 150 }), await enLaTableta.cambiarDescuento({ value: 150 })]
    codigos.push(
      await enLaTableta.crearCupon({ discountId: 'd1', code: 'PAN10', maxUses: 0 }),
      await enLaTableta.cambiarCupon({ maxUses: -1 }),
    )
    expect(codigos).toEqual([400, 400, 400, 400])

    prismaMock.discount.update.mockRejectedValueOnce(noEncontrado)
    prismaMock.couponCode.update.mockRejectedValueOnce(noEncontrado)
    expect([await enLaTableta.cambiarDescuento({ value: 50 }), await enLaTableta.cambiarCupon({ maxUses: 5 })]).toEqual([409, 409])

    prismaMock.discount.create.mockRejectedValue(baseCaida)
    prismaMock.discount.update.mockRejectedValue(baseCaida)
    prismaMock.couponCode.create.mockRejectedValue(baseCaida)
    prismaMock.couponCode.update.mockRejectedValue(baseCaida)
    prismaMock.couponCode.delete.mockRejectedValue(baseCaida)
    const caidos = [await enLaTableta.crearDescuento(nuevo), await enLaTableta.cambiarDescuento({ value: 50 })]
    caidos.push(await enLaTableta.crearCupon({ discountId: 'd1', code: 'PAN10' }), await enLaTableta.cambiarCupon({ maxUses: 5 }))
    expect([...caidos, await enLaTableta.borrarCupon()]).toEqual([500, 500, 500, 500, 500])

    prismaMock.discount.findFirst.mockResolvedValue(null as never)
    prismaMock.couponCode.findFirst.mockResolvedValue(null as never)
    const ajenos = [await enLaTableta.cambiarDescuento({ value: 50 }), await enLaTableta.cambiarCupon({ maxUses: 5 })]
    expect([...ajenos, await enLaTableta.borrarCupon()]).toEqual([404, 404, 404])
    expect(bitacora).not.toHaveBeenCalled()
  })

  it('la respuesta no espera a la Bitácora', async () => {
    bitacora.mockReturnValue(new Promise(() => {}))
    expect(await enLaTableta.cambiarDescuento({ value: 50 })).toBe(200)
  })
})
