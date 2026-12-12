/**
 * Unit tests for the robust state-machine in updatePurchaseOrderItemStatus.
 *
 * Bug fixed (2026-05-11): the per-item endpoint used to flip
 * receiveStatus → RECEIVED without ever creating a StockBatch or incrementing
 * RawMaterial.currentStock. These tests pin the new behaviour so it doesn't
 * regress.
 */

import prisma from '@/utils/prismaClient'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import AppError from '@/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { BatchStatus, PurchaseOrderItemStatus, RawMaterialMovementType } from '@prisma/client'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    purchaseOrderItem: { findFirst: jest.fn(), update: jest.fn() },
    purchaseOrder: { findUnique: jest.fn(), update: jest.fn() },
    rawMaterial: { update: jest.fn() },
    stockBatch: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
    rawMaterialMovement: { create: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
  },
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

import { logAction } from '@/services/dashboard/activity-log.service'

const mockedPrisma = prisma as unknown as {
  purchaseOrderItem: { findFirst: jest.Mock; update: jest.Mock }
  purchaseOrder: { findUnique: jest.Mock; update: jest.Mock }
  rawMaterial: { update: jest.Mock }
  stockBatch: { findFirst: jest.Mock; findMany: jest.Mock; create: jest.Mock; update: jest.Mock }
  rawMaterialMovement: { create: jest.Mock }
  $transaction: jest.Mock
  $queryRaw: jest.Mock
  $executeRaw: jest.Mock
}

const VENUE_ID = 'venue-1'
const PO_ID = 'po-1'
const ITEM_ID = 'item-1'
const RM_ID = 'rm-1'

function makeItem(overrides: Partial<any> = {}) {
  return {
    id: ITEM_ID,
    purchaseOrderId: PO_ID,
    rawMaterialId: RM_ID,
    quantityOrdered: new Decimal(10),
    quantityReceived: new Decimal(0),
    unit: 'KILOGRAM',
    receiveStatus: PurchaseOrderItemStatus.PENDING,
    unitPrice: new Decimal(5),
    total: new Decimal(50),
    notes: null,
    rawMaterial: {
      venueId: VENUE_ID,
      id: RM_ID,
      name: 'Carne',
      unit: 'KILOGRAM',
      currentStock: new Decimal(0),
      perishable: false,
      shelfLifeDays: null,
    },
    batches: [],
    purchaseOrder: { id: PO_ID, orderNumber: 'PO-TEST-001' },
    ...overrides,
  }
}

/**
 * Wires up $transaction to invoke the callback with a tx mock that re-uses the
 * top-level prisma mocks. This matches how the real Prisma client behaves —
 * tx.* methods proxy to the same models.
 */
function wireTransaction() {
  mockedPrisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
    const tx = {
      purchaseOrderItem: mockedPrisma.purchaseOrderItem,
      purchaseOrder: mockedPrisma.purchaseOrder,
      rawMaterial: mockedPrisma.rawMaterial,
      stockBatch: mockedPrisma.stockBatch,
      rawMaterialMovement: mockedPrisma.rawMaterialMovement,
      $queryRaw: mockedPrisma.$queryRaw,
      $executeRaw: mockedPrisma.$executeRaw,
    }
    return cb(tx)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  wireTransaction()
  // El candado del insumo al recibir (D14, `leerSaldoConCandado`): saldo no negativo, así que el lote nuevo queda completo.
  mockedPrisma.$queryRaw.mockResolvedValue([{ currentStock: new Decimal(0) }])
  // updatePurchaseOrderStatusBasedOnItems → uses prisma.purchaseOrder.findUnique
  mockedPrisma.purchaseOrder.findUnique.mockResolvedValue({
    id: PO_ID,
    status: 'CONFIRMED',
    items: [],
  })
  mockedPrisma.stockBatch.findFirst.mockResolvedValue(null)
  mockedPrisma.stockBatch.create.mockImplementation(async ({ data }: any) => ({ id: 'batch-new', ...data }))
  mockedPrisma.purchaseOrderItem.update.mockResolvedValue({})
  mockedPrisma.rawMaterial.update.mockResolvedValue({})
  mockedPrisma.rawMaterialMovement.create.mockResolvedValue({})
  mockedPrisma.stockBatch.update.mockResolvedValue({})
  // La relectura de los lotes bajo candado (Codex D14 r4 #1): por defecto, los mismos que traía el renglón (nadie los movió).
  mockedPrisma.stockBatch.findMany.mockImplementation(async ({ where }: any) => {
    const item = await mockedPrisma.purchaseOrderItem.findFirst.mock.results.at(-1)?.value
    return (item?.batches ?? []).filter((b: any) => where.id.in.includes(b.id))
  })
})

