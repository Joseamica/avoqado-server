/**
 * Regression tests for the mobile receiveStock flow (TPV/POS apps).
 *
 * Bug (auditoría FIFO 2026-06-11): receiveStock incrementaba
 * RawMaterial.currentStock y creaba el movimiento, pero NUNCA creaba el
 * StockBatch (stock invisible para FIFO), no convertía unidades OC→insumo
 * (recibir 5 KG de un insumo en GRAM sumaba 5 en vez de 5000), corría fuera
 * de transacción y aceptaba sobre-recepciones ilimitadas.
 *
 * Estos tests fallan con la implementación rota y pasan con el fix (que
 * delega en applyItemReceiveStatusInTx, la misma lógica del dashboard).
 */

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { BadRequestError } from '@/errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { PurchaseOrderItemStatus, RawMaterialMovementType } from '@prisma/client'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    purchaseOrder: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    purchaseOrderItem: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    rawMaterial: { findFirst: jest.fn(), update: jest.fn() },
    stockBatch: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
    rawMaterialMovement: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}))

jest.mock('@/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const mockedPrisma = prisma as unknown as Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock }

const VENUE_ID = 'venue-1'
const PO_ID = 'po-1'
const ITEM_ID = 'item-1'
const RM_ID = 'rm-1'

/** Item de OC: 5 KILOGRAM ordenados a $5/KG de un insumo almacenado en GRAM con 1000g. */
function makeItem(overrides: Partial<any> = {}) {
  return {
    id: ITEM_ID,
    purchaseOrderId: PO_ID,
    rawMaterialId: RM_ID,
    quantityOrdered: new Decimal(5),
    quantityReceived: new Decimal(0),
    unit: 'KILOGRAM',
    receiveStatus: PurchaseOrderItemStatus.PENDING,
    unitPrice: new Decimal(5),
    total: new Decimal(25),
    notes: null,
    rawMaterial: {
      id: RM_ID,
      name: 'Harina',
      sku: 'HAR-01',
      unit: 'GRAM',
      currentStock: new Decimal(1000),
      perishable: false,
      shelfLifeDays: null,
    },
    batches: [],
    purchaseOrder: { id: PO_ID, orderNumber: 'PO-MOB-001' },
    ...overrides,
  }
}

function makePo(items: any[], status = 'CONFIRMED') {
  const now = new Date('2026-06-10T12:00:00.000Z')
  return {
    id: PO_ID,
    venueId: VENUE_ID,
    status,
    orderNumber: 'PO-MOB-001',
    supplier: { id: 'sup-1', name: 'Proveedor' },
    supplierId: 'sup-1',
    items,
    orderDate: now,
    expectedDeliveryDate: null,
    receivedDate: null,
    subtotal: new Decimal(25),
    taxAmount: new Decimal(0),
    total: new Decimal(25),
    notes: null,
    createdBy: 'staff-1',
    createdAt: now,
    updatedAt: now,
  }
}

function wireTransaction(overrides: Record<string, unknown> = {}) {
  mockedPrisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
    const tx = {
      ...overrides,
      purchaseOrder: overrides.purchaseOrder ?? mockedPrisma.purchaseOrder,
      purchaseOrderItem: mockedPrisma.purchaseOrderItem,
      rawMaterial: mockedPrisma.rawMaterial,
      stockBatch: mockedPrisma.stockBatch,
      rawMaterialMovement: mockedPrisma.rawMaterialMovement,
      // D14: la entrada lee el saldo del insumo bajo candado (FOR UPDATE) antes de subirlo.
      $queryRaw: jest.fn().mockResolvedValue([{ currentStock: new Decimal(1000) }]),
    }
    return cb(tx)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  wireTransaction()
  const item = makeItem()
  mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([item]))
  mockedPrisma.purchaseOrder.update.mockResolvedValue({})
  mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(item)
  mockedPrisma.purchaseOrderItem.update.mockResolvedValue({})
  // Bajo el candado se relee lo recibido de cada renglón (hz:b269897f:D1); sin cruce, es lo mismo que la lectura de antes.
  mockedPrisma.purchaseOrderItem.findMany.mockImplementation(async ({ where }: any) => {
    const po = await mockedPrisma.purchaseOrder.findFirst.mock.results[0].value
    return po.items.filter((i: any) => where.id.in.includes(i.id)).map((i: any) => ({ id: i.id, quantityReceived: i.quantityReceived }))
  })
  mockedPrisma.rawMaterial.findFirst.mockResolvedValue(item.rawMaterial)
  mockedPrisma.rawMaterial.update.mockResolvedValue({})
  mockedPrisma.rawMaterialMovement.create.mockResolvedValue({})
  mockedPrisma.stockBatch.findFirst.mockResolvedValue(null)
  mockedPrisma.stockBatch.create.mockImplementation(async ({ data }: any) => ({ id: 'batch-new', ...data }))
})

