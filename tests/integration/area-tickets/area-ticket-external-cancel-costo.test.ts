import {
  AreaSettlementRoute,
  AreaTicketInventoryReservationMode,
  FulfillmentMode,
  InventoryMethod,
  Prisma,
  StaffRole,
  TerminalStatus,
  TerminalType,
  Unit,
} from '@prisma/client'

import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { cancelAreaTicket, issueAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'

/**
 * hz:fadcb147:D39 — al cancelar SIN merma un vale externo, el insumo regresa al almacén al costo con que SALIÓ (lo que guardaron
 * sus movimientos USAGE), no al costo vigente del insumo.
 *
 * Ejemplo de la tarjeta: sale 1 kg de un lote de $80, hoy el insumo cuesta $20 y se cancela el vale. Antes regresaba como un
 * lote de $20 y el inventario quedaba valuado $60 abajo.
 */
describe('Cancelar un vale externo: el insumo regresa al costo con que salió (D39)', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let organizationId: string
  let venueId: string
  let staffId: string
  let categoryId: string
  let deviceUid: string
  let counter = 0

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: { name: `Costo regreso ${suffix}`, email: `costo-regreso-${suffix}@example.com`, phone: '5555555555' },
    })
    organizationId = organization.id
    const venue = await prisma.venue.create({
      data: { organizationId, name: `Costo regreso venue ${suffix}`, slug: `costo-regreso-${suffix}`, seatCapExempt: true },
    })
    venueId = venue.id
    await encenderIvaPorProducto(venueId)
    const staff = await prisma.staff.create({
      data: { email: `costo-regreso-staff-${suffix}@example.com`, firstName: 'Costo', lastName: 'Regreso' },
    })
    staffId = staff.id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER } })
    const area = await prisma.fulfillmentArea.create({
      data: {
        venueId,
        name: `Área externa costo ${suffix}`,
        fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: AreaSettlementRoute.EXTERNAL,
      },
    })
    deviceUid = `issue-costo-regreso-${suffix}`
    await prisma.terminal.create({
      data: {
        venueId,
        name: 'Emisión costo regreso',
        type: TerminalType.POS_ANDROID,
        status: TerminalStatus.ACTIVE,
        deviceUid,
        fulfillmentAreaId: area.id,
        canIssueAreaTickets: true,
      },
    })
    await prisma.venueAreaTicketSettings.create({
      data: {
        venueId,
        enabled: true,
        inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK,
        recordWasteOnCancel: false,
      },
    })
    const category = await prisma.menuCategory.create({
      data: { venueId, name: 'Costo regreso', slug: `costo-regreso-${suffix}`, availableDays: [] },
    })
    categoryId = category.id
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.areaTicketExternalSettlement.deleteMany({ where: { venueId } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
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

  /** Un insumo en KG con sus lotes (en orden FIFO) y un producto de receta que gasta `kgPorPorcion` de él. */
  async function insumoConLotes(lotes: Array<{ kg: number; costo: number }>, kgPorPorcion: string) {
    counter += 1
    const totalKg = lotes.reduce((s, l) => s + l.kg, 0)
    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Insumo D39 ${suffix}-${counter}`,
        sku: `D39-RM-${suffix}-${counter}`,
        category: 'OTHER',
        currentStock: new Prisma.Decimal(totalKg),
        unit: Unit.KILOGRAM,
        unitType: 'WEIGHT',
        minimumStock: new Prisma.Decimal(0),
        reorderPoint: new Prisma.Decimal(0),
        costPerUnit: new Prisma.Decimal(lotes[lotes.length - 1].costo),
        avgCostPerUnit: new Prisma.Decimal(lotes[lotes.length - 1].costo),
      },
    })
    for (const [i, lote] of lotes.entries()) {
      // receivedDate distinto y creciente: el FIFO toma primero el primero de la lista.
      await createStockBatch(venueId, rawMaterial.id, {
        quantity: lote.kg,
        unit: Unit.KILOGRAM,
        costPerUnit: lote.costo,
        receivedDate: new Date(Date.now() - (lotes.length - i) * 60_000),
      })
    }
    const product = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        sku: `D39-P-${suffix}-${counter}`,
        name: `Receta D39 ${counter}`,
        price: new Prisma.Decimal('100.00'),
        taxRate: new Prisma.Decimal(0),
        tags: [],
        allergens: [],
        soldByWeight: false,
        trackInventory: true,
        inventoryMethod: InventoryMethod.RECIPE,
        unit: Unit.PIECE,
      },
    })
    await prisma.recipe.create({
      data: {
        productId: product.id,
        portionYield: 1,
        totalCost: new Prisma.Decimal('0'),
        lines: {
          create: [{ rawMaterialId: rawMaterial.id, quantity: new Prisma.Decimal(kgPorPorcion), unit: Unit.KILOGRAM, isOptional: false }],
        },
      },
    })
    return { rawMaterialId: rawMaterial.id, productId: product.id }
  }

  async function emitir(productId: string, quantity = '1') {
    counter += 1
    return issueAreaTicket(venueId, {
      idempotencyKey: `issue-d39-${suffix}-${counter}`,
      deviceUid,
      lines: [{ clientLineId: 'l1', productId, quantity }],
    })
  }

  async function cancelar(ticketId: string) {
    counter += 1
    return cancelAreaTicket(venueId, ticketId, { idempotencyKey: `cancel-d39-${suffix}-${counter}`, deviceUid, reason: 'Se arrepintió' })
  }

  async function reservaDe(ticketId: string) {
    return prisma.areaTicketInventoryReservation.findFirstOrThrow({ where: { areaTicketId: ticketId, inventoryKind: 'RAW_MATERIAL' } })
  }

  /** El lote que abrió la reversa y su movimiento ADJUSTMENT. */
  async function regresoDe(ticketId: string) {
    const reservation = await prisma.areaTicketInventoryReservation.findFirstOrThrow({
      where: { areaTicketId: ticketId, inventoryKind: 'RAW_MATERIAL' },
    })
    expect(reservation.status).toBe('RELEASED')
    const movimiento = await prisma.rawMaterialMovement.findUniqueOrThrow({ where: { id: reservation.reversalMovementId! } })
    const lote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: movimiento.batchId! } })
    return { reservation, movimiento, lote }
  }

  it('dos lotes ($80 y $60) y el vigente bajó a $20: el lote de regreso sale al promedio con que salió ($70)', async () => {
    const { rawMaterialId, productId } = await insumoConLotes(
      [
        { kg: 0.5, costo: 80 },
        { kg: 2, costo: 60 },
      ],
      '1.000',
    )
    const ticket = await emitir(productId) // sale 0.5 kg a $80 + 0.5 kg a $60
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote, movimiento } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('70.0000')
    expect(lote.initialQuantity.toFixed(3)).toBe('1.000')
    expect(lote.remainingQuantity.toFixed(3)).toBe('1.000')
    expect(movimiento.costImpact!.toFixed(4)).toBe('70.0000')
    expect(movimiento.type).toBe('ADJUSTMENT')
    // El inventario queda valuado igual que antes de emitir: 0.5×80 + 2×60 = 160.
    const lotes = await prisma.stockBatch.findMany({ where: { venueId, rawMaterialId, status: 'ACTIVE' }, take: 10 })
    const valor = lotes.reduce((s, l) => s.add(l.remainingQuantity.mul(l.costPerUnit)), new Prisma.Decimal(0))
    expect(valor.toFixed(2)).toBe('160.00')
  })

  it('un solo lote de $80 (ejemplo de la tarjeta): regresa a $80 aunque hoy cueste $20', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 3, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('80.0000')
  })

  it('el promedio que no es exacto se redondea a 8 decimales (hz:ca369b5a:D1; antes 4)', async () => {
    // 0.3 kg salen como 0.1 a $10 + 0.2 a $20 = $5 → 16.6666… por kg.
    const { productId } = await insumoConLotes(
      [
        { kg: 0.1, costo: 10 },
        { kg: 5, costo: 20 },
      ],
      '0.300',
    )
    const ticket = await emitir(productId)

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toString()).toBe('16.66666667')
    expect(lote.initialQuantity.toFixed(3)).toBe('0.300')
  })

  it('sin costo guardado en la salida (vale viejo): regresa al costo vigente, como antes', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 3, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    const reservation = await prisma.areaTicketInventoryReservation.findFirstOrThrow({
      where: { areaTicketId: ticket.id, inventoryKind: 'RAW_MATERIAL' },
    })
    await prisma.rawMaterialMovement.updateMany({
      where: { venueId, rawMaterialId, reference: reservation.id, type: 'USAGE' },
      data: { costImpact: null },
    })
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('20.0000')
  })

  it('una salida sin lote (D14) entra en la cuenta con su costo guardado', async () => {
    // Una reserva puede tener una salida sin lote (D14, `escribirFaltanteSinLote`) además de las de lote. La emisión externa no
    // la escribe hoy, así que se arma a mano: la salida del lote queda en 0.5 kg ($40) y se agrega una sin lote de 0.5 kg ($25,
    // o sea $50/kg) sobre la misma reserva. Juntas suman el 1 kg reservado.
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 3, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    const reservation = await reservaDe(ticket.id)
    await prisma.rawMaterialMovement.update({
      where: { id: reservation.inventoryMovementId! },
      data: { quantity: new Prisma.Decimal('-0.500'), costImpact: new Prisma.Decimal('-40.0000') },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId: null,
        type: 'USAGE',
        quantity: new Prisma.Decimal('-0.500'),
        unit: Unit.KILOGRAM,
        previousStock: new Prisma.Decimal('2.500'),
        newStock: new Prisma.Decimal(2),
        costImpact: new Prisma.Decimal('-25.0000'),
        reference: reservation.id,
      },
    })
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    // (40 + 25) / 1 = 65.
    expect(lote.costPerUnit.toFixed(4)).toBe('65.0000')
  })

  it('un ajuste a mano con la misma referencia: las salidas ya no suman la reserva y regresa al vigente (Codex r1 #1)', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 3, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    const reservation = await reservaDe(ticket.id)
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        type: 'USAGE',
        quantity: new Prisma.Decimal('-1.000'),
        unit: Unit.KILOGRAM,
        previousStock: new Prisma.Decimal(2),
        newStock: new Prisma.Decimal(1),
        costImpact: new Prisma.Decimal('-40.0000'),
        reference: reservation.id,
        reason: 'Ajuste a mano',
      },
    })
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('20.0000')
  })

  it('el insumo cambió de unidad desde la salida (kg → g): regresa al vigente, no a $80 por gramo (Codex r1 #2)', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 1, costo: 80 }], '1.000')
    const ticket = await emitir(productId) // agota el lote, saldo 0
    await prisma.rawMaterial.update({
      where: { id: rawMaterialId },
      data: { unit: Unit.GRAM, costPerUnit: new Prisma.Decimal('0.02') },
    })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('0.0200')
  })

  it('salidas que caben una por una pero juntas no caben en Decimal(10,4): regresa al vigente y la cancelación pasa (Codex r1 #3, r2 #3)', async () => {
    // Un lote de 2 kg a $600,000/kg no podría volver a salir de una vez (su USAGE de $1,200,000 no cabe) ni guardar su ajuste.
    const { rawMaterialId, productId } = await insumoConLotes(
      [
        { kg: 1, costo: 600000 },
        { kg: 1, costo: 600000 },
      ],
      '2.000',
    )
    const ticket = await emitir(productId)
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote, movimiento } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('20.0000')
    expect(lote.remainingQuantity.toFixed(3)).toBe('2.000')
    expect(movimiento.costImpact!.toFixed(4)).toBe('40.0000')
    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })
    expect(rm.currentStock.toFixed(3)).toBe('2.000')
  })

  it('el lote del que salió estaba en otra unidad (el insumo pasó a gramos ANTES de emitir): regresa al vigente (Codex r2 #1)', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 1, costo: 80 }], '1.000')
    // El insumo pasa a gramos con su lote en kg todavía; la receta pide 1 «kg» que ahora se descuenta como 1 g del lote en kg.
    await prisma.rawMaterial.update({
      where: { id: rawMaterialId },
      data: { unit: Unit.GRAM, costPerUnit: new Prisma.Decimal('0.08') },
    })
    await prisma.recipeLine.updateMany({ where: { rawMaterialId }, data: { unit: Unit.GRAM } })
    const ticket = await emitir(productId)

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('0.0800')
  })

  it('alguien corrigió el costo del lote después de emitir: la salida ya no cuadra con su lote y regresa al vigente (Codex r3 #2)', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 2, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    const salida = await prisma.rawMaterialMovement.findUniqueOrThrow({ where: { id: (await reservaDe(ticket.id)).inventoryMovementId! } })
    await prisma.stockBatch.update({ where: { id: salida.batchId! }, data: { costPerUnit: new Prisma.Decimal('0.08') } })
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('20.0000')
  })

  it('un costo de lote negativo no se hereda: regresa al vigente (Codex r3 #1)', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 2, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    const salida = await prisma.rawMaterialMovement.findUniqueOrThrow({ where: { id: (await reservaDe(ticket.id)).inventoryMovementId! } })
    // Lote y salida coherentes entre sí, pero con costo negativo (−$10/kg ⇒ la salida guarda +$10).
    await prisma.stockBatch.update({ where: { id: salida.batchId! }, data: { costPerUnit: new Prisma.Decimal(-10) } })
    await prisma.rawMaterialMovement.update({ where: { id: salida.id }, data: { costImpact: new Prisma.Decimal('10.0000') } })
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('20.0000')
  })

  it('costo al tope de Decimal(10,4) en una cantidad chica: se conserva exacto, sin reconstruirlo del costo redondeado (Codex r1 #3, r4 #2)', async () => {
    // 0.001 kg a $999,999.9999/kg guarda una salida de $1,000.0000 (redondeada): reconstruir daría $1,000,000/kg, que no cabe.
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 1, costo: 999999.9999 }], '0.001')
    const ticket = await emitir(productId)
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('999999.9999')
  })

  it('costo entre el tope de 4 y el de 8 decimales: regresa con el costo de su lote, no al vigente (Codex D1 código r11 #3)', async () => {
    // El lote guarda $999,999.99994/kg (cabe en Decimal(14,8)); 0.001 kg salen por $1,000.0000. Comparar el costo por unidad contra el
    // tope de Decimal(10,4) lo mandaba al vigente ($10) y el regreso valía $0.01.
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 1, costo: 999999.99994 }], '0.001')
    const ticket = await emitir(productId)
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(10) } })

    await cancelar(ticket.id)

    const { lote, movimiento } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toString()).toBe('999999.99994')
    expect(movimiento.costImpact!.toFixed(4)).toBe('1000.0000')
  })

  it('2 g de un insumo a $84.93/kg regresan a $84.93/kg, no a $84.95 (Codex r4 #2)', async () => {
    // La salida guarda 0.002 × 84.93 = 0.16986 → 0.1699; 0.1699 / 0.002 = 84.95.
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 1, costo: 84.93 }], '0.002')
    const ticket = await emitir(productId)
    await prisma.rawMaterial.update({ where: { id: rawMaterialId }, data: { costPerUnit: new Prisma.Decimal(20) } })

    await cancelar(ticket.id)

    const { lote } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('84.9300')
  })

  it('con el insumo en negativo: lo que regresa paga primero la deuda y lo que sobra queda en el lote al costo con que salió', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 1, costo: 80 }], '1.000')
    const ticket = await emitir(productId) // agota el único lote
    // Otras ventas restaron sin lote (D14) y el insumo quedó en −0.300.
    await prisma.rawMaterial.update({
      where: { id: rawMaterialId },
      data: { currentStock: new Prisma.Decimal('-0.300'), costPerUnit: new Prisma.Decimal(20) },
    })

    await cancelar(ticket.id)

    const { lote, movimiento } = await regresoDe(ticket.id)
    expect(lote.costPerUnit.toFixed(4)).toBe('80.0000')
    expect(lote.initialQuantity.toFixed(3)).toBe('1.000')
    expect(lote.remainingQuantity.toFixed(3)).toBe('0.700')
    expect(movimiento.newStock.toFixed(3)).toBe('0.700')
    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })
    expect(rm.currentStock.toFixed(3)).toBe('0.700')
  })

  it('regresión: con merma (recordWasteOnCancel) no se abre lote ni cambia el saldo', async () => {
    const { rawMaterialId, productId } = await insumoConLotes([{ kg: 3, costo: 80 }], '1.000')
    const ticket = await emitir(productId)
    await prisma.venueAreaTicketSettings.update({ where: { venueId }, data: { recordWasteOnCancel: true } })
    const antes = await prisma.stockBatch.count({ where: { venueId, rawMaterialId } })
    try {
      await cancelar(ticket.id)
    } finally {
      await prisma.venueAreaTicketSettings.update({ where: { venueId }, data: { recordWasteOnCancel: false } })
    }
    expect(await prisma.stockBatch.count({ where: { venueId, rawMaterialId } })).toBe(antes)
    const reservation = await prisma.areaTicketInventoryReservation.findFirstOrThrow({
      where: { areaTicketId: ticket.id, inventoryKind: 'RAW_MATERIAL' },
    })
    expect(reservation.status).toBe('WASTE')
    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })
    expect(rm.currentStock.toFixed(3)).toBe('2.000')
  })
})
