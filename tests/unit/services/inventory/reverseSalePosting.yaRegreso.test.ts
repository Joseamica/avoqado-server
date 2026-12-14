/**
 * Codex c1 #3 (hz:fa9494ad:D14): cancelar una venta regresa «lo que salió menos lo que ya regresó». Un cobro devuelto con
 * «Reabastecer» ya repuso sus piezas (su vale CUSTOMER_RETURN); si después se cancela la venta (deshacer la llegada, cancelar un
 * pedido de delivery), la reversa repetía TODO y la pieza contaba dos veces. Lo ya resuelto por una devolución (repuesto o
 * dejado fuera a propósito, `NO_REPONER`) es lo que calcula `reponerLoQueFalta`.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const cancelar = () => reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })

/** Lo que las devoluciones ya anotaron, por renglón. */
function devoluciones(lineas: Array<{ orderItemId: string; expectedQuantityBase: number }>) {
  prismaMock.inventoryPostingLine.findFirst.mockResolvedValue((lineas.length > 0 ? { id: 'ret-line' } : null) as never)
  prismaMock.inventoryPostingLine.findMany.mockResolvedValue(
    lineas.map(l => ({ orderItemId: l.orderItemId, expectedQuantityBase: D(l.expectedQuantityBase) })) as never,
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation((async (cb: (tx: typeof prismaMock) => unknown) => cb(prismaMock)) as never)
  prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'p1', status: 'APPLIED' }] as never)
  prismaMock.inventoryPosting.findFirst.mockResolvedValue(null)
  // Un renglón de 3 piezas (línea l1) y otro de 2 por receta (línea l2).
  prismaMock.inventoryPosting.findUnique.mockResolvedValue({
    id: 'p1',
    lines: [
      { id: 'l1', orderItemId: 'oi-1' },
      { id: 'l2', orderItemId: 'oi-2' },
    ],
  } as never)
  prismaMock.orderItem.findMany.mockResolvedValue([
    { id: 'oi-1', productId: 'prod-1', quantity: 3 },
    { id: 'oi-2', productId: 'prod-2', quantity: 2 },
  ] as never)
  prismaMock.exchange.findFirst.mockResolvedValue(null)
  prismaMock.inventoryMovement.findMany.mockResolvedValue([{ inventoryId: 'inv-1', postingLineId: 'l1', quantity: D(-3) }] as never)
  prismaMock.rawMaterialMovement.findMany.mockResolvedValue([
    { rawMaterialId: 'rm-1', postingLineId: 'l2', batchId: null, unit: 'KILOGRAM', quantity: D('-0.5'), costImpact: null },
  ] as never)
  prismaMock.inventoryPosting.create.mockResolvedValue({ id: 'rev' } as never)
  prismaMock.inventory.update.mockImplementation((async (a: { data: { currentStock: { increment: Prisma.Decimal } } }) => ({
    currentStock: D(10).add(a.data.currentStock.increment),
  })) as never)
  prismaMock.inventoryMovement.create.mockResolvedValue({} as never)
  prismaMock.rawMaterial.update.mockImplementation((async (a: { data: { currentStock: { increment: Prisma.Decimal } } }) => ({
    currentStock: D(-10).add(a.data.currentStock.increment), // con deuda: todo paga deuda, sin lote nuevo
    costPerUnit: D(10),
    producedInHouse: false,
  })) as never)
  prismaMock.rawMaterialMovement.create.mockResolvedValue({} as never)
  prismaMock.inventoryPostingLine.create.mockResolvedValue({} as never)
})

const piezasDevueltas = () => prismaMock.inventory.update.mock.calls.map((c: any) => D(c[0].data.currentStock.increment).toString())
const insumoDevuelto = () => prismaMock.rawMaterial.update.mock.calls.map((c: any) => D(c[0].data.currentStock.increment).toString())

it('🔴 la pieza que una devolución ya repuso (o dejó fuera) no vuelve a regresar al cancelar', async () => {
  devoluciones([
    { orderItemId: 'oi-1', expectedQuantityBase: 2 }, // repuesta
    { orderItemId: 'oi-1', expectedQuantityBase: 1 }, // NO_REPONER: también resuelta
    { orderItemId: 'oi-2', expectedQuantityBase: 2 },
  ])

  const r = await cancelar()

  expect(piezasDevueltas()).toEqual([])
  expect(insumoDevuelto()).toEqual([])
  expect(prismaMock.inventoryMovement.create).not.toHaveBeenCalled()
  expect(prismaMock.rawMaterialMovement.create).not.toHaveBeenCalled()
  // La venta queda cancelada igual (su vale CANCELLATION), con nada más que regresar.
  expect(prismaMock.inventoryPosting.create).toHaveBeenCalledTimes(1)
  expect(r).toMatchObject({ outcome: 'REVERSED', movements: 0 })
})

it('🔴 con parte del renglón ya devuelta, regresa sólo lo que falta (piezas y la parte de la receta)', async () => {
  devoluciones([
    { orderItemId: 'oi-1', expectedQuantityBase: 1 },
    { orderItemId: 'oi-2', expectedQuantityBase: 1 },
  ])

  await cancelar()

  expect(piezasDevueltas()).toEqual(['2'])
  expect(insumoDevuelto()).toEqual(['0.25'])
  expect(prismaMock.inventoryMovement.create.mock.calls[0][0].data).toMatchObject({ quantity: D(2) })
})

it('regresión: sin devoluciones anotadas regresa todo, como siempre, y no lee los renglones', async () => {
  devoluciones([])

  const r = await cancelar()

  expect(piezasDevueltas()).toEqual(['3'])
  expect(insumoDevuelto()).toEqual(['0.5'])
  expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
  expect(r).toMatchObject({ outcome: 'REVERSED', movements: 2 })
})

it('regresión: el renglón que ninguna devolución tocó regresa completo aunque otro sí se haya devuelto', async () => {
  devoluciones([{ orderItemId: 'oi-2', expectedQuantityBase: 2 }])

  await cancelar()

  expect(piezasDevueltas()).toEqual(['3'])
  expect(insumoDevuelto()).toEqual([])
})
