import { randomUUID } from 'node:crypto'
import prisma from '@/utils/prismaClient'
import { createPurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { ivaDeCompraDelProducto } from '@/services/shared/ivaDeCompra'
import type { CreatePurchaseOrderDto } from '@/schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import { encenderIvaPorProducto } from '../../__helpers__/iva-por-producto'

// La bitácora real (el arnés la apaga) y sin correos de verdad.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/resend.service', () => ({ sendPurchaseOrderEmail: jest.fn(async () => true) }))

// D8 (hz:b269897f:D8, spec §5.4): el alta guarda POR RENGLÓN cuando todos los renglones traen `ivaCompra`, y como D51 cuando ninguno.
// La base de la prueba es la desechable de la nube; nunca av-db-25.
describe('D8 · alta de una orden de compra por renglón', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []
  const staffIds: string[] = []

  // Setup reutilizable (la Tarea 6, la edición, lo usa también): un negocio con proveedor, una tortilla (IVA 0), un queso (IVA 16) y
  // una mercancía de reventa con IVA_8 en ventas.
  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D8 ${sufijo}`, email: `d8-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D8 ${sufijo}`, slug: `d8-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const staff = await prisma.staff.create({ data: { email: `d8-${sufijo}@example.invalid`, firstName: 'Dueño', lastName: 'D8' } })
    staffIds.push(staff.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}` } })
    const insumo = (nombre: string, ivaCompra: 'IVA_16' | 'IVA_0') =>
      prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `${nombre} ${sufijo}`,
          sku: `D8-${nombre}-${sufijo}`.slice(0, 60),
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(10),
          costPerUnit: new Decimal(10),
          avgCostPerUnit: new Decimal(10),
          ivaCompra,
        },
      })
    const tortilla = await insumo('Tortilla', 'IVA_0')
    const queso = await insumo('Queso', 'IVA_16')
    await encenderIvaPorProducto(venue.id) // sin la bandera, la base rechaza todo producto con tasa distinta de 16 %
    const categoria = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Reventa', slug: `d8-cat-${sufijo}` } })
    const refresco = await prisma.product.create({
      data: {
        venueId: venue.id,
        categoryId: categoria.id,
        name: `Refresco ${sufijo}`,
        sku: `D8-REF-${sufijo}`.slice(0, 60),
        price: '30.00',
        trackInventory: true,
        unit: 'PIECE',
        ivaTratamiento: 'IVA_8',
      },
    })
    return {
      venueId: venue.id,
      supplierId: supplier.id,
      tortillaId: tortilla.id,
      quesoId: queso.id,
      refrescoId: refresco.id,
      staffId: staff.id,
    }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  // 10 kg × $10 de cada uno: subtotal $200; con la tortilla en 0 % y el queso al 16 %, IVA $16 y total $216.
  const renglonesMixtos = (n: Negocio, tortilla: 'IVA_0' | 'IVA_16' = 'IVA_0') => [
    { rawMaterialId: n.tortillaId, quantityOrdered: 10, unit: 'KILOGRAM' as const, unitPrice: 10, ivaCompra: tortilla },
    { rawMaterialId: n.quesoId, quantityOrdered: 10, unit: 'KILOGRAM' as const, unitPrice: 10, ivaCompra: 'IVA_16' as const },
  ]

  const peticion = (n: Negocio, items: unknown[], extra: Record<string, unknown> = {}) =>
    ({
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items,
      ...extra,
    }) as CreatePurchaseOrderDto

  const leer = (id: string) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } })
  const importes = (o: { subtotal: unknown; taxAmount: unknown; total: unknown }) =>
    [o.subtotal, o.taxAmount, o.total].map(v => new Decimal(v as Decimal.Value).toFixed(2))

  afterEach(async () => {
    if (venueIds.length > 0) {
      await prisma.purchaseOrderOperation.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.product.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.menuCategory.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    venueIds.length = 0
    orgIds.length = 0
    staffIds.length = 0
  })

  afterAll(async () => {
    await prisma.$disconnect()
  })

  it('mixta guardada y releída: $200 + $16 = $216, tasa 0.0800 aunque la petición diga 16 %, y cada renglón con su IVA', async () => {
    const n = await negocio()
    const creada = await createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)

    const orden = await leer(creada.id)
    expect(importes(orden)).toEqual(['200.00', '16.00', '216.00'])
    expect(orden.taxRate.toFixed(4)).toBe('0.0800')
    expect(orden.items.map(i => [i.rawMaterialId, i.ivaCompra]).sort()).toEqual(
      [
        [n.tortillaId, 'IVA_0'],
        [n.quesoId, 'IVA_16'],
      ].sort(),
    )
  })

  it('sin ivaCompra queda como D51: 16 % a todo y los renglones con NULL', async () => {
    const n = await negocio()
    const items = renglonesMixtos(n).map(({ ivaCompra: _iva, ...resto }) => resto)
    const orden = await leer((await createPurchaseOrder(n.venueId, peticion(n, items), n.staffId)).id)

    expect(importes(orden)).toEqual(['200.00', '32.00', '232.00'])
    expect(orden.taxRate.toFixed(4)).toBe('0.1600')
    expect(orden.items.map(i => i.ivaCompra)).toEqual([null, null])
  })

  it('una mezcla (un renglón con IVA y otro sin) se rechaza con 400 y no escribe nada', async () => {
    const n = await negocio()
    const [con, sin] = renglonesMixtos(n)
    delete (sin as { ivaCompra?: string }).ivaCompra

    await expect(createPurchaseOrder(n.venueId, peticion(n, [con, sin]), n.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Todos los renglones deben traer su IVA de compra, o ninguno.',
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('el mínimo del proveedor se compara contra el total por renglón ($216, no los $232 de D51)', async () => {
    const n = await negocio()
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { minimumOrder: new Decimal('220.00') } })
    await expect(createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('($216.00)'),
    })

    await prisma.supplier.update({ where: { id: n.supplierId }, data: { minimumOrder: new Decimal('216.00') } })
    const creada = await createPurchaseOrder(n.venueId, peticion(n, renglonesMixtos(n)), n.staffId)
    expect(new Decimal((await leer(creada.id)).total).toFixed(2)).toBe('216.00')
  })

  it('mercancía de reventa con IVA_8 en ventas: el panel la manda ya traducida como IVA_16 y así se guarda', async () => {
    const n = await negocio()
    const iva = ivaDeCompraDelProducto('IVA_8')
    expect(iva).toBe('IVA_16')
    const items = [{ productId: n.refrescoId, quantityOrdered: 10, unit: 'PIECE' as const, unitPrice: 10, ivaCompra: iva }]
    const orden = await leer((await createPurchaseOrder(n.venueId, peticion(n, items), n.staffId)).id)

    expect(importes(orden)).toEqual(['100.00', '16.00', '116.00'])
    expect(orden.items[0].ivaCompra).toBe('IVA_16')
  })

  it('🔴 el DUEÑO cambia el insumo a IVA_16 entre el aviso de «orden igual» y «continuar»: se guarda lo que la pantalla enseñó (IVA_0, total $216)', async () => {
    const n = await negocio()
    const items = renglonesMixtos(n) // la pantalla enseñó la tortilla en IVA_0
    const primera = await createPurchaseOrder(
      n.venueId,
      peticion(n, items, { status: 'CONFIRMED', operationId: randomUUID() }),
      n.staffId,
      'dashboard',
    )

    const operationId = randomUUID()
    await expect(
      createPurchaseOrder(n.venueId, peticion(n, items, { status: 'CONFIRMED', operationId }), n.staffId, 'dashboard'),
    ).rejects.toMatchObject({ code: 'PURCHASE_ORDER_DUPLICATE' })

    // El DUEÑO cambia el IVA del insumo en su ficha mientras el comprador decide.
    await prisma.rawMaterial.update({ where: { id: n.tortillaId }, data: { ivaCompra: 'IVA_16' } })

    const continuada = await createPurchaseOrder(
      n.venueId,
      peticion(n, items, { status: 'CONFIRMED', operationId, allowDuplicateOf: [primera.id] }),
      n.staffId,
      'dashboard',
    )
    const orden = await leer(continuada.id)
    expect(importes(orden)).toEqual(['200.00', '16.00', '216.00'])
    expect(orden.items.find(i => i.rawMaterialId === n.tortillaId)?.ivaCompra).toBe('IVA_0')
  })

  it('el aviso de «orden igual» es el mismo con o sin ivaCompra en los renglones', async () => {
    const n = await negocio()
    await createPurchaseOrder(
      n.venueId,
      peticion(n, renglonesMixtos(n), { status: 'CONFIRMED', operationId: randomUUID() }),
      n.staffId,
      'dashboard',
    )
    const sinIva = renglonesMixtos(n).map(({ ivaCompra: _iva, ...resto }) => resto)
    await expect(
      createPurchaseOrder(n.venueId, peticion(n, sinIva, { status: 'CONFIRMED', operationId: randomUUID() }), n.staffId, 'dashboard'),
    ).rejects.toMatchObject({ code: 'PURCHASE_ORDER_DUPLICATE' })
  })

  it('reintento con la misma operationId y el mismo JSON devuelve la misma orden (una sola en la base)', async () => {
    const n = await negocio()
    const operationId = randomUUID()
    const datos = peticion(n, renglonesMixtos(n), { operationId })
    const a = await createPurchaseOrder(n.venueId, datos, n.staffId)
    const b = await createPurchaseOrder(n.venueId, datos, n.staffId)

    expect(b.id).toBe(a.id)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })
})
