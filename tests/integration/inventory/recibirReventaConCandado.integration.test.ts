/**
 * Dos recepciones a la vez del mismo producto de reventa (hz:db2bd45c:D1, Codex r3 #7).
 *
 * ENCARGADO A y ENCARGADO B reciben en dos tablets 5 piezas cada uno, de dos órdenes distintas, con la existencia en 0. (El PUT
 * del renglón del panel ya serializaba por el candado del folio de la sucursal; la recepción de la tablet, «Recibir todo» y la
 * factura no lo toman.) Antes el núcleo leía
 * `Inventory.currentStock` sin candado y sólo esperaba en el UPDATE: el saldo terminaba en 10 (el UPDATE suma), pero los dos
 * movimientos decían «0 → 5» y el kardex mentía. Con el candado de la fila tomado ANTES de leer, el segundo espera y lee 5.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { assertTestDatabase, crearEscenarioShopify, EscenarioShopify, limpiarEscenarioShopify } from '../shopify/fixtures'

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)

describe('recepción de reventa con candado de fila (hz:db2bd45c:D1)', () => {
  let escenarios: EscenarioShopify[] = []

  async function orden(e: EscenarioShopify, supplierId: string) {
    const po = await prisma.purchaseOrder.create({
      data: {
        venueId: e.venueId,
        supplierId,
        orderNumber: `PO-LOCK-${randomUUID().slice(0, 8)}`,
        status: 'CONFIRMED',
        orderDate: new Date(),
        subtotal: D(50),
        total: D(50),
        items: {
          create: { productId: e.productId, quantityOrdered: D(5), quantityReceived: D(0), unit: 'UNIT', unitPrice: D(10), total: D(50) },
        },
      },
      include: { items: true },
    })
    return { poId: po.id, renglon: po.items[0].id }
  }

  // Espera a que N transacciones estén formadas esperando un candado (con o sin el arreglo llegan a esperar: antes en el UPDATE,
  // ahora en el FOR UPDATE).
  async function esperarAQueEsperen(n: number) {
    for (let i = 0; i < 100; i++) {
      const [{ esperando }] = await prisma.$queryRaw<{ esperando: bigint }[]>`
        SELECT count(*) AS esperando FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`
      if (Number(esperando) >= n) return
      await new Promise(r => setTimeout(r, 50))
    }
    throw new Error(`no se formaron ${n} transacciones esperando el candado`)
  }

  beforeAll(() => assertTestDatabase())
  afterEach(async () => {
    for (const e of escenarios) await limpiarEscenarioShopify(e)
    escenarios = []
  })
  afterAll(() => prisma.$disconnect())

  it('P1 dos folios del mismo producto recibidos a la vez dejan saldo 10 y el kardex 0 → 5 y 5 → 10', async () => {
    const e = await crearEscenarioShopify({ stock: 0 })
    escenarios.push(e)
    const supplier = await prisma.supplier.create({ data: { venueId: e.venueId, name: 'Proveedor reventa' } })
    const a = await orden(e, supplier.id)
    const b = await orden(e, supplier.id)

    // Una tercera transacción toma la fila primero, para que A y B empiecen los dos antes de que alguno escriba.
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    const retenedor = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Inventory" WHERE id = ${e.inventoryId} FOR UPDATE`
        await suelta
      },
      { timeout: 20_000 },
    )
    const recibir = (o: { poId: string; renglon: string }) =>
      receiveStock(o.poId, e.venueId, [{ itemId: o.renglon, receivedQuantity: 5 }], e.staffId)
    const recepciones = Promise.all([recibir(a), recibir(b)])
    await esperarAQueEsperen(2)
    soltar()
    await retenedor
    await recepciones

    const inv = await prisma.inventory.findUniqueOrThrow({ where: { id: e.inventoryId } })
    expect(inv.currentStock.toString()).toBe('10')
    const movs = await prisma.inventoryMovement.findMany({
      where: { inventoryId: e.inventoryId },
      select: { previousStock: true, newStock: true },
    })
    expect(movs.map(m => `${m.previousStock}→${m.newStock}`).sort()).toEqual(['0→5', '5→10'])
  })

  it('P2 un producto sin método guardado que ya tiene receta no recibe mercancía de reventa (Codex r4 #6)', async () => {
    const e = await crearEscenarioShopify({ stock: 0 })
    escenarios.push(e)
    const supplier = await prisma.supplier.create({ data: { venueId: e.venueId, name: 'Proveedor reventa' } })
    const a = await orden(e, supplier.id)
    await prisma.product.update({ where: { id: e.productId }, data: { inventoryMethod: null, trackInventory: true } })
    await prisma.recipe.create({ data: { productId: e.productId, totalCost: D(0) } })

    await expect(receiveStock(a.poId, e.venueId, [{ itemId: a.renglon, receivedQuantity: 5 }], e.staffId)).rejects.toThrow(
      /no tiene inventario inicializado/,
    )
    const inv = await prisma.inventory.findUniqueOrThrow({ where: { id: e.inventoryId } })
    expect(inv.currentStock.toString()).toBe('0')
    expect(await prisma.inventoryMovement.count({ where: { inventoryId: e.inventoryId } })).toBe(0)
  })
})
