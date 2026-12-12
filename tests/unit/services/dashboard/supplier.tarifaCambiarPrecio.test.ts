/**
 * hz:b3f543f2:D2: en el editor de insumos el DUEÑO cambia el precio de compra de un proveedor ya ligado. El panel manda la tarifa
 * que vio (`replacesPricingId`). Dentro del candado de la tarifa el SERVIDOR la cambia sólo si sigue siendo la vigente; si otro la
 * cambió mientras tanto, 409 sin tocar nada. La tarifa programada (D46) no se toca.
 */
const tx = {
  $executeRaw: jest.fn(),
  $queryRaw: jest.fn(),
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

import { Decimal } from '@prisma/client/runtime/library'
import prisma from '../../../../src/utils/prismaClient'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { createSupplierPricing } from '../../../../src/services/dashboard/supplier.service'

const AHORA = new Date('2026-12-11T18:00:00.000Z')
const AYER = new Date('2026-12-10T18:00:00.000Z')
const MANANA = new Date('2026-12-12T18:00:00.000Z')
const mock = (fn: unknown) => fn as jest.Mock
const cambiar = (extra: Record<string, unknown> = {}) =>
  createSupplierPricing('venue_1', 'sup_1', {
    rawMaterialId: 'rm_1',
    pricePerUnit: 30,
    unit: 'KILOGRAM',
    minimumQuantity: 1,
    effectiveFrom: new Date(AHORA.getTime() + 30_000).toISOString(), // navegador adelantado: no la vuelve programada
    replacesPricingId: 'vista',
    ...extra,
  })
const tarifa = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  pricePerUnit: new Decimal(25.5),
  unit: 'KILOGRAM',
  effectiveFrom: AYER,
  effectiveTo: null,
  ...extra,
})
const VIGENTE = { active: true, effectiveFrom: { lte: AHORA }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: AHORA } }] }
// La primera búsqueda es la de hoy (la misma que lee el reorden) y la segunda la siguiente programada.
const hay = (hoy: unknown, programada: unknown = null) =>
  tx.supplierPricing.findFirst.mockResolvedValueOnce(hoy).mockResolvedValueOnce(programada)

beforeEach(() => {
  jest.clearAllMocks()
  tx.supplierPricing.findFirst.mockReset() // una prueba que corta antes (baja) no deja sus respuestas a la siguiente
  jest.useFakeTimers().setSystemTime(AHORA)
  mock(prisma.supplier.findFirst).mockResolvedValue({ id: 'sup_1' })
  mock(prisma.rawMaterial.findFirst).mockResolvedValue({ id: 'rm_1', unit: 'KILOGRAM' })
  tx.supplierPricing.create.mockResolvedValue({ id: 'nueva', effectiveFrom: AHORA })
  tx.$queryRaw.mockResolvedValue([{ id: 'sup_1' }]) // el proveedor sigue vivo dentro del candado
})
afterEach(() => jest.useRealTimers())

describe('createSupplierPricing con replacesPricingId (D2)', () => {
  it('🔴 si la vigente es la que vio el DUEÑO ($25.50), queda $30 desde ahora (reloj del SERVIDOR) y la vieja se cierra', async () => {
    hay(tarifa('vista'))

    const r = await cambiar()

    expect(r).toMatchObject({ id: 'nueva' })
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.supplierPricing.findFirst.mock.invocationCallOrder[0])
    expect(tx.supplierPricing.findFirst.mock.calls[0][0]).toEqual({
      where: { supplierId: 'sup_1', rawMaterialId: 'rm_1', ...VIGENTE },
      orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
    })
    expect(tx.supplierPricing.updateMany).toHaveBeenCalledTimes(1)
    expect(tx.supplierPricing.updateMany).toHaveBeenCalledWith({
      where: { ...VIGENTE, supplierId: 'sup_1', rawMaterialId: 'rm_1' },
      data: { active: false, effectiveTo: AHORA },
    })
    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({
      pricePerUnit: 30,
      effectiveFrom: AHORA,
      effectiveTo: undefined,
    })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'SUPPLIER_PRICING_CREATED', entityId: 'nueva' }))
  })

  it('🔴 una tarifa programada para mañana no se toca: la nueva vale hasta mañana (D46)', async () => {
    hay(tarifa('vista'), tarifa('manana', { effectiveFrom: MANANA }))

    await cambiar()

    expect(tx.supplierPricing.updateMany).toHaveBeenCalledTimes(1) // sólo lo que vale hoy
    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({ effectiveFrom: AHORA, effectiveTo: MANANA })
  })

  it('🔴 si otro la cambió mientras tanto ($28), 409 con el precio que quedó, sin tocar nada', async () => {
    hay(tarifa('otra', { pricePerUnit: new Decimal(28) }))

    await expect(cambiar()).rejects.toMatchObject({ statusCode: 409, code: 'SUPPLIER_PRICE_CHANGED', details: { pricePerUnit: 28 } })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('si ya no tiene tarifa vigente (venció o la quitaron), 409 sin crear', async () => {
    hay(null)
    await expect(cambiar()).rejects.toMatchObject({ statusCode: 409, code: 'SUPPLIER_PRICE_CHANGED' })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
  })

  it('🔴 reintento tras perder la respuesta: la vigente ya es la suya ($30, kg), contesta éxito sin crear otra', async () => {
    hay(tarifa('la-mia', { pricePerUnit: new Decimal(30) }))

    expect(await cambiar()).toMatchObject({ id: 'la-mia' })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
  })

  it('el mismo precio en otra unidad NO cuenta como suya: 409', async () => {
    hay(tarifa('otra', { pricePerUnit: new Decimal(30), unit: 'LITER' }))
    await expect(cambiar()).rejects.toMatchObject({ statusCode: 409 })
  })
})

