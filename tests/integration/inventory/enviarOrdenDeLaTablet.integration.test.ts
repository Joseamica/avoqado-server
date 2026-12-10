/**
 * Un correo al proveedor por orden de compra, lo pida quien lo pida (hz:99a60f18:D1, decisión B del founder del 9-dic, diseño v6).
 *
 * Crear en la tablet guarda un borrador sin correo; su correo sale al pasarla a «Enviada», desde la tablet o desde el panel. Una orden
 * creada en el panel ya mandó su correo al crearse y no manda otro. La orden guarda cuándo se pidió su correo
 * (`supplierEmailRequestedAt`) y sólo quien lo reclama primero lo manda: un doble toque, un reintento tras perder la respuesta o el
 * panel y la tablet a la vez no mandan dos. La base de la prueba es la desechable de la nube; nunca av-db-25.
 */
import { Prisma } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { updateStatus } from '@/services/mobile/purchase-order.mobile.service'
import { createPurchaseOrder, updatePurchaseOrder } from '@/services/dashboard/purchaseOrder.service'
import { sendPurchaseOrderEmail } from '@/services/resend.service'
import type { CreatePurchaseOrderDto } from '@/schemas/dashboard/inventory.schema'

jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/resend.service', () => ({
  ...jest.requireActual('@/services/resend.service'),
  sendPurchaseOrderEmail: jest.fn(async () => true),
}))

const correo = sendPurchaseOrderEmail as jest.Mock
const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)

