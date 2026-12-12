/**
 * hz:e0204fcf:D3: el panel liga proveedores al guardar un insumo. Con `onlyIfMissing`, el SERVIDOR da de alta la tarifa sólo si
 * ese proveedor no tiene ya una que valga hoy o programada: guardar el insumo no pisa el precio propio de cada proveedor.
 * Lo decide dentro de su candado (el panel no puede saberlo bien con su foto de la ficha: Codex r1 y r2).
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
  tx.supplierPricing.findFirst.mockReset() // una prueba que corta antes (baja) no deja sus respuestas a la siguiente
  jest.useFakeTimers().setSystemTime(AHORA)
  mock(prisma.supplier.findFirst).mockResolvedValue({ id: 'sup_1' })
  mock(prisma.rawMaterial.findFirst).mockResolvedValue({ id: 'rm_1', unit: 'KILOGRAM', costPerUnit: new Decimal(20) })
  tx.supplierPricing.create.mockResolvedValue({ id: 'nueva' })
  costoEnLaBase = new Decimal(20)
  // Dentro del candado: el proveedor sigue vivo, y el costo del insumo se lee con su fila tomada (Codex r8 #5).
  tx.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) =>
    sql.join('?').includes('"RawMaterial"') ? [{ costPerUnit: costoEnLaBase, unit: 'KILOGRAM' }] : [{ id: 'sup_1' }],
  )
})
let costoEnLaBase: Decimal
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

const VIGENTE = { active: true, effectiveFrom: { lte: AHORA }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: AHORA } }] }
// La primera búsqueda es la de hoy (la misma que lee el reorden) y la segunda la siguiente programada.
const hay = (hoy: unknown, programada: unknown = null) =>
  tx.supplierPricing.findFirst.mockResolvedValueOnce(hoy).mockResolvedValueOnce(programada)

describe('createSupplierPricing con onlyIfMissing (D3)', () => {
  it('🔴 si el proveedor ya tiene su tarifa ($25.50), no la toca ni crea otra, y devuelve la que tiene', async () => {
    hay(tarifa('suya'))

    const r = await ligar({ onlyIfMissing: true })

    expect(r).toMatchObject({ id: 'suya' })
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    // Busca dentro del candado, con la MISMA regla y orden que el reorden (la vigente más nueva).
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.supplierPricing.findFirst.mock.invocationCallOrder[0])
    expect(tx.supplierPricing.findFirst.mock.calls[0][0]).toEqual({
      where: { supplierId: 'sup_1', rawMaterialId: 'rm_1', ...VIGENTE },
      orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
    })
  })

  it('🔴 sin tarifa hoy y una programada para mañana: hoy queda el costo hasta mañana y la programada no se toca (Codex r5 #2)', async () => {
    hay(null, tarifa('programada', { effectiveFrom: MANANA }))

    // El navegador va 30 s adelantado: aun así empieza con el reloj del SERVIDOR.
    await ligar({ onlyIfMissing: true, effectiveFrom: new Date(AHORA.getTime() + 30_000).toISOString() })

    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({ effectiveFrom: AHORA, effectiveTo: MANANA })
    expect(tx.supplierPricing.updateMany).toHaveBeenCalledTimes(1) // sólo lo que vale hoy (nada); la programada sigue
    expect(tx.supplierPricing.updateMany.mock.calls[0][0].where).toMatchObject(VIGENTE)
  })

  it.each([
    ['en otra unidad', { unit: 'LITER' }],
    ['en $0', { pricePerUnit: new Decimal(0) }],
  ])(
    '🔴 la de hoy %s también es suya: no se toca (founder «A»: el precio sólo cambia si el DUEÑO lo escribe; Codex r5 #1)',
    async (_n, extra) => {
      hay(tarifa('suya', extra))

      expect(await ligar({ onlyIfMissing: true })).toMatchObject({ id: 'suya' })
      expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
      expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    },
  )

  it('sin tarifa hoy: un fin pedido por API no pasa a la programada (Codex r7 #1)', async () => {
    hay(null, tarifa('manana', { effectiveFrom: MANANA }))

    await ligar({ onlyIfMissing: true, effectiveTo: '2026-12-20T00:00:00.000Z' })

    expect(tx.supplierPricing.create.mock.calls[0][0].data).toMatchObject({ effectiveFrom: AHORA, effectiveTo: MANANA })
  })

  it('un proveedor recién agregado (sin tarifa) sí recibe la suya', async () => {
    hay(null)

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

  it('🔴 D2 (Codex r4 #2): si lo dieron de baja mientras tanto, 400 sin crear ni apagar nada', async () => {
    tx.$queryRaw.mockResolvedValue([])
    hay(null)

    await expect(ligar({ onlyIfMissing: true })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('dado de baja'),
    })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled()
    expect(tx.supplierPricing.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 Codex r9 #4: la hora con que decide se toma DESPUÉS de esperar los candados (una programada que empezó ya cuenta)', async () => {
    const DESPUES = new Date(AHORA.getTime() + 5_000)
    tx.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => {
      jest.setSystemTime(DESPUES) // la espera del candado
      return sql.join('?').includes('"RawMaterial"') ? [{ costPerUnit: costoEnLaBase, unit: 'KILOGRAM' }] : [{ id: 'sup_1' }]
    })
    hay(tarifa('suya'))

    await ligar({ onlyIfMissing: true })

    expect(tx.supplierPricing.findFirst.mock.calls[0][0].where.effectiveFrom).toEqual({ lte: DESPUES })
  })

  it('🔴 Codex r8 #5: el costo se lee DENTRO del candado y con la fila del insumo tomada (no el que se leyó antes)', async () => {
    mock(prisma.rawMaterial.findFirst).mockResolvedValue({ id: 'rm_1', unit: 'KILOGRAM', costPerUnit: new Decimal(20) })
    costoEnLaBase = new Decimal(0) // otro DUEÑO lo dejó en $0 entre la primera lectura y el candado
    hay(null)

    await expect(ligar({ onlyIfMissing: true })).rejects.toMatchObject({ statusCode: 400 })
    const sqlDelCosto = tx.$queryRaw.mock.calls.map(c => (c[0] as string[]).join('?')).find(q => q.includes('"RawMaterial"'))
    expect(sqlDelCosto).toMatch(/FOR SHARE/)
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.$queryRaw.mock.invocationCallOrder[tx.$queryRaw.mock.calls.findIndex(c => (c[0] as string[]).join('?').includes('"RawMaterial"'))],
    )
  })

  it('🔴 Codex r6 #3: «al costo» es el costo del insumo YA guardado ($24), no el de la ficha abierta ($20)', async () => {
    costoEnLaBase = new Decimal(24)
    hay(null, tarifa('manana', { effectiveFrom: MANANA }))

    await ligar({ onlyIfMissing: true })

    expect(Number(tx.supplierPricing.create.mock.calls[0][0].data.pricePerUnit)).toBe(24)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ pricePerUnit: 24 }) }))
  })

  it('sin la marca, el precio es el que se mandó aunque el insumo cueste otro', async () => {
    costoEnLaBase = new Decimal(24)
    await ligar()
    expect(tx.supplierPricing.create.mock.calls[0][0].data.pricePerUnit).toBe(20)
  })

  it('🔴 Codex r7 #3: si el costo guardado pasó a $0, no se crea con el de la ficha: 400 y nada cambia', async () => {
    costoEnLaBase = new Decimal(0)
    hay(null, tarifa('manana', { effectiveFrom: MANANA }))

    await expect(ligar({ onlyIfMissing: true })).rejects.toMatchObject({ statusCode: 400 })
    expect(tx.supplierPricing.create).not.toHaveBeenCalled() // lanza dentro de la transacción: lo apagado se deshace
  })

  it('con el costo en $0 pero ya con su tarifa hoy, se conserva sin error', async () => {
    costoEnLaBase = new Decimal(0)
    hay(tarifa('suya'))
    expect(await ligar({ onlyIfMissing: true })).toMatchObject({ id: 'suya' })
  })
})
