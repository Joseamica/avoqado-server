import prisma from '@/utils/prismaClient'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

/**
 * hz:7b93121d:D2: el asistente del panel mandaba siempre KILOGRAM, así que una orden de un insumo en LITROS sin caja quedó
 * imposible de recibir («La unidad KILOGRAM de la orden es incompatible con la unidad LITER del insumo…»). El panel ya manda la
 * unidad del artículo y el SERVIDOR no corrige unidades (decisión A del founder, 8-dic). Para lo que ya quedó guardado, aquí se
 * prueban contra una base real la consulta de conteo y la corrección propuesta: sólo renglones de INSUMO en KILOGRAM o PIECE
 * (lo que ponían solos el panel y el POS), sin nada recibido. Los de producto se revisan a mano: si el producto cambió de unidad
 * después de la orden, corregirlos cambiaría lo pedido.
 */

/** Renglones sin presentación, no recibidos del todo, con unidad que no se puede recibir (la del reporte, acotada a un negocio). */
const RENGLONES_MALOS = `
  WITH tipo(unit, t) AS (VALUES
    ('GRAM','W'),('KILOGRAM','W'),('MILLIGRAM','W'),('POUND','W'),('OUNCE','W'),('TON','W'),
    ('MILLILITER','V'),('LITER','V'),('GALLON','V'),('QUART','V'),('PINT','V'),('CUP','V'),('FLUID_OUNCE','V'),('TABLESPOON','V'),('TEASPOON','V'),
    ('UNIT','C'),('PIECE','C'),('DOZEN','C'),('CASE','C'),('BOX','C'),('BAG','C'),('BOTTLE','C'),('CAN','C'),('JAR','C'),
    ('METER','L'),('CENTIMETER','L'),('MILLIMETER','L'),('INCH','L'),('FOOT','L'),
    ('CELSIUS','T'),('FAHRENHEIT','T'),('MINUTE','H'),('HOUR','H'),('DAY','H')
  ),
  malos AS (
    SELECT po."venueId", po.id AS po_id, poi.id AS item_id
    FROM "PurchaseOrderItem" poi
    JOIN "PurchaseOrder" po ON po.id = poi."purchaseOrderId"
    LEFT JOIN "RawMaterial" rm ON rm.id = poi."rawMaterialId"
    LEFT JOIN "Product" p ON p.id = poi."productId"
    LEFT JOIN tipo ti ON ti.unit = poi.unit::text
    LEFT JOIN tipo ta ON ta.unit = rm.unit::text
    WHERE poi."presentationName" IS NULL
      AND po.status NOT IN ('RECEIVED', 'CANCELLED', 'REJECTED')
      AND poi."quantityReceived" < poi."quantityOrdered"
      AND ((rm.id IS NOT NULL AND ti.t IS DISTINCT FROM ta.t) OR (p.id IS NOT NULL AND p.unit IS NOT NULL AND poi.unit <> p.unit))
      AND po."venueId" = $1
  )`

describe('Unidad del renglón de compra (hz:7b93121d:D2)', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []

  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `PO Unidad ${sufijo}`, email: `po-unidad-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `PO Unidad ${sufijo}`,
        slug: `po-unidad-${sufijo}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
      },
    })
    venueIds.push(venue.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}` } })
    const mayonesa = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Mayonesa ${sufijo}`,
        sku: `PO-UNI-${sufijo}`.slice(0, 60),
        category: 'OTHER',
        currentStock: new Decimal(0),
        unit: 'LITER',
        unitType: 'VOLUME',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(0),
        costPerUnit: new Decimal(50),
        avgCostPerUnit: new Decimal(50),
      },
    })
    return { venueId: venue.id, supplierId: supplier.id, mayonesaId: mayonesa.id }
  }

  const recibir = (venueId: string, purchaseOrderId: string, itemId: string) =>
    updatePurchaseOrderItemStatus(venueId, purchaseOrderId, itemId, {
      receiveStatus: PurchaseOrderItemStatus.RECEIVED,
      quantityReceived: 2,
    })

  afterEach(async () => {
    if (venueIds.length > 0) {
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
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

  it('lo ya guardado mal: la consulta de conteo lo encuentra y la corrección propuesta lo deja recibir', async () => {
    const n = await negocio()
    // Una orden que el asistente del panel guardó antes de su arreglo (PR #532 del DASHBOARD): KILOGRAM en un insumo en litros.
    const vieja = await prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: `PO-VIEJA-${Date.now()}`,
        status: PurchaseOrderStatus.DRAFT,
        orderDate: new Date(),
        subtotal: new Decimal(100),
        total: new Decimal(100),
        items: {
          create: {
            rawMaterialId: n.mayonesaId,
            quantityOrdered: new Decimal(2),
            unit: 'KILOGRAM',
            unitPrice: new Decimal(50),
            total: new Decimal(100),
          },
        },
      },
      include: { items: true },
    })
    await expect(recibir(n.venueId, vieja.id, vieja.items[0].id)).rejects.toMatchObject({ statusCode: 400 })

    const conteo = await prisma.$queryRawUnsafe<Array<{ renglones: bigint }>>(
      `${RENGLONES_MALOS} SELECT COUNT(*) AS renglones FROM malos`,
      n.venueId,
    )
    expect(Number(conteo[0].renglones)).toBe(1)

    // La corrección propuesta: la unidad del insumo, sólo en renglones de insumo en KILOGRAM o PIECE sin nada recibido.
    const corregidos = await prisma.$executeRawUnsafe(
      `${RENGLONES_MALOS}
       UPDATE "PurchaseOrderItem" poi
       SET unit = (SELECT unit FROM "RawMaterial" WHERE id = poi."rawMaterialId")
       WHERE poi.id IN (SELECT item_id FROM malos)
         AND poi."rawMaterialId" IS NOT NULL AND poi.unit IN ('KILOGRAM', 'PIECE') AND poi."quantityReceived" = 0`,
      n.venueId,
    )
    expect(corregidos).toBe(1)
    await expect(recibir(n.venueId, vieja.id, vieja.items[0].id)).resolves.toBeUndefined()
  })
})
