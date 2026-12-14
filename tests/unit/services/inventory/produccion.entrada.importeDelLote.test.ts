/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41), E28 (definitivo): «Registrar producción» crea cada lote con importe prendido,
 * `centavos(costo del insumo × cantidad)`, y su movimiento lleva ese importe. Apagado, nada nuevo.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'
import { registrarProduccion } from '@/services/inventory/produccion.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ crearLoteEnTx: jest.fn(), deductStockFIFOInTx: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const tx = {
  inventoryProductionRun: { create: jest.fn(), update: jest.fn(), findMany: jest.fn() },
  $queryRaw: jest.fn(),
  rawMaterial: { update: jest.fn() },
  rawMaterialMovement: { create: jest.fn() },
  staff: { findMany: jest.fn() },
}
jest.mock('@/utils/serializableRetry', () => ({
  withDeadlockRetry: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
  withSerializableRetry: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { inventoryProductionRun: { findUnique: jest.fn() } },
}))

const D = (v: string | number) => new Prisma.Decimal(v)
const VENUE = 'cvenue000000000000000000a'
const CUERNO = 'craw0000000000000000000aa'
const insumo = {
  id: CUERNO,
  name: 'Cuerno horneado',
  unit: 'PIECE',
  active: true,
  deletedAt: null,
  producedInHouse: true,
  costPerUnit: D('0.335'),
  perishable: false,
  shelfLifeDays: null,
}
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => tx.rawMaterialMovement.create.mock.calls[0][0].data
const producir = () =>
  registrarProduccion(VENUE, 'cstaff00000000000000000a', { idempotencyKey: 'k-1', items: [{ rawMaterialId: CUERNO, quantity: 3 }] })

beforeEach(() => {
  jest.clearAllMocks()
  ;(prisma.inventoryProductionRun.findUnique as jest.Mock).mockResolvedValue(null)
  tx.inventoryProductionRun.create.mockResolvedValue({ id: 'crun00000000000000000000a' })
  tx.inventoryProductionRun.update.mockResolvedValue({})
  tx.$queryRaw.mockResolvedValue([insumo])
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-1', costPerUnit: D('0.335'), batchNumber: 'B1' })
  tx.rawMaterial.update.mockResolvedValue({ currentStock: D(3) })
  tx.rawMaterialMovement.create.mockResolvedValue({})
})
afterEach(() => fijarInterruptorDeLotes(null))

it('apagado: el lote no recibe nada nuevo y el movimiento lleva el costImpact de hoy (0.335 × 3, sin redondear)', async () => {
  await producir()

  expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
  expect(datosDelLote().importe).toBeUndefined()
  expect(D(movimiento().costImpact).toString()).toBe('1.005')
})

it('prendido: importe = centavos(0.335 × 3) = $1.01 (mitad hacia arriba), y el movimiento lleva ese importe', async () => {
  fijarInterruptorDeLotes(new Date())

  await producir()

  expect(datosDelLote().prendido).toBe(true)
  expect(D(datosDelLote().importe).toString()).toBe('1.01')
  expect(D(movimiento().costImpact).toString()).toBe('1.01')
})
