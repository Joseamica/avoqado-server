/**
 * «Lotes con importe», F1, T3 (hz:77bc0e80:D41) — toda SALIDA de un lote, contra PostgreSQL real, con el interruptor apagado (hoy)
 * y prendido (R1).
 *
 * Lo que se revisa con el interruptor prendido es I1, al centavo: lo que el lote guarda después de la salida más lo que se llevaron
 * sus movimientos es lo que guardaba antes. El lote de prueba tiene 3 kg y guarda $10.00 (a $3.3333 el kilo): sacar 1 kg se lleva
 * $3.33 y deja $6.67, no $3.3333 ni $6.6666. Apagado: el costo de siempre (`kg × costo del lote`, sin redondear) y el importe del
 * lote ni se lee ni se escribe.
 *
 * El vale por área se cubre en las pruebas unitarias (`areaTicketV7.importeDelLote.test.ts`): sembrar su cobro aquí cuesta más que
 * lo que añade, porque sus dos salidas usan el mismo R1 por lote.
 */
import { randomUUID } from 'node:crypto'
import { BatchStatus, FeatureCategory, InterVenueTransferMode, Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { logWaste } from '@/services/shared/inventoryWaste.service'
import {
  approveInterVenueTransfer,
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import { fijarInterruptorDeLotes } from '@/services/inventory/importeDelLote'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())

describe('lotes con importe · salidas (T3)', () => {
  let orgId: string, venueId: string, otroVenueId: string, categoryId: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org lotes ${tag()}`, email: `lotes-${tag()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const [v1, v2] = await Promise.all([
      prisma.venue.create({ data: { organizationId: orgId, name: `V lotes ${tag()}`, slug: `vlotes-${tag()}`, status: 'ACTIVE' } }),
      prisma.venue.create({ data: { organizationId: orgId, name: `V2 lotes ${tag()}`, slug: `vlotesb-${tag()}`, status: 'ACTIVE' } }),
    ])
    venueId = v1.id
    otroVenueId = v2.id
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `clotes-${tag()}` } })).id
    staffId = (await prisma.staff.create({ data: { email: `lotes-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Lotes' } })).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER', active: true } })
    // Los traslados exigen el módulo de inventario en las dos sucursales.
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [
        { venueId, featureId: feature.id, monthlyPrice: 0 },
        { venueId: otroVenueId, featureId: feature.id, monthlyPrice: 0 },
      ],
    })
  })

  afterEach(() => fijarInterruptorDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !otroVenueId || !staffId) return
    const venues = { in: [venueId, otroVenueId] }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
    await prisma.inventoryWasteReport.deleteMany({ where: { venueId: venues } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: venues } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId: venues } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: venues } } })
    await prisma.order.deleteMany({ where: { venueId: venues } })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId: venues } } } })
    await prisma.recipe.deleteMany({ where: { product: { venueId: venues } } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId: venues } })
    await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: venues } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: venues } })
    await prisma.supplier.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
    await prisma.product.deleteMany({ where: { venueId: venues } })
    await prisma.menuCategory.deleteMany({ where: { venueId: venues } })
    await prisma.activityLog.deleteMany({ where: { venueId: venues } })
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
    await prisma.venue.deleteMany({ where: { id: venues } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  /**
   * Insumo en KG. Con `lote`, un lote de 3 kg a $3.3333 el kilo; prendido guarda $10.00 (sembrado aquí: crear lotes con importe es
   * de T5), apagado no guarda importe. `costo` es el costo vigente del insumo (el del faltante sin lote).
   */
  async function insumo(opts: { prendido: boolean; lote?: boolean; costo?: string; venue?: string }) {
    const venue = opts.venue ?? venueId
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId: venue,
        name: `Harina ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: N(opts.lote ? 3 : 0),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(opts.costo ?? 10),
        avgCostPerUnit: N(opts.costo ?? 10),
      },
    })
    if (opts.lote) {
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: mp.id,
          venueId: venue,
          batchNumber: `L-${tag()}`,
          initialQuantity: N(3),
          remainingQuantity: N(3),
          unit: Unit.KILOGRAM,
          costPerUnit: N('3.3333'),
          receivedDate: new Date(Date.now() - 86_400_000),
          status: BatchStatus.ACTIVE,
          ...(opts.prendido ? { remainingValue: N('10.00') } : {}),
        },
      })
    }
    return mp.id
  }

  /** Lo que guardan los lotes del insumo (pedido explícito: el `omit` global lo esconde). */
  const lotes = (rawMaterialId: string) =>
    prisma.stockBatch.findMany({
      where: { rawMaterialId },
      select: { remainingQuantity: true, remainingValue: true },
      orderBy: { createdAt: 'asc' },
      take: 10,
    })
  const costos = async (rawMaterialId: string, type?: RawMaterialMovementType) =>
    (
      await prisma.rawMaterialMovement.findMany({
        where: { rawMaterialId, ...(type ? { type } : {}) },
        select: { costImpact: true, batchId: true },
        orderBy: { createdAt: 'asc' },
        take: 10,
      })
    ).map(m => [m.batchId === null ? 'sin lote' : 'lote', txt(m.costImpact)])

  /** I1 al centavo: lo que guardan los lotes + lo que se llevaron sus movimientos = los $10.00 de antes. */
  async function cuadraI1(rawMaterialId: string) {
    const guardado = (await lotes(rawMaterialId)).reduce((s, l) => s.add(l.remainingValue ?? 0), N(0))
    const movs = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId, batchId: { not: null } },
      select: { costImpact: true },
      take: 10,
    })
    const salio = movs.reduce((s, m) => s.sub(m.costImpact ?? 0), N(0))
    return guardado.add(salio).toFixed(2)
  }

  async function platillo(rawMaterialId: string, kgPorPorcion: string) {
    const p = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Pan ${tag()}`,
        sku: `SKU-${tag()}`,
        price: '100.00',
        trackInventory: true,
        inventoryMethod: 'RECIPE',
      },
    })
    await prisma.recipe.create({
      data: { productId: p.id, totalCost: N(1), lines: { create: [{ rawMaterialId, quantity: N(kgPorPorcion), unit: Unit.KILOGRAM }] } },
    })
    return p.id
  }

  async function vender(productId: string) {
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `LOT-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: { orderId: order.id, productId, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
      include: { modifiers: { include: { modifier: true } } },
    })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, { venueId, orderId: order.id, items: [{ id: item.id, productId, quantity: 1, modifiers: [] as any }] }),
    )
    await applySalePosting(posting.id)
  }

  // ── salidas, apagado y prendido ─────────────────────────────────────────────

  describe.each([
    ['apagado = hoy', false],
    ['prendido = R1', true],
  ])('%s', (_nombre, prendido) => {
    beforeEach(() => fijarInterruptorDeLotes(prendido ? new Date() : null))

    it('venta por receta: 1 de 3 kg', async () => {
      const rm = await insumo({ prendido, lote: true })
      await vender(await platillo(rm, '1'))

      expect(await costos(rm)).toEqual([['lote', prendido ? '-3.33' : '-3.3333']])
      expect((await lotes(rm)).map(l => [txt(l.remainingQuantity), txt(l.remainingValue)])).toEqual([['2', prendido ? '6.67' : null]])
      if (prendido) expect(await cuadraI1(rm)).toBe('10.00')
    })

    it('venta por receta sin lote: 0.333 kg a $10.005 el kilo', async () => {
      const rm = await insumo({ prendido, costo: '10.005' })
      await vender(await platillo(rm, '0.333'))

      // 0.333 × 10.005 = 3.331665: prendido en centavos, apagado a 4 decimales (lo de hoy).
      expect(await costos(rm)).toEqual([['sin lote', prendido ? '-3.33' : '-3.3317']])
    })

    it('merma: 1 de 3 kg, el costo del reporte es el de sus movimientos', async () => {
      const rm = await insumo({ prendido, lote: true })
      await logWaste(venueId, staffId, {
        itemType: 'RAW_MATERIAL',
        itemId: rm,
        quantity: 1,
        unit: 'KILOGRAM',
        reasonCode: 'OTHER',
        note: 'Prueba de lotes',
        idempotencyKey: randomUUID(),
        source: 'DASHBOARD',
      })

      expect(await costos(rm)).toEqual([['lote', prendido ? '-3.33' : '-3.3333']])
      const reporte = await prisma.inventoryWasteReport.findFirstOrThrow({ where: { rawMaterialId: rm }, select: { costImpact: true } })
      expect(txt(reporte.costImpact)).toBe(prendido ? '3.33' : '3.3333')
      expect((await lotes(rm)).map(l => txt(l.remainingValue))).toEqual([prendido ? '6.67' : null])
      if (prendido) expect(await cuadraI1(rm)).toBe('10.00')
    })

    it('ajuste que quita: −1 de 3 kg', async () => {
      const rm = await insumo({ prendido, lote: true })
      await adjustStock(venueId, rm, { quantity: -1, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba' } as any, staffId)

      expect(await costos(rm)).toEqual([['lote', prendido ? '-3.33' : '-3.3333']])
      expect((await lotes(rm)).map(l => txt(l.remainingValue))).toEqual([prendido ? '6.67' : null])
      if (prendido) expect(await cuadraI1(rm)).toBe('10.00')
    })

    it('salida de un traslado: 1 de 3 kg del lote de origen', async () => {
      const origen = await insumo({ prendido, lote: true, venue: otroVenueId })
      const destino = await insumo({ prendido })
      const t = await createInterVenueTransfer(
        venueId,
        {
          mode: InterVenueTransferMode.PULL,
          sourceVenueId: otroVenueId,
          destinationVenueId: venueId,
          items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: 1 }],
        },
        staffId,
      )
      await approveInterVenueTransfer(otroVenueId, t.id, staffId)
      await dispatchInterVenueTransfer(
        otroVenueId,
        t.id,
        { idempotencyKey: `lotes-${tag()}`, items: [{ itemId: t.items[0].id, quantity: 1 }] },
        staffId,
      )

      expect(await costos(origen, RawMaterialMovementType.TRANSFER_OUT)).toEqual([['lote', prendido ? '-3.33' : '-3.3333']])
      expect((await lotes(origen)).map(l => txt(l.remainingValue))).toEqual([prendido ? '6.67' : null])
      if (prendido) expect(await cuadraI1(origen)).toBe('10.00')
    })

    it('corrección de una compra que baja: de 3 a 2 kg', async () => {
      const rm = await insumo({ prendido })
      const supplier = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${tag()}` } })
      const po = await prisma.purchaseOrder.create({
        data: {
          venueId,
          supplierId: supplier.id,
          orderNumber: `PO-LOT-${tag()}`,
          status: PurchaseOrderStatus.CONFIRMED,
          orderDate: new Date(),
          subtotal: N(30),
          total: N(30),
          items: {
            create: {
              rawMaterialId: rm,
              quantityOrdered: N(3),
              quantityReceived: N(0),
              unit: Unit.KILOGRAM,
              unitPrice: N(10),
              total: N(30),
            },
          },
        },
        include: { items: true },
      })
      await updatePurchaseOrderItemStatus(venueId, po.id, po.items[0].id, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 3,
      })
      // El lote de la compra con $10.00 (que la recepción guarde su importe es de T6): así se ve que la baja lee el del lote.
      if (prendido) await prisma.stockBatch.updateMany({ where: { rawMaterialId: rm }, data: { remainingValue: N('10.00') } })

      await updatePurchaseOrderItemStatus(venueId, po.id, po.items[0].id, {
        receiveStatus: PurchaseOrderItemStatus.RECEIVED,
        quantityReceived: 2,
      })

      // Apagado: el precio de la orden (1 kg × $10), como hoy. Prendido: un solo movimiento con lo que R1 sacó del lote.
      expect(await costos(rm, RawMaterialMovementType.ADJUSTMENT)).toEqual([['sin lote', prendido ? '-3.33' : '-10']])
      expect((await lotes(rm)).map(l => [txt(l.remainingQuantity), txt(l.remainingValue)])).toEqual([['2', prendido ? '6.67' : null]])
    })
  })
})
