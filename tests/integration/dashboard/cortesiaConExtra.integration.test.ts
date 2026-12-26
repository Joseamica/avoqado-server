/**
 * 🔴 DINERO — un renglón regalado con un extra de precio deja $0 de venta, también con 2 o más piezas (hz:dffff673:D1).
 *
 * El caso: 2 flanes de $50 con un extra de $20, regalados desde el POS, y otro flan vendido a $50. La cortesía deja `total = 0` y pasa los
 * $140 a `discountAmount`; el reporte contaba el extra una sola vez (bruto $120) y restaba el de las dos piezas: −$20, y $30 en vez de $50.
 *
 * Postgres REAL y los escritores de verdad (Mesas, cortesía del POS y de la terminal). La última prueba compara la fórmula de antes con la
 * de hoy renglón por renglón: sólo cambian los regalados por pieza, que estaban mal.
 */
import prisma from '@/utils/prismaClient'
import { Prisma } from '@prisma/client'
import { registerProductTools } from '@/mcp/tools/products'
import { registerProductVariantTools } from '@/mcp/tools/productVariants'
import type { McpScope } from '@/mcp/scope'
import { getCategoryBreakdown } from '@/jobs/nightly-sales-summary.job'
import { getExtendedMetrics } from '@/services/dashboard/generalStats.dashboard.service'
import { lineGross, lineGrossSql, lineRevenue, lineRevenueSql } from '@/services/dashboard/lineRevenue'
import { getCostVarianceReport, getPMIXReport } from '@/services/dashboard/report.service'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { lineasDeLaVenta } from '@/services/loyalty/promotions/promoDeLaVenta'
import { compOrderItem, compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { createProductWithVariants } from '@/services/product-variants/productGroup.service'
import { addItemsToOrder, compItems } from '@/services/tpv/order.tpv.service'
import { assignTable } from '@/services/tpv/table.tpv.service'
import { crearNegocio, type NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
// Las herramientas del MCP se llaman directo: el guardia y el plan tienen sus propias pruebas.
jest.mock('@/mcp/planGate', () => ({ planGateMessage: jest.fn().mockResolvedValue(null) }))
jest.mock('@/mcp/guard', () => ({
  ...jest.requireActual('@/mcp/guard'),
  createGuard: () => ({ venueFilter: (v: string) => ({ venueId: { in: [v] } }), requirePermission: jest.fn() }),
}))
jest.setTimeout(120_000)

const DIA = 86_400_000
const desde = new Date(Date.now() - DIA)
const hasta = new Date(Date.now() + DIA)
const [ayer, manana] = [desde, hasta].map(d => d.toISOString().slice(0, 10))
const MOTIVO = 'Se equivocó la cocina'
const cents = (n: unknown): number => Math.round(Number(n) * 100)

const negocios: NegocioDePrueba[] = []
/** Un negocio con mesas y su extra de $20. */
async function negocio(etiqueta: string) {
  const n = await crearNegocio(etiqueta)
  negocios.push(n)
  const { venueId, staffId, categoryId } = n
  await prisma.venue.update({ where: { id: venueId }, data: { type: 'RESTAURANT', status: 'TRIAL' } })
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
  const grupo = await prisma.modifierGroup.create({ data: { venueId, name: 'Extras', allowMultiple: true } })
  const extra = (await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Cajeta', price: 20 } })).id
  const producto = async (name: string, price = 50) =>
    (await prisma.product.create({ data: { venueId, categoryId, name, sku: name, price } })).id
  let mesas = 0
  const cuenta = async () => {
    const mesa = await prisma.table.create({ data: { venueId, number: `${++mesas}`, capacity: 4, qrCode: `${venueId}-${mesas}` } })
    return (await assignTable(venueId, mesa.id, staffId, 2)).order.id
  }
  /** «Enviar» de Mesas; regresa los renglones de la cuenta en el orden en que se mandaron. */
  const enviar = async (orderId: string, items: Parameters<typeof addItemsToOrder>[2]) => {
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await addItemsToOrder(venueId, orderId, items, version, true)
    const guardados = await prisma.orderItem.findMany({ where: { orderId } })
    return items.map(i => guardados.find(g => g.productId === i.productId && g.quantity === i.quantity)!.id)
  }
  /** Un renglón escrito tal cual: reserva, delivery, «Cobrar», ventas viejas… cada uno guarda el extra a su manera. */
  const renglon = async (
    name: string,
    r: { quantity: number; unitPrice: number; total: number; discountAmount?: number; originSystem?: 'DELIVERY_PLATFORM' },
    extras: Array<{ price: number; quantity?: number }>,
  ) => {
    const orderId = await cuenta()
    const { id } = await prisma.orderItem.create({
      data: { ...r, orderId, productId: await producto(name, r.unitPrice), productName: name, taxAmount: 0, modifiers: { create: extras } },
    })
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: r.total, total: r.total, remainingBalance: r.total } })
    return { orderId, itemId: id }
  }
  const cerrar = () => prisma.order.updateMany({ where: { venueId }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })
  return { ...n, extra, producto, cuenta, enviar, renglon, cerrar }
}

