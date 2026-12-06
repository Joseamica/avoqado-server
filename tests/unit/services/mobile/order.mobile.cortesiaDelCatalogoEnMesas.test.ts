/**
 * hz:a3cf9914:D13 · DINERO: la cortesía del CATÁLOGO (`Discount.type = COMP`) aplicada en Mesas del POS regala lo que queda de la
 * cuenta (como en el servicio común: «COMP monto = base»), no su `value` guardado; y su fila queda marcada `isComp` con su motivo.
 */
import { Prisma } from '@prisma/client'
import { applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'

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

function aplicar(descuento: Record<string, unknown>, orden: { subtotal: number; discountAmount?: number }) {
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
    discount: { findFirst: jest.fn().mockResolvedValue(descuento) },
    orderDiscount: { findFirst: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0), create },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }) },
  }
  return applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', true).then(() => create.mock.calls[0][0].data)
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
})
