import { deleteRawMaterial } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findFirst: jest.fn(), update: jest.fn() }, $transaction: jest.fn() },
}))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ createStockBatch: jest.fn(), deductStockFIFO: jest.fn() }))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

// hz:fadcb147:D40 (Codex r3 #3): la guía manda a borrar el insumo viejo tras reemplazarlo. Si un extra activo lo sigue
// usando, borrarlo lo esconde y la venta del extra seguiría descontándolo: se niega, como con las recetas.
describe('deleteRawMaterial · un insumo que usa un extra no se borra', () => {
  beforeEach(() => jest.resetAllMocks())

  const insumo = (modifiers: { name: string }[]) => ({ id: 'rm1', venueId: 'v1', name: 'Leche', recipeLines: [], modifiers })

  it('con un extra activo, se niega y dice cuál', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo([{ name: 'Leche adicional' }]))

    await expect(deleteRawMaterial('v1', 'rm1', 's1')).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede borrar «Leche»: lo usa el extra «Leche adicional». Quítalo de ese extra primero.',
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
    const { include } = (prisma.rawMaterial.findFirst as jest.Mock).mock.calls[0][0]
    expect(include.modifiers).toEqual({ where: { active: true }, select: { name: true } })
  })

  it('sin recetas ni extras activos, se borra como antes', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo([]))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue({})

    await deleteRawMaterial('v1', 'rm1', 's1')

    expect(prisma.rawMaterial.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rm1' }, data: expect.objectContaining({ active: false, deletedBy: 's1' }) }),
    )
  })
})
