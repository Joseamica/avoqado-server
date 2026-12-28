/**
 * hz:ddfcd1d0:D4 (dirección B): un insumo «Lo hacemos aquí» puede costar $0 (su costo va en la receta del producto que lo vende).
 * Uno comprado sigue pidiendo costo. La edición decide con lo que ya está guardado.
 */
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    recipe: { findMany: jest.fn(), update: jest.fn() },
    recipeLine: { update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  },
}))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  createStockBatch: jest.fn(),
  deductStockFIFO: jest.fn(),
  corregirLoQueHayEnTx: jest.fn(),
}))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/recipe-cost-graph-lock', () => ({
  acquireRecipeCostGraphVenueLockV1: jest.fn(),
  lockRecipeCostGraphsForRawMaterialUpdateV1: jest.fn(async (_tx, _venue, ids) => ids),
}))

const VENUE = 'venue-panaderia'

function guardado(cambios: Record<string, unknown> = {}) {
  return {
    id: 'rm-concha',
    venueId: VENUE,
    name: 'Concha horneada',
    unit: Unit.PIECE,
    costPerUnit: new Decimal('0'),
    producedInHouse: true,
    updatedAt: new Date('2026-12-06T10:00:00Z'),
    ...cambios,
  }
}

describe('updateRawMaterial · costo $0 sólo con «Lo hacemos aquí» (hz:ddfcd1d0:D4)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(prisma))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([])
    ;(prisma.rawMaterial.update as jest.Mock).mockImplementation(async ({ data }: any) => ({
      ...guardado(),
      ...data,
      costPerUnit: new Decimal(data.costPerUnit ?? 0),
    }))
  })

  it('costo $0 con la casilla en la petición: se guarda', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado({ producedInHouse: false, costPerUnit: new Decimal('3') }))
    await expect(updateRawMaterial(VENUE, 'rm-concha', { costPerUnit: 0, producedInHouse: true } as any)).resolves.toBeDefined()
  })

  it('costo $0 sin mandar la casilla, pero ya marcada: se guarda', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado({ costPerUnit: new Decimal('3') }))
    await expect(updateRawMaterial(VENUE, 'rm-concha', { costPerUnit: 0 } as any)).resolves.toBeDefined()
  })

  it('costo $0 en un insumo comprado: 400 en español y no se escribe', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado({ producedInHouse: false, costPerUnit: new Decimal('3') }))
    await expect(updateRawMaterial(VENUE, 'rm-concha', { costPerUnit: 0 } as any)).rejects.toMatchObject({
      statusCode: 400,
      code: 'COST_REQUIRED',
      message: expect.stringMatching(/mayor a cero/),
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('quitar la casilla a uno que cuesta $0 sin ponerle costo: 400', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado())
    await expect(updateRawMaterial(VENUE, 'rm-concha', { producedInHouse: false } as any)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('quitar sólo la casilla toma el candado de la fila ANTES de leer el costo (Codex código r1 #7)', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado({ costPerUnit: new Decimal('3') }))
    await updateRawMaterial(VENUE, 'rm-concha', { producedInHouse: false } as any)
    const candado = (prisma.$queryRaw as jest.Mock).mock
    expect(candado.calls).toHaveLength(1)
    expect((candado.calls[0][0] as string[]).join('?')).toMatch(/FOR UPDATE/)
    expect(candado.invocationCallOrder[0]).toBeLessThan((prisma.rawMaterial.findFirst as jest.Mock).mock.invocationCallOrder[0])
  })

  it('renombrar sin tocar costo ni casilla: no toma el candado de la fila', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado())
    await updateRawMaterial(VENUE, 'rm-concha', { name: 'Concha de vainilla' } as any)
    expect(prisma.$queryRaw).not.toHaveBeenCalled()
  })

  it('quitar la casilla poniéndole costo: se guarda', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado())
    await expect(updateRawMaterial(VENUE, 'rm-concha', { producedInHouse: false, costPerUnit: 4 } as any)).resolves.toBeDefined()
  })

  // Regresión: un insumo viejo que ya estaba en $0 (otro camino) se puede renombrar sin tocar su costo
  it('renombrar un insumo comprado que ya estaba en $0: se guarda como siempre', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(guardado({ producedInHouse: false }))
    await expect(updateRawMaterial(VENUE, 'rm-concha', { name: 'Concha' } as any)).resolves.toBeDefined()
  })
})
