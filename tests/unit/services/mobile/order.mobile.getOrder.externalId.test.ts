/**
 * hz:a5bfa5e4:D6 (plan B): el detalle de la cuenta del POS dice su `externalId`. Una venta de Cobrar que nació de un abono con saldo lo
 * trae como `giftpay:<llave>`, y la caja que la deja pagada (también desde Más › Cuentas, horas después) manda su comanda con el folio
 * que arma este SERVIDOR al liquidar (`sale:<externalId>`). Aditivo: una app vieja lo ignora.
 */
import prisma from '@/utils/prismaClient'
import { getOrder } from '@/services/mobile/order.mobile.service'

const prismaMock = prisma as any
const orden = (o: Record<string, unknown>) => ({
  id: 'o1',
  orderNumber: '42',
  status: 'CONFIRMED',
  paymentStatus: 'PARTIAL',
  type: 'TAKEOUT',
  source: 'AVOQADO_ANDROID',
  subtotal: 100,
  discountAmount: 0,
  tipAmount: 0,
  total: 100,
  servedBy: null,
  servedById: null,
  tableId: null,
  items: [],
  payments: [],
  ...o,
})

describe('getOrder del POS — D6: externalId', () => {
  it('la venta que nació de un abono con saldo trae su externalId', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden({ externalId: 'giftpay:k1' }))
    expect((await getOrder('v1', 'o1')).externalId).toBe('giftpay:k1')
  })

  it('sin externalId (una cuenta vieja o de mesa): null', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden({ externalId: null }))
    expect((await getOrder('v1', 'o1')).externalId).toBeNull()
    prismaMock.order.findUnique.mockResolvedValue(orden({}))
    expect((await getOrder('v1', 'o1')).externalId).toBeNull()
  })

  it('cada producto trae la categoría vigente con que el servidor rutea su comanda; un importe libre, null', async () => {
    const renglon = (o: Record<string, unknown>) => ({
      id: 'i',
      quantity: 1,
      unitPrice: 10,
      total: 10,
      modifiers: [],
      createdAt: new Date(),
      ...o,
    })
    prismaMock.order.findUnique.mockResolvedValue(
      orden({
        items: [
          renglon({
            id: 'i1',
            productId: 'p1',
            productName: 'Arrachera',
            product: { id: 'p1', name: 'Arrachera', price: 10, categoryId: 'carnes' },
          }),
          renglon({ id: 'i2', productId: null, productName: 'Importe', product: null }),
        ],
      }),
    )
    const detalle = await getOrder('v1', 'o1')
    expect(detalle.items.map((i: any) => i.categoryId)).toEqual(['carnes', null])
  })
})
