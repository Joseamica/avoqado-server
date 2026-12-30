/**
 * hz:e255fb63:D1 · Dos negocios iguales. En uno opera quien ve costos y su pantalla los manda de regreso; en el otro, quien no los ve y su
 * pantalla manda lo que recibió: vacío. Después de las mismas operaciones los dos inventarios quedan idénticos, al centavo.
 */
import request from 'supertest'
import { StaffRole } from '@prisma/client'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { PERMISO_VER_COSTOS } from '@/lib/costosOcultos'
import { permisosConocidos } from '@/lib/permisosDelRol'
import prisma from '@/utils/prismaClient'

jest.setTimeout(120_000)
const antes = process.env.COSTOS_SE_PUEDEN_OCULTAR
beforeAll(() => {
  process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
})
afterAll(() => {
  if (antes === undefined) delete process.env.COSTOS_SE_PUEDEN_OCULTAR
  else process.env.COSTOS_SE_PUEDEN_OCULTAR = antes
})

async function negocio(ve: boolean) {
  const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const org = await prisma.organization.create({ data: { name: RUN, email: `o-${RUN}@x.test`, phone: '5500000000', seatCapExempt: true } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: RUN, slug: `ge-${RUN}`, seatCapExempt: true, status: 'TRIAL', timezone: 'America/Mexico_City' },
  })
  const venueId = venue.id
  const persona = await prisma.staff.create({
    data: {
      ...{ email: `s-${RUN}@x.test`, firstName: 'Gerente', lastName: 'Prueba', emailVerified: true },
      organizations: { create: { organizationId: org.id, role: 'MEMBER', isPrimary: true, isActive: true } },
      venues: { create: { venueId, role: StaffRole.MANAGER, active: true, pin: '481516' } },
    },
  })
  await prisma.venueRolePermission.create({
    data: {
      ...{ venueId, role: 'MANAGER', modifiedBy: persona.id },
      exactPermissions: permisosConocidos().filter(p => ve || p !== PERMISO_VER_COSTOS),
    },
  })
  const insumo = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: 'Leche', sku: 'LE', category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME' },
      ...{ currentStock: 80, minimumStock: 5, reorderPoint: 10, costPerUnit: 13.57, avgCostPerUnit: 13.57 },
      batches: {
        create: {
          ...{ venueId, batchNumber: 'L1', initialQuantity: 80, remainingQuantity: 80, unit: 'LITER', costPerUnit: 13.57 },
          receivedDate: new Date(Date.now() - 86_400_000),
        },
      },
    },
  })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: 'b' } })
  const producto = await prisma.product.create({
    data: {
      ...{ venueId, categoryId: categoria.id, name: 'Agua', sku: 'AG', price: 100, cost: 17.53, trackInventory: true },
      ...{ inventoryMethod: 'QUANTITY', inventory: { create: { venueId, currentStock: 40 } } },
    },
  })
  const proveedor = await prisma.supplier.create({ data: { venueId, name: 'Lechería' } })
  const orden = await prisma.purchaseOrder.create({
    data: {
      ...{ venueId, supplierId: proveedor.id, orderNumber: 'OC-1', orderDate: new Date(), status: 'CONFIRMED', createdBy: persona.id },
      ...{ subtotal: 193.7, total: 193.7, taxAmount: 0 },
      items: { create: { rawMaterialId: insumo.id, quantityOrdered: 10, unit: 'LITER', unitPrice: 19.37, total: 193.7 } },
    },
    include: { items: true },
  })
  const token = generateAccessToken(persona.id, org.id, venueId, StaffRole.MANAGER)
  const base = `/api/v1/dashboard/venues/${venueId}`
  const pedir = async (metodo: 'post' | 'put', ruta: string, cuerpo: object) => {
    const r = await request(app)
      [metodo](base + ruta)
      .set('Authorization', `Bearer ${token}`)
      .send(cuerpo)
    return [ruta.replace(/c[a-z0-9]{24}/g, ':id'), r.status, r.status >= 400 ? r.body?.message : ''].join(' ')
  }
  const leido = async (ruta: string) =>
    (
      await request(app)
        .get(base + ruta)
        .set('Authorization', `Bearer ${token}`)
    ).body
  return { venueId, insumo, producto, orden, pedir, leido, costo: (n: number) => (ve ? n : null) }
}

