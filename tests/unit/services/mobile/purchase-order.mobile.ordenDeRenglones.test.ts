/**
 * hz:8a5afd58:D3 — sin `orderBy`, Postgres devuelve al final el renglón que se acaba de actualizar: tras cada recepción los
 * renglones cambiaban de lugar y quien teclea por posición ponía la cantidad en otro producto.
 */
import { getPurchaseOrder, listPurchaseOrders, updateStatus } from '@/services/mobile/purchase-order.mobile.service'
import prisma from '@/utils/prismaClient'

const orden = {
  id: 'po1',
  venueId: 'v1',
  orderNumber: 'OC-1',
  status: 'SENT',
  orderDate: new Date('2026-12-08T20:00:00Z'),
  createdAt: new Date('2026-12-08T20:00:00Z'),
  updatedAt: new Date('2026-12-08T20:00:00Z'),
  subtotal: 0,
  taxAmount: 0,
  total: 0,
  items: [],
}

describe('órdenes de compra del POS: los renglones salen siempre en el mismo orden', () => {
  const db = prisma as any
  const ordenDeLosRenglones = (consulta: jest.Mock) => consulta.mock.calls[0][0].include.items.orderBy

  beforeEach(() => {
    db.purchaseOrder.findFirst.mockResolvedValue(orden)
    db.purchaseOrder.findMany.mockResolvedValue([orden])
    db.purchaseOrder.count.mockResolvedValue(1)
    db.purchaseOrder.update.mockResolvedValue(orden)
  })

  it('en la lista', async () => {
    await listPurchaseOrders('v1', 1, 20)

    expect(ordenDeLosRenglones(db.purchaseOrder.findMany)).toEqual({ id: 'asc' })
  })

  it('en el detalle, que es también la respuesta de recibir', async () => {
    await getPurchaseOrder('po1', 'v1')

    expect(ordenDeLosRenglones(db.purchaseOrder.findFirst)).toEqual({ id: 'asc' })
  })

  it('al cambiar de estado', async () => {
    await updateStatus('po1', 'v1', 'CONFIRMED', 's1')

    expect(ordenDeLosRenglones(db.purchaseOrder.update)).toEqual({ id: 'asc' })
  })
})
