/**
 * «Lotes con importe», F1, T7 (hz:77bc0e80:D41): traslados entre sucursales (E11 salida, E12 recepción, E13 diferencia).
 *
 * Cada escritor tiene sus dos mitades:
 *  - apagado: la misma consulta de hoy (sin `valueDispatched` ni el importe del lote), el mismo `data` y los números de hoy
 *    (`cantidad × costo de la asignación`, sin redondear);
 *  - prendido: la salida guarda `valueDispatched`; la recepción y la diferencia valen su tramo de R3 (`V(c2) − V(c1)`), el lote
 *    destino guarda su parte (sin la que pagó deuda) y el costo del destino promedia con la tarifa de la asignación.
 *
 * El recorrido completo contra Postgres está en `tests/integration/inventory/lotesConImporte.traslados.integration.test.ts`.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { BatchStatus, InterVenueTransferVarianceReason, Prisma } from '@prisma/client'

import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { tramosFIFO } from '@/services/dashboard/interVenueTransfer.domain'
import {
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

const tx = {
  $queryRaw: jest.fn(),
  interVenueTransfer: { findFirst: jest.fn(), update: jest.fn() },
  interVenueTransferReceipt: { findUnique: jest.fn(), create: jest.fn() },
  interVenueTransferReceiptLine: { create: jest.fn() },
  interVenueTransferVarianceResolution: { findUnique: jest.fn(), create: jest.fn() },
  interVenueTransferVarianceLine: { create: jest.fn() },
  interVenueTransferItem: { update: jest.fn() },
  interVenueTransferAllocation: { create: jest.fn(), update: jest.fn() },
  stockBatch: { create: jest.fn(), update: jest.fn() },
  rawMaterialMovement: { create: jest.fn() },
  rawMaterial: { findUniqueOrThrow: async () => ({ negativeStockQuantity: null, negativeStockValue: null }), update: jest.fn() },
}

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { interVenueTransfer: { findFirst: jest.fn(), findUnique: jest.fn() }, stockBatch: { findMany: jest.fn() } },
}))
jest.mock('@/utils/serializableRetry', () => ({ withSerializableRetry: (fn: (t: unknown) => unknown) => fn(tx) }))
jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn().mockResolvedValue(true) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/costRecalculationTrigger.service', () => ({ recalcularRecetasDeInsumosSinEsperar: jest.fn() }))

const D = (v: Decimal.Value) => new Decimal(v)
const ORIGEN = 'venue-origen'
const DESTINO = 'venue-destino'
const T = 'transfer-1'
const ITEM = 'item-1'
const RM = 'rm-1'
const LOTE = 'lote-destino'

/** Lo que el `$queryRaw` mandó a la base, con los espacios normalizados. */
const sqlDe = (call: unknown[]) =>
  Prisma.sql(call[0] as unknown as readonly string[], ...(call.slice(1) as unknown[]))
    .sql.replace(/\s+/g, ' ')
    .trim()
const consultas = () => tx.$queryRaw.mock.calls.map(sqlDe)

let lotesBloqueados: unknown[] = []
let insumo: Record<string, unknown> = {}

beforeEach(() => {
  jest.clearAllMocks()
  lotesBloqueados = []
  insumo = { id: RM, currentStock: D(0), costPerUnit: D(10), avgCostPerUnit: D(10), unit: 'KILOGRAM', producedInHouse: false }
  ;(prisma.interVenueTransfer.findFirst as jest.Mock).mockResolvedValue({ sourceVenueId: ORIGEN, destinationVenueId: DESTINO })
  ;(prisma.interVenueTransfer.findUnique as jest.Mock).mockResolvedValue({ id: T })
  ;(prisma.stockBatch.findMany as jest.Mock).mockResolvedValue([])
  tx.$queryRaw.mockImplementation(async (...call: unknown[]) => {
    const sql = sqlDe(call)
    if (sql.includes('FROM "InterVenueTransfer"')) return [{ id: T }]
    if (sql.includes('FROM "StockBatch"')) return lotesBloqueados
    if (sql.includes('FROM "RawMaterial"')) return [insumo]
    throw new Error(`consulta inesperada: ${sql}`)
  })
  tx.interVenueTransferReceipt.findUnique.mockResolvedValue(null)
  tx.interVenueTransferReceipt.create.mockResolvedValue({ id: 'recibo-1', receivedAt: new Date() })
  tx.interVenueTransferVarianceResolution.findUnique.mockResolvedValue(null)
  tx.interVenueTransferVarianceResolution.create.mockResolvedValue({ id: 'resolucion-1' })
  tx.stockBatch.create.mockResolvedValue({ id: 'lote-nuevo' })
})

