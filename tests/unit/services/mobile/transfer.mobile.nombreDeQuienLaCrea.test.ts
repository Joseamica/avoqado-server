/**
 * hz:8a5afd58:D7 — las apps no mandan el nombre y el servidor guardaba «Staff»: la lista y el detalle decían «por Staff».
 * El nombre sale del empleado de la sesión, y las ya guardadas con «Staff» lo muestran al leerse.
 */
import * as controller from '@/controllers/mobile/transfer.mobile.controller'
import { getTransfer, listTransfers, updateStatus } from '@/services/mobile/transfer.mobile.service'
import prisma from '@/utils/prismaClient'

const fila = (extra: Record<string, unknown> = {}) => ({
  id: 't1',
  venueId: 'v1',
  fromLocationName: 'Almacén',
  toLocationName: 'Barra',
  status: 'DRAFT',
  notes: null,
  itemsJson: '[]',
  createdById: 's1',
  createdByName: 'Staff',
  createdAt: new Date('2026-12-08T20:00:00Z'),
  updatedAt: new Date('2026-12-08T20:00:00Z'),
  ...extra,
})

const ana = { id: 's1', firstName: 'Ana', lastName: 'López' }

describe('transferencias del POS: quién la creó', () => {
  const db = prisma as any

  beforeEach(() => {
    db.staff.findUnique.mockResolvedValue(ana)
    db.staff.findMany.mockResolvedValue([ana])
    db.inventoryTransfer.create.mockImplementation(({ data }: any) => Promise.resolve(fila(data)))
    db.inventoryTransfer.count.mockResolvedValue(2)
  })

  const crear = async (extra: Record<string, unknown> = {}) => {
    const res: any = { status: jest.fn(() => res), json: jest.fn(() => res) }
    const body = { fromLocationName: 'Almacén', toLocationName: 'Barra', items: [{ productId: 'p1', quantity: 1 }], ...extra }
    await controller.createTransfer({ params: { venueId: 'v1' }, authContext: { userId: 's1' }, body } as any, res, jest.fn())
    return res.json.mock.calls[0][0]
  }

  it('al crear guarda el nombre del empleado de la sesión, aunque la app mande otro', async () => {
    const respuesta = await crear({ staffName: 'Otra persona' })

    expect(db.inventoryTransfer.create.mock.calls[0][0].data.createdByName).toBe('Ana López')
    expect(respuesta.createdByName).toBe('Ana López')
  })

  it('si no hay empleado no inventa un nombre', async () => {
    db.staff.findUnique.mockResolvedValue(null)

    const respuesta = await crear()

    expect(respuesta.createdByName).toBe('')
  })

  it('en la lista, las guardadas con «Staff» muestran el nombre y las demás quedan igual', async () => {
    db.inventoryTransfer.findMany.mockResolvedValue([fila(), fila({ id: 't2', createdById: 's2', createdByName: 'Luis' })])

    const { transfers } = await listTransfers('v1', 1, 20)

    expect(transfers.map(t => t.createdByName)).toEqual(['Ana López', 'Luis'])
  })

  it('en el detalle también, y una de un empleado borrado lo dice', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValue(fila())
    expect((await getTransfer('t1', 'v1')).createdByName).toBe('Ana López')

    db.staff.findMany.mockResolvedValue([])
    expect((await getTransfer('t1', 'v1')).createdByName).toBe('Usuario eliminado')
  })

  it('al leer, si falla la consulta del nombre no contesta «Staff» (la app conserva la lista que tenía)', async () => {
    db.inventoryTransfer.findMany.mockResolvedValue([fila()])
    db.staff.findMany.mockRejectedValue(new Error('sin base'))

    await expect(listTransfers('v1', 1, 20)).rejects.toThrow('sin base')
  })

  it('si la consulta del nombre falla, el cambio ya guardado se contesta bien', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValue(fila())
    db.inventoryTransfer.updateManyAndReturn.mockResolvedValue([fila({ status: 'IN_TRANSIT' })])
    db.staff.findMany.mockRejectedValue(new Error('sin base'))

    await expect(updateStatus('t1', 'v1', 'IN_TRANSIT', 's1')).resolves.toMatchObject({ status: 'IN_TRANSIT', createdByName: 'Staff' })
  })

  it('un cambio de estado que ya no se puede se explica en español', async () => {
    db.inventoryTransfer.findFirst.mockResolvedValue(fila({ status: 'CANCELLED' }))

    await expect(updateStatus('t1', 'v1', 'IN_TRANSIT', 's1')).rejects.toThrow(
      'La transferencia ya está «Cancelado»: no se puede pasar a «En tránsito».',
    )
  })
})
