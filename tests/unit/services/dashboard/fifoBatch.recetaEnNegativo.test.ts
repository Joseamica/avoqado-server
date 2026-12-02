/**
 * D14 (hz:ddfcd1d0:D14) — una venta por receta resta sus gramos SIEMPRE, aunque el sistema no tenga suficiente insumo.
 *
 * Decisión del founder (2-dic): «Sí, que reste». Mismo criterio que el 12-ago para los productos por pieza (Square-parity):
 * una venta cobrada es un hecho y el negativo es la señal de descuadre. Antes, `deductStockFIFOInTx` lanzaba «No active
 * batches» / «Insufficient stock», la receta entera se revertía, la línea del vale quedaba FAILED y esa venta no restaba
 * ningún gramo.
 *
 * Lo que se protege aquí:
 *   1. Con `faltanteEnNegativo` (sólo la venta lo prende) lo que los lotes cubren sale de los lotes como siempre y lo que
 *      falta sale con UN movimiento sin lote; el saldo queda en negativo.
 *   2. Sin la opción (merma, ajuste manual, conteo) TODO sigue igual: mismas excepciones, nada escrito.
 *   3. Cuando entra insumo con saldo negativo, el lote nuevo paga primero la deuda: así el saldo vuelve a ser la suma de
 *      los lotes activos y la siguiente venta toma del lote correcto.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { BatchStatus, RawMaterialMovementType } from '@prisma/client'

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { createStockBatch, deductStockFIFO, deductStockFIFOInTx, pagarDeudaAlEntrar } from '@/services/dashboard/fifoBatch.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { $transaction: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const VENUE = 'venue-1'
const RM = 'rm-1'

const lote = (id: string, restante: number, costo = 2) => ({
  id,
  batchNumber: `B-${id}`,
  remainingQuantity: new Decimal(restante),
  costPerUnit: new Decimal(costo),
  receivedDate: new Date('2026-01-01'),
  unit: 'GRAM',
})

function armarTx(opts: { saldo: number; lotes: ReturnType<typeof lote>[]; costoInsumo?: number }) {
  const insumo = {
    id: RM,
    venueId: VENUE,
    name: 'Carne',
    unit: 'GRAM',
    currentStock: new Decimal(opts.saldo),
    costPerUnit: new Decimal(opts.costoInsumo ?? 2),
  }
  return {
    rawMaterial: {
      findFirst: jest.fn().mockResolvedValue(insumo),
      update: jest.fn().mockResolvedValue(insumo),
    },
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
const saldoFinal = (tx: ReturnType<typeof armarTx>) => new Decimal(tx.rawMaterial.update.mock.calls[0][0].data.currentStock).toNumber()

describe('deductStockFIFOInTx — faltante en negativo (sólo venta)', () => {
  it('sin lotes y saldo 0: resta todo con UN movimiento sin lote y el saldo queda en negativo', async () => {
    const tx = armarTx({ saldo: 0, lotes: [], costoInsumo: 2.5 })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.USAGE, {
      reason: 'Sold 1x Hamburguesa',
      reference: 'order-1',
      createdBy: 'staff-1',
      postingLineId: 'line-1',
      faltanteEnNegativo: true,
    })

    const movs = movimientos(tx)
    expect(movs).toHaveLength(1)
    expect(movs[0]).toMatchObject({
      rawMaterialId: RM,
      venueId: VENUE,
      batchId: null,
      type: RawMaterialMovementType.USAGE,
      reason: 'Sold 1x Hamburguesa',
      reference: 'order-1',
      createdBy: 'staff-1',
      postingLineId: 'line-1',
    })
    expect(new Decimal(movs[0].quantity).toNumber()).toBe(-5)
    expect(new Decimal(movs[0].previousStock).toNumber()).toBe(0)
    expect(new Decimal(movs[0].newStock).toNumber()).toBe(-5)
    // Costo del faltante al costo vigente del insumo: −(5 × 2.5).
    expect(new Decimal(movs[0].costImpact).toNumber()).toBe(-12.5)
    expect(saldoFinal(tx)).toBe(-5)
    expect(tx.stockBatch.update).not.toHaveBeenCalled()
  })

  it('lotes que alcanzan parcialmente: parte por lotes (FIFO) + el resto sin lote, con saldos encadenados', async () => {
    const tx = armarTx({ saldo: 3, lotes: [lote('b1', 1, 2), lote('b2', 2, 3)], costoInsumo: 4 })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    const movs = movimientos(tx)
    expect(movs.map(m => m.batchId)).toEqual(['b1', 'b2', null])
    expect(movs.map(m => new Decimal(m.quantity).toNumber())).toEqual([-1, -2, -2])
    // La cadena previousStock[i] == newStock[i-1] no se rompe al cruzar el cero.
    expect(movs.map(m => [new Decimal(m.previousStock).toNumber(), new Decimal(m.newStock).toNumber()])).toEqual([
      [3, 2],
      [2, 0],
      [0, -2],
    ])
    // Los lotes conservan su propio costo; el faltante usa el costo vigente del insumo.
    expect(movs.map(m => new Decimal(m.costImpact).toNumber())).toEqual([-2, -6, -8])
    expect(saldoFinal(tx)).toBe(-2)
    // Ambos lotes quedaron agotados.
    expect(tx.stockBatch.update.mock.calls.map(([a]: any) => a.data.status)).toEqual([BatchStatus.DEPLETED, BatchStatus.DEPLETED])
  })

  it('el costo del faltante se redondea a 4 decimales', async () => {
    const tx = armarTx({ saldo: 0, lotes: [], costoInsumo: 0.0333 })

    await deductStockFIFOInTx(tx as any, VENUE, RM, new Decimal('0.123'), RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    // 0.123 × 0.0333 = 0.0040959 → 0.0041
    expect(new Decimal(movimientos(tx)[0].costImpact).toString()).toBe('-0.0041')
  })

  it('insumo con costo 0: el faltante se registra con costImpact null (costo desconocido, no «gratis»)', async () => {
    const tx = armarTx({ saldo: 0, lotes: [], costoInsumo: 0 })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    expect(movimientos(tx)[0].costImpact).toBeNull()
    expect(saldoFinal(tx)).toBe(-5)
  })

  it('un costo que no cabe en la columna (numeric 10,4) no tumba la venta: costImpact null', async () => {
    const tx = armarTx({ saldo: 0, lotes: [], costoInsumo: 500_000 })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    expect(movimientos(tx)[0].costImpact).toBeNull()
    // Queda a la vista: ese costo no llega al costo de ventas (Codex r1 #10).
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('fuera de rango'), expect.objectContaining({ costo: '2500000' }))
    expect(saldoFinal(tx)).toBe(-5)
  })

  it('lotes que alcanzan: idéntico a hoy, ningún movimiento sin lote', async () => {
    const tx = armarTx({ saldo: 10, lotes: [lote('b1', 10)] })

    await deductStockFIFOInTx(tx as any, VENUE, RM, 4, RawMaterialMovementType.USAGE, { faltanteEnNegativo: true })

    expect(movimientos(tx).map(m => m.batchId)).toEqual(['b1'])
    expect(saldoFinal(tx)).toBe(6)
  })
})

describe('deductStockFIFOInTx — sin la opción (merma, ajuste, conteo) todo sigue igual', () => {
  it('sin lotes sigue lanzando «No active batches» y no escribe nada', async () => {
    const tx = armarTx({ saldo: 0, lotes: [] })

    await expect(deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.SPOILAGE, {})).rejects.toThrow(
      /No active batches available/,
    )
    expect(tx.rawMaterialMovement.create).not.toHaveBeenCalled()
    expect(tx.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('lotes cortos siguen lanzando «Insufficient stock» y no escriben nada', async () => {
    const tx = armarTx({ saldo: 3, lotes: [lote('b1', 3)] })

    await expect(
      deductStockFIFOInTx(tx as any, VENUE, RM, 5, RawMaterialMovementType.COUNT, { faltanteEnNegativo: false }),
    ).rejects.toThrow(/Insufficient stock\. Needed: 5, Available: 3/)
    expect(tx.rawMaterialMovement.create).not.toHaveBeenCalled()
    expect(tx.stockBatch.update).not.toHaveBeenCalled()
    expect(tx.rawMaterial.update).not.toHaveBeenCalled()
  })
})

describe('deductStockFIFO (envoltorio con su propia tx) pasa la opción', () => {
  it('con faltanteEnNegativo resta aunque no haya lotes', async () => {
    const tx = armarTx({ saldo: 0, lotes: [] })
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(tx))

    await deductStockFIFO(VENUE, RM, 2, RawMaterialMovementType.USAGE, { reason: 'Modifier: Extra queso', faltanteEnNegativo: true })

    expect(movimientos(tx)).toHaveLength(1)
    expect(movimientos(tx)[0].batchId).toBeNull()
    expect(saldoFinal(tx)).toBe(-2)
  })

  it('sin la opción sigue lanzando', async () => {
    const tx = armarTx({ saldo: 0, lotes: [] })
    ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(tx))

    await expect(deductStockFIFO(VENUE, RM, 2, RawMaterialMovementType.ADJUSTMENT, {})).rejects.toThrow(/No active batches/)
  })
})

describe('pagarDeudaAlEntrar — lo que entra paga primero la deuda', () => {
  const caso = (saldo: number, entra: number) => {
    const r = pagarDeudaAlEntrar(new Decimal(saldo), new Decimal(entra))
    return { pagado: r.pagado.toNumber(), quedaEnLote: r.quedaEnLote.toNumber(), agotado: r.agotado }
  }

  it('saldo −2, entran 10 → paga 2, quedan 8 en el lote', () => {
    expect(caso(-2, 10)).toEqual({ pagado: 2, quedaEnLote: 8, agotado: false })
  })
  it('saldo −2, entra 1 → paga 1, el lote queda en 0 (agotado)', () => {
    expect(caso(-2, 1)).toEqual({ pagado: 1, quedaEnLote: 0, agotado: true })
  })
  it('saldo −2, entran 2 → paga justo la deuda, lote en 0', () => {
    expect(caso(-2, 2)).toEqual({ pagado: 2, quedaEnLote: 0, agotado: true })
  })
  it('saldo 0 o positivo → no hay deuda, el lote queda completo', () => {
    expect(caso(0, 5)).toEqual({ pagado: 0, quedaEnLote: 5, agotado: false })
    expect(caso(7, 5)).toEqual({ pagado: 0, quedaEnLote: 5, agotado: false })
  })
})

describe('createStockBatch — el lote nuevo paga la deuda leyendo el saldo bajo candado', () => {
  function armarTxEntrada(saldo: number) {
    const insumo = { id: RM, venueId: VENUE, name: 'Carne', unit: 'GRAM', currentStock: new Decimal(999) }
    return {
      rawMaterial: { findFirst: jest.fn().mockResolvedValue(insumo) },
      stockBatch: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'lote-nuevo', ...data })),
      },
      // El saldo «de verdad» sale del SELECT … FOR UPDATE, no de la lectura sin candado de arriba (999).
      $queryRaw: jest.fn().mockResolvedValue([{ currentStock: new Decimal(saldo) }]),
    }
  }
  const creado = (tx: any) => tx.stockBatch.create.mock.calls[0][0].data
  const entrada = { quantity: 10, unit: 'GRAM' as any, costPerUnit: 3, receivedDate: new Date('2026-12-02') }

  it('entra un lote de 10 con saldo −2 → el lote queda con 8 (ACTIVE); initialQuantity sigue en 10', async () => {
    const tx = armarTxEntrada(-2)

    await createStockBatch(VENUE, RM, entrada, 'staff-1', tx as any, { skipAudit: true })

    const sql = (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?')
    expect(sql).toMatch(/FROM "RawMaterial"/)
    expect(sql).toMatch(/FOR UPDATE/)
    expect(new Decimal(creado(tx).initialQuantity).toNumber()).toBe(10)
    expect(new Decimal(creado(tx).remainingQuantity).toNumber()).toBe(8)
    expect(creado(tx).status).toBe(BatchStatus.ACTIVE)
    expect(creado(tx).depletedAt).toBeUndefined()
  })

  it('entra 1 con saldo −2 → el lote nace en 0 y DEPLETED, con depletedAt', async () => {
    const tx = armarTxEntrada(-2)

    await createStockBatch(VENUE, RM, { ...entrada, quantity: 1 }, 'staff-1', tx as any, { skipAudit: true })

    expect(new Decimal(creado(tx).initialQuantity).toNumber()).toBe(1)
    expect(new Decimal(creado(tx).remainingQuantity).toNumber()).toBe(0)
    expect(creado(tx).status).toBe(BatchStatus.DEPLETED)
    expect(creado(tx).depletedAt).toBeInstanceOf(Date)
  })

  it('saldo positivo → el lote queda completo, como hoy', async () => {
    const tx = armarTxEntrada(4)

    await createStockBatch(VENUE, RM, entrada, 'staff-1', tx as any, { skipAudit: true })

    expect(new Decimal(creado(tx).remainingQuantity).toNumber()).toBe(10)
    expect(creado(tx).status).toBe(BatchStatus.ACTIVE)
  })

  it('la deuda se paga en la unidad del insumo (1 KG que entra a un insumo en GRAM con saldo −300 g deja 700 g)', async () => {
    const tx = armarTxEntrada(-300)

    await createStockBatch(VENUE, RM, { ...entrada, quantity: 1, unit: 'KILOGRAM' as any }, 'staff-1', tx as any, { skipAudit: true })

    expect(new Decimal(creado(tx).initialQuantity).toNumber()).toBe(1000)
    expect(new Decimal(creado(tx).remainingQuantity).toNumber()).toBe(700)
  })
})