afterEach(() => fijarInterruptorDeLotes(null))

// ── tramosFIFO (dominio, puro) ────────────────────────────────────────────────

describe('tramosFIFO: dónde empieza el tramo de cada línea', () => {
  const asignaciones = [
    { id: 'a', quantityDispatched: 6, quantityReceived: 0 },
    { id: 'b', quantityDispatched: 4, quantityReceived: 0 },
  ]

  it('sin diferencia previa: las mismas líneas que allocateReceiptFIFO, cada una desde lo recibido', () => {
    expect(tramosFIFO([{ ...asignaciones[0], quantityReceived: 4 }, asignaciones[1]], 5, 0)).toEqual([
      { allocationId: 'a', quantity: D(2), desde: D(4) },
      { allocationId: 'b', quantity: D(3), desde: D(0) },
    ])
  })

  it('con diferencia en tránsito ya resuelta: el tramo empieza después de lo que el FIFO le atribuye a esa asignación', () => {
    // 1 perdido cae en A (0 a 1): recibir 4 va de 1 a 5.
    expect(tramosFIFO(asignaciones, 4, 1)).toEqual([{ allocationId: 'a', quantity: D(4), desde: D(1) }])
    // A ya recibió 4 y tiene 1 perdido atribuido: recibir 5 va en A de 5 a 6 y en B de 0 a 4.
    expect(tramosFIFO([{ ...asignaciones[0], quantityReceived: 4 }, asignaciones[1]], 5, 1)).toEqual([
      { allocationId: 'a', quantity: D(1), desde: D(5) },
      { allocationId: 'b', quantity: D(4), desde: D(0) },
    ])
    // La diferencia que se salta pasa de A (sin pendiente) a B.
    expect(tramosFIFO([{ ...asignaciones[0], quantityReceived: 6 }, asignaciones[1]], 1, 2)).toEqual([
      { allocationId: 'b', quantity: D(1), desde: D(2) },
    ])
  })

  it('rechaza lo mismo que allocateReceiptFIFO', () => {
    expect(() => tramosFIFO(asignaciones, 11, 0)).toThrow('La recepción supera la cantidad pendiente del traslado')
  })
})

// ── E11 · salida ─────────────────────────────────────────────────────────────

describe('E11 · salida (dispatchInterVenueTransfer)', () => {
  beforeEach(() => {
    insumo = { ...insumo, currentStock: D(3), costPerUnit: D('3.3333') }
    tx.interVenueTransfer.findFirst.mockResolvedValue({
      id: T,
      number: 'TR-1',
      status: 'APPROVED',
      dispatchIdempotencyKey: null,
      items: [{ id: ITEM, sourceRawMaterialId: RM, quantityRequested: D(1) }],
    })
  })
  const lote = { id: 'lote-origen', remainingQuantity: D(3), costPerUnit: D('3.3333'), receivedDate: new Date(0), expirationDate: null }
  const despachar = () => dispatchInterVenueTransfer(ORIGEN, T, { idempotencyKey: 'k', items: [{ itemId: ITEM, quantity: 1 }] }, 's')

  it('sin existencia suficiente: el mensaje dice el NOMBRE del insumo, no su id (hz:35560d5d:D6)', async () => {
    insumo = { ...insumo, name: 'Harina de trigo', currentStock: D('0.5') }
    lotesBloqueados = [lote]
    const error = await despachar().catch((e: Error) => e)
    expect((error as Error).message).toBe('Existencia insuficiente para despachar «Harina de trigo»')
    expect((error as Error).message).not.toContain(RM)
    expect(consultas().find(sql => sql.includes('FROM "RawMaterial"'))).toContain('SELECT id, name,')
    expect(tx.interVenueTransferAllocation.create).not.toHaveBeenCalled()
  })

  it('la existencia alcanza pero los lotes activos no: el mismo mensaje con el nombre, no el «Stock insuficiente» sin insumo (hz:35560d5d:D6)', async () => {
    insumo = { ...insumo, name: 'Harina de trigo', currentStock: D(5) }
    lotesBloqueados = [{ ...lote, remainingQuantity: D('0.5') }]
    const error = await despachar().catch((e: Error) => e)
    expect((error as Error).message).toBe('Existencia insuficiente para despachar «Harina de trigo»')
    expect(tx.interVenueTransferAllocation.create).not.toHaveBeenCalled()
  })

  it('apagado: la asignación lleva el data de hoy, sin valueDispatched', async () => {
    lotesBloqueados = [lote]
    await despachar()

    expect(tx.interVenueTransferAllocation.create.mock.calls[0][0].data).toEqual({
      itemId: ITEM,
      sourceBatchId: 'lote-origen',
      quantityDispatched: D(1),
      costPerUnit: D('3.3333'),
      sourceReceivedDate: new Date(0),
      expirationDate: null,
      allocationOrder: 0,
    })
    expect(tx.rawMaterialMovement.create.mock.calls[0][0].data.costImpact.toString()).toBe('-3.3333')
  })

  it('prendido: la asignación guarda lo que se llevó del lote de origen (R1), el mismo número que su movimiento', async () => {
    fijarInterruptorDeLotes(new Date())
    lotesBloqueados = [{ ...lote, remainingValue: D('10.00') }]
    await despachar()

    expect(tx.interVenueTransferAllocation.create.mock.calls[0][0].data.valueDispatched).toEqual(D('3.33'))
    expect(tx.rawMaterialMovement.create.mock.calls[0][0].data.costImpact.toString()).toBe('-3.33')
  })
})

