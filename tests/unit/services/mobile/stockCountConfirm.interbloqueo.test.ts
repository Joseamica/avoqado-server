/**
 * confirmStockCount — una línea que Postgres elige como víctima de un bloqueo mutuo (40P01) se repite sola (hz:7dc9092c:D16).
 *
 * Decisión de familia 1 (candados de inventario, 3-dic, «A»): toda transacción que mueve inventario repite sola el 40P01. La
 * línea de insumo sólo repetía 40001/55P03 y la de producto no repetía nada: la ENCARGADA veía que la línea fallaba y tenía que
 * confirmar otra vez. Aquí el doble de la base aborta la transacción de la línea DESPUÉS de que trabajó (como Postgres) y se
 * comprueba que se repite, que el ajuste queda una sola vez y que lo publicado tras el commit es sólo del intento ganador.
 *
 * Codex r1 #2: el doble entrega a la transacción SU PROPIO cliente (`clienteTx`) y se comprueba que cada escritura de stock pasó
 * por él. Si alguna se escribiera con el cliente global, quedaría fuera de la reversión del intento abortado y se duplicaría.
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import { prismaMock } from '../../../__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { confirmStockCount } from '@/services/mobile/inventory.mobile.service'
import { crearLoteEnTx, createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { REINTENTO_POR_INTERBLOQUEO, REINTENTO_SERIALIZABLE } from '@/utils/serializableRetry'

jest.mock('@/services/dashboard/fifoBatch.service', () => {
  const actual = jest.requireActual('@/services/dashboard/fifoBatch.service')
  return { ...actual, createStockBatch: jest.fn(), crearLoteEnTx: jest.fn(), deductStockFIFOInTx: jest.fn() }
})

jest.mock('@/services/dashboard/rawMaterial.service', () => {
  const actual = jest.requireActual('@/services/dashboard/rawMaterial.service')
  return { ...actual, checkAndCreateLowStockAlert: jest.fn() }
})

const COUNT_ID = 'count-1'
const VENUE_ID = 'venue-1'
const USER_ID = 'staff-1'

/** El 40P01 como llega de una consulta de modelo (Prisma 6.19: sin `code`, el SQLSTATE sólo en el mensaje). */
const interbloqueo = () =>
  new Prisma.PrismaClientUnknownRequestError(
    '\nInvalid `prisma.rawMaterialMovement.create()` invocation:\n\n\nError occurred during query execution:\n' +
      'ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "40P01", message: "deadlock detected", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })',
    { clientVersion: '6.19.3' },
  )

const textoDe = (strings: unknown): string => {
  if (Array.isArray(strings)) return strings.join('?')
  const s = strings as { strings?: string[]; sql?: string }
  return s?.strings?.join('?') ?? s?.sql ?? String(strings)
}

const lineaDeInsumo = () => ({
  id: 'item-ing',
  productId: null,
  product: null,
  rawMaterialId: 'rm-1',
  rawMaterial: { id: 'rm-1', name: 'Harina', currentStock: new Decimal(7), unit: 'GRAM' },
  expected: 7,
  counted: 9,
  countedAt: new Date(),
  appliedAt: null,
})

const lineaDeProducto = () => ({
  id: 'item-prod',
  productId: 'prod-1',
  rawMaterialId: null,
  rawMaterial: null,
  expected: 32,
  counted: 30,
  countedAt: new Date(),
  appliedAt: null,
  product: { id: 'prod-1', name: 'Refresco', inventory: { id: 'inv-1', currentStock: 32 } },
})

const armarConteo = (items: any[]) =>
  prismaMock.stockCount.findFirst.mockResolvedValue({ id: COUNT_ID, venueId: VENUE_ID, status: 'IN_PROGRESS', items } as any)

/**
 * El cliente que recibe el cuerpo de la transacción: delega en `prismaMock` y anota cada llamada. Así una escritura hecha con el
 * cliente global (fuera de la transacción) se nota: `prismaMock` la cuenta y `porTx` no.
 */
