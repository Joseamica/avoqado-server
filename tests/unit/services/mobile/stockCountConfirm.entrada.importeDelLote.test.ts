/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41), E17: el conteo del POS que SUBE un insumo crea su lote con importe prendido,
 * `centavos(costo vigente × lo que sube)`, y su movimiento COUNT lleva ese importe. Apagado, nada nuevo: el lote y el movimiento
 * son los de hoy (`costo × delta`, sin redondear).
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'
import { confirmStockCount } from '@/services/mobile/inventory.mobile.service'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  crearLoteEnTx: jest.fn(),
  deductStockFIFOInTx: jest.fn(),
}))
jest.mock('@/services/dashboard/rawMaterial.service', () => ({
  ...jest.requireActual('@/services/dashboard/rawMaterial.service'),
  adjustStock: jest.fn(),
  checkAndCreateLowStockAlert: jest.fn(),
}))

const COUNT_ID = 'count-1'
const VENUE_ID = 'venue-1'

function armarConteoQueSube() {
  const linea = {
    id: 'item-ing',
    productId: null,
    product: null,
    rawMaterialId: 'rm-1',
    rawMaterial: { id: 'rm-1', name: 'Harina', currentStock: new Decimal(7), unit: 'GRAM' },
    expected: 7,
    counted: 10,
    countedAt: new Date(),
  }
  prismaMock.$queryRaw.mockResolvedValueOnce([{ id: COUNT_ID, status: 'IN_PROGRESS', revision: 0, applyingAt: null }])
  prismaMock.stockCount.findFirst.mockResolvedValue({ id: COUNT_ID, venueId: VENUE_ID, status: 'IN_PROGRESS', items: [linea] } as any)
  // Relectura del insumo dentro de la tx: 7 en existencia, costo 0.333335 → sube 3.
  prismaMock.$queryRaw.mockResolvedValue([
    { currentStock: new Decimal(7), unit: 'GRAM', costPerUnit: new Decimal('0.333335'), perishable: false, shelfLifeDays: null },
  ])
}
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => prismaMock.rawMaterialMovement.create.mock.calls[0][0].data as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockReset()
  prismaMock.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prismaMock) : Promise.all(arg)))
  prismaMock.stockCount.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.stockCount.update.mockResolvedValue({})
  prismaMock.stockCountItem.update.mockResolvedValue({})
  prismaMock.stockCountItem.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.rawMaterial.update.mockResolvedValue({})
  prismaMock.rawMaterialMovement.create.mockResolvedValue({})
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-1', batchNumber: 'B-1', costPerUnit: new Decimal('0.333335') })
  armarConteoQueSube()
})
afterEach(() => fijarInterruptorDeLotes(null))

it('apagado: el lote no recibe nada nuevo y el movimiento lleva el costImpact de hoy, sin redondear', async () => {
  await confirmStockCount(COUNT_ID, VENUE_ID, 'staff-1')

  expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
  expect(datosDelLote().importe).toBeUndefined()
  expect(Number(movimiento().costImpact)).toBeCloseTo(1.000005, 6)
})

it('prendido: importe = centavos(0.333335 × 3) = $1.00, y el movimiento COUNT lleva ese importe', async () => {
  fijarInterruptorDeLotes(new Date())

  await confirmStockCount(COUNT_ID, VENUE_ID, 'staff-1')

  expect(datosDelLote().prendido).toBe(true)
  expect(new Decimal(datosDelLote().importe).toString()).toBe('1')
  expect(new Decimal(movimiento().costImpact).toString()).toBe('1')
})
