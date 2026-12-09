/**
 * D46 (hz:77bc0e80:D46): la «Orden Mínima» del proveedor ya se cambia desde el panel y decide qué compras se pueden crear y qué
 * prepara el reorden. La bitácora del dueño tiene que decir QUIÉN la cambió y de cuánto a cuánto; antes la edición de un proveedor
 * salía sin autor y sólo con su nombre.
 */
import { Prisma } from '@prisma/client'

import { prismaMock } from '../../../__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { updateSupplier } from '@/services/dashboard/supplier.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const fila = (minimumOrder: Prisma.Decimal | null) => ({ id: 's1', venueId: 'v1', name: 'Proveedor', minimumOrder, deletedAt: null })
const bitacora = () => (logAction as jest.Mock).mock.calls[0][0]

beforeEach(() => jest.clearAllMocks())

describe('editar proveedor: la bitácora de la orden mínima', () => {
  it('🔴 al cambiar la orden mínima anota quién, y de cuánto a cuánto (en pesos)', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(fila(new Prisma.Decimal(500)))
    prismaMock.supplier.update.mockResolvedValue(fila(new Prisma.Decimal(750.5)))

    await updateSupplier('v1', 's1', { minimumOrder: 750.5 } as never, { staffId: 'staff-1' })

    expect(bitacora()).toMatchObject({
      action: 'SUPPLIER_UPDATED',
      staffId: 'staff-1',
      venueId: 'v1',
      entityId: 's1',
      data: { name: 'Proveedor', minimumOrder: { antes: 500, ahora: 750.5 } },
    })
  })

  it('quitarla (0) y ponerla por primera vez también quedan anotadas', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(fila(new Prisma.Decimal(500)))
    prismaMock.supplier.update.mockResolvedValue(fila(new Prisma.Decimal(0)))
    await updateSupplier('v1', 's1', { minimumOrder: 0 } as never, { staffId: 'staff-1' })
    expect(bitacora().data.minimumOrder).toEqual({ antes: 500, ahora: null })

    jest.clearAllMocks()
    prismaMock.supplier.findFirst.mockResolvedValue(fila(null))
    prismaMock.supplier.update.mockResolvedValue(fila(new Prisma.Decimal(300)))
    await updateSupplier('v1', 's1', { minimumOrder: 300 } as never, { staffId: 'staff-1' })
    expect(bitacora().data.minimumOrder).toEqual({ antes: null, ahora: 300 })
  })

  it('REGRESIÓN: si la orden mínima no cambió, la bitácora no la menciona (y sin autor sigue funcionando)', async () => {
    prismaMock.supplier.findFirst.mockResolvedValue(fila(new Prisma.Decimal(500)))
    prismaMock.supplier.update.mockResolvedValue(fila(new Prisma.Decimal(500)))

    await updateSupplier('v1', 's1', { phone: '555' } as never)

    expect(bitacora().data).toEqual({ name: 'Proveedor' })
    expect(bitacora().staffId).toBeUndefined()
  })
})
