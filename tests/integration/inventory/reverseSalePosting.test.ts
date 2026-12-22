/**
 * Devolver el stock de una venta que se canceló.
 *
 * 🔴 POR QUÉ EXISTE: hasta el 2026-08-20, NINGÚN camino de la plataforma devolvía
 * inventario — ni las cancelaciones de delivery ni los reembolsos. Un pedido de Uber
 * cancelado dejaba el stock descontado para siempre: la comida nunca se hizo, pero el
 * sistema decía que los ingredientes se habían gastado. El faltante aparecía semanas después
 * en un conteo físico, sin forma de rastrear de dónde salió.
 *
 * Contra PostgreSQL real, no mockeado: el punto entero es que los LOTES PEPS vuelvan a su
 * cantidad correcta, y eso no se prueba con un mock.
 */
import { BatchStatus, MovementType, Prisma, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'

import { venueStartOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'

const N = (v: string | number) => new Prisma.Decimal(v)

describe('reverseSalePosting — devolver el stock de una venta cancelada', () => {
  let venueId: string, orgId: string, orderId: string, postingId: string
  let inventoryId: string, rawMaterialId: string, batchViejoId: string, batchNuevoId: string

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org rev ${Date.now()}`, email: `r${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V rev ${Date.now()}`, slug: `vr-${Date.now()}` } })
    venueId = v.id

    const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `cr-${Date.now()}` } })
    const producto = await prisma.product.create({
      data: { venueId, categoryId: cat.id, name: 'Hamburguesa', sku: `SKU-R-${Date.now()}`, price: '100.00' },
    })
    const inv = await prisma.inventory.create({ data: { productId: producto.id, venueId, currentStock: N(7) } })
    inventoryId = inv.id

    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: 'Carne',
        sku: `MP-${Date.now()}`,
        currentStock: N(4),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(55),
        avgCostPerUnit: N(55),
      },
    })
    rawMaterialId = mp.id

    // Dos lotes: la venta tomó de los DOS (el viejo se agotó y siguió en el nuevo), que es
    // el caso que de verdad rompe una reversa ingenua.
    const b1 = await prisma.stockBatch.create({
      data: {
        rawMaterialId,
        venueId,
        batchNumber: `B1-${Date.now()}`,
        initialQuantity: N(2),
        remainingQuantity: N(0),
        unit: Unit.KILOGRAM,
        costPerUnit: N(50),
        receivedDate: new Date('2026-08-01'),
        status: BatchStatus.DEPLETED,
        depletedAt: new Date(),
      },
    })
    const b2 = await prisma.stockBatch.create({
      data: {
        rawMaterialId,
        venueId,
        batchNumber: `B2-${Date.now()}`,
        initialQuantity: N(5),
        remainingQuantity: N(4),
        unit: Unit.KILOGRAM,
        costPerUnit: N(60),
        receivedDate: new Date('2026-08-10'),
        status: BatchStatus.ACTIVE,
      },
    })
    batchViejoId = b1.id
    batchNuevoId = b2.id

    const order = await prisma.order.create({
      data: { venueId, orderNumber: `R-${Date.now()}`, total: N(100), subtotal: N(100), taxAmount: N(0), tipAmount: N(0) },
    })
    orderId = order.id

    const posting = await prisma.inventoryPosting.create({
      data: { venueId, sourceKind: 'ORDER', sourceId: orderId, effectKind: 'SALE', orderId, status: 'APPLIED', appliedAt: new Date() },
    })
    postingId = posting.id
    const linea = await prisma.inventoryPostingLine.create({
      data: {
        postingId,
        effectKey: 'l1',
        productId: producto.id,
        expectedQuantityBase: N(3),
        appliedQuantityBase: N(3),
        status: 'APPLIED',
      },
    })

    // Los movimientos que la venta DEJÓ: 3 piezas del producto y 3 kg de carne repartidos
    // entre dos lotes (2 del viejo + 1 del nuevo). Es exactamente lo que la reversa lee.
    await prisma.inventoryMovement.create({
      data: {
        inventoryId,
        type: MovementType.SALE,
        quantity: N(-3),
        previousStock: N(10),
        newStock: N(7),
        postingLineId: linea.id,
        reference: orderId,
      },
    })
    await prisma.rawMaterialMovement.createMany({
      data: [
        {
          rawMaterialId,
          venueId,
          batchId: batchViejoId,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-2),
          unit: Unit.KILOGRAM,
          previousStock: N(7),
          newStock: N(5),
          postingLineId: linea.id,
          reference: orderId,
        },
        {
          rawMaterialId,
          venueId,
          batchId: batchNuevoId,
          type: RawMaterialMovementType.USAGE,
          quantity: N(-1),
          unit: Unit.KILOGRAM,
          previousStock: N(5),
          newStock: N(4),
          postingLineId: linea.id,
          reference: orderId,
        },
      ],
    })
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.inventory.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('🔴 devuelve el stock del producto Y de la materia prima', async () => {
    const r = await reverseSalePosting({ venueId, orderId, reason: 'pedido cancelado por Uber' })

    expect(r.outcome).toBe('REVERSED')
    expect((await prisma.inventory.findUniqueOrThrow({ where: { id: inventoryId } })).currentStock.toString()).toBe('10') // 7 + 3
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()).toBe('7') // 4 + 3
  })

  it('🔴 cada LOTE recupera exactamente lo suyo — no todo al primero', async () => {
    // Es el caso que rompe una reversa ingenua: si devuelves los 3 kg al lote activo, el
    // costeo PEPS queda mal para siempre (el lote viejo costaba $50 y el nuevo $60), y el
    // reporte de margen miente sin que nada falle.
    const viejo = await prisma.stockBatch.findUniqueOrThrow({ where: { id: batchViejoId } })
    const nuevo = await prisma.stockBatch.findUniqueOrThrow({ where: { id: batchNuevoId } })

    expect(viejo.remainingQuantity.toString()).toBe('2') // 0 + 2
    expect(nuevo.remainingQuantity.toString()).toBe('5') // 4 + 1
    expect(viejo.status).toBe(BatchStatus.ACTIVE) // dejó de estar agotado
    expect(viejo.depletedAt).toBeNull()
  })

  it('deja rastro: un movimiento POSITIVO por cada deducción, con su motivo', async () => {
    const devoluciones = await prisma.rawMaterialMovement.findMany({
      where: { venueId, type: RawMaterialMovementType.ADJUSTMENT },
    })
    expect(devoluciones).toHaveLength(2)
    expect(devoluciones.every(m => m.quantity.greaterThan(0))).toBe(true)
    expect(devoluciones.every(m => (m.reason ?? '').includes('cancel'))).toBe(true)
  })

  it('🔴 IDEMPOTENTE: revertir dos veces NO devuelve el stock dos veces', async () => {
    // Sin esto, un reintento del webhook infla el inventario — que es el mismo daño que el
    // problema original, en la dirección contraria y más difícil de notar.
    const r = await reverseSalePosting({ venueId, orderId, reason: 'reintento' })

    expect(r.outcome).toBe('ALREADY_REVERSED')
    expect((await prisma.inventory.findUniqueOrThrow({ where: { id: inventoryId } })).currentStock.toString()).toBe('10')
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()).toBe('7')
  })

  it('una orden sin venta aplicada no es un error: no hay nada que devolver', async () => {
    const otra = await prisma.order.create({
      data: { venueId, orderNumber: `R2-${Date.now()}`, total: N(0), subtotal: N(0), taxAmount: N(0), tipAmount: N(0) },
    })
    const r = await reverseSalePosting({ venueId, orderId: otra.id, reason: 'x' })
    expect(r.outcome).toBe('NOTHING_TO_REVERSE')
  })
})

/**
 * hz:a66e7173:D2 — cancelar una venta NO regresa a la venta un lote RETENIDO o CADUCADO.
 *
 * Caso: se venden 2 de un lote de 10, el encargado retiene las 8 que quedan y luego se cancela la
 * venta. Antes, la reversa ponía el lote ACTIVE con 10: lo retenido volvía a venderse, y el
 * disponible (+2) dejaba de cuadrar con los lotes (+10).
 *
 * INVARIANTE: `currentStock === Σ remainingQuantity de lotes ACTIVE` (fifoBatch.service.ts).
 */
describe('reverseSalePosting — lote retenido o caducado (hz:a66e7173:D2)', () => {
  let venueId: string, orgId: string, rawMaterialId: string
  const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  let n = 0

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org d2 ${sufijo}`, email: `d2-${sufijo}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V d2 ${sufijo}`, slug: `vd2-${sufijo}` } })
    venueId = v.id
  })

  afterAll(async () => {
    if (!orgId || !venueId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  /**
   * Un insumo con UN lote de 10 kg, del que una venta tomó 2; luego el lote pasa a `estado`
   * con las 8 que le quedan (el disponible ya no las cuenta: 0).
   */
  async function ventaSobreLote(estado: BatchStatus) {
    n++
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Leche ${n}`,
        sku: `MP-D2-${sufijo}-${n}`,
        currentStock: N(0),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(20),
        avgCostPerUnit: N(20),
      },
    })
    rawMaterialId = mp.id
    const lote = await prisma.stockBatch.create({
      data: {
        rawMaterialId,
        venueId,
        batchNumber: `L-D2-${sufijo}-${n}`,
        initialQuantity: N(10),
        remainingQuantity: N(8),
        unit: Unit.KILOGRAM,
        costPerUnit: N(20),
        receivedDate: new Date('2026-11-01'),
        expirationDate: estado === BatchStatus.EXPIRED ? new Date('2026-11-20') : null,
        status: estado,
      },
    })
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `D2-${sufijo}-${n}`, total: N(50), subtotal: N(50), taxAmount: N(0), tipAmount: N(0) },
    })
    const posting = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'ORDER',
        sourceId: order.id,
        effectKind: 'SALE',
        orderId: order.id,
        status: 'APPLIED',
        appliedAt: new Date(),
      },
    })
    const linea = await prisma.inventoryPostingLine.create({
      data: { postingId: posting.id, effectKey: 'l1', expectedQuantityBase: N(2), appliedQuantityBase: N(2), status: 'APPLIED' },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId: lote.id,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-2),
        unit: Unit.KILOGRAM,
        previousStock: N(10),
        newStock: N(8),
        postingLineId: linea.id,
        reference: order.id,
      },
    })
    return { orderId: order.id, loteId: lote.id }
  }

  async function sumaDeLotesActivos() {
    const activos = await prisma.stockBatch.findMany({ where: { rawMaterialId, status: BatchStatus.ACTIVE }, take: 50 })
    return activos.reduce((s, b) => s.add(b.remainingQuantity), N(0)).toString()
  }

  it.each([
    [BatchStatus.QUARANTINED, 'retenido'],
    [BatchStatus.EXPIRED, 'caducado'],
  ])('🔴 lote %s: lo devuelto vuelve al lote, el lote NO revive y el disponible no sube', async (estado, palabra) => {
    const { orderId, loteId } = await ventaSobreLote(estado)

    const r = await reverseSalePosting({ venueId, orderId, reason: 'venta cancelada' })
    expect(r.outcome).toBe('REVERSED')

    const lote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: loteId } })
    expect(lote.status).toBe(estado) // sigue fuera de la venta
    expect(lote.remainingQuantity.toString()).toBe('10') // 8 + 2: las piezas regresan a SU lote

    const mp = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })
    expect(mp.currentStock.toString()).toBe('0') // nada de ese lote se puede vender
    expect(await sumaDeLotesActivos()).toBe('0') // el invariante se sostiene

    // Kardex: UN renglón con cantidad 0 (el disponible no se movió) que dice qué regresó y a dónde. Sin merma ni
    // consumo falsos en los reportes (Codex r2 de D2).
    const movs = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId, reference: orderId }, take: 10 })
    const nuevos = movs.filter(m => m.postingLineId === null)
    expect(nuevos).toHaveLength(1)
    expect(nuevos[0].type).toBe(RawMaterialMovementType.ADJUSTMENT)
    expect(nuevos[0].quantity.toString()).toBe('0')
    expect(nuevos[0].previousStock.toString()).toBe(nuevos[0].newStock.toString())
    expect(nuevos[0].costImpact).toBeNull()
    expect(nuevos[0].reason).toContain(palabra)
    expect(nuevos[0].reason).toContain('regresan 2 al lote')
    expect(await prisma.rawMaterialMovement.count({ where: { rawMaterialId, type: RawMaterialMovementType.SPOILAGE } })).toBe(0)
  })

  it('al liberar el lote retenido, regresa al disponible COMPLETO (lo devuelto incluido)', async () => {
    const { releaseBatchFromQuarantine } = await import('@/services/dashboard/fifoBatch.service')
    const { orderId, loteId } = await ventaSobreLote(BatchStatus.QUARANTINED)
    await reverseSalePosting({ venueId, orderId, reason: 'venta cancelada' })

    await releaseBatchFromQuarantine(venueId, loteId, 'calidad revisada')

    expect((await prisma.stockBatch.findUniqueOrThrow({ where: { id: loteId } })).status).toBe(BatchStatus.ACTIVE)
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()).toBe('10')
    expect(await sumaDeLotesActivos()).toBe('10')
  })

  it('🔴 lote AGOTADO con la fecha vencida: lo devuelto queda CADUCADO y no vuelve a la venta', async () => {
    const { orderId, loteId } = await ventaSobreLote(BatchStatus.DEPLETED)
    await prisma.stockBatch.update({
      where: { id: loteId },
      data: { remainingQuantity: N(0), depletedAt: new Date(), expirationDate: new Date('2026-11-20') },
    })

    await reverseSalePosting({ venueId, orderId, reason: 'venta cancelada' })

    const lote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: loteId } })
    expect(lote.status).toBe(BatchStatus.EXPIRED)
    expect(lote.remainingQuantity.toString()).toBe('2')
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()).toBe('0')
    expect(await sumaDeLotesActivos()).toBe('0')
  })

  it.each([
    ['sin fecha', null],
    ['que caduca HOY, aunque ya pasó su hora (hz:nube0000:na8087e3)', venueStartOfDay()],
  ])('regresión: un lote AGOTADO %s sí vuelve a ACTIVE y suma al disponible', async (_caso, expirationDate) => {
    const { orderId, loteId } = await ventaSobreLote(BatchStatus.DEPLETED)
    await prisma.stockBatch.update({ where: { id: loteId }, data: { remainingQuantity: N(0), depletedAt: new Date(), expirationDate } })

    await reverseSalePosting({ venueId, orderId, reason: 'venta cancelada' })

    const lote = await prisma.stockBatch.findUniqueOrThrow({ where: { id: loteId } })
    expect(lote.status).toBe(BatchStatus.ACTIVE)
    expect(lote.depletedAt).toBeNull()
    expect(lote.remainingQuantity.toString()).toBe('2')
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rawMaterialId } })).currentStock.toString()).toBe('2')
  })
})
