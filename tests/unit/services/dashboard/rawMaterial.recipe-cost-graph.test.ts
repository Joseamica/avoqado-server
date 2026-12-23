import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { MENSAJE_UNIDAD_FIJA, updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { corregirLoQueHayEnTx } from '@/services/dashboard/fifoBatch.service'
import { acquireRecipeCostGraphVenueLockV1, lockRecipeCostGraphsForRawMaterialUpdateV1 } from '@/services/dashboard/recipe-cost-graph-lock'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    recipe: { findMany: jest.fn(), update: jest.fn() },
    recipeLine: { update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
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
  lockRecipeCostGraphsForRawMaterialUpdateV1: jest.fn(),
}))

const VENUE_ID = 'venue-test'

function rawMaterial(unit: Unit, cost = '0.5') {
  return { id: 'rm-protein', venueId: VENUE_ID, name: 'Proteina', unit, costPerUnit: new Decimal(cost) }
}

function recipeUsing(rawUnit: Unit, lineUnit: Unit, quantity = '1', rawCost = '0.5') {
  return {
    id: 'recipe-1',
    productId: 'product-1',
    portionYield: 1,
    totalCost: new Decimal('31'),
    product: { id: 'product-1', name: 'Hazelnut treat', venueId: VENUE_ID },
    lines: [
      {
        id: 'line-1',
        rawMaterialId: 'rm-protein',
        displayOrder: 0,
        quantity: new Decimal(quantity),
        unit: lineUnit,
        costPerServing: new Decimal('31'),
        rawMaterial: rawMaterial(rawUnit, rawCost),
      },
    ],
  }
}

