/**
 * D14 (hz:ddfcd1d0:D14) — los TRES descuentos de venta de insumo (línea de receta, sustitución y extra ADDITION) restan
 * aunque no haya insumo suficiente; el insumo queda en negativo. Founder, 2-dic: «Sí, que reste».
 *
 * También cubre lo que el negativo rompía alrededor:
 *   - un ajuste POSITIVO (reponer, devolución por reembolso) sobre un saldo negativo se rechazaba con «No alcanza el
 *     inventario» aunque no quitaba nada;
 *   - la alerta de un insumo en negativo salía como «stock bajo» en vez de «agotado».
 */
import { Unit, RawMaterialMovementType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import prisma from '@/utils/prismaClient'
import {
  adjustStock,
  checkAndCreateLowStockAlert,
  deductStockForModifiers,
  deductStockForRecipe,
} from '@/services/dashboard/rawMaterial.service'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'

jest.mock('@/services/dashboard/fifoBatch.service', () => {
  const actual = jest.requireActual('@/services/dashboard/fifoBatch.service')
  // Sólo se aísla la creación de lotes (la prueba de adjustStock); el descuento FIFO es el REAL.
  return { ...actual, createStockBatch: jest.fn(), crearLoteEnTx: jest.fn() }
})

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    recipe: { findUnique: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), update: jest.fn() },
    stockBatch: { update: jest.fn() },
    rawMaterialMovement: { create: jest.fn() },
    activityLog: { create: jest.fn() },
    lowStockAlert: { findFirst: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  },
}))

jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const mocked = prisma as any
const VENUE = 'venue-1'
const PRODUCT = 'product-1'
const ORDER = 'order-1'

const insumo = (id: string, name: string, stock: number, extra: Record<string, unknown> = {}) => ({
  id,
  venueId: VENUE,
  name,
  unit: Unit.GRAM,
  currentStock: new Decimal(stock),
  reorderPoint: new Decimal(0),
  costPerUnit: new Decimal('0.5'),
  notifyOnLowStock: false,
  perishable: false,
  shelfLifeDays: null,
  lastCountAt: null,
  ...extra,
})

const linea = (rawMaterialId: string, name: string, qty: number, extra: Record<string, unknown> = {}) => ({
  id: `line-${rawMaterialId}`,
  rawMaterialId,
  quantity: new Decimal(qty),
  unit: Unit.GRAM,
  isOptional: false,
  isVariable: false,
  linkedModifierGroupId: null,
  linkedModifierGroup: null,
  rawMaterial: insumo(rawMaterialId, name, 0),
  ...extra,
})

const movimientos = () => mocked.rawMaterialMovement.create.mock.calls.map(([{ data }]: any) => data)
const saldosEscritos = () =>
  mocked.rawMaterial.update.mock.calls.map(([a]: any) => [a.where.id, new Decimal(a.data.currentStock).toNumber()])

beforeEach(() => {
  jest.clearAllMocks()
  mocked.$transaction.mockImplementation(async (cb: any) => cb(mocked))
  // Ningún lote activo: el insumo está en cero en el sistema.
  mocked.$queryRaw.mockResolvedValue([])
  mocked.rawMaterial.update.mockResolvedValue({})
  mocked.rawMaterialMovement.create.mockImplementation(({ data }: any) => Promise.resolve({ ...data, batch: null }))
  mocked.lowStockAlert.findFirst.mockResolvedValue(null)
  mocked.lowStockAlert.create.mockResolvedValue({})
})

