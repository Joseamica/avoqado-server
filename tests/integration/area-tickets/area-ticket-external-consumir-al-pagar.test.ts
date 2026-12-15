import {
  AreaSettlementRoute,
  AreaTicketInventoryReservationMode,
  FulfillmentMode,
  InventoryMethod,
  ModifierInventoryMode,
  Prisma,
  TerminalStatus,
  TerminalType,
  Unit,
} from '@prisma/client'

import { createStockBatch } from '@/services/dashboard/fifoBatch.service'
import { cancelAreaTicket, issueAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import prisma from '@/utils/prismaClient'

/** Espera a que `cuantos` procesos estén frenados por la transacción `pid`; si no llegan, la prueba falla (no hubo cruce que probar). */
async function esperarFrenadosPor(pid: number, cuantos: number): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const [{ frenados }] = await prisma.$queryRaw<Array<{ frenados: number }>>`
      SELECT count(*)::int AS frenados FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`
    if (frenados >= cuantos) return
    await new Promise(listo => setTimeout(listo, 10))
  }
  throw new Error(`No se frenaron ${cuantos} procesos detrás de la transacción de la prueba`)
}

/**
 * hz:090f52b0:D3 — un vale que cobra OTRA caja baja el inventario al emitirse aunque el negocio tenga «Consumir al pagar» (NONE, el
 * default): Avoqado nunca ve ese cobro, así que no hay un «después» en el que bajarlo. Como en la venta (D14, D16), si no alcanza el vale
 * sale y la existencia queda en negativo. Con «Reservar al emitir» (HOLD) nada cambia: `area-ticket-external-issue.test.ts`.
 */
