/**
 * hz:e9a77248:D6 — el reembolso con «Reabastecer» de un producto de receta repone lo que ESA venta descontó de la receta de ese
 * renglón (proporcional a lo devuelto), no lo que pide la receta de hoy. Postgres REAL.
 *
 * El caso: una venta de antes de D13 (#740) descontaba la tanda completa por pieza (1 kg con la receta que rinde 10). Al reembolsarla
 * hoy, la regla nueva reponía sólo la porción (100 g): el almacén se quedaba con 900 g de menos para siempre.
 * Sin rastro por renglón (venta sin vale de inventario) se sigue con la regla de hoy.
 */
import prisma from '@/utils/prismaClient'
import { setupTestData, teardownTestData } from '@tests/helpers/test-data-setup'
import { setupLimitedStock, createOrder, cleanupInventoryTestData } from '@tests/helpers/inventory-test-helpers'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { restockOrderItems } from '@/services/dashboard/inventoryRestock.service'

jest.setTimeout(60000)

describe('D6 · reembolso que repone lo que la venta descontó de la receta (Postgres real)', () => {
  let testData: Awaited<ReturnType<typeof setupTestData>>

  beforeAll(async () => {
    testData = await setupTestData()
  })
  afterAll(async () => {
    await cleanupInventoryTestData(testData.venue.id)
    await teardownTestData()
  })
  beforeEach(async () => {
    await cleanupInventoryTestData(testData.venue.id)
  })

  /** Vende `piezas` con la tanda de 1 kg que rinde `rindeAlVender`; devuelve la orden, su renglón y la receta. */
  const vender = async (piezas: number, rindeAlVender: number) => {
    const venueId = testData.venue.id
    const category = await prisma.menuCategory.create({ data: { venueId, name: 'D6', slug: `d6-${Date.now()}` } })
    const scenario = await setupLimitedStock(venueId, category.id, testData.staff[0].id, {
      productName: `Pan D6 ${Date.now()}`,
      stockQuantity: 30,
      recipeQuantity: 1, // la tanda lleva 1 kg
      costPerUnit: 5,
    })
    await prisma.recipe.update({ where: { id: scenario.recipe.id }, data: { portionYield: rindeAlVender } })
    const order = await createOrder(venueId, testData.staff[0].id, [{ productId: scenario.product.id, quantity: piezas }])
    await recordOrderPayment(
      venueId,
      order.id,
      {
        venueId,
        amount: parseFloat(order.total.toString()) * 100,
        tip: 0,
        status: 'COMPLETED',
        method: 'CASH',
        source: 'TPV',
        splitType: 'FULLPAYMENT',
        tpvId: 'test-tpv',
        staffId: testData.staff[0].id,
        paidProductsId: [],
        currency: 'MXN',
        isInternational: false,
      },
      testData.staff[0].id,
    )
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } })
    return { order, item, scenario }
  }

  /** Reembolsa `piezas` del renglón con «Reabastecer» y devuelve cuánto volvió al almacén (kg). */
  const reembolsar = async (orderId: string, orderItemId: string, piezas: number) => {
    const refundPaymentId = `refund-d6-${Date.now()}`
    await restockOrderItems({
      venueId: testData.venue.id,
      orderId,
      refundPaymentId,
      staffId: testData.staff[0].id,
      items: [{ orderItemId, quantity: piezas }],
    })
    const repuesto = await prisma.rawMaterialMovement.aggregate({
      where: { venueId: testData.venue.id, type: 'ADJUSTMENT', reference: refundPaymentId },
      _sum: { quantity: true },
    })
    return Number(repuesto._sum.quantity ?? 0)
  }

  const descontado = async (orderId: string) =>
    prisma.rawMaterialMovement.findMany({ where: { venueId: testData.venue.id, type: 'USAGE', reference: orderId } })

  it('venta con la regla vieja (1 kg ligado a su renglón): reembolsar 1 repone 1 kg', async () => {
    const { order, item, scenario } = await vender(1, 1)
    const movs = await descontado(order.id)
    expect(movs.reduce((s, m) => s + Number(m.quantity), 0)).toBe(-1)
    expect(movs.every(m => m.postingLineId)).toBe(true)
    await prisma.recipe.update({ where: { id: scenario.recipe.id }, data: { portionYield: 10 } }) // llega #740

    expect(await reembolsar(order.id, item.id, 1)).toBe(1)
  })

  it('venta con la regla nueva (rinde 10): reembolsar 1 repone 100 g', async () => {
    const { order, item } = await vender(1, 10)
    expect(await reembolsar(order.id, item.id, 1)).toBe(0.1)
  })

  it('devolución parcial (1 de 3): repone un tercio de lo que se descontó', async () => {
    const { order, item, scenario } = await vender(3, 1) // 3 kg
    await prisma.recipe.update({ where: { id: scenario.recipe.id }, data: { portionYield: 10 } })

    expect(await reembolsar(order.id, item.id, 1)).toBe(1)
  })

  it('venta sin línea en el vale: repone la porción de hoy', async () => {
    const { order, item, scenario } = await vender(1, 1)
    await prisma.inventoryPosting.deleteMany({ where: { venueId: testData.venue.id, orderId: order.id } })
    await prisma.recipe.update({ where: { id: scenario.recipe.id }, data: { portionYield: 10 } })

    expect(await reembolsar(order.id, item.id, 1)).toBe(0.1)
  })

  it('receta editada después de la venta: repone lo que la venta descontó', async () => {
    const { order, item, scenario } = await vender(1, 10) // 100 g
    await prisma.recipeLine.updateMany({ where: { recipeId: scenario.recipe.id }, data: { quantity: 3 } }) // hoy pediría 300 g

    expect(await reembolsar(order.id, item.id, 1)).toBe(0.1)
  })
})
