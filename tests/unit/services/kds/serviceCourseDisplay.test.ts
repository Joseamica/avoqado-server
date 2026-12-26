import { prismaMock } from '../../../__helpers__/setup'
import { ventasDeComandas, anexarMesaYTiempos } from '@/services/mobile/kdsCapacidades'
import { formatKdsOrderConVenta } from '@/services/mobile/kds.mobile.service'

it('kitchen keeps a renamed immediate label and a removed standard course by line identity', async () => {
  prismaMock.order.findMany.mockResolvedValue([{ id: 'order', type: 'DINE_IN', status: 'CONFIRMED', table: { number: '8' } }])
  const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
  prismaMock.orderItem.findMany.mockResolvedValue([
    { id: 'a', orderId: 'order', course: null, serviceCourse: { id: 'immediate', label: 'Al momento', kind: 'IMMEDIATE' } },
    { id: 'b', orderId: 'order', course: 'Con el postre', serviceCourse: { id: 'historic', label: 'Con el postre', kind: 'STANDARD' } },
  ])
  const ticket = {
    orderId: 'order',
    items: [
      { id: 'ka', orderItemId: 'a' },
      { id: 'kb', orderItemId: 'b' },
    ],
  }
  const sale = (await ventasDeComandas(db as any, 'venue', [ticket])).get('order')!
  const result = anexarMesaYTiempos({ items: [{ id: 'kb' }, { id: 'ka' }] }, ticket as any, sale)
  expect(result.items).toEqual([
    expect.objectContaining({ id: 'kb', course: 'Con el postre' }),
    expect.objectContaining({ id: 'ka', course: 'Al momento' }),
  ])
  expect(prismaMock.orderItem.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ select: expect.objectContaining({ serviceCourse: true }) }),
  )
})

it('kitchen gets the account name for a bar slot (etiqueta) and keeps tableNumber', async () => {
  prismaMock.order.findMany.mockResolvedValue([
    { id: 'o1', type: 'DINE_IN', status: 'CONFIRMED', customerName: 'Juan', table: { number: 'Barra 7', isTabSlot: true } },
    { id: 'o2', type: 'DINE_IN', status: 'CONFIRMED', customerName: null, table: { number: '5', isTabSlot: false } },
  ])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
  const ventas = await ventasDeComandas(db as any, 'venue', [{ orderId: 'o1' }, { orderId: 'o2' }] as any)
  expect(ventas.get('o1')).toEqual(expect.objectContaining({ tableNumber: 'Barra 7', etiqueta: 'Juan' }))
  // Ola 9: en una mesa normal, `etiqueta` va null (el POS aplica su regla de nombre propio).
  expect(ventas.get('o2')).toEqual(expect.objectContaining({ tableNumber: '5', etiqueta: null }))
})

// hz:0dc01bdd:D1: el tipo se lee de la cuenta, como la mesa. Con el WiFi lento la ronda llega antes que «Para llevar», y la comanda se
// guardaba «En el local» para siempre mientras el papel ya decía «Para llevar».
it('kitchen reads the order type from the live order, not from the copy taken when the ticket was written', async () => {
  prismaMock.order.findMany.mockResolvedValue([
    { id: 'o1', type: 'TAKEOUT', status: 'CONFIRMED', customerName: null, table: { number: '5', isTabSlot: false } },
  ])
  prismaMock.orderItem.findMany.mockResolvedValue([])
  const db = { ...prismaMock, deliveryLineAction: { findMany: jest.fn().mockResolvedValue([]) } }
  const comanda = { id: 'k1', orderId: 'o1', orderNumber: '1', orderType: 'DINE_IN', status: 'NEW', items: [], createdAt: new Date() }
  const venta = (await ventasDeComandas(db as any, 'venue', [comanda] as any)).get('o1')
  expect(formatKdsOrderConVenta(comanda, venta).orderType).toBe('TAKEOUT')
  // Sin su venta (una comanda manual), lo que trae.
  expect(formatKdsOrderConVenta({ ...comanda, orderId: null }).orderType).toBe('DINE_IN')
})