const porTx: string[] = []
const clienteTx: any = new Proxy(prismaMock, {
  get(target: any, modelo: string) {
    const m = target[modelo]
    if (typeof m === 'function')
      return (...a: unknown[]) => {
        porTx.push(modelo)
        return m(...a)
      }
    if (m && typeof m === 'object')
      return new Proxy(m, {
        get(t: any, op: string) {
          const f = t[op]
          return typeof f === 'function'
            ? (...a: unknown[]) => {
                porTx.push(`${modelo}.${op}`)
                return f(...a)
              }
            : f
        },
      })
    return m
  },
})

/** Cada llamada a esa escritura pasó por la transacción (ninguna con el cliente global). */
const soloDentroDeLaTx = (modelo: string, op: string) => {
  const total = (prismaMock as any)[modelo][op].mock.calls.length
  expect(total).toBeGreaterThan(0)
  expect(porTx.filter(x => x === `${modelo}.${op}`)).toHaveLength(total)
}

/** Lo que se auditó como confirmado (sólo se escribe si el conteo se completó). */
const confirmado = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).find((a: any) => a.action === 'STOCK_COUNT_CONFIRMED') as any

describe('confirmStockCount — una línea víctima de un bloqueo mutuo (40P01) se repite sola (hz:7dc9092c:D16)', () => {
  const intentosOriginales = REINTENTO_POR_INTERBLOQUEO.intentos

  beforeEach(() => {
    jest.clearAllMocks()
    porTx.length = 0
    REINTENTO_POR_INTERBLOQUEO.intentos = intentosOriginales
    REINTENTO_SERIALIZABLE.intentos = null
    prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(clienteTx) : Promise.all(arg)))
    prismaMock.stockCount.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.stockCountItem.update.mockResolvedValue({})
    prismaMock.stockCountItem.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.inventory.update.mockResolvedValue({})
    prismaMock.inventoryMovement.create.mockReset().mockResolvedValue({})
    prismaMock.rawMaterial.update.mockResolvedValue({})
    prismaMock.rawMaterialMovement.create.mockReset().mockResolvedValue({})
    prismaMock.shopifyLocationLink.findUnique.mockReset()
    prismaMock.shopifyVariantLink.findUnique.mockReset()
    prismaMock.shopifyVariantLink.findMany.mockReset()
    // Cada intento crea su propio lote (el del intento abortado se deshace con la transacción): el ganador es el segundo.
    let lotes = 0
    const lote = async () => {
      lotes += 1
      return { id: `lote-${lotes}`, batchNumber: `BATCH-${lotes}`, costPerUnit: new Decimal('0.05') }
    }
    ;(crearLoteEnTx as jest.Mock).mockImplementation(lote)
    ;(createStockBatch as jest.Mock).mockImplementation(lote)
    prismaMock.$queryRaw.mockImplementation((async (strings: unknown) => {
      const sql = textoDe(strings)
      if (sql.includes('FROM "StockCount"')) return [{ id: COUNT_ID, status: 'IN_PROGRESS', revision: 0, applyingAt: null }]
      if (sql.includes('unnest(')) return [] // nada se movió después de contar
      if (sql.includes('EXISTS (SELECT 1')) return [{ hay: false }]
      if (sql.includes('FROM "RawMaterial"'))
        return [{ currentStock: new Decimal(7), unit: 'GRAM', costPerUnit: new Decimal('0.05'), perishable: false, shelfLifeDays: null }]
      if (sql.includes('FROM "Inventory"')) return [{ currentStock: 32 }]
      return []
    }) as any)
  })

  afterAll(() => {
    REINTENTO_POR_INTERBLOQUEO.intentos = intentosOriginales
  })

  // ─── LO NUEVO ───────────────────────────────────────────────────────────

  it('insumo: un 40P01 a media línea (ya con el lote creado) se repite y el ajuste queda UNA vez', async () => {
    armarConteo([lineaDeInsumo()])
    prismaMock.rawMaterialMovement.create.mockRejectedValueOnce(interbloqueo())

    await expect(confirmStockCount(COUNT_ID, VENUE_ID, USER_ID)).resolves.toEqual({ success: true, revision: 1 })

    // El primer intento se abortó después de escribir; el segundo es el que queda.
    expect(prismaMock.rawMaterialMovement.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.stockCountItem.updateMany).toHaveBeenCalledTimes(2) // el sello de la línea se vuelve a ganar
    // Lo publicado tras el commit es del intento ganador: un solo lote en la bitácora, el del segundo intento.
    const lotesAuditados = (logAction as jest.Mock).mock.calls.map(c => c[0]).filter((a: any) => a.action === 'STOCK_BATCH_CREATED')
    expect(lotesAuditados).toHaveLength(1)
    expect(lotesAuditados[0].entityId).toBe('lote-2')
    expect(confirmado().data.adjustments).toEqual([expect.objectContaining({ productId: 'rm-1', previous: 7, counted: 9, difference: 2 })])
    // Todo lo que escribe stock va por la transacción que se deshace (Codex r1 #2).
    soloDentroDeLaTx('rawMaterialMovement', 'create')
    soloDentroDeLaTx('rawMaterial', 'update')
    soloDentroDeLaTx('stockCountItem', 'updateMany')
    expect((crearLoteEnTx as jest.Mock).mock.calls.map(c => c[3] === clienteTx)).toEqual([true, true])
    expect(createStockBatch).not.toHaveBeenCalled() // el lote con bitácora adentro ya no se usa en el cuerpo que se repite
  })

  it('insumo sin diferencia: un 40P01 al sellar la hora del conteo se repite y no se reporta ajuste', async () => {
    armarConteo([{ ...lineaDeInsumo(), counted: 7 }])
    prismaMock.rawMaterial.update.mockRejectedValueOnce(interbloqueo())

    await expect(confirmStockCount(COUNT_ID, VENUE_ID, USER_ID)).resolves.toEqual({ success: true, revision: 1 })

    expect(prismaMock.rawMaterial.update).toHaveBeenCalledTimes(2)
    soloDentroDeLaTx('rawMaterial', 'update')
    expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
    expect(crearLoteEnTx).not.toHaveBeenCalled()
    expect(confirmado().data.adjustments).toEqual([])
  })

  it('producto: un 40P01 a media línea se repite y el ajuste queda UNA vez', async () => {
    armarConteo([lineaDeProducto()])
    prismaMock.inventoryMovement.create.mockRejectedValueOnce(interbloqueo())

    await expect(confirmStockCount(COUNT_ID, VENUE_ID, USER_ID)).resolves.toEqual({ success: true, revision: 1 })

    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledTimes(2)
    expect(prismaMock.stockCountItem.updateMany).toHaveBeenCalledTimes(2)
    expect(confirmado().data.adjustments).toEqual([
      expect.objectContaining({ productId: 'prod-1', previous: 32, counted: 30, difference: -2 }),
    ])
    soloDentroDeLaTx('inventoryMovement', 'create')
    soloDentroDeLaTx('inventory', 'update')
    soloDentroDeLaTx('stockCountItem', 'updateMany')
  })

  // ─── LO QUE NO CAMBIA ───────────────────────────────────────────────────

  it('si el bloqueo mutuo no se va, la línea falla como hoy y el conteo vuelve a «en progreso» para confirmarlo otra vez', async () => {
    REINTENTO_POR_INTERBLOQUEO.intentos = 2
    armarConteo([lineaDeProducto()])
    prismaMock.inventoryMovement.create.mockRejectedValue(interbloqueo())

    await expect(confirmStockCount(COUNT_ID, VENUE_ID, USER_ID)).rejects.toThrow()

    expect(prismaMock.inventoryMovement.create).toHaveBeenCalledTimes(2) // repite, pero con tope
    expect(prismaMock.stockCount.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: COUNT_ID, status: 'APPLYING' }),
        data: expect.objectContaining({ status: 'IN_PROGRESS' }),
      }),
    )
    expect(confirmado()).toBeUndefined()
  })

  it('un error que no es de concurrencia no se repite (insumo)', async () => {
    armarConteo([lineaDeInsumo()])
    prismaMock.rawMaterialMovement.create.mockRejectedValueOnce(new Error('connection reset'))

    await expect(confirmStockCount(COUNT_ID, VENUE_ID, USER_ID)).rejects.toThrow(/No se pudo ajustar 1 insumo/)

    expect(prismaMock.rawMaterialMovement.create).toHaveBeenCalledTimes(1)
    expect(confirmado()).toBeUndefined()
  })
})
