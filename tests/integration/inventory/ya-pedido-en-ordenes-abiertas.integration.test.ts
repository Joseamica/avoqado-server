import prisma from '@/utils/prismaClient'
import { Decimal } from '@prisma/client/runtime/library'
import type { PurchaseOrderItemStatus, PurchaseOrderStatus, Unit } from '@prisma/client'
import {
  FOLIOS_POR_ARTICULO,
  MAX_ARTICULOS_YA_PEDIDOS,
  RENGLONES_POR_ARTICULO,
  pedidoEnOrdenesAbiertas,
} from '@/services/dashboard/purchaseOrderOnOrder.service'

// D54 (hz:77bc0e80:D54). Antes: nada decía que un insumo ya venía en otra orden abierta; el comprador armaba otra a mano y el
// proveedor recibía dos pedidos. Aquí se prueba contra Postgres qué cuenta como «ya pedido» y qué no.
describe('D54 · lo que ya está pedido en órdenes abiertas, por artículo', () => {
  type Renglon = {
    rawMaterialId?: string
    productId?: string
    pedido: number
    recibido?: number
    unit?: Unit
    presentacion?: string
    estado?: PurchaseOrderItemStatus
  }
  let folio = 0

  afterAll(async () => {
    await prisma.$disconnect()
  })

  async function sucursal() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D54 ${sufijo}`, email: `d54-${sufijo}@example.invalid`, phone: '5550000000', type: 'RESTAURANT' },
    })
    const venue = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `D54 ${sufijo}`,
        slug: `d54-${sufijo}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
        address: 'Dirección de QA',
        status: 'ACTIVE',
      },
    })
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor D54 ${sufijo}` } })
    const insumo = (nombre: string) =>
      prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `${nombre} ${sufijo}`,
          sku: `D54-${nombre}-${sufijo}`.slice(0, 60),
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(0),
          costPerUnit: new Decimal(10),
          avgCostPerUnit: new Decimal(10),
        },
      })
    return { venueId: venue.id, supplierId: supplier.id, sufijo, insumo }
  }

  /** Una orden con sus renglones; `haceMinutos` la hace más vieja (el aviso enseña primero las más nuevas). */
  async function orden(s: { venueId: string; supplierId: string }, status: PurchaseOrderStatus, renglones: Renglon[], haceMinutos = 0) {
    folio += 1
    const cuando = new Date(Date.now() - haceMinutos * 60_000)
    return prisma.purchaseOrder.create({
      data: {
        venueId: s.venueId,
        supplierId: s.supplierId,
        orderNumber: `OC-D54-${folio}`,
        status,
        orderDate: cuando,
        createdAt: cuando,
        subtotal: new Decimal(0),
        total: new Decimal(0),
        items: {
          create: renglones.map(r => ({
            rawMaterialId: r.rawMaterialId ?? null,
            productId: r.productId ?? null,
            quantityOrdered: new Decimal(r.pedido),
            quantityReceived: new Decimal(r.recibido ?? 0),
            unit: r.unit ?? 'KILOGRAM',
            presentationName: r.presentacion ?? null,
            presentationFactor: r.presentacion ? new Decimal(12) : null,
            receiveStatus: r.estado ?? 'PENDING',
            unitPrice: new Decimal(10),
            total: new Decimal(0),
          })),
        },
      },
    })
  }

  it('🔴 una orden enviada con 30 kg y un borrador salen con su estado; la enviada va primero aunque sea más vieja', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    const enviada = await orden(s, 'SENT', [{ rawMaterialId: cafe.id, pedido: 30 }], 10)
    const borrador = await orden(s, 'DRAFT', [{ rawMaterialId: cafe.id, pedido: 5 }])

    const [articulo, ...resto] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id] })

    expect(resto).toEqual([])
    expect(articulo).toMatchObject({ rawMaterialId: cafe.id, productId: null, totalDeOrdenes: 2 })
    expect(articulo.ordenes).toEqual([
      { id: enviada.id, orderNumber: enviada.orderNumber, status: 'SENT', pendiente: 30, unit: 'KILOGRAM', presentationName: null },
      { id: borrador.id, orderNumber: borrador.orderNumber, status: 'DRAFT', pendiente: 5, unit: 'KILOGRAM', presentationName: null },
    ])
  })

  it('🔴 recibida en parte: sólo cuenta lo que falta por llegar', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    await orden(s, 'PARTIAL', [{ rawMaterialId: cafe.id, pedido: 30, recibido: 12.5, estado: 'RECEIVED' }])

    const [articulo] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id] })

    expect(articulo.ordenes).toEqual([expect.objectContaining({ status: 'PARTIAL', pendiente: 17.5 })])
  })

  it('🔴 no avisa de lo que ya no viene: recibida, cancelada, rechazada, renglón dañado, «no se tramitará» o ya completo', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    await orden(s, 'RECEIVED', [{ rawMaterialId: cafe.id, pedido: 30, recibido: 30, estado: 'RECEIVED' }])
    await orden(s, 'CANCELLED', [{ rawMaterialId: cafe.id, pedido: 30 }])
    await orden(s, 'REJECTED', [{ rawMaterialId: cafe.id, pedido: 30 }])
    await orden(s, 'PARTIAL', [
      { rawMaterialId: cafe.id, pedido: 30, estado: 'DAMAGED' },
      { rawMaterialId: cafe.id, pedido: 30, estado: 'NOT_PROCESSED' },
      { rawMaterialId: cafe.id, pedido: 30, recibido: 30, estado: 'RECEIVED' },
    ])

    expect(await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id] })).toEqual([])
  })

  it('🔴 nunca enseña folios de otra sucursal, ni preguntando desde la otra por ese insumo', async () => {
    const mia = await sucursal()
    const otra = await sucursal()
    const cafe = await mia.insumo('Cafe')
    await orden(otra, 'SENT', [{ rawMaterialId: cafe.id, pedido: 30 }])

    expect(await pedidoEnOrdenesAbiertas(mia.venueId, { rawMaterialIds: [cafe.id] })).toEqual([])

    const propia = await orden(mia, 'SENT', [{ rawMaterialId: cafe.id, pedido: 8 }])
    const [desdeLaOtra] = await pedidoEnOrdenesAbiertas(otra.venueId, { rawMaterialIds: [cafe.id] })
    expect(desdeLaOtra.ordenes.map(o => o.id)).not.toContain(propia.id)
  })

  it('🔴 al editar una orden no avisa de ella misma', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    const laMia = await orden(s, 'DRAFT', [{ rawMaterialId: cafe.id, pedido: 5 }])
    const otra = await orden(s, 'SENT', [{ rawMaterialId: cafe.id, pedido: 30 }], 5)

    const [articulo] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id], excludeOrderId: laMia.id })

    expect(articulo.ordenes.map(o => o.id)).toEqual([otra.id])
    expect(articulo.totalDeOrdenes).toBe(1)
  })

  it('🔴 un producto de reventa sale por su productId, y no se mezcla con un insumo', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    const cat = await prisma.menuCategory.create({ data: { venueId: s.venueId, name: 'Cat', slug: `d54-${s.sufijo}` } })
    const refresco = await prisma.product.create({
      data: { venueId: s.venueId, categoryId: cat.id, name: 'Refresco', sku: `D54-P-${s.sufijo}`.slice(0, 60), price: '25.00' },
    })
    await orden(s, 'CONFIRMED', [
      { productId: refresco.id, pedido: 24, unit: 'PIECE' },
      { rawMaterialId: cafe.id, pedido: 30 },
    ])

    const soloProducto = await pedidoEnOrdenesAbiertas(s.venueId, { productIds: [refresco.id] })
    expect(soloProducto).toHaveLength(1)
    expect(soloProducto[0]).toMatchObject({ rawMaterialId: null, productId: refresco.id, totalDeOrdenes: 1 })
    expect(soloProducto[0].ordenes[0]).toMatchObject({ pendiente: 24, unit: 'PIECE', status: 'CONFIRMED' })

    const losDos = await pedidoEnOrdenesAbiertas(s.venueId, { productIds: [refresco.id], rawMaterialIds: [cafe.id] })
    expect(losDos.map(a => a.rawMaterialId ?? a.productId).sort()).toEqual([cafe.id, refresco.id].sort())
  })

  it('🔴 una orden hecha en la tablet (el producto guardado como insumo con su mismo SKU) cuenta para ese producto (Codex r3 #4)', async () => {
    const s = await sucursal()
    const otra = await sucursal()
    const sku = `D54-G-${s.sufijo}`.slice(0, 60)
    const cat = await prisma.menuCategory.create({ data: { venueId: s.venueId, name: 'Cat', slug: `d54-g-${s.sufijo}` } })
    const galleta = await prisma.product.create({ data: { venueId: s.venueId, categoryId: cat.id, name: 'Galleta', sku, price: '15.00' } })
    const comoInsumo = (venueId: string, name = 'Galleta') =>
      prisma.rawMaterial.create({
        data: {
          venueId,
          name,
          sku,
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit: 'PIECE',
          unitType: 'COUNT',
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(0),
          costPerUnit: new Decimal(0),
          avgCostPerUnit: new Decimal(0),
        },
      })
    const sombra = await comoInsumo(s.venueId)
    const deLaTablet = await orden(s, 'SENT', [{ rawMaterialId: sombra.id, pedido: 5, unit: 'PIECE' }], 10)
    const delPanel = await orden(s, 'DRAFT', [{ productId: galleta.id, pedido: 2, unit: 'PIECE' }])
    // El mismo SKU en OTRA sucursal no cuenta.
    await orden(otra, 'SENT', [{ rawMaterialId: (await comoInsumo(otra.venueId)).id, pedido: 99, unit: 'PIECE' }])

    const [porProducto] = await pedidoEnOrdenesAbiertas(s.venueId, { productIds: [galleta.id] })
    expect(porProducto).toMatchObject({ rawMaterialId: null, productId: galleta.id, totalDeOrdenes: 2 })
    expect(porProducto.ordenes.map(o => [o.id, o.pendiente])).toEqual([
      [deLaTablet.id, 5],
      [delPanel.id, 2],
    ])

    // Un insumo DISTINTO que sólo comparte el SKU con un producto no se le atribuye (riesgo de Codex r1 #3).
    const ajena = await sucursal()
    const cat2 = await prisma.menuCategory.create({ data: { venueId: ajena.venueId, name: 'Cat', slug: `d54-h-${ajena.sufijo}` } })
    const refresco = await prisma.product.create({
      data: { venueId: ajena.venueId, categoryId: cat2.id, name: 'Refresco', sku, price: '20.00' },
    })
    await orden(ajena, 'SENT', [{ rawMaterialId: (await comoInsumo(ajena.venueId, 'Harina')).id, pedido: 40, unit: 'PIECE' }])
    expect(await pedidoEnOrdenesAbiertas(ajena.venueId, { productIds: [refresco.id] })).toEqual([])

    // Quien pregunta por el insumo mismo lo sigue viendo como insumo. Y lo que sale de cada artículo no depende de por qué
    // otros se pregunte en la misma consulta: con los dos, el producto conserva la orden de la tablet (Codex r4 #6).
    const [porInsumo] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [sombra.id] })
    expect(porInsumo).toMatchObject({ rawMaterialId: sombra.id, productId: null, totalDeOrdenes: 1 })
    const losDos = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [sombra.id], productIds: [galleta.id] })
    expect(losDos.find(a => a.rawMaterialId === sombra.id)).toEqual(porInsumo)
    expect(losDos.find(a => a.productId === galleta.id)).toEqual(porProducto)
    expect(losDos).toHaveLength(2)

    // Eliminar del catálogo ese insumo no cierra su orden: la mercancía sigue por llegar y el producto la sigue viendo (Codex r5 #7).
    await prisma.rawMaterial.update({ where: { id: sombra.id }, data: { deletedAt: new Date() } })
    expect(await pedidoEnOrdenesAbiertas(s.venueId, { productIds: [galleta.id] })).toEqual([porProducto])
  })

  it('🔴 con más órdenes que el tope enseña las más nuevas y dice cuántas son en total', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    for (let k = 0; k < FOLIOS_POR_ARTICULO + 2; k++) await orden(s, 'SENT', [{ rawMaterialId: cafe.id, pedido: k + 1 }], k)

    const [articulo] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id] })

    expect(articulo.totalDeOrdenes).toBe(FOLIOS_POR_ARTICULO + 2)
    expect(articulo.ordenes.map(o => o.pendiente)).toEqual([1, 2, 3])
  })

  it('🔴 tres borradores nuevos no tapan una orden que ya se envió', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    const enviada = await orden(s, 'SENT', [{ rawMaterialId: cafe.id, pedido: 30 }], 60)
    for (let k = 0; k < FOLIOS_POR_ARTICULO; k++) await orden(s, 'DRAFT', [{ rawMaterialId: cafe.id, pedido: 1 }], k)

    const [articulo] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id] })

    expect(articulo.ordenes[0].id).toBe(enviada.id)
    expect(articulo.totalDeOrdenes).toBe(FOLIOS_POR_ARTICULO + 1)
  })

  it('🔴 cada orden con su unidad: dos renglones iguales se suman, una presentación distinta va aparte', async () => {
    const s = await sucursal()
    const cafe = await s.insumo('Cafe')
    await orden(s, 'SENT', [
      { rawMaterialId: cafe.id, pedido: 10 },
      { rawMaterialId: cafe.id, pedido: 5.5 },
      { rawMaterialId: cafe.id, pedido: 2, unit: 'PIECE', presentacion: 'Caja' },
    ])

    const [articulo] = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: [cafe.id] })

    expect(articulo.totalDeOrdenes).toBe(1)
    expect(articulo.ordenes.map(o => [o.pendiente, o.unit, o.presentationName])).toEqual(
      expect.arrayContaining([
        [15.5, 'KILOGRAM', null],
        [2, 'PIECE', 'Caja'],
      ]),
    )
    expect(articulo.ordenes).toHaveLength(2)
  })

  it('🔴 con 100 artículos y muchas presentaciones por orden, NINGÚN artículo se queda sin aviso (Codex r2 #1)', async () => {
    // Antes un tope global cortaba la respuesta a 1,200 renglones ordenados por artículo: con 100 × 3 órdenes × 5
    // presentaciones (1,500), los últimos 20 artículos salían sin aviso. Ahora el tope es por artículo.
    const s = await sucursal()
    await prisma.rawMaterial.createMany({
      data: Array.from({ length: MAX_ARTICULOS_YA_PEDIDOS }, (_, k) => ({
        venueId: s.venueId,
        name: `Insumo ${k} ${s.sufijo}`,
        sku: `D54-M${k}-${s.sufijo}`.slice(0, 60),
        category: 'OTHER' as const,
        currentStock: new Decimal(0),
        unit: 'KILOGRAM' as const,
        unitType: 'WEIGHT' as const,
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(0),
        costPerUnit: new Decimal(10),
        avgCostPerUnit: new Decimal(10),
      })),
    })
    const insumos = await prisma.rawMaterial.findMany({ where: { venueId: s.venueId }, select: { id: true }, take: 200 })
    expect(insumos).toHaveLength(MAX_ARTICULOS_YA_PEDIDOS)
    const presentaciones = ['Caja', 'Costal', 'Cubeta', 'Tarima', 'Bolsa']
    for (const haceMinutos of [30, 20, 10]) {
      const po = await orden(s, 'SENT', [], haceMinutos)
      await prisma.purchaseOrderItem.createMany({
        data: insumos.flatMap(i =>
          presentaciones.map(presentationName => ({
            purchaseOrderId: po.id,
            rawMaterialId: i.id,
            quantityOrdered: new Decimal(2),
            quantityReceived: new Decimal(0),
            unit: 'KILOGRAM' as const,
            presentationName,
            presentationFactor: new Decimal(12),
            unitPrice: new Decimal(10),
            total: new Decimal(0),
          })),
        ),
      })
    }

    const articulos = await pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: insumos.map(i => i.id) })

    expect(articulos).toHaveLength(MAX_ARTICULOS_YA_PEDIDOS)
    for (const a of articulos) {
      expect(a.totalDeOrdenes).toBe(3)
      // Lo que no cabe se cuenta: el aviso dice «y N órdenes más» con `totalDeOrdenes` menos las que sí se enseñan.
      expect(a.ordenes).toHaveLength(RENGLONES_POR_ARTICULO)
      expect(new Set(a.ordenes.map(o => o.id)).size).toBe(3)
    }
  })

  it('sin artículos no consulta; con más de los permitidos se rechaza en español', async () => {
    const s = await sucursal()
    expect(await pedidoEnOrdenesAbiertas(s.venueId, {})).toEqual([])
    const muchos = Array.from({ length: MAX_ARTICULOS_YA_PEDIDOS + 1 }, (_, k) => `c${String(k).padStart(24, '0')}`)
    await expect(pedidoEnOrdenesAbiertas(s.venueId, { rawMaterialIds: muchos })).rejects.toThrow(/a la vez/)
  })
})