describe('deductStockForRecipe — la venta resta aunque falte insumo', () => {
  it('línea de receta con el insumo en 0 y sin lotes: resta y el insumo queda en negativo', async () => {
    mocked.recipe.findUnique.mockResolvedValue({ product: { id: PRODUCT, name: 'Hamburguesa' }, lines: [linea('rm-carne', 'Carne', 150)] })
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-carne', 'Carne', 0))
    mocked.rawMaterial.findUnique.mockResolvedValue(insumo('rm-carne', 'Carne', -300))

    await deductStockForRecipe(VENUE, PRODUCT, 2, ORDER, 'staff-1', undefined, 'line-1')

    expect(movimientos()).toHaveLength(1)
    expect(movimientos()[0]).toMatchObject({ rawMaterialId: 'rm-carne', batchId: null, postingLineId: 'line-1', reference: ORDER })
    expect(new Decimal(movimientos()[0].quantity).toNumber()).toBe(-300)
    expect(saldosEscritos()).toEqual([['rm-carne', -300]])
  })

  it('sustitución (SUBSTITUTION) sin lotes: resta el insumo sustituto en negativo', async () => {
    mocked.recipe.findUnique.mockResolvedValue({
      product: { id: PRODUCT, name: 'Latte' },
      lines: [linea('rm-leche', 'Leche entera', 200, { isVariable: true, linkedModifierGroupId: 'grupo-leches' })],
    })
    mocked.rawMaterial.findUniqueOrThrow.mockResolvedValue(insumo('rm-almendra', 'Leche de almendra', 0))
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-almendra', 'Leche de almendra', 50))
    mocked.rawMaterial.findUnique.mockResolvedValue(insumo('rm-almendra', 'Leche de almendra', -150))

    const extras = [
      {
        quantity: 1,
        modifier: {
          id: 'mod-almendra',
          name: 'Leche de almendra',
          groupId: 'grupo-leches',
          rawMaterialId: 'rm-almendra',
          quantityPerUnit: new Decimal(200),
          unit: Unit.GRAM,
          inventoryMode: 'SUBSTITUTION' as any,
        },
      },
    ]
    await deductStockForRecipe(VENUE, PRODUCT, 1, ORDER, 'staff-1', extras)

    expect(movimientos()).toHaveLength(1)
    expect(movimientos()[0]).toMatchObject({ rawMaterialId: 'rm-almendra', batchId: null })
    expect(saldosEscritos()).toEqual([['rm-almendra', -150]])
  })
})

describe('deductStockForModifiers — el extra ADDITION resta aunque falte insumo', () => {
  it('extra sin lotes: resta y el insumo queda en negativo', async () => {
    mocked.rawMaterial.findUniqueOrThrow.mockResolvedValue(insumo('rm-tocino', 'Tocino', 0))
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-tocino', 'Tocino', 0))
    mocked.rawMaterial.findUnique.mockResolvedValue(insumo('rm-tocino', 'Tocino', -60))

    await deductStockForModifiers(
      VENUE,
      2,
      [
        {
          quantity: 1,
          modifier: {
            id: 'mod-tocino',
            name: 'Extra tocino',
            groupId: 'grupo-extras',
            rawMaterialId: 'rm-tocino',
            quantityPerUnit: new Decimal(30),
            unit: Unit.GRAM,
            inventoryMode: 'ADDITION' as any,
          },
        },
      ],
      ORDER,
      'staff-1',
      'line-1',
    )

    expect(movimientos()).toHaveLength(1)
    expect(movimientos()[0]).toMatchObject({ rawMaterialId: 'rm-tocino', batchId: null, postingLineId: 'line-1' })
    expect(saldosEscritos()).toEqual([['rm-tocino', -60]])
  })
})