describe('updateRawMaterial — locked recipe-cost graph', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (callback: any) => callback(prisma))
    ;(lockRecipeCostGraphsForRawMaterialUpdateV1 as jest.Mock).mockImplementation(async (_tx, _venue, recipeIds) => recipeIds)
    ;(prisma.recipeLine.update as jest.Mock).mockResolvedValue({})
    ;(prisma.recipe.update as jest.Mock).mockResolvedValue({})
  })

  it('recomputes aggregate and line costs from the post-lock cost snapshot', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.5'))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.8'))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([recipeUsing(Unit.GRAM, Unit.GRAM, '62', '0.8')])

    await updateRawMaterial(VENUE_ID, 'rm-protein', { costPerUnit: 0.8 } as any, 'staff-1')

    // WHY: Presence of a cost input enters the protocol before equality,
    // preventing an outer stale read from skipping recompute.
    expect(acquireRecipeCostGraphVenueLockV1).toHaveBeenCalledWith(prisma, VENUE_ID)
    expect(lockRecipeCostGraphsForRawMaterialUpdateV1).toHaveBeenCalledWith(prisma, VENUE_ID, ['recipe-1'], 'rm-protein')
    expect((acquireRecipeCostGraphVenueLockV1 as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (prisma.rawMaterial.findFirst as jest.Mock).mock.invocationCallOrder[0],
    )
    const lineUpdate = (prisma.recipeLine.update as jest.Mock).mock.calls[0][0]
    expect(new Decimal(lineUpdate.data.costPerServing).toFixed(4)).toBe('49.6000')
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'RECIPES_RECOMPUTED',
        data: expect.objectContaining({ trigger: 'raw_material_cost_or_unit_change', oldCost: 0.5, newCost: 0.8 }),
      }),
    )
  })

  it('[repetirNoDuplica:updateRawMaterial] un 40P01 al corregir lo que hay: la bitácora es sólo del intento que quedó (hz:bda06625:D1)', async () => {
    // El primero ya recalculó la receta y choca; en el segundo, otra persona ya dejó ese mismo costo: no hay nada que recalcular.
    ;(prisma.rawMaterial.findFirst as jest.Mock)
      .mockResolvedValueOnce(rawMaterial(Unit.GRAM, '0.5'))
      .mockResolvedValueOnce(rawMaterial(Unit.GRAM, '0.8'))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.8'))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([recipeUsing(Unit.GRAM, Unit.GRAM, '62', '0.8')])
    ;(corregirLoQueHayEnTx as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('deadlock detected'), { code: '40P01' }))

    const guardado = await updateRawMaterial(VENUE_ID, 'rm-protein', { costPerUnit: 0.8 } as any, 'staff-1')

    expect(prisma.$transaction).toHaveBeenCalledTimes(2)
    expect(prisma.recipe.update).toHaveBeenCalledTimes(1) // el que chocó sí había recalculado
    expect(guardado).not.toHaveProperty('stockCostCorrection')
    expect((logAction as jest.Mock).mock.calls.map(([a]) => [a.action, a.data.costChanged])).toEqual([['RAW_MATERIAL_UPDATED', false]])
  })

  it('locks and then skips derived writes when a supplied cost equals the live value', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.5'))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.5'))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([recipeUsing(Unit.GRAM, Unit.GRAM)])

    await updateRawMaterial(VENUE_ID, 'rm-protein', { costPerUnit: 0.5 } as any, 'staff-1')

    expect(acquireRecipeCostGraphVenueLockV1).toHaveBeenCalled()
    expect(prisma.recipeLine.update).not.toHaveBeenCalled()
    expect(prisma.recipe.update).not.toHaveBeenCalled()
  })

  // hz:fadcb147:D40 (founder, 5-dic: «a»): la unidad se elige al crear y ya no se cambia, aunque el insumo no tenga
  // existencia ni historial. Antes g → kg recalculaba las recetas y dejaba 5 kg leídos como 5 g.
  it.each([Unit.KILOGRAM, Unit.LITER])('cambiar la unidad de GRAM a %s da 409 UNIDAD_FIJA y no escribe nada', async nueva => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM))

    await expect(updateRawMaterial(VENUE_ID, 'rm-protein', { unit: nueva } as any, 'staff-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'UNIDAD_FIJA',
      message: MENSAJE_UNIDAD_FIJA,
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
    expect(prisma.recipeLine.update).not.toHaveBeenCalled()
    expect(prisma.recipe.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('cambiar la unidad junto con el costo también da 409 y no recalcula', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([recipeUsing(Unit.GRAM, Unit.GRAM)])

    await expect(
      updateRawMaterial(VENUE_ID, 'rm-protein', { unit: Unit.KILOGRAM, costPerUnit: 0.8 } as any, 'staff-1'),
    ).rejects.toMatchObject({ statusCode: 409, code: 'UNIDAD_FIJA' })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
    expect(prisma.recipeLine.update).not.toHaveBeenCalled()
  })

  it('la MISMA unidad (el editor la manda en cada guardado) pasa sin escribirla ni tomar el candado del grafo', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue({ ...rawMaterial(Unit.GRAM), name: 'Proteina V2' })

    await updateRawMaterial(VENUE_ID, 'rm-protein', { unit: Unit.GRAM, name: 'Proteina V2' } as any, 'staff-1')

    const { data } = (prisma.rawMaterial.update as jest.Mock).mock.calls[0][0]
    expect(data).toEqual({ name: 'Proteina V2' })
    expect(acquireRecipeCostGraphVenueLockV1).not.toHaveBeenCalled()
  })

  // Codex D1 código r2 #7: editar el costo a mano también mueve su espejo (el promedio); si no, el panel enseña
  // «Costo promedio» viejo y el costo automático del producto (cantidad × promedio) sale del número viejo.
  it('editar el costo pone el promedio en el mismo número', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.005'))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.00549'))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([])

    await updateRawMaterial(VENUE_ID, 'rm-protein', { costPerUnit: 0.00549 } as any, 'staff-1')

    const { data } = (prisma.rawMaterial.update as jest.Mock).mock.calls[0][0]
    expect(data).toEqual(expect.objectContaining({ costPerUnit: 0.00549, avgCostPerUnit: 0.00549 }))
  })

  // Codex D1 código r3 #6: guardar con el MISMO costo (un panel abierto antes de que entrara una compra manda el que traía al
  // abrirse) no regresa el promedio a ese número. Igual con más decimales de los que se guardan: 0.123456789 se guarda 0.12345679.
  it.each([
    ['0.5', 0.5],
    ['0.12345679', 0.123456789],
  ])('guardar con el costo que ya tiene (%s) no toca el promedio', async (guardado, enviado) => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue({
      ...rawMaterial(Unit.GRAM, guardado),
      avgCostPerUnit: new Decimal('0.7'),
    })
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, guardado))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([])

    await updateRawMaterial(VENUE_ID, 'rm-protein', { costPerUnit: enviado, name: 'Proteína' } as any, 'staff-1')

    const { data } = (prisma.rawMaterial.update as jest.Mock).mock.calls[0][0]
    expect(data).not.toHaveProperty('avgCostPerUnit')
    expect(data.name).toBe('Proteína')
  })

  it('does not take the graph lock for a name-only edit', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM))

    await updateRawMaterial(VENUE_ID, 'rm-protein', { name: 'Proteina V2' } as any, 'staff-1')

    expect(acquireRecipeCostGraphVenueLockV1).not.toHaveBeenCalled()
    expect(prisma.recipe.findMany).not.toHaveBeenCalled()
  })

  // hz:cea3b289:D1 (25-nov): al recalcular costos, una receta con un ingrediente de otra sucursal se explica en español.
  it('una receta con un ingrediente de otra sucursal detiene el cambio con el aviso en español y el mismo código', async () => {
    const ajena = recipeUsing(Unit.GRAM, Unit.GRAM, '62', '0.8')
    ajena.lines[0].rawMaterial = { ...ajena.lines[0].rawMaterial, venueId: 'otro-negocio' }
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.5'))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue(rawMaterial(Unit.GRAM, '0.8'))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([ajena])

    await expect(updateRawMaterial(VENUE_ID, 'rm-protein', { costPerUnit: 0.8 } as any, 'staff-1')).rejects.toMatchObject({
      statusCode: 422,
      code: 'RECIPE_COST_INPUT_INVALID',
      message: 'No se pudo recalcular el costo: una receta que usa este insumo tiene un ingrediente de otra sucursal. Revisa esa receta.',
    })
    expect(prisma.recipeLine.update).not.toHaveBeenCalled()
  })
})
