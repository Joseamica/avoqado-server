/**
 * «Lotes con importe», F1, T3 (hz:77bc0e80:D41): toda SALIDA de un lote (venta por receta, merma, ajuste que quita, conteo que
 * baja, deshacer producción) pasa por R1 (`tomarDelLote`) con el interruptor prendido, y sigue EXACTAMENTE como hoy apagado.
 *
 * Cada caso tiene sus dos mitades:
 *  - apagado: el mismo SQL de hoy, el mismo `data` del lote (sin la columna nueva) y el `costImpact` de hoy (`q × costo`, sin
 *    redondear a centavos);
 *  - prendido: el SQL trae el importe del lote, el lote guarda lo que le queda (`RV − tomado`) y el movimiento lleva `−tomado`.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma, RawMaterialMovementType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { allocateStockFIFO, calculateFIFOAllocations, deductStockFIFO, deductStockFIFOInTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { $transaction: jest.fn(), stockBatch: { findMany: jest.fn() } },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const VENUE = 'venue-1'
const RM = 'rm-1'
const D = (v: Decimal.Value) => new Decimal(v)

const lote = (id: string, restante: Decimal.Value, costo: Decimal.Value, importe?: Decimal.Value | null) => ({
  id,
  batchNumber: `B-${id}`,
  remainingQuantity: D(restante),
  costPerUnit: D(costo),
  receivedDate: new Date('2026-01-01'),
  unit: 'KILOGRAM',
  ...(importe === undefined ? {} : { remainingValue: importe === null ? null : D(importe) }),
})

function armarTx(opts: { saldo: Decimal.Value; lotes: ReturnType<typeof lote>[]; costoInsumo?: Decimal.Value }) {
  const insumo = {
    id: RM,
    venueId: VENUE,
    name: 'Harina',
    unit: 'KILOGRAM',
    currentStock: D(opts.saldo),
    costPerUnit: D(opts.costoInsumo ?? 2),
  }
  return {
    rawMaterial: { findFirst: jest.fn().mockResolvedValue(insumo), update: jest.fn().mockResolvedValue(insumo) },
    stockBatch: { update: jest.fn().mockResolvedValue({}) },
    rawMaterialMovement: {
      create: jest
        .fn()
        .mockImplementation(({ data }: any) => Promise.resolve({ ...data, batch: data.batchId ? { batchNumber: 'B' } : null })),
    },
    $queryRaw: jest.fn().mockResolvedValue(opts.lotes),
  }
}

const movimientos = (tx: ReturnType<typeof armarTx>) => tx.rawMaterialMovement.create.mock.calls.map(([{ data }]: any) => data)
const datosDelLote = (tx: ReturnType<typeof armarTx>) => tx.stockBatch.update.mock.calls.map(([{ data }]: any) => data)
/** El SQL que de verdad sale (con los fragmentos anidados ya pegados), como lo arma Prisma. */
const sqlEmitido = (tx: ReturnType<typeof armarTx>) => {
  const [strings, ...values] = tx.$queryRaw.mock.calls[0]
  return Prisma.sql(strings, ...values).sql
}

/** El SQL del candado FIFO de HOY, al pie de la letra (`lockBatchesForAllocation`). */
const SQL_DE_HOY = `
    SELECT
      id,
      "remainingQuantity",
      "costPerUnit",
      "receivedDate",
      "batchNumber",
      unit
    FROM "StockBatch"
    WHERE "rawMaterialId" = ?
      AND "venueId" = ?
      AND status = 'ACTIVE'
      AND "remainingQuantity" > 0
    ORDER BY "receivedDate" ASC, id ASC
    FOR UPDATE NOWAIT
  `

afterEach(() => {
  fijarInterruptorDeLotes(null)
  jest.clearAllMocks()
})