// Codex D14 r2 #2: un extra o una sustitución de 0.4 g sobre un insumo que se lleva en kg son 0.0004 kg, que la columna
// Decimal(12,3) guarda como 0.000: el movimiento salía en cero y la línea quedaba «aplicada» sin restar nada. La receta base
// ya pasaba por `paraElAlmacen` (mínimo 0.001); los extras y las sustituciones, no.
describe('extras y sustituciones diminutos: nunca restan cero', () => {
  const kg = { unit: Unit.KILOGRAM }

  it('🔴 extra de 0.4 g sobre un insumo en kg resta 0.001 kg, no 0', async () => {
    mocked.rawMaterial.findUniqueOrThrow.mockResolvedValue(insumo('rm-sal', 'Sal', 0, kg))
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-sal', 'Sal', 0, kg))
    mocked.rawMaterial.findUnique.mockResolvedValue(insumo('rm-sal', 'Sal', -0.001, kg))

    await deductStockForModifiers(
      VENUE,
      1,
      [
        {
          quantity: 1,
          modifier: {
            id: 'mod-sal',
            name: 'Extra sal',
            groupId: 'grupo-extras',
            rawMaterialId: 'rm-sal',
            quantityPerUnit: new Decimal('0.4'),
            unit: Unit.GRAM,
            inventoryMode: 'ADDITION' as any,
          },
        },
      ],
      ORDER,
      'staff-1',
      'line-1',
    )

    expect(movimientos()).toHaveLength(1)
    expect(new Decimal(movimientos()[0].quantity).toNumber()).toBe(-0.001)
    expect(saldosEscritos()).toEqual([['rm-sal', -0.001]])
  })

  it('🔴 sustitución de 0.4 g sobre un insumo en kg resta 0.001 kg, no 0', async () => {
    mocked.recipe.findUnique.mockResolvedValue({
      product: { id: PRODUCT, name: 'Taco' },
      lines: [linea('rm-salsa', 'Salsa verde', 10, { isVariable: true, linkedModifierGroupId: 'grupo-salsas' })],
    })
    mocked.rawMaterial.findUniqueOrThrow.mockResolvedValue(insumo('rm-chile', 'Chile seco', 0, kg))
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-chile', 'Chile seco', 0, kg))
    mocked.rawMaterial.findUnique.mockResolvedValue(insumo('rm-chile', 'Chile seco', -0.001, kg))

    await deductStockForRecipe(VENUE, PRODUCT, 1, ORDER, 'staff-1', [
      {
        quantity: 1,
        modifier: {
          id: 'mod-chile',
          name: 'Chile seco',
          groupId: 'grupo-salsas',
          rawMaterialId: 'rm-chile',
          quantityPerUnit: new Decimal('0.4'),
          unit: Unit.GRAM,
          inventoryMode: 'SUBSTITUTION' as any,
        },
      },
    ])

    expect(movimientos()).toHaveLength(1)
    expect(new Decimal(movimientos()[0].quantity).toNumber()).toBe(-0.001)
    expect(saldosEscritos()).toEqual([['rm-chile', -0.001]])
  })
})

describe('adjustStock — un ajuste POSITIVO sobre un saldo negativo ya no se rechaza', () => {
  beforeEach(() => {
    ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-1', batchNumber: 'B-1', costPerUnit: new Decimal('0.5') })
  })

  it('saldo −5 y entran 2 (reposición que no cubre toda la deuda): pasa y el saldo sube a −3', async () => {
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-cafe', 'Café', -5))
    mocked.rawMaterial.update.mockResolvedValue(insumo('rm-cafe', 'Café', -3))

    await adjustStock(VENUE, 'rm-cafe', { quantity: 2, type: RawMaterialMovementType.PURCHASE } as any, 'staff-1')

    expect(crearLoteEnTx).toHaveBeenCalled()
    expect(mocked.rawMaterial.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentStock: { increment: 2 } }) }),
    )
  })

  it('un ajuste NEGATIVO con saldo negativo se sigue rechazando (el ajuste manual no crea negativos)', async () => {
    mocked.rawMaterial.findFirst.mockResolvedValue(insumo('rm-cafe', 'Café', -5))

    await expect(
      adjustStock(VENUE, 'rm-cafe', { quantity: -1, type: RawMaterialMovementType.ADJUSTMENT } as any, 'staff-1'),
    ).rejects.toThrow(/No alcanza el inventario/)
    expect(mocked.rawMaterial.update).not.toHaveBeenCalled()
  })
})

describe('alertas — un insumo en negativo está AGOTADO, no «bajo»', () => {
  it('checkAndCreateLowStockAlert con saldo −3 crea OUT_OF_STOCK', async () => {
    mocked.rawMaterial.findUnique.mockResolvedValue(insumo('rm-carne', 'Carne', -3))

    await checkAndCreateLowStockAlert(VENUE, 'rm-carne')

    expect(mocked.lowStockAlert.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ alertType: 'OUT_OF_STOCK' }) }),
    )
  })
})
