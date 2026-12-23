/**
 * D14 (hz:ddfcd1d0:D14) — con la venta por receta restando aunque falte insumo, un insumo puede quedar en negativo.
 * Las porciones que se pueden hacer con él son 0, nunca «−3 porciones»: lo que lee el POS, la TPV y el panel.
 * La existencia del insumo (`available`) sí se reporta tal cual, negativa: es la señal de descuadre.
 */
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import prisma from '@/utils/prismaClient'
import { computeInventoryAvailability } from '@/services/dashboard/product.dashboard.service'
import { getProductInventoryStatus } from '@/services/dashboard/productInventoryIntegration.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { product: { findUnique: jest.fn() } },
}))

const lineaReceta = (stock: number, porPorcion: number) => ({
  quantity: new Decimal(porPorcion),
  unit: Unit.GRAM,
  isOptional: false,
  rawMaterial: { id: 'rm-carne', name: 'Carne', currentStock: new Decimal(stock), reorderPoint: new Decimal(0), unit: Unit.GRAM },
})

describe('porciones con un insumo en negativo', () => {
  it('computeInventoryAvailability (lista de productos del POS/TPV): 0 porciones, no negativas', () => {
    const r = computeInventoryAvailability({
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: { lines: [lineaReceta(-300, 150)] },
    })

    expect(r.availableQuantity).toBe(0)
    expect(r.availableQuantityExact).toBe(0)
    expect(r.limitingIngredient?.maxPortions).toBe(0)
    // La existencia real se sigue diciendo tal cual.
    expect(r.limitingIngredient?.available).toBe(-300)
    expect(r.insufficientIngredients?.map(i => i.rawMaterialId)).toEqual(['rm-carne'])
  })

  it('getProductInventoryStatus (validación previa al cobro): maxPortions 0 y no disponible', async () => {
    const producto = {
      id: 'product-1',
      trackInventory: true,
      inventoryMethod: 'RECIPE',
      recipe: { id: 'recipe-1', totalCost: new Decimal(10), lines: [lineaReceta(-300, 150)] },
    }
    ;(prisma.product.findUnique as jest.Mock).mockResolvedValue(producto)

    const r: any = await getProductInventoryStatus('venue-1', 'product-1')

    expect(r.maxPortions).toBe(0)
    expect(r.available).toBe(false)
    expect(r.limitingIngredient.maxPortions).toBe(0)
    expect(r.limitingIngredient.available).toBe(-300)
    expect(r.insufficientIngredients).toHaveLength(1)
  })
})
