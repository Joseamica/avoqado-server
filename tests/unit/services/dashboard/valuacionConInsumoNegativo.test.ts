/**
 * D14 (hz:ddfcd1d0:D14), Codex r1 #9: desde que la venta por receta puede dejar un insumo en negativo, la valuación del inventario
 * no puede restar esa deuda del valor de los demás insumos. Lo que vale el inventario es lo que hay en los lotes activos:
 * con el invariante max(saldo, 0) == Σ lotes ACTIVE, un insumo en negativo vale $0, no −$20.
 */
import { Decimal } from '@prisma/client/runtime/library'

import prisma from '@/utils/prismaClient'
import { getInventoryValuation } from '@/services/dashboard/report.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findMany: jest.fn() } },
}))

const insumo = (id: string, category: string, stock: number, costo: number) => ({
  id,
  name: id,
  sku: id,
  category,
  currentStock: new Decimal(stock),
  unit: 'KILOGRAM',
  costPerUnit: new Decimal(costo),
  avgCostPerUnit: new Decimal(costo),
})

describe('getInventoryValuation con un insumo en negativo', () => {
  it('el insumo en −2 vale $0 y no le resta valor a la carne ni al total', async () => {
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([insumo('queso', 'DAIRY', -2, 10), insumo('carne', 'MEAT', 5, 2)])

    const r: any = await getInventoryValuation('venue-1')

    expect(r.summary.totalCurrentValue).toBe(10)
    expect(r.summary.totalAvgValue).toBe(10)
    const queso = r.materials.find((m: any) => m.rawMaterialId === 'queso')
    expect(queso.currentValue).toBe(0)
    expect(queso.avgValue).toBe(0)
    // La existencia se sigue mostrando tal cual: el negativo es la señal de descuadre.
    expect(queso.currentStock).toBe(-2)
  })
})
