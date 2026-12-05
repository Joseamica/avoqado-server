/**
 * hz:fadcb147:D40 — cambiar la unidad de un insumo con existencia no convierte el saldo.
 *
 * `updateRawMaterial` sólo cambiaba `unit`/`unitType`: 5 kg pasaban a ser 5 g y −1 kg (vendido en negativo) pasaba
 * a −1 g, y lo registrado antes en la unidad vieja (venta que se cancela, lote en cuarentena, compra, traslado o conteo
 * capturados antes) entraba leído en la nueva. Ahora la unidad sólo cambia mientras el insumo no se usa en nada (como Odoo
 * 16–18): existencia 0 y ninguna fila en las relaciones que guardan cantidades. Si no, 409 UNIDAD_CON_MOVIMIENTOS con el
 * texto en español. Las recetas sí se permiten (guardan su propia unidad).
 */
import fs from 'fs'
import path from 'path'
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import {
  getRawMaterial,
  MENSAJE_UNIDAD_FIJA,
  RELACIONES_QUE_FIJAN_LA_UNIDAD,
  RELACIONES_QUE_NO_FIJAN_LA_UNIDAD,
  unidadSePuedeCambiar,
  updateRawMaterial,
} from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    recipe: { findMany: jest.fn(), update: jest.fn() },
    recipeLine: { update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn() },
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

// rawMaterial.findFirst contesta dos preguntas: la lectura del insumo y el conteo de sus relaciones (select._count).
let insumoActual: any = null
let conteos: Record<string, number> = {}
const orden: string[] = []
function historial(c: Record<string, number> = {}) {
  conteos = c
}
function leerInsumo(fila: any) {
  insumoActual = fila
}
const preguntoPorElHistorial = () => (prisma.rawMaterial.findFirst as jest.Mock).mock.calls.some(([a]) => a?.select?._count)

beforeEach(() => {
  jest.clearAllMocks()
  orden.length = 0
  historial()
  leerInsumo(null)
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (callback: any) => callback(prisma))
  ;(prisma.recipe.findMany as jest.Mock).mockResolvedValue([])
  ;(prisma.rawMaterial.findFirst as jest.Mock).mockImplementation(async (args: any) => {
    if (args?.select?._count) {
      orden.push('historial')
      return { _count: Object.fromEntries(Object.keys(args.select._count.select).map(k => [k, conteos[k] ?? 0])) }
    }
    orden.push('lectura')
    return insumoActual
  })
  ;(prisma.rawMaterial.update as jest.Mock).mockImplementation(async ({ data }: any) => ({
    ...insumo(Unit.KILOGRAM, '0'),
    ...data,
    costPerUnit: new Decimal(data.costPerUnit ?? '20'),
  }))
})

