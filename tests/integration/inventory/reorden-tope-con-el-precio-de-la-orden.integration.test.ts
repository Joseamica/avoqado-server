import prisma from '@/utils/prismaClient'
import {
  createPurchaseOrdersFromSuggestions,
  getReorderSuggestions,
  runAutoReorderForVenue,
} from '@/services/dashboard/autoReorder.service'
import { Decimal } from '@prisma/client/runtime/library'

// D42 (hz:77bc0e80:D42): el reorden automático elegía al proveedor y aprobaba el «Tope de gasto diario» con el precio YA rebajado por
// volumen y sin IVA, pero escribía la orden con el precio de lista más IVA. Con lista $100, 50 % por volumen y tope entre los dos
// importes, salía al proveedor una orden que pasaba el tope. Ahora la orden lleva el precio que da el proveedor por esa cantidad y el
// tope compara el total con IVA, el mismo que dice la orden.
describe('D42 · el reorden usa el mismo precio para el tope y para la orden', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []

  async function negocioConDescuentoPorVolumen() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D42 ${sufijo}`, email: `d42-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D42 ${sufijo}`, slug: `d42-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor D42 ${sufijo}` } })
    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Insumo D42 ${sufijo}`,
        sku: `D42-${sufijo}`.slice(0, 60),
        category: 'OTHER',
        currentStock: new Decimal(0),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(10),
        costPerUnit: new Decimal(100),
        avgCostPerUnit: new Decimal(100),
      },
    })
    await prisma.supplierPricing.create({
      data: {
        supplierId: supplier.id,
        rawMaterialId: rawMaterial.id,
        pricePerUnit: new Decimal(100),
        unit: 'KILOGRAM',
        minimumQuantity: new Decimal(1),
        bulkDiscount: new Decimal('0.5'),
        effectiveFrom: new Date(Date.now() - 86_400_000),
      },
    })
    const { suggestions } = await getReorderSuggestions(venue.id)
    const cantidad = suggestions.find(s => s.rawMaterial.id === rawMaterial.id)!.suggestion.suggestedQuantity
    return { venueId: venue.id, rawMaterialId: rawMaterial.id, cantidad }
  }

  const reordenPremium = {
    venueHasFeatureAccess: async () => true,
    getVenueBaseTier: async () => 'PREMIUM' as any,
    hasCapabilityGrant: async () => false,
    sendPurchaseOrderEmailAsync: async () => true,
  }

  afterEach(async () => {
    if (venueIds.length > 0) {
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplierPricing.deleteMany({ where: { supplier: { venueId: { in: venueIds } } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    venueIds.length = 0
    orgIds.length = 0
  })

  afterAll(async () => {
    await prisma.$disconnect()
  })

  it('🔴 la orden lleva el precio con el descuento por volumen que se usó para elegir al proveedor', async () => {
    const n = await negocioConDescuentoPorVolumen()
    expect(n.cantidad).toBeGreaterThan(0)

    const creadas = await createPurchaseOrdersFromSuggestions(n.venueId, [n.rawMaterialId])

    const renglon = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: creadas.orders[0].id } })
    expect(renglon.unitPrice.toString()).toBe('50')
    expect(renglon.total.toString()).toBe(new Decimal(n.cantidad).mul(50).toString())
    const orden = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: creadas.orders[0].id } })
    expect(orden.total.toString()).toBe(new Decimal(n.cantidad).mul(50).mul('1.16').toDecimalPlaces(2).toString())
  })

  it('🔴 el tope compara el total con IVA: una orden que lo pasaría no sale', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const subtotal = new Decimal(n.cantidad).mul(50)
    // Entre el subtotal rebajado (lo que antes comparaba) y el total con IVA (lo que dice la orden).
    const tope = subtotal.mul('1.08').toNumber()

    const res = await runAutoReorderForVenue(n.venueId, { enabled: true, dailyCapMxn: tope, minUrgency: 'LOW' }, reordenPremium)

    expect(res.skippedCap).toBe(1)
    expect(res.ordersCreated).toBe(0)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('con un tope que alcanza el total con IVA, la orden sale y no lo pasa', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const tope = new Decimal(n.cantidad).mul(50).mul('1.16').toNumber()

    const res = await runAutoReorderForVenue(n.venueId, { enabled: true, dailyCapMxn: tope, minUrgency: 'LOW' }, reordenPremium)

    expect(res.ordersCreated).toBe(1)
    const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId } })
    expect(orden.total.toNumber()).toBeLessThanOrEqual(tope)
  })
})
