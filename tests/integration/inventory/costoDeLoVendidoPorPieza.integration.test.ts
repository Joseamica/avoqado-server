/**
 * El costo de lo que se vende por pieza entra al costo de ventas (hz:7dc9092c:D1).
 *
 * 🔴 POR QUÉ EXISTE: la venta de un producto por pieza (QUANTITY, sin receta) escribía su movimiento SALE sin `unitCost`, y
 * el costo de ventas de Contabilidad suma |cantidad| × unitCost de esos movimientos: todo lo vendido por pieza sumaba $0 y
 * la utilidad bruta y el ISR estimado salían de más.
 *
 * La regla: el movimiento guarda el costo VIGENTE del producto al descontar (`Product.cost`), congelado. Sin costo
 * capturado, queda vacío y suma $0, como antes.
 *
 * Contra PostgreSQL real y por la entrada de verdad (`deductInventoryForProduct`, y el vale de venta para la cancelación):
 * lo que se prueba es lo que lee `computePeriodCogsCents`, y eso no lo dice un mock.
 *
 * Fuera de este archivo, a propósito:
 * - Reintento del mismo renglón del vale ⇒ un solo movimiento: `postingFence.integration.test.ts`, caso (a).
 */
import { Prisma, Unit, UnitType } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { deductInventoryForProduct } from '@/services/dashboard/productInventoryIntegration.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'

const N = (v: string | number) => new Prisma.Decimal(v)
const HORA = 60 * 60 * 1000

