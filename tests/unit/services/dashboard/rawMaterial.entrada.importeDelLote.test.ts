/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41): los lotes que nacen en `rawMaterial.service` reciben su importe prendido.
 *  - E14 ajuste que agrega: `centavos(costo vigente × cantidad)`; su movimiento lleva ese importe.
 *  - E15 regreso de un reembolso de una venta DE ANTES de la carga (T8b): el movimiento queda como hoy (4 decimales) y sólo el lote
 *    va a centavos, sin las columnas del regreso. La venta NUEVA: rawMaterial.adjustStock.regreso.test.ts.
 *  - E21 alta con existencia: `centavos(existencia × costo)`; su movimiento, que hoy no lleva `costImpact`, lleva ese importe.
 * Apagado no pasa nada nuevo: los datos del lote y el movimiento son los de hoy.
 */
import { Unit, RawMaterialMovementType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { adjustStock, createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { crearLoteEnTx, createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { valorDelRegreso } from '@/services/inventory/costoDelRegreso'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  createStockBatch: jest.fn(),
  crearLoteEnTx: jest.fn(),
  leerSaldoConCandado: jest.fn().mockResolvedValue(new Decimal(0)),
}))
jest.mock('@/services/inventory/costoDelRegreso', () => ({
  ...jest.requireActual('@/services/inventory/costoDelRegreso'),
  valorDelRegreso: jest.fn(),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findFirst: jest.fn(), update: jest.fn(), create: jest.fn() },
    rawMaterialMovement: { create: jest.fn() },
    activityLog: { create: jest.fn() },
    lowStockAlert: { findFirst: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(), // la clase de la venta del regreso (T8b): la lee dentro de la transacción
    $executeRaw: jest.fn(),
  },
}))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const VENUE = 'venue-1'
const RM = 'rm-1'
const insumo = {
  id: RM,
  venueId: VENUE,
  name: 'Harina',
  unit: Unit.GRAM,
  currentStock: new Decimal(100),
  reorderPoint: new Decimal(0),
  costPerUnit: new Decimal('0.033333'),
  perishable: false,
  shelfLifeDays: null,
  lastCountAt: null,
}
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => (prisma.rawMaterialMovement.create as jest.Mock).mock.calls[0][0].data

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(prisma))
  ;(prisma.lowStockAlert.findFirst as jest.Mock).mockResolvedValue(null)
  ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo)
  ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue({ ...insumo, currentStock: new Decimal(130) })
  ;(prisma.rawMaterialMovement.create as jest.Mock).mockResolvedValue({})
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-1', batchNumber: 'B-1', costPerUnit: new Decimal('0.033333') })
})
afterEach(() => fijarInterruptorDeLotes(null))

describe('E14 ajuste que agrega', () => {
  const ajuste = { quantity: 30, type: RawMaterialMovementType.ADJUSTMENT } as any

  it('apagado: el lote no recibe nada nuevo y el movimiento lleva el costImpact de hoy, sin redondear', async () => {
    await adjustStock(VENUE, RM, ajuste, 'staff-1')

    expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
    expect(datosDelLote().importe).toBeUndefined()
    expect(new Decimal(movimiento().costImpact).toString()).toBe('0.99999')
  })

  it('prendido: importe = centavos(0.033333 × 30) = $1.00, y el movimiento lleva ese importe', async () => {
    fijarInterruptorDeLotes(new Date())

    await adjustStock(VENUE, RM, ajuste, 'staff-1')

    expect(datosDelLote().prendido).toBe(true)
    expect(new Decimal(datosDelLote().importe).toString()).toBe('1')
    expect(new Decimal(movimiento().costImpact).toString()).toBe('1')
  })
})

// La venta NUEVA (lote = crédito = costImpact en centavos, con sus columnas) está fijada en
// rawMaterial.adjustStock.regreso.test.ts («D33 de una venta nueva»).
describe('E15 regreso de un reembolso de una venta de antes de la carga (T8b)', () => {
  const regreso = { postingLineId: 'pl-1', orderId: 'o-1', orderItemId: 'oi-1' }
  const ajuste = { quantity: 3, type: RawMaterialMovementType.ADJUSTMENT } as any

  beforeEach(() => {
    ;(valorDelRegreso as jest.Mock).mockResolvedValue({ valor: new Decimal('10.0049'), porUnidad: new Decimal('3.33496667') })
    // Sin regresos guardados y con una salida de antes de la carga: la clase es DE_ANTES.
    ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([{ regresosNuevos: null, salidaDeAntes: true }])
  })

  it('apagado: el costo del lote y el movimiento son los del regreso, como hoy', async () => {
    await adjustStock(VENUE, RM, ajuste, 'staff-1', regreso)

    expect(datosDelLote().prendido).toBe(false)
    expect(datosDelLote().importe).toBeUndefined()
    expect(datosDelLote().costPerUnit).toBeCloseTo(3.33496667, 8)
    expect(new Decimal(movimiento().costImpact).toString()).toBe('10.0049')
  })

  it('prendido: el lote nace con centavos(valor) = $10.00; el movimiento queda como hoy ($10.0049) y sin las columnas del regreso', async () => {
    fijarInterruptorDeLotes(new Date())

    await adjustStock(VENUE, RM, ajuste, 'staff-1', regreso)

    expect(new Decimal(datosDelLote().importe).toString()).toBe('10')
    expect(new Decimal(movimiento().costImpact).toString()).toBe('10.0049')
    for (const columna of ['cogsCredit', 'cogsCreditQuantity', 'cogsCreditAfterReversal']) expect(movimiento()).not.toHaveProperty(columna)
    expect(prisma.$executeRaw).not.toHaveBeenCalled() // no guarda crédito
  })
})

describe('E21 alta con existencia', () => {
  const alta = {
    name: 'Harina',
    sku: 'HAR-1',
    unit: Unit.GRAM,
    category: 'OTHER',
    currentStock: 7,
    costPerUnit: 1.235,
    reorderPoint: 0,
    perishable: false,
    shelfLifeDays: null,
  }
  beforeEach(() => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(null) // sin SKU repetido
    ;(prisma.rawMaterial.create as jest.Mock).mockResolvedValue({ id: 'rm-nuevo', name: 'Harina' })
    ;(createStockBatch as jest.Mock).mockResolvedValue({ id: 'lote-ini', batchNumber: 'B-0', costPerUnit: new Decimal('1.235') })
  })
  const loteDelAlta = () => (createStockBatch as jest.Mock).mock.calls[0][2]

  it('apagado: el lote no recibe nada nuevo y el movimiento sigue sin costImpact', async () => {
    await createRawMaterial(VENUE, alta as any)

    expect(loteDelAlta().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
    expect(loteDelAlta().importe).toBeUndefined()
    expect(movimiento()).not.toHaveProperty('costImpact')
  })

  it('prendido: importe = centavos(7 × 1.235) = $8.65 (8.645 mitad hacia arriba), y el movimiento lleva ese importe', async () => {
    fijarInterruptorDeLotes(new Date())

    await createRawMaterial(VENUE, alta as any)

    expect(new Decimal(loteDelAlta().importe).toString()).toBe('8.65')
    expect(new Decimal(movimiento().costImpact).toString()).toBe('8.65')
  })
})
