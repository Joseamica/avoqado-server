/**
 * Una ficha de barra sólo se abre por abrir mesa (`assignTable`, TPV y POS viejo). El alta genérica de una orden con el `tableId` de
 * una ficha ⇒ 400 (TPV y POS en línea); lo que llega por la cola sin red no se rechaza (ya se vendió).
 */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

import { createOrder, createOrderWithItems } from '@/services/tpv/order.tpv.service'
import { crearVentaDeMostradorEnTx } from '@/services/mobile/order.mobile.service'

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.table.findFirst.mockResolvedValue({ id: 'f1', isTabSlot: true } as any)
})

const esFicha = { statusCode: 400, code: 'TAB_SLOT_NOT_ALLOWED' }

it('TPV createOrder con una ficha ⇒ 400 y no crea la orden', async () => {
  await expect(createOrder('v1', { tableId: 'f1' } as any)).rejects.toMatchObject(esFicha)
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('TPV createOrderWithItems con una ficha ⇒ 400 y no crea la orden', async () => {
  await expect(createOrderWithItems('v1', { tableId: 'f1', items: [], taxAmount: 0, staffId: 's1' } as any)).rejects.toMatchObject(esFicha)
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('POS (mostrador) en línea con una ficha ⇒ 400', async () => {
  await expect(
    crearVentaDeMostradorEnTx(prismaMock as any, 'v1', { tableId: 'f1' } as any, { enLaCola: false } as any),
  ).rejects.toMatchObject(esFicha)
  expect(prismaMock.order.create).not.toHaveBeenCalled()
})

it('POS (mostrador) por la cola sin red con una ficha: no se rechaza por la ficha', async () => {
  const error = await crearVentaDeMostradorEnTx(prismaMock as any, 'v1', { tableId: 'f1' } as any, { enLaCola: true } as any).catch(e => e)
  expect(error?.code).not.toBe('TAB_SLOT_NOT_ALLOWED')
})
