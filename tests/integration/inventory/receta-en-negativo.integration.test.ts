/**
 * D14 (hz:ddfcd1d0:D14) — una venta por receta resta sus gramos SIEMPRE; el insumo puede quedar en negativo, y cuando
 * vuelve a entrar insumo, lo que entra paga primero esa deuda para que el saldo vuelva a ser la suma de los lotes.
 *
 * Founder, 2-dic: «Sí, que reste». Mismo criterio que el 12-ago para productos por pieza (Square-parity): una venta cobrada
 * es un hecho y el negativo es la señal de descuadre.
 *
 * Contra PostgreSQL real (la base desechable de la nube / CI), no mockeado: lo que importa aquí es que lotes y saldo
 * CUADREN después de cada puerta por la que entra insumo, y eso sólo se ve con las filas de verdad.
 *
 * El cuadre que se revisa en cada paso:  max(saldo, 0) == Σ remainingQuantity de los lotes ACTIVE
 * (con saldo negativo no queda ningún lote con existencia: toda entrada se fue primero a pagar la deuda).
 */
import {
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import { deductStockFIFO, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import {
  approveInterVenueTransfer,
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'

jest.setTimeout(60_000)

const N = (v: string | number) => new Prisma.Decimal(v)
const num = (v: Prisma.Decimal | null | undefined) => (v == null ? null : Number(v.toString()))

describe('D14 · receta en negativo: venta → negativo → entrada → cuadre', () => {
  let orgId: string, venueId: string, otroVenueId: string, categoryId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org d14 ${tag()}`, email: `d14-${tag()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const [v1, v2] = await Promise.all([
      prisma.venue.create({ data: { organizationId: orgId, name: `V d14 ${tag()}`, slug: `vd14-${tag()}`, status: 'ACTIVE' } }),
      prisma.venue.create({ data: { organizationId: orgId, name: `V2 d14 ${tag()}`, slug: `vd14b-${tag()}`, status: 'ACTIVE' } }),
    ])
    venueId = v1.id
    otroVenueId = v2.id
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `cd14-${tag()}` } })).id

    // Los traslados entre sucursales exigen el módulo de inventario en las dos.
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

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !otroVenueId) return
    const venues = { in: [venueId, otroVenueId] }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId: venues } } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: venues } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId: venues } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { order: { venueId: venues } } } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: venues } } })
    await prisma.order.deleteMany({ where: { venueId: venues } })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId: venues } } } })
    await prisma.recipe.deleteMany({ where: { product: { venueId: venues } } })
    await prisma.modifier.deleteMany({ where: { group: { venueId: venues } } })
    await prisma.modifierGroup.deleteMany({ where: { venueId: venues } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId: venues } })
    await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: venues } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: venues } })
    await prisma.supplier.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
    await prisma.product.deleteMany({ where: { venueId: venues } })
    await prisma.menuCategory.deleteMany({ where: { venueId: venues } })
    await prisma.activityLog.deleteMany({ where: { venueId: venues } })
    await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
    await prisma.venue.deleteMany({ where: { id: venues } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  /** Insumo en KG a $10 el kilo, con lotes opcionales (que cuadran con el saldo). */
  async function insumo(opts: { stock?: number; lotes?: number[]; venue?: string } = {}) {
    const venue = opts.venue ?? venueId
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId: venue,
        name: `Carne ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: N(opts.stock ?? 0),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(10),
        avgCostPerUnit: N(10),
      },
    })
    for (const [i, q] of (opts.lotes ?? []).entries()) {
      await prisma.stockBatch.create({
        data: {
          rawMaterialId: mp.id,
          venueId: venue,
          batchNumber: `L${i}-${tag()}`,
          initialQuantity: N(q),
          remainingQuantity: N(q),
          unit: Unit.KILOGRAM,
          costPerUnit: N(4),
          receivedDate: new Date(`2026-1${i}-01T00:00:00Z`),
          status: BatchStatus.ACTIVE,
        },
      })
    }
    return mp.id
  }

  /** Platillo por receta: `kgPorPorcion` del insumo por porción. */
  async function platillo(rawMaterialId: string, kgPorPorcion: number) {
    const p = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Hamburguesa ${tag()}`,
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

  async function extraConInsumo(rawMaterialId: string, kg: number) {
    const group = await prisma.modifierGroup.create({ data: { venueId, name: `Extras ${tag()}` } })
    return prisma.modifier.create({
      data: {
        groupId: group.id,
        name: 'Extra carne',
        price: N(0),
        rawMaterialId,
        quantityPerUnit: N(kg),
        unit: Unit.KILOGRAM,
        inventoryMode: 'ADDITION',
      },
    })
  }

  /** Una venta cobrada: el vale SALE como lo deja el cobro, y su aplicación (lo que hace el cobro / el barrendero). */
  async function vender(productId: string, quantity: number, modifierId?: string) {
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `D14-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId,
        quantity,
        unitPrice: N(100),
        taxAmount: N(0),
        total: N(100),
        ...(modifierId ? { modifiers: { create: [{ modifierId, quantity: 1, price: N(0) }] } } : {}),
      },
      include: { modifiers: { include: { modifier: true } } },
    })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, {
        venueId,
        orderId: order.id,
        items: [{ id: item.id, productId, quantity, modifiers: item.modifiers as any }],
      }),
    )
    const resultado = await applySalePosting(posting.id)
    const linea = await prisma.inventoryPostingLine.findFirstOrThrow({ where: { postingId: posting.id } })
    const vale = await prisma.inventoryPosting.findUniqueOrThrow({ where: { id: posting.id } })
    return {
      orderId: order.id,
      lineId: linea.id,
      lineStatus: linea.status,
      lineReason: linea.reason,
      postingStatus: vale.status,
      resultado,
    }
  }

  async function cuadre(rawMaterialId: string) {
    const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })
    const lotes = await prisma.stockBatch.findMany({ where: { rawMaterialId, status: BatchStatus.ACTIVE } })
    const sumaLotes = lotes.reduce((s, l) => s.add(l.remainingQuantity), N(0))
    const saldo = num(rm.currentStock)!
    return { saldo, sumaLotes: num(sumaLotes)!, cuadra: Prisma.Decimal.max(rm.currentStock, 0).equals(sumaLotes) }
  }

  const lotesDe = (rawMaterialId: string) => prisma.stockBatch.findMany({ where: { rawMaterialId }, orderBy: { createdAt: 'asc' } })

  // ── venta ─────────────────────────────────────────────────────────────────

  it('receta con el insumo en 0 y sin lotes: la venta resta, el insumo queda en negativo y la línea del vale queda APPLIED', async () => {
    const rm = await insumo({ stock: 0 })
    const prod = await platillo(rm, 0.5)

    const venta = await vender(prod, 4) // 4 × 0.5 kg = 2 kg

    expect(venta.lineStatus).toBe('APPLIED')
    expect(venta.lineReason).toBeNull()
    expect(venta.postingStatus).toBe('APPLIED')
    expect(venta.resultado?.applied).toBe(true)

    const movs = await prisma.rawMaterialMovement.findMany({ where: { postingLineId: venta.lineId } })
    expect(movs).toHaveLength(1)
    expect(movs[0]).toMatchObject({ batchId: null, type: RawMaterialMovementType.USAGE, reference: venta.orderId })
    expect(num(movs[0].quantity)).toBe(-2)
    expect(num(movs[0].previousStock)).toBe(0)
    expect(num(movs[0].newStock)).toBe(-2)
    expect(num(movs[0].costImpact)).toBe(-20) // 2 kg × $10 (costo vigente del insumo)
    expect(await cuadre(rm)).toEqual({ saldo: -2, sumaLotes: 0, cuadra: true })
  })

  it('lotes que alcanzan parcialmente: lo que cubren sale del lote y el resto sin lote', async () => {
    const rm = await insumo({ stock: 1, lotes: [1] })
    const prod = await platillo(rm, 0.5)

    const venta = await vender(prod, 4) // 2 kg: 1 del lote + 1 sin lote

    expect(venta.lineStatus).toBe('APPLIED')
    const movs = await prisma.rawMaterialMovement.findMany({ where: { postingLineId: venta.lineId }, orderBy: { newStock: 'desc' } })
    expect(movs.map(m => [m.batchId === null ? 'sin lote' : 'lote', num(m.quantity), num(m.previousStock), num(m.newStock)])).toEqual([
      ['lote', -1, 1, 0],
      ['sin lote', -1, 0, -1],
    ])
    const [lote] = await lotesDe(rm)
    expect(lote.status).toBe(BatchStatus.DEPLETED)
    expect(await cuadre(rm)).toEqual({ saldo: -1, sumaLotes: 0, cuadra: true })
  })

  it('el extra ADDITION también resta en negativo', async () => {
    const rm = await insumo({ stock: 0 })
    const sinInventario = await prisma.product.create({
      data: { venueId, categoryId, name: `Taco ${tag()}`, sku: `SKU-${tag()}`, price: '50.00', trackInventory: false },
    })
    const extra = await extraConInsumo(rm, 0.25)

    const venta = await vender(sinInventario.id, 2, extra.id) // 2 × 0.25 kg

    expect(venta.lineStatus).toBe('APPLIED')
    expect(await cuadre(rm)).toEqual({ saldo: -0.5, sumaLotes: 0, cuadra: true })
  })

  // ── entradas: cada puerta paga primero la deuda ──────────────────────────

  it('ajuste manual: entran 10 con saldo −2 → el lote queda en 8, saldo 8, y la venta siguiente toma de ESE lote', async () => {
    const rm = await insumo({ stock: 0 })
    const prod = await platillo(rm, 0.5)
    await vender(prod, 4) // −2

    await adjustStock(venueId, rm, { quantity: 10, type: RawMaterialMovementType.PURCHASE, reason: 'Compra en el súper' } as any)

    const [lote] = await lotesDe(rm)
    expect(num(lote.initialQuantity)).toBe(10)
    expect(num(lote.remainingQuantity)).toBe(8)
    expect(lote.status).toBe(BatchStatus.ACTIVE)
    expect(await cuadre(rm)).toEqual({ saldo: 8, sumaLotes: 8, cuadra: true })
    // La entrada no deja un movimiento extra por la deuda: ya se registró en la venta.
    const entrada = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: rm, type: RawMaterialMovementType.PURCHASE } })
    expect(entrada.map(m => [num(m.quantity), num(m.previousStock), num(m.newStock), m.batchId])).toEqual([[10, -2, 8, lote.id]])

    const siguiente = await vender(prod, 2) // 1 kg
    const movs = await prisma.rawMaterialMovement.findMany({ where: { postingLineId: siguiente.lineId } })
    expect(movs.map(m => [m.batchId, num(m.quantity)])).toEqual([[lote.id, -1]])
    expect(await cuadre(rm)).toEqual({ saldo: 7, sumaLotes: 7, cuadra: true })
  })

  it('ajuste manual: entra 1 con saldo −2 → el lote nace en 0 (DEPLETED) y el saldo queda en −1; un ajuste de −1 sigue rechazado', async () => {
    const rm = await insumo({ stock: 0 })
    await deductStockFIFO(venueId, rm, 2, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })

    await adjustStock(venueId, rm, { quantity: 1, type: RawMaterialMovementType.PURCHASE } as any)

    const [lote] = await lotesDe(rm)
    expect(num(lote.initialQuantity)).toBe(1)
    expect(num(lote.remainingQuantity)).toBe(0)
    expect(lote.status).toBe(BatchStatus.DEPLETED)
    expect(lote.depletedAt).not.toBeNull()
    expect(await cuadre(rm)).toEqual({ saldo: -1, sumaLotes: 0, cuadra: true })

    // El ajuste manual (y la merma, y el conteo) NO crean negativos: sólo la venta.
    await expect(adjustStock(venueId, rm, { quantity: -1, type: RawMaterialMovementType.ADJUSTMENT } as any)).rejects.toThrow(/No alcanza/)
    await expect(deductStockFIFO(venueId, rm, 1, RawMaterialMovementType.SPOILAGE, { reason: 'merma' })).rejects.toThrow(
      /No active batches/,
    )
    expect((await cuadre(rm)).saldo).toBe(-1)
  })

  it('re-recepción de un renglón de orden de compra con saldo −2: el lote nuevo paga la deuda', async () => {
    const rm = await insumo({ stock: 0 })
    await deductStockFIFO(venueId, rm, 2, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })
    const supplier = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${tag()}` } })
    const po = await prisma.purchaseOrder.create({
      data: {
        venueId,
        supplierId: supplier.id,
        orderNumber: `PO-D14-${tag()}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: N(60),
        total: N(60),
        items: {
          create: { rawMaterialId: rm, quantityOrdered: N(10), quantityReceived: N(0), unit: Unit.KILOGRAM, unitPrice: N(6), total: N(60) },
        },
      },
      include: { items: true },
    })

    await updatePurchaseOrderItemStatus(venueId, po.id, po.items[0].id, {
      receiveStatus: PurchaseOrderItemStatus.RECEIVED,
      quantityReceived: 10,
    })

    const [lote] = await lotesDe(rm)
    expect(num(lote.initialQuantity)).toBe(10)
    expect(num(lote.remainingQuantity)).toBe(8)
    expect(await cuadre(rm)).toEqual({ saldo: 8, sumaLotes: 8, cuadra: true })
    const compra = await prisma.rawMaterialMovement.findFirstOrThrow({
      where: { rawMaterialId: rm, type: RawMaterialMovementType.PURCHASE },
    })
    expect([num(compra.previousStock), num(compra.newStock)]).toEqual([-2, 8])
  })

  it('traslado entre sucursales al destino en −2: la recepción paga la deuda, al crear el lote y al incrementarlo', async () => {
    const origen = await insumo({ stock: 5, lotes: [5], venue: otroVenueId })
    const destino = await insumo({ stock: 0 })
    await deductStockFIFO(venueId, destino, 2, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })

    const t = await createInterVenueTransfer(
      venueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId: otroVenueId,
        destinationVenueId: venueId,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: 5 }],
      },
      'staff-d14',
    )
    await approveInterVenueTransfer(otroVenueId, t.id, 'staff-d14')
    const itemId = t.items[0].id
    await dispatchInterVenueTransfer(
      otroVenueId,
      t.id,
      { idempotencyKey: `d14-salida-${tag()}`, items: [{ itemId, quantity: 5 }] },
      'staff-d14',
    )

    // 1ª recepción: 1 kg → crea el lote del destino y paga 1 de los 2 de deuda.
    await receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: `d14-r1-${tag()}`, items: [{ itemId, quantity: 1 }] }, 'staff-d14')
    let lotes = await lotesDe(destino)
    expect(lotes.map(l => [num(l.initialQuantity), num(l.remainingQuantity), l.status])).toEqual([[1, 0, BatchStatus.DEPLETED]])
    expect(await cuadre(destino)).toEqual({ saldo: -1, sumaLotes: 0, cuadra: true })

    // 2ª recepción: 4 kg → incrementa ESE lote; paga el último kg de deuda y quedan 3.
    await receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: `d14-r2-${tag()}`, items: [{ itemId, quantity: 4 }] }, 'staff-d14')
    lotes = await lotesDe(destino)
    expect(lotes.map(l => [num(l.initialQuantity), num(l.remainingQuantity), l.status])).toEqual([[5, 3, BatchStatus.ACTIVE]])
    expect(await cuadre(destino)).toEqual({ saldo: 3, sumaLotes: 3, cuadra: true })
    // Codex r1 #9: el costo promedio sale de lo que QUEDÓ disponible (3 kg a $4), no de la deuda valuada a $10 (daba $5.33, o
    // un promedio negativo si la deuda era mayor que lo recibido).
    const destinoFinal = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino } })
    expect(num(destinoFinal.avgCostPerUnit)).toBe(4)
  })

  it('Codex r1 #9: saldo −2 a $10 y entran 3 a $4 por traslado → promedio $4, nunca negativo', async () => {
    const origen = await insumo({ stock: 3, lotes: [3], venue: otroVenueId })
    const destino = await insumo({ stock: 0 })
    await deductStockFIFO(venueId, destino, 2, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })
    const t = await createInterVenueTransfer(
      venueId,
      {
        mode: InterVenueTransferMode.PULL,
        sourceVenueId: otroVenueId,
        destinationVenueId: venueId,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity: 3 }],
      },
      'staff-d14',
    )
    await approveInterVenueTransfer(otroVenueId, t.id, 'staff-d14')
    const itemId = t.items[0].id
    await dispatchInterVenueTransfer(
      otroVenueId,
      t.id,
      { idempotencyKey: `d14-s2-${tag()}`, items: [{ itemId, quantity: 3 }] },
      'staff-d14',
    )

    await receiveInterVenueTransfer(venueId, t.id, { idempotencyKey: `d14-r3-${tag()}`, items: [{ itemId, quantity: 3 }] }, 'staff-d14')

    expect(await cuadre(destino)).toEqual({ saldo: 1, sumaLotes: 1, cuadra: true })
    expect(num((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: destino } })).avgCostPerUnit)).toBe(4)
  })

  it('un lote liberado de cuarentena con el saldo en negativo paga primero la deuda', async () => {
    const rm = await insumo({ stock: 5, lotes: [5] })
    const [lote] = await lotesDe(rm)
    await quarantineBatch(venueId, lote.id, 'Revisión de calidad')
    expect(await cuadre(rm)).toEqual({ saldo: 0, sumaLotes: 0, cuadra: true })
    await deductStockFIFO(venueId, rm, 2, RawMaterialMovementType.USAGE, { reason: 'venta', faltanteEnNegativo: true })

    await releaseBatchFromQuarantine(venueId, lote.id, 'Pasó la revisión')

    const [liberado] = await lotesDe(rm)
    expect(liberado.status).toBe(BatchStatus.ACTIVE)
    expect(num(liberado.remainingQuantity)).toBe(3)
    expect(await cuadre(rm)).toEqual({ saldo: 3, sumaLotes: 3, cuadra: true })
  })

  // ── venta y entrada al mismo tiempo ──────────────────────────────────────

  it('Codex D14 r2 #1: una venta sin lote y la liberación del lote al mismo tiempo: la venta no se borra', async () => {
    const rm = await insumo({ stock: 5, lotes: [5] })
    const [lote] = await lotesDe(rm)
    await quarantineBatch(venueId, lote.id, 'Revisión de calidad')
    const prod = await platillo(rm, 1)

    const [venta, liberacion] = await Promise.allSettled([
      vender(prod, 2),
      releaseBatchFromQuarantine(venueId, lote.id, 'Pasó la revisión'),
    ])

    expect(venta.status).toBe('fulfilled')
    expect(liberacion.status).toBe('fulfilled')
    // Pase lo que pase primero: 5 liberados − 2 vendidos = 3, y el lote dice lo mismo.
    expect(await cuadre(rm)).toEqual({ saldo: 3, sumaLotes: 3, cuadra: true })
  })

  it('dos liberaciones del mismo lote a la vez: una gana, la otra se rechaza y no suma dos veces', async () => {
    const rm = await insumo({ stock: 5, lotes: [5] })
    const [lote] = await lotesDe(rm)
    await quarantineBatch(venueId, lote.id, 'Revisión de calidad')

    const resultados = await Promise.allSettled([
      releaseBatchFromQuarantine(venueId, lote.id, 'Liberó la cocina'),
      releaseBatchFromQuarantine(venueId, lote.id, 'Liberó el gerente'),
    ])

    expect(resultados.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    // Si se cruzan, la segunda espera el candado y contesta 409; si arranca cuando la primera ya terminó, la revisión de
    // antes del candado contesta 400 («no está retenido»). Depende de cómo agende Postgres las dos: las dos respuestas dicen
    // «no se liberó dos veces», que es lo que importa (D50, hz:77bc0e80:D50: falló 1 de 12,940 en el CI del PR #894).
    expect([400, 409]).toContain((resultados.find(r => r.status === 'rejected') as PromiseRejectedResult).reason.statusCode)
    expect(await cuadre(rm)).toEqual({ saldo: 5, sumaLotes: 5, cuadra: true })
  })

  it('una venta corta y una entrada del mismo insumo al mismo tiempo: las dos pasan, sin trabarse, y lotes y saldo cuadran', async () => {
    const rm = await insumo({ stock: 1, lotes: [1] })
    const prod = await platillo(rm, 0.5)

    const [venta, entrada] = await Promise.allSettled([
      vender(prod, 6), // 3 kg con 1 en el lote
      adjustStock(venueId, rm, { quantity: 10, type: RawMaterialMovementType.PURCHASE, reason: 'Llegó la compra' } as any),
    ])

    expect(venta.status).toBe('fulfilled')
    expect(entrada.status).toBe('fulfilled')
    expect((venta as PromiseFulfilledResult<any>).value.lineStatus).toBe('APPLIED')
    // Pase lo que pase primero, 1 + 10 − 3 = 8 y los lotes dicen lo mismo.
    expect(await cuadre(rm)).toEqual({ saldo: 8, sumaLotes: 8, cuadra: true })
  })

  // ── cancelar la venta que dejó el negativo ───────────────────────────────

  it('cancelar la venta ANTES de que entre insumo deja todo en 0, sin lotes fantasma', async () => {
    const rm = await insumo({ stock: 1, lotes: [1] })
    const prod = await platillo(rm, 0.5)
    const venta = await vender(prod, 6) // 3 kg: 1 del lote + 2 sin lote → −2
    expect(await cuadre(rm)).toEqual({ saldo: -2, sumaLotes: 0, cuadra: true })

    await reverseSalePosting({ venueId, orderId: venta.orderId, reason: 'Pedido cancelado' })

    expect(await cuadre(rm)).toEqual({ saldo: 1, sumaLotes: 1, cuadra: true })
    // Codex r1 #6: primero se cancela la parte SIN lote (la que creó la deuda) y el kilo que salió del lote vuelve a ESE lote,
    // con su costo y su caducidad; no nace un lote nuevo al costo de hoy.
    const lotes = await lotesDe(rm)
    expect(lotes.map(l => [num(l.remainingQuantity), l.status, num(l.costPerUnit)])).toEqual([[1, BatchStatus.ACTIVE, 4]])
  })

  it('cancelar la venta DESPUÉS de que entró insumo: lo que regresa vuelve a un lote y el saldo cuadra', async () => {
    const rm = await insumo({ stock: 0 })
    const prod = await platillo(rm, 0.5)
    const venta = await vender(prod, 4) // −2
    expect((await cuadre(rm)).saldo).toBe(-2)
    await adjustStock(venueId, rm, { quantity: 10, type: RawMaterialMovementType.PURCHASE } as any) // lote 8, saldo 8
    expect(await cuadre(rm)).toEqual({ saldo: 8, sumaLotes: 8, cuadra: true })

    await reverseSalePosting({ venueId, orderId: venta.orderId, reason: 'Pedido cancelado' })

    expect(await cuadre(rm)).toEqual({ saldo: 10, sumaLotes: 10, cuadra: true })
  })
})
