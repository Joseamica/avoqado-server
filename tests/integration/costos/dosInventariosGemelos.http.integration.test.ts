/**
 * hz:e255fb63:D1 · Dos negocios iguales. En uno opera quien ve costos y su pantalla los manda de regreso; en el otro, quien no los ve y su
 * pantalla manda lo que recibió: vacío. Después de las mismas operaciones los dos inventarios quedan idénticos, al centavo.
 */
import { randomUUID } from 'crypto'
import request from 'supertest'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'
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
  // La sucursal que recibe el traslado.
  const tienda = await prisma.venue.create({
    data: {
      organizationId: org.id,
      name: `T${RUN}`,
      slug: `gt-${RUN}`,
      seatCapExempt: true,
      status: 'TRIAL',
      timezone: 'America/Mexico_City',
    },
  })
  await prisma.staffVenue.create({ data: { staffId: persona.id, venueId: tienda.id, role: StaffRole.MANAGER, active: true } })
  // El permiso todavía no está en el catálogo (etapa A): se pone a mano (Codex r1 #4: sin esto los dos gerentes eran el mismo).
  const exactPermissions = [...permisosConocidos().filter(p => p !== PERMISO_VER_COSTOS), ...(ve ? [PERMISO_VER_COSTOS] : [])]
  await prisma.venueRolePermission.createMany({
    data: [venueId, tienda.id].map(id => ({ venueId: id, role: 'MANAGER' as const, modifiedBy: persona.id, exactPermissions })),
  })
  const enLaTienda = await prisma.rawMaterial.create({
    data: {
      ...{ venueId: tienda.id, name: 'Leche', sku: 'LE', category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME' },
      ...{ currentStock: 0, minimumStock: 5, reorderPoint: 10, costPerUnit: 11, avgCostPerUnit: 11 },
    },
  })
  const insumo = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: 'Leche', sku: 'LE', category: 'DAIRY', unit: 'LITER', unitType: 'VOLUME' },
      ...{ producedInHouse: true, currentStock: 80, minimumStock: 5, reorderPoint: 10, costPerUnit: 13.57, avgCostPerUnit: 13.57 },
      batches: {
        create: {
          ...{ venueId, batchNumber: 'L1', initialQuantity: 80, remainingQuantity: 80, unit: 'LITER', costPerUnit: 13.57 },
          receivedDate: new Date(Date.now() - 86_400_000),
          remainingValue: 1085.6,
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
  const latte = await prisma.product.create({
    data: {
      ...{ venueId, categoryId: categoria.id, name: 'Latte', sku: 'LA', price: 100, trackInventory: true, inventoryMethod: 'RECIPE' },
      recipe: {
        create: {
          ...{ portionYield: 1, totalCost: 13.57 },
          lines: { create: { rawMaterialId: insumo.id, quantity: 1, unit: 'LITER', costPerServing: 13.57 } },
        },
      },
    },
  })
  const proveedor = await prisma.supplier.create({ data: { venueId, name: 'Lechería' } })
  const ordenDe = (numero: string, cantidad: number, precio: number) =>
    prisma.purchaseOrder.create({
      data: {
        ...{ venueId, supplierId: proveedor.id, orderNumber: numero, orderDate: new Date(), status: 'CONFIRMED', createdBy: persona.id },
        ...{ subtotal: cantidad * precio, total: cantidad * precio, taxAmount: 0 },
        items: {
          create: { rawMaterialId: insumo.id, quantityOrdered: cantidad, unit: 'LITER', unitPrice: precio, total: cantidad * precio },
        },
      },
      include: { items: true },
    })
  const orden = await ordenDe('OC-1', 10, 19.37)
  const deUnJalon = await ordenDe('OC-2', 4, 21.91)
  // Por cajas y pesada en la báscula: su costo sale de lo que pesó.
  const huevo = await prisma.rawMaterial.create({
    data: {
      ...{ venueId, name: 'Huevo', sku: 'HU', category: 'DAIRY', unit: 'KILOGRAM', unitType: 'WEIGHT' },
      ...{ currentStock: 0, minimumStock: 0, reorderPoint: 0, costPerUnit: 34, avgCostPerUnit: 34 },
    },
  })
  const porCajas = await prisma.purchaseOrder.create({
    data: {
      ...{ venueId, supplierId: proveedor.id, orderNumber: 'OC-3', orderDate: new Date(), status: 'CONFIRMED', createdBy: persona.id },
      ...{ subtotal: 1496, taxRate: 0, taxAmount: 0, total: 1496 },
      items: {
        create: {
          ...{ rawMaterialId: huevo.id, quantityOrdered: 2, unit: 'KILOGRAM', unitPrice: 748, total: 1496 },
          ...{ presentationName: 'Caja', presentationFactor: 22 },
        },
      },
    },
    include: { items: true },
  })
  const token = generateAccessToken(persona.id, org.id, venueId, StaffRole.MANAGER)
  const base = `/api/v1/dashboard/venues/${venueId}`
  let folio = 0
  let ultimo: any
  const pedir = async (metodo: 'post' | 'put', ruta: string, cuerpo: object) => {
    const deLaTablet = ruta.startsWith('/mobile') && `/api/v1/mobile/venues/${venueId}${ruta.slice(7)}`
    const agente = request(app)
    const r = await agente[metodo](deLaTablet || (ruta.startsWith('/api') ? ruta : base + ruta))
      .set({ Authorization: `Bearer ${token}`, 'Idempotency-Key': `${RUN}-${++folio}` })
      .send(cuerpo)
    ultimo = r.body?.data
    return [ruta.replace(/c[a-z0-9]{24}/g, ':id'), r.status, r.status >= 400 ? r.body?.message : ''].join(' ')
  }
  const leido = async (ruta: string) =>
    (
      await request(app)
        .get(base + ruta)
        .set('Authorization', `Bearer ${token}`)
    ).body
  const trasladar = async () => {
    const pasos = [
      await pedir('post', '/inventory/inter-venue-transfers', {
        ...{ mode: 'PUSH', sourceVenueId: venueId, destinationVenueId: tienda.id },
        items: [{ sourceRawMaterialId: insumo.id, destinationRawMaterialId: enLaTienda.id, quantity: 7 }],
      }),
    ]
    const { id } = ultimo
    const paso = async (que: string, donde: string) => {
      const t = await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id }, include: { items: true } })
      return pedir('post', `/api/v1/dashboard/venues/${donde}/inventory/inter-venue-transfers/${id}/${que}`, {
        expectedVersion: t.version,
        ...(que === 'approve' ? {} : { items: [{ itemId: t.items[0].id, quantity: 7 }] }),
      })
    }
    if ((await prisma.interVenueTransfer.findUniqueOrThrow({ where: { id } })).status === 'REQUESTED')
      pasos.push(await paso('approve', venueId))
    return [...pasos, await paso('dispatch', venueId), await paso('receive', tienda.id)]
  }
  /** Una venta en efectivo de una pieza y de una receta: gasta el lote y congela lo que costó. */
  const vender = async () => {
    const pasos = [
      await pedir('post', '/mobile/orders', {
        ...{ staffId: persona.id, orderType: 'TAKEOUT' },
        items: [producto.id, latte.id].map(productId => ({ productId, quantity: 1 })),
      }),
    ]
    const orden = await prisma.order.findFirstOrThrow({ where: { venueId }, select: { id: true, total: true } })
    pasos.push(await pedir('post', `/mobile/orders/${orden.id}/pay`, { amount: Number(orden.total) * 100, tip: 0, method: 'CASH' }))
    // El inventario se descuenta después de cobrar.
    for (let i = 0; i < 100; i++) {
      if (await prisma.rawMaterialMovement.count({ where: { venueId, type: 'USAGE' } })) break
      await new Promise(listo => setTimeout(listo, 100))
    }
    return pasos
  }
  return {
    venueId,
    tiendaId: tienda.id,
    trasladar,
    vender,
    insumo,
    producto,
    orden,
    deUnJalon,
    porCajas,
    pedir,
    leido,
    costo: (n: number) => (ve ? n : null),
  }
}