async function operar(ve: boolean) {
  const n = await negocio(ve)
  const pasos = [
    await n.pedir('put', `/products/${n.producto.id}`, { name: 'Agua mineral', price: 120, cost: n.costo(17.53) }),
    await n.pedir('put', `/inventory/raw-materials/${n.insumo.id}`, { name: 'Leche entera', costPerUnit: n.costo(13.57) }),
    await n.pedir('post', `/inventory/purchase-orders/${n.orden.id}/receive`, {
      receivedDate: new Date().toISOString(),
      items: [{ purchaseOrderItemId: n.orden.items[0].id, quantityReceived: 10, quantityReceivedBefore: 0 }],
    }),
    await n.pedir('post', `/inventory/raw-materials/${n.insumo.id}/adjust-stock`, { quantity: -4, type: 'ADJUSTMENT', reason: 'Conteo' }),
    await n.pedir('post', `/inventory/raw-materials/${n.insumo.id}/adjust-stock`, { quantity: 2, type: 'COUNT', reason: 'Conteo' }),
    await n.pedir('post', `/inventory/products/${n.producto.id}/adjust-stock`, { quantity: -3, type: 'LOSS', reason: 'Se rompió' }),
    await n.pedir('post', `/inventory/products/${n.producto.id}/adjust-stock`, { quantity: 1, type: 'COUNT', reason: 'Conteo' }),
  ]
  const { venueId } = n
  const queda = {
    producto: await prisma.product.findFirst({
      where: { venueId },
      select: { name: true, price: true, cost: true, inventory: { select: { currentStock: true } } },
    }),
    insumo: await prisma.rawMaterial.findFirst({
      where: { venueId },
      select: { name: true, currentStock: true, costPerUnit: true, avgCostPerUnit: true },
    }),
    lotes: await prisma.stockBatch.findMany({
      where: { venueId },
      orderBy: { receivedDate: 'asc' },
      select: { initialQuantity: true, remainingQuantity: true, costPerUnit: true, status: true },
    }),
    insumos: await prisma.rawMaterialMovement.findMany({
      where: { venueId },
      orderBy: { createdAt: 'asc' },
      select: { type: true, quantity: true, costImpact: true, newStock: true },
    }),
    piezas: await prisma.inventoryMovement.findMany({
      where: { inventory: { venueId } },
      orderBy: { createdAt: 'asc' },
      select: { type: true, quantity: true, unitCost: true, newStock: true },
    }),
  }
  return { n, pasos, queda: JSON.parse(JSON.stringify(queda)) }
}

it('🔴 los dos inventarios quedan iguales, al centavo', async () => {
  const con = await operar(true)
  const sin = await operar(false)
  expect(con.pasos.filter(p => !p.includes(' 20'))).toEqual([])
  expect(sin.pasos).toEqual(con.pasos)
  expect(sin.queda).toEqual(con.queda)
  expect(con.queda.producto).toMatchObject({ name: 'Agua mineral', cost: '17.53' })
  expect(con.queda.insumos.length).toBeGreaterThan(2)

  // Y quien no ve costos no los leyó ni los puede cambiar.
  const { n } = sin
  expect((await n.leido(`/products/${n.producto.id}`)).data).toMatchObject({ name: 'Agua mineral', cost: null })
  expect(await n.pedir('put', `/products/${n.producto.id}`, { cost: 1 })).toContain(' 403 ')
  expect(await n.pedir('put', `/inventory/raw-materials/${n.insumo.id}`, { costPerUnit: 1 })).toContain(' 403 ')
  expect(await prisma.product.findUnique({ where: { id: n.producto.id }, select: { cost: true } })).toEqual({
    cost: expect.objectContaining(con.n.producto.cost as object),
  })
})
