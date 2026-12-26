/**
 * «Ventas» del POS (hz:14c40593:D19 y D21): el detalle dice qué producto retiró la app de reparto (`retirado`) y cuál se regaló
 * (`regalado`). Son campos nuevos: importes, `isCortesia` y lo que leen las apps publicadas no cambian. Montos de ejemplo.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as refundService from '@/services/dashboard/refund.dashboard.service'
import {
  buildItemDiscountRow,
  filaDeAjustesDePrecio,
  filaDeDescuentoDeCatalogoEnCuenta,
  filaDeDescuentoDeCuenta,
} from '@/services/shared/discount.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'
import { nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'

jest.mock('@/services/dashboard/refund.dashboard.service', () => ({
  listRefundsForPayment: jest.fn(),
  devueltoParaElDetalle: jest.fn(async () => new Map()),
  devolucionesDeLaCuentaEnTx: jest.fn(async () => []),
}))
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

/** Un descuento libre de la caja, con la fila que escribe la caja: así se guarda también la «Cortesía» de toda la venta en Cobrar. */
const fila = (extra: Record<string, unknown> = {}) => ({
  id: 'od_1',
  discountId: null,
  discount: null,
  couponCodeId: null,
  loyaltyTransactionId: null,
  appliedToItemIds: [],
  ...filaDeDescuentoDeCuenta({ orderId: 'o_1', montoPesos: 25, appliedById: null }),
  ...extra,
})

/** Un descuento de un producto elegido del catálogo, como lo escriben la caja y la terminal. */
const filaDeProducto = (itemId: string, type: string, pesos: number) =>
  fila({
    ...buildItemDiscountRow({
      orderId: 'o_1',
      itemId,
      discount: { id: 'd_1', type, name: 'Invita la casa', value: 100 },
      discountAmountPesos: pesos,
      appliedById: null,
    }),
    discount: { type },
  })

/** Un cupón o un descuento del catálogo a toda la cuenta sin combos: es de la cuenta aunque traiga los ids de sus renglones. */
const filaDelCatalogo = (type: string, pesos: number, extra: Record<string, unknown> = {}) =>
  fila({
    ...filaDeDescuentoDeCatalogoEnCuenta({
      orderId: 'o_1',
      discount: { id: 'd_1', type, name: 'Cupón', value: 100 },
      montoPesos: pesos,
      appliedById: null,
      renglonesSinCortesia: ['a'],
    }),
    discount: { type },
    couponCodeId: 'c_1',
    ...extra,
  })

