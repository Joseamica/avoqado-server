/**
 * «Lotes con importe», F1, T4 (hz:77bc0e80:D41): caducar (E5), retener (E6) y liberar (E7) sacan o regresan un lote ENTERO de la
 * venta sin pasar por la salida FIFO.
 *
 * Cada escritor tiene sus dos mitades:
 *  - apagado: la misma relectura de hoy (mismo `select`), el mismo `data` del lote y el `costImpact` de hoy (`RQ × costo`);
 *  - prendido: la relectura bajo el candado trae el importe; caducar y retener sacan TODO el importe en venta (el lote lo conserva
 *    como registro y, si no lo tenía, lo guarda) y liberar lo regresa todo, partido con R2 si paga deuda.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { BatchStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    stockBatch: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    rawMaterial: {
      findUnique: jest.fn(),
      findUniqueOrThrow: async () => ({ negativeStockQuantity: null, negativeStockValue: null }),
      update: jest.fn(),
    },
    rawMaterialMovement: { create: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
  },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const m = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock; $queryRaw: jest.Mock }
const D = (v: Decimal.Value) => new Decimal(v)

const VENUE = 'venue-1'
const RM = 'rm-1'
const BATCH = 'batch-1'
const AYER = new Date(Date.now() - 86_400_000)
const EN_UN_MES = new Date(Date.now() + 30 * 86_400_000)

/** El lote de la lectura de entrada (fuera del candado): 3 kg a $3.3333 el kilo. */
const lote = (over: Record<string, unknown> = {}) => ({
  id: BATCH,
  venueId: VENUE,
  rawMaterialId: RM,
  batchNumber: 'B-1',
  unit: 'KILOGRAM',
  costPerUnit: D('3.3333'),
  status: BatchStatus.ACTIVE,
  ...over,
})

let saldo: Decimal.Value = 3

beforeEach(() => {
  jest.clearAllMocks()
  saldo = 3
  m.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) =>
    cb({ stockBatch: m.stockBatch, rawMaterial: m.rawMaterial, rawMaterialMovement: m.rawMaterialMovement, $queryRaw: m.$queryRaw }),
  )
  // `leerSaldoConCandado` y `bloquearLotesSinEsperar` van por `$queryRaw`: el saldo bajo candado.
  m.$queryRaw.mockImplementation(async () => [{ currentStock: D(saldo) }])
  m.stockBatch.updateMany.mockResolvedValue({ count: 1 })
  m.stockBatch.update.mockImplementation(async ({ data }: any) => ({ ...lote(), ...data }))
  m.rawMaterial.findUnique.mockResolvedValue({ id: RM, currentStock: D(3) })
  m.rawMaterial.update.mockImplementation(async () => ({ currentStock: D(0) }))
  m.rawMaterialMovement.create.mockResolvedValue({})
})

afterEach(() => fijarInterruptorDeLotes(null))

const relectura = () => m.stockBatch.findUnique.mock.calls[0][0]
const datosDelLote = () => m.stockBatch.update.mock.calls.map(([{ data }]: any) => data)
const costo = () => m.rawMaterialMovement.create.mock.calls[0][0].data.costImpact.toString()