describe('un correo al proveedor por orden (hz:99a60f18:D1)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  const staffIds: string[] = []

  async function negocio(email: string | null = 'compras@proveedor-d1.mx') {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D1E ${sufijo}`, email: `d1e-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D1E ${sufijo}`, slug: `d1e-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const staff = await prisma.staff.create({ data: { email: `d1e-${sufijo}@example.invalid`, firstName: 'Comprador', lastName: 'D1' } })
    staffIds.push(staff.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}`, email } })
    const insumo = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Harina ${sufijo}`,
        sku: `HAR-${sufijo}`,
        category: 'OTHER',
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: D(0),
        minimumStock: D(0),
        reorderPoint: D(0),
        costPerUnit: D(20),
        avgCostPerUnit: D(20),
      },
    })
    return { venueId: venue.id, staffId: staff.id, supplierId: supplier.id, insumoId: insumo.id }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  // Un borrador como los que deja la tablet: sin fecha de correo.
  async function borradorDeLaTablet(n: Negocio, extra: Partial<Prisma.PurchaseOrderUncheckedCreateInput> = {}) {
    return prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: `PO-D1E-${Math.random().toString(36).slice(2, 10)}`,
        status: 'DRAFT',
        orderDate: new Date(),
        subtotal: D(200),
        total: D(200),
        createdBy: n.staffId,
        items: { create: { rawMaterialId: n.insumoId, quantityOrdered: D(10), unit: 'KILOGRAM', unitPrice: D(20), total: D(200) } },
        ...extra,
      },
    })
  }

  const delPanel = (n: Negocio) =>
    createPurchaseOrder(
      n.venueId,
      {
        supplierId: n.supplierId,
        orderDate: new Date().toISOString(),
        taxRate: 0.16,
        commissionRate: 0,
        shippingAddressType: 'VENUE',
        items: [{ rawMaterialId: n.insumoId, quantityOrdered: 10, unit: 'KILOGRAM', unitPrice: 20 }],
      } as CreatePurchaseOrderDto,
      n.staffId,
    )

  // El correo sale después del commit, sin esperarlo: se espera al que tiene que llegar y un rato más por si sale otro.
  async function correosTrasEsperar(esperados: number) {
    for (let i = 0; i < 60 && correo.mock.calls.length < esperados; i++) await new Promise(r => setTimeout(r, 50))
    await new Promise(r => setTimeout(r, 500))
    return correo.mock.calls.length
  }

  const bitacora = (n: Negocio, poId: string) =>
    prisma.activityLog.findMany({ where: { venueId: n.venueId, action: 'PURCHASE_ORDER_STATUS_UPDATED', entityId: poId } })

  // Espera a que N transacciones estén formadas esperando un candado.
  async function esperarAQueEsperen(n: number) {
    for (let i = 0; i < 100; i++) {
      const [{ esperando }] = await prisma.$queryRaw<{ esperando: bigint }[]>`
        SELECT count(*) AS esperando FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`
      if (Number(esperando) >= n) return
      await new Promise(r => setTimeout(r, 50))
    }
    throw new Error(`no se formaron ${n} transacciones esperando el candado`)
  }

  beforeEach(() => correo.mockClear())
  afterAll(async () => {
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.purchaseOrderOperation.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    await prisma.$disconnect()
  })

  it('P1 borrador de la tablet → «Enviar orden»: UN correo, la respuesta y la bitácora dicen ENVIADO', async () => {
    const n = await negocio()
    const po = await borradorDeLaTablet(n)

    const r = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)

    expect(r).toMatchObject({ status: 'SENT', correoAlProveedor: 'ENVIADO' })
    expect(await correosTrasEsperar(1)).toBe(1)
    const [log] = await bitacora(n, po.id)
    expect(log?.data).toMatchObject({ from: 'DRAFT', to: 'SENT', source: 'MOBILE', correoAlProveedor: 'ENVIADO' })
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).supplierEmailRequestedAt).not.toBeNull()
  })

  it('P1 dos «Enviar orden» a la vez sobre el mismo borrador: un solo correo, la otra respuesta es 409 o «ya enviado»', async () => {
    const n = await negocio()
    const po = await borradorDeLaTablet(n)

    // Una tercera transacción toma la fila primero, para que las dos lean el borrador antes de que alguna escriba.
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    const retenedor = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${po.id} FOR UPDATE`
        await suelta
      },
      { timeout: 20_000 },
    )
    const envios = Promise.allSettled([
      updateStatus(po.id, n.venueId, 'SENT', n.staffId),
      updateStatus(po.id, n.venueId, 'SENT', n.staffId),
    ])
    await esperarAQueEsperen(2)
    soltar()
    await retenedor
    const resultados = await envios

    for (const r of resultados) {
      if (r.status === 'fulfilled') expect(r.value.status).toBe('SENT')
      else expect(r.reason).toMatchObject({ statusCode: 409, message: 'La orden cambió mientras la enviabas. Ábrela de nuevo.' })
    }
    expect(resultados.filter(r => r.status === 'fulfilled' && r.value.correoAlProveedor === 'ENVIADO')).toHaveLength(1)
    expect(await correosTrasEsperar(1)).toBe(1)
    expect(await bitacora(n, po.id)).toHaveLength(1)
  })

  it('P1 «Enviar orden» otra vez (respuesta perdida, doble toque): 200 YA_ENVIADO sin otro correo ni otra bitácora', async () => {
    const n = await negocio()
    const po = await borradorDeLaTablet(n)
    await updateStatus(po.id, n.venueId, 'SENT', n.staffId)
    expect(await correosTrasEsperar(1)).toBe(1)
    correo.mockClear()

    const r = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)

    expect(r).toMatchObject({ id: po.id, status: 'SENT', correoAlProveedor: 'YA_ENVIADO' })
    expect(await correosTrasEsperar(0)).toBe(0)
    expect(await bitacora(n, po.id)).toHaveLength(1)
  })

  it('P1 orden creada en el panel (ya mandó su correo) → «Enviar orden» en la tablet: no manda otro', async () => {
    const n = await negocio()
    const po = await delPanel(n)
    expect(await correosTrasEsperar(1)).toBe(1)
    correo.mockClear()

    const r = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)

    expect(r).toMatchObject({ status: 'SENT', correoAlProveedor: 'YA_ENVIADO' })
    expect(await correosTrasEsperar(0)).toBe(0)
  })

  it('P1 borrador de la tablet → «Enviar a Proveedor» del panel: UN correo; y la tablet después no manda otro', async () => {
    const n = await negocio()
    const po = await borradorDeLaTablet(n)

    await updatePurchaseOrder(n.venueId, po.id, { status: 'SENT' } as never, n.staffId)
    expect(await correosTrasEsperar(1)).toBe(1)
    correo.mockClear()

    const r = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)
    expect(r.correoAlProveedor).toBe('YA_ENVIADO')
    expect(await correosTrasEsperar(0)).toBe(0)
  })

  it('P1 proveedor sin correo: SIN_CORREO sin mandar nada; le ponen correo y «Enviar orden» otra vez lo manda', async () => {
    const n = await negocio(null)
    const po = await borradorDeLaTablet(n)

    const r = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)
    expect(r).toMatchObject({ status: 'SENT', correoAlProveedor: 'SIN_CORREO' })
    expect(await correosTrasEsperar(0)).toBe(0)
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).supplierEmailRequestedAt).toBeNull()

    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'compras@proveedor-d1.mx' } })
    const otra = await updateStatus(po.id, n.venueId, 'SENT', n.staffId)
    expect(otra.correoAlProveedor).toBe('ENVIADO')
    expect(await correosTrasEsperar(1)).toBe(1)
  })

  it('P1 la orden cambió desde que la tablet la vio (updatedAt viejo): 409 y ningún correo', async () => {
    const n = await negocio()
    const po = await borradorDeLaTablet(n)
    const vista = po.updatedAt.toISOString()
    await prisma.purchaseOrder.update({ where: { id: po.id }, data: { notes: 'el comprador la editó en el panel' } })

    await expect(updateStatus(po.id, n.venueId, 'SENT', n.staffId, vista)).rejects.toMatchObject({
      statusCode: 409,
      message: 'La orden cambió mientras la enviabas. Ábrela de nuevo.',
    })
    expect(await correosTrasEsperar(0)).toBe(0)
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status).toBe('DRAFT')

    // Con la versión vigente sí sale.
    const vigente = (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).updatedAt.toISOString()
    expect((await updateStatus(po.id, n.venueId, 'SENT', n.staffId, vigente)).correoAlProveedor).toBe('ENVIADO')
  })

  it('P2 cancelar un borrador no manda correo ni trae correoAlProveedor', async () => {
    const n = await negocio()
    const po = await borradorDeLaTablet(n)

    const r = await updateStatus(po.id, n.venueId, 'CANCELLED', n.staffId)

    expect(r.status).toBe('CANCELLED')
    expect(r).not.toHaveProperty('correoAlProveedor')
    expect(await correosTrasEsperar(0)).toBe(0)
  })

  it('P2 la tablet no envía una orden del reorden, ni por enviar ni ya aprobada (409 de hoy, sin correo)', async () => {
    const n = await negocio()
    const porEnviar = await borradorDeLaTablet(n, { autoGenerated: true })
    const aprobada = await borradorDeLaTablet(n, { autoGenerated: true, status: 'APPROVED' })

    for (const po of [porEnviar, aprobada]) {
      await expect(updateStatus(po.id, n.venueId, 'SENT', n.staffId)).rejects.toMatchObject({ statusCode: 409 })
    }
    expect(await correosTrasEsperar(0)).toBe(0)
  })

  it('regresión: crear en el panel con proveedor con correo manda UN correo; con correoAlProveedor:false, ninguno', async () => {
    const n = await negocio()
    await delPanel(n)
    expect(await correosTrasEsperar(1)).toBe(1)
    correo.mockClear()

    await createPurchaseOrder(
      n.venueId,
      {
        supplierId: n.supplierId,
        orderDate: new Date().toISOString(),
        taxRate: 0.16,
        commissionRate: 0,
        shippingAddressType: 'VENUE',
        items: [{ rawMaterialId: n.insumoId, quantityOrdered: 5, unit: 'KILOGRAM', unitPrice: 20 }],
      } as CreatePurchaseOrderDto,
      n.staffId,
      'internal',
      { correoAlProveedor: false },
    )
    expect(await correosTrasEsperar(0)).toBe(0)
  })
})
