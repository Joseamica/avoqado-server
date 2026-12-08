/**
 * Lo que el PROVEEDOR suma en el PDF y el correo: subtotal + IVA + comisión = TOTAL, con lo que guarda Postgres
 * (hz:7b93121d:D3, Codex r1 #1). Antes cada columna se redondeaba por su lado y en 20 de 100 subtotales con IVA 16 % y
 * comisión 5 % el total salía un centavo distinto de la suma. Todo escritor de una orden pasa por `calcularTotalesDeOrden`:
 * el panel (crear, editar renglones, cambiar impuestos), la reorden automática y el POS.
 */
import prisma from '@/utils/prismaClient'
import { createPurchaseOrder, updatePurchaseOrder, updatePurchaseOrderFees } from '@/services/dashboard/purchaseOrder.service'
import { createPurchaseOrdersFromSuggestions } from '@/services/dashboard/autoReorder.service'
import { createPurchaseOrder as crearDesdeElPos } from '@/services/mobile/purchase-order.mobile.service'
import { Decimal } from '@prisma/client/runtime/library'

describe('Totales de la orden de compra: lo guardado suma', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []

  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `PO Suma ${sufijo}`, email: `po-suma-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `PO Suma ${sufijo}`,
        slug: `po-suma-${sufijo}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
      },
    })
    venueIds.push(venue.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}` } })
    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Insumo ${sufijo}`,
        sku: `PO-SUMA-${sufijo}`.slice(0, 60),
        category: 'OTHER',
        currentStock: new Decimal(0),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(10),
        costPerUnit: new Decimal(5),
        avgCostPerUnit: new Decimal(5),
      },
    })
    return { venueId: venue.id, supplierId: supplier.id, supplierName: supplier.name, rawMaterialId: rawMaterial.id }
  }

  /** Lo que quedó en la base, en centavos de texto, y si suma. */
  async function guardada(id: string) {
    const o = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id } })
    const partes = [o.subtotal, o.taxAmount, o.commission, o.total].map(d => d.toFixed(2))
    const suma = o.subtotal.add(o.taxAmount).add(o.commission).toFixed(2)
    return { partes, suma, total: o.total.toFixed(2) }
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

  it('🔴 el panel: crear, editar renglones y cambiar impuestos dejan subtotal + IVA + comisión = total', async () => {
    const n = await negocio()
    const orden = await createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0.05,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.rawMaterialId, quantityOrdered: 1, unit: 'KILOGRAM', unitPrice: 100.1 }],
    })
    expect((await guardada(orden.id)).partes).toEqual(['100.10', '16.02', '5.01', '121.13'])

    // Editar renglones con la comisión de la orden: antes la comisión se calculaba aparte y sin redondear.
    await updatePurchaseOrder(n.venueId, orden.id, {
      items: [{ rawMaterialId: n.rawMaterialId, quantityOrdered: 0.5, unit: 'KILOGRAM', unitPrice: 2.23 }],
    } as never)
    const editada = await guardada(orden.id)
    expect(editada.partes).toEqual(['1.12', '0.18', '0.06', '1.36'])
    expect(editada.suma).toBe(editada.total)

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.08, commissionRate: 0.035 } as never)
    const conImpuestosNuevos = await guardada(orden.id)
    expect(conImpuestosNuevos.suma).toBe(conImpuestosNuevos.total)
  })

  it('🔴 la reorden automática deja subtotal + IVA = total aunque el subtotal traiga más de dos decimales', async () => {
    const n = await negocio()
    await prisma.supplierPricing.create({
      data: {
        supplierId: n.supplierId,
        rawMaterialId: n.rawMaterialId,
        pricePerUnit: new Decimal('0.33335'),
        unit: 'KILOGRAM',
        effectiveFrom: new Date(Date.now() - 86_400_000),
      },
    })

    const creadas = await createPurchaseOrdersFromSuggestions(n.venueId, [n.rawMaterialId])

    expect(creadas.orders).toHaveLength(1)
    const g = await guardada(creadas.orders[0].id)
    expect(g.suma).toBe(g.total)
  })

  it('🔴 el POS: medio kilo a $10.01 (subtotal 5.005) deja subtotal + IVA = total (antes 5.00 + 0.80 y total 5.81)', async () => {
    const n = await negocio()

    const orden = await crearDesdeElPos({
      venueId: n.venueId,
      staffId: 'staff-de-prueba',
      supplierName: n.supplierName,
      items: [{ rawMaterialId: n.rawMaterialId, quantity: 0.5, unit: 'KILOGRAM', unitPrice: 1001 }],
    } as never)

    const g = await guardada((orden as { id: string }).id)
    expect(g.partes).toEqual(['5.01', '0.80', '0.00', '5.81'])
    expect(g.suma).toBe(g.total)
  })
})
