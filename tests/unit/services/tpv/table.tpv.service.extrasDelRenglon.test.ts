/** hz:2d85d6fc:D3: la hoja de la mesa recibe los extras de cada renglón; sin ellos dos cafés con extras distintos se veían iguales. */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

import { getTablesWithStatus } from '@/services/tpv/table.tpv.service'

const renglon = (id: string, modifiers: unknown[]) => ({
  id,
  productName: 'Café',
  product: { id: 'p1', name: 'Café' },
  quantity: 1,
  unitPrice: 50,
  total: 60,
  course: null,
  isCortesia: false,
  cortesiaReason: null,
  modifiers,
})

it('cada renglón lleva sus extras con su nota; el que no tiene, una lista vacía', async () => {
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.table.findMany.mockResolvedValue([
    {
      id: 'm1',
      number: '4',
      venueId: 'v1',
      capacity: 2,
      positionX: 0.2,
      positionY: 0.3,
      shape: 'SQUARE',
      rotation: 0,
      status: 'OCCUPIED',
      areaId: null,
      area: null,
      active: true,
      isTabSlot: false,
      width: null,
      height: null,
      currentOrder: {
        id: 'o1',
        orderNumber: '1',
        status: 'PENDING',
        covers: 2,
        total: 170,
        version: 1,
        servedBy: null,
        createdAt: new Date(),
        items: [
          renglon('i1', [{ name: 'Leche de avena', price: 10, notes: 'poca', modifier: null }]),
          renglon('i2', [{ name: null, price: 10, notes: null, modifier: { name: 'Shot extra' } }]),
          renglon('i3', []),
        ],
      },
    },
  ] as any)
  const [mesa] = await getTablesWithStatus('v1')
  expect(mesa.currentOrder!.items.map(i => i.modifiers)).toEqual([
    [{ name: 'Leche de avena', price: 10, notes: 'poca' }],
    [{ name: 'Shot extra', price: 10 }],
    [],
  ])
})
