/**
 * hz:b269897f:D10 — el 0 es un dato, no «sin dato». Tres lugares menores que lo cambiaban por el valor de fábrica:
 * la confiabilidad del proveedor (0 → 0.5), el umbral de varianza de recetas (0 → 10) y el costo de una entrada (0 → sin costo).
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { getSupplierRecommendations } from '../../../../src/services/dashboard/supplier.service'
import { getRecipeCostVariances } from '../../../../src/services/dashboard/recipeRecalculation.service'
import { adjustInventoryStock } from '../../../../src/services/dashboard/productInventory.service'

const VENUE = 'venue-1'

describe('el 0 es un dato (D10)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
  })

  const proveedor = (id: string, confiabilidad: number | null) => ({
    id,
    name: id,
    contactName: null,
    email: null,
    phone: null,
    leadTimeDays: 2,
    reliabilityScore: confiabilidad === null ? null : new Decimal(confiabilidad),
    pricing: [{ pricePerUnit: new Decimal(10), minimumQuantity: new Decimal(1), bulkDiscount: null, unit: 'KILOGRAM' }],
  })

  it('un proveedor con confiabilidad 0 se califica con 0, no con 0.5', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: 'rm-1', venueId: VENUE } as any)
    prismaMock.supplier.findMany.mockResolvedValue([proveedor('cero', 0), proveedor('bueno', 0.9)] as any)

    const r: any[] = await getSupplierRecommendations(VENUE, 'rm-1')

    const cero = r.find(x => x.supplier.id === 'cero')
    expect(cero.supplier.reliabilityScore).toBe(0)
    expect(cero.analysis.scores.reliabilityScore).toBe(0)
    expect(r.find(x => x.supplier.id === 'bueno').analysis.scores.reliabilityScore).toBe(90)
  })

  const receta = (nombre: string, costo: number, precio: number) => ({
    id: `r-${nombre}`,
    totalCost: new Decimal(costo),
    product: { id: `p-${nombre}`, name: nombre, price: new Decimal(precio), category: { name: 'Bebidas' } },
  })

  it('con umbral 0 salen todas las recetas; sin umbral aplica el 10', async () => {
    // Regalado: margen 100 % ⇒ |100 − 100| = 0, fuera con el umbral de fábrica (10) y dentro con 0.
    prismaMock.recipe.findMany.mockResolvedValue([receta('Regalado', 0, 100), receta('Normal', 30, 100)] as any)

    expect((await getRecipeCostVariances(VENUE, { minVariancePercentage: 0 })).variances.map((v: any) => v.productName)).toEqual(['Normal', 'Regalado'])
    expect((await getRecipeCostVariances(VENUE)).variances.map((v: any) => v.productName)).toEqual(['Normal'])
    expect((await getRecipeCostVariances(VENUE, { minVariancePercentage: NaN })).variances.map((v: any) => v.productName)).toEqual(['Normal'])
  })

  it('una entrada con costo 0 guarda $0 en el movimiento y no pisa el costo del producto', async () => {
    prismaMock.product.findFirst.mockResolvedValue({
      id: 'p-1',
      venueId: VENUE,
      name: 'Muestra',
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { id: 'inv-1', productId: 'p-1', currentStock: new Decimal(1), minimumStock: new Decimal(0), reservedStock: new Decimal(0) },
    } as any)
    prismaMock.inventory.update.mockResolvedValue({ id: 'inv-1', currentStock: new Decimal(6), minimumStock: new Decimal(0), reservedStock: new Decimal(0) } as any)
    prismaMock.inventoryMovement.create.mockResolvedValue({} as any)

    await adjustInventoryStock(VENUE, 'p-1', { type: 'PURCHASE', quantity: 5, unitCost: 0 } as any, 'staff-1')

    expect(prismaMock.inventoryMovement.create.mock.calls[0][0].data.unitCost).toEqual(new Decimal(0))
    expect(prismaMock.product.update).not.toHaveBeenCalled()
  })
})
