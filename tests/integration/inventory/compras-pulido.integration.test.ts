import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { UpdatePurchaseOrderSchema } from '@/schemas/dashboard/inventory.schema'
import { createPurchaseOrder, updatePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { createSupplier, deleteSupplier } from '@/services/dashboard/supplier.service'

// D56 (hz:77bc0e80:D56): pulido de Compras.
describe('Pulido de Compras (D56)', () => {
  afterAll(async () => {
    await prisma.$disconnect()
  })

  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D56 ${sufijo}`, email: `d56-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D56 ${sufijo}`, slug: `d56-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    const staff = await prisma.staff.create({ data: { email: `d56-${sufijo}@example.invalid`, firstName: 'Dueño', lastName: 'D56' } })
    return { venueId: venue.id, staffId: staff.id, sufijo }
  }

  const alta = (venueId: string, name: string) => createSupplier(venueId, { name, country: 'MX', leadTimeDays: 3 })

  // #13: «%» y «_» son letras del nombre, no comodines.
  it.each([
    ['Café 100 Distribuciones', 'Café 100%'],
    ['Lácteos Norte', 'Lácteos_Norte'],
  ])('con «%s» dado de alta, «%s» es otro proveedor', async (existente, nuevo) => {
    const { venueId } = await negocio()
    await alta(venueId, existente)

    await expect(alta(venueId, nuevo)).resolves.toMatchObject({ name: nuevo })
  })

  // Sin acentos: la base local es «C» y no cambia la mayúscula de «é».
  it.each(['Cafe 100%', 'A_B', 'Barra\\Fria'])('«%s» sigue repetido aunque cambien las mayúsculas', async name => {
    const { venueId } = await negocio()
    await alta(venueId, name)

    await expect(alta(venueId, name.toUpperCase())).rejects.toMatchObject({ code: 'SUPPLIER_NAME_ALREADY_EXISTS' })
  })

  // hz:ca90a0aa:D3: el nombre es único contando a los borrados, y un borrado no sale en ninguna lista.
  it.each([
    ['el mismo nombre', (n: string) => n],
    ['otras mayúsculas', (n: string) => n.toUpperCase()],
  ])('un proveedor borrado regresa al darlo de alta con %s, sólo con los datos escritos ahora', async (_, escribir) => {
    const { venueId, staffId, sufijo } = await negocio()
    const nombre = `Cafetales ${sufijo}`
    const viejo = await createSupplier(venueId, {
      name: nombre,
      country: 'US',
      leadTimeDays: 9,
      email: 'viejo@proveedor.test',
      taxId: 'XAXX010101000',
      minimumOrder: 900,
      notes: 'nota vieja',
    })
    await deleteSupplier(venueId, viejo.id, staffId)

    const nuevo = await createSupplier(venueId, {
      name: escribir(nombre),
      country: 'MX',
      leadTimeDays: 3,
      phone: '5511112222',
      email: undefined,
    })

    expect(nuevo).toMatchObject({ id: viejo.id, name: escribir(nombre), phone: '5511112222', country: 'MX', leadTimeDays: 3 })
    expect(nuevo).toMatchObject({
      active: true,
      deletedAt: null,
      deletedBy: null,
      email: null,
      taxId: null,
      minimumOrder: null,
      notes: null,
    })
    expect(await prisma.supplier.count({ where: { venueId } })).toBe(1)
  })

  it('con uno borrado y otro vivo del mismo nombre, el vivo manda: sigue repetido y el borrado no regresa', async () => {
    const { venueId, staffId, sufijo } = await negocio()
    const borrado = await alta(venueId, `Molino ${sufijo}`)
    await deleteSupplier(venueId, borrado.id, staffId)
    await prisma.supplier.create({ data: { venueId, name: `MOLINO ${sufijo}`.toUpperCase() } })

    await expect(alta(venueId, `Molino ${sufijo}`)).rejects.toMatchObject({ code: 'SUPPLIER_NAME_ALREADY_EXISTS' })
    expect((await prisma.supplier.findUniqueOrThrow({ where: { id: borrado.id } })).deletedAt).not.toBeNull()
  })

  // #6: borrar la nota o la fecha prevista en el panel sí las borra.
  async function ordenConNotaYFecha() {
    const n = await negocio()
    const supplier = await alta(n.venueId, `Proveedor ${n.sufijo}`)
    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId: n.venueId,
        name: 'Harina',
        sku: `D56-${n.sufijo}`.slice(0, 60),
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
    const orden = await createPurchaseOrder(
      n.venueId,
      {
        supplierId: supplier.id,
        orderDate: new Date().toISOString(),
        expectedDeliveryDate: '2026-12-20T18:00:00.000Z',
        notes: 'Tocar por atrás',
        taxRate: 0.16,
        commissionRate: 0,
        shippingAddressType: 'VENUE',
        items: [{ rawMaterialId: rawMaterial.id, quantityOrdered: 1, unit: 'KILOGRAM', unitPrice: 5 }],
      },
      n.staffId,
    )
    const editar = async (body: Record<string, unknown>) => {
      // Como la ruta: lo que el esquema deja pasar es lo que llega al servicio.
      const { body: data } = UpdatePurchaseOrderSchema.parse({ params: { venueId: n.venueId, purchaseOrderId: orden.id }, body })
      await updatePurchaseOrder(n.venueId, orden.id, data, n.staffId)
      return prisma.purchaseOrder.findUniqueOrThrow({ where: { id: orden.id } })
    }
    return { editar }
  }

  it('`null` borra la nota y la fecha prevista', async () => {
    const { editar } = await ordenConNotaYFecha()

    await expect(editar({ notes: null, expectedDeliveryDate: null })).resolves.toMatchObject({ notes: null, expectedDeliveryDate: null })
  })

  it('omitirlas las conserva (paneles anteriores)', async () => {
    const { editar } = await ordenConNotaYFecha()

    await expect(editar({})).resolves.toMatchObject({
      notes: 'Tocar por atrás',
      expectedDeliveryDate: new Date('2026-12-20T18:00:00.000Z'),
    })
  })
})
