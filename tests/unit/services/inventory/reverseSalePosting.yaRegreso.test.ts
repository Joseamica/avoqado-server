/**
 * Codex c1 #3 (hz:fa9494ad:D14): cancelar una venta regresa «lo que salió menos lo que ya regresó». Un cobro devuelto con
 * «Reabastecer» ya repuso sus piezas (su vale CUSTOMER_RETURN); si después se cancela la venta (deshacer la llegada, cancelar un
 * pedido de delivery), la reversa repetía TODO y la pieza contaba dos veces.
 *
 * Codex c2 #3: «lo que ya regresó» es lo que la devolución de verdad repuso de CADA insumo (sus movimientos ligados a la línea del
 * vale), no la cantidad de producto: la reposición de una receta usa la receta de HOY, y si cambió un ingrediente entre la venta y
 * la devolución, el de la venta nunca regresó. Lo que una devolución decidió NO reponer (`NO_REPONER`) tampoco regresa.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const cancelar = () => reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })

type Linea = { orderItemId: string; productId: string; cantidad: number; noReponer?: boolean; status?: string }
let siguiente = 0
/**
 * Lo que las devoluciones anotaron (líneas del vale CUSTOMER_RETURN) y lo que de verdad repusieron de cada insumo (movimientos
 * ligados a su línea). Una línea de pieza repuesta queda APPLIED; una de receta, SKIPPED (sus insumos regresan por `restockItem`).
 */
