import { prismaMock } from '../../../__helpers__/setup'
import { getOrder } from '@/services/mobile/order.mobile.service'

// hz:4e5813dd:D2: POS › Pedidos enseñaba como normal lo que Uber o Rappi retiró del pedido, y «Reimprimir comanda» lo volvía a mandar a cocina.
const renglon = (id: string, removedAt: Date | null) => ({
  id,
  productId: id,
  productName: id,
  quantity: 1,
  unitPrice: 50,
  total: 50,
  modifiers: [],
  createdAt: new Date('2026-12-24T17:00:00Z'),
  removedAt,
})

it('getOrder dice qué producto retiró la app de reparto, sin cambiar su importe ni tocar a los demás', async () => {
  prismaMock.order.findUnique.mockResolvedValue({
    id: 'o1',
    orderNumber: '7',
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    type: 'DELIVERY',
    source: 'UBER_EATS',
    subtotal: 100,
    discountAmount: 0,
    taxAmount: 0,
    serviceChargeAmount: 0,
    tipAmount: 0,
    total: 100,
    contratoDePrecio: 'IVA_INCLUIDO',
    createdAt: new Date('2026-12-24T17:00:00Z'),
    items: [renglon('platillo', null), renglon('bebida', new Date('2026-12-24T17:05:00Z'))],
    serviceCharges: [],
    orderDiscounts: [],
    promotions: [],
    payments: [],
  } as any)

  const { items, total } = await getOrder('v1', 'o1')

  expect(items.map(i => [i.id, i.total, i.retirado])).toEqual([
    ['platillo', 50, undefined],
    ['bebida', 50, true],
  ])
  expect(items[0]).not.toHaveProperty('retirado')
  expect(total).toBe(100)
})