describe('E5 · caducar (markExpiredBatches)', () => {
  beforeEach(() => m.stockBatch.findMany.mockResolvedValue([lote()]))

  it('apagado: la relectura de hoy, ningún update del lote y el costo de hoy (RQ × costo)', async () => {
    m.stockBatch.findUnique.mockResolvedValue({ remainingQuantity: D(3) })

    await markExpiredBatches(VENUE)

    expect(relectura()).toEqual({ where: { id: BATCH }, select: { remainingQuantity: true } })
    expect(m.stockBatch.findMany.mock.calls[0][0].select).not.toHaveProperty('remainingValue')
    expect(m.stockBatch.update).not.toHaveBeenCalled()
    expect(costo()).toBe('-9.9999')
  })

  it('prendido: la relectura trae el importe; la merma lleva todo el importe y el lote lo conserva', async () => {
    fijarInterruptorDeLotes(new Date())
    m.stockBatch.findUnique.mockResolvedValue({ remainingQuantity: D(3), remainingValue: D('10.00'), costPerUnit: D('3.3333') })

    await markExpiredBatches(VENUE)

    expect(relectura()).toEqual({
      where: { id: BATCH },
      select: { remainingQuantity: true, remainingValue: true, costPerUnit: true },
    })
    // Ya guardaba su importe: no se reescribe (ni se pone en cero).
    expect(m.stockBatch.update).not.toHaveBeenCalled()
    expect(costo()).toBe('-10')
  })

  it('prendido: un lote sin importe guarda su importe inicial (centavos de RQ × costo) y sale con él', async () => {
    fijarInterruptorDeLotes(new Date())
    m.stockBatch.findUnique.mockResolvedValue({ remainingQuantity: D(3), remainingValue: null, costPerUnit: D('3.3333') })

    await markExpiredBatches(VENUE)

    expect(datosDelLote()).toEqual([{ remainingValue: D('10') }])
    expect(costo()).toBe('-10')
  })
})

describe('E6 · retener (quarantineBatch)', () => {
  beforeEach(() => m.stockBatch.findFirst.mockResolvedValue(lote()))

  it('apagado: la relectura de hoy, el mismo data del lote y el costo de hoy', async () => {
    m.stockBatch.findUnique.mockResolvedValue({ remainingQuantity: D(3), status: BatchStatus.ACTIVE })

    await quarantineBatch(VENUE, BATCH, 'Empaque roto')

    expect(relectura()).toEqual({ where: { id: BATCH }, select: { remainingQuantity: true, status: true } })
    expect(datosDelLote()).toEqual([{ status: BatchStatus.QUARANTINED }])
    expect(costo()).toBe('-9.9999')
  })

  it('prendido: sale todo el importe y el lote lo conserva como registro', async () => {
    fijarInterruptorDeLotes(new Date())
    m.stockBatch.findUnique.mockResolvedValue({
      remainingQuantity: D(3),
      status: BatchStatus.ACTIVE,
      remainingValue: D('10.00'),
      costPerUnit: D('3.3333'),
    })

    await quarantineBatch(VENUE, BATCH, 'Empaque roto')

    expect(relectura()).toEqual({
      where: { id: BATCH },
      select: { remainingQuantity: true, status: true, remainingValue: true, costPerUnit: true },
    })
    expect(datosDelLote()).toEqual([{ status: BatchStatus.QUARANTINED }])
    expect(costo()).toBe('-10')
  })

  it('prendido: un lote sin importe lo guarda en el mismo update, para que liberar lo encuentre', async () => {
    fijarInterruptorDeLotes(new Date())
    m.stockBatch.findUnique.mockResolvedValue({
      remainingQuantity: D(3),
      status: BatchStatus.ACTIVE,
      remainingValue: null,
      costPerUnit: D('3.3333'),
    })

    await quarantineBatch(VENUE, BATCH, 'Empaque roto')

    expect(datosDelLote()).toEqual([{ status: BatchStatus.QUARANTINED, remainingValue: D('10') }])
    expect(costo()).toBe('-10')
  })

  it('prendido: un lote ya agotado no se mueve ni guarda importe', async () => {
    fijarInterruptorDeLotes(new Date())
    m.stockBatch.findUnique.mockResolvedValue({
      remainingQuantity: D(0),
      status: BatchStatus.DEPLETED,
      remainingValue: null,
      costPerUnit: D('3.3333'),
    })

    await quarantineBatch(VENUE, BATCH, 'Revisión')

    expect(datosDelLote()).toEqual([{ status: BatchStatus.QUARANTINED }])
    expect(m.rawMaterialMovement.create).not.toHaveBeenCalled()
  })
})

