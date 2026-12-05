/**
 * hz:fadcb147:D40 — cambiar la unidad de un insumo con existencia no convierte el saldo.
 *
 * `updateRawMaterial` sólo cambiaba `unit`/`unitType`: 5 kg pasaban a ser 5 g y −1 kg (vendido en negativo) pasaba
 * a −1 g, y lo registrado antes en la unidad vieja (venta que se cancela, vale que se libera, lote en cuarentena) regresaba
 * leído en la nueva. Ahora la unidad sólo cambia mientras el insumo nunca ha movido inventario (como Odoo 16–18): sin
 * movimientos, sin lotes y con existencia 0. Si no, 409 UNIDAD_CON_MOVIMIENTOS con el texto en español.
 */
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { getRawMaterial, MENSAJE_UNIDAD_FIJA, unidadSePuedeCambiar, updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    recipe: { findMany: jest.fn(), update: jest.fn() },
    recipeLine: { update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn() },
    rawMaterialMovement: { findFirst: jest.fn() },
    stockBatch: { findFirst: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  createStockBatch: jest.fn(),
  deductStockFIFO: jest.fn(),
}))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/recipe-cost-graph-lock', () => ({
  acquireRecipeCostGraphVenueLockV1: jest.fn(),
  lockRecipeCostGraphsForRawMaterialUpdateV1: jest.fn(async (_tx: unknown, _venue: string, ids: string[]) => ids),
}))

const VENUE_ID = 'venue-test'

function insumo(unit: Unit, currentStock: string) {
  return {
    id: 'rm-1',
    venueId: VENUE_ID,
    name: 'Harina',
    unit,
    costPerUnit: new Decimal('20'),
    currentStock: new Decimal(currentStock),
    updatedAt: new Date('2026-12-05T12:00:00Z'),
  }
}

function historial({ movimiento = false, lote = false } = {}) {
  ;(prisma.rawMaterialMovement.findFirst as jest.Mock).mockResolvedValue(movimiento ? { id: 'mov-1' } : null)
  ;(prisma.stockBatch.findFirst as jest.Mock).mockResolvedValue(lote ? { id: 'lote-1' } : null)
}

describe('updateRawMaterial — candado al cambiar la unidad (D40)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (callback: any) => callback(prisma))
    ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([])
    historial()
    ;(prisma.rawMaterial.update as jest.Mock).mockImplementation(async ({ data }: any) => ({
      ...insumo(Unit.KILOGRAM, '0'),
      ...data,
      costPerUnit: new Decimal(data.costPerUnit ?? '20'),
    }))
  })

  // 1. Lo nuevo
  it('insumo que nunca movió inventario (existencia 0, sin movimientos ni lotes): la unidad cambia', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo(Unit.KILOGRAM, '0'))

    const r = await updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')

    expect(r.unit).toBe(Unit.GRAM)
    expect(prisma.rawMaterialMovement.findFirst).toHaveBeenCalledWith({
      where: { rawMaterialId: 'rm-1', venueId: VENUE_ID },
      select: { id: true },
    })
    expect(prisma.stockBatch.findFirst).toHaveBeenCalledWith({ where: { rawMaterialId: 'rm-1', venueId: VENUE_ID }, select: { id: true } })
  })

  it.each([
    ['5', 'existencia positiva'],
    ['-1', 'existencia negativa (vendido sin existencia)'],
    ['0.001', 'un gramo suelto'],
  ])('existencia %s (%s): 409 con el texto en español y no escribe nada', async stock => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo(Unit.KILOGRAM, stock))

    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({
      statusCode: 409,
      message: MENSAJE_UNIDAD_FIJA,
      code: 'UNIDAD_CON_MOVIMIENTOS',
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it.each([
    [{ movimiento: true }, 'con existencia 0 pero un movimiento viejo (una venta que se puede cancelar)'],
    [{ lote: true }, 'con existencia 0 pero un lote (en cuarentena, caducado o agotado)'],
  ])('%o — %s: 409', async (h, _desc) => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo(Unit.KILOGRAM, '0'))
    historial(h)

    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'UNIDAD_CON_MOVIMIENTOS',
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('el candado lee el insumo DESPUÉS de tomar el candado del insumo (lectura viva dentro de la transacción)', async () => {
    const orden: string[] = []
    const { lockRecipeCostGraphsForRawMaterialUpdateV1 } = jest.requireMock('@/services/dashboard/recipe-cost-graph-lock')
    ;(lockRecipeCostGraphsForRawMaterialUpdateV1 as jest.Mock).mockImplementationOnce(async () => {
      orden.push('candado')
      return []
    })
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockImplementationOnce(async () => {
      orden.push('lectura')
      return insumo(Unit.KILOGRAM, '0')
    })
    ;(prisma.rawMaterialMovement.findFirst as jest.Mock).mockImplementationOnce(async () => {
      orden.push('historial')
      return { id: 'mov-1' }
    })

    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({ statusCode: 409 })
    expect(orden).toEqual(['candado', 'lectura', 'historial'])
  })

  // 2. Lo que no se rompe
  it('la MISMA unidad con historial pasa (el editor siempre manda la unidad)', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo(Unit.KILOGRAM, '5'))
    historial({ movimiento: true, lote: true })

    await updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.KILOGRAM, name: 'Harina fina' } as any, 'staff-1')

    expect(prisma.rawMaterialMovement.findFirst).not.toHaveBeenCalled()
    expect(prisma.rawMaterial.update).toHaveBeenCalled()
  })

  it('sin unidad en la petición (sólo costo) con historial: pasa sin preguntar por el historial', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo(Unit.KILOGRAM, '-1'))
    historial({ movimiento: true })

    await updateRawMaterial(VENUE_ID, 'rm-1', { costPerUnit: 25 } as any, 'staff-1')

    expect(prisma.rawMaterialMovement.findFirst).not.toHaveBeenCalled()
    expect(prisma.rawMaterial.update).toHaveBeenCalled()
  })

  it('el insumo que no existe sigue siendo 404 (antes que el candado de unidad)', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(null)

    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('unidadSePuedeCambiar y getRawMaterial.puedeCambiarUnidad (D40)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    historial()
  })

  it('existencia ≠ 0 contesta false sin consultar el historial', async () => {
    expect(await unidadSePuedeCambiar(prisma as any, VENUE_ID, { id: 'rm-1', currentStock: '-1' })).toBe(false)
    expect(prisma.rawMaterialMovement.findFirst).not.toHaveBeenCalled()
  })

  it('getRawMaterial trae puedeCambiarUnidad con la misma regla', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue({ ...insumo(Unit.KILOGRAM, '0'), movements: [] })
    expect(await getRawMaterial(VENUE_ID, 'rm-1')).toMatchObject({ puedeCambiarUnidad: true })

    historial({ movimiento: true })
    expect(await getRawMaterial(VENUE_ID, 'rm-1')).toMatchObject({ puedeCambiarUnidad: false })
  })

  it('getRawMaterial de un insumo que no existe sigue devolviendo null', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(null)
    expect(await getRawMaterial(VENUE_ID, 'rm-1')).toBeNull()
  })
})