describe('costo de lo vendido por pieza (hz:7dc9092c:D1)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  /** Cada caso en su propio negocio: el costo de ventas es por negocio y así un caso no ve las ventas de otro. */
  async function negocio() {
    const org = await prisma.organization.create({
      data: { name: `Org pieza ${tag()}`, email: `pieza${tag()}@t.mx`, phone: '5555555555' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `V pieza ${tag()}`, slug: `vp-${tag()}` } })
    venueIds.push(venue.id)
    const cat = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Cat', slug: `cp-${tag()}` } })
    return { venueId: venue.id, categoryId: cat.id }
  }

  async function porPieza(venueId: string, categoryId: string, cost: string | null, stock = 10) {
    const p = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Playera ${tag()}`,
        sku: `SKU-P-${tag()}`,
        price: '100.00',
        cost,
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
      },
    })
    await prisma.inventory.create({ data: { productId: p.id, venueId, currentStock: N(stock) } })
    return p.id
  }

  async function orden(venueId: string) {
    return (
      await prisma.order.create({
        data: { venueId, orderNumber: `P-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
      })
    ).id
  }

  const cogs = (venueId: string) => computePeriodCogsCents(venueId, new Date(Date.now() - HORA), new Date(Date.now() + HORA))
  const ventasDe = (productId: string) =>
    prisma.inventoryMovement.findMany({ where: { type: 'SALE', inventory: { productId } }, orderBy: { createdAt: 'asc' }, take: 10 })

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro `in: []`… pero no uno undefined, y vaciaría la tabla.
    if (venueIds.length === 0) return
    const enEstos = { venueId: { in: venueIds } }
    await prisma.rawMaterialMovement.deleteMany({ where: enEstos })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: enEstos } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: enEstos } })
    await prisma.inventoryPosting.deleteMany({ where: enEstos })
    await prisma.orderItem.deleteMany({ where: { order: enEstos } })
    await prisma.order.deleteMany({ where: enEstos })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: enEstos } } })
    await prisma.recipe.deleteMany({ where: { product: enEstos } })
    await prisma.lowStockAlert.deleteMany({ where: enEstos })
    await prisma.stockBatch.deleteMany({ where: enEstos })
    await prisma.rawMaterial.deleteMany({ where: enEstos })
    await prisma.inventory.deleteMany({ where: enEstos })
    await prisma.product.deleteMany({ where: enEstos })
    await prisma.menuCategory.deleteMany({ where: enEstos })
    await prisma.activityLog.deleteMany({ where: enEstos })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
  })

  // ── Lo nuevo ──────────────────────────────────────────────────────────────

  it('🔴 vender 3 piezas de $40: el movimiento guarda $40 y el costo de ventas es $120', async () => {
    const { venueId, categoryId } = await negocio()
    const productId = await porPieza(venueId, categoryId, '40.00')

    await deductInventoryForProduct(venueId, productId, 3, await orden(venueId))

    const [venta] = await ventasDe(productId)
    expect(venta.quantity.toString()).toBe('-3')
    expect(venta.unitCost?.toString()).toBe('40')
    // Antes: $0 (unitCost vacío).
    expect(await cogs(venueId)).toBe(12000)
  })

  it('un producto sin costo capturado: el movimiento queda sin costo y suma $0, sin tronar', async () => {
    const { venueId, categoryId } = await negocio()
    const productId = await porPieza(venueId, categoryId, null)

    const r: any = await deductInventoryForProduct(venueId, productId, 2, await orden(venueId))

    expect(r.remainingStock).toBe(8)
    const [venta] = await ventasDe(productId)
    expect(venta.unitCost).toBeNull()
    expect(await cogs(venueId)).toBe(0)
  })

  it('🔴 venta por el vale y luego cancelación con devolución: el costo de ventas vuelve a $0 (ni negativo ni se queda)', async () => {
    const { venueId, categoryId } = await negocio()
    const productId = await porPieza(venueId, categoryId, '40.00')
    const orderId = await orden(venueId)
    const item = await prisma.orderItem.create({
      data: { orderId, productId, quantity: 3, unitPrice: N(100), taxAmount: N(0), total: N(300) },
    })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, { venueId, orderId, items: [{ id: item.id, productId, quantity: 3, modifiers: [] }] }),
    )

    expect((await applySalePosting(posting.id))?.applied).toBe(true)
    expect(await cogs(venueId)).toBe(12000)

    expect((await reverseSalePosting({ venueId, orderId, reason: 'pedido cancelado' })).outcome).toBe('REVERSED')
    expect(await cogs(venueId)).toBe(0)
    expect((await prisma.inventory.findUniqueOrThrow({ where: { productId } })).currentStock.toString()).toBe('10')
  })

  it('🔴 el costo cambia de $40 a $55 después de una venta: la vieja conserva $40 y la nueva usa $55', async () => {
    const { venueId, categoryId } = await negocio()
    const productId = await porPieza(venueId, categoryId, '40.00')

    await deductInventoryForProduct(venueId, productId, 3, await orden(venueId))
    await prisma.product.update({ where: { id: productId }, data: { cost: '55.00' } })
    await deductInventoryForProduct(venueId, productId, 1, await orden(venueId))

    const ventas = await ventasDe(productId)
    expect(ventas.map(v => v.unitCost?.toString())).toEqual(['40', '55'])
    expect(await cogs(venueId)).toBe(3 * 4000 + 5500)
  })

  it('cantidad fraccionaria (0.350 × $200.00, venta por peso o extra): al centavo', async () => {
    const { venueId, categoryId } = await negocio()
    const productId = await porPieza(venueId, categoryId, '200.00')

    await deductInventoryForProduct(venueId, productId, 0.35, await orden(venueId))

    const [venta] = await ventasDe(productId)
    expect(venta.quantity.toString()).toBe('-0.35')
    expect(venta.unitCost?.toString()).toBe('200')
    expect(await cogs(venueId)).toBe(7000)
  })

  // Codex r1 #4: en Number, 0.5 × 2.01 × 100 = 100.4999… y el medio centavo se iba hacia abajo.
  it('🔴 medio centavo se redondea hacia arriba: 0.500 × $2.01 = $1.005 → $1.01', async () => {
    const { venueId, categoryId } = await negocio()
    const productId = await porPieza(venueId, categoryId, '2.01')

    await deductInventoryForProduct(venueId, productId, 0.5, await orden(venueId))

    expect(await cogs(venueId)).toBe(101)
  })

  // ── Regresión: lo que ya funcionaba no cambia ─────────────────────────────

  it('un producto por RECETA sigue igual: no escribe movimiento de pieza y su costo sale del insumo', async () => {
    const { venueId, categoryId } = await negocio()
    const p = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Hamburguesa ${tag()}`,
        sku: `SKU-R-${tag()}`,
        price: '100.00',
        cost: '99.00', // no se usa: el costo de una receta sale de sus lotes
        trackInventory: true,
        inventoryMethod: 'RECIPE',
      },
    })
    const mp = await prisma.rawMaterial.create({
      data: {
        venueId,
        name: `Carne ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: N(5),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N(10),
        avgCostPerUnit: N(10),
      },
    })
    await prisma.stockBatch.create({
      data: {
        rawMaterialId: mp.id,
        venueId,
        batchNumber: `B-${tag()}`,
        initialQuantity: N(5),
        remainingQuantity: N(5),
        unit: Unit.KILOGRAM,
        costPerUnit: N(10),
        receivedDate: new Date('2026-11-01'),
        status: 'ACTIVE',
      },
    })
    await prisma.recipe.create({
      data: { productId: p.id, totalCost: N(5), lines: { create: [{ rawMaterialId: mp.id, quantity: N('0.5'), unit: Unit.KILOGRAM }] } },
    })

    await deductInventoryForProduct(venueId, p.id, 1, await orden(venueId))

    expect(await prisma.inventoryMovement.count({ where: { inventory: { venueId } } })).toBe(0)
    // 0.5 kg × $10 del lote = $5, como antes.
    expect(await cogs(venueId)).toBe(500)
  })
})
