/**
 * hz:a3cf9914:D16 · DINERO: en Mesas, un descuento del catálogo con «Compra mínima» no se aplica a una cuenta que no llega
 * (como en Mostrador, `calculateDiscountPesos`). La base es lo que queda por pagar de los productos (subtotal menos lo ya
 * descontado). Se revisa antes de gastar el uso del catálogo. Lo que reproduce la cola sin red ya lo dio la mesa y no se rechaza
 * (misma regla que la vigencia y el tope).
 */
import { Prisma } from '@prisma/client'
import { applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'
import { apartarUsoDeMesaEnTx } from '@/services/shared/usoDelDescuento'

jest.mock('@/services/shared/cuentaCancelada', () => ({
  ...jest.requireActual('@/services/shared/cuentaCancelada'),
  bloquearCuentaParaEditar: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  assertCardOrderMoneyFrozenInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/giftCards/cuentaDeTarjetas', () => ({
  ...jest.requireActual('@/services/giftCards/cuentaDeTarjetas'),
  rechazarSiEsCuentaDeTarjetas: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/shared/usoDelDescuento', () => ({
  ...jest.requireActual('@/services/shared/usoDelDescuento'),
  apartarUsoDeMesaEnTx: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/shared/repartoDescuentoTx', () => ({
  ...jest.requireActual('@/services/shared/repartoDescuentoTx'),
  conservarDescuentoHistorico: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/comp-item.mobile.service'),
  recalculateOrderTotals: jest.fn().mockResolvedValue({ subtotal: 0, discountAmount: 0, serviceChargeAmount: 0, total: 0, version: 1 }),
}))

const catalogo = (extra: Record<string, unknown> = {}) => ({
  id: 'desc-1',
  venueId: 'v1',
  name: 'Mínimo 500',
  type: 'PERCENTAGE',
  value: new Prisma.Decimal(10),
  scope: 'ORDER',
  active: true,
  maxDiscountAmount: null,
  minPurchaseAmount: new Prisma.Decimal(500),
  requiresApproval: false,
  ...extra,
})

function aplicar(
  descuento: Record<string, unknown>,
  orden: { subtotal: number; discountAmount?: number },
  { enLaCola = false, puedeRegalar = true }: { enLaCola?: boolean; puedeRegalar?: boolean } = {},
) {
  const create = jest.fn(async ({ data }: any) => ({
    id: 'od-1',
    name: data.name,
    amount: data.amount,
    authorizedById: null,
    reason: null,
  }))
  const tx: any = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1',
        paymentStatus: 'PENDING',
        discountAmount: orden.discountAmount ?? 0,
        paidAmount: 0,
        subtotal: orden.subtotal,
        originSystem: 'AVOQADO',
      }),
    },
    orderItem: { findMany: jest.fn().mockResolvedValue([]) },
    discount: { findFirst: jest.fn().mockResolvedValue(descuento) },
    orderDiscount: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create,
    },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }) },
  }
  const promesa = applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', puedeRegalar, undefined, {}, { enLaCola })
  return { promesa, create }
}

const NO_LLEGA = { statusCode: 400, code: 'DESCUENTO_COMPRA_MINIMA', message: expect.stringContaining('compra mínima de $500.00') }

beforeEach(() => jest.mocked(apartarUsoDeMesaEnTx).mockClear())

describe('D16 · compra mínima del catálogo en Mesas', () => {
  it.each([
    ['% (10 %)', {}],
    ['fijo ($50)', { type: 'FIXED_AMOUNT', value: new Prisma.Decimal(50) }],
    ['cortesía con tope', { type: 'COMP', value: new Prisma.Decimal(100), maxDiscountAmount: new Prisma.Decimal(150) }],
    ['cortesía sin tope', { type: 'COMP', value: new Prisma.Decimal(100) }],
  ])('🔴 %s con mínimo $500 en una cuenta de $200 ⇒ 400 y no gasta el uso ni escribe la fila', async (_n, extra) => {
    const { promesa, create } = aplicar(catalogo(extra), { subtotal: 200 })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
    expect(apartarUsoDeMesaEnTx).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it('🔴 la base es lo que queda: $600 con $150 ya descontados ($450) no llega a $500', async () => {
    const { promesa } = aplicar(catalogo(), { subtotal: 600, discountAmount: 150 })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
  })

  it('sin el permiso de cortesía y sin llegar al mínimo: el servicio contesta la compra mínima antes que su propio 403', async () => {
    const { promesa } = aplicar(catalogo({ type: 'COMP', value: new Prisma.Decimal(100) }), { subtotal: 200 }, { puedeRegalar: false })
    await expect(promesa).rejects.toMatchObject(NO_LLEGA)
  })

  it('justo en el mínimo ($500) se aplica', async () => {
    const { promesa, create } = aplicar(catalogo(), { subtotal: 500 })
    await promesa
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(50)
    expect(apartarUsoDeMesaEnTx).toHaveBeenCalledTimes(1)
  })

  it('🔴 de la cola sin red (la mesa ya lo dio) no se rechaza aunque no llegue', async () => {
    const { promesa, create } = aplicar(catalogo(), { subtotal: 200 }, { enLaCola: true })
    await promesa
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(20)
  })

  // Regresiones: lo que no tiene compra mínima sigue igual.
  it.each([
    ['sin compra mínima', null],
    ['compra mínima en 0', new Prisma.Decimal(0)],
  ])('%s: se aplica como hoy', async (_n, minimo) => {
    const { promesa, create } = aplicar(catalogo({ minPurchaseAmount: minimo }), { subtotal: 200 })
    await promesa
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(20)
  })
})