describe('updateRawMaterial — candado al cambiar la unidad (D40)', () => {
  // 1. Lo nuevo
  it('insumo que no se usa en nada (existencia 0, sin filas relacionadas): la unidad cambia', async () => {
    leerInsumo(insumo(Unit.KILOGRAM, '0'))

    const r = await updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')

    expect(r.unit).toBe(Unit.GRAM)
    const consulta = (prisma.rawMaterial.findFirst as jest.Mock).mock.calls.find(([a]) => a?.select?._count)![0]
    expect(consulta.where).toEqual({ id: 'rm-1', venueId: VENUE_ID })
    expect(Object.keys(consulta.select._count.select).sort()).toEqual([...RELACIONES_QUE_FIJAN_LA_UNIDAD].sort())
  })

  it('con líneas de receta (guardan su propia unidad) la unidad sí cambia', async () => {
    leerInsumo(insumo(Unit.KILOGRAM, '0'))
    historial({ recipeLines: 3 })

    await updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')
    expect(prisma.rawMaterial.update).toHaveBeenCalled()
  })

  it.each([
    ['5', 'existencia positiva'],
    ['-1', 'existencia negativa (vendido sin existencia)'],
    ['0.001', 'un gramo suelto'],
  ])('existencia %s (%s): 409 con el texto en español y no escribe nada', async stock => {
    leerInsumo(insumo(Unit.KILOGRAM, stock))

    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({
      statusCode: 409,
      message: MENSAJE_UNIDAD_FIJA,
      code: 'UNIDAD_CON_MOVIMIENTOS',
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it.each(RELACIONES_QUE_FIJAN_LA_UNIDAD.map(r => [r]))(
    'existencia 0 pero una fila en %s (compra, traslado, conteo, extra, venta…): 409',
    async relacion => {
      leerInsumo(insumo(Unit.KILOGRAM, '0'))
      historial({ [relacion]: 1 })

      await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({
        statusCode: 409,
        code: 'UNIDAD_CON_MOVIMIENTOS',
      })
      expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
    },
  )

  it('el candado lee el insumo y su historial DESPUÉS de tomar el candado del insumo', async () => {
    const { lockRecipeCostGraphsForRawMaterialUpdateV1 } = jest.requireMock('@/services/dashboard/recipe-cost-graph-lock')
    ;(lockRecipeCostGraphsForRawMaterialUpdateV1 as jest.Mock).mockImplementationOnce(async () => {
      orden.push('candado')
      return []
    })
    leerInsumo(insumo(Unit.KILOGRAM, '0'))
    historial({ movements: 1 })

    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({ statusCode: 409 })
    expect(orden).toEqual(['candado', 'lectura', 'historial'])
  })

  // 2. Lo que no se rompe
  it('la MISMA unidad con historial pasa (el editor siempre manda la unidad)', async () => {
    leerInsumo(insumo(Unit.KILOGRAM, '5'))
    historial({ movements: 1, batches: 1 })

    await updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.KILOGRAM, name: 'Harina fina' } as any, 'staff-1')

    expect(preguntoPorElHistorial()).toBe(false)
    expect(prisma.rawMaterial.update).toHaveBeenCalled()
  })

  it('sin unidad en la petición (sólo costo) con historial: pasa sin preguntar por el historial', async () => {
    leerInsumo(insumo(Unit.KILOGRAM, '-1'))
    historial({ movements: 1 })

    await updateRawMaterial(VENUE_ID, 'rm-1', { costPerUnit: 25 } as any, 'staff-1')

    expect(preguntoPorElHistorial()).toBe(false)
    expect(prisma.rawMaterial.update).toHaveBeenCalled()
  })

  it('el insumo que no existe sigue siendo 404 (antes que el candado de unidad)', async () => {
    await expect(updateRawMaterial(VENUE_ID, 'rm-1', { unit: Unit.GRAM } as any, 'staff-1')).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('unidadSePuedeCambiar y getRawMaterial.puedeCambiarUnidad (D40)', () => {
  it('existencia ≠ 0 contesta false sin consultar el historial', async () => {
    expect(await unidadSePuedeCambiar(prisma as any, VENUE_ID, { id: 'rm-1', currentStock: '-1' })).toBe(false)
    expect(preguntoPorElHistorial()).toBe(false)
  })

  it('getRawMaterial trae puedeCambiarUnidad con la misma regla', async () => {
    leerInsumo({ ...insumo(Unit.KILOGRAM, '0'), movements: [] })
    expect(await getRawMaterial(VENUE_ID, 'rm-1')).toMatchObject({ puedeCambiarUnidad: true })

    historial({ purchaseOrderItems: 1 })
    expect(await getRawMaterial(VENUE_ID, 'rm-1')).toMatchObject({ puedeCambiarUnidad: false })
  })

  it('getRawMaterial de un insumo que no existe sigue devolviendo null', async () => {
    expect(await getRawMaterial(VENUE_ID, 'rm-1')).toBeNull()
  })
})

describe('arquitectura: toda relación de RawMaterial está decidida (D40)', () => {
  it('cada relación del modelo está en RELACIONES_QUE_FIJAN_LA_UNIDAD o en RELACIONES_QUE_NO_FIJAN_LA_UNIDAD', () => {
    const schema = fs.readFileSync(path.join(__dirname, '../../../../prisma/schema.prisma'), 'utf8')
    const modelo = schema.match(/^model RawMaterial \{([\s\S]*?)^\}/m)![1]
    // Las relaciones de lista (`campo Modelo[]`) son las tablas que apuntan al insumo.
    const relaciones = [...modelo.matchAll(/^\s+(\w+)\s+[A-Z]\w*\[\]/gm)].map(m => m[1]).sort()
    const decididas = [...RELACIONES_QUE_FIJAN_LA_UNIDAD, ...RELACIONES_QUE_NO_FIJAN_LA_UNIDAD].sort()
    expect(relaciones).toEqual(decididas)
  })
})
