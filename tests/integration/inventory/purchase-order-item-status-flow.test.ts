import prisma from '@/utils/prismaClient'
import { receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { BatchStatus, PurchaseOrderItemStatus, PurchaseOrderStatus, RawMaterialMovementType } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

describe('Purchase order item status inventory flow', () => {
  const createdVenueIds: string[] = []
  const createdOrgIds: string[] = []
  const createdStaffIds: string[] = []

  async function cleanup() {
    if (createdVenueIds.length > 0) {
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId: { in: createdVenueIds } } } } })
      await prisma.recipe.deleteMany({ where: { product: { venueId: { in: createdVenueIds } } } })
      await prisma.product.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.menuCategory.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: createdVenueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.staffVenue.deleteMany({ where: { venueId: { in: createdVenueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: createdVenueIds } } })
    }

    if (createdStaffIds.length > 0) {
      await prisma.staffOrganization.deleteMany({ where: { staffId: { in: createdStaffIds } } })
      await prisma.staff.deleteMany({ where: { id: { in: createdStaffIds } } })
    }

    if (createdOrgIds.length > 0) {
      await prisma.organization.deleteMany({ where: { id: { in: createdOrgIds } } })
    }

    createdVenueIds.length = 0
    createdOrgIds.length = 0
    createdStaffIds.length = 0
  }

  beforeEach(async () => {
    await cleanup()
  })

  afterAll(async () => {
    await cleanup()
    await prisma.$disconnect()
  })

  async function seedPurchaseOrder() {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const organization = await prisma.organization.create({
      data: {
        name: `PO Item Flow Org ${suffix}`,
        email: `po-flow-${suffix}@avoqado.test`,
        phone: '5550000000',
        type: 'RESTAURANT',
      },
    })
    createdOrgIds.push(organization.id)

    const venue = await prisma.venue.create({
      data: {
        organizationId: organization.id,
        name: `PO Item Flow Venue ${suffix}`,
        slug: `po-item-flow-${suffix}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
      },
    })
    createdVenueIds.push(venue.id)

    const staff = await prisma.staff.create({
      data: {
        email: `po-flow-staff-${suffix}@avoqado.test`,
        firstName: 'PO',
        lastName: 'Tester',
        organizations: {
          create: {
            organizationId: organization.id,
            role: 'OWNER',
            isPrimary: true,
            isActive: true,
          },
        },
        venues: {
          create: {
            venueId: venue.id,
            role: 'OWNER',
            permissions: ['*:*'],
          },
        },
      },
    })
    createdStaffIds.push(staff.id)

    const supplier = await prisma.supplier.create({
      data: {
        venueId: venue.id,
        name: `Supplier ${suffix}`,
      },
    })

    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Carne QA ${suffix}`,
        sku: `CARNE-${suffix}`.slice(0, 60),
        category: 'MEAT',
        currentStock: new Decimal(0),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(0),
        costPerUnit: new Decimal(5),
        avgCostPerUnit: new Decimal(5),
      },
    })

    const purchaseOrder = await prisma.purchaseOrder.create({
      data: {
        venueId: venue.id,
        supplierId: supplier.id,
        orderNumber: `PO-ITEM-FLOW-${suffix}`.slice(0, 80),
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: new Decimal(50),
        total: new Decimal(50),
        items: {
          create: {
            rawMaterialId: rawMaterial.id,
            quantityOrdered: new Decimal(10),
            quantityReceived: new Decimal(0),
            unit: 'KILOGRAM',
            unitPrice: new Decimal(5),
            total: new Decimal(50),
          },
        },
      },
      include: { items: true },
    })

    return {
      venue,
      staff,
      rawMaterial,
      purchaseOrder,
      item: purchaseOrder.items[0],
    }
  }

  it('receives incremental quantities into sequenced FIFO batches and can reverse them', async () => {
    const { venue, staff, rawMaterial, purchaseOrder, item } = await seedPurchaseOrder()

    await updatePurchaseOrderItemStatus(
      venue.id,
      purchaseOrder.id,
      item.id,
      { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 4 },
      staff.id,
    )
    await updatePurchaseOrderItemStatus(
      venue.id,
      purchaseOrder.id,
      item.id,
      { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 6 },
      staff.id,
    )

    const batchesAfterReceive = await prisma.stockBatch.findMany({
      where: { venueId: venue.id, rawMaterialId: rawMaterial.id },
      orderBy: { batchNumber: 'asc' },
    })
    expect(batchesAfterReceive).toHaveLength(2)
    expect(batchesAfterReceive[0].batchNumber).toMatch(/-001$/)
    expect(batchesAfterReceive[1].batchNumber).toMatch(/-002$/)
    expect(batchesAfterReceive.map(batch => batch.batchNumber).join(',')).not.toContain('NaN')
    expect(batchesAfterReceive[0].initialQuantity.toString()).toBe('4')
    expect(batchesAfterReceive[1].initialQuantity.toString()).toBe('2')

    const stockAfterReceive = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterial.id } })
    expect(stockAfterReceive.currentStock.toString()).toBe('6')

    await updatePurchaseOrderItemStatus(venue.id, purchaseOrder.id, item.id, { receiveStatus: PurchaseOrderItemStatus.DAMAGED }, staff.id)

    const stockAfterReverse = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterial.id } })
    expect(stockAfterReverse.currentStock.toString()).toBe('0')

    const batchesAfterReverse = await prisma.stockBatch.findMany({
      where: { venueId: venue.id, rawMaterialId: rawMaterial.id },
    })
    expect(batchesAfterReverse.every(batch => batch.status === BatchStatus.QUARANTINED)).toBe(true)
    expect(batchesAfterReverse.reduce((sum, batch) => sum.add(batch.remainingQuantity), new Decimal(0)).toString()).toBe('0')

    const movements = await prisma.rawMaterialMovement.findMany({
      where: { venueId: venue.id, rawMaterialId: rawMaterial.id },
      orderBy: { createdAt: 'asc' },
    })
    expect(movements.map(movement => movement.type)).toEqual([
      RawMaterialMovementType.PURCHASE,
      RawMaterialMovementType.PURCHASE,
      RawMaterialMovementType.SPOILAGE,
    ])
    expect(movements[2].quantity.toString()).toBe('-6')
    expect(movements.every(movement => movement.createdBy === staff.id)).toBe(true)
  })

  // hz:a66e7173:D10: la compra recibida no movía el costo del insumo; la valuación y las recetas seguían con el costo viejo.
  describe('costo del insumo al recibir (hz:a66e7173:D10)', () => {
    /** 10 kg en existencia a $5 (con su lote) y la orden de 10 kg a $6. */
    async function conExistenciaPrevia(saldo: number) {
      const sembrado = await seedPurchaseOrder()
      if (saldo > 0) {
        await prisma.stockBatch.create({
          data: {
            venueId: sembrado.venue.id,
            rawMaterialId: sembrado.rawMaterial.id,
            batchNumber: `PREVIO-${Date.now()}`,
            initialQuantity: new Decimal(saldo),
            remainingQuantity: new Decimal(saldo),
            unit: 'KILOGRAM',
            costPerUnit: new Decimal(5),
            receivedDate: new Date('2026-01-01T12:00:00Z'),
            status: BatchStatus.ACTIVE,
          },
        })
      }
      await prisma.rawMaterial.update({ where: { id: sembrado.rawMaterial.id }, data: { currentStock: new Decimal(saldo) } })
      await prisma.purchaseOrderItem.update({
        where: { id: sembrado.item.id },
        data: { unitPrice: new Decimal(6), total: new Decimal(60) },
      })
      return sembrado
    }
    const costos = async (id: string) => {
      const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })
      return { stock: rm.currentStock.toString(), costo: rm.costPerUnit.toString(), promedio: rm.avgCostPerUnit.toString() }
    }

    it('💰 por renglón: 10 kg a $5 + 10 kg a $6 ⇒ costo $5.50 (promedio, en los dos campos); «Dañado» después no lo mueve', async () => {
      const { venue, staff, rawMaterial, purchaseOrder, item } = await conExistenciaPrevia(10)

      await updatePurchaseOrderItemStatus(
        venue.id,
        purchaseOrder.id,
        item.id,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 10 },
        staff.id,
      )
      expect(await costos(rawMaterial.id)).toEqual({ stock: '20', costo: '5.5', promedio: '5.5' })

      await updatePurchaseOrderItemStatus(venue.id, purchaseOrder.id, item.id, { receiveStatus: PurchaseOrderItemStatus.DAMAGED }, staff.id)
      expect(await costos(rawMaterial.id)).toEqual({ stock: '10', costo: '5.5', promedio: '5.5' })
    })

    it('💰 la receta que usa el insumo se recalcula sola después de recibir: 2 kg × $5.50 = $11, lo ya guardado no estorba', async () => {
      const { venue, staff, rawMaterial, purchaseOrder, item } = await conExistenciaPrevia(10)
      const categoria = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Cat', slug: `cat-${Date.now()}` } })
      const producto = await prisma.product.create({
        data: { venueId: venue.id, categoryId: categoria.id, name: 'Hamburguesa', sku: `HAMB-${Date.now()}`, price: '100.00' },
      })
      const receta = await prisma.recipe.create({
        data: {
          productId: producto.id,
          totalCost: new Decimal(10), // 2 kg × $5, el costo de antes
          lines: { create: [{ rawMaterialId: rawMaterial.id, quantity: new Decimal(2), unit: 'KILOGRAM' }] },
        },
      })

      await updatePurchaseOrderItemStatus(
        venue.id,
        purchaseOrder.id,
        item.id,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 10 },
        staff.id,
      )

      // Va después del commit y sin esperarlo: se espera aquí hasta 5 s.
      let costo = ''
      for (let i = 0; i < 50 && costo !== '11'; i++) {
        costo = (await prisma.recipe.findUniqueOrThrow({ where: { id: receta.id } })).totalCost.toString()
        if (costo !== '11') await new Promise(r => setTimeout(r, 100))
      }
      expect(costo).toBe('11')
    })

    it('💰 POST /receive con el insumo en −2 (venta sin existencia): lo que paga la deuda no se promedia ⇒ 8 kg a $6', async () => {
      const { venue, staff, rawMaterial, purchaseOrder, item } = await conExistenciaPrevia(-2)

      await receivePurchaseOrder(
        venue.id,
        purchaseOrder.id,
        { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: item.id, quantityReceived: 10 }] } as any,
        staff.id,
      )
      expect(await costos(rawMaterial.id)).toEqual({ stock: '8', costo: '6', promedio: '6' })
    })
  })

  it('blocks reversal below already-consumed batch quantity', async () => {
    const { venue, staff, rawMaterial, purchaseOrder, item } = await seedPurchaseOrder()

    await updatePurchaseOrderItemStatus(
      venue.id,
      purchaseOrder.id,
      item.id,
      { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 5 },
      staff.id,
    )

    const batch = await prisma.stockBatch.findFirstOrThrow({
      where: { venueId: venue.id, rawMaterialId: rawMaterial.id },
    })
    await prisma.stockBatch.update({
      where: { id: batch.id },
      data: { remainingQuantity: new Decimal(2) },
    })
    await prisma.rawMaterial.update({
      where: { id: rawMaterial.id },
      data: { currentStock: new Decimal(2) },
    })

    await expect(
      updatePurchaseOrderItemStatus(venue.id, purchaseOrder.id, item.id, { receiveStatus: PurchaseOrderItemStatus.DAMAGED }, staff.id),
    ).rejects.toThrow(/consumieron/i)

    const stockAfterRejectedReverse = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterial.id } })
    expect(stockAfterRejectedReverse.currentStock.toString()).toBe('2')
  })

  // Familia 2a, bloque 0 (hz:nube0000:nab22d0c): con el lote retenido, volver a guardar «Recibido 5» creaba otro lote de 5 y, al
  // liberar el primero, el insumo quedaba con 10 por 5 que llegaron.
  it('🔴 recibir 5 → retener el lote → guardar «Recibido 5» otra vez → liberar = 5 en el insumo, no 10', async () => {
    const { venue, staff, rawMaterial, purchaseOrder, item } = await seedPurchaseOrder()
    const recibir = (quantityReceived: number) =>
      updatePurchaseOrderItemStatus(
        venue.id,
        purchaseOrder.id,
        item.id,
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived },
        staff.id,
      )
    const saldo = async () => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterial.id } })).currentStock.toString()

    await recibir(5)
    const lote = await prisma.stockBatch.findFirstOrThrow({ where: { venueId: venue.id, rawMaterialId: rawMaterial.id } })
    await quarantineBatch(venue.id, lote.id, 'Revisión de calidad', staff.id)
    expect(await saldo()).toBe('0')

    await recibir(5)
    expect(await prisma.stockBatch.count({ where: { venueId: venue.id, rawMaterialId: rawMaterial.id } })).toBe(1)
    expect(await saldo()).toBe('0')

    // Bajar lo recibido con el lote retenido no se deja: al liberarlo regresaría lo que se dijo que no llegó.
    await expect(recibir(3)).rejects.toMatchObject({ statusCode: 409 })

    await releaseBatchFromQuarantine(venue.id, lote.id, 'Pasó la revisión', staff.id)
    expect(await saldo()).toBe('5')

    // Ampliar a 7 mete sólo las 2 que faltan.
    await recibir(7)
    expect(await saldo()).toBe('7')
    const compras = await prisma.rawMaterialMovement.findMany({
      where: { venueId: venue.id, rawMaterialId: rawMaterial.id, type: RawMaterialMovementType.PURCHASE },
      orderBy: { createdAt: 'asc' },
    })
    expect(compras.map(m => m.quantity.toString())).toEqual(['5', '2'])
  })
})