// ── E12 · recepción ──────────────────────────────────────────────────────────

/** Un traslado de 3 kg despachados de una sola asignación; `asignacion` cambia lo recibido, el lote destino o el importe. */
function traslado(asignacion: Record<string, unknown> = {}, lineasDeDiferencia: unknown[] = []) {
  return {
    id: T,
    number: 'TR-1',
    status: 'IN_TRANSIT',
    items: [
      {
        id: ITEM,
        destinationRawMaterialId: RM,
        unit: 'KILOGRAM',
        quantityRequested: D(3),
        quantityDispatched: D(3),
        quantityReceived: D(0),
        quantityVarianceResolved: D(0),
        varianceLines: lineasDeDiferencia,
        allocations: [
          {
            id: 'asig-1',
            allocationOrder: 0,
            quantityDispatched: D(3),
            quantityReceived: D(0),
            costPerUnit: D('3.33333333'),
            expirationDate: null,
            destinationBatchId: null,
            ...asignacion,
          },
        ],
      },
    ],
  }
}
const recibir = (q: number) => receiveInterVenueTransfer(DESTINO, T, { idempotencyKey: 'k', items: [{ itemId: ITEM, quantity: q }] }, 's')
const incluyeAsignaciones = () => tx.interVenueTransfer.findFirst.mock.calls[0][0].include.items.include.allocations
const datosDelLote = () => tx.stockBatch.update.mock.calls.map(([{ data }]: any) => data)
const movimiento = () => tx.rawMaterialMovement.create.mock.calls[0][0].data
const insumoGuardado = () => tx.rawMaterial.update.mock.calls[0][0].data
const SQL_LOTES_DESTINO_HOY =
  'SELECT id, status, "expirationDate", "batchNumber" FROM "StockBatch" WHERE id IN (?) AND "venueId" = ? ORDER BY "receivedDate" ASC, id ASC FOR UPDATE'