describe('updatePurchaseOrderItemStatus — robust state machine', () => {
  // ────────────────────────────────────────────────────────────────────────
  // FORWARD TRANSITIONS
  // ────────────────────────────────────────────────────────────────────────
  describe('Forward: PENDING → RECEIVED', () => {
    // D41 · T0b (Codex t0b-r6 #1): una orden vieja ligada (por el móvil, antes de d96a403a2) a un insumo de OTRA sucursal.
    it('un renglón cuyo insumo es de otra sucursal da 409 y no toca saldo, lote ni movimiento', async () => {
      const item = makeItem()
      item.rawMaterial = { ...item.rawMaterial, venueId: 'otra-sucursal' } as any
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 4,
        } as any),
      ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('otra sucursal') })
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    // hz:e178c47d:D1: el GERENTE borra el insumo con la compra en camino y el COMPRADOR la recibe. Sin freno, el saldo subía
    // en un insumo que ya no se ve en ningún lado (el costo de esa mercancía quedaba escondido).
    it('🔴 un insumo borrado mientras tanto da 409 al recibir y no crea lote, saldo ni movimiento', async () => {
      const vivo = makeItem()
      const borrado = makeItem()
      borrado.rawMaterial = { ...borrado.rawMaterial, deletedAt: new Date('2026-12-11T12:00:00Z') } as any
      // La primera lectura (antes del candado del insumo) lo ve vivo; la relectura con el insumo bloqueado, ya borrado.
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValueOnce(vivo).mockResolvedValue(borrado)

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 4,
        } as any),
      ).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('«Carne» se borró del inventario') })
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterialMovement.create).not.toHaveBeenCalled()
    })

    it('un insumo borrado se puede cerrar como «No recibido» (no entra nada)', async () => {
      const item = makeItem()
      item.rawMaterial = { ...item.rawMaterial, deletedAt: new Date('2026-12-11T12:00:00Z') } as any
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.NOT_PROCESSED } as any)

      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    // D32: la caducidad del lote son shelfLifeDays × 24 h desde la recepción, sin importar la zona horaria del proceso
    // (con setDate en America/Los_Angeles, cruzar el fin del horario de verano agregaba una hora).
    it('lote perecedero: expirationDate = recepción + shelfLifeDays exactos, también cruzando el cambio de horario', async () => {
      const item = makeItem()
      item.rawMaterial = { ...item.rawMaterial, perishable: true, shelfLifeDays: 7 } as any
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 4,
        receivedDate: '2026-10-30T18:00:00.000Z',
      } as any)

      const batchData = mockedPrisma.stockBatch.create.mock.calls[0][0].data
      expect(batchData.expirationDate.toISOString()).toBe('2026-11-06T18:00:00.000Z')
    })

    it('creates a StockBatch, increments currentStock and writes a PURCHASE movement', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem())

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 4,
      } as any)

      // Item updated with new status + qty
      expect(mockedPrisma.purchaseOrderItem.update).toHaveBeenCalledWith({
        where: { id: ITEM_ID },
        data: expect.objectContaining({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: expect.any(Decimal),
        }),
      })

      // Batch created with the delta in RM unit
      expect(mockedPrisma.stockBatch.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          venueId: VENUE_ID,
          rawMaterialId: RM_ID,
          purchaseOrderItemId: ITEM_ID,
          initialQuantity: expect.any(Decimal),
          remainingQuantity: expect.any(Decimal),
          unit: 'KILOGRAM',
          status: BatchStatus.ACTIVE,
        }),
      })
      const batchData = mockedPrisma.stockBatch.create.mock.calls[0][0].data
      expect(batchData.initialQuantity.toString()).toBe('4')
      expect(batchData.remainingQuantity.toString()).toBe('4')

      // Stock incremented
      // (Con el saldo sube también el costo del insumo, hz:a66e7173:D10: lo cubre el describe de abajo.)
      expect(mockedPrisma.rawMaterial.update).toHaveBeenCalledWith({
        where: { id: RM_ID },
        data: expect.objectContaining({ currentStock: { increment: expect.any(Decimal) } }),
      })
      const stockUpdate = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      // El saldo se escribe como INCREMENTO ATÓMICO (delta), no como valor absoluto:
      // es lo que impide perder una recepción cuando dos ocurren al mismo tiempo.
      expect(stockUpdate.data.currentStock.increment.toString()).toBe('4')

      // PURCHASE movement logged
      expect(mockedPrisma.rawMaterialMovement.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          type: RawMaterialMovementType.PURCHASE,
          quantity: expect.any(Decimal),
          previousStock: expect.any(Decimal),
          newStock: expect.any(Decimal),
        }),
      })
    })

    it('rejects a quantityReceived that exceeds quantityOrdered', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem({ quantityOrdered: new Decimal(5) }))

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 10,
        } as any),
      ).rejects.toThrow(AppError)

      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    it('rejects when PO unit is dimensionally incompatible with RawMaterial unit', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit: 'LITER',
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 1,
        } as any),
      ).rejects.toThrow(/incompatible/i)
    })

    // D41 · T0b (hz:77bc0e80:D41): con desplazamiento, 10 °C subían 50 °F y «No recibido» dejaba 32 °F que nadie consumió.
    it.each([
      ['CELSIUS', 'FAHRENHEIT'],
      ['FAHRENHEIT', 'CELSIUS'],
    ])('rechaza convertir entre temperaturas (%s en un insumo en %s) sin crear lote ni mover saldo', async (unit, rmUnit) => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit,
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Agua',
            unit: rmUnit,
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 10,
        } as any),
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('temperatura') })

      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    // Codex t0b-r1 #5: un renglón viejo en la MISMA temperatura que su insumo, sin nada recibido, se puede cerrar («Dañado»):
    // no hay conversión ni lote. Con temperaturas distintas, convertir 0 °C da 32 °F, así que eso sí se rechaza.
    it('legacy °C en un insumo en °C: «Dañado» sin nada recibido se puede marcar, sin lote ni saldo', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit: 'CELSIUS',
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Agua',
            unit: 'CELSIUS',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any)

      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      expect(mockedPrisma.purchaseOrderItem.update).toHaveBeenCalled()
    })

    // Codex t0b-r2 #1: un insumo viejo en °C (o su compra por reorden, factura XML o presentación) se sigue recibiendo: en la
    // misma unidad no hay conversión, así que no hay desplazamiento y cantidad × costo cuadra.
    it('legacy °C en un insumo en °C: «Recibir» 10 entra como siempre, 10 en el lote y en el saldo', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit: 'CELSIUS',
          unitPrice: new Decimal(5),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Agua',
            unit: 'CELSIUS',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 10,
      } as any)

      const batchData = mockedPrisma.stockBatch.create.mock.calls[0][0].data
      expect(batchData.unit).toBe('CELSIUS')
      expect(batchData.initialQuantity.toString()).toBe('10')
      expect(batchData.costPerUnit.toString()).toBe('5')
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('10')
    })

    it('legacy «Caja» (×12) de un insumo viejo en °C entra por su factor: 2 cajas = 24, sin conversión', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(5),
          unit: 'CELSIUS',
          unitPrice: new Decimal(60),
          presentationName: 'caja',
          presentationFactor: new Decimal(12),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Agua',
            unit: 'CELSIUS',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 2,
      } as any)

      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('24')
    })

    it('°C en un insumo en °F: «Dañado» con 0 también se rechaza (convertir 0 °C da 32 °F)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit: 'CELSIUS',
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Agua',
            unit: 'FAHRENHEIT',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any),
      ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('temperatura') })
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    it('converts PO unit to RawMaterial unit when receiving 1 KG into a GRAM raw material', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit: 'KILOGRAM',
          unitPrice: new Decimal(10), // $10 per KG
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Sal',
            unit: 'GRAM',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 1,
      } as any)

      const batchData = mockedPrisma.stockBatch.create.mock.calls[0][0].data
      expect(batchData.unit).toBe('GRAM')
      expect(batchData.initialQuantity.toString()).toBe('1000')
      // costPerUnit must be normalized: $10/KG → $0.01/GRAM
      expect(batchData.costPerUnit.toString()).toBe('0.01')

      const stockUpdate = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      // El saldo se escribe como INCREMENTO ATÓMICO (delta), no como valor absoluto:
      // es lo que impide perder una recepción cuando dos ocurren al mismo tiempo.
      expect(stockUpdate.data.currentStock.increment.toString()).toBe('1000')
    })

    // Codex r6 #3: 0.4 g de un insumo llevado en kilos son 0.0004 kg, y el inventario guarda 3 decimales: la entrega queda en 0.000 kg.
    // Antes se guardaba el renglón «Recibido 0.4 g» sin lote ni movimiento, la orden podía cerrarse como «Recibida» y la constancia
    // del número de envío contestaba «ya entró». Ahora se rechaza sin escribir nada.
    it('🔴 una entrega que al convertir a la unidad del insumo queda en 0 se rechaza sin escribir nada (r6 #3)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          unit: 'GRAM',
          quantityOrdered: new Decimal('0.4'),
          unitPrice: new Decimal(10),
          rawMaterial: {
            id: RM_ID,
            venueId: VENUE_ID,
            name: 'Azafrán',
            unit: 'KILOGRAM',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      const error = await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 0.4,
      } as any).catch(e => e)

      expect(error).toMatchObject({ statusCode: 400 })
      expect(error.message).toMatch(/Azafrán/)
      expect(mockedPrisma.purchaseOrderItem.update).not.toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    it('💰 REGRESIÓN: recibe 50 CAJAS (factor 12) como 600 kg a $30/kg, no 50 kg a $360/kg', async () => {
      // Bug real encontrado al abrir la UI: este camino (recepción por renglón,
      // "Recibir todo" y el flujo móvil comparten este núcleo) ignoraba la
      // presentación y creaba un lote de 50 kg valuado a $360 EL KILO. El
      // inventario quedaba corto ×12 y sobrevaluado ×12 al mismo tiempo.
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(50),
          unit: 'KILOGRAM', // con presentación, la unidad del renglón YA es la base
          unitPrice: new Decimal(360), // $360 por CAJA
          presentationName: 'caja',
          presentationFactor: new Decimal(12), // 1 caja = 12 kg
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Piña',
            unit: 'KILOGRAM',
            currentStock: new Decimal(20),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 50,
      } as any)

      const batchData = mockedPrisma.stockBatch.create.mock.calls[0][0].data
      expect(batchData.initialQuantity.toString()).toBe('600') // 50 × 12
      expect(batchData.unit).toBe('KILOGRAM')
      expect(batchData.costPerUnit.toString()).toBe('30') // $360 ÷ 12
      // el lote debe valer lo que se pagó: 50 cajas × $360 = $18 000
      expect(batchData.initialQuantity.mul(batchData.costPerUnit).toNumber()).toBe(18000)

      const stockUpdate = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      // El saldo se escribe como INCREMENTO ATÓMICO (delta), no como valor absoluto:
      // es lo que impide perder una recepción cuando dos ocurren al mismo tiempo.
      expect(stockUpdate.data.currentStock.increment.toString()).toBe('600') // 20 + 600 = 620
    })

    it('un factor de presentación corrupto no crea lote', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem({ presentationName: 'caja', presentationFactor: new Decimal(0) }))

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 1,
        } as any),
      ).rejects.toThrow(/factor inválido/i)
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    it('increments the existing daily batch sequence instead of producing NaN', async () => {
      const today = new Date()
      const prefix = `BATCH-${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`
      mockedPrisma.stockBatch.findFirst.mockResolvedValue({
        id: 'batch-existing',
        batchNumber: `${prefix}-001`,
      })
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem())

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 4,
      } as any)

      const batchData = mockedPrisma.stockBatch.create.mock.calls[0][0].data
      expect(batchData.batchNumber).toBe(`${prefix}-002`)
      expect(batchData.batchNumber).not.toContain('NaN')
    })
  })

  // ────────────────────────────────────────────────────────────────────────
  // REVERSE TRANSITIONS
  // ────────────────────────────────────────────────────────────────────────
  describe('Reverse: RECEIVED → DAMAGED / NOT_PROCESSED', () => {
    it('drains the batch, decrements currentStock and logs a SPOILAGE movement when going to DAMAGED', async () => {
      const existingBatch = {
        id: 'batch-existing',
        initialQuantity: new Decimal(4),
        remainingQuantity: new Decimal(4),
        receivedDate: new Date('2026-05-10'),
        status: BatchStatus.ACTIVE,
        unit: 'KILOGRAM',
        depletedAt: null,
      }
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: new Decimal(4),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(4),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [existingBatch],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.DAMAGED,
      } as any)

      // Batch drained to 0 + quarantined
      expect(mockedPrisma.stockBatch.update).toHaveBeenCalledWith({
        where: { id: 'batch-existing' },
        data: expect.objectContaining({
          status: BatchStatus.QUARANTINED,
          remainingQuantity: expect.any(Decimal),
          initialQuantity: expect.any(Decimal),
        }),
      })
      const updateData = mockedPrisma.stockBatch.update.mock.calls[0][0].data
      expect(updateData.remainingQuantity.toString()).toBe('0')
      expect(updateData.initialQuantity.toString()).toBe('0')

      // currentStock decremented to 0
      const stockUpdate = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      // El saldo se escribe como INCREMENTO ATÓMICO (delta), no como valor absoluto:
      // es lo que impide perder una recepción cuando dos ocurren al mismo tiempo.
      expect(stockUpdate.data.currentStock.increment.toString()).toBe('-4') // 4 - 4 = 0

      // Movement type SPOILAGE for DAMAGED
      const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
      expect(movement.type).toBe(RawMaterialMovementType.SPOILAGE)
      expect(movement.quantity.toString()).toBe('-4')

      // No new batch created on reversal
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    })

    it('💰 con presentación, el kardex de la corrección vale por kilo, no por caja: 1 caja de 12 kg a $360 dañada = −$360 (Codex r3 #8)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityOrdered: new Decimal(1),
          quantityReceived: new Decimal(1),
          unitPrice: new Decimal(360),
          presentationName: 'caja',
          presentationFactor: new Decimal(12),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Piña',
            unit: 'KILOGRAM',
            currentStock: new Decimal(12),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'batch-caja',
              initialQuantity: new Decimal(12),
              remainingQuantity: new Decimal(12),
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'KILOGRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any)

      const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
      expect(movement.quantity.toString()).toBe('-12')
      expect(movement.costImpact.toString()).toBe('-360') // antes −$4,320: $360 × 12 kg
    })

    // Codex D1 código r2 #2: 1 oz son 28.3495 g y el lote guardó 28.350 (3 decimales). La entrada valió lo pagado ($600); la
    // corrección restaba precio por gramo × 28.350 = $600.0106. Ahora resta lo pagado por lo que baja en la orden: −$600.
    it('💰 una onza de $600 recibida en gramos y marcada «Dañado» sale por −$600, lo mismo que entró', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityOrdered: new Decimal(1),
          quantityReceived: new Decimal(1),
          unit: 'OUNCE',
          unitPrice: new Decimal(600),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Azafrán',
            unit: 'GRAM',
            currentStock: new Decimal('28.350'),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'batch-onza',
              initialQuantity: new Decimal('28.350'),
              remainingQuantity: new Decimal('28.350'),
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'GRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any)

      const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
      expect(movement.quantity.toString()).toBe('-28.35')
      expect(new Decimal(movement.costImpact).toDecimalPlaces(4).toString()).toBe('-600')
    })

    it('uses RETURN movement type when going to NOT_PROCESSED', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: new Decimal(2),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(2),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'batch-existing',
              initialQuantity: new Decimal(2),
              remainingQuantity: new Decimal(2),
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'KILOGRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.NOT_PROCESSED,
      } as any)

      const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
      expect(movement.type).toBe(RawMaterialMovementType.RETURN)
    })

    it('blocks the reversal when the batch has already been consumed by sales', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: new Decimal(4),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(1),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'batch-existing',
              initialQuantity: new Decimal(4),
              remainingQuantity: new Decimal(1), // 3 already consumed by recipes/sales
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'KILOGRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.DAMAGED,
        } as any),
      ).rejects.toThrow(/consumieron/i)

      expect(mockedPrisma.stockBatch.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })
  })

  // Codex D14 r4 #1: la reversa vaciaba los lotes leídos al principio (sin candado) y tomaba el insumo al final. Con un lote que
  // alguien retuvo en medio, se cruzaba con «liberar» (40P01) y le volvía a restar al saldo lo que la retención ya sacó.
  describe('Codex D14 r4 #1: la reversa toma el insumo primero y los lotes sin esperar', () => {
    const sqlDe = (args: any[]) => (Array.isArray(args[0]) ? (args[0] as string[]).join('?') : String(args[0]))
    const recibido = (batchStatus: BatchStatus = BatchStatus.ACTIVE) =>
      makeItem({
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: new Decimal(4),
        rawMaterial: {
          venueId: VENUE_ID,
          id: RM_ID,
          name: 'Carne',
          unit: 'KILOGRAM',
          currentStock: new Decimal(4),
          perishable: false,
          shelfLifeDays: null,
        },
        batches: [
          {
            id: 'batch-existing',
            initialQuantity: new Decimal(4),
            remainingQuantity: new Decimal(4),
            receivedDate: new Date('2026-05-10'),
            status: batchStatus,
            unit: 'KILOGRAM',
            depletedAt: null,
          },
        ],
      })

    it('🔴 candado del insumo, luego los lotes sin esperar, y sólo después vacía el lote; el kardex usa el saldo bajo candado', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido())
      mockedPrisma.$queryRaw.mockResolvedValue([{ currentStock: new Decimal(10) }]) // otra entrada subió el saldo después de leer el renglón

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any)

      const sqls = mockedPrisma.$queryRaw.mock.calls.map(sqlDe)
      const insumo = sqls.findIndex(q => q.includes('"RawMaterial"') && q.includes('FOR UPDATE'))
      const lotes = sqls.findIndex(q => q.includes('"StockBatch"') && q.includes('NOWAIT'))
      expect(insumo).toBeGreaterThanOrEqual(0)
      expect(lotes).toBeGreaterThan(insumo)
      expect(mockedPrisma.stockBatch.update.mock.invocationCallOrder[0]).toBeGreaterThan(
        mockedPrisma.$queryRaw.mock.invocationCallOrder[lotes],
      )
      const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
      expect(movement.previousStock.toString()).toBe('10')
      expect(movement.newStock.toString()).toBe('6')
    })

    it('🔴 el lote se retuvo después de leer el renglón ⇒ 409 «intenta de nuevo» y no vacía nada', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido())
      mockedPrisma.stockBatch.findMany.mockResolvedValue([
        { id: 'batch-existing', status: BatchStatus.QUARANTINED, initialQuantity: new Decimal(4), remainingQuantity: new Decimal(4) },
      ])

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any),
      ).rejects.toMatchObject({ statusCode: 409 })
      expect(mockedPrisma.stockBatch.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterialMovement.create).not.toHaveBeenCalled()
      // Codex D14 r5 #2: la bitácora no dice «recibido» de una corrección que no se hizo.
      expect(logAction).not.toHaveBeenCalled()
    })

    it('🔴 un lote ocupado por una venta ⇒ 409 al instante, sin esperar con el insumo tomado', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido())
      mockedPrisma.$queryRaw.mockImplementation(async (...args: any[]) => {
        if (sqlDe(args).includes('NOWAIT')) {
          throw Object.assign(new Error('could not obtain lock on row in relation "StockBatch"'), {
            code: 'P2010',
            meta: { code: '55P03' },
          })
        }
        return [{ currentStock: new Decimal(4) }]
      })

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any),
      ).rejects.toMatchObject({ statusCode: 409 })
      expect(mockedPrisma.stockBatch.update).not.toHaveBeenCalled()
      expect(logAction).not.toHaveBeenCalled()
    })
  })

  // ────────────────────────────────────────────────────────────────────────
  // PARTIAL ADJUSTMENTS + IDEMPOTENCY
  // ────────────────────────────────────────────────────────────────────────
  describe('Partial adjustments + idempotency', () => {
    it('reduces stock by the delta when RECEIVED(5) → RECEIVED(3)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: new Decimal(5),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(5),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'batch-existing',
              initialQuantity: new Decimal(5),
              remainingQuantity: new Decimal(5),
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'KILOGRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 3,
      } as any)

      // Batch reduced by 2
      const updateData = mockedPrisma.stockBatch.update.mock.calls[0][0].data
      expect(updateData.remainingQuantity.toString()).toBe('3')
      expect(updateData.initialQuantity.toString()).toBe('3')
      expect(updateData.status).toBe(BatchStatus.ACTIVE) // not fully reversed

      // Stock down to 3
      const stockUpdate = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      // El saldo se escribe como INCREMENTO ATÓMICO (delta), no como valor absoluto:
      // es lo que impide perder una recepción cuando dos ocurren al mismo tiempo.
      expect(stockUpdate.data.currentStock.increment.toString()).toBe('-2') // 5 - 2 = 3

      // ADJUSTMENT or RETURN/SPOILAGE? Same status → ADJUSTMENT (we're still RECEIVED, just less)
      // Actually this is RECEIVED → RECEIVED with smaller qty: maps to ADJUSTMENT default
      const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
      expect(movement.quantity.toString()).toBe('-2')
    })

    it('is idempotent — re-applying the same RECEIVED state with same qty is a no-op for inventory', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: new Decimal(4),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(4),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'batch-existing',
              initialQuantity: new Decimal(4),
              remainingQuantity: new Decimal(4),
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'KILOGRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 4,
      } as any)

      // Item meta updated, but no inventory side effects
      expect(mockedPrisma.purchaseOrderItem.update).toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterialMovement.create).not.toHaveBeenCalled()
    })
  })

  describe('Codex r3 (hz:a66e7173:D1): candados de la recepción y estado de la orden', () => {
    const recibido5 = (estadoDelLote: BatchStatus = BatchStatus.ACTIVE) =>
      makeItem({
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: new Decimal(5),
        rawMaterial: {
          venueId: VENUE_ID,
          id: RM_ID,
          name: 'Carne',
          unit: 'KILOGRAM',
          currentStock: new Decimal(5),
          perishable: false,
          shelfLifeDays: null,
        },
        batches: [
          {
            id: 'batch-existing',
            initialQuantity: new Decimal(5),
            remainingQuantity: new Decimal(5),
            receivedDate: new Date('2026-05-10'),
            status: estadoDelLote,
            unit: 'KILOGRAM',
            depletedAt: null,
          },
        ],
      })
    // El texto de cada consulta cruda (Prisma.sql o plantilla): para saber si se apartaron los lotes del renglón.
    const consultas = () =>
      mockedPrisma.$queryRaw.mock.calls.map(([q]: any[]) => (Array.isArray(q) ? q.join('?') : (q?.strings ?? []).join('?')))
    const apartoLotesDelRenglon = () => consultas().some(t => t.includes('"purchaseOrderItemId"') && t.includes('FOR UPDATE'))

    it('#2 · AMPLIAR de 5 a 8 no aparta los lotes viejos del renglón (una venta que los usa no se queda sin poder descontar)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido5())

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 8,
      } as any)

      expect(apartoLotesDelRenglon()).toBe(false)
      // Sí entran las 3 de más: lote nuevo y saldo +3.
      expect(mockedPrisma.stockBatch.create).toHaveBeenCalledTimes(1)
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('3')
    })

    // Codex r4 #1: la lectura de ANTES del candado veía el lote de 5 retenido (no cuenta); una liberación confirmada en medio lo
    // volvió activo. Con el insumo ya bloqueado, la relectura lo ve y la recepción sólo mete lo que falta.
    const conLoteRetenidoQueSeLibera = () => {
      // La primera lectura del PUT es «¿ya había entrado mercancía?» (hz:b269897f:D1); luego el renglón y su relectura.
      mockedPrisma.purchaseOrderItem.findFirst
        .mockResolvedValueOnce({ id: ITEM_ID })
        .mockResolvedValueOnce(recibido5(BatchStatus.QUARANTINED))
        .mockResolvedValue(recibido5())
    }

    it('r4 #1 · AMPLIAR a 8 mientras se libera el lote de 5 del renglón mete 3, no 8 (relee los lotes con el insumo bloqueado)', async () => {
      conLoteRetenidoQueSeLibera()

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 8,
      } as any)

      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('3')
      expect(mockedPrisma.stockBatch.create).toHaveBeenCalledTimes(1)
      // El insumo se bloquea antes de la relectura (orden de una entrada) y los lotes viejos no se apartan.
      const candadoDelInsumo = mockedPrisma.$queryRaw.mock.invocationCallOrder[consultas().findIndex(t => t.includes('"RawMaterial"'))]
      expect(candadoDelInsumo).toBeLessThan(mockedPrisma.purchaseOrderItem.findFirst.mock.invocationCallOrder[2])
      expect(apartoLotesDelRenglon()).toBe(false)
    })

    // Desde el bloque 0 de la familia 2a el lote retenido cuenta como recibido: guardar 4 con 5 recibidas es BAJAR, no ampliar.
    // Si se liberó antes de los candados, baja 1 como cualquier corrección; si sigue retenido, 409 (ver «bloque 0» abajo).
    it('r4 #1 · guardar 4 con el lote de 5 liberado en medio baja 1 (aparta los lotes antes de sacar), no mete nada', async () => {
      conLoteRetenidoQueSeLibera()

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 4,
      } as any)

      expect(apartoLotesDelRenglon()).toBe(true)
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('-1')
    })

    it('#2 · BAJAR de 5 a 3 sí aparta los lotes del renglón antes de sacar (protección de D1 contra la venta en curso)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido5())

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 3,
      } as any)

      expect(apartoLotesDelRenglon()).toBe(true)
    })

    it('#3 · el estado de la orden se recalcula DENTRO de la transacción, con la orden todavía apartada', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem())
      let dentro = false
      mockedPrisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
        dentro = true
        try {
          return await cb({
            purchaseOrderItem: mockedPrisma.purchaseOrderItem,
            purchaseOrder: mockedPrisma.purchaseOrder,
            rawMaterial: mockedPrisma.rawMaterial,
            stockBatch: mockedPrisma.stockBatch,
            rawMaterialMovement: mockedPrisma.rawMaterialMovement,
            $queryRaw: mockedPrisma.$queryRaw,
            $executeRaw: mockedPrisma.$executeRaw,
          })
        } finally {
          dentro = false
        }
      })
      const lecturasDelEstado: boolean[] = []
      mockedPrisma.purchaseOrder.findUnique.mockImplementation(async () => {
        lecturasDelEstado.push(dentro)
        // El estado sale de las cantidades (hz:b269897f:D1): el renglón llegó completo.
        const renglon = { receiveStatus: 'RECEIVED', quantityOrdered: new Decimal(5), quantityReceived: new Decimal(5) }
        return { id: PO_ID, status: 'CONFIRMED', receivedBy: null, receivedDate: null, items: [renglon] }
      })
      const escriturasDelEstado: boolean[] = []
      mockedPrisma.purchaseOrder.update.mockImplementation(async () => {
        escriturasDelEstado.push(dentro)
        return {}
      })

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 5,
      } as any)

      expect(lecturasDelEstado).toEqual([true])
      expect(escriturasDelEstado).toEqual([true])
    })
  })

  // Familia 2a, bloque 0 (hz:nube0000:nab22d0c): «ya recibido» del renglón son TODOS sus lotes. Antes sólo contaban los ACTIVE y
  // DEPLETED: con el lote de 5 retenido, volver a guardar «Recibido 5» creaba otro lote de 5 y, al liberar el primero, el insumo
  // quedaba con 10 por 5 que llegaron.
  describe('Bloque 0 · el lote retenido o caducado cuenta como recibido', () => {
    const lote = (id: string, status: BatchStatus, inicial: number, restante: number) => ({
      id,
      initialQuantity: new Decimal(inicial),
      remainingQuantity: new Decimal(restante),
      receivedDate: new Date('2026-05-10'),
      status,
      unit: 'KILOGRAM',
      depletedAt: null,
    })
    const renglonCon = (...batches: ReturnType<typeof lote>[]) =>
      makeItem({
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: new Decimal(5),
        rawMaterial: {
          venueId: VENUE_ID,
          id: RM_ID,
          name: 'Carne',
          unit: 'KILOGRAM',
          currentStock: new Decimal(0),
          perishable: false,
          shelfLifeDays: null,
        },
        batches,
      })
    const guardar = (quantityReceived: number | undefined, receiveStatus: PurchaseOrderItemStatus = PurchaseOrderItemStatus.RECEIVED) =>
      updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus, quantityReceived } as any)
    const nadaSeMovio = () => {
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterialMovement.create).not.toHaveBeenCalled()
    }

    it('🔴 «Recibido 5» otra vez con el lote de 5 retenido no crea otro lote ni mueve el saldo', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(renglonCon(lote('b1', BatchStatus.QUARANTINED, 5, 5)))
      await guardar(5)
      nadaSeMovio()
    })

    it('🔴 ampliar a 7 con 5 retenidas mete sólo 2 (lote nuevo de 2, saldo +2)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(renglonCon(lote('b1', BatchStatus.QUARANTINED, 5, 5)))
      await guardar(7)
      expect(mockedPrisma.stockBatch.create.mock.calls[0][0].data.initialQuantity.toString()).toBe('2')
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('2')
    })

    it('🔴 bajar más de lo que cubre lo vivo con un lote retenido ⇒ 409 «libéralo antes» y no toca nada', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        renglonCon(lote('b1', BatchStatus.ACTIVE, 2, 2), lote('b2', BatchStatus.QUARANTINED, 3, 3)),
      )
      await expect(guardar(2)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/retenido.*libéralo/i) })
      nadaSeMovio()
    })

    // Codex 2a r2 #9 y #10: lo retenido sigue contando como recibido, así que si lo vivo cubre la baja el total queda bien
    // (2 vivas + 3 retenidas, guardar 4 ⇒ 1 viva + 3 retenidas; al liberar, 4). Una orden que el error de antes dejó con lotes
    // de más (12 en lotes por 7 en el renglón) se puede terminar de recibir: la baja sale de lo vivo.
    it('bajar lo que lo vivo cubre con un lote retenido saca de lo vivo y deja el retenido', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        renglonCon(lote('b1', BatchStatus.ACTIVE, 2, 2), lote('b2', BatchStatus.QUARANTINED, 3, 3)),
      )
      await guardar(4)
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('-1')
      expect(mockedPrisma.stockBatch.update.mock.calls.map((c: any[]) => c[0].where.id)).toEqual(['b1'])
    })

    // Codex bloque 0 r1 #1 y #4: el lote se cuenta por su número guardado, como el resto del inventario (liberar, la venta). Si el
    // insumo cambió de unidad con existencias nada se convierte en ningún lado: eso es deuda aparte (docs/audit/deuda-encontrada.md).
    it('el insumo pasó de «pieza» a «unidad» (1 a 1): bajar de 5 a 4 saca 1 del lote vivo, sin 409', async () => {
      const item = renglonCon({ ...lote('b1', BatchStatus.ACTIVE, 5, 5), unit: 'PIECE' })
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)
      await guardar(4)
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('-1')
      expect(mockedPrisma.stockBatch.update.mock.calls[0][0].where.id).toBe('b1')
    })

    it('Codex r1 #5 · volver a guardar 1 oz (28.3495 g, guardado 28.350 g) con el lote caducado no se ve como baja ni mete nada', async () => {
      const item = renglonCon({ ...lote('b1', BatchStatus.EXPIRED, 28.35, 28.35), unit: 'GRAM' })
      item.unit = 'OUNCE' as any
      item.quantityReceived = new Decimal(1)
      item.rawMaterial = { ...item.rawMaterial, unit: 'GRAM' } as any
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)
      await guardar(1)
      nadaSeMovio()
    })

    it('Codex r1 #8 · recibió 5, vendió 4 y retuvo 1: corregir a 3 dice «ya se consumieron 4», no «libéralo»', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(renglonCon(lote('b1', BatchStatus.QUARANTINED, 5, 1)))
      await expect(guardar(3)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/consumieron o caducaron 4/) })
      nadaSeMovio()
    })

    it('Codex r1 #8 · recibió 5, vendió 4 y retuvo 1: corregir a 4 sí pide liberarlo (liberado, la baja pasa)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(renglonCon(lote('b1', BatchStatus.QUARANTINED, 5, 1)))
      await expect(guardar(4)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/retenido.*libéralo/) })
      nadaSeMovio()
    })

    it('🔴 «Dañado» con un lote retenido ⇒ 409, no se vacía lo vivo dejando el retenido para volver al liberar', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        renglonCon(lote('b1', BatchStatus.ACTIVE, 2, 2), lote('b2', BatchStatus.QUARANTINED, 3, 3)),
      )
      await expect(guardar(undefined, PurchaseOrderItemStatus.DAMAGED)).rejects.toMatchObject({ statusCode: 409 })
      nadaSeMovio()
    })

    it('🔴 «Recibido 5» otra vez con el lote caducado no crea otro lote (lo caducado ya salió como merma)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(renglonCon(lote('b1', BatchStatus.EXPIRED, 5, 5)))
      await guardar(5)
      nadaSeMovio()
    })

    it('bajar por debajo de lo que caducó ⇒ 400 (no se puede sacar lo que ya salió), sin tocar nada', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        renglonCon(lote('b1', BatchStatus.ACTIVE, 3, 3), lote('b2', BatchStatus.EXPIRED, 2, 2)),
      )
      await expect(guardar(1)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/caduc/i) })
      nadaSeMovio()
    })

    it('con 3 vivas y 2 caducadas, guardar 4 saca 1 de lo vivo (no crea lote)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        renglonCon(lote('b1', BatchStatus.ACTIVE, 3, 3), lote('b2', BatchStatus.EXPIRED, 2, 2)),
      )
      await guardar(4)
      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('-1')
      expect(mockedPrisma.stockBatch.update.mock.calls[0][0].where.id).toBe('b1')
    })

    it('un lote que una corrección dejó en 0 (retenido con inicial 0) no cuenta ni frena bajar', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        renglonCon(lote('b1', BatchStatus.ACTIVE, 3, 3), lote('b0', BatchStatus.QUARANTINED, 0, 0)),
      )
      await guardar(1)
      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock.increment.toString()).toBe('-2')
    })
  })

  // ────────────────────────────────────────────────────────────────────────
  // COSTO DEL INSUMO AL RECIBIR (hz:a66e7173:D10)
  // ────────────────────────────────────────────────────────────────────────
  describe('costo del insumo al recibir (hz:a66e7173:D10)', () => {
    /** El candado del insumo devuelve saldo Y costo vigente: 100 g a $0.50. */
    const conSaldo = (saldo: number, costoVigente: number) =>
      mockedPrisma.$queryRaw.mockResolvedValue([{ currentStock: new Decimal(saldo), costPerUnit: new Decimal(costoVigente) }])

    it('💰 recibir 100 g a $0.60 sobre 100 g a $0.50 deja el costo en $0.55 (promedio) en el MISMO update del saldo', async () => {
      conSaldo(100, 0.5)
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(100),
          unit: 'GRAM',
          unitPrice: new Decimal('0.60'),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Harina',
            unit: 'GRAM',
            currentStock: new Decimal(100),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 100,
      } as any)

      expect(mockedPrisma.rawMaterial.update).toHaveBeenCalledTimes(1)
      const { data } = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      expect(data.currentStock.increment.toString()).toBe('100')
      expect(data.costPerUnit.toString()).toBe('0.55')
      expect(data.avgCostPerUnit.toString()).toBe('0.55')
    })

    it('la orden en kilos de un insumo en gramos usa el costo POR GRAMO ($10/kg → $0.01/g)', async () => {
      conSaldo(0, 0.02)
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(1),
          unit: 'KILOGRAM',
          unitPrice: new Decimal(10),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Harina',
            unit: 'GRAM',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 1,
      } as any)

      const { data } = mockedPrisma.rawMaterial.update.mock.calls[0][0]
      expect(data.costPerUnit.toString()).toBe('0.01')
      expect(data.avgCostPerUnit.toString()).toBe('0.01')
    })

    it('con presentación (caja de 12 kg a $360) el costo es $30/kg', async () => {
      conSaldo(0, 0)
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(2),
          unit: 'KILOGRAM',
          unitPrice: new Decimal(360),
          presentationName: 'caja',
          presentationFactor: new Decimal(12),
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 2,
      } as any)

      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.costPerUnit.toString()).toBe('30')
    })

    // Codex r1 #2: el costo por unidad del insumo es una conversión de precio, no «precio × delta ÷ delta redondeado»: 1 oz a $10
    // es $352.7399/kg (10 ÷ 0.0283495), igual que POST /receive, no $357.1429 (10 ÷ 0.028).
    it('1 oz a $10 de un insumo en kilos cuesta $352.73990723/kg (8 decimales, hz:ca369b5a:D1), el mismo número que POST /receive', async () => {
      conSaldo(0, 0)
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(1),
          unit: 'OUNCE',
          unitPrice: new Decimal(10),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Especia',
            unit: 'KILOGRAM',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 1,
      } as any)

      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data.costPerUnit.toString()).toBe('352.73990723')
    })

    // Codex r2 #3: el lote y el kardex de este camino quedan como antes (el kardex guarda lo pagado: 1 oz × $10 = $10).
    it('el kardex del renglón sigue guardando lo pagado ($10 por 1 oz), no precio exacto × cantidad redondeada', async () => {
      conSaldo(0, 0)
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          quantityOrdered: new Decimal(1),
          unit: 'OUNCE',
          unitPrice: new Decimal(10),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Especia',
            unit: 'KILOGRAM',
            currentStock: new Decimal(0),
            perishable: false,
            shelfLifeDays: null,
          },
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 1,
      } as any)

      expect(mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data.costImpact.toFixed(2)).toBe('10.00')
    })

    it('bajar lo recibido («Dañado») no toca el costo ni el promedio (como una devolución en Odoo)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(
        makeItem({
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: new Decimal(4),
          rawMaterial: {
            venueId: VENUE_ID,
            id: RM_ID,
            name: 'Carne',
            unit: 'KILOGRAM',
            currentStock: new Decimal(4),
            perishable: false,
            shelfLifeDays: null,
          },
          batches: [
            {
              id: 'b1',
              initialQuantity: new Decimal(4),
              remainingQuantity: new Decimal(4),
              receivedDate: new Date('2026-05-10'),
              status: BatchStatus.ACTIVE,
              unit: 'KILOGRAM',
              depletedAt: null,
            },
          ],
        }),
      )

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any)

      expect(mockedPrisma.rawMaterial.update.mock.calls[0][0].data).toEqual({ currentStock: { increment: expect.any(Decimal) } })
    })
  })

  // hz:b269897f:D1, dirección 1: el PUT del renglón trae lo que vio quien capturó y se compara con el renglón bloqueado.
  describe('lo que vio quien capturó (quantityReceivedBefore)', () => {
    const recibido5 = () =>
      makeItem({
        quantityReceived: new Decimal(5),
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        batches: [
          {
            id: 'b1',
            initialQuantity: new Decimal(5),
            remainingQuantity: new Decimal(5),
            status: BatchStatus.ACTIVE,
            unit: 'KILOGRAM',
            depletedAt: null,
          },
        ],
      })

    it('🔴 «Dañado» con «vi 0» después de que otra entrega metió 5: 409 «La orden cambió» y no revierte nada', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido5())

      const error = await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.DAMAGED,
        quantityReceivedBefore: 0,
      } as any).catch(e => e)

      expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
      expect(mockedPrisma.purchaseOrderItem.update).not.toHaveBeenCalled()
      expect(mockedPrisma.stockBatch.update).not.toHaveBeenCalled()
    })

    it('con lo que vio igual al renglón bloqueado, sigue como hoy', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem())

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 4,
        quantityReceivedBefore: 0,
      } as any)

      expect(mockedPrisma.stockBatch.create).toHaveBeenCalledTimes(1)
    })

    it('🔴 el sello «Recibió»: sin mercancía antes, la primera entrega reemplaza el sello que hubiera', async () => {
      // La primera lectura es «¿ya había entrado mercancía?» (no); luego el renglón.
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValueOnce(null).mockResolvedValue(makeItem())
      mockedPrisma.purchaseOrder.findUnique.mockResolvedValue({
        id: PO_ID,
        status: 'CONFIRMED',
        receivedBy: 'staff-sin-mercancia',
        receivedDate: new Date('2026-08-01T12:00:00.000Z'),
        items: [{ receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityOrdered: new Decimal(10), quantityReceived: new Decimal(4) }],
      })

      await updatePurchaseOrderItemStatus(
        VENUE_ID,
        PO_ID,
        ITEM_ID,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 4 } as any,
        'staff-1',
      )

      expect(mockedPrisma.purchaseOrder.update.mock.calls.at(-1)[0].data).toMatchObject({ receivedBy: 'staff-1' })
    })

    // Codex r5 #1: sin «vi» el PUT se porta como `develop`. La meta es absoluta: otra recepción ya metió los 5 que este cliente
    // viejo vuelve a guardar, así que no entra nada (ni otro lote ni otro saldo).
    it('🔴 cliente viejo sin «vi», otra recepción entró antes: 200 sin sumar otra vez (como develop)', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(recibido5())

      await updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 5,
      } as any)

      expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
      expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    })

    // Codex r5 #9: el sello «Recibió» sólo lo pone una operación que metió mercancía en ESA llamada. Marcar «Dañado» un renglón sin
    // nada recibido, en una orden histórica sin nombre que ya tenía mercancía, no la sella con quien sólo marcó.
    it('🔴 «Dañado» sin mercancía en una orden histórica sin nombre: no la sella', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(makeItem())
      mockedPrisma.purchaseOrder.findUnique.mockResolvedValue({
        id: PO_ID,
        status: 'PARTIAL',
        receivedBy: null,
        receivedDate: null,
        items: [
          { receiveStatus: PurchaseOrderItemStatus.DAMAGED, quantityOrdered: new Decimal(10), quantityReceived: new Decimal(0) },
          { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityOrdered: new Decimal(10), quantityReceived: new Decimal(4) },
        ],
      })

      await updatePurchaseOrderItemStatus(
        VENUE_ID,
        PO_ID,
        ITEM_ID,
        { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any,
        'staff-que-marco',
      )

      expect(mockedPrisma.purchaseOrder.update).toHaveBeenCalledTimes(1)
      expect(mockedPrisma.purchaseOrder.update).toHaveBeenCalledWith({
        where: { id: PO_ID },
        data: { status: 'PARTIAL', updatedAt: expect.any(Date) },
      })
    })
  })

  // ────────────────────────────────────────────────────────────────────────
  // REGRESSION: not-found errors still raise correctly
  // ────────────────────────────────────────────────────────────────────────
  describe('Validation regressions', () => {
    it('raises 404 when item does not belong to the PO/venue', async () => {
      mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(null)

      await expect(
        updatePurchaseOrderItemStatus(VENUE_ID, PO_ID, ITEM_ID, {
          receiveStatus: PurchaseOrderItemStatus.RECEIVED,
          quantityReceived: 1,
        } as any),
      ).rejects.toThrow(AppError)
    })
  })
})