async function operar(ve: boolean) {
  const n = await negocio(ve)
  const pasos = [
    await n.pedir('put', `/products/${n.producto.id}`, { name: 'Agua mineral', price: 120, cost: n.costo(17.53) }),
    await n.pedir('put', `/inventory/raw-materials/${n.insumo.id}`, { name: 'Leche entera', costPerUnit: n.costo(13.57) }),
    await n.pedir('post', `/inventory/purchase-orders/${n.orden.id}/receive`, {
      receivedDate: new Date().toISOString(),
      items: [{ purchaseOrderItemId: n.orden.items[0].id, quantityReceived: 3, quantityReceivedBefore: 0 }],
    }),
    await n.pedir('post', `/mobile/purchase-orders/${n.orden.id}/receive`, {
      items: [{ purchaseOrderItemId: n.orden.items[0].id, receivedQuantity: 5, quantityReceivedBefore: 3 }],
    }),
    await n.pedir('post', `/inventory/purchase-orders/${n.deUnJalon.id}/receive-all`, {}),
    await n.pedir('post', `/inventory/purchase-orders/${n.porCajas.id}/receive-weighed-delivery`, {
      items: [
        {
          ...{ itemId: n.porCajas.items[0].id, receivedQuantity: 2, quantityReceivedBefore: 0 },
          pesadas: [{ empaques: 2, bruto: 47.3, empaqueVacio: 4, nota: 43 }],
        },
      ],
    }),
    await n.pedir('post', `/inventory/raw-materials/${n.insumo.id}/adjust-stock`, { quantity: -4, type: 'ADJUSTMENT', reason: 'Conteo' }),
    await n.pedir('post', `/inventory/raw-materials/${n.insumo.id}/adjust-stock`, { quantity: 2, type: 'COUNT', reason: 'Conteo' }),
    await n.pedir('post', `/inventory/products/${n.producto.id}/adjust-stock`, { quantity: -3, type: 'LOSS', reason: 'Se rompió' }),
    await n.pedir('post', `/inventory/products/${n.producto.id}/adjust-stock`, { quantity: 1, type: 'COUNT', reason: 'Conteo' }),
    await n.pedir('post', '/inventory/production', {
      idempotencyKey: `prod-${n.venueId}`,
      items: [{ rawMaterialId: n.insumo.id, quantity: 6, lastSeenProductionRunId: null }],
    }),
    await n.pedir('post', '/mobile/inventory/waste', {
      ...{ itemType: 'RAW_MATERIAL', itemId: n.insumo.id, quantity: 3, unit: 'LITER', reasonCode: 'SPOILED' },
      idempotencyKey: randomUUID(),
    }),
    ...(await n.trasladar()),
    ...(await n.vender()),
  ]
  const { venueId } = n
  const queda = {
    producto: await prisma.product.findFirst({
      where: { id: n.producto.id },
      select: { name: true, price: true, cost: true, inventory: { select: { currentStock: true } } },
    }),
    insumo: await prisma.rawMaterial.findFirst({
      where: { id: n.insumo.id },
      select: { name: true, currentStock: true, costPerUnit: true, avgCostPerUnit: true },
    }),
    lotes: await prisma.stockBatch.findMany({
      where: { venueId },
      orderBy: { receivedDate: 'asc' },
      // `remainingValue`: el dinero que le queda al lote, aparte de su costo por unidad (Codex r2 #3).
      select: { initialQuantity: true, remainingQuantity: true, costPerUnit: true, status: true, remainingValue: true, priceMissing: true },
    }),
    insumos: await prisma.rawMaterialMovement.findMany({
      where: { venueId },
      orderBy: { createdAt: 'asc' },
      select: { type: true, quantity: true, costImpact: true, newStock: true },
    }),
    tienda: await prisma.stockBatch.findMany({
      where: { venueId: n.tiendaId },
      select: { initialQuantity: true, remainingQuantity: true, costPerUnit: true, remainingValue: true },
    }),
    piezas: await prisma.inventoryMovement.findMany({
      where: { inventory: { venueId } },
      orderBy: { createdAt: 'asc' },
      select: { type: true, quantity: true, unitCost: true, newStock: true },
    }),
  }
  return { n, pasos, queda: JSON.parse(JSON.stringify(queda)) }
}