describe('E12 · recepción (receiveInterVenueTransfer), apagado = hoy', () => {
  it('lote nuevo: la consulta de hoy, el lote sin importe y el costo de hoy (cantidad × costo, sin redondear)', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado())
    await recibir(3)

    expect(incluyeAsignaciones()).toEqual({ orderBy: { allocationOrder: 'asc' } })
    expect(tx.stockBatch.create.mock.calls[0][0].data).not.toHaveProperty('remainingValue')
    expect(tx.stockBatch.create.mock.calls[0][0].data.costPerUnit).toEqual(D('3.33333333'))
    expect(movimiento().costImpact.toString()).toBe('9.99999999')
    expect(insumoGuardado()).toEqual({ currentStock: D(3), costPerUnit: D('3.33333333'), avgCostPerUnit: D('3.33333333') })
  })

  it('lote destino que ya existe: el mismo candado de hoy y el mismo data', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ quantityReceived: D(1), destinationBatchId: LOTE }))
    lotesBloqueados = [{ id: LOTE, status: BatchStatus.ACTIVE, expirationDate: null, batchNumber: 'B-1' }]
    await recibir(2)

    expect(consultas().filter(s => s.includes('"StockBatch"'))).toEqual([SQL_LOTES_DESTINO_HOY])
    expect(datosDelLote()).toEqual([
      { initialQuantity: { increment: D(2) }, remainingQuantity: { increment: D(2) }, status: BatchStatus.ACTIVE, depletedAt: null },
    ])
    expect(movimiento().costImpact.toString()).toBe('6.66666666')
  })

  it('lote destino retenido: suma cantidad, sin importe, y el movimiento en cantidad 0 sin costo', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ quantityReceived: D(1), destinationBatchId: LOTE }))
    lotesBloqueados = [{ id: LOTE, status: BatchStatus.QUARANTINED, expirationDate: null, batchNumber: 'B-1' }]
    await recibir(2)

    expect(datosDelLote()).toEqual([{ initialQuantity: { increment: D(2) }, remainingQuantity: { increment: D(2) } }])
    expect(movimiento().quantity).toEqual(D(0))
    expect(movimiento()).not.toHaveProperty('costImpact')
  })

  it('un costo que a 8 decimales da 0 no se guarda (la guarda de hoy)', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ costPerUnit: D('0.000000001') }))
    await recibir(3)

    expect(insumoGuardado()).toEqual({ currentStock: D(3) })
  })
})

// La baja misma es la de la madrugada (`markExpiredBatches`): su recorrido completo está en la prueba de integración de la cabecera.
describe('E12 · lo que caducó en camino sale de la venta al recibirlo (hz:nube0000:na8087e3)', () => {
  const buscarVencidos = prisma.stockBatch.findMany as jest.Mock
  beforeEach(() => tx.interVenueTransfer.findFirst.mockResolvedValue(traslado()))

  it('corre esa baja sólo sobre los lotes de ESTA recepción y con lo vencido antes del día en que se recibió, también al repetirla', async () => {
    const recibo = { id: 'recibo-1', receivedAt: new Date('2026-12-21T05:30:00Z') } // 20-dic, 23:30 en México
    tx.interVenueTransferReceipt.create.mockResolvedValue(recibo)
    await recibir(3)
    // Días después, la misma petición: encuentra SU constancia, con el día de entonces.
    const { requestHash } = tx.interVenueTransferReceipt.create.mock.calls[0][0].data
    tx.interVenueTransferReceipt.findUnique.mockResolvedValue({ ...recibo, requestHash })
    await recibir(3)

    const suyos = {
      venueId: DESTINO,
      transferAllocationsIn: { some: { receiptLines: { some: { receiptId: 'recibo-1' } } } },
      status: BatchStatus.ACTIVE,
      expirationDate: { lt: new Date('2026-12-20T06:00:00Z') },
    }
    expect(buscarVencidos.mock.calls.map(([{ where }]) => where)).toEqual([suyos, suyos])
    expect(tx.interVenueTransferReceipt.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 si no se pudo leer la respuesta, la baja corre igual: lo recibido no se queda a la venta esperando otro intento', async () => {
    const orden: string[] = []
    ;(prisma.interVenueTransfer.findUnique as jest.Mock).mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      orden.push('lectura')
      throw new Error('un corte de un segundo')
    })
    buscarVencidos.mockImplementationOnce(async () => {
      orden.push('baja')
      return []
    })

    await expect(recibir(3)).rejects.toThrow('un corte de un segundo')

    // Una después de la otra: a la vez, el error de la lectura no tendría quién lo atrape mientras corre la baja.
    expect(orden).toEqual(['lectura', 'baja'])
  })

  it('si la base se cae en la baja y sigue caída, lo recibido vale: contesta igual y queda dicho en el log', async () => {
    buscarVencidos.mockImplementation(async () => {
      ;(prisma.interVenueTransfer.findUnique as jest.Mock).mockRejectedValue(new Error('sigue caída'))
      throw new Error('se cayó la base')
    })

    await expect(recibir(3)).resolves.toMatchObject({ id: T })
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('lo que llegó caducado'),
      expect.objectContaining({ transferId: T, error: 'se cayó la base' }),
    )
  })
})

