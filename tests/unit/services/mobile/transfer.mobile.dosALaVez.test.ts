/**
 * hz:a96be2f0:D2 — dos tablets cambian la misma transferencia «En tránsito» casi a la vez («Completar» y «Cancelar»):
 * a las dos les salía «listo» y ganaba la última. Ahora sólo guarda la que la encontró como la leyó; la otra recibe
 * «La transferencia ya está «…»» y no deja movimientos.
 */
import { updateStatus } from '@/services/mobile/transfer.mobile.service'
import prisma from '@/utils/prismaClient'

const fila = (extra: Record<string, unknown> = {}) => ({
  id: 't1',
  venueId: 'v1',
  fromLocationName: 'Almacén',
  toLocationName: 'Barra',
  status: 'IN_TRANSIT',
  notes: null,
  itemsJson: JSON.stringify([{ productId: 'p1', productName: 'Café', quantity: 2 }]),
  createdById: 's1',
  createdByName: 'Ana López',
  createdAt: new Date('2026-12-10T18:00:00Z'),
  updatedAt: new Date('2026-12-10T18:00:00Z'),
  ...extra,
})

describe('transferencias del POS: dos tablets a la vez', () => {
  const db = prisma as any

  beforeEach(() => {
    db.inventory.findFirst.mockResolvedValue({ id: 'inv1', currentStock: 10 })
    db.inventoryMovement.create.mockResolvedValue({})
  })

  it('guarda sólo si sigue en el estado que leyó, y deja sus movimientos', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValueOnce(fila())
    db.inventoryTransfer.updateManyAndReturn.mockResolvedValueOnce([fila({ status: 'COMPLETED' })])

    const r = await updateStatus('t1', 'v1', 'COMPLETED', 's1')

    expect(db.inventoryTransfer.updateManyAndReturn).toHaveBeenCalledWith({
      where: { id: 't1', venueId: 'v1', status: 'IN_TRANSIT' },
      data: { status: 'COMPLETED' },
    })
    expect(r.status).toBe('COMPLETED')
    expect(db.inventoryMovement.create).toHaveBeenCalledTimes(1)
  })

  it('si otra tablet la cambió entre leer y guardar, contesta su estado real y no deja movimientos', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValueOnce(fila()).mockResolvedValueOnce(fila({ status: 'CANCELLED' }))
    db.inventoryTransfer.updateManyAndReturn.mockResolvedValueOnce([])

    await expect(updateStatus('t1', 'v1', 'COMPLETED', 's1')).rejects.toThrow(
      'La transferencia ya está «Cancelado»: no se puede pasar a «Completado».',
    )
    expect(db.inventoryMovement.create).not.toHaveBeenCalled()
  })

  it('dos «Completar» a la vez: el segundo no repite los movimientos', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValueOnce(fila()).mockResolvedValueOnce(fila({ status: 'COMPLETED' }))
    db.inventoryTransfer.updateManyAndReturn.mockResolvedValueOnce([])

    await expect(updateStatus('t1', 'v1', 'COMPLETED', 's1')).rejects.toThrow('La transferencia ya está «Completado»')
    expect(db.inventoryMovement.create).not.toHaveBeenCalled()
  })
  it('«Enviar» y «Cancelar» a la vez: la tablet que vio «Borrador» no cancela lo que la otra ya envió (Codex r1 #1)', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValueOnce(fila({ status: 'IN_TRANSIT' }))

    await expect(updateStatus('t1', 'v1', 'CANCELLED', 's1', 'DRAFT')).rejects.toThrow(
      'La transferencia ya está «En tránsito»: no se puede pasar a «Cancelado».',
    )
    expect(db.inventoryTransfer.updateManyAndReturn).not.toHaveBeenCalled()
  })

  it('una app vieja que no manda lo que vio sigue funcionando igual', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValueOnce(fila({ status: 'IN_TRANSIT' }))
    db.inventoryTransfer.updateManyAndReturn.mockResolvedValueOnce([fila({ status: 'CANCELLED' })])

    const r = await updateStatus('t1', 'v1', 'CANCELLED', 's1')
    expect(r.status).toBe('CANCELLED')
  })
})
