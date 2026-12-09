/**
 * «Lotes con importe», F1, T5 (hz:77bc0e80:D41), E19 (provisional, T8): cancelar una venta que restó un insumo SIN lote (D14)
 * regresa lo que sobra de la deuda en un lote NUEVO; prendido ese lote nace con `centavos(costo vigente × lo que queda en él)`.
 * El movimiento de la devolución sigue sin `costImpact` (lo decide T8). Apagado, nada nuevo.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.mock('@/services/dashboard/fifoBatch.service', () => ({
  ...jest.requireActual('@/services/dashboard/fifoBatch.service'),
  crearLoteEnTx: jest.fn(),
}))

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const cancelar = () => reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })
const datosDelLote = () => (crearLoteEnTx as jest.Mock).mock.calls[0][2]
const movimiento = () => prismaMock.rawMaterialMovement.create.mock.calls[0][0].data as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation((async (cb: any) => cb(prismaMock)) as any)
  // El vale SALE aplicado; restó 3 piezas del insumo SIN lote.
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'p1', status: 'APPLIED' }] as any)
  prismaMock.inventoryPosting.findFirst.mockResolvedValue(null)
  prismaMock.inventoryPosting.findUnique.mockResolvedValue({ id: 'p1', lines: [{ id: 'l1' }] } as any)
  prismaMock.inventoryMovement.findMany.mockResolvedValue([])
  prismaMock.rawMaterialMovement.findMany.mockResolvedValue([
    { quantity: D(-3), rawMaterialId: 'rm-1', batchId: null, unit: 'PIECE' },
  ] as any)
  prismaMock.inventoryPosting.create.mockResolvedValue({ id: 'rev' } as any)
  // Ya sin deuda: el saldo pasa de 2 a 5 y las 3 van a un lote nuevo al costo vigente 0.335.
  prismaMock.rawMaterial.update.mockResolvedValue({ currentStock: D(5), costPerUnit: D('0.335') } as any)
  prismaMock.rawMaterialMovement.create.mockResolvedValue({} as any)
  prismaMock.inventoryPostingLine.create.mockResolvedValue({} as any)
  ;(crearLoteEnTx as jest.Mock).mockResolvedValue({ id: 'lote-nuevo' })
})
afterEach(() => fijarInterruptorDeLotes(null))

it('apagado: el lote nuevo no recibe nada nuevo y el movimiento sigue sin costImpact', async () => {
  await cancelar()

  expect(datosDelLote().prendido).toBe(false) // la lectura de quien llama baja siempre, también apagado
  expect(datosDelLote().importe).toBeUndefined()
  expect(movimiento()).not.toHaveProperty('costImpact')
  expect(movimiento().batchId).toBe('lote-nuevo')
})

it('prendido: importe = centavos(0.335 × 3) = $1.01; el movimiento sigue sin costImpact (T8)', async () => {
  fijarInterruptorDeLotes(new Date())

  await cancelar()

  expect(datosDelLote().prendido).toBe(true)
  expect(D(datosDelLote().importe).toString()).toBe('1.01')
  expect(movimiento()).not.toHaveProperty('costImpact')
})
