/**
 * «Cerrar lo que falta» en una orden de compra (hz:5e629f81:D1), contra Postgres real.
 *
 * COMPRAS pide 10 kg de harina ($34) y 5 kg de azúcar ($20) con IVA 16 % ($510.40); llegan 9 kg de harina y el proveedor avisa que
 * lo demás ya no viene. Antes la orden se quedaba «Parcial» para siempre (o se cancelaba con la mercancía dentro). Ahora lo pedido baja
 * a lo que llegó, el total a $354.96, la orden queda «Recibida» y lo pedido al principio se guarda aparte.
 */
import { randomUUID } from 'node:crypto'
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import {
  cancelPurchaseOrder,
  cerrarLoQueFalta,
  updatePurchaseOrder,
  type VistaPreviaDelCierre,
} from '@/services/dashboard/purchaseOrder.service'
import { receiveStock, updateStatus } from '@/services/mobile/purchase-order.mobile.service'
import { findReorderBlockers } from '@/services/dashboard/autoReorder.service'
import { getSupplierPerformance } from '@/services/dashboard/supplier.service'

jest.setTimeout(60_000)

const D = (n: number | string) => new Prisma.Decimal(n)
let folio = 0

afterAll(async () => {
  await prisma.$disconnect()
})

async function escenario(opciones: { status?: PurchaseOrderStatus; recibidoHarina?: number; cabeceraDelCfdi?: boolean } = {}) {
  const s = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
  const org = await prisma.organization.create({
    data: { name: `Cerrar ${s}`, email: `cerrar-${s}@example.invalid`, phone: '5550000000', type: 'RESTAURANT' },
  })
  const venue = await prisma.venue.create({
    data: {
      organizationId: org.id,
      name: `Cerrar ${s}`,
      slug: `cerrar-${s}`,
      timezone: 'America/Mexico_City',
      currency: 'MXN',
      address: 'Dirección de QA',
      status: 'ACTIVE',
    },
  })
  const staff = await prisma.staff.create({ data: { email: `staff-${s}@example.invalid`, firstName: 'QA', lastName: 'Compras' } })
  const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${s}`, taxId: 'AAA010101AAA' } })
  const insumo = (nombre: string, stock: number) =>
    prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `${nombre} ${s}`,
        sku: `CERRAR-${nombre}-${s}`.slice(0, 60),
        category: 'OTHER',
        currentStock: D(stock),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: D(0),
        reorderPoint: D(0),
        costPerUnit: D(10),
        avgCostPerUnit: D(10),
      },
    })
  const recibido = opciones.recibidoHarina ?? 9
  const harina = await insumo('Harina', recibido)
  const azucar = await insumo('Azucar', 0)
  folio += 1
  const po = await prisma.purchaseOrder.create({
    data: {
      venueId: venue.id,
      supplierId: supplier.id,
      orderNumber: `OC-CERRAR-${folio}-${s}`.slice(0, 60),
      status: opciones.status ?? PurchaseOrderStatus.PARTIAL,
      orderDate: new Date(),
      createdInDashboard: true,
      subtotal: D(440),
      taxRate: D(opciones.cabeceraDelCfdi ? 0 : 0.16),
      taxAmount: D('70.40'),
      total: D('510.40'),
      items: {
        create: [
          {
            rawMaterialId: harina.id,
            quantityOrdered: D(10),
            quantityReceived: D(recibido),
            unit: 'KILOGRAM',
            unitPrice: D(34),
            total: D(340),
            receiveStatus: recibido > 0 ? PurchaseOrderItemStatus.RECEIVED : PurchaseOrderItemStatus.PENDING,
          },
          {
            rawMaterialId: azucar.id,
            quantityOrdered: D(5),
            quantityReceived: D(0),
            unit: 'KILOGRAM',
            unitPrice: D(20),
            total: D(100),
            receiveStatus: PurchaseOrderItemStatus.PENDING,
          },
        ],
      },
    },
    include: { items: true },
  })
  const renglonDe = (rawMaterialId: string) => po.items.find(i => i.rawMaterialId === rawMaterialId)!
  return {
    venueId: venue.id,
    staffId: staff.id,
    supplierId: supplier.id,
    poId: po.id,
    version: po.updatedAt.toISOString(),
    harina,
    azucar,
    renglonHarina: renglonDe(harina.id).id,
    renglonAzucar: renglonDe(azucar.id).id,
  }
}

const leerOrden = (id: string) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } })
const bitacoras = (poId: string) => prisma.activityLog.count({ where: { entityId: poId, action: 'PURCHASE_ORDER_REMAINDER_CLOSED' } })

describe('«Cerrar lo que falta» (hz:5e629f81:D1)', () => {
  it('la vista previa dice $510.40 → $354.96 y no escribe nada', async () => {
    const e = await escenario()
    const antes = await leerOrden(e.poId)

    const r = (await cerrarLoQueFalta(e.venueId, e.poId, {
      itemIds: [e.renglonHarina, e.renglonAzucar],
      version: e.version,
      dryRun: true,
    })) as { vistaPrevia: VistaPreviaDelCierre }

    expect(r.vistaPrevia.totalAntes).toBe(510.4)
    expect(r.vistaPrevia.totalDespues).toBe(354.96)
    expect(r.vistaPrevia.renglones.find(x => x.id === e.renglonHarina)).toMatchObject({ pedido: 10, recibido: 9, cerrado: 1 })
    expect(await leerOrden(e.poId)).toEqual(antes)
  })

  it('cierra: harina 9 de 9 (original 10), azúcar «No se tramitará», $354.96, «Recibida», bitácora y existencias iguales', async () => {
    const e = await escenario()
    const lotesAntes = await prisma.stockBatch.count({ where: { venueId: e.venueId } })

    await cerrarLoQueFalta(
      e.venueId,
      e.poId,
      { itemIds: [e.renglonHarina, e.renglonAzucar], version: e.version, operationId: randomUUID() },
      e.staffId,
    )

    const po = await leerOrden(e.poId)
    const harina = po.items.find(i => i.id === e.renglonHarina)!
    const azucar = po.items.find(i => i.id === e.renglonAzucar)!
    expect(harina).toMatchObject({ quantityOrdered: D(9), quantityOrderedOriginal: D(10), total: D(306), receiveStatus: 'RECEIVED' })
    expect(azucar).toMatchObject({ quantityOrdered: D(0), quantityOrderedOriginal: D(5), total: D(0), receiveStatus: 'NOT_PROCESSED' })
    expect(po).toMatchObject({ subtotal: D(306), taxAmount: D('48.96'), total: D('354.96'), status: 'RECEIVED' })
    expect(await bitacoras(e.poId)).toBe(1)
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: e.harina.id } })).currentStock).toEqual(D(9))
    expect(await prisma.stockBatch.count({ where: { venueId: e.venueId } })).toBe(lotesAntes)
  })

  it('el mismo número con el mismo cuerpo no cierra dos veces; con otro cuerpo, 409', async () => {
    const e = await escenario()
    const operationId = randomUUID()
    const cuerpo = { itemIds: [e.renglonHarina, e.renglonAzucar], version: e.version, operationId }

    const primero = (await cerrarLoQueFalta(e.venueId, e.poId, cuerpo, e.staffId)) as { id: string }
    const repetido = (await cerrarLoQueFalta(e.venueId, e.poId, cuerpo, e.staffId)) as { id: string }

    expect(repetido.id).toBe(primero.id)
    expect(await bitacoras(e.poId)).toBe(1)
    await expect(cerrarLoQueFalta(e.venueId, e.poId, { ...cuerpo, itemIds: [e.renglonHarina] }, e.staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_OPERATION_CONFLICT',
    })
  })

  it('con una versión vieja contesta «cambió» y no escribe nada', async () => {
    const e = await escenario()
    const antes = await leerOrden(e.poId)
    await expect(
      cerrarLoQueFalta(e.venueId, e.poId, {
        itemIds: [e.renglonHarina],
        version: new Date(Date.now() - 60_000).toISOString(),
        operationId: randomUUID(),
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_CHANGED' })
    expect(await leerOrden(e.poId)).toEqual(antes)
  })

  it('cerrar sólo la harina deja la orden «Parcial» por el azúcar', async () => {
    const e = await escenario()
    await cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina], version: e.version, operationId: randomUUID() })
    const po = await leerOrden(e.poId)
    expect(po.status).toBe('PARTIAL')
    expect(po.total).toEqual(D('470.96'))
  })

  it('una orden sin mercancía no se cierra: se cancela', async () => {
    const e = await escenario({ status: PurchaseOrderStatus.SENT, recibidoHarina: 0 })
    await expect(
      cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina], version: e.version, operationId: randomUUID() }),
    ).rejects.toMatchObject({ statusCode: 400, message: 'Sólo se puede cerrar lo que falta de una orden que ya recibió mercancía.' })
  })

  it('una orden que otra persona ya completó dice que ya no hay nada pendiente (Codex r3 #5)', async () => {
    const e = await escenario()
    await cerrarLoQueFalta(e.venueId, e.poId, {
      itemIds: [e.renglonHarina, e.renglonAzucar],
      version: e.version,
      operationId: randomUUID(),
    })
    const version = (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: e.poId } })).updatedAt.toISOString()
    await expect(cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina], version, dryRun: true })).rejects.toMatchObject({
      statusCode: 400,
      code: 'PURCHASE_ORDER_NOTHING_TO_CLOSE',
      message: 'Esta orden ya no tiene nada pendiente por cerrar. Actualiza la página para ver su estado.',
    })
  })

  it('una orden armada desde el CFDI (tasa 0 con IVA) se niega en llano y no escribe nada', async () => {
    const e = await escenario({ cabeceraDelCfdi: true })
    const antes = await leerOrden(e.poId)
    await expect(
      cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina], version: e.version, operationId: randomUUID() }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'PURCHASE_ORDER_HEADER_NOT_DERIVABLE' })
    expect(await leerOrden(e.poId)).toEqual(antes)
  })

  it('dos cierres a la vez con la misma versión: uno gana, el otro «cambió»', async () => {
    const e = await escenario()
    const resultados = await Promise.allSettled([
      cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina], version: e.version, operationId: randomUUID() }),
      cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina], version: e.version, operationId: randomUUID() }),
    ])
    expect(resultados.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const perdio = resultados.find(r => r.status === 'rejected') as PromiseRejectedResult
    expect(perdio.reason).toMatchObject({ statusCode: 409 })
    expect(await bitacoras(e.poId)).toBe(1)
  })
})

describe('la factura del proveedor ya subida se vuelve a revisar con el total nuevo (hz:5e629f81:D1)', () => {
  async function factura(e: Awaited<ReturnType<typeof escenario>>, ligadaA: string | null, matchStatus: 'PARTIAL' | 'LINES_MISMATCH') {
    return prisma.purchaseOrderInvoice.create({
      data: {
        purchaseOrderId: e.poId,
        venueId: e.venueId,
        supplierId: e.supplierId,
        uuid: randomUUID(),
        emisorRfc: 'AAA010101AAA',
        emisorNombre: 'Proveedor de QA',
        fechaEmision: new Date(),
        subtotalCents: 30600,
        ivaCents: 4896,
        totalCents: 35496,
        matchStatus,
        lines: {
          create: [{ descripcion: 'Harina', cantidad: D(9), valorUnitarioCents: 3400, importeCents: 30600, purchaseOrderItemId: ligadaA }],
        },
      },
    })
  }
  const cerrarTodo = (e: Awaited<ReturnType<typeof escenario>>) =>
    cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina, e.renglonAzucar], version: e.version, operationId: randomUUID() })

  it('una factura de 9 kg ligada a la harina pasa de «Parcial» a «Cuadra»', async () => {
    const e = await escenario()
    const f = await factura(e, e.renglonHarina, 'PARTIAL')
    await cerrarTodo(e)
    expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.id } })).matchStatus).toBe('MATCHED')
  })

  it('una factura que cobra el azúcar que se cerró en 0 no queda «Cuadra», aunque el total coincida (Codex r3 #1)', async () => {
    const e = await escenario()
    const f = await prisma.purchaseOrderInvoice.create({
      data: {
        purchaseOrderId: e.poId,
        venueId: e.venueId,
        supplierId: e.supplierId,
        uuid: randomUUID(),
        emisorRfc: 'AAA010101AAA',
        emisorNombre: 'Proveedor de QA',
        fechaEmision: new Date(),
        subtotalCents: 30600,
        ivaCents: 4896,
        totalCents: 35496,
        matchStatus: 'PARTIAL',
        lines: {
          create: [
            { descripcion: 'Harina', cantidad: D(6), valorUnitarioCents: 3433, importeCents: 20600, purchaseOrderItemId: e.renglonHarina },
            { descripcion: 'Azucar', cantidad: D(5), valorUnitarioCents: 2000, importeCents: 10000, purchaseOrderItemId: e.renglonAzucar },
          ],
        },
      },
    })
    await cerrarTodo(e)
    expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.id } })).matchStatus).toBe('LINES_MISMATCH')
  })

  it('una línea que no casó al subirla no se liga por importe: sigue por revisar (Codex r2 #6)', async () => {
    const e = await escenario()
    const f = await factura(e, null, 'LINES_MISMATCH')
    await cerrarTodo(e)
    const despues = await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.id }, include: { lines: true } })
    expect(despues.matchStatus).toBe('LINES_MISMATCH')
    expect(despues.lines[0].purchaseOrderItemId).toBeNull()
    expect(despues.matchNotes).toMatchObject({ orderTotalCents: 35496 })
  })
})

describe('ninguna orden con mercancía se cancela (hz:5e629f81:D1)', () => {
  it('«Cancelar orden», la transición de la tablet y el PUT contestan PURCHASE_ORDER_HAS_RECEIPTS', async () => {
    const e = await escenario()
    await expect(cancelPurchaseOrder(e.venueId, e.poId, 'ya no viene', e.staffId)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PURCHASE_ORDER_HAS_RECEIPTS',
    })
    await expect(updateStatus(e.poId, e.venueId, 'CANCELLED', e.staffId)).rejects.toMatchObject({
      code: 'PURCHASE_ORDER_HAS_RECEIPTS',
    })
    await expect(
      updatePurchaseOrder(e.venueId, e.poId, { status: PurchaseOrderStatus.CANCELLED } as never, e.staffId),
    ).rejects.toMatchObject({
      code: 'PURCHASE_ORDER_HAS_RECEIPTS',
    })
    expect((await leerOrden(e.poId)).status).toBe('PARTIAL')
  })

  it('una orden enviada sin mercancía se sigue cancelando', async () => {
    const e = await escenario({ status: PurchaseOrderStatus.SENT, recibidoHarina: 0 })
    await cancelPurchaseOrder(e.venueId, e.poId, 'ya no la quiero', e.staffId)
    expect((await leerOrden(e.poId)).status).toBe('CANCELLED')
    // «Cancelar» repetido devuelve igual.
    await expect(cancelPurchaseOrder(e.venueId, e.poId, 'ya no la quiero', e.staffId)).resolves.toBeTruthy()
  })
})

describe('lo que leen lo cerrado (hz:5e629f81:D1)', () => {
  const cerrar = (e: Awaited<ReturnType<typeof escenario>>, itemIds: string[]) =>
    cerrarLoQueFalta(e.venueId, e.poId, { itemIds, version: e.version, operationId: randomUUID() }, e.staffId)

  it('sin cerrar nada: un renglón que ya llegó completo deja de frenar el reorden; el que espera, sí (Codex r2)', async () => {
    const e = await escenario({ recibidoHarina: 10 })
    const frenos = await findReorderBlockers(prisma, e.venueId, [e.harina.id, e.azucar.id], new Date())
    expect(frenos.map(f => f.rawMaterialId)).toEqual([e.azucar.id])
  })

  it('el reorden ya no frena la harina cerrada, y sí el azúcar pendiente', async () => {
    const e = await escenario()
    await cerrar(e, [e.renglonHarina])
    const frenos = await findReorderBlockers(prisma, e.venueId, [e.harina.id, e.azucar.id], new Date())
    expect(frenos.map(f => f.rawMaterialId)).toEqual([e.azucar.id])
  })

  it('una recepción que llega tras el cierre contesta «La orden cambió», con «vi», sin «vi» y aunque repita la última entrega', async () => {
    const e = await escenario()
    await prisma.purchaseOrderItem.update({
      where: { id: e.renglonHarina },
      data: { lastReceiptAt: new Date(), lastReceiptQuantity: D(1) },
    })
    await cerrar(e, [e.renglonHarina])
    const unKilo = (vio: number | null) => ({ itemId: e.renglonHarina, receivedQuantity: 1, quantityReceivedBefore: vio })

    await expect(receiveStock(e.poId, e.venueId, [unKilo(9)], e.staffId, randomUUID())).rejects.toMatchObject({
      code: 'RECEIVE_ORDER_CHANGED',
    })
    await expect(receiveStock(e.poId, e.venueId, [unKilo(null)], e.staffId, randomUUID())).rejects.toMatchObject({
      code: 'RECEIVE_ORDER_CHANGED',
    })
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: e.harina.id } })).currentStock).toEqual(D(9))
  })

  it('con toda la orden ya «Recibida», un envío con número y sin «vi» también contesta «La orden cambió» (Codex r3)', async () => {
    const e = await escenario()
    await cerrar(e, [e.renglonHarina, e.renglonAzucar])
    await expect(
      receiveStock(e.poId, e.venueId, [{ itemId: e.renglonHarina, receivedQuantity: 1 }], e.staffId, randomUUID()),
    ).rejects.toMatchObject({ code: 'RECEIVE_ORDER_CHANGED' })
  })

  it('el reintento de una entrega que SÍ entró antes del cierre contesta «ya entró», sin sumar nada (Codex r3)', async () => {
    const e = await escenario({ recibidoHarina: 8 })
    const llave = randomUUID()
    const entrega = [{ itemId: e.renglonHarina, receivedQuantity: 1, quantityReceivedBefore: 8 }]
    await receiveStock(e.poId, e.venueId, entrega, e.staffId, llave)
    const stock = (await prisma.rawMaterial.findUniqueOrThrow({ where: { id: e.harina.id } })).currentStock
    const version = (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: e.poId } })).updatedAt.toISOString()
    await cerrarLoQueFalta(e.venueId, e.poId, { itemIds: [e.renglonHarina, e.renglonAzucar], version, operationId: randomUUID() })

    await expect(receiveStock(e.poId, e.venueId, entrega, e.staffId, llave)).resolves.toMatchObject({ recepcionYaRegistrada: true })
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: e.harina.id } })).currentStock).toEqual(stock)
    expect((await leerOrden(e.poId)).items.find(i => i.id === e.renglonHarina)!.quantityReceived).toEqual(D(9))
  })

  it('el reporte del proveedor sigue contando 9 de 10 kg de harina', async () => {
    const e = await escenario()
    await cerrar(e, [e.renglonHarina, e.renglonAzucar])
    const reporte = await getSupplierPerformance(e.venueId, e.supplierId)
    expect(reporte).toMatchObject({ completedOrders: 1, linesShort: 2, linesFullyDelivered: 0, fillRate: 60 })
  })
})
