import {
  AreaTicketInventoryReservationMode,
  AreaTicketInventoryReservationStatus,
  AreaTicketStatus,
  InventoryMethod,
  Prisma,
  StaffRole,
  TerminalStatus,
  TerminalType,
  Unit,
} from '@prisma/client'

import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import {
  addTicketToCheckout,
  createAreaTicketCheckout,
  issueAreaTicket,
  materializeAreaTicketCheckout,
} from '@/services/mobile/areaTicketV7.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

/**
 * D5 (pizarrón hz:0555ee15:D5, 20-nov), contra Postgres: lo que ningún vale apartó (un producto suelto, su receta, extras y rellenos) se
 * revisaba por primera vez al LIQUIDAR; con tarjeta (POS → TPV), el cobro ya había pasado y la sesión quedaba en conciliación. Ahora se
 * revisa al ARMAR la venta —antes de mandar la tarjeta o de recibir el efectivo— con la misma cuenta y el mismo 409 que la liquidación:
 * la venta no se arma y los vales siguen en la caja. La liquidación sigue igual (red de seguridad para lo que cambie después).
 */
describe('Vales V7 — D5: la existencia de lo suelto se revisa al armar la venta, antes de cobrar', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let organizationId: string
  let venueId: string
  let staffId: string
  let jamonId: string
  let papasId: string
  let papasInventoryId: string
  let quesadillaId: string
  let quesoId: string
  const issueDeviceUid = `d5-issue-${suffix}`
  const checkoutDeviceUid = `d5-caja-${suffix}`

  beforeAll(async () => {
    organizationId = (
      await prisma.organization.create({
        data: { name: `Vales D5 ${suffix}`, email: `vales-d5-${suffix}@example.com`, phone: '5555555555' },
      })
    ).id
    venueId = (
      await prisma.venue.create({ data: { organizationId, name: `Vales D5 ${suffix}`, slug: `vales-d5-${suffix}`, seatCapExempt: true } })
    ).id
    await encenderIvaPorProducto(venueId)
    staffId = (await prisma.staff.create({ data: { email: `vales-d5-staff-${suffix}@example.com`, firstName: 'Caja', lastName: 'D5' } })).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER } })

    const area = await prisma.fulfillmentArea.create({ data: { venueId, name: `Cocina ${suffix}`, fulfillmentMode: 'HOLD_UNTIL_PAID' } })
    await prisma.terminal.createMany({
      data: [
        {
          venueId,
          name: 'Cocina',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: issueDeviceUid,
          fulfillmentAreaId: area.id,
          canIssueAreaTickets: true,
        },
        {
          venueId,
          name: 'Caja',
          type: TerminalType.POS_ANDROID,
          status: TerminalStatus.ACTIVE,
          deviceUid: checkoutDeviceUid,
          canCheckoutAreaTickets: true,
        },
      ],
    })
    await prisma.venueAreaTicketSettings.create({
      data: { venueId, enabled: true, inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
    })

    const category = await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: `comida-${suffix}`, availableDays: [] } })
    const producto = (name: string, price: string, inventoryMethod: InventoryMethod) =>
      prisma.product.create({
        data: {
          venueId,
          categoryId: category.id,
          sku: `${name.toUpperCase()}-${suffix}`,
          name,
          price: new Prisma.Decimal(price),
          taxRate: new Prisma.Decimal(0),
          tags: [],
          allergens: [],
          trackInventory: true,
          inventoryMethod,
          unit: Unit.PIECE,
        },
      })
    jamonId = (await producto('Jamon', '100.00', InventoryMethod.QUANTITY)).id
    papasId = (await producto('Papas', '50.00', InventoryMethod.QUANTITY)).id
    quesadillaId = (await producto('Quesadilla', '40.00', InventoryMethod.RECIPE)).id
    await prisma.inventory.create({ data: { venueId, productId: jamonId, currentStock: new Prisma.Decimal('10.000') } })
    papasInventoryId = (await prisma.inventory.create({ data: { venueId, productId: papasId, currentStock: new Prisma.Decimal('1.000') } }))
      .id

    quesoId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Queso ${suffix}`,
          sku: `QUESO-${suffix}`,
          category: 'OTHER',
          currentStock: new Prisma.Decimal('300.000'),
          unit: Unit.GRAM,
          unitType: 'WEIGHT',
          minimumStock: new Prisma.Decimal('0'),
          reorderPoint: new Prisma.Decimal('0'),
          costPerUnit: new Prisma.Decimal('0.05'),
          avgCostPerUnit: new Prisma.Decimal('0.05'),
        },
      })
    ).id
    await prisma.recipe.create({
      data: {
        productId: quesadillaId,
        portionYield: 1,
        totalCost: new Prisma.Decimal('5.00'),
        lines: { create: [{ rawMaterialId: quesoId, quantity: new Prisma.Decimal('100.000'), unit: Unit.GRAM, isOptional: false }] },
      },
    })
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.areaTicketFulfillment.deleteMany({ where: { fulfillmentArea: { venueId } } })
    await prisma.areaTicketPrintAttempt.deleteMany({ where: { areaTicket: { venueId } } })
    await prisma.areaTicketPaymentAttempt.deleteMany({ where: { checkoutSession: { venueId } } })
    await prisma.paymentAllocation.deleteMany({ where: { payment: { venueId } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.orderDiscount.deleteMany({ where: { order: { venueId } } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId } } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
    if (staffId) await prisma.staff.delete({ where: { id: staffId } })
    if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
    await prisma.$disconnect()
  })

  /** Un vale de `productId` en una sesión de caja propia, listo para armar. */
  const valeEnCaja = async (llave: string, productId: string) => {
    const vale = await issueAreaTicket(venueId, {
      idempotencyKey: `${llave}-vale-${suffix}`,
      deviceUid: issueDeviceUid,
      staffId,
      lines: [{ clientLineId: `${llave}-l1-${suffix}`, productId, quantity: '1' }],
    })
    const caja = await createAreaTicketCheckout(venueId, {
      idempotencyKey: `${llave}-caja-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
    })
    await addTicketToCheckout(venueId, caja.id, vale.code, {
      idempotencyKey: `${llave}-claim-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
    })
    return { vale, caja }
  }
  const armar = (sessionId: string, llave: string, productId: string, quantity: number) =>
    materializeAreaTicketCheckout(venueId, sessionId, {
      idempotencyKey: `${llave}-armar-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
      source: 'AVOQADO_ANDROID',
      normalItems: [{ productId, quantity }],
    })
  const stockDePapas = async () => (await prisma.inventory.findUniqueOrThrow({ where: { id: papasInventoryId } })).currentStock.toFixed(3)

  it('🔴 D16 (hz:ddfcd1d0:D16): un suelto por piezas sin existencia ⇒ se arma, se cobra en efectivo y queda en negativo', async () => {
    // Papas: 1 en existencia y la venta pide 2. Antes: 409 «No hay existencia libre suficiente» al armar (y, con tarjeta, el cargo
    // quedaba y la venta iba a conciliación). Desde D16 se cobra y la existencia queda en −1, como una venta normal desde el 12-ago.
    const { vale, caja } = await valeEnCaja('papas', jamonId)
    const armada = await armar(caja.id, 'papas', papasId, 2)
    expect(armada.order?.total).toBe('200.00')
    const pago = await payCashOrder(venueId, armada.order!.id, { amount: 20000, tip: 0, staffId, idempotencyKey: `papas-pago-${suffix}` })
    expect(pago.status).toBe('COMPLETED')
    expect(await stockDePapas()).toBe('-1.000')
    const salida = await prisma.inventoryMovement.findFirstOrThrow({
      where: { inventoryId: papasInventoryId, reference: armada.order!.id },
    })
    expect([salida.type, salida.quantity.toFixed(3), salida.previousStock.toFixed(3), salida.newStock.toFixed(3)]).toEqual([
      'SALE',
      '-2.000',
      '1.000',
      '-1.000',
    ])
    expect((await prisma.areaTicketInventoryReservation.findFirstOrThrow({ where: { areaTicketId: vale.id } })).status).toBe(
      AreaTicketInventoryReservationStatus.CONSUMED,
    )
    // Codex compat r6 #2 (publicar servidor 6-dic): como la venta normal, cruzar a negativo deja su línea en la bitácora del dueño.
    const aviso = await prisma.activityLog.findFirstOrThrow({
      where: { venueId, action: 'STOCK_WENT_NEGATIVE', entityId: papasId },
      select: { entity: true, staffId: true, data: true },
    })
    expect(aviso.entity).toBe('Inventory')
    expect(aviso.staffId).toBe(staffId)
    expect(aviso.data).toMatchObject({ orderId: armada.order!.id, previousStock: 1, newStock: -1, quantitySold: 2 })
  })

  it('Codex compat r6 #2: si la existencia alcanza, la venta con vales NO deja aviso de negativo', async () => {
    await prisma.inventory.update({ where: { id: papasInventoryId }, data: { currentStock: new Prisma.Decimal('5.000') } })
    const { caja } = await valeEnCaja('alcanza', jamonId)
    const armada = await armar(caja.id, 'alcanza', papasId, 2)
    const pago = await payCashOrder(venueId, armada.order!.id, { amount: 20000, tip: 0, staffId, idempotencyKey: `alcanza-pago-${suffix}` })
    expect(pago.status).toBe('COMPLETED')
    expect(await stockDePapas()).toBe('3.000')
    const avisos = await prisma.activityLog.findMany({
      where: { venueId, action: 'STOCK_WENT_NEGATIVE', data: { path: ['orderId'], equals: armada.order!.id } },
      take: 5,
    })
    expect(avisos).toHaveLength(0)
  })

  it('D16: lo que cambie DESPUÉS de armar tampoco frena la liquidación: se cobra y queda en negativo', async () => {
    await prisma.inventory.update({ where: { id: papasInventoryId }, data: { currentStock: new Prisma.Decimal('2.000') } })
    const { caja } = await valeEnCaja('despues', jamonId)
    const armada = await armar(caja.id, 'despues', papasId, 2)
    // Otra caja vende una bolsa entre armar y cobrar (el caso de Codex D14 r5 #1).
    await prisma.inventory.update({ where: { id: papasInventoryId }, data: { currentStock: new Prisma.Decimal('1.000') } })

    const pago = await payCashOrder(venueId, armada.order!.id, { amount: 20000, tip: 0, staffId, idempotencyKey: `despues-pago-${suffix}` })
    expect(pago.status).toBe('COMPLETED')
    expect(await stockDePapas()).toBe('-1.000')
  })

  it('🔴 D14: receta con lotes que no alcanzan ⇒ se arma y se cobra; lo que los lotes no cubren sale sin lote (Codex D14 r4 #2)', async () => {
    // 190 g en lotes y la venta pide 200 g (100 apartados por el vale + 100 sueltos). Antes de D14 la revisión frenaba («Los lotes FIFO
    // … no cubren la venta») porque la liquidación también rechazaba. Desde D14 una venta cobrada resta aunque no alcance: los lotes
    // quedan en cero, el faltante sale sin lote y el insumo baja lo mismo. Frenar antes de cobrar sería frenar de más.
    await createStockBatch(venueId, quesoId, { quantity: 190, unit: Unit.GRAM, costPerUnit: 0.05, receivedDate: new Date() })
    const { caja } = await valeEnCaja('queso', quesadillaId)

    const armada = await armar(caja.id, 'queso', quesadillaId, 1)
    const antes = (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: quesoId } })).currentStock
    const pago = await payCashOrder(venueId, armada.order!.id, { amount: 8000, tip: 0, staffId, idempotencyKey: `queso-pago-${suffix}` })
    expect(pago.status).toBe('COMPLETED')
    const lotes = await prisma.stockBatch.aggregate({
      where: { venueId, rawMaterialId: quesoId, status: 'ACTIVE' },
      _sum: { remainingQuantity: true },
    })
    expect(new Prisma.Decimal(lotes._sum.remainingQuantity ?? 0).toFixed(3)).toBe('0.000')
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: quesoId } })).currentStock.toFixed(3)).toBe(
      new Prisma.Decimal(antes).sub(200).toFixed(3),
    )
  })

  it('🔴 D16: negocio SIN apartado (NONE): el vale de 2 papas con 1 en existencia se arma y se cobra; queda en negativo', async () => {
    // Es el caso de hoy en producción (un solo negocio con vales, en NONE). Antes: 409 al armar. Papas: 1 en existencia.
    await prisma.inventory.update({ where: { id: papasInventoryId }, data: { currentStock: new Prisma.Decimal('1.000') } })
    await prisma.venueAreaTicketSettings.update({
      where: { venueId },
      data: { inventoryReservationMode: AreaTicketInventoryReservationMode.NONE },
    })
    try {
      const vale = await issueAreaTicket(venueId, {
        idempotencyKey: `none-vale-${suffix}`,
        deviceUid: issueDeviceUid,
        staffId,
        lines: [{ clientLineId: `none-l1-${suffix}`, productId: papasId, quantity: '2' }],
      })
      const caja = await createAreaTicketCheckout(venueId, { idempotencyKey: `none-caja-${suffix}`, deviceUid: checkoutDeviceUid, staffId })
      await addTicketToCheckout(venueId, caja.id, vale.code, {
        idempotencyKey: `none-claim-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
      })
      const armada = await materializeAreaTicketCheckout(venueId, caja.id, {
        idempotencyKey: `none-armar-${suffix}`,
        deviceUid: checkoutDeviceUid,
        staffId,
        source: 'AVOQADO_ANDROID',
      })
      const pago = await payCashOrder(venueId, armada.order!.id, {
        amount: Math.round(Number(armada.order!.total) * 100),
        tip: 0,
        staffId,
        idempotencyKey: `none-pago-${suffix}`,
      })
      expect(pago.status).toBe('COMPLETED')
      expect(await stockDePapas()).toBe('-1.000')
      expect((await prisma.areaTicket.findUniqueOrThrow({ where: { id: vale.id } })).status).toBe(AreaTicketStatus.PAID)
    } finally {
      await prisma.venueAreaTicketSettings.update({
        where: { venueId },
        data: { inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
      })
    }
  })

  it('🔴 D14 (antes Codex r2 #1/#4): el apartado del propio vale sin lotes que lo cubran ⇒ se arma, se cobra y lo que falta sale sin lote', async () => {
    // Llegan 50 g en lotes y el vale aparta 100 g (al emitir sólo se mira la existencia). Antes de D14 la liquidación rechazaba («Los
    // lotes FIFO no cubren la reserva del vale.») y el freno lo adelantaba al armar. Desde D14 una venta cobrada resta aunque los lotes
    // no alcancen (Codex D14 r4 #2): se arma sin rechazo, los lotes quedan en cero y los 50 g que faltan salen sin lote.
    await createStockBatch(venueId, quesoId, { quantity: 50, unit: Unit.GRAM, costPerUnit: 0.05, receivedDate: new Date() })
    const vale = await issueAreaTicket(venueId, {
      idempotencyKey: `respaldo-vale-${suffix}`,
      deviceUid: issueDeviceUid,
      staffId,
      lines: [{ clientLineId: `respaldo-l1-${suffix}`, productId: quesadillaId, quantity: '1' }],
    })
    const caja = await createAreaTicketCheckout(venueId, {
      idempotencyKey: `respaldo-caja-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
    })
    await addTicketToCheckout(venueId, caja.id, vale.code, {
      idempotencyKey: `respaldo-claim-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
    })
    const armada = await materializeAreaTicketCheckout(venueId, caja.id, {
      idempotencyKey: `respaldo-armar-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
      source: 'AVOQADO_ANDROID',
    })
    const antes = (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: quesoId } })).currentStock
    const pago = await payCashOrder(venueId, armada.order!.id, { amount: 4000, tip: 0, staffId, idempotencyKey: `respaldo-pago-${suffix}` })
    expect(pago.status).toBe('COMPLETED')
    expect((await prisma.areaTicketInventoryReservation.findFirstOrThrow({ where: { areaTicketId: vale.id } })).status).toBe(
      AreaTicketInventoryReservationStatus.CONSUMED,
    )
    const lotes = await prisma.stockBatch.aggregate({
      where: { venueId, rawMaterialId: quesoId },
      _sum: { remainingQuantity: true },
    })
    expect(new Prisma.Decimal(lotes._sum.remainingQuantity ?? 0).toFixed(3)).toBe('0.000')
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: quesoId } })).currentStock.toFixed(3)).toBe(
      new Prisma.Decimal(antes).sub(100).toFixed(3),
    )
  })

  it('🔴 Codex r3 #1 (+ D13): 0.1 g con el insumo en kilos ya no aparta 0.000 sino el mínimo 0.001 ⇒ el vale se arma sin rechazo', async () => {
    // 0.1 g de sal con el insumo en kilos ⇒ 0.0001 kg. Antes se apartaba 0.000 (la columna tiene 3 decimales), la liquidación no podía
    // consumirlo y el vale se rechazaba al armar. Desde D13 (hz:ddfcd1d0:D13) lo que sale del almacén nunca baja de 0.001: se aparta
    // 0.001 kg, igual que lo que descuenta la venta, y el vale se arma.
    const salId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Sal ${suffix}`,
          sku: `SAL-${suffix}`,
          category: 'OTHER',
          currentStock: new Prisma.Decimal('10.000'),
          unit: Unit.KILOGRAM,
          unitType: 'WEIGHT',
          minimumStock: new Prisma.Decimal('0'),
          reorderPoint: new Prisma.Decimal('0'),
          costPerUnit: new Prisma.Decimal('5'),
          avgCostPerUnit: new Prisma.Decimal('5'),
        },
      })
    ).id
    await createStockBatch(venueId, salId, { quantity: 10, unit: Unit.KILOGRAM, costPerUnit: 5, receivedDate: new Date() })
    const category = await prisma.menuCategory.findFirstOrThrow({ where: { venueId } })
    const salsaId = (
      await prisma.product.create({
        data: {
          venueId,
          categoryId: category.id,
          sku: `SALSA-${suffix}`,
          name: 'Salsa',
          price: new Prisma.Decimal('10.00'),
          taxRate: new Prisma.Decimal(0),
          tags: [],
          allergens: [],
          trackInventory: true,
          inventoryMethod: InventoryMethod.RECIPE,
          unit: Unit.PIECE,
        },
      })
    ).id
    await prisma.recipe.create({
      data: {
        productId: salsaId,
        portionYield: 1,
        totalCost: new Prisma.Decimal('0.01'),
        lines: { create: [{ rawMaterialId: salId, quantity: new Prisma.Decimal('0.100'), unit: Unit.GRAM, isOptional: false }] },
      },
    })
    const { vale, caja } = await valeEnCaja('sal', salsaId)
    expect(
      (await prisma.areaTicketInventoryReservation.findFirstOrThrow({ where: { areaTicketId: vale.id } })).quantityBaseUnits.toFixed(3),
    ).toBe('0.001')

    await materializeAreaTicketCheckout(venueId, caja.id, {
      idempotencyKey: `sal-armar-${suffix}`,
      deviceUid: checkoutDeviceUid,
      staffId,
      source: 'AVOQADO_ANDROID',
    })
    // Se armó: la caja ya tiene su orden para cobrar.
    expect(
      (await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: caja.id }, select: { orderId: true } })).orderId,
    ).not.toBeNull()
  })

  it('hz:7dc9092c:D20: el vale y lo suelto de la misma cuenta guardan su costo en la salida, como la venta normal', async () => {
    // La caja cobra un vale de Jamón (apartado al emitir) junto con 2 Papas sueltas. Las dos salidas de venta llevan el costo vigente
    // del producto, igual que `deductSimpleStock` (hz:7dc9092c:D1): si no, «Costo de ventas» las cuenta en $0.
    await prisma.product.update({ where: { id: jamonId }, data: { cost: new Prisma.Decimal('40.00') } })
    await prisma.product.update({ where: { id: papasId }, data: { cost: new Prisma.Decimal('12.50') } })
    await prisma.inventory.update({ where: { id: papasInventoryId }, data: { currentStock: new Prisma.Decimal('5.000') } })
    const { vale, caja } = await valeEnCaja('costo', jamonId)
    const armada = await armar(caja.id, 'costo', papasId, 2)
    const pago = await payCashOrder(venueId, armada.order!.id, { amount: 20000, tip: 0, staffId, idempotencyKey: `costo-pago-${suffix}` })
    expect(pago.status).toBe('COMPLETED')

    const reserva = await prisma.areaTicketInventoryReservation.findFirstOrThrow({ where: { areaTicketId: vale.id } })
    const delVale = await prisma.inventoryMovement.findUniqueOrThrow({ where: { id: reserva.inventoryMovementId! } })
    expect(delVale.unitCost?.toFixed(2)).toBe('40.00')
    const suelto = await prisma.inventoryMovement.findFirstOrThrow({
      where: { inventoryId: papasInventoryId, type: 'SALE', reference: armada.order!.id },
    })
    expect(suelto.unitCost?.toFixed(2)).toBe('12.50')
  })

  it('🔴 hz:77bc0e80:D41: el vale y lo suelto que salen sin existencia corrigen su costo al reponer el queso más caro', async () => {
    await ponerModoDeLotes(new Date())
    try {
      await prisma.rawMaterial.update({ where: { id: quesoId }, data: { currentStock: 300 } })
      const { caja } = await valeEnCaja('deuda', quesadillaId)
      const armada = await armar(caja.id, 'deuda', quesadillaId, 1)
      // Se acabó el queso antes de cobrar: 100 g del vale y 100 g sueltos salen sin lote, a $0.05 el gramo.
      await prisma.stockBatch.updateMany({
        where: { venueId, rawMaterialId: quesoId },
        data: { remainingQuantity: 0, remainingValue: 0, status: 'DEPLETED' },
      })
      await prisma.rawMaterial.update({ where: { id: quesoId }, data: { currentStock: 0, costPerUnit: 0.05 } })
      await payCashOrder(venueId, armada.order!.id, { amount: 8000, tip: 0, staffId, idempotencyKey: `deuda-pago-${suffix}` })
      const debe = () =>
        prisma.rawMaterial.findUniqueOrThrow({
          where: { id: quesoId },
          select: { currentStock: true, negativeStockQuantity: true, negativeStockValue: true },
        })
      expect(await debe()).toEqual({
        currentStock: new Prisma.Decimal(-200),
        negativeStockQuantity: new Prisma.Decimal(200),
        negativeStockValue: new Prisma.Decimal(10),
      })

      await prisma.rawMaterial.update({ where: { id: quesoId }, data: { costPerUnit: 0.06 } })
      await adjustStock(venueId, quesoId, { quantity: 500, type: 'ADJUSTMENT', reason: 'prueba' } as any, staffId)

      const correcciones = await prisma.rawMaterialMovement.findMany({
        where: { rawMaterialId: quesoId, type: 'USAGE', quantity: 0 },
        take: 5,
      })
      expect(correcciones.map(c => c.costImpact?.toFixed(2))).toEqual(['-2.00'])
      expect(await debe()).toMatchObject({ negativeStockQuantity: new Prisma.Decimal(0), negativeStockValue: new Prisma.Decimal(0) })
    } finally {
      await ponerModoDeLotes(null)
    }
  })
})