describe('receiveStock (mobile) — invariante FIFO y conversión de unidades', () => {
  it('🔴 revisa el estado de la orden con la orden BLOQUEADA: si «No recibido» la canceló en medio, no mete nada (hz:a66e7173:D1)', async () => {
    // Antes de la transacción la orden estaba CONFIRMED; con el candado ya está CANCELLED.
    mockedPrisma.purchaseOrder.findFirst.mockResolvedValueOnce(makePo([makeItem()])).mockResolvedValueOnce({ status: 'CANCELLED' })

    await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 2 }], 'staff-1')).rejects.toBeInstanceOf(
      BadRequestError,
    )
    expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('crea un StockBatch por la cantidad recibida (en unidad del insumo, costo normalizado)', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(mockedPrisma.stockBatch.create).toHaveBeenCalledTimes(1)
    const batch = mockedPrisma.stockBatch.create.mock.calls[0][0].data
    expect(new Decimal(batch.initialQuantity).toNumber()).toBe(5000) // 5 KG → 5000 g
    expect(new Decimal(batch.remainingQuantity).toNumber()).toBe(5000)
    expect(batch.unit).toBe('GRAM')
    expect(new Decimal(batch.costPerUnit).toNumber()).toBeCloseTo(0.005, 10) // $5/KG → $0.005/g
    expect(batch.purchaseOrderItemId).toBe(ITEM_ID)
  })

  it('convierte la cantidad a la unidad del insumo al actualizar currentStock y el movimiento', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    const stockArg = mockedPrisma.rawMaterial.update.mock.calls[0][0].data.currentStock
    // Incremento atómico: se aserta el DELTA (5000 g = 5 KG), no el resultado.
    expect(stockArg).toHaveProperty('increment')
    expect(new Decimal(stockArg.increment).toNumber()).toBe(5000) // 1000 g + 5000 g = 6000 g

    const movement = mockedPrisma.rawMaterialMovement.create.mock.calls[0][0].data
    expect(movement.type).toBe(RawMaterialMovementType.PURCHASE)
    expect(new Decimal(movement.quantity).toNumber()).toBe(5000)
    expect(movement.unit).toBe('GRAM')
    expect(movement.batchId).toBeDefined()
  })

  it('rechaza sobre-recepción: recibir más de lo ordenado lanza error y no toca inventario', async () => {
    const partialItem = makeItem({ quantityReceived: new Decimal(4) })
    mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([partialItem]))
    mockedPrisma.purchaseOrderItem.findFirst.mockResolvedValue(partialItem)

    await expect(receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 2 }], 'staff-1')).rejects.toThrow(BadRequestError)

    expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
    expect(mockedPrisma.rawMaterial.update).not.toHaveBeenCalled()
    expect(mockedPrisma.rawMaterialMovement.create).not.toHaveBeenCalled()
  })

  // Codex D14 r6: la bitácora se escribe al CONFIRMAR toda la recepción. Si un renglón posterior la rechaza, se deshace
  // completa y no puede quedar «Artículo de la orden recibido» del renglón anterior.
  it('🔴 un renglón posterior rechazado no deja en la bitácora el renglón anterior', async () => {
    const harina = makeItem()
    const azucar = makeItem({ id: 'item-2', quantityReceived: new Decimal(4) }) // otra encargada ya recibió 4 de 5
    mockedPrisma.purchaseOrder.findFirst.mockResolvedValue(makePo([harina, azucar]))

    await expect(
      receiveStock(
        PO_ID,
        VENUE_ID,
        [
          { itemId: ITEM_ID, receivedQuantity: 5 },
          { itemId: 'item-2', receivedQuantity: 2 },
        ],
        'staff-1',
      ),
    ).rejects.toThrow(BadRequestError)

    expect(mockedPrisma.rawMaterial.update).toHaveBeenCalledTimes(1) // la harina sí se aplicó dentro de la tx deshecha
    expect(logAction).not.toHaveBeenCalled()
  })

  it('la recepción confirmada deja su asiento en la bitácora', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'PURCHASE_ORDER_ITEM_RECEIVED' }))
  })

  it('🔴 calcula el estado de la orden DENTRO de la transacción, con la orden bloqueada (Codex r4 #2, hz:a66e7173:D1)', async () => {
    // La orden de la transacción es otro doble: lo que se escribe ahí queda bajo el candado; lo que se escribe con `prisma` va
    // después del commit, donde un «Dañado» guardado en medio quedaba pisado con «Recibida».
    const ordenEnLaTx = {
      findFirst: jest.fn().mockResolvedValueOnce({ status: 'CONFIRMED' }),
      findUnique: jest
        .fn()
        .mockResolvedValueOnce(makePo([makeItem({ quantityReceived: new Decimal(5), receiveStatus: PurchaseOrderItemStatus.RECEIVED })])),
      update: jest.fn().mockResolvedValue({}),
    }
    wireTransaction({ purchaseOrder: ordenEnLaTx })

    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(ordenEnLaTx.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'RECEIVED' }) }))
    expect(mockedPrisma.purchaseOrder.update).not.toHaveBeenCalled()
  })

  it('🔴 con número, si no se puede guardar el rechazo, el error sale tal cual (500) y no un 409: el panel conserva el número (hz:b269897f:D1, r2 #1)', async () => {
    const create = jest.fn().mockRejectedValue(new Error('la base no contestó'))
    wireTransaction({
      venue: { findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) },
      idempotencyRequest: { findUnique: jest.fn().mockResolvedValue(null), create },
    })
    // Bajo el candado otra recepción ya subió el renglón: «La orden cambió».
    mockedPrisma.purchaseOrderItem.findMany.mockResolvedValue([{ id: ITEM_ID, quantityReceived: new Decimal(2) }])

    const error = await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 1 }], 'staff-1', 'k1').catch(e => e)

    expect(create).toHaveBeenCalled()
    expect(error).toMatchObject({ message: 'la base no contestó' })
    expect(error.statusCode).toBeUndefined()
    expect(mockedPrisma.stockBatch.create).not.toHaveBeenCalled()
  })

  it('procesa la recepción dentro de una transacción (batch + stock + movimiento atómicos)', async () => {
    await receiveStock(PO_ID, VENUE_ID, [{ itemId: ITEM_ID, receivedQuantity: 5 }], 'staff-1')

    expect(mockedPrisma.$transaction).toHaveBeenCalled()
  })
})
