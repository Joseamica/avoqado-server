/**
 * hz:ddfcd1d0:D17 — la vista previa «impacto de un cambio de costo» con rinde > 1.
 *
 * Antes sumaba «cantidad de la TANDA × cambio de costo» al Recipe.totalCost GUARDADO. Ese valor es por
 * porción cuando lo escribe recipe.service, pero puede venir por tanda (semilla, recálculo viejo) o
 * viejo (un traslado cambia el costo del insumo sin recalcular). Con rinde N el impacto, el costo nuevo
 * y el % de costo de alimentos salían N veces más altos. Ahora los dos números (hoy y propuesto) salen del
 * calculador canónico, por porción, sin depender del valor guardado (Codex r1: 3 casos).
 */

import { Prisma, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { previewCostChange } from '@/services/dashboard/costRecalculationTrigger.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findUnique: jest.fn() },
    recipe: { findMany: jest.fn() },
    $transaction: jest.fn(),
  },
}))

const HARINA = 'rm-harina'
const AZUCAR = 'rm-azucar'

function mockRawMaterial(costPerUnit: string, unit: Unit = Unit.KILOGRAM): void {
  ;(prisma.rawMaterial.findUnique as jest.Mock).mockResolvedValue({
    id: HARINA,
    name: 'Harina',
    unit,
    costPerUnit: new Decimal(costPerUnit),
  })
}

type LineSpec = { rawMaterialId: string; quantity: string; unit: Unit; rmUnit?: Unit; rmCost: string }

function recipe(params: { portionYield: number; totalCost: string; price: string; lines: LineSpec[] }) {
  return {
    id: 'rec-1',
    portionYield: params.portionYield,
    totalCost: new Decimal(params.totalCost),
    product: { id: 'prod-1', name: 'Galleta', price: new Decimal(params.price) },
    lines: params.lines.map((line, i) => ({
      id: `line-${i}`,
      rawMaterialId: line.rawMaterialId,
      quantity: new Decimal(line.quantity),
      unit: line.unit,
      rawMaterial: { unit: line.rmUnit ?? Unit.KILOGRAM, costPerUnit: new Decimal(line.rmCost) },
    })),
  }
}

async function previewOne(proposed: number) {
  const result = await previewCostChange(HARINA, proposed)
  expect(result.affectedRecipes).toHaveLength(1)
  return result.affectedRecipes[0]
}