describe('E12 · recepción, prendido = R3', () => {
  beforeEach(() => fijarInterruptorDeLotes(new Date()))

  it('pide valueDispatched y el lote nuevo nace con su tramo; el movimiento lleva lo mismo', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ valueDispatched: D('10.00') }))
    await recibir(1)

    expect(incluyeAsignaciones()).toEqual({ orderBy: { allocationOrder: 'asc' }, omit: { valueDispatched: false } })
    // V(1) = centavos(10 × 1 ÷ 3) = $3.33.
    expect(tx.stockBatch.create.mock.calls[0][0].data.remainingValue).toEqual(D('3.33'))
    expect(movimiento().costImpact).toEqual(D('3.33'))
    // El promedio usa la tarifa (10 ÷ 3), no el tramo en centavos: 3.33333333.
    expect(insumoGuardado()).toEqual({ currentStock: D(1), costPerUnit: D('3.33333333'), avgCostPerUnit: D('3.33333333') })
  })

  it('lote destino que ya existe: el candado trae su importe y le suma el tramo (de 1 a 3: $10.00 − $3.33)', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(
      traslado({ quantityReceived: D(1), destinationBatchId: LOTE, valueDispatched: D('10.00') }),
    )
    lotesBloqueados = [
      {
        id: LOTE,
        status: BatchStatus.ACTIVE,
        expirationDate: null,
        batchNumber: 'B-1',
        remainingQuantity: D(1),
        costPerUnit: D('3.33333333'),
        remainingValue: D('3.33'),
      },
    ]
    insumo = { ...insumo, currentStock: D(1), costPerUnit: D('3.33333333') }
    await recibir(2)

    expect(consultas().filter(s => s.includes('"StockBatch"'))).toEqual([
      SQL_LOTES_DESTINO_HOY.replace('"batchNumber" FROM', '"batchNumber", "remainingQuantity", "costPerUnit", "remainingValue" FROM'),
    ])
    expect(datosDelLote()).toEqual([
      {
        initialQuantity: { increment: D(2) },
        remainingQuantity: { increment: D(2) },
        status: BatchStatus.ACTIVE,
        depletedAt: null,
        remainingValue: D('10'),
      },
    ])
    expect(movimiento().costImpact).toEqual(D('6.67'))
  })

  it('lote destino sin importe (nació apagado): toma su importe inicial y le suma el tramo', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(
      traslado({ quantityReceived: D(1), destinationBatchId: LOTE, valueDispatched: D('10.00') }),
    )
    lotesBloqueados = [
      {
        id: LOTE,
        status: BatchStatus.ACTIVE,
        expirationDate: null,
        batchNumber: 'B-1',
        remainingQuantity: D(1),
        costPerUnit: D('3.33333333'),
        remainingValue: null,
      },
    ]
    await recibir(2)

    // centavos(1 × 3.33333333) = $3.33, más el tramo de $6.67.
    expect(datosDelLote()[0].remainingValue).toEqual(D('10'))
  })

  it('lote destino retenido: le suma su tramo sin deuda; el movimiento sigue en cantidad 0 y sin costo, como hoy', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(
      traslado({ quantityReceived: D(1), destinationBatchId: LOTE, valueDispatched: D('10.00') }),
    )
    lotesBloqueados = [
      {
        id: LOTE,
        status: BatchStatus.QUARANTINED,
        expirationDate: null,
        batchNumber: 'B-1',
        remainingQuantity: D(1),
        costPerUnit: D('3.33333333'),
        remainingValue: D('3.33'),
      },
    ]
    // Con el saldo en −5 el retenido tampoco paga deuda: está fuera de la venta.
    insumo = { ...insumo, currentStock: D(-5) }
    await recibir(2)

    expect(datosDelLote()).toEqual([
      { initialQuantity: { increment: D(2) }, remainingQuantity: { increment: D(2) }, remainingValue: D('10') },
    ])
    expect(movimiento().quantity).toEqual(D(0))
    expect(movimiento()).not.toHaveProperty('costImpact')
  })

  it('con el destino en −2: el movimiento lleva todo el tramo y el lote sólo lo que no pagó deuda (R2)', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ valueDispatched: D('10.00') }))
    insumo = { ...insumo, currentStock: D(-2), costPerUnit: D(5) }
    await recibir(3)

    expect(movimiento().costImpact).toEqual(D('10'))
    // Pagan deuda 2 de 3 kg: centavos(10 × 2 ÷ 3) = $6.67; al lote, $3.33.
    expect(tx.stockBatch.create.mock.calls[0][0].data).toMatchObject({ remainingQuantity: D(1), remainingValue: D('3.33') })
  })

  it('una asignación sin valueDispatched (despachada apagado): la regla de hoy, en centavos en el lote y el movimiento', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ valueDispatched: null }))
    await recibir(3)

    expect(tx.stockBatch.create.mock.calls[0][0].data.remainingValue).toEqual(D('10'))
    expect(movimiento().costImpact).toEqual(D('10'))
    // El promedio, el de hoy: el costo de la asignación.
    expect(insumoGuardado().costPerUnit).toEqual(D('3.33333333'))
  })

  it('la guarda del cero: con cantidad que entró con precio, un promedio que a 8 decimales da 0 se guarda como 0', async () => {
    // 3,000,000 mg por $0.01: la tarifa es 0.0000000033… por mg.
    tx.interVenueTransfer.findFirst.mockResolvedValue({
      ...traslado(),
      items: [
        {
          ...traslado().items[0],
          quantityRequested: D(3_000_000),
          quantityDispatched: D(3_000_000),
          allocations: [
            { ...traslado().items[0].allocations[0], quantityDispatched: D(3_000_000), costPerUnit: D(0), valueDispatched: D('0.01') },
          ],
        },
      ],
    })
    insumo = { ...insumo, costPerUnit: D('0.00001') }
    await recibir(1_000_000)

    expect(insumoGuardado()).toEqual({ currentStock: D(1_000_000), costPerUnit: D(0), avgCostPerUnit: D(0) })
  })

  it('todo lo que entra es gratis (valueDispatched = 0): se conserva el costo de antes, como hoy', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ costPerUnit: D(0), valueDispatched: D(0) }))
    await recibir(3)

    expect(tx.stockBatch.create.mock.calls[0][0].data.remainingValue).toEqual(D(0))
    expect(insumoGuardado()).toEqual({ currentStock: D(3), costPerUnit: D(10), avgCostPerUnit: D(10) })
  })
})