afterAll(async () => {
  for (const { venueId, limpiar } of negocios) {
    if (!venueId) return
    const deAqui = { where: { venueId } }
    await prisma.activityLog.deleteMany(deAqui)
    await prisma.order.deleteMany(deAqui)
    await prisma.table.deleteMany(deAqui)
    await prisma.staffVenue.deleteMany(deAqui)
    await prisma.venueSettings.deleteMany(deAqui)
    await limpiar()
  }
})

describe('el caso: 2 flanes con extra regalados desde el POS y otro flan vendido a $50', () => {
  let n: Awaited<ReturnType<typeof negocio>>
  let orderId: string
  let flan: { id: string; name: string }

  beforeAll(async () => {
    n = await negocio('flanes')
    const familia = await createProductWithVariants(
      n.venueId,
      {
        name: 'Flan',
        categoryId: n.categoryId,
        options: [{ name: 'Tamaño', values: ['Chico', 'Grande'] }],
        variants: [
          { values: ['Chico'], price: 50 },
          { values: ['Grande'], price: 80 },
        ],
      },
      n.actor,
    )
    flan = await prisma.product.findUniqueOrThrow({ where: { id: familia.productIds[0] }, select: { id: true, name: true } })
    orderId = await n.cuenta()
    const [regalados] = await n.enviar(orderId, [
      { productId: flan.id, quantity: 2, modifierIds: [n.extra] },
      { productId: flan.id, quantity: 1 },
    ])
    await compOrderItem({ venueId: n.venueId, orderId, itemId: regalados, reason: MOTIVO, staffId: n.staffId })
    expect(
      await prisma.orderItem.findUniqueOrThrow({ where: { id: regalados } }).then(r => [Number(r.total), Number(r.discountAmount)]),
    ).toEqual([0, 140])
    await n.cerrar()
  })

  it('«Ventas por artículo»: bruto $190, regalado $140, neto $50 (tabla, totales y gráfica)', async () => {
    const r = await getSalesByItem(n.venueId, { startDate: ayer, endDate: manana, reportType: 'days' })
    const suma = (k: 'grossSales' | 'netSales') => r.byPeriod!.reduce((s, p) => s + p[k], 0)
    expect({
      tabla: r.items.map(i => [i.grossSales, i.discounts, i.netSales]),
      totales: [r.totals.grossSales, r.totals.discounts, r.totals.netSales],
      grafica: [suma('grossSales'), suma('netSales')],
    }).toEqual({ tabla: [[190, 140, 50]], totales: [190, 140, 50], grafica: [190, 50] })
  })

  it('los demás lectores dicen la misma venta: $50', async () => {
    const { venueId } = n
    const periodo = { from: desde, to: hasta }
    const tools = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
    const servidor = { tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as never) } as never
    const scope = { staffId: n.staffId, activeOrg: n.organizationId, allowedVenueIds: [venueId], perVenueAccess: new Map() } as McpScope
    registerProductTools(servidor, scope)
    registerProductVariantTools(servidor, scope)
    const llamar = async (tool: string, name: string) =>
      JSON.parse((await tools.get(tool)!({ venueId, name, fromDate: ayer, toDate: manana }, {})).content[0].text)

    const rango = { fromDate: desde.toISOString(), toDate: hasta.toISOString() }
    const pmix = await getPMIXReport(venueId, desde, hasta)
    expect({
      rentabilidad: ((await getExtendedMetrics(venueId, 'product-profitability', rango)) as any[]).map((p: any) => p.totalRevenue),
      pmix: [...pmix.products.map(p => p.revenue), pmix.summary.totalRevenue],
      variacionDeCosto: Number((await getCostVarianceReport(venueId, desde, hasta)).revenue),
      masVendidos: (await SharedQueryService.getTopProducts(venueId, periodo)).map(p => p.revenue),
      porNombre: (await SharedQueryService.getProductSalesByName(venueId, 'Flan', periodo)).revenue,
      comparar: (await SharedQueryService.compareProductSales(venueId, { leftTerm: 'Flan', rightTerm: 'Gelatina', period: periodo })).left
        .revenue,
      ganancia: (await SharedQueryService.getProfitAnalysis(venueId, periodo)).topProfitableProducts.map(p => p.revenue),
      mcpProducto: (await llamar('product_sales', flan.name)).revenue,
      mcpVariantes: (await llamar('product_variants', 'Flan')).sales.revenue,
      lealtad: (await prisma.$transaction(tx => lineasDeLaVenta(tx, venueId, orderId))).map(l => Number(l.neto)).sort((a, b) => a - b),
      categorias: (await getCategoryBreakdown(venueId, desde, hasta)).map(c => c.netSales),
    }).toEqual({
      rentabilidad: [50],
      pmix: [50, 50],
      variacionDeCosto: 50,
      masVendidos: [50],
      porNombre: 50,
      comparar: 50,
      ganancia: [50],
      mcpProducto: 50,
      mcpVariantes: 50,
      lealtad: [0, 50],
      categorias: [50],
    })
  })
})

