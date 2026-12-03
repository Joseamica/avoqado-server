/**
 * D13 (hz:ddfcd1d0:D13) — recorrido real: un cobro en efectivo de una receta que rinde 24 descuenta 1/24 de la tanda por
 * pieza, en Postgres de verdad (lotes FIFO, existencia y movimiento). Antes descontaba la tanda completa por pieza.
 */
import prisma from '@/utils/prismaClient'
import { setupTestData, teardownTestData } from '@tests/helpers/test-data-setup'
import { setupLimitedStock, createOrder, cleanupInventoryTestData } from '@tests/helpers/inventory-test-helpers'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'

jest.setTimeout(60000)

describe('D13 · venta por receta con rinde (Postgres real)', () => {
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

  const cobrar = async (portionYield: number) => {
    const category = await prisma.menuCategory.create({
      data: { venueId: testData.venue.id, name: 'D13', slug: `d13-${Date.now()}` },
    })
    const scenario = await setupLimitedStock(testData.venue.id, category.id, testData.staff[0].id, {
      productName: `Concha D13 ${portionYield}`,
      stockQuantity: 30, // 30 kg de harina
      recipeQuantity: 24, // la tanda lleva 24 kg
      costPerUnit: 5,
    })
    await prisma.recipe.update({ where: { id: scenario.recipe.id }, data: { portionYield } })
    const order = await createOrder(testData.venue.id, testData.staff[0].id, [{ productId: scenario.product.id, quantity: 2 }])
    await recordOrderPayment(
      testData.venue.id,
      order.id,
      {
        venueId: testData.venue.id,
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
    const material = await prisma.rawMaterial.findFirst({ where: { venueId: testData.venue.id } })
    const usado = await prisma.rawMaterialMovement.aggregate({
      where: { venueId: testData.venue.id, type: 'USAGE', reference: order.id },
      _sum: { quantity: true },
    })
    return { stock: Number(material!.currentStock), usado: Number(usado._sum.quantity) }
  }

  it('rinde 24: 2 conchas descuentan 2 kg (2/24 de la tanda de 24 kg) y quedan 28', async () => {
    expect(await cobrar(24)).toEqual({ stock: 28, usado: -2 })
  })
})
