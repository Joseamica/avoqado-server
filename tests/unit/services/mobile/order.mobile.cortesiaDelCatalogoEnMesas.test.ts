/**
 * hz:a3cf9914:D13 · DINERO: la cortesía del CATÁLOGO (`Discount.type = COMP`) aplicada en Mesas del POS regala lo que queda de la
 * cuenta (como en el servicio común: «COMP monto = base»), no su `value` guardado; y su fila queda marcada `isComp` con su motivo.
 */
import { Prisma } from '@prisma/client'
import { applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'
import { importesDeLasFilas, recorteDeFila, repartosDeLaOrden } from '@/services/shared/repartoDescuento'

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
  apartarUsoDeMesaEnTx: jest.fn().mockResolvedValue(undefined),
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
  name: 'Cortesía de la casa',
  type: 'COMP',
  value: new Prisma.Decimal(100),
  scope: 'ORDER',
  active: true,
  compReason: null,
  maxDiscountAmount: null,
  requiresApproval: false,
  ...extra,
})

const renglon = (id: string, total: number) => ({
  id,
  total,
  discountAmount: 0,
  orderPromotionId: null,
  isCortesia: false,
  taxAmount: 0,
  productId: null,
  product: null,
})

function aplicar(
  descuento: Record<string, unknown>,
  orden: { subtotal: number; discountAmount?: number; renglones?: ReturnType<typeof renglon>[] },
  opciones: { enLaCola?: boolean } = {},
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
    orderItem: { findMany: jest.fn().mockResolvedValue(orden.renglones ?? [renglon('a', orden.subtotal - (orden.discountAmount ?? 0))]) },
    discount: { findFirst: jest.fn().mockResolvedValue(descuento) },
    orderDiscount: {
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create,
    },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }) },
  }
  return applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', true, undefined, {}, opciones).then(
    () => create.mock.calls[0][0].data,
  )
}

describe('D13 · cortesía del catálogo en Mesas', () => {
  it.each([
    ['valor guardado 100', 100],
    ['valor guardado 0 (el panel esconde el campo)', 0],
  ])('🔴 %s: regala la cuenta entera ($500)', async (_n, valor) => {
    const fila = await aplicar(catalogo({ value: new Prisma.Decimal(valor) }), { subtotal: 500 })
    expect(Number(fila.amount)).toBe(500)
  })

  it('queda marcada como cortesía, con el motivo del catálogo o su nombre', async () => {
    expect(await aplicar(catalogo({ compReason: 'Error de cocina' }), { subtotal: 500 })).toMatchObject({
      isComp: true,
      compReason: 'Error de cocina',
    })
    expect(await aplicar(catalogo(), { subtotal: 500 })).toMatchObject({ isComp: true, compReason: 'Cortesía de la casa' })
  })

  it('con el tope maxDiscountAmount: regala sólo el tope', async () => {
    const fila = await aplicar(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }), { subtotal: 500 })
    expect(Number(fila.amount)).toBe(150)
  })

  it('con otro descuento previo: sólo lo que queda', async () => {
    const fila = await aplicar(catalogo(), { subtotal: 500, discountAmount: 120 })
    expect(Number(fila.amount)).toBe(380)
  })

  it('un descuento FIJO sigue igual (value topado) y NO se marca como cortesía', async () => {
    const fila = await aplicar(catalogo({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(100) }), { subtotal: 500 })
    expect(Number(fila.amount)).toBe(100)
    expect(fila.isComp).toBe(false)
    expect(fila.compReason).toBeNull()
  })

  it('un PORCENTAJE sigue igual', async () => {
    const fila = await aplicar(catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10) }), { subtotal: 500 })
    expect(Number(fila.amount)).toBe(50)
    expect(fila.isComp).toBe(false)
  })

  it('🔴 monto mínimo de compra: cuenta de $300 con mínimo $500 ⇒ 400 en español y no se crea fila (todos los tipos)', async () => {
    for (const type of ['COMP', 'PERCENTAGE', 'FIXED_AMOUNT']) {
      await expect(aplicar(catalogo({ type, minPurchaseAmount: new Prisma.Decimal(500) }), { subtotal: 300 })).rejects.toMatchObject({
        statusCode: 400,
        code: 'DESCUENTO_COMPRA_MINIMA',
        message: expect.stringContaining('compra mínima de $500.00'),
      })
    }
  })

  it('🔴 la base del mínimo es la de Mostrador: descuenta lo que ya rebajó cada artículo ($500 con $200 de rebaja no llega a $500)', async () => {
    const conRebaja = { ...renglon('a', 500), discountAmount: 200 }
    await expect(
      aplicar(catalogo({ minPurchaseAmount: new Prisma.Decimal(500) }), { subtotal: 500, discountAmount: 200, renglones: [conRebaja] }),
    ).rejects.toMatchObject({ code: 'DESCUENTO_COMPRA_MINIMA' })
  })

  it('con el mínimo cumplido (o exacto) se aplica; lo que reproduce la cola sin red no se rechaza', async () => {
    const minimo = catalogo({ minPurchaseAmount: new Prisma.Decimal(500) })
    expect(Number((await aplicar(minimo, { subtotal: 500 })).amount)).toBe(500)
    expect(Number((await aplicar(minimo, { subtotal: 300 }, { enLaCola: true })).amount)).toBe(300)
  })

  it('🔴 cortesía sobre $500 (platillo $300 + $200) → anulan el de $300 → llega una ronda de $100: la ronda se cobra completa', async () => {
    const fila = await aplicar(catalogo(), { subtotal: 500, renglones: [renglon('a', 300), renglon('b', 200)] })
    expect(fila.appliedToItemIds).toEqual(['a', 'b'])
    expect(fila.reparto).toMatchObject({ alcance: 'DIRIGIDO', renglones: { a: 30000, b: 20000 } })
    const guardada = { id: 'od-1', type: 'COMP', discountId: 'desc-1', isComp: true, ...fila }

    // ANULAR 'a': el recorte real deja la cortesía en lo que sigue vivo de su base.
    const recorte = recorteDeFila(guardada, [{ id: 'a', discountAmount: 0 }])
    expect(recorte).toMatchObject({ accion: 'RECORTAR', amountCents: 20000 })
    const recortada = { ...guardada, amount: 200, appliedToItemIds: ['b'], reparto: (recorte as any).reparto }

    // Llega la ronda 'c' de $100: el recálculo real no le reparte nada a la cortesía y el total de lo que sigue es $100.
    const vivos = [renglon('b', 200), renglon('c', 100)] as any[]
    const { descuento } = importesDeLasFilas(vivos, [recortada])
    expect(descuento).toBe(200)
    expect(repartosDeLaOrden(vivos, [recortada]).get('od-1')!.renglones).toEqual({ b: 20000 })
    expect(300 - descuento).toBe(100)
  })
})
