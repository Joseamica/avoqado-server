/**
 * D46 (hz:77bc0e80:D46): guardar una tarifa que empieza después no apaga la de hoy, y lo que el panel lee del proveedor es la
 * tarifa vigente (activa, ya empezó y no ha terminado).
 */
const tx = { supplierPricing: { updateMany: jest.fn(), create: jest.fn() } }
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    supplier: { findFirst: jest.fn(), findMany: jest.fn() },
    rawMaterial: { findFirst: jest.fn() },
    $transaction: jest.fn((trabajo: (t: typeof tx) => unknown) => trabajo(tx)),
  },
}))

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '../../../../src/utils/prismaClient'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { createSupplierPricing, getSupplierRecommendations, getSuppliers } from '../../../../src/services/dashboard/supplier.service'

const AHORA = new Date('2026-12-08T18:00:00.000Z')
const MANANA = '2026-12-09T18:00:00.000Z'
const mock = (fn: unknown) => fn as jest.Mock
const guardar = (effectiveFrom: string) =>
  createSupplierPricing('venue_1', 'sup_1', {
    rawMaterialId: 'rm_1',
    pricePerUnit: 25,
    unit: 'KILOGRAM',
    minimumQuantity: 1,
    effectiveFrom,
  })

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers().setSystemTime(AHORA)
  mock(prisma.supplier.findFirst).mockResolvedValue({ id: 'sup_1' })
  mock(prisma.supplier.findMany).mockResolvedValue([])
  mock(prisma.rawMaterial.findFirst).mockResolvedValue({ id: 'rm_1' })
  tx.supplierPricing.create.mockResolvedValue({ id: 'nueva' })
})
afterEach(() => jest.useRealTimers())

const deEsteInsumo = { supplierId: 'sup_1', rawMaterialId: 'rm_1', active: true }
const vigenteAhora = { active: true, effectiveFrom: { lte: AHORA }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: AHORA } }] }

describe('createSupplierPricing', () => {
  it('🔴 una tarifa para mañana NO apaga la de hoy: la de hoy sólo termina cuando empieza la nueva', async () => {
    await guardar(MANANA)

    const llamadas = tx.supplierPricing.updateMany.mock.calls.map(([args]) => args)
    // Ninguna tarifa que ya empezó se apaga.
    expect(llamadas.filter(l => l.data.active === false)).toEqual([
      { where: { ...deEsteInsumo, effectiveFrom: { gte: new Date(MANANA) } }, data: { active: false, effectiveTo: AHORA } },
    ])
    // La que vale hoy sigue activa y termina al empezar la nueva (si no terminaba ya antes).
    expect(llamadas.filter(l => l.data.active === undefined)).toEqual([
      {
        where: {
          ...deEsteInsumo,
          effectiveFrom: { lt: new Date(MANANA) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date(MANANA) } }],
        },
        data: { effectiveTo: new Date(MANANA) },
      },
    ])
    expect(tx.supplierPricing.create.mock.calls[0][0].data.effectiveFrom).toEqual(new Date(MANANA))
    // Queda en la bitácora quién programó el precio y desde cuándo vale.
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'venue_1',
        action: 'SUPPLIER_PRICING_CREATED',
        entityId: 'nueva',
        data: expect.objectContaining({ rawMaterialId: 'rm_1', pricePerUnit: 25, effectiveFrom: MANANA }),
      }),
    )
  })

  it('una tarifa «desde ahora» (lo que manda el panel) o con fecha pasada reemplaza a la anterior al momento, como antes', async () => {
    for (const desde of [AHORA.toISOString(), '2026-12-01T06:00:00.000Z']) {
      tx.supplierPricing.updateMany.mockClear()
      await guardar(desde)
      expect(tx.supplierPricing.updateMany.mock.calls.map(([args]) => args)).toEqual([
        { where: deEsteInsumo, data: { active: false, effectiveTo: AHORA } },
      ])
    }
  })
})

describe('lo que el panel lee del proveedor', () => {
  it('🔴 «recomendar proveedor» usa la tarifa vigente ahora, no una que empieza mañana', async () => {
    await getSupplierRecommendations('venue_1', 'rm_1', 5) // como lo llama el panel: sin fecha

    const { where, include } = mock(prisma.supplier.findMany).mock.calls[0][0]
    expect(where.pricing.some).toMatchObject({ rawMaterialId: 'rm_1', ...vigenteAhora })
    expect(include.pricing.where).toMatchObject(vigenteAhora)
  })

  it('la lista de proveedores enseña sólo sus tarifas vigentes (la ficha de uno conserva todo el historial)', async () => {
    await getSuppliers('venue_1')

    expect(mock(prisma.supplier.findMany).mock.calls[0][0].include.pricing.where).toEqual(vigenteAhora)
  })
})
