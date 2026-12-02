/**
 * hz:ddfcd1d0:D17 — la vista previa «impacto de un cambio de costo» con rinde > 1.
 *
 * Recipe.totalCost ya se guarda POR PORCIÓN (calculateRecipeCostV1.costPerPortion), pero las
 * cantidades de RecipeLine son de la TANDA completa. La vista previa sumaba «cantidad de la tanda ×
 * cambio de costo» al costo por porción, así que con rinde N el impacto, el costo nuevo estimado y el
 * % de costo de alimentos salían inflados. El impacto también debe ser por porción.
 */

import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { previewCostChange } from '@/services/dashboard/costRecalculationTrigger.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findUnique: jest.fn() },
    recipe: { findMany: jest.fn() },
  },
}))

function mockRawMaterial(costPerUnit: string, unit: Unit = Unit.KILOGRAM): void {
  ;(prisma.rawMaterial.findUnique as jest.Mock).mockResolvedValue({
    id: 'rm-1',
    name: 'Harina',
    unit,
    costPerUnit: new Decimal(costPerUnit),
  })
}

function recipe(params: { portionYield: number; totalCost: string; price: string; lines: Array<{ quantity: string; unit: Unit }> }) {
  return {
    id: 'rec-1',
    portionYield: params.portionYield,
    totalCost: new Decimal(params.totalCost),
    product: { id: 'prod-1', name: 'Galleta', price: new Decimal(params.price) },
    lines: params.lines.map(line => ({ quantity: new Decimal(line.quantity), unit: line.unit })),
  }
}

describe('previewCostChange — impacto por porción (D17)', () => {
  beforeEach(() => {
    jest.resetAllMocks()
  })

  it('con rinde 10 el impacto, el costo nuevo y el % salen por porción, no por tanda', async () => {
    // Tanda: 2 kg de harina a $20/kg = $40 → 10 galletas → $4.00 por galleta (lo que guarda totalCost).
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({ portionYield: 10, totalCost: '4', price: '20', lines: [{ quantity: '2', unit: Unit.KILOGRAM }] }),
    ])

    // La harina sube a $30/kg: la tanda cuesta $60 → $6.00 por galleta.
    const result = await previewCostChange('rm-1', 30)
    const [row] = result.affectedRecipes

    expect(row.currentRecipeCost).toBeCloseTo(4, 6)
    expect(row.costImpact).toBeCloseTo(2, 6) // no $20 (2 kg × $10 de la tanda entera)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(6, 6) // no $24
    expect(row.currentFoodCostPercentage).toBeCloseTo(20, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6) // no 120 %
    expect(row.recommendation).toBe('OK') // con el error decía INCREASE_PRICE
  })

  it('con rinde 1 no cambia nada (la tanda es la porción)', async () => {
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({ portionYield: 1, totalCost: '4', price: '20', lines: [{ quantity: '0.2', unit: Unit.KILOGRAM }] }),
    ])

    const result = await previewCostChange('rm-1', 30)
    const [row] = result.affectedRecipes

    expect(row.costImpact).toBeCloseTo(2, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(6, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6)
  })

  it('convierte la unidad del renglón antes de repartir por porción', async () => {
    // 2000 g en la receta de un insumo guardado en kg, rinde 4: impacto = 2 kg × $10 / 4 = $5.
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({ portionYield: 4, totalCost: '10', price: '50', lines: [{ quantity: '2000', unit: Unit.GRAM }] }),
    ])

    const result = await previewCostChange('rm-1', 30)
    const [row] = result.affectedRecipes

    expect(row.costImpact).toBeCloseTo(5, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(15, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6)
  })
})