// Como en producción: cada lote guarda su dinero.
beforeAll(() => ponerModoDeLotes(new Date()))
afterAll(() => ponerModoDeLotes(null))

it('🔴 los dos inventarios quedan iguales, al centavo', async () => {
  const con = await operar(true)
  const sin = await operar(false)
  expect(con.pasos.filter(p => !p.includes(' 20'))).toEqual([])
  expect(sin.pasos).toEqual(con.pasos)
  expect(sin.queda).toEqual(con.queda)
  expect(con.queda.producto).toMatchObject({ name: 'Agua mineral', cost: '17.53' })
  expect(con.queda.insumos.map((m: { type: string }) => m.type)).toEqual(
    expect.arrayContaining(['PURCHASE', 'SPOILAGE', 'TRANSFER_OUT', 'USAGE']),
  )
  // Las cuatro formas de recibir sí metieron mercancía: 3 + 5 + 4 litros, y 43 kilos pesados.
  const entro = con.queda.insumos
    .filter((m: { type: string }) => m.type === 'PURCHASE')
    .map((m: { quantity: string }) => Number(m.quantity))
  expect(entro).toEqual([3, 5, 4, 43])
  expect(con.queda.piezas.map((m: { type: string }) => m.type)).toContain('SALE')
  expect(con.queda.lotes.filter((l: { remainingValue: unknown }) => l.remainingValue === null)).toEqual([])
  expect(con.queda.tienda.length).toBeGreaterThan(0)

  // Cada gerente es quien dice ser.
  expect((await con.n.leido(`/products/${con.n.producto.id}`)).data).toMatchObject({ cost: expect.anything() })
  // Y quien no ve costos no los leyó ni los puede cambiar.
  const { n } = sin
  expect((await n.leido(`/products/${n.producto.id}`)).data).toMatchObject({ name: 'Agua mineral', cost: null })
  expect(await n.pedir('put', `/products/${n.producto.id}`, { cost: 1 })).toContain(' 403 ')
  expect(await n.pedir('put', `/inventory/raw-materials/${n.insumo.id}`, { costPerUnit: 1 })).toContain(' 403 ')
  expect(await prisma.product.findUnique({ where: { id: n.producto.id }, select: { cost: true } })).toEqual({
    cost: expect.objectContaining(con.n.producto.cost as object),
  })
})