describe('E7 · liberar (releaseBatchFromQuarantine)', () => {
  beforeEach(() => m.stockBatch.findFirst.mockResolvedValue(lote({ status: BatchStatus.QUARANTINED })))

  const retenido = (over: Record<string, unknown> = {}) => ({
    remainingQuantity: D(3),
    expirationDate: EN_UN_MES,
    status: BatchStatus.QUARANTINED,
    ...over,
  })

  it('apagado: la relectura de hoy, el mismo data y el costo de hoy (sin deuda)', async () => {
    saldo = 0
    m.stockBatch.findUnique.mockResolvedValue(retenido())

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Certificado recibido')

    expect(relectura()).toEqual({ where: { id: BATCH }, select: { remainingQuantity: true, expirationDate: true, status: true } })
    expect(datosDelLote()).toEqual([{ status: BatchStatus.ACTIVE }])
    expect(costo()).toBe('9.9999')
  })

  it('apagado: con deuda, el mismo data de hoy (sin importe) y el costo de hoy', async () => {
    saldo = -2
    m.stockBatch.findUnique.mockResolvedValue(retenido())

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Certificado recibido')

    expect(datosDelLote()).toEqual([
      { status: BatchStatus.ACTIVE },
      { remainingQuantity: D(1), status: BatchStatus.ACTIVE, depletedAt: null },
    ])
    expect(costo()).toBe('9.9999')
  })

  it('prendido: sin deuda la entrada lleva todo el importe guardado y el lote se queda con él', async () => {
    fijarInterruptorDeLotes(new Date())
    saldo = 0
    m.stockBatch.findUnique.mockResolvedValue(retenido({ remainingValue: D('10.00'), costPerUnit: D('3.3333') }))

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Certificado recibido')

    expect(relectura()).toEqual({
      where: { id: BATCH },
      select: { remainingQuantity: true, expirationDate: true, status: true, remainingValue: true, costPerUnit: true, priceMissing: true },
    })
    expect(datosDelLote()).toEqual([{ status: BatchStatus.ACTIVE }])
    expect(costo()).toBe('10')
  })

  it('prendido: con el saldo en −2, R2 parte el importe: $6.67 pagan la deuda y el lote queda con 1 kg y $3.33', async () => {
    fijarInterruptorDeLotes(new Date())
    saldo = -2
    m.stockBatch.findUnique.mockResolvedValue(retenido({ remainingValue: D('10.00'), costPerUnit: D('3.3333') }))

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Certificado recibido')

    expect(datosDelLote()).toEqual([
      { status: BatchStatus.ACTIVE },
      { remainingQuantity: D(1), status: BatchStatus.ACTIVE, depletedAt: null, remainingValue: D('3.33') },
    ])
    expect(costo()).toBe('10')
  })

  it('prendido: si la deuda se lo come todo, el lote queda agotado con $0', async () => {
    fijarInterruptorDeLotes(new Date())
    saldo = -5
    m.stockBatch.findUnique.mockResolvedValue(retenido({ remainingValue: D('10.00'), costPerUnit: D('3.3333') }))

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Certificado recibido')

    expect(datosDelLote()[1]).toEqual({
      remainingQuantity: D(0),
      status: BatchStatus.DEPLETED,
      depletedAt: expect.any(Date),
      remainingValue: D(0),
    })
    expect(costo()).toBe('10')
  })

  it('prendido: un lote retenido sin importe entra con su importe inicial y lo guarda', async () => {
    fijarInterruptorDeLotes(new Date())
    saldo = 0
    m.stockBatch.findUnique.mockResolvedValue(retenido({ remainingValue: null, costPerUnit: D('3.3333') }))

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Certificado recibido')

    expect(datosDelLote()).toEqual([{ status: BatchStatus.ACTIVE, remainingValue: D('10') }])
    expect(costo()).toBe('10')
  })

  it('prendido: un lote que caducó mientras estaba retenido no regresa ni mueve dinero', async () => {
    fijarInterruptorDeLotes(new Date())
    m.stockBatch.findUnique.mockResolvedValue(retenido({ expirationDate: AYER, remainingValue: D('10.00'), costPerUnit: D('3.3333') }))

    await releaseBatchFromQuarantine(VENUE, BATCH, 'Ya se revisó')

    expect(datosDelLote()).toEqual([{ status: BatchStatus.EXPIRED }])
    expect(m.rawMaterialMovement.create).not.toHaveBeenCalled()
  })
})
