/**
 * Recibir mercancía de reventa con la existencia en negativo (hz:b269897f:D5).
 *
 * La tienda vendió 5 playeras que el sistema no tenía (existencia −5) y llegan 2 de una orden de compra. Antes el SERVIDOR contestaba
 * 409 «No se puede revertir la recepción…» porque la guarda de las reversiones (no dejar el saldo bajo cero) también frenaba las
 * ENTRADAS. Una entrada suma: −5 + 2 = −3. La guarda sigue para lo que RESTA (cancelar o marcar dañada una recepción ya vendida).
 */
import { randomUUID } from 'crypto'
import { MovementType, Prisma } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { assertTestDatabase, crearEscenarioShopify, EscenarioShopify, limpiarEscenarioShopify } from '../shopify/fixtures'

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)

describe('recibir mercancía de reventa con la existencia en negativo (hz:b269897f:D5)', () => {
  let escenarios: EscenarioShopify[] = []

  async function conOrden(stock: number) {
    const e = await crearEscenarioShopify({ stock })
    escenarios.push(e)
    const supplier = await prisma.supplier.create({ data: { venueId: e.venueId, name: 'Proveedor reventa' } })
    const po = await prisma.purchaseOrder.create({
      data: {
        venueId: e.venueId,
        supplierId: supplier.id,
        orderNumber: `PO-NEG-${randomUUID().slice(0, 8)}`,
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
    return { e, poId: po.id, renglon: po.items[0].id }
  }
  const saldo = async (inventoryId: string) =>
    (await prisma.inventory.findUniqueOrThrow({ where: { id: inventoryId } })).currentStock.toString()

  beforeAll(() => assertTestDatabase())
  afterEach(async () => {
    for (const e of escenarios) await limpiarEscenarioShopify(e)
    escenarios = []
  })
  afterAll(() => prisma.$disconnect())

  it('P1 con la existencia en −5, recibir 2 las suma: queda −3 con su entrada de compra', async () => {
    const { e, poId, renglon } = await conOrden(-5)

    await updatePurchaseOrderItemStatus(e.venueId, poId, renglon, { receiveStatus: 'RECEIVED', quantityReceived: 2 }, e.staffId)

    expect(await saldo(e.inventoryId)).toBe('-3')
    const entradas = await prisma.inventoryMovement.findMany({ where: { inventoryId: e.inventoryId, purchaseOrderItemId: renglon } })
    expect(entradas).toHaveLength(1)
    expect(entradas[0].type).toBe(MovementType.PURCHASE)
    expect([entradas[0].quantity, entradas[0].previousStock, entradas[0].newStock].map(String)).toEqual(['2', '-5', '-3'])
  })

  it('lo que RESTA sigue cuidado: marcar «Dañado» una recepción ya vendida se rechaza y no toca la existencia', async () => {
    const { e, poId, renglon } = await conOrden(0)
    await updatePurchaseOrderItemStatus(e.venueId, poId, renglon, { receiveStatus: 'RECEIVED', quantityReceived: 4 }, e.staffId)
    expect(await saldo(e.inventoryId)).toBe('4')
    // Se vendieron 3 de las 4.
    await prisma.inventory.update({ where: { id: e.inventoryId }, data: { currentStock: D(1) } })

    await expect(updatePurchaseOrderItemStatus(e.venueId, poId, renglon, { receiveStatus: 'DAMAGED' }, e.staffId)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringMatching(/ya se vendió parte/),
    })
    expect(await saldo(e.inventoryId)).toBe('1')
  })
})
