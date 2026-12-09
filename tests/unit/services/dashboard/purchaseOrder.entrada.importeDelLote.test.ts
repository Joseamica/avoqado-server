/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41), E8: en un renglón que sigue la regla de hoy (ya traía algo recibido antes de
 * prender, sin marca), recibir crea el lote con importe prendido, `centavos(lo que hoy dice el movimiento)` = precio de la orden por
 * unidad del insumo × lo recibido, y el movimiento PURCHASE lleva ese importe. Apagado, nada nuevo. El renglón nuevo, que vale a la
 * tarifa de su total, está en `purchaseOrder.tarifa.importeDelLote.test.ts` (T6).
 */
import { Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { receivePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  crearLoteEnTx: jest.fn(),
}))

const VENUE_ID = 'venue-1'
const PO_ID = 'po-1'
const insumo = {
  id: 'rm-harina',
  venueId: VENUE_ID,
  name: 'Harina',
  unit: Unit.GRAM,
  currentStock: new Decimal(100),
  perishable: false,
  shelfLifeDays: null,
}
const orden = () => ({
  id: PO_ID,
  venueId: VENUE_ID,
  orderNumber: 'PO-001',
  status: 'CONFIRMED',
  items: [
    {
      id: 'poi-1',
      productId: null,
      product: null,
      rawMaterial: insumo,
      rawMaterialId: 'rm-harina',
      quantityOrdered: new Decimal(500),
      quantityReceived: new Decimal(0),
      unit: Unit.GRAM,
      unitPrice: new Decimal('0.0333'),
      presentationFactor: null,
    },
  ],
})
const recibir = () =>
  receivePurchaseOrder(
    VENUE_ID,
    PO_ID,
    { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: 'poi-1', quantityReceived: 50 }] } as any,
    'staff-1',
  )
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => prismaMock.rawMaterialMovement.create.mock.calls[0][0].data as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
  prismaMock.purchaseOrder.findFirst.mockResolvedValue(orden())
  prismaMock.purchaseOrder.findUnique.mockResolvedValue(orden())
  prismaMock.purchaseOrder.update.mockResolvedValue({})
  prismaMock.purchaseOrderItem.update.mockResolvedValue({})
  prismaMock.purchaseOrderItem.findFirst.mockResolvedValue({ quantityReceived: new Decimal(0), quantityOrdered: new Decimal(500) } as any)
  prismaMock.rawMaterial.update.mockResolvedValue({ ...insumo, currentStock: new Decimal(150) })
  prismaMock.rawMaterialMovement.create.mockResolvedValue({})
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-1', batchNumber: 'B-1', costPerUnit: new Decimal('0.0333') })
})
afterEach(() => fijarInterruptorDeLotes(null))

it('apagado: el lote no recibe nada nuevo y el movimiento lleva el costImpact de hoy (0.0333 × 50, sin redondear)', async () => {
  await recibir()

  expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
  expect(datosDelLote().importe).toBeUndefined()
  expect(new Decimal(movimiento().costImpact).toString()).toBe('1.665')
})

it('prendido, renglón con la regla de hoy: importe = centavos(0.0333 × 50) = $1.67, y el movimiento PURCHASE lleva ese importe', async () => {
  fijarInterruptorDeLotes(new Date())
  // Ya había entrado 1 g antes de prender (un lote, sin marca): sigue la regla de hoy hasta cerrarse (T6).
  prismaMock.purchaseOrderItem.findFirst.mockResolvedValue({
    quantityReceived: new Decimal(1),
    quantityOrdered: new Decimal(500),
    total: new Decimal('16.65'),
    valuedAtLineRate: null,
  } as any)
  prismaMock.stockBatch.aggregate.mockResolvedValue({ _sum: { initialQuantity: new Decimal(1) }, _count: { _all: 1 } } as any)

  await recibir()

  expect(datosDelLote().prendido).toBe(true)
  expect(new Decimal(datosDelLote().importe).toString()).toBe('1.67')
  expect(new Decimal(movimiento().costImpact).toString()).toBe('1.67')
})
