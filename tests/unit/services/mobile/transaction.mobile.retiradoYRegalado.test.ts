/**
 * «Ventas» del POS (hz:14c40593:D19 y D21): el detalle dice qué producto retiró la app de reparto (`retirado`) y cuál se regaló
 * (`regalado`). Son campos nuevos: importes, `isCortesia` y lo que leen las apps publicadas no cambian. Montos de ejemplo.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as refundService from '@/services/dashboard/refund.dashboard.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'

jest.mock('@/services/dashboard/refund.dashboard.service', () => ({ listRefundsForPayment: jest.fn() }))
jest.mock('@/services/exchanges/exchangeDetail', () => ({
  exchangeDetailFields: jest.fn(async () => ({ fields: {}, itemExtras: new Map() })),
}))

const prismaMock = prisma as any

const renglon = (id: string, nombre: string, total: number, extra: Record<string, unknown> = {}) => ({
  id,
  productName: nombre,
  quantity: 1,
  unitPrice: total,
  total: new Prisma.Decimal(total),
  isCortesia: false,
  discountAmount: new Prisma.Decimal(0),
  removedAt: null,
  product: null,
  modifiers: [],
  course: null,
  serviceCourse: null,
  ...extra,
})

/** Un descuento libre de la caja: así se guarda también la «Cortesía» de toda la venta en Cobrar. */
const fila = (extra: Record<string, unknown> = {}) => ({
  type: 'FIXED_AMOUNT',
  isManual: true,
  discountId: null,
  couponCodeId: null,
  loyaltyTransactionId: null,
  appliedToItemIds: [],
  ...extra,
})

const detalleDe = async (items: unknown[], cobro: Record<string, unknown> = {}, orderDiscounts: unknown[] = []): Promise<any> => {
  prismaMock.payment.findFirst.mockResolvedValue({
    id: 'pay_1',
    amount: new Prisma.Decimal(55),
    tipAmount: new Prisma.Decimal(0),
    method: 'CASH',
    status: 'COMPLETED',
    type: 'REGULAR',
    createdAt: new Date('2026-12-24T20:00:00.000Z'),
    processedBy: null,
    orderId: null,
    order: {
      orderNumber: '42',
      type: 'DINE_IN',
      status: 'COMPLETED',
      customerId: null,
      orderCustomers: [],
      table: null,
      items,
      orderDiscounts,
    },
    ...cobro,
  })
  return getTransactionDetail('venue_1', 'pay_1')
}

const regalados = (detalle: any) => detalle.items.map((i: any) => i.regalado)

beforeEach(() => {
  jest.clearAllMocks()
  ;(refundService.listRefundsForPayment as jest.Mock).mockResolvedValue([])
  prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.orderPromotion.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.$queryRaw.mockResolvedValue([])
})

describe('getTransactionDetail · producto que la app retiró (D19)', () => {
  it('sale marcado con su mismo importe; los demás no traen la llave', async () => {
    const detalle = await detalleDe([renglon('a', 'Platillo', 150), renglon('b', 'Bebida', 50, { removedAt: new Date() })])
    expect(prismaMock.payment.findFirst.mock.calls[0][0].select.order.select.items.select).toMatchObject({ removedAt: true })
    expect(detalle.items[1]).toMatchObject({ productName: 'Bebida', total: 50, retirado: true })
    expect(detalle.items[0]).not.toHaveProperty('retirado')
  })
})

describe('getTransactionDetail · producto regalado (D21)', () => {
  it('Mostrador y la terminal lo guardan a precio lleno: sólo ése sale regalado y no estrena `isCortesia`', async () => {
    const detalle = await detalleDe([
      renglon('a', 'Coca', 25),
      renglon('b', 'Agua', 20, { isCortesia: true, discountAmount: new Prisma.Decimal(20) }),
      renglon('c', 'Café', 30),
    ])
    expect(regalados(detalle)).toEqual([false, true, false])
    expect(detalle.items[1].total).toBe(20)
    // La reimpresión de las apps publicadas cambia con `isCortesia`: sigue saliendo sólo en las piezas de combo.
    expect(detalle.items.every((i: any) => !('isCortesia' in i))).toBe(true)
  })

  it('la pieza de combo regalada en Mesas, en $0, también', async () => {
    const detalle = await detalleDe([renglon('a', 'Papas', 0, { isCortesia: true, orderPromotionId: 'op_1' }), renglon('b', 'Café', 55)])
    expect(regalados(detalle)).toEqual([true, false])
  })

  it.each([
    ['la «Cortesía» de toda la venta en Cobrar', [fila()]],
    ['un descuento de cortesía del catálogo', [fila({ type: 'COMP', discountId: 'd_1', appliedToItemIds: ['a'] })]],
    ['la cortesía de toda la cuenta puesta a mano', [fila({ type: 'COMP' })]],
    ['una venta vieja, sin filas de descuento', []],
  ])('en $0 por %s: regalada completa', async (_caso, filas) => {
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, filas)
    expect(regalados(detalle)).toEqual([true])
  })

  it.each([
    ['puntos', [fila({ loyaltyTransactionId: 'lt_1' })]],
    ['un descuento del 100 % del catálogo', [fila({ type: 'PERCENTAGE', discountId: 'd_1' })]],
    ['un cupón del 100 %', [fila({ type: 'PERCENTAGE', couponCodeId: 'c_1' })]],
    ['el descuento del cliente', [fila({ isManual: false })]],
  ])('en $0 por %s: no es cortesía', async (_caso, filas) => {
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, filas)
    expect(regalados(detalle)).toEqual([false])
  })

  it('en $0 con puntos y un producto regalado: sólo ése', async () => {
    const detalle = await detalleDe(
      [renglon('a', 'Coca', 25), renglon('b', 'Agua', 20, { isCortesia: true })],
      { amount: new Prisma.Decimal(0) },
      [fila({ loyaltyTransactionId: 'lt_1' }), fila({ type: 'COMP', appliedToItemIds: ['b'] })],
    )
    expect(regalados(detalle)).toEqual([false, true])
  })

  it('un producto que ya cuesta $0 (una clase gratis) no es cortesía', async () => {
    const detalle = await detalleDe([renglon('a', 'Clase de prueba', 0)], { amount: new Prisma.Decimal(0) })
    expect(regalados(detalle)).toEqual([false])
  })

  it('devolver sólo la propina también viene en $0 y no regaló nada', async () => {
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0), tipAmount: new Prisma.Decimal(-5) }, [
      fila(),
    ])
    expect(regalados(detalle)).toEqual([false])
  })
})