describe('Vale de caja externa con «Consumir al pagar»', () => {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const externo = `ext-none-${suffix}`
  const externo2 = `ext-none-2-${suffix}`
  const nativo = `nat-none-${suffix}`
  let organizationId: string
  let venueId: string
  let categoryId: string
  let groupId: string

  const pieza = async (nombre: string, existencia: number) => {
    const product = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        sku: `${nombre}-${suffix}`,
        name: nombre,
        price: new Prisma.Decimal('20.00'),
        tags: [],
        allergens: [],
        trackInventory: true,
        inventoryMethod: InventoryMethod.QUANTITY,
        unit: Unit.PIECE,
      },
    })
    const inventory = await prisma.inventory.create({
      data: { venueId, productId: product.id, currentStock: new Prisma.Decimal(existencia) },
    })
    return { productId: product.id, inventoryId: inventory.id }
  }

  const insumo = async (nombre: string, gramos: number) => {
    const raw = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `${nombre} ${suffix}`,
        sku: `${nombre}-${suffix}`,
        category: 'OTHER',
        currentStock: new Prisma.Decimal(gramos),
        unit: Unit.GRAM,
        unitType: 'WEIGHT',
        minimumStock: new Prisma.Decimal(0),
        reorderPoint: new Prisma.Decimal(0),
        costPerUnit: new Prisma.Decimal('0.05'),
        avgCostPerUnit: new Prisma.Decimal('0.05'),
      },
    })
    if (gramos > 0)
      await createStockBatch(venueId, raw.id, { quantity: gramos, unit: Unit.GRAM, costPerUnit: 0.05, receivedDate: new Date() })
    return raw.id
  }

  const conReceta = async (nombre: string, rawMaterialId: string, gramos: number) => {
    const product = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        sku: `${nombre}-${suffix}`,
        name: nombre,
        price: new Prisma.Decimal('30.00'),
        tags: [],
        allergens: [],
        trackInventory: true,
        inventoryMethod: InventoryMethod.RECIPE,
        unit: Unit.PIECE,
      },
    })
    await prisma.recipe.create({
      data: {
        productId: product.id,
        portionYield: 1,
        totalCost: new Prisma.Decimal('5.00'),
        lines: { create: [{ rawMaterialId, quantity: new Prisma.Decimal(gramos), unit: Unit.GRAM, isOptional: false }] },
      },
    })
    return product.id
  }

  let turno = 0
  const emitir = (productId: string, quantity: string, opts: { deviceUid?: string; key?: string; modifierIds?: string[] } = {}) =>
    issueAreaTicket(venueId, {
      idempotencyKey: opts.key ?? `none-${++turno}-${suffix}`,
      deviceUid: opts.deviceUid ?? externo,
      lines: [{ clientLineId: 'l1', productId, quantity, modifierIds: opts.modifierIds }],
    })

  const existencia = async (inventoryId: string) =>
    (await prisma.inventory.findUniqueOrThrow({ where: { id: inventoryId } })).currentStock.toFixed(3)
  const saldo = async (rawMaterialId: string) =>
    (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toFixed(3)

  beforeAll(async () => {
    const organization = await prisma.organization.create({
      data: { name: `Caja externa sin reserva ${suffix}`, email: `ext-none-${suffix}@example.com`, phone: '5555555555' },
    })
    organizationId = organization.id
    const venue = await prisma.venue.create({
      data: { organizationId, name: `Caja externa sin reserva ${suffix}`, slug: `ext-none-${suffix}`, seatCapExempt: true },
    })
    venueId = venue.id

    await prisma.venueAreaTicketSettings.create({
      data: { venueId, enabled: true, inventoryReservationMode: AreaTicketInventoryReservationMode.NONE },
    })
    const externa = await prisma.fulfillmentArea.create({
      data: {
        venueId,
        name: `Barra externa ${suffix}`,
        fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: AreaSettlementRoute.EXTERNAL,
      },
    })
    const propia = await prisma.fulfillmentArea.create({
      data: { venueId, name: `Barra propia ${suffix}`, fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID },
    })
    await prisma.terminal.createMany({
      data: [
        { deviceUid: externo, fulfillmentAreaId: externa.id, name: 'Externa' },
        { deviceUid: externo2, fulfillmentAreaId: externa.id, name: 'Externa 2' },
        { deviceUid: nativo, fulfillmentAreaId: propia.id, name: 'Propia' },
      ].map(t => ({ ...t, venueId, type: TerminalType.POS_ANDROID, status: TerminalStatus.ACTIVE, canIssueAreaTickets: true })),
    })
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Barra', slug: `ext-none-${suffix}`, availableDays: [] } })).id
    groupId = (await prisma.modifierGroup.create({ data: { venueId, name: 'Extras' } })).id
  })

  afterAll(async () => {
    if (!venueId) return
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.areaTicketExternalSettlement.deleteMany({ where: { venueId } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.modifierGroup.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
    if (organizationId) await prisma.organization.delete({ where: { id: organizationId } })
    await prisma.$disconnect()
  })

  it('por pieza: el inventario baja al emitir, con su movimiento de salida', async () => {
    const { productId, inventoryId } = await pieza('Concha', 10)
    const vale = await emitir(productId, '3')

    expect(await existencia(inventoryId)).toBe('7.000')
    const reserva = await prisma.areaTicketInventoryReservation.findFirstOrThrow({ where: { areaTicketId: vale.id } })
    expect(reserva.status).toBe('CONSUMED')
    const movimiento = await prisma.inventoryMovement.findUniqueOrThrow({ where: { id: reserva.inventoryMovementId! } })
    expect([movimiento.type, movimiento.quantity.toFixed(3), movimiento.reference]).toEqual(['SALE', '-3.000', reserva.id])
  })

  it('por pieza sin existencia: el vale sale, queda en negativo y la bitácora lo dice', async () => {
    const { productId, inventoryId } = await pieza('Cuernito', 1)
    const vale = await emitir(productId, '3')

    expect(vale.settlementRoute).toBe('EXTERNAL')
    expect(await existencia(inventoryId)).toBe('-2.000')
    const aviso = await prisma.activityLog.findFirstOrThrow({ where: { venueId, action: 'STOCK_WENT_NEGATIVE', entityId: productId } })
    expect(aviso.data).toMatchObject({ productName: 'Cuernito', areaTicketId: vale.id, previousStock: 1, newStock: -2, quantitySold: 3 })
  })

  it('por receta con un lote que no alcanza: usa el lote, lo demás queda en negativo; cancelar lo regresa completo', async () => {
    const leche = await insumo('Leche', 150)
    const vale = await emitir(await conReceta('Latte', leche, 200), '1')

    expect(await saldo(leche)).toBe('-50.000')
    const movimientos = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: leche, type: 'USAGE' },
      orderBy: { previousStock: 'desc' },
    })
    expect(movimientos.map(m => [m.quantity.toFixed(3), m.batchId !== null])).toEqual([
      ['-150.000', true],
      ['-50.000', false],
    ])

    await cancelAreaTicket(venueId, vale.id, { idempotencyKey: `cancel-${suffix}`, deviceUid: externo, reason: 'Se equivocó' })
    expect(await saldo(leche)).toBe('150.000')
    const lotes = await prisma.stockBatch.aggregate({ where: { rawMaterialId: leche }, _sum: { remainingQuantity: true } })
    expect(lotes._sum.remainingQuantity!.toFixed(3)).toBe('150.000')
  })

  it('un extra con insumo baja aunque el producto no lleve inventario', async () => {
    const cafe = await insumo('Café', 1000)
    const shot = await prisma.modifier.create({
      data: {
        groupId,
        name: 'Shot',
        price: 15,
        sku: 'SHOT',
        rawMaterialId: cafe,
        quantityPerUnit: new Prisma.Decimal(18),
        unit: Unit.GRAM,
        inventoryMode: ModifierInventoryMode.ADDITION,
      },
    })
    const te = await prisma.product.create({
      data: { venueId, categoryId, sku: `TE-${suffix}`, name: 'Té', price: 25, tags: [], allergens: [] },
    })
    await prisma.productModifierGroup.create({ data: { productId: te.id, groupId } })
    await emitir(te.id, '2', { modifierIds: [shot.id] })
    expect(await saldo(cafe)).toBe('964.000')
  })

  it('un negocio que no lleva inventario emite igual que antes', async () => {
    const product = await prisma.product.create({
      data: { venueId, categoryId, sku: `AGUA-${suffix}`, name: 'Agua', price: 25, tags: [], allergens: [] },
    })
    const vale = await emitir(product.id, '1')
    expect(await prisma.areaTicketInventoryReservation.count({ where: { areaTicketId: vale.id } })).toBe(0)
  })

  it('reintentar con la misma llave no baja dos veces', async () => {
    const { productId, inventoryId } = await pieza('Dona', 10)
    const key = `retry-${suffix}`
    const [a, b] = await Promise.all([emitir(productId, '2', { key }), emitir(productId, '2', { key })])
    const c = await emitir(productId, '2', { key })
    expect(new Set([a.id, b.id, c.id]).size).toBe(1)
    expect(await existencia(inventoryId)).toBe('8.000')
  })

  it('dos terminales emiten el mismo producto a la vez: salen todos los vales y baja lo de todos', async () => {
    const { productId, inventoryId } = await pieza('Galleta', 2)
    // Las cuatro llegan a la misma fila mientras está tomada; al soltarla, tres chocan (40001) y se repiten.
    let vales!: Promise<Awaited<ReturnType<typeof emitir>>[]>
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Inventory" WHERE id = ${inventoryId} FOR UPDATE`
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        vales = Promise.all([externo, externo2, externo, externo2].map(deviceUid => emitir(productId, '1', { deviceUid })))
        vales.catch(() => undefined)
        await esperarFrenadosPor(pid, 1)
        await new Promise(listo => setTimeout(listo, 300))
      },
      { timeout: 15_000 },
    )
    expect(new Set((await vales).map(v => v.id)).size).toBe(4)
    expect(await existencia(inventoryId)).toBe('-2.000')
  })

  it('si se traba con una venta que tomó primero el lote (40P01), la emisión se repite sola y las dos restan (Codex r1 #3)', async () => {
    const crema = await insumo('Crema', 1000)
    const producto = await conReceta('Postre', crema, 100)
    let vale!: ReturnType<typeof emitir>
    // La venta normal toma el lote y luego el insumo; el vale, al revés. El vale espera primero y por 300 ms: Postgres lo elige a él.
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE "rawMaterialId" = ${crema} FOR UPDATE`
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        vale = emitir(producto, '1')
        vale.catch(() => undefined)
        await esperarFrenadosPor(pid, 1)
        await new Promise(listo => setTimeout(listo, 300))
        await tx.rawMaterial.update({ where: { id: crema }, data: { currentStock: { decrement: 50 } } })
        await tx.stockBatch.updateMany({ where: { rawMaterialId: crema }, data: { remainingQuantity: { decrement: 50 } } })
      },
      { timeout: 15_000 },
    )
    expect((await vale).settlementRoute).toBe('EXTERNAL')
    expect(await saldo(crema)).toBe('850.000')
  })

  it('un área que cobra en Avoqado no cambia: emitir no baja ni aparta nada', async () => {
    const { productId, inventoryId } = await pieza('Pan de caja', 5)
    const vale = await emitir(productId, '2', { deviceUid: nativo })
    expect(vale.settlementRoute).toBe('AVOQADO')
    expect(await existencia(inventoryId)).toBe('5.000')
    expect(await prisma.areaTicketInventoryReservation.count({ where: { areaTicketId: vale.id } })).toBe(0)
  })
})
