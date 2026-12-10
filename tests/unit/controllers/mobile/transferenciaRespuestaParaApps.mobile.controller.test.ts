/**
 * Las apps del POS leen la transferencia en la raíz de la respuesta de «crear» (no sólo en `data`) y exigen
 * un `id` en cada artículo de la lista. Sin eso, ANDROID decía «No se pudo completar» con la transferencia
 * ya guardada y la lista salía «Sin transferencias» (hz:8a5afd58:D1).
 */
import * as controller from '@/controllers/mobile/transfer.mobile.controller'
import prisma from '@/utils/prismaClient'

const fila = {
  id: 'ctransferencia00000000001',
  venueId: 'v1',
  fromLocationName: 'Almacén',
  toLocationName: 'Barra',
  status: 'DRAFT',
  notes: null,
  itemsJson: JSON.stringify([
    { productId: 'p1', productName: 'Alitas', quantity: 1 },
    { productId: 'p1', productName: 'Alitas', quantity: 2 },
  ]),
  createdById: 's1',
  createdByName: 'Ana López',
  createdAt: new Date('2026-12-08T20:00:00Z'),
  updatedAt: new Date('2026-12-08T20:00:00Z'),
}

const respuesta = () => {
  const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
  return res
}

describe('transferencias del POS: lo que las apps instaladas saben leer', () => {
  beforeEach(() => {
    const db = prisma as any
    db.inventoryTransfer.create.mockResolvedValue(fila)
    db.inventoryTransfer.findMany.mockResolvedValue([fila])
    db.inventoryTransfer.count.mockResolvedValue(1)
    db.activityLog.create.mockResolvedValue({})
  })

  it('crear: la transferencia viene en la raíz y también en data', async () => {
    const res = respuesta()
    const req: any = {
      params: { venueId: 'v1' },
      authContext: { userId: 's1' },
      body: { fromLocationName: 'Almacén', toLocationName: 'Barra', items: [{ productId: 'p1', productName: 'Alitas', quantity: 1 }] },
    }

    await controller.createTransfer(req, res, jest.fn())

    const body = res.json.mock.calls[0][0]
    expect(body.success).toBe(true)
    expect(body.data.id).toBe(fila.id)
    expect(body).toMatchObject({ id: fila.id, venueId: 'v1', status: 'DRAFT', createdByName: 'Ana López', createdAt: expect.any(String) })
    expect(body.items).toHaveLength(2)
  })

  it('lista: cada artículo trae un id distinto, aunque se repita el producto', async () => {
    const res = respuesta()

    await controller.listTransfers({ params: { venueId: 'v1' }, query: {} } as any, res, jest.fn())

    const [transferencia] = res.json.mock.calls[0][0].transfers
    const ids = transferencia.items.map((i: any) => i.id)
    expect(ids).toEqual([`${fila.id}-0`, `${fila.id}-1`])
    expect(transferencia.items[1]).toMatchObject({ productId: 'p1', quantity: 2 })
  })
})
