/**
 * La orden de compra de la tablet se guarda con el alta del PANEL (hz:99a60f18:D1 + hz:db2bd45c:D1).
 *
 * Antes, la tablet guardaba el renglón de un producto apuntando a un insumo «sombra» (las existencias del producto nunca subían al
 * recibir) y sin precio. Ahora cada renglón apunta a lo que se pidió, con su costo; nace en borrador y SIN correo (founder, «b»), y
 * con la llave `operationId` «Reintentar» devuelve la misma orden. La base de la prueba es la desechable de la nube; nunca av-db-25.
 */
import { Prisma } from '@prisma/client'
import { randomUUID } from 'crypto'

import prisma from '@/utils/prismaClient'
import { createPurchaseOrder, receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { sendPurchaseOrderEmail } from '@/services/resend.service'

jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/resend.service', () => ({
  ...jest.requireActual('@/services/resend.service'),
  sendPurchaseOrderEmail: jest.fn(async () => true),
}))

const correo = sendPurchaseOrderEmail as jest.Mock
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)

describe('la orden de compra de la tablet (hz:99a60f18:D1)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  const staffIds: string[] = []

  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D1T ${sufijo}`, email: `d1t-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D1T ${sufijo}`, slug: `d1t-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const staff = await prisma.staff.create({ data: { email: `d1t-${sufijo}@example.invalid`, firstName: 'Comprador', lastName: 'D1' } })
    staffIds.push(staff.id)
    const supplier = await prisma.supplier.create({
      data: { venueId: venue.id, name: `Proveedor ${sufijo}`, email: 'compras@proveedor-d1.mx' },
    })
    const categoria = await prisma.menuCategory.create({
      data: { venueId: venue.id, name: `Bebidas ${sufijo}`, slug: `bebidas-${sufijo}` },
    })
    // Mercancía de reventa: se compra y se vende tal cual, por cantidad, en piezas.
    const refresco = await prisma.product.create({
      data: {
        venueId: venue.id,
        categoryId: categoria.id,
        name: `Refresco ${sufijo}`,
        sku: randomUUID(),
        price: D(25),
        cost: D(12),
        unit: 'PIECE',
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
      },
    })
    await prisma.inventory.create({ data: { productId: refresco.id, venueId: venue.id, currentStock: D(0) } })
    // Un producto que se vende en kilos.
    const queso = await prisma.product.create({
      data: {
        venueId: venue.id,
        categoryId: categoria.id,
        name: `Queso ${sufijo}`,
        sku: randomUUID(),
        price: D(300),
        cost: D(180),
        unit: 'KILOGRAM',
        trackInventory: true,
        inventoryMethod: 'QUANTITY',
      },
    })
    await prisma.inventory.create({ data: { productId: queso.id, venueId: venue.id, currentStock: D(0) } })
    return { venueId: venue.id, staffId: staff.id, supplierId: supplier.id, refrescoId: refresco.id, quesoId: queso.id }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  const delContratoNuevo = (n: Negocio, operationId: string, unitCostPesos = 12, unit = 'PIECE', id = n.refrescoId) =>
    createPurchaseOrder({
      venueId: n.venueId,
      staffId: n.staffId,
      operationId,
      supplierId: n.supplierId,
      orderDate: '2026-12-09T18:00:00.000Z',
      items: [{ id, tipo: 'PRODUCT', quantity: 6, unitCostPesos, unit, ivaCompra: 'IVA_16' }],
    })

  // El correo sale después del commit y sin esperarlo: se da un rato por si saliera alguno.
  const correosTrasEsperar = async () => {
    await new Promise(r => setTimeout(r, 500))
    return correo.mock.calls.length
  }

  beforeEach(() => correo.mockClear())
  afterAll(async () => {
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.purchaseOrderOperation.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId: { in: venueIds } } } })
    await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.inventory.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.product.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.menuCategory.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    await prisma.$disconnect()
  })

  it('reintento con la misma llave: la misma orden, con fecha válida, sin correo y una sola alta en la bitácora', async () => {
    const n = await negocio()
    const llave = randomUUID()

    const a = await delContratoNuevo(n, llave)
    const b = await delContratoNuevo(n, llave)

    expect(b.id).toBe(a.id)
    for (const r of [a, b]) expect(new Date(r.orderDate).toISOString()).toBe(r.orderDate)
    expect(a).toMatchObject({ status: 'DRAFT' })
    expect(a.items[0]).toMatchObject({ productId: n.refrescoId, itemKind: 'PRODUCT', unitCost: 12, orderedQuantity: 6 })
    expect(await correosTrasEsperar()).toBe(0)
    const altas = await prisma.activityLog.findMany({ where: { venueId: n.venueId, action: 'PURCHASE_ORDER_CREATED' } })
    expect(altas).toHaveLength(1)
    expect(altas[0]).toMatchObject({ staffId: n.staffId, entityId: a.id })
    expect(altas[0].data).toMatchObject({ source: 'MOBILE' })
  })

  it('reintento tras archivar el producto: devuelve la misma orden (no revisa otra vez el catálogo)', async () => {
    const n = await negocio()
    const llave = randomUUID()
    const a = await delContratoNuevo(n, llave)

    await prisma.product.update({ where: { id: n.refrescoId }, data: { active: false, deletedAt: new Date() } })
    const b = await delContratoNuevo(n, llave)

    expect(b.id).toBe(a.id)
  })

  it('la misma llave con otro costo: 409 «ya se guardó con otros datos» y no crea otra orden', async () => {
    const n = await negocio()
    const llave = randomUUID()
    await delContratoNuevo(n, llave)

    await expect(delContratoNuevo(n, llave, 13)).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_OPERATION_CONFLICT' })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('contrato viejo (tablets de hoy): dos altas sin llave dan dos borradores con el costo del producto, sin correo y sin insumos nuevos; recibir suma al producto', async () => {
    const n = await negocio()
    const vieja = () =>
      createPurchaseOrder({
        venueId: n.venueId,
        staffId: n.staffId,
        supplierName: 'Proveedor nuevo del POS',
        items: [{ id: n.refrescoId, quantity: 6, unitCostPesos: null, unit: null }],
      })

    const a = await vieja()
    const b = await vieja()

    expect(b.id).not.toBe(a.id)
    for (const r of [a, b]) {
      expect(r.status).toBe('DRAFT')
      expect(r.items[0]).toMatchObject({ productId: n.refrescoId, itemKind: 'PRODUCT', unitCost: 12, unit: 'PIECE' })
    }
    expect(await correosTrasEsperar()).toBe(0)
    expect(await prisma.rawMaterial.count({ where: { venueId: n.venueId } })).toBe(0)

    await prisma.purchaseOrder.update({ where: { id: a.id }, data: { status: 'SENT' } })
    await receiveStock(a.id, n.venueId, [{ itemId: a.items[0].id, receivedQuantity: 6 }], n.staffId)

    const inventario = await prisma.inventory.findUniqueOrThrow({ where: { productId: n.refrescoId } })
    expect(inventario.currentStock.toString()).toBe('6')
  })

  it('contrato viejo con un proveedor borrado: regresa el MISMO proveedor, la orden se crea y queda en la bitácora; dos a la vez no chocan (hz:ca90a0aa:D1)', async () => {
    const n = await negocio()
    const borrado = await prisma.supplier.update({
      where: { id: n.supplierId },
      data: { deletedAt: new Date(), deletedBy: n.staffId, active: false },
    })
    const vieja = () =>
      createPurchaseOrder({
        venueId: n.venueId,
        staffId: n.staffId,
        supplierName: ` ${borrado.name} `,
        items: [{ id: n.refrescoId, quantity: 6, unitCostPesos: null, unit: null }],
      })

    const ordenes = await Promise.all([vieja(), vieja()])

    for (const o of ordenes) expect(o).toMatchObject({ status: 'DRAFT', supplierName: borrado.name })
    expect(await prisma.supplier.findMany({ where: { venueId: n.venueId } })).toEqual([
      expect.objectContaining({ id: borrado.id, active: true, deletedAt: null, deletedBy: null, email: borrado.email }),
    ])
    await new Promise(r => setTimeout(r, 300)) // la bitácora se escribe sin esperarla
    const rastro = await prisma.activityLog.findMany({ where: { venueId: n.venueId, entity: 'Supplier', entityId: borrado.id } })
    expect(rastro).toEqual([
      expect.objectContaining({ action: 'SUPPLIER_UPDATED', staffId: n.staffId, data: { name: borrado.name, restaurado: true } }),
    ])
  })

  it('contrato viejo sin unidad y un producto en kilos: 400 con la salida; ni orden ni proveedor nuevo', async () => {
    const n = await negocio()

    await expect(
      createPurchaseOrder({
        venueId: n.venueId,
        staffId: n.staffId,
        supplierName: 'Proveedor nuevo del POS',
        items: [{ id: n.quesoId, quantity: 2, unitCostPesos: null, unit: null }],
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('no se lleva por pieza') })

    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
    expect(await prisma.supplier.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('bajo la «Orden Mínima» del proveedor: la tablet (nueva y vieja) recibe el motivo y no se guarda nada (hz:e0204fcf:D5)', async () => {
    const n = await negocio()
    const proveedor = await prisma.supplier.update({ where: { id: n.supplierId }, data: { minimumOrder: D(500) } })
    const rechazo = { statusCode: 400, message: expect.stringMatching(/queda bajo la Orden Mínima de este proveedor \(\$500\.00\)/) }

    await expect(delContratoNuevo(n, randomUUID())).rejects.toMatchObject(rechazo)
    await expect(
      createPurchaseOrder({
        venueId: n.venueId,
        staffId: n.staffId,
        supplierName: proveedor.name,
        items: [{ id: n.refrescoId, quantity: 6, unitCostPesos: null, unit: null }],
      }),
    ).rejects.toMatchObject(rechazo)

    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
    expect(await prisma.supplier.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('un producto en kilos pedido en piezas: 400 «Unidad PIECE no cuadra» y no crea la orden', async () => {
    const n = await negocio()

    await expect(delContratoNuevo(n, randomUUID(), 180, 'PIECE', n.quesoId)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('Unidad PIECE no cuadra'),
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })
})
