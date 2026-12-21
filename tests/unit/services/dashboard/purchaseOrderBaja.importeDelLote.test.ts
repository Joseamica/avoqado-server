/**
 * «Lotes con importe», F1, T3 (hz:77bc0e80:D41): la corrección de una compra que BAJA lo recibido saca de los lotes del renglón
 * con R1 cuando el interruptor está prendido, y deja UN movimiento con −Σ tomado. Apagado: lo de hoy (el precio de la orden).
 */
import prisma from '@/utils/prismaClient'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'
import { Decimal } from '@prisma/client/runtime/library'
import { BatchStatus, PurchaseOrderItemStatus } from '@prisma/client'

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
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const db = prisma as any
const D = (v: Decimal.Value) => new Decimal(v)

/** Renglón recibido de 3 kg a $10/kg con un lote de 3 kg que guarda $10.00 (no $30: así se ve que manda el importe del lote). */
function renglonRecibido(recibido: string) {
  return {
    id: 'item-1',
    purchaseOrderId: 'po-1',
    rawMaterialId: 'rm-1',
    quantityOrdered: D(10),
    quantityReceived: D(recibido),
    unit: 'KILOGRAM',
    receiveStatus: PurchaseOrderItemStatus.RECEIVED,
    unitPrice: D(10),
    total: D(100),
    notes: null,
    rawMaterial: {
      venueId: 'venue-1',
      id: 'rm-1',
      name: 'Harina',
      unit: 'KILOGRAM',
      currentStock: D(recibido),
      perishable: false,
      shelfLifeDays: null,
    },
    batches: [
      {
        id: 'lote-1',
        initialQuantity: D(recibido),
        remainingQuantity: D(recibido),
        receivedDate: new Date('2026-05-10'),
        status: BatchStatus.ACTIVE,
        unit: 'KILOGRAM',
        depletedAt: null,
      },
    ],
    purchaseOrder: { id: 'po-1', orderNumber: 'PO-TEST-001' },
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  db.$transaction.mockImplementation(async (cb: any) => cb(db))
  db.$queryRaw.mockResolvedValue([{ currentStock: D(3) }])
  db.purchaseOrder.findUnique.mockResolvedValue({ id: 'po-1', status: 'CONFIRMED', items: [] })
  db.purchaseOrderItem.update.mockResolvedValue({})
  db.rawMaterial.update.mockResolvedValue({})
  db.rawMaterialMovement.create.mockResolvedValue({})
  db.stockBatch.update.mockResolvedValue({})
  // La relectura bajo candado contesta el importe sólo si se pide (como la base con el `omit` global).
  db.stockBatch.findMany.mockImplementation(async ({ where, select }: any) => {
    const item = await db.purchaseOrderItem.findFirst.mock.results.at(-1)?.value
    return (item?.batches ?? [])
      .filter((b: any) => where.id.in.includes(b.id))
      .map((b: any) => (select?.remainingValue ? { ...b, remainingValue: D('10.00') } : b))
  })
})
afterEach(() => fijarInterruptorDeLotes(null))

const bajarA = (q: number) =>
  updatePurchaseOrderItemStatus('venue-1', 'po-1', 'item-1', {
    receiveStatus: PurchaseOrderItemStatus.RECEIVED,
    quantityReceived: q,
  } as any)
const seleccion = () => db.stockBatch.findMany.mock.calls.at(-1)[0].select
const datosDelLote = () => db.stockBatch.update.mock.calls[0][0].data
const movimientos = () => db.rawMaterialMovement.create.mock.calls.map(([{ data }]: any) => data)

describe('corrección que baja lo recibido — apagado = hoy', () => {
  it('no pide ni escribe el importe y el movimiento vale el precio de la orden', async () => {
    db.purchaseOrderItem.findFirst.mockResolvedValue(renglonRecibido('3'))
    await bajarA(2)

    expect(seleccion()).toEqual({ id: true, status: true, remainingQuantity: true, initialQuantity: true })
    expect(datosDelLote()).not.toHaveProperty('remainingValue')
    expect(movimientos()).toHaveLength(1)
    expect(movimientos()[0].costImpact.toString()).toBe('-10') // 1 kg × $10 de la orden
  })
})

describe('corrección que baja lo recibido — prendido = R1', () => {
  beforeEach(() => fijarInterruptorDeLotes(new Date()))

  it('bajar 1 de 3 kg saca $3.33 del lote (deja $6.67) y un solo movimiento de −$3.33', async () => {
    db.purchaseOrderItem.findFirst.mockResolvedValue(renglonRecibido('3'))
    await bajarA(2)

    expect(seleccion()).toEqual({ id: true, status: true, remainingQuantity: true, initialQuantity: true, remainingValue: true })
    expect(datosDelLote().remainingValue).toEqual(D('6.67'))
    expect(movimientos()).toHaveLength(1)
    expect(movimientos()[0].costImpact.toString()).toBe('-3.33')
  })

  it('deshacer todo sin consumo deja el lote en $0 y el movimiento se lleva su importe completo', async () => {
    db.purchaseOrderItem.findFirst.mockResolvedValue(renglonRecibido('3'))
    await updatePurchaseOrderItemStatus('venue-1', 'po-1', 'item-1', { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any)

    expect(datosDelLote()).toEqual(expect.objectContaining({ remainingQuantity: D(0), remainingValue: D(0) }))
    expect(movimientos()[0].costImpact.toString()).toBe('-10')
  })
})
