/**
 * hz:e0204fcf:D3: el panel liga proveedores al guardar un insumo. Con `onlyIfMissing`, el SERVIDOR da de alta la tarifa sólo si
 * ese proveedor no tiene ya una que valga hoy o programada: guardar el insumo no pisa el precio propio de cada proveedor.
 * Lo decide dentro de su candado (el panel no puede saberlo bien con su foto de la ficha: Codex r1 y r2).
 */
const tx = {
  $executeRaw: jest.fn(),
  supplierPricing: { updateMany: jest.fn(), create: jest.fn(), findMany: jest.fn() },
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

import { Decimal } from '@prisma/client/runtime/library'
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

const MANANA = new Date('2026-12-12T18:00:00.000Z')
const AYER = new Date('2026-12-10T18:00:00.000Z')
const tarifa = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  pricePerUnit: new Decimal(25.5),
  unit: 'KILOGRAM',
  bulkDiscount: null,
  effectiveFrom: AYER,
  effectiveTo: null,
  ...extra,
})

describe('createSupplierPricing con onlyIfMissing (D3)', () => {
  it('🔴 si el proveedor ya tiene su tarifa ($25.50), no la toca ni crea otra, y devuelve la que tiene', async () => {
    tx.supplierPricing.findMany.mockResolvedValue([tarifa('suya')])

    const r = await ligar({ onlyIfMissing: true })

    expect(r).toMatchObject({ id: 'suya' })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    // Busca dentro del candado, las activas que no han terminado (la de hoy y las programadas), con tope.
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.supplierPricing.findMany.mock.invocationCallOrder[0])
    const q = tx.supplierPricing.findMany.mock.calls[0][0]
    expect(q.where).toEqual({
      supplierId: 'sup_1',
      rawMaterialId: 'rm_1',
      active: true,
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: AHORA } }],
    })
    expect(q.take).toBeGreaterThan(0)
  })

  it('una tarifa programada buena, sin ninguna hoy, se respeta', async () => {
    tx.supplierPricing.findMany.mockResolvedValue([tarifa('programada', { effectiveFrom: MANANA })])
    expect(await ligar({ onlyIfMissing: true })).toMatchObject({ id: 'programada' })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
  })

  it.each([
    ['en otra unidad', { unit: 'LITER' }],
    ['en $0', { pricePerUnit: new Decimal(0) }],
    ['que con su descuento queda en $0 (Codex r7 #2)', { pricePerUnit: new Decimal('0.00000001'), bulkDiscount: new Decimal('0.6') }],
  ])('🔴 la de hoy %s no cuenta como suya: se reemplaza por una al costo, que empieza con el reloj del SERVIDOR', async (_n, extra) => {
    tx.supplierPricing.findMany.mockResolvedValue([tarifa('inservible', extra)])

    // El navegador va 30 s adelantado: aun así es la de hoy, no una programada que pisaría el precio.
    await ligar({ onlyIfMissing: true, effectiveFrom: new Date(AHORA.getTime() + 30_000).toISOString() })

    expect(tx.supplierPricing.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['inservible'] } },
      data: { active: false, effectiveTo: AHORA },
    })
    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({ effectiveFrom: AHORA, effectiveTo: undefined })
  })

  it('🔴 la de hoy inservible y una buena programada para mañana: la nueva vale hasta mañana y la programada se queda (Codex r7 #1)', async () => {
    tx.supplierPricing.findMany.mockResolvedValue([
      tarifa('hoy-en-litros', { unit: 'LITER' }),
      tarifa('manana-en-kilos', { effectiveFrom: MANANA }),
      tarifa('pasado-en-litros', { effectiveFrom: new Date('2026-12-13T18:00:00.000Z'), unit: 'LITER' }),
    ])

    await ligar({ onlyIfMissing: true })

    expect(tx.supplierPricing.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['hoy-en-litros', 'pasado-en-litros'] } },
      data: { active: false, effectiveTo: AHORA },
    })
    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({ effectiveFrom: AHORA, effectiveTo: MANANA })
  })

  it('un proveedor recién agregado (sin tarifa) sí recibe la suya', async () => {
    tx.supplierPricing.findMany.mockResolvedValue([])

    const r = await ligar({ onlyIfMissing: true })

    expect(r).toEqual({ id: 'nueva' })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.create).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'SUPPLIER_PRICING_CREATED', entityId: 'nueva' }))
  })

  it('sin la marca (MCP, chatbot) reemplaza como siempre y ni siquiera busca', async () => {
    await ligar()

    expect(tx.supplierPricing.findMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.supplierPricing.create).toHaveBeenCalledTimes(1)
  })
})