describe('previewCostChange — por porción y con el calculador canónico (D17)', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: (tx: typeof prisma) => unknown) => cb(prisma))
  })

  // ── Lo nuevo ──────────────────────────────────────────────────────────────

  it('con rinde 10 el impacto, el costo nuevo y el % salen por porción, no por tanda', async () => {
    // Tanda: 2 kg de harina a $20/kg = $40 → 10 galletas → $4.00 por galleta.
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 10,
        totalCost: '4',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '20' }],
      }),
    ])

    // La harina sube a $30/kg: la tanda cuesta $60 → $6.00 por galleta.
    const row = await previewOne(30)

    expect(row.currentRecipeCost).toBeCloseTo(4, 6)
    expect(row.costImpact).toBeCloseTo(2, 6) // no $20
    expect(row.estimatedNewRecipeCost).toBeCloseTo(6, 6) // no $24
    expect(row.currentFoodCostPercentage).toBeCloseTo(20, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6) // no 120 %
    expect(row.recommendation).toBe('OK') // con el error decía INCREASE_PRICE
  })

  it('no se fía de un costo guardado por TANDA (semilla o recálculo viejo)', async () => {
    // Codex r1 #1: totalCost guardado = $40 (la tanda), pero la porción cuesta $4.
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 10,
        totalCost: '40',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '20' }],
      }),
    ])

    const row = await previewOne(30)

    expect(row.currentRecipeCost).toBeCloseTo(4, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(6, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6)
  })

  it('no se fía de un costo guardado VIEJO (un traslado cambió el insumo sin recalcular)', async () => {
    // Codex r1 #2: el insumo ya vale $30/kg, la receta sigue guardada con $4; se previsualiza $40/kg.
    mockRawMaterial('30')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 10,
        totalCost: '4',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '30' }],
      }),
    ])

    const row = await previewOne(40)

    expect(row.currentRecipeCost).toBeCloseTo(6, 6)
    expect(row.costImpact).toBeCloseTo(2, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(8, 6) // no $6
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(40, 6) // no 30 %
  })

  it('usa la cantidad GUARDADA en los dos lados, igual que el recálculo al guardar', async () => {
    // Codex r1 #3: guardado 0.002 kg, rinde 2, $4,000/kg → $4 por porción (el totalCost decía $3).
    mockRawMaterial('4000')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 2,
        totalCost: '3',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '0.002', unit: Unit.KILOGRAM, rmCost: '4000' }],
      }),
    ])

    const row = await previewOne(6000)

    expect(row.currentRecipeCost).toBeCloseTo(4, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(6, 6)
  })

  it('suma los demás ingredientes a su costo de hoy y sólo cambia el insumo previsualizado', async () => {
    // Rinde 4: 2 kg harina a $20 ($40) + 1 kg azúcar a $8 ($8) = $48 → $12 por porción.
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 4,
        totalCost: '12',
        price: '60',
        lines: [
          { rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '20' },
          { rawMaterialId: AZUCAR, quantity: '1', unit: Unit.KILOGRAM, rmCost: '8' },
        ],
      }),
    ])

    const row = await previewOne(30) // harina $60 + azúcar $8 = $68 → $17

    expect(row.currentRecipeCost).toBeCloseTo(12, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(17, 6)
    expect(row.costImpact).toBeCloseTo(5, 6)
  })

  it('convierte la unidad del renglón (2000 g de un insumo en kg, rinde 4)', async () => {
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 4,
        totalCost: '10',
        price: '50',
        lines: [{ rawMaterialId: HARINA, quantity: '2000', unit: Unit.GRAM, rmCost: '20' }],
      }),
    ])

    const row = await previewOne(30)

    expect(row.currentRecipeCost).toBeCloseTo(10, 6)
    expect(row.costImpact).toBeCloseTo(5, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(15, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6)
  })

  it('una receta que el calculador no puede costear no tumba la vista previa (usa lo guardado + su parte)', async () => {
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 0,
        totalCost: '4',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '20' }],
      }),
    ])

    const row = await previewOne(30)

    expect(row.currentRecipeCost).toBeCloseTo(4, 6)
    expect(row.costImpact).toBeCloseTo(20, 6) // rinde inválido: se lee como 1, sin dividir entre 0
  })

  it('un renglón viejo en 0 no manda la receta al costo guardado (Codex r2 #1)', async () => {
    // Guardado viejo $4; el insumo ya vale $30/kg; azúcar con cantidad 0 (cuesta $0). Se previsualiza $40/kg.
    mockRawMaterial('30')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 10,
        totalCost: '4',
        price: '20',
        lines: [
          { rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '30' },
          { rawMaterialId: AZUCAR, quantity: '0', unit: Unit.KILOGRAM, rmCost: '8' },
        ],
      }),
    ])

    const row = await previewOne(40)

    expect(row.currentRecipeCost).toBeCloseTo(6, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(8, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(40, 6)
    expect(row.recommendation).toBe('REVIEW_PRICE')
  })

  it('lee el insumo y las recetas en UNA sola foto de la base (Codex r2 #2 y r3)', async () => {
    // Dos lecturas sueltas dejaban colarse un traslado o un cambio de unidad entre ellas: signo invertido
    // o precio viejo con unidad nueva (−$3,995). Las dos van dentro de la misma transacción REPEATABLE READ.
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 10,
        totalCost: '4',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '20' }],
      }),
    ])
    const seen: string[] = []
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: (tx: unknown) => unknown, options: unknown) => {
      seen.push(JSON.stringify(options))
      const tx = {
        rawMaterial: {
          findUnique: (...args: unknown[]) => (seen.push('tx.rawMaterial'), (prisma.rawMaterial.findUnique as jest.Mock)(...args)),
        },
        recipe: { findMany: (...args: unknown[]) => (seen.push('tx.recipe'), (prisma.recipe.findMany as jest.Mock)(...args)) },
      }
      return cb(tx)
    })

    const row = await previewOne(25)

    expect(seen).toEqual([
      JSON.stringify({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }),
      'tx.rawMaterial',
      'tx.recipe',
    ])
    expect(row.costImpact).toBeCloseTo(1, 6)
  })

  it('redondea la propuesta a los 8 decimales que se guardan (Codex r2 #3; hz:ca369b5a:D1)', async () => {
    // 50 g por porción, $0.0001/mg; proponer $0.000100004/mg se guardaría como $0.00010000: sin aumento.
    mockRawMaterial('0.0001', Unit.MILLIGRAM)
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 1,
        totalCost: '5',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '50', unit: Unit.GRAM, rmUnit: Unit.MILLIGRAM, rmCost: '0.0001' }],
      }),
    ])

    const result = await previewCostChange(HARINA, 0.000100004)
    const [row] = result.affectedRecipes

    expect(result.rawMaterial.proposedNewCost).toBe(0.0001)
    expect(result.rawMaterial.costChange).toBe(0)
    expect(row.costImpact).toBeCloseTo(0, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(5, 6)
    expect(row.recommendation).toBe('OK')
  })

  // ── Lo que no debe cambiar ────────────────────────────────────────────────

  it('con rinde 1 da lo mismo que antes', async () => {
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 1,
        totalCost: '4',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '0.2', unit: Unit.KILOGRAM, rmCost: '20' }],
      }),
    ])

    const row = await previewOne(30)

    expect(row.costImpact).toBeCloseTo(2, 6)
    expect(row.estimatedNewRecipeCost).toBeCloseTo(6, 6)
    expect(row.estimatedNewFoodCostPercentage).toBeCloseTo(30, 6)
  })

  it('conserva la forma de la respuesta y el resumen', async () => {
    mockRawMaterial('20')
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([
      recipe({
        portionYield: 10,
        totalCost: '4',
        price: '20',
        lines: [{ rawMaterialId: HARINA, quantity: '2', unit: Unit.KILOGRAM, rmCost: '20' }],
      }),
    ])

    const result = await previewCostChange(HARINA, 30)

    expect(result.rawMaterial).toEqual({
      id: HARINA,
      name: 'Harina',
      unit: Unit.KILOGRAM,
      currentCost: 20,
      proposedNewCost: 30,
      costChange: 10,
      percentageChange: 50,
    })
    expect(Object.keys(result.affectedRecipes[0]).sort()).toEqual(
      [
        'costImpact',
        'currentFoodCostPercentage',
        'currentPrice',
        'currentRecipeCost',
        'estimatedNewFoodCostPercentage',
        'estimatedNewRecipeCost',
        'productId',
        'productName',
        'recommendation',
      ].sort(),
    )
    expect(result.summary).toEqual({ totalRecipes: 1, needPriceIncrease: 0, needPriceReview: 0, ok: 1 })
  })

  it('insumo inexistente sigue lanzando el mismo error', async () => {
    ;(prisma.rawMaterial.findUnique as jest.Mock).mockResolvedValue(null)
    await expect(previewCostChange('nope', 10)).rejects.toThrow('Raw material not found')
  })
})