describe('calculateFIFOAllocations — R1 por lote', () => {
  const lotes = [lote('a', 1, '2.5', '2.50'), lote('b', 10, '3.75', '37.50')]

  it('apagado: lo de hoy (q × costo sin redondear) y sin importe que escribir', () => {
    const r = calculateFIFOAllocations([lote('a', 3, '3.3333', '10.00')], 1, false)
    expect(r.allocations[0].costImpact.toString()).toBe('3.3333')
    expect(r.allocations[0].remainingAfter.toString()).toBe('2')
    expect(r.allocations[0].remainingValue).toBeNull()
  })

  it('prendido: cada lote se lleva su parte en centavos y el que se vacía se lleva lo que le queda', () => {
    const r = calculateFIFOAllocations(lotes, 5, true)
    expect(
      r.allocations.map(a => [a.batchId, a.quantityToDeduct.toString(), a.costImpact.toString(), a.remainingValue?.toString()]),
    ).toEqual([
      ['a', '1', '2.5', '0'],
      ['b', '4', '15', '22.5'],
    ])
    expect(r.remainingToAllocate.toString()).toBe('0')
  })

  it('prendido: 1 de 3 kg con $10.00 se lleva $3.33 y deja $6.67', () => {
    const [a] = calculateFIFOAllocations([lote('a', 3, '3.3333', '10.00')], 1, true).allocations
    expect([a.costImpact.toString(), a.remainingValue?.toString()]).toEqual(['3.33', '6.67'])
  })

  it('prendido: un lote nulo guarda primero su importe inicial (RQ × costo en centavos) y luego aplica R1', () => {
    const [a] = calculateFIFOAllocations([lote('a', 3, '3.3333', null)], 1, true).allocations
    // importe inicial = centavos(3 × 3.3333) = $10.00
    expect([a.costImpact.toString(), a.remainingValue?.toString()]).toEqual(['3.33', '6.67'])
  })
})

describe('deductStockFIFOInTx — apagado = hoy', () => {
  it('mismo SQL, mismo data del lote (sin la columna nueva) y el costImpact de hoy', async () => {
    const tx = armarTx({ saldo: 3, lotes: [lote('a', 3, '3.3333')] })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 1, RawMaterialMovementType.USAGE, { reason: 'venta' })

    expect(sqlEmitido(tx)).toBe(SQL_DE_HOY)
    expect(datosDelLote(tx)).toEqual([{ remainingQuantity: D(2), status: 'ACTIVE', depletedAt: undefined }])
    expect(movimientos(tx)[0].costImpact.toString()).toBe('-3.3333')
  })

  it('faltante sin lote a 4 decimales: 0.333 kg a $10.005 lleva −3.3317', async () => {
    const tx = armarTx({ saldo: 0, lotes: [], costoInsumo: '10.005' })

    await deductStockFIFOInTx(tx as any, VENUE, RM, D('0.333'), RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    expect(movimientos(tx)[0].costImpact.toString()).toBe('-3.3317')
  })

  it('faltante con costo exacto (deshacer producción) a 4 decimales', async () => {
    const tx = armarTx({ saldo: 1, lotes: [lote('corrida', 1, '4', '4.00')] })

    await deductStockFIFOInTx(tx as any, VENUE, RM, D('1.333'), RawMaterialMovementType.ADJUSTMENT, {
      faltanteEnNegativo: true,
      primeroElLote: 'corrida',
      costoDelFaltantePorUnidad: new Prisma.Decimal('10.005'),
    })

    expect(movimientos(tx).map(m => m.costImpact.toString())).toEqual(['-4', '-3.3317'])
    expect(datosDelLote(tx)[0]).not.toHaveProperty('remainingValue')
  })
})

