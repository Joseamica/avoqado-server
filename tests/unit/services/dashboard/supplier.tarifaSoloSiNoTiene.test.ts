/**
 * hz:e0204fcf:D3: el panel liga proveedores al guardar un insumo. Con `onlyIfMissing`, el SERVIDOR da de alta la tarifa sólo si
 * ese proveedor no tiene ya una que valga hoy o programada: guardar el insumo no pisa el precio propio de cada proveedor.
 * Lo decide dentro de su candado (el panel no puede saberlo bien con su foto de la ficha: Codex r1 y r2).
 */
const tx = {
  $executeRaw: jest.fn(),
  supplierPricing: { updateMany: jest.fn(), create: jest.fn(), findFirst: jest.fn() },
}
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    supplier: { findFirst: jest.fn() },
    rawMaterial: { findFirst: jest.fn() },
    $transaction: jest.fn((trabajo: (t: typeof tx) => unknown) => trabajo(tx)),
  },
}))
jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '../../../../src/utils/prismaClient'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { createSupplierPricing } from '../../../../src/services/dashboard/supplier.service'

const AHORA = new Date('2026-12-11T18:00:00.000Z')
const mock = (fn: unknown) => fn as jest.Mock
const ligar = (extra: Record<string, unknown> = {}) =>
  createSupplierPricing('venue_1', 'sup_1', {
    rawMaterialId: 'rm_1',
    pricePerUnit: 20,
    unit: 'KILOGRAM',
    minimumQuantity: 1,
    effectiveFrom: AHORA.toISOString(),
    ...extra,
  })

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers().setSystemTime(AHORA)
  mock(prisma.supplier.findFirst).mockResolvedValue({ id: 'sup_1' })
  mock(prisma.rawMaterial.findFirst).mockResolvedValue({ id: 'rm_1', unit: 'KILOGRAM' })
  tx.supplierPricing.create.mockResolvedValue({ id: 'nueva' })
})
afterEach(() => jest.useRealTimers())

describe('createSupplierPricing con onlyIfMissing (D3)', () => {
  it('🔴 si el proveedor ya tiene su tarifa ($25.50), no la toca ni crea otra, y devuelve la que tiene', async () => {
    tx.supplierPricing.findFirst.mockResolvedValue({ id: 'suya', pricePerUnit: 25.5 })

    const r = await ligar({ onlyIfMissing: true })

    expect(r).toEqual({ id: 'suya', pricePerUnit: 25.5 })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    // Busca dentro del candado, y cuenta la que vale hoy y la programada (que no haya terminado).
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.supplierPricing.findFirst.mock.invocationCallOrder[0])
    expect(tx.supplierPricing.findFirst.mock.calls[0][0].where).toEqual({
      supplierId: 'sup_1',
      rawMaterialId: 'rm_1',
      active: true,
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: AHORA } }],
      pricePerUnit: { gt: 0 },
      unit: 'KILOGRAM',
    })
  })

  it('🔴 una tarifa que el reorden no puede usar ($0 o en otra unidad) no cuenta como suya: se reemplaza', async () => {
    // Es lo que la guía del reorden pide («vuelve a elegir a su proveedor y guarda»): la búsqueda sólo encuentra tarifas usables,
    // así que con una inservible no encuentra nada y da de alta la nueva (desactivando la vieja, como siempre).
    tx.supplierPricing.findFirst.mockResolvedValue(null)

    await ligar({ onlyIfMissing: true })

    expect(tx.supplierPricing.findFirst.mock.calls[0][0].where).toMatchObject({ pricePerUnit: { gt: 0 }, unit: 'KILOGRAM' })
    expect(tx.supplierPricing.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.supplierPricing.create).toHaveBeenCalledTimes(1)
  })

  it('un proveedor recién agregado (sin tarifa) sí recibe la suya', async () => {
    tx.supplierPricing.findFirst.mockResolvedValue(null)

    const r = await ligar({ onlyIfMissing: true })

    expect(r).toEqual({ id: 'nueva' })
    expect(tx.supplierPricing.create).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'SUPPLIER_PRICING_CREATED', entityId: 'nueva' }))
  })

  it('sin la marca (MCP, chatbot) reemplaza como siempre y ni siquiera busca', async () => {
    await ligar()

    expect(tx.supplierPricing.findFirst).not.toHaveBeenCalled()
    expect(tx.supplierPricing.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.supplierPricing.create).toHaveBeenCalledTimes(1)
  })
})