const detalleDe = async (
  items: unknown[],
  cobro: Record<string, unknown> = {},
  orderDiscounts: unknown[] = [],
  orden: Record<string, unknown> = {},
): Promise<any> => {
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
      _count: { payments: 0 },
      ...orden,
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
  prismaMock.stampReward.findMany.mockResolvedValue([])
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

  const REGALADA: Array<[string, unknown[]]> = [
    ['la «Cortesía» de toda la venta en Cobrar', [fila()]],
    // La caja la manda como importe libre y luego se le pone su id: en la fila ya no se ve que era de cortesía, sólo en el catálogo.
    ['una cortesía del catálogo para toda la cuenta', [fila({ isManual: false, discountId: 'd_1', discount: { type: 'COMP' } })]],
    [
      'el descuento del cliente (20 %) y «Cortesía» por el resto',
      [
        fila({ id: 'od_2', amount: new Prisma.Decimal(5), isManual: false, discountId: 'd_1', discount: { type: 'PERCENTAGE' } }),
        fila({ amount: new Prisma.Decimal(20) }),
      ],
    ],
    ['un cupón de cortesía, sin combos', [filaDelCatalogo('COMP', 25)]],
    ['lo mismo, si después borran el cupón', [filaDelCatalogo('COMP', 25, { discountId: null, discount: null, couponCodeId: null })]],
    ['un cupón de cortesía, con combo', [fila({ isManual: false, couponCodeId: 'c_1', discountId: 'd_1', discount: { type: 'COMP' } })]],
    ['la cortesía de toda la cuenta puesta a mano', [fila({ type: 'COMP' })]],
    ['una venta vieja, sin filas de descuento', []],
  ]

  it.each(REGALADA)('en $0 por %s: regalada completa', async (_caso, filas) => {
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, filas)
    expect(regalados(detalle)).toEqual([true])
  })

  const NO_REGALADA: Array<[string, unknown[]]> = [
    ['puntos', [fila({ loyaltyTransactionId: 'lt_1' })]],
    [
      'un premio de sellos para un producto',
      [fila({ appliedToItemIds: ['a'], reparto: nuevoRepartoDirigido(25, { a: 25 }, { espejo: false, regalo: true }) })],
    ],
    ['un descuento del 100 % del catálogo', [fila({ type: 'PERCENTAGE', discountId: 'd_1' })]],
    [
      'un cupón que quitó 90 % y el resto a mano',
      [filaDelCatalogo('PERCENTAGE', 22.5), fila({ id: 'od_2', amount: new Prisma.Decimal(2.5) })],
    ],
    [
      'una cortesía con tope y el resto con puntos',
      [filaDelCatalogo('COMP', 10), fila({ id: 'od_2', amount: new Prisma.Decimal(15), loyaltyTransactionId: 'lt_1' })],
    ],
    [
      'un descuento del 100 % de la terminal, si después lo borran',
      [filaDelCatalogo('PERCENTAGE', 25, { discountId: null, discount: null, couponCodeId: null })],
    ],
    ['un cupón del 100 %, sin combos', [filaDelCatalogo('PERCENTAGE', 25)]],
    ['un cupón del 100 %', [fila({ type: 'PERCENTAGE', couponCodeId: 'c_1' })]],
    ['el descuento del cliente', [fila({ isManual: false, discountId: 'd_1', discount: { type: 'PERCENTAGE' } })]],
    [
      '10 % a mano y el resto con puntos',
      [fila({ amount: new Prisma.Decimal(2.5) }), fila({ id: 'od_2', amount: new Prisma.Decimal(22.5), loyaltyTransactionId: 'lt_1' })],
    ],
  ]

  it.each(NO_REGALADA)('en $0 por %s: no es cortesía', async (_caso, filas) => {
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, filas)
    expect(regalados(detalle)).toEqual([false])
  })

  // Un producto ya rebajado (50 % o precio a mano) y luego la venta en $0: su rebaja vive en el renglón y no cambia por qué quedó en $0.
  const REBAJAS = [
    filaDeProducto('a', 'PERCENTAGE', 500),
    fila({ ...filaDeAjustesDePrecio({ orderId: 'o_1', renglones: [{ itemId: 'a', pesos: 500 }], appliedById: null }), id: 'od_9' }),
  ]
  it.each([
    ...REGALADA.filter(([, filas]) => filas.length > 0).map(([caso, filas]) => [caso, filas, true] as const),
    ...NO_REGALADA.map(([caso, filas]) => [caso, filas, false] as const),
  ])('en $0 por %s, con el producto ya rebajado: igual que sin rebaja', async (_caso, filas, esperado) => {
    for (const rebaja of REBAJAS) {
      const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, [rebaja, ...filas])
      expect(regalados(detalle)).toEqual([esperado])
    }
  })

  it('en $0 con puntos y un producto regalado: sólo ése', async () => {
    const detalle = await detalleDe(
      [renglon('a', 'Coca', 25), renglon('b', 'Agua', 20, { isCortesia: true })],
      { amount: new Prisma.Decimal(0) },
      [fila({ loyaltyTransactionId: 'lt_1' }), fila({ type: 'COMP', appliedToItemIds: ['b'] })],
    )
    expect(regalados(detalle)).toEqual([false, true])
  })

  it('un producto regalado con un descuento de cortesía del catálogo; uno con otro descuento, no', async () => {
    const detalle = await detalleDe(
      [
        renglon('a', 'Coca', 25, { discountAmount: new Prisma.Decimal(25) }),
        renglon('b', 'Agua', 20, { discountAmount: new Prisma.Decimal(20) }),
        renglon('c', 'Café', 55),
      ],
      {},
      [filaDeProducto('a', 'COMP', 25), filaDeProducto('b', 'PERCENTAGE', 20)],
    )
    expect(regalados(detalle)).toEqual([true, false, false])
  })

  it('en $0 por un premio de la tarjeta de sellos: no es cortesía, aunque su fila sea igual a la de una', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue([{ orderDiscountId: 'od_1' }])
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, [fila()])
    expect(regalados(detalle)).toEqual([false])
    expect(prismaMock.stampReward.findMany.mock.calls[0][0].where).toEqual({ orderDiscountId: { in: ['od_1'] } })
  })

  it('un registro en $0 de una venta que se pagó con otro cobro no regaló nada', async () => {
    const detalle = await detalleDe([renglon('a', 'Coca', 25)], { amount: new Prisma.Decimal(0) }, [], { _count: { payments: 1 } })
    expect(regalados(detalle)).toEqual([false])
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
