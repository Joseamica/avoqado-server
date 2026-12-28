/**
 * hz:2eb4740a:D3 (ronda 1): las puertas que crean y cambian un descuento o un cupón (panel y tableta) anotan lo mismo en la Bitácora: al
 * crear, el valor; al cambiar, qué cambió. El MCP crea por los servicios del panel y no cambia ninguno.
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

/** Por la tableta: contesta con error en vez de lanzarlo. */
const movil = async (accion: (req: Request, res: Response) => unknown, params: Cuerpo, body: Cuerpo) => {
  const res: any = { statusCode: 200, status: (n: number) => ((res.statusCode = n), res), json: () => res }
  await accion({ params: { venueId: 'v1', ...params }, body, authContext: { userId: 'gerente-1' } } as unknown as Request, res)
  if (res.statusCode >= 400) throw Object.assign(new Error('rechazado'), { statusCode: res.statusCode })
}

const cambiarDescuento: [string, (body: Cuerpo) => Promise<unknown>, object][] = [
  ['panel', body => descuentos.updateDiscount('v1', 'd1', body as any), {}],
  ['tableta', body => movil(movilDescuentos.updateDiscount, { discountId: 'd1' }, body), { source: 'MOBILE' }],
]
const cambiarCupon: [string, (body: Cuerpo) => Promise<unknown>, object][] = [
  ['panel', body => cupones.updateCouponCode('v1', 'k1', body as any), {}],
  ['tableta', body => movil(movilCupones.updateCoupon, { couponId: 'k1' }, body), { source: 'MOBILE' }],
]
const datos = () => bitacora.mock.calls.map(([asiento]) => asiento.data)

beforeEach(() => {
  bitacora.mockReset()
  prismaMock.discount.findFirst.mockResolvedValue(descuento as never)
  prismaMock.couponCode.findFirst.mockResolvedValue(cupon as never)
  prismaMock.couponCode.findUnique.mockResolvedValue(null as never)
  // La base guarda lo que hay + lo que se le manda.
  prismaMock.discount.update.mockImplementation((({ data }: any) => Promise.resolve({ ...descuento, ...data })) as never)
  prismaMock.couponCode.update.mockImplementation((({ data }: any) => Promise.resolve({ ...cupon, ...data })) as never)
})

describe.each(cambiarDescuento)('cambiar un descuento · %s', (_puerta, cambiar, origen) => {
  it('🔴 de 10 % a 50 % se lee en la Bitácora', async () => {
    await cambiar({ value: 50 })
    expect(datos()).toEqual([{ name: 'Martes', ...origen, changes: [{ value: '10 % → 50 %' }] }])
  })

  it('🔴 mandar el formulario completo anota sólo lo que cambió', async () => {
    await cambiar({ name: 'Martes', type: 'PERCENTAGE', value: 10, scope: 'ORDER', targetItemIds: ['p1', 'p2'], active: false })
    expect(datos()).toEqual([{ name: 'Martes', ...origen, changes: [{ active: false }, { productIds: '1 → 2 (+1)' }] }])
  })

  it('guardar sin cambiar nada queda como antes, sin lista de cambios', async () => {
    await cambiar({ name: 'Martes', value: 10 })
    expect(datos()).toEqual([{ name: 'Martes', ...origen }])
  })

  it('🔴 se escribe sólo si lo que se va a anotar sigue como se leyó; si otro lo cambió en medio, 409 y nada en la Bitácora', async () => {
    prismaMock.discount.update.mockRejectedValue(Object.assign(new Error('No record'), { code: 'P2025' }))
    await expect(cambiar({ active: false, minPurchaseAmount: 50 })).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.discount.update.mock.calls[0][0].where).toEqual({ id: 'd1', active: true, minPurchaseAmount: null })
    expect(bitacora).not.toHaveBeenCalled()
  })
})

describe.each(cambiarCupon)('cambiar un cupón · %s', (_puerta, cambiar, origen) => {
  it('🔴 código, tope y mínimo, con el antes y el después', async () => {
    await cambiar({ code: 'pan20', maxUses: 50, minPurchaseAmount: 200, active: true })
    expect(datos()).toEqual([
      { code: 'PAN20', ...origen, changes: [{ code: 'PAN10 → PAN20' }, { minSpend: '$100.00 → $200.00' }, { tope: '— → 50' }] },
    ])
  })

  it('guardar sin cambiar nada queda como antes, sin lista de cambios', async () => {
    await cambiar({ code: 'pan10', active: true })
    expect(datos()).toEqual([{ code: 'PAN10', ...origen }])
  })

  it('🔴 si otro cambió en medio lo que se va a anotar, 409 y nada en la Bitácora', async () => {
    prismaMock.couponCode.update.mockRejectedValue(Object.assign(new Error('No record'), { code: 'P2025' }))
    await expect(cambiar({ code: 'PAN20', active: false })).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.couponCode.update.mock.calls[0][0].where).toEqual({ id: 'k1', code: 'PAN10', active: true })
    expect(bitacora).not.toHaveBeenCalled()
  })
})

describe('crear anota el valor', () => {
  const fijo = { ...descuento, type: 'FIXED_AMOUNT', value: D(50) }

  it('🔴 un descuento, en el panel y en la tableta', async () => {
    prismaMock.discount.create.mockResolvedValue(fijo as never)
    const body = { name: 'Martes', type: 'FIXED_AMOUNT', value: 50 }
    await descuentos.createDiscount('v1', body as any)
    await movil(movilDescuentos.createDiscount, {}, body)
    expect(datos()).toEqual([
      { name: 'Martes', value: '$50.00' },
      { name: 'Martes', source: 'MOBILE', value: '$50.00' },
    ])
  })

  it('🔴 un cupón: el valor de su descuento, en el panel y en la tableta', async () => {
    prismaMock.couponCode.create.mockResolvedValue(cupon as never)
    const body = { discountId: 'd1', code: 'PAN10' }
    await cupones.createCouponCode('v1', body as any)
    await movil(movilCupones.createCoupon, {}, body)
    expect(datos()).toEqual([
      { code: 'PAN10', value: '10 %' },
      { code: 'PAN10', source: 'MOBILE', value: '10 %' },
    ])
  })
})