// ── E13 · diferencia en tránsito ─────────────────────────────────────────────

describe('E13 · diferencia en tránsito (resolveInterVenueTransferVariance)', () => {
  const perder = (q: number) =>
    resolveInterVenueTransferVariance(
      DESTINO,
      T,
      { idempotencyKey: 'k', items: [{ itemId: ITEM, quantity: q, reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }] },
      's',
    )
  const costoDeLaDiferencia = () => tx.interVenueTransferVarianceLine.create.mock.calls[0][0].data.costImpact

  it('apagado: la consulta de hoy y el costo de hoy (cantidad × costo de la asignación)', async () => {
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ quantityReceived: D(1) }))
    await perder(1)

    expect(incluyeAsignaciones()).toEqual({ orderBy: { allocationOrder: 'asc' } })
    expect(costoDeLaDiferencia().toString()).toBe('3.33333333')
  })

  it('prendido: el tramo que sigue a lo recibido y a la diferencia ya resuelta (de 2 a 3: $10.00 − $6.67)', async () => {
    fijarInterruptorDeLotes(new Date())
    tx.interVenueTransfer.findFirst.mockResolvedValue(
      traslado({ quantityReceived: D(1), valueDispatched: D('10.00') }, [
        { quantity: D(1), reason: InterVenueTransferVarianceReason.DAMAGED },
      ]),
    )
    await perder(1)

    expect(incluyeAsignaciones()).toEqual({ orderBy: { allocationOrder: 'asc' }, omit: { valueDispatched: false } })
    expect(costoDeLaDiferencia()).toEqual(D('3.33'))
  })

  it('prendido, asignación sin valueDispatched: el costo de hoy', async () => {
    fijarInterruptorDeLotes(new Date())
    tx.interVenueTransfer.findFirst.mockResolvedValue(traslado({ quantityReceived: D(1), valueDispatched: null }))
    await perder(1)

    expect(costoDeLaDiferencia().toString()).toBe('3.33333333')
  })
})