// Codex r1 #2 y #8: un precio ESCRITO para un proveedor que el DUEÑO vio sin precio va con `replacesPricingId: null` («no había
// ninguna»). Dentro del candado: si alguien le puso uno mientras tanto, 409 en vez de devolver ese otro precio como si fuera éxito.
describe('createSupplierPricing con replacesPricingId: null (D2, Codex r1)', () => {
  it('🔴 #2: si otro lo ligó primero a $25.50, 409 con ese precio, sin crear', async () => {
    hay(tarifa('de-otro'))
    await expect(cambiar({ replacesPricingId: null })).rejects.toMatchObject({
      statusCode: 409,
      code: 'SUPPLIER_PRICE_CHANGED',
      details: { pricePerUnit: 25.5 },
    })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
  })

  it('🔴 #2: si sólo tiene $32 programados para mañana, queda su precio desde hoy hasta mañana y la programada intacta', async () => {
    hay(null, tarifa('manana', { pricePerUnit: new Decimal(32), effectiveFrom: MANANA }))
    expect(await cambiar({ replacesPricingId: null })).toMatchObject({ id: 'nueva' })
    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({ pricePerUnit: 30, effectiveFrom: AHORA, effectiveTo: MANANA })
  })

  it('🔴 #8: una tarifa en otra unidad que llegó mientras tanto no se reemplaza: 409', async () => {
    hay(tarifa('litros', { unit: 'LITER' }))
    await expect(cambiar({ replacesPricingId: null })).rejects.toMatchObject({ statusCode: 409 })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
  })

  it('reintento: ya quedó la suya ($30, kg), éxito sin crear', async () => {
    hay(tarifa('la-mia', { pricePerUnit: new Decimal(30) }))
    expect(await cambiar({ replacesPricingId: null })).toMatchObject({ id: 'la-mia' })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
  })
})

describe('createSupplierPricing al cambiar el precio (Codex r1 #7 y #10)', () => {
  it('🔴 #7: el reintento con más de 8 decimales reconoce lo que la base guardó redondeado', async () => {
    hay(tarifa('la-mia', { pricePerUnit: new Decimal('28.12345679') }))
    expect(await cambiar({ pricePerUnit: 28.123456789 })).toMatchObject({ id: 'la-mia' })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
  })

  it('🔴 #10: cambiar sólo el precio conserva el mínimo y el descuento por volumen de la tarifa que reemplaza', async () => {
    hay(tarifa('vista', { minimumQuantity: new Decimal(100), bulkDiscount: new Decimal(0.2) }))
    await cambiar()
    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({
      pricePerUnit: 30,
      minimumQuantity: new Decimal(100),
      bulkDiscount: new Decimal(0.2),
    })
  })
})

describe('createSupplierPricing al cambiar el precio (Codex r2 #1 y #7)', () => {
  it('🔴 r2 #1: corregir la UNIDAD no se lleva el mínimo ni el descuento (10 L no son 10 kg)', async () => {
    hay(tarifa('vista', { unit: 'LITER', minimumQuantity: new Decimal(10), bulkDiscount: new Decimal(0.2) }))
    await cambiar()
    const data = tx.supplierPricing.create.mock.calls[0][0].data
    expect(data).toMatchObject({ pricePerUnit: 30, unit: 'KILOGRAM', minimumQuantity: 1 })
    expect(data.bulkDiscount).toBeUndefined()
  })
})

describe('createSupplierPricing al cambiar el precio (Codex r3 #2 y #3)', () => {
  it('🔴 r3 #2: si lo dieron de baja mientras tanto (ya no está vivo dentro del candado), 400 sin crear', async () => {
    tx.$queryRaw.mockResolvedValue([])
    hay(tarifa('vista'))
    await expect(cambiar()).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('dado de baja') })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 r3 #3: el 409 dice el precio real aunque tenga más de 2 decimales ($0.0048, no $0.00)', async () => {
    hay(tarifa('de-otro', { pricePerUnit: new Decimal('0.0048') }))
    await expect(cambiar({ pricePerUnit: 0.0055 })).rejects.toMatchObject({ message: expect.stringContaining('$0.0048') })
  })

  it('el 409 de un precio normal sigue con 2 decimales ($28.00)', async () => {
    hay(tarifa('de-otro', { pricePerUnit: new Decimal(28) }))
    await expect(cambiar()).rejects.toMatchObject({ message: expect.stringContaining('$28.00.') })
  })
})
