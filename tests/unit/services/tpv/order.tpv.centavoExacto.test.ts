/**
 * `orders/with-items` tolera UN centavo entre lo que calcula la TPV y lo que calcula el servidor. Un centavo exacto pasa
 * siempre, sea cual sea el importe: en pesos flotantes 20 − 19.99 da 0.0100000000000016 y rechazaba la venta, mientras que
 * 135 − 134.99 pasaba (hz:nube0000:na386bd5). Dos centavos siguen sin pasar.
 */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({ debeMarcarCocina: jest.fn().mockResolvedValue(false) }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({ armarComandasTrasCommit: jest.fn().mockResolvedValue(undefined) }))

import { createOrderWithItems } from '@/services/tpv/order.tpv.service'

const datosDeLaOrden = () => (prismaMock.order.create as jest.Mock).mock.calls[0]?.[0]?.data
const venta = (precio: number, extra: Record<string, unknown> = {}): any => ({
  items: [{ name: 'Importe', quantity: 1, unitPrice: precio }],
  staffId: 'staff-1',
  taxAmount: 0,
  tip: 0,
  subtotal: precio,
  total: precio,
  ...extra,
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock as any).orderAction ??= { create: jest.fn() }
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.order.create.mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1', table: null, items: [], payments: [] } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ active: true, staff: { id: 'staff-1', active: true } } as any)
  prismaMock.product.findMany.mockResolvedValue([])
  prismaMock.modifier.findMany.mockResolvedValue([])
  prismaMock.discount.findMany.mockResolvedValue([])
  prismaMock.orderItem.create.mockResolvedValue({ id: 'oi-1' } as any)
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.order.findUniqueOrThrow.mockResolvedValue({
    id: 'order-1',
    orderNumber: 'ORD-1',
    table: null,
    items: [],
    payments: [],
  } as any)
})

// [lo que cuesta en el servidor, lo que manda la TPV]
const UN_CENTAVO: Array<[number, number]> = [
  [20, 19.99],
  [20, 20.01],
  [135, 134.99],
  [1234.56, 1234.55],
  [9999.99, 10000],
]

describe('un centavo exacto de diferencia se acepta y manda el importe del servidor', () => {
  it.each(UN_CENTAVO)('total: la cuenta es de $%d y la TPV manda $%d', async (servidor, tpv) => {
    await createOrderWithItems('venue-1', venta(servidor, { total: tpv }))
    expect(Number(datosDeLaOrden().total)).toBe(servidor)
  })

  it.each(UN_CENTAVO)('subtotal: la cuenta es de $%d y la TPV manda $%d', async (servidor, tpv) => {
    await createOrderWithItems('venue-1', venta(servidor, { subtotal: tpv }))
    expect(Number(datosDeLaOrden().subtotal)).toBe(servidor)
  })

  // Sin descuento de catálogo, el `discount` de la TPV ES el descuento a mano: el servidor lo resta y compara el total.
  it('descuento a mano de $0.01 que el total de la TPV no restó: la cuenta queda en $19.99', async () => {
    await createOrderWithItems('venue-1', venta(20, { discount: 0.01 }))
    expect(Number(datosDeLaOrden().total)).toBe(19.99)
  })
})

describe('dos centavos de diferencia siguen sin pasar, y el aviso va en español', () => {
  const NO_CUADRA = 'La cuenta no cuadra con la terminal'
  it.each<[string, Record<string, unknown>, string]>([
    ['total de menos', { total: 19.98 }, 'el total es $20.00 y llegó $19.98'],
    ['total de más', { total: 20.02 }, 'el total es $20.00 y llegó $20.02'],
    ['subtotal', { subtotal: 19.98 }, 'el subtotal es $20.00 y llegó $19.98'],
    ['descuento a mano que el total no restó', { discount: 0.02 }, 'el total es $19.98 y llegó $20.00'],
  ])('%s', async (_nombre, extra, detalle) => {
    await expect(createOrderWithItems('venue-1', venta(20, extra))).rejects.toMatchObject({
      statusCode: 400,
      message: `${NO_CUADRA}: ${detalle}. Vuelve a armarla.`,
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })
})

// Sin cupón, la TPV decide con SU total si la venta es gratis: con $0.00 dice «completada como cortesía» y no cobra. Si el
// servidor calcula $0.01, la cuenta se quedaría pendiente sin que nadie lo vea; y al revés, se cobraría $0.01 de una ya cerrada.
describe('un centavo entre $0.00 y $0.01 no pasa: ahí cambia si la venta se cobra o es cortesía', () => {
  it.each<[string, number, Record<string, unknown>, string]>([
    ['la TPV la da por gratis', 20, { subtotal: 19.99, discount: 19.99, total: 0 }, 'el total es $0.01 y llegó $0.00'],
    // Con permiso de cortesía: sin él, el rechazo es el 403 de siempre (createOrderWithItems.reparto).
    [
      'la TPV quiere cobrar un centavo',
      19.99,
      { subtotal: 20, discount: 19.99, total: 0.01, canCompItems: true, performedBy: 'user-1' },
      'el total es $0.00 y llegó $0.01',
    ],
  ])('%s', async (_nombre, precio, extra, detalle) => {
    await expect(createOrderWithItems('venue-1', venta(precio, extra))).rejects.toMatchObject({
      statusCode: 400,
      message: `La cuenta no cuadra con la terminal: ${detalle}. Vuelve a armarla.`,
    })
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('una cuenta de $0.01 en los dos lados sí se crea', async () => {
    await createOrderWithItems('venue-1', venta(20, { discount: 19.99, total: 0.01 }))
    expect(Number(datosDeLaOrden().total)).toBe(0.01)
  })
})