it('cada forma de regalar o rebajar, y cada forma de guardar el extra: bruto, descuento y neto', async () => {
  const n = await negocio('formas')
  const { venueId, staffId, extra } = n
  const regalar = (orderId: string, itemId: string) => compOrderItem({ venueId, orderId, itemId, reason: MOTIVO, staffId })
  const conExtra = async (name: string, quantity: number) => ({ productId: await n.producto(name), quantity, modifierIds: [extra] })
  const sinExtra = async (name: string, quantity: number) => ({ productId: await n.producto(name), quantity })

  for (const item of [await conExtra('POS 1 pieza', 1), await conExtra('POS 3 piezas', 3), await sinExtra('POS 2 sin extra', 2)]) {
    const orderId = await n.cuenta()
    const [itemId] = await n.enviar(orderId, [item])
    await regalar(orderId, itemId)
  }
  const toda = await n.cuenta()
  await n.enviar(toda, [await conExtra('Cuenta 2 con extra', 2), await sinExtra('Cuenta 2 sin extra', 2)])
  await compWholeOrder({ venueId, orderId: toda, reason: MOTIVO, staffId })

  const terminal = await n.cuenta()
  const itemIds = await n.enviar(terminal, [await conExtra('Terminal 2 con extra', 2)])
  await compItems(venueId, terminal, { itemIds, reason: MOTIVO, staffId })
  await n.enviar(await n.cuenta(), [{ ...(await conExtra('Ronda ya regalada', 2)), isCortesia: true, cortesiaReason: MOTIVO }])

  const extraDeTres = [{ price: 20, quantity: 3 }]
  const uno = [{ price: 20 }]
  const varios = await n.renglon('POS extra × 3', { quantity: 2, unitPrice: 50, total: 220 }, extraDeTres)
  await regalar(varios.orderId, varios.itemId)
  const reserva = await n.renglon('Reserva regalada', { quantity: 3, unitPrice: 100, total: 330 }, [{ price: 30 }])
  await regalar(reserva.orderId, reserva.itemId)
  const vieja = await n.renglon('Vieja regalada', { quantity: 2, unitPrice: 50, total: 120 }, uno)
  await regalar(vieja.orderId, vieja.itemId)

  await n.renglon('100 % sin cortesía', { quantity: 2, unitPrice: 50, total: 0, discountAmount: 140 }, uno)
  await n.renglon('Descuento parcial', { quantity: 2, unitPrice: 50, total: 140, discountAmount: 40 }, uno)
  await n.renglon('Vendido', { quantity: 2, unitPrice: 50, total: 140 }, uno)
  await n.renglon('Reserva', { quantity: 3, unitPrice: 100, total: 330 }, [{ price: 30 }])
  await n.renglon('Vieja, extra una vez', { quantity: 2, unitPrice: 50, total: 120 }, uno)
  await n.renglon('Vieja, total sin el extra', { quantity: 2, unitPrice: 50, total: 100 }, uno)
  await n.renglon('Delivery', { quantity: 2, unitPrice: 50, total: 140, originSystem: 'DELIVERY_PLATFORM' }, [{ price: 40 }])
  await n.cerrar()

  const r = await getSalesByItem(venueId, { startDate: ayer, endDate: manana })
  expect(Object.fromEntries(r.items.map(i => [i.productName, [i.grossSales, i.discounts, i.netSales]]))).toEqual({
    // Regalados con el extra por pieza: antes dejaban −$20 por cada pieza de más.
    'POS 3 piezas': [210, 210, 0],
    'Cuenta 2 con extra': [140, 140, 0],
    'Ronda ya regalada': [140, 140, 0],
    'POS extra × 3': [220, 220, 0],
    '100 % sin cortesía': [140, 140, 0],
    // Igual que siempre.
    'POS 1 pieza': [70, 70, 0],
    'POS 2 sin extra': [100, 100, 0],
    'Cuenta 2 sin extra': [100, 100, 0],
    'Terminal 2 con extra': [140, 140, 0],
    'Reserva regalada': [330, 330, 0],
    'Vieja regalada': [120, 120, 0],
    'Descuento parcial': [140, 40, 100],
    Vendido: [140, 0, 140],
    Reserva: [330, 0, 330],
    'Vieja, extra una vez': [120, 0, 120],
    'Vieja, total sin el extra': [120, 0, 120],
    Delivery: [140, 0, 140],
  })
})

