import prisma from '@/utils/prismaClient'
import { receiveNoItems, receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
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
      await prisma.idempotencyRequest.deleteMany({ where: { organizationId: { in: createdOrgIds } } })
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

  it('🔴 una corrección que deja todo «Pendiente» en 0 regresa la orden a «Enviada» y se puede volver a recibir (Codex r16 #7)', async () => {
    const { venue, staff, purchaseOrder, item } = await seedPurchaseOrder()
    await updatePurchaseOrderItemStatus(
      venue.id,
      purchaseOrder.id,
      item.id,
      { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 10 },
      staff.id,
    )
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrder.id } })).status).toBe(PurchaseOrderStatus.RECEIVED)

    await updatePurchaseOrderItemStatus(
      venue.id,
      purchaseOrder.id,
      item.id,
      { receiveStatus: PurchaseOrderItemStatus.PENDING, quantityReceived: 0 },
      staff.id,
    )
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrder.id } })).status).toBe(PurchaseOrderStatus.SENT)

    await receiveStock(purchaseOrder.id, venue.id, [{ itemId: item.id, receivedQuantity: 3, quantityReceivedBefore: 0 }], staff.id)
    const despues = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrder.id }, include: { items: true } })
    expect(despues.status).toBe(PurchaseOrderStatus.PARTIAL)
    expect(despues.items[0].quantityReceived.toString()).toBe('3')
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

  // hz:b269897f:D1 · El POST `/receive` (API y asistente) decide el estado por CANTIDADES, como `/receive-delivery`. No lee
  // `Idempotency-Key` (Codex r5 #6/#7): sin «vi» cada POST es una entrega, como `develop`; con «vi», un reintento choca solo (409).
  describe('POST /receive: estado por cantidades y lo que vio quien recibe (hz:b269897f:D1)', () => {
    const recibirPorPost = (
      seed: Awaited<ReturnType<typeof seedPurchaseOrder>>,
      quantityReceived: number,
      quantityReceivedBefore?: number,
    ) =>
      receivePurchaseOrder(
        seed.venue.id,
        seed.purchaseOrder.id,
        {
          receivedDate: new Date().toISOString(),
          items: [{ purchaseOrderItemId: seed.item.id, quantityReceived, quantityReceivedBefore }],
        },
        seed.staff.id,
      )
    const estado = async (id: string) => (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id } })).status
    const saldo = async (id: string) => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).currentStock.toString()
    const huella = async (venueId: string) => ({
      lotes: await prisma.stockBatch.count({ where: { venueId } }),
      movimientos: await prisma.rawMaterialMovement.count({ where: { venueId } }),
    })
    const otroRenglon = (seed: Awaited<ReturnType<typeof seedPurchaseOrder>>) =>
      prisma.purchaseOrderItem.create({
        data: {
          purchaseOrderId: seed.purchaseOrder.id,
          rawMaterialId: seed.rawMaterial.id,
          quantityOrdered: new Decimal(4),
          quantityReceived: new Decimal(0),
          unit: 'KILOGRAM',
          unitPrice: new Decimal(5),
          total: new Decimal(20),
        },
      })

    it('🔴 una entrega parcial en una orden de un renglón la deja «Parcial» y la siguiente entrega entra', async () => {
      const seed = await seedPurchaseOrder()

      await recibirPorPost(seed, 4)
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.PARTIAL)

      await recibirPorPost(seed, 6)
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.RECEIVED)
      expect(await saldo(seed.rawMaterial.id)).toBe('10')
    })

    it('🔴 recibir 4 de 10 por el POST y marcar otro renglón «Dañado» deja la orden «Parcial», no «Recibida»', async () => {
      const seed = await seedPurchaseOrder()
      const danado = await otroRenglon(seed)

      await recibirPorPost(seed, 4)
      await updatePurchaseOrderItemStatus(
        seed.venue.id,
        seed.purchaseOrder.id,
        danado.id,
        { receiveStatus: PurchaseOrderItemStatus.DAMAGED, quantityReceived: 0 },
        seed.staff.id,
      )

      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.PARTIAL)
    })

    it('🔴 lo mismo desde «Recibir» del panel: 4 de 10 y otro renglón «Dañado» sigue «Parcial» y acepta lo que falta', async () => {
      const seed = await seedPurchaseOrder()
      const danado = await otroRenglon(seed)

      await receiveStock(seed.purchaseOrder.id, seed.venue.id, [{ itemId: seed.item.id, receivedQuantity: 4 }], seed.staff.id, 'panel-1')
      await updatePurchaseOrderItemStatus(
        seed.venue.id,
        seed.purchaseOrder.id,
        danado.id,
        { receiveStatus: PurchaseOrderItemStatus.DAMAGED, quantityReceived: 0 },
        seed.staff.id,
      )
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.PARTIAL)

      await receiveStock(seed.purchaseOrder.id, seed.venue.id, [{ itemId: seed.item.id, receivedQuantity: 6 }], seed.staff.id, 'panel-2')
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.RECEIVED)
    })

    // Codex r14 #3 y #4: un renglón que otra persona cerró como «Dañado» o «No se tramitará» (sin mercancía) no se reabre con una
    // captura que lo vio en 0: la tablet proponía recibirlo y un «Dañado» que regresa el renglón a 0 dejaba pasar el «vi 0».
    it.each([PurchaseOrderItemStatus.DAMAGED, PurchaseOrderItemStatus.NOT_PROCESSED])(
      '💰 con «vi 0», un renglón %s sin mercancía contesta 409 «La orden cambió» y no escribe nada (tablet, panel y POST)',
      async cierre => {
        const seed = await seedPurchaseOrder()
        const cerrado = await otroRenglon(seed)
        await recibirPorPost(seed, 4)
        await updatePurchaseOrderItemStatus(
          seed.venue.id,
          seed.purchaseOrder.id,
          cerrado.id,
          { receiveStatus: cierre, quantityReceived: 0 },
          seed.staff.id,
        )
        const antes = await huella(seed.venue.id)

        await expect(
          receiveStock(
            seed.purchaseOrder.id,
            seed.venue.id,
            [{ itemId: cerrado.id, receivedQuantity: 4, quantityReceivedBefore: 0 }],
            seed.staff.id,
            'panel-cerrado',
          ),
        ).rejects.toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
        await expect(
          receivePurchaseOrder(
            seed.venue.id,
            seed.purchaseOrder.id,
            {
              receivedDate: new Date().toISOString(),
              items: [{ purchaseOrderItemId: cerrado.id, quantityReceived: 4, quantityReceivedBefore: 0 }],
            },
            seed.staff.id,
          ),
        ).rejects.toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })

        expect(await huella(seed.venue.id)).toEqual(antes)
        expect((await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: cerrado.id } })).receiveStatus).toBe(cierre)
        // Sin «vi» (una app vieja) se porta como develop.
        expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.PARTIAL)
      },
    )

    it.each([PurchaseOrderItemStatus.DAMAGED, PurchaseOrderItemStatus.NOT_PROCESSED])(
      '💰 sin «vi» (tablet publicada), un renglón %s sin mercancía se reabre y recibe como develop, y los demás entran (r16 #3, r17 #2)',
      async cierre => {
        const seed = await seedPurchaseOrder()
        const cerrado = await otroRenglon(seed)
        await recibirPorPost(seed, 4)
        await updatePurchaseOrderItemStatus(
          seed.venue.id,
          seed.purchaseOrder.id,
          cerrado.id,
          { receiveStatus: cierre, quantityReceived: 0 },
          seed.staff.id,
        )

        // La tablet publicada repite su envío en duda tal cual: con el 400 de r15 se quedaba en «Confirmar» para siempre (r16 #3), y
        // saltar el renglón le decía «éxito» sin esa mercancía (r17 #2). Se porta como develop: entra todo lo que contó.
        await receiveStock(
          seed.purchaseOrder.id,
          seed.venue.id,
          [
            { itemId: cerrado.id, receivedQuantity: 4 },
            { itemId: seed.item.id, receivedQuantity: 1 },
          ],
          seed.staff.id,
        )

        const renglon = await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: cerrado.id } })
        expect(renglon.receiveStatus).not.toBe(cierre)
        expect(renglon.quantityReceived.toString()).toBe('4')
        expect((await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: seed.item.id } })).quantityReceived.toString()).toBe('5')
      },
    )

    it('💰 con «vi», reintentar la misma entrega contesta 409 «La orden cambió» y no escribe nada ni guarda constancia', async () => {
      const seed = await seedPurchaseOrder()

      await recibirPorPost(seed, 4, 0)
      const antes = await huella(seed.venue.id)
      await expect(recibirPorPost(seed, 4, 0)).rejects.toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })

      expect(await huella(seed.venue.id)).toEqual(antes)
      expect(antes).toEqual({ lotes: 1, movimientos: 1 })
      expect(await saldo(seed.rawMaterial.id)).toBe('4')
      expect(await prisma.idempotencyRequest.count({ where: { organizationId: seed.venue.organizationId } })).toBe(0)
    })

    it('con «vi», el reintento de una entrega que cerró la orden también es 409 «La orden cambió» (no un 400 de estado)', async () => {
      const seed = await seedPurchaseOrder()
      await recibirPorPost(seed, 10, 0)
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.RECEIVED)

      await expect(recibirPorPost(seed, 10, 0)).rejects.toMatchObject({ statusCode: 409, code: 'RECEIVE_ORDER_CHANGED' })
      expect(await saldo(seed.rawMaterial.id)).toBe('10')
    })

    it('sin «vi» cada POST es una entrega, como develop, también en una orden de un renglón (antes la segunda rebotaba por la orden cerrada)', async () => {
      const seed = await seedPurchaseOrder()
      await recibirPorPost(seed, 2)
      await recibirPorPost(seed, 2)

      expect(await saldo(seed.rawMaterial.id)).toBe('4')
      expect(await huella(seed.venue.id)).toEqual({ lotes: 2, movimientos: 2 })
      expect(await prisma.idempotencyRequest.count({ where: { organizationId: seed.venue.organizationId } })).toBe(0)
    })

    it('🔴 el mismo renglón dos veces en UN POST (2 + 3) entra completo y no choca consigo mismo (Codex r2 #2)', async () => {
      const seed = await seedPurchaseOrder()
      await receivePurchaseOrder(
        seed.venue.id,
        seed.purchaseOrder.id,
        {
          receivedDate: new Date().toISOString(),
          items: [
            { purchaseOrderItemId: seed.item.id, quantityReceived: 2 },
            { purchaseOrderItemId: seed.item.id, quantityReceived: 3 },
          ],
        },
        seed.staff.id,
      )

      expect(await saldo(seed.rawMaterial.id)).toBe('5')
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.PARTIAL)
    })

    it('🔴 con «vi», el mismo renglón dos veces en UN POST es 400 y no escribe nada (Codex r5 #5)', async () => {
      const seed = await seedPurchaseOrder()
      const error = await receivePurchaseOrder(
        seed.venue.id,
        seed.purchaseOrder.id,
        {
          receivedDate: new Date().toISOString(),
          items: [
            { purchaseOrderItemId: seed.item.id, quantityReceived: 2, quantityReceivedBefore: 0 },
            { purchaseOrderItemId: seed.item.id, quantityReceived: 3, quantityReceivedBefore: 0 },
          ],
        },
        seed.staff.id,
      ).catch(e => e)

      expect(error).toMatchObject({ statusCode: 400, message: 'Un renglón viene repetido en la recepción. Vuelve a abrir la orden.' })
      expect(await huella(seed.venue.id)).toEqual({ lotes: 0, movimientos: 0 })
      expect(await estado(seed.purchaseOrder.id)).toBe(seed.purchaseOrder.status)
    })

    it('🔴 la segunda entrega no pisa la fecha ni a quien recibió la primera (Codex r1 #7)', async () => {
      const seed = await seedPurchaseOrder()
      const entregar = (quantityReceived: number, receivedDate: string) =>
        receivePurchaseOrder(
          seed.venue.id,
          seed.purchaseOrder.id,
          { receivedDate, items: [{ purchaseOrderItemId: seed.item.id, quantityReceived }] },
          seed.staff.id,
        )
      await entregar(4, '2026-12-01T15:00:00.000Z')
      await entregar(6, '2026-12-02T15:00:00.000Z')

      const orden = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: seed.purchaseOrder.id } })
      expect(orden.status).toBe(PurchaseOrderStatus.RECEIVED)
      expect(orden.receivedDate?.toISOString()).toBe('2026-12-01T15:00:00.000Z')
      expect(orden.receivedBy).toBe(seed.staff.id)
    })

    it('🔴 «No recibido» deshace una entrega parcial del POST aunque la orden ya diga «Parcial» (Codex r1 #6)', async () => {
      const seed = await seedPurchaseOrder()
      const antes = await saldo(seed.rawMaterial.id)
      await recibirPorPost(seed, 4)
      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.PARTIAL)

      await receiveNoItems(seed.venue.id, seed.purchaseOrder.id, {}, seed.staff.id)

      expect(await estado(seed.purchaseOrder.id)).toBe(PurchaseOrderStatus.CANCELLED)
      expect(await saldo(seed.rawMaterial.id)).toBe(antes)
    })
  })
})