describe('deductStockFIFOInTx — prendido = R1', () => {
  beforeEach(() => fijarInterruptorDeLotes(new Date()))

  it('el candado trae el importe; el lote guarda lo que le queda y el movimiento lleva −tomado', async () => {
    const tx = armarTx({ saldo: 11, lotes: [lote('a', 1, '2.5', '2.50'), lote('b', 10, '3.75', '37.50')] })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.SPOILAGE, { reason: 'merma' })

    expect(sqlEmitido(tx)).toContain('unit, "remainingValue"')
    expect(datosDelLote(tx)).toEqual([
      { remainingQuantity: D(0), status: 'DEPLETED', depletedAt: expect.any(Date), remainingValue: D('0') },
      { remainingQuantity: D(6), status: 'ACTIVE', depletedAt: undefined, remainingValue: D('22.5') },
    ])
    expect(movimientos(tx).map(m => m.costImpact.toString())).toEqual(['-2.5', '-15'])
  })

  it('el FEFO (merma por caducidad) también trae el importe', async () => {
    const tx = armarTx({ saldo: 3, lotes: [lote('a', 3, '3.3333', '10.00')] })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 3, RawMaterialMovementType.SPOILAGE, {}, 'FEFO')

    expect(sqlEmitido(tx)).toContain('unit, "remainingValue"')
    expect(datosDelLote(tx)[0].remainingValue).toEqual(D(0))
    expect(movimientos(tx)[0].costImpact.toString()).toBe('-10')
  })

  it('faltante sin lote en centavos: 0.333 kg a $10.005 lleva −$3.33', async () => {
    const tx = armarTx({ saldo: 0, lotes: [], costoInsumo: '10.005' })

    await deductStockFIFOInTx(tx as any, VENUE, RM, D('0.333'), RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    expect(movimientos(tx)[0].costImpact.toString()).toBe('-3.33')
  })

  it('el faltante sigue nulo donde hoy es nulo: sin costo válido o fuera de rango', async () => {
    const sinCosto = armarTx({ saldo: 0, lotes: [], costoInsumo: 0 })
    await deductStockFIFOInTx(sinCosto as any, VENUE, RM, 1, RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })
    expect(movimientos(sinCosto)[0].costImpact).toBeNull()

    const enorme = armarTx({ saldo: 0, lotes: [], costoInsumo: '2000000' })
    await deductStockFIFOInTx(enorme as any, VENUE, RM, 1, RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })
    expect(movimientos(enorme)[0].costImpact).toBeNull()
  })

  it('deshacer producción: sale primero del lote de la corrida con R1 y su faltante al costo exacto, en centavos', async () => {
    const tx = armarTx({ saldo: 4, lotes: [lote('viejo', 3, '1', '3.00'), lote('corrida', 1, '3.3333', '3.33')] })

    // 1 de la corrida + 3 del viejo + 0.333 sin lote (0.333 × $10.005 = $3.331665 → $3.33)
    await deductStockFIFOInTx(tx as any, VENUE, RM, D('4.333'), RawMaterialMovementType.ADJUSTMENT, {
      faltanteEnNegativo: true,
      primeroElLote: 'corrida',
      costoDelFaltantePorUnidad: new Prisma.Decimal('10.005'),
    })

    expect(movimientos(tx).map(m => [m.batchId, m.costImpact.toString()])).toEqual([
      ['corrida', '-3.33'],
      ['viejo', '-3'],
      [null, '-3.33'],
    ])
    expect(datosDelLote(tx).map(d => d.remainingValue)).toEqual([D(0), D(0)])
  })
})

describe('allocateStockFIFO (L4, lector de prueba) — da lo mismo que la salida real', () => {
  it('apagado: lo de hoy y sin pedir la columna', async () => {
    ;(prisma.stockBatch.findMany as jest.Mock).mockResolvedValue([lote('a', 3, '3.3333')])

    const [a] = await allocateStockFIFO(VENUE, RM, 1)

    expect(a.costImpact.toString()).toBe('3.3333')
    expect((prisma.stockBatch.findMany as jest.Mock).mock.calls[0][0]).not.toHaveProperty('omit')
  })

  it('prendido: pide el importe y reparte con R1', async () => {
    fijarInterruptorDeLotes(new Date())
    ;(prisma.stockBatch.findMany as jest.Mock).mockResolvedValue([lote('a', 3, '3.3333', '10.00')])

    const [a] = await allocateStockFIFO(VENUE, RM, 1)

    expect(a.costImpact.toString()).toBe('3.33')
    expect((prisma.stockBatch.findMany as jest.Mock).mock.calls[0][0].omit).toEqual({ remainingValue: false })
  })
})

describe('reintento de la transacción (40001 / 40P01): el resultado es el mismo que sin reintento', () => {
  it('prendido: la vuelta que se deshace y la que queda escriben el mismo importe y el mismo costo', async () => {
    fijarInterruptorDeLotes(new Date())
    const intentos: ReturnType<typeof armarTx>[] = []
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cuerpo: (tx: any) => Promise<unknown>) => {
      // Cada intento ve la base como estaba (la vuelta anterior se deshizo): mismo saldo y mismos lotes.
      const tx = armarTx({ saldo: 3, lotes: [lote('L1', '3', '3.3333', '10.00')] })
      intentos.push(tx)
      const resultado = await cuerpo(tx)
      if (intentos.length === 1) throw Object.assign(new Error('could not serialize access'), { code: 'P2034' })
      return resultado
    })

    await deductStockFIFO(VENUE, RM, 1, RawMaterialMovementType.USAGE, { reason: 'venta' })

    expect(intentos).toHaveLength(2)
    const [deshecho, quedo] = intentos
    expect(datosDelLote(quedo)).toEqual(datosDelLote(deshecho))
    expect(movimientos(quedo).map(m => m.costImpact.toString())).toEqual(['-3.33'])
    expect(movimientos(quedo).map(m => m.costImpact.toString())).toEqual(movimientos(deshecho).map(m => m.costImpact.toString()))
    expect(datosDelLote(quedo)[0].remainingValue).toEqual(D('6.67'))
  })
})