function devoluciones(lineas: Linea[], insumos: Array<{ de: number; rawMaterialId: string; cantidad: string }> = []) {
  const filas = lineas.map(l => ({
    id: `ret-${siguiente++}`,
    orderItemId: l.orderItemId,
    productId: l.productId,
    effectKey: l.noReponer ? `${l.orderItemId}#NO_REPONER` : l.orderItemId,
    status: l.status ?? (l.noReponer ? 'SKIPPED' : 'APPLIED'),
    expectedQuantityBase: D(l.cantidad),
  }))
  prismaMock.inventoryPostingLine.findFirst.mockResolvedValue((filas.length > 0 ? { id: filas[0].id } : null) as never)
  prismaMock.inventoryPostingLine.findMany.mockResolvedValue(filas as never)
  prismaMock.rawMaterialMovement.groupBy.mockResolvedValue(
    insumos.map(i => ({ postingLineId: filas[i.de].id, rawMaterialId: i.rawMaterialId, _sum: { quantity: D(i.cantidad) } })) as never,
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
  prismaMock.inventoryMovement.findMany.mockResolvedValue([
    { inventoryId: 'inv-1', postingLineId: 'l1', quantity: D(-3), inventory: { productId: 'prod-1' } },
  ] as never)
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
const insumoDevuelto = () =>
  prismaMock.rawMaterial.update.mock.calls.map((c: any) => `${c[0].where.id}:${D(c[0].data.currentStock.increment).toString()}`)

it('🔴 la pieza que una devolución ya repuso (o dejó fuera) no vuelve a regresar al cancelar', async () => {
  devoluciones(
    [
      { orderItemId: 'oi-1', productId: 'prod-1', cantidad: 2 }, // repuesta
      { orderItemId: 'oi-1', productId: 'prod-1', cantidad: 1, noReponer: true }, // NO_REPONER: también resuelta
      { orderItemId: 'oi-2', productId: 'prod-2', cantidad: 2 },
    ],
    [{ de: 2, rawMaterialId: 'rm-1', cantidad: '0.5' }], // la receta de hoy es la misma: repuso los 0.5 kg
  )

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
  devoluciones(
    [
      { orderItemId: 'oi-1', productId: 'prod-1', cantidad: 1 },
      { orderItemId: 'oi-2', productId: 'prod-2', cantidad: 1 },
    ],
    [{ de: 1, rawMaterialId: 'rm-1', cantidad: '0.25' }],
  )

  await cancelar()

  expect(piezasDevueltas()).toEqual(['2'])
  expect(insumoDevuelto()).toEqual(['rm-1:0.25'])
  expect(prismaMock.inventoryMovement.create.mock.calls[0][0].data).toMatchObject({ quantity: D(2) })
})

// Codex c2 #3: la receta cambió entre la venta (salió rm-1) y la devolución con «Reabastecer» (repuso rm-2, la receta de hoy).
it('🔴 receta que cambió un ingrediente antes de la devolución: el de la venta, que nunca regresó, regresa completo al cancelar', async () => {
  devoluciones([{ orderItemId: 'oi-2', productId: 'prod-2', cantidad: 2 }], [{ de: 0, rawMaterialId: 'rm-2', cantidad: '0.4' }])

  await cancelar()

  expect(insumoDevuelto()).toEqual(['rm-1:0.5']) // y nada de rm-2: esa reposición ya pasó y la venta no lo descontó
  expect(piezasDevueltas()).toEqual(['3'])
})

it('🔴 la parte de la receta que una devolución decidió NO reponer tampoco regresa al cancelar', async () => {
  devoluciones([{ orderItemId: 'oi-2', productId: 'prod-2', cantidad: 1, noReponer: true }])

  await cancelar()

  expect(insumoDevuelto()).toEqual(['rm-1:0.25'])
})

it('🔴 la reposición de una receta que no llegó a guardarse (falló) no cuenta: el insumo regresa al cancelar', async () => {
  devoluciones([{ orderItemId: 'oi-2', productId: 'prod-2', cantidad: 2, status: 'SKIPPED' }], [])

  await cancelar()

  expect(insumoDevuelto()).toEqual(['rm-1:0.5'])
})

it('🔴 la pieza que pasó a receta antes de la devolución no se repuso como pieza (su línea quedó SKIPPED): regresa al cancelar', async () => {
  devoluciones([{ orderItemId: 'oi-1', productId: 'prod-1', cantidad: 3, status: 'SKIPPED' }])

  await cancelar()

  expect(piezasDevueltas()).toEqual(['3'])
})

it('regresión: el regreso de una pieza todavía sin aplicar (PENDING) cuenta como repuesto: no regresa dos veces', async () => {
  devoluciones([{ orderItemId: 'oi-1', productId: 'prod-1', cantidad: 2, status: 'PENDING' }])

  await cancelar()

  expect(piezasDevueltas()).toEqual(['1'])
})

it('regresión: sin devoluciones anotadas regresa todo, como siempre, y no lee los renglones', async () => {
  devoluciones([])

  const r = await cancelar()

  expect(piezasDevueltas()).toEqual(['3'])
  expect(insumoDevuelto()).toEqual(['rm-1:0.5'])
  expect(prismaMock.orderItem.findMany).not.toHaveBeenCalled()
  expect(r).toMatchObject({ outcome: 'REVERSED', movements: 2 })
})

it('regresión: el renglón que ninguna devolución tocó regresa completo aunque otro sí se haya devuelto', async () => {
  devoluciones([{ orderItemId: 'oi-2', productId: 'prod-2', cantidad: 2 }], [{ de: 0, rawMaterialId: 'rm-1', cantidad: '0.5' }])

  await cancelar()

  expect(piezasDevueltas()).toEqual(['3'])
  expect(insumoDevuelto()).toEqual([])
})

// hz:7bbc2870:D2: la pesada (cantidad 1, 2.5 kg) que se devolvió sin reponer. Antes de ese arreglo quedó anotada «1»; desde él, «2.5».
it.each([1, 2.5])('🔴 una pesada devuelta sin reponer (anotada %s) no regresa nada al cancelar', async anotado => {
  prismaMock.orderItem.findMany.mockResolvedValue([{ id: 'oi-1', productId: 'prod-1', quantity: 1, weightQuantity: D('2.5') }] as never)
  prismaMock.inventoryMovement.findMany.mockResolvedValue([
    { inventoryId: 'inv-1', postingLineId: 'l1', quantity: D('-2.5'), inventory: { productId: 'prod-1' } },
  ] as never)
  prismaMock.rawMaterialMovement.findMany.mockResolvedValue([] as never)
  devoluciones([{ orderItemId: 'oi-1', productId: 'prod-1', cantidad: anotado, noReponer: true }])

  await cancelar()

  expect(piezasDevueltas()).toEqual([])
})
