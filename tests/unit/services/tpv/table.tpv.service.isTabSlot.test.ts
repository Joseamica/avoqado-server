/** getTablesWithStatus devuelve isTabSlot (true en una ficha de barra, false en una mesa del plano). */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

import { getTablesWithStatus } from '@/services/tpv/table.tpv.service'

const base = {
  venueId: 'v1',
  capacity: 2,
  shape: 'SQUARE',
  rotation: 0,
  status: 'AVAILABLE',
  areaId: null,
  area: null,
  active: true,
  width: null,
  height: null,
  currentOrder: null,
}

it('isTabSlot: true para una ficha, false para una mesa del plano', async () => {
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.table.findMany.mockResolvedValue([
    { ...base, id: 'm1', number: '4', positionX: 0.2, positionY: 0.3, isTabSlot: false },
    { ...base, id: 'f1', number: 'Barra 1', positionX: null, positionY: null, isTabSlot: true },
  ] as any)
  const lista = await getTablesWithStatus('v1')
  expect(lista.map(t => [t.number, t.isTabSlot])).toEqual([
    ['4', false],
    ['Barra 1', true],
  ])
})