describe('la fórmula de antes contra la de hoy, renglón por renglón', () => {
  /** Lo que sumaban los extras antes de este arreglo (hz:e1c9f36f:D2), congelado aquí a propósito. */
  const EXTRAS_ANTES = `COALESCE((SELECT SUM(m."price" * m."quantity") * (CASE WHEN oi."originSystem" <> 'DELIVERY_PLATFORM'
    AND ABS(oi."total" - (oi."unitPrice" + SUM(m."price" * m."quantity")) * oi."quantity") < 0.005 THEN oi."quantity" ELSE 1 END)
    FROM "OrderItemModifier" m WHERE m."orderItemId" = oi."id"), 0)`

  it('sólo cambian los regalados por pieza (dejaban una venta distinta de $0 y ahora dejan $0); SQL y TypeScript dicen lo mismo', async () => {
    const n = await negocio('rejilla')
    const orderId = await n.cuenta()
    const dos = (x: number) => Math.round(x * 100) / 100
    const filas: Array<{ item: Prisma.OrderItemCreateManyInput; extras: Array<{ price: number; quantity: number }> }> = []
    for (const quantity of [1, 2, 3])
      for (const unitPrice of [50, 33.33])
        for (const kilos of quantity === 1 ? [null, 0.435] : [null])
          for (const extras of [[], [[20, 1]], [[20, 3]], [[20, 1], [5.5, 2]], [[-10, 1]]]) // prettier-ignore
            for (const originSystem of ['AVOQADO', 'DELIVERY_PLATFORM'] as const) {
              const suma = extras.reduce((s, [price, veces]) => s + price * veces, 0)
              const porPieza = dos((unitPrice + suma) * quantity)
              const base = dos(unitPrice * (kilos ?? quantity))
              for (const cobrado of [porPieza, dos(base + suma), base])
                for (const [total, discountAmount] of [
                  [cobrado, 0], // vendido
                  [cobrado, 15], // rebajado, con el total bruto
                  [dos(cobrado - 15), 15], // rebajado, con el total neto
                  [cobrado, cobrado], // cortesía de la terminal
                  [cobrado, porPieza], // un descuento que coincide con lo de todas las piezas
                  [0, cobrado], // regalado
                  [0, dos(cobrado - 15)],
                  [0, 0],
                ])
                  filas.push({
                    item: {
                      orderId,
                      sequence: filas.length,
                      quantity,
                      unitPrice,
                      weightQuantity: kilos,
                      originSystem,
                      total,
                      discountAmount,
                      taxAmount: 0,
                    },
                    extras: extras.map(([price, veces]) => ({ price, quantity: veces })),
                  })
            }
    await prisma.orderItem.createMany({ data: filas.map(f => f.item) })
    const guardados = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true, sequence: true } })
    await prisma.orderItemModifier.createMany({
      data: guardados.flatMap(g => filas[g.sequence].extras.map(e => ({ ...e, orderItemId: g.id }))),
    })

    const sql = await prisma.$queryRaw<Array<{ id: string; antes: number; bruto: number; neto: number }>>`
      SELECT oi.id,
             (oi."unitPrice" * COALESCE(oi."weightQuantity", oi.quantity) + ${Prisma.raw(EXTRAS_ANTES)} - oi."discountAmount")::float AS antes,
             (${Prisma.raw(lineGrossSql())})::float AS bruto,
             (${Prisma.raw(lineRevenueSql())})::float AS neto
      FROM "OrderItem" oi WHERE oi."orderId" = ${orderId}`
    const enTs = new Map(
      (await prisma.orderItem.findMany({ where: { orderId }, include: { modifiers: true } })).map(i => [i.id, i] as const),
    )
    expect(sql).toHaveLength(filas.length)
    expect(sql.map(r => [r.id, cents(r.bruto), cents(r.neto)])).toEqual(
      sql.map(r => [r.id, cents(lineGross(enTs.get(r.id)!)), cents(lineRevenue(enTs.get(r.id)!))]),
    )

    const cambiaron = sql.filter(r => cents(r.antes) !== cents(r.neto))
    // 2 cantidades × 2 precios × 4 juegos de extras, sólo los que no son de delivery.
    expect(cambiaron).toHaveLength(16)
    for (const r of cambiaron) {
      const i = enTs.get(r.id)!
      const porPieza = i.modifiers.reduce((s, m) => s + Number(m.price) * m.quantity, Number(i.unitPrice)) * i.quantity
      expect([Number(i.total), i.originSystem, cents(i.discountAmount), cents(r.neto)]).toEqual([0, 'AVOQADO', cents(porPieza), 0])
    }
  })
})
