import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { getCategoryBreakdown, getOrderSourcesBreakdown } from '@/jobs/nightly-sales-summary.job'
import type { McpScope } from '@/mcp/scope'
import { registerCustomerTools } from '@/mcp/tools/customers'
import { registerOrderTools } from '@/mcp/tools/orders'
import { registerVoidedItemsTools } from '@/mcp/tools/voidedItems'
import { getStaffMilestoneProgress } from '@/services/dashboard/commission/commission-milestone.service'
import { getCustomerById } from '@/services/dashboard/customer.dashboard.service'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { getDiscountById, getDiscountStats } from '@/services/dashboard/discount.dashboard.service'
import { getCategoryMixConDato, getChartData, getExtendedMetrics } from '@/services/dashboard/generalStats.dashboard.service'
import {
  countOrdersForExport,
  countOrdersForExportHasta,
  fetchOrdersExportPage,
  fetchOrdersForExport,
  getOrders,
} from '@/services/dashboard/order.dashboard.service'
import { getOrderFilterOptions, getOrdersSummary } from '@/services/dashboard/orderSummary.dashboard.service'
import { getPromotionSales } from '@/services/dashboard/promotion-sales.dashboard.service'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { SharedQueryService } from '@/services/dashboard/shared-query.service'
import { topProductos } from '@/services/negocios/productosDelPanel'
import type { RangoDeZona } from '@/services/negocios/periodoDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import { ventasPorSucursal } from '@/services/negocios/ventasPorSucursal'
import {
  getEnhancedOrganizationOverview,
  getOrganizationOverview,
  getOrganizationVenues,
  getRevenueTrends,
  getTopItems,
  getVenueBenchmarks,
} from '@/services/organization/organization.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { COBROS_DE_60 } from '../../__helpers__/cobrosDeEncargo'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'
import { limpiarNegocioDePrueba } from '../giftCards/sembrarTarjetasDeRegalo'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn(), broadcastToUser: jest.fn() },
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => ({ notified: 0 })) }))
// La bitácora que se escribe sin esperarla no llega tarde a la limpieza.
jest.mock('@/services/dashboard/activity-log.service', () => ({
  ...jest.requireActual('@/services/dashboard/activity-log.service'),
  logAction: jest.fn(async () => undefined),
}))
// Permisos y plan del asistente no se prueban aquí; el filtro por sucursal es el de siempre.
jest.mock('@/mcp/guard', () => ({
  createGuard: () => ({
    venueFilter: (v: string) => ({ venueId: { in: [v] } }),
    requirePermission: jest.fn(),
    tienePermiso: (permiso: string) => permiso === 'orders:read',
  }),
}))

const ZONA = 'America/Mexico_City'
const DIA = 24 * 60 * 60_000
const AHORA = Date.now()
const hace = (dias: number) => new Date(AHORA - dias * DIA)

type Rango = { from: Date; to: Date }
/** Dos meses seguidos de 30 días. */
const MESES: { pasado: Rango; este: Rango } = {
  pasado: { from: hace(60), to: new Date(+hace(30) - 1) },
  este: { from: hace(30), to: new Date(AHORA + 60 * 60_000) },
}
const iso = ({ from, to }: Rango) => ({ startDate: from.toISOString(), endDate: to.toISOString() })
const enDias = ({ from, to }: Rango) => ({ fromDate: from.toISOString().slice(0, 10), toDate: to.toISOString().slice(0, 10) })
const suma = (filas: any[], campo: string) => filas.reduce((total, fila) => total + Number(fila[campo]), 0)

type Lector = {
  lee: (r: Rango) => Promise<any>
  /** Lo que la respuesta dice de las ventas: cuántas y cuánto. */
  dice: (respuesta: any) => number[]
  /** Cuánto sube con la venta de $100 (un renglón, un descuento, una anulación) que se liquidó hoy. */
  sube: number[]
  /** Campos que cuentan COBROS, no cuentas: ahí cada abono sale el día en que entró. */
  enSuDia?: string[]
  /** No distingue meses. */
  sinPeriodo?: true
}

/**
 * Encargos, bloque 1a-2: la cuenta de un encargo existe desde su primer abono y es venta el día en que queda pagada completa. Antes, en
 * ningún reporte de ventas; ese día, una vez y con su total. Aquí se prueba QUÉ cuentas entran, lector por lector.
 */
describe('Encargos: lo que todavía no es venta no sale en ventas', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  let v = ''
  let orgId = ''
  let staffId = ''
  let staffVenueId = ''
  let customerId = ''
  let productId = ''
  let discountId = ''
  let promotionId = ''

  /** Lo que hace que una cuenta salga en cada reporte. Un encargo de hoy no lleva casi nada de esto: el filtro no depende de eso. */
  const conTodo = async ({ id: orderId }: { id: string }) => {
    const { id: orderPromotionId } = await prisma.orderPromotion.create({
      data: {
        orderId,
        promotionId,
        instanceId: randomUUID(),
        snapshotJson: { name: 'Promo' },
        grossCents: 0,
        discountCents: 0,
        netCents: 0,
      },
    })
    await prisma.order.update({ where: { id: orderId }, data: { createdById: staffId } })
    await prisma.orderItem.updateMany({
      where: { orderId },
      data: { productId, productName: 'Anillo', categoryName: 'Joyas', orderPromotionId },
    })
    await prisma.orderDiscount.create({
      data: { orderId, discountId, type: 'FIXED_AMOUNT', name: 'Rebaja', value: 1, amount: 1, reason: 'Prueba', appliedById: staffVenueId },
    })
    await prisma.orderAction.create({ data: { orderId, actionType: 'VOID', performedById: staffId, metadata: { itemNames: ['Otro'] } } })
  }

  const vender = async (total: number, cuando: Date) =>
    conTodo(
      await prisma.order.create({
        data: {
          venueId: v,
          orderNumber: `V-${total}`,
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: total,
          taxAmount: 0,
          total,
          paidAmount: total,
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          type: 'TAKEOUT',
          servedById: staffId,
          customerId,
          createdAt: cuando,
          completedAt: cuando,
          items: { create: { quantity: 1, unitPrice: total, taxAmount: 0, total } },
          payments: {
            create: {
              venueId: v,
              amount: total,
              netAmount: total,
              feePercentage: 0,
              feeAmount: 0,
              method: 'CASH',
              fundsFlow: 'CASH_DRAWER',
              status: 'COMPLETED',
              createdAt: cuando,
            },
          },
        },
      }),
    )

  const encargo = async (cuenta: Parameters<typeof cuentaDeEncargo>[1]) => {
    const { id } = await crearEncargo(v, alta(customerId), { staffId, verCostos: false, verLiga: false })
    const creada = await cuentaDeEncargo(await prisma.workOrder.findUniqueOrThrow({ where: { id } }), cuenta)
    await conTodo(creada)
    return creada
  }

  const tools = new Map<string, (a: object) => Promise<{ content: { text: string }[] }>>()
  const tool = async (nombre: string, args: object = {}) => JSON.parse((await tools.get(nombre)!({ venueId: v, ...args })).content[0].text)
  const grafica = (tipo: string) => (r: Rango) => getChartData(v, tipo, { fromDate: iso(r).startDate, toDate: iso(r).endDate })
  const metrica = (tipo: string) => (r: Rango) => getExtendedMetrics(v, tipo, { fromDate: iso(r).startDate, toDate: iso(r).endDate })
  // Se apartan de la comparación porque suman o cuentan COBROS, no cuentas: ahí cada abono sale el día en que entró, antes de ser venta.
  // `CRECE` son los porcentajes contra el periodo anterior de esos mismos importes. El número de ventas y el ticket promedio, que es de
  // ventas y no de lo cobrado, no se apartan nunca.
  const DE_COBROS = ['revenue', 'totalRevenue', 'paymentCount', 'payments', 'totalPayments']
  const CRECE = ['growth', 'revenueChange', 'paymentsChange']
  /** Lo que el ticket promedio dice que se vendió. */
  const vendido = (ticket: number, cuentas: number) => Math.round(ticket * cuentas)

  const LECTORES: Record<string, Lector> = {
    'L01 a L03 · Resumen de ventas': {
      lee: r => getSalesSummary(v, { ...iso(r), timezone: ZONA, reportType: 'days', includeChannelBreakdown: true, includePrepaid: true }),
      dice: ({ summary, byPeriod, byChannel }) => [
        summary.orderCount,
        summary.grossSales,
        summary.unpaidSales + summary.deferredSales,
        suma(
          byPeriod.map((p: any) => p.metrics),
          'grossSales',
        ),
        suma(byChannel, 'orderCount'),
        suma(byChannel, 'grossSales'),
      ],
      sube: [1, 100, 0, 100, 1, 100],
      // «Abonos de encargos»: `adelantado.integration.test.ts`.
      enSuDia: ['workOrderPayments', 'workOrderPaymentsCount'],
    },
    'L04 · panel de negocios, por sucursal': {
      lee: r => ventasPorSucursal([v], ZONA, r.from, r.to, 'month'),
      dice: filas => [suma(filas, 'grossSales'), suma(filas, 'unpaid'), suma(filas, 'salesCount')],
      sube: [100, 0, 1],
      enSuDia: ['charged', 'transactions'],
    },
    'L05 · correo diario, categorías': {
      lee: r => getCategoryBreakdown(v, r.from, r.to),
      dice: filas => [suma(filas, 'itemsSold'), suma(filas, 'netSales')],
      sube: [1, 100],
    },
    'L06 · correo diario, de dónde vienen': {
      lee: r => getOrderSourcesBreakdown(v, r.from, r.to, ZONA),
      dice: filas => [suma(filas, 'orders'), suma(filas, 'netSales')],
      sube: [1, 100],
    },
    'L08 · panel de negocios, lo más vendido': {
      lee: r =>
        topProductos(
          [{ id: v, organizationId: orgId, timezone: ZONA, currency: 'MXN' } as SucursalDelPanel],
          new Map([[ZONA, { zona: ZONA, actual: { desde: r.from, hasta: r.to } } as RangoDeZona]]),
        ),
      dice: filas => [suma(filas, 'quantity'), suma(filas, 'revenue')],
      sube: [1, 100],
    },
    'L09 · gráfica, lo más vendido': {
      lee: grafica('best-selling-products'),
      dice: ({ products }) => [suma(products, 'quantity')],
      sube: [1],
    },
    'L09 · gráfica, horas pico': {
      lee: grafica('peak-hours'),
      dice: filas => [suma(filas, 'transactions'), suma(filas, 'sales')],
      sube: [1, 100],
    },
    'L09 · gráfica, ingresos': { lee: grafica('revenue-trends'), dice: ({ revenue }) => [suma(revenue, 'revenue')], sube: [100] },
    'L09 · gráfica, venta promedio': { lee: grafica('aov-trends'), dice: ({ aov }) => [suma(aov, 'orderCount')], sube: [1] },
    'L09 · gráfica, órdenes por hora': {
      lee: grafica('order-frequency'),
      dice: ({ frequency }) => [suma(frequency, 'orders')],
      sube: [1],
    },
    'L09 · gráfica, día de la semana': {
      lee: grafica('sales-by-weekday'),
      dice: filas => [suma(filas, 'transactions'), suma(filas, 'sales')],
      sube: [1, 100],
    },
    'L09 · gráfica, categorías': {
      lee: grafica('category-mix'),
      dice: filas => [suma(filas, 'quantity'), suma(filas, 'revenue')],
      sube: [1, 100],
    },
    'L09 · asistente, categorías': {
      lee: r => getCategoryMixConDato(v, { fromDate: iso(r).startDate, toDate: iso(r).endDate }),
      dice: filas => [suma(filas, 'quantity'), suma(filas, 'revenue')],
      sube: [1, 100],
    },
    'L09 · gráfica, tipo de venta': {
      lee: grafica('channel-mix'),
      dice: filas => [suma(filas, 'count'), suma(filas, 'revenue')],
      sube: [1, 100],
    },
    'L09 · gráfica, mapa de calor': { lee: grafica('sales-heatmap'), dice: ({ heatmap }) => [suma(heatmap, 'value')], sube: [100] },
    'L09 · gráfica, descuentos': { lee: grafica('discount-analysis'), dice: ({ totalOrders }) => [totalOrders], sube: [1] },
    'L09 · gráfica, personal': {
      lee: grafica('staff-ranking'),
      dice: filas => [suma(filas, 'orders'), suma(filas, 'revenue')],
      sube: [1, 100],
    },
    'L09 · métrica, ganancia por producto': {
      lee: metrica('product-profitability'),
      dice: filas => [suma(filas, 'quantity'), suma(filas, 'totalRevenue')],
      sube: [1, 100],
    },
    'L10 · gráfica, esta semana contra la anterior': {
      lee: grafica('weekly-trends'),
      dice: filas => [suma(filas, 'currentWeek'), suma(filas, 'previousWeek')],
      sube: [100, 0],
    },
    'L11 · ventas por artículo': {
      lee: r => getSalesByItem(v, { ...iso(r), timezone: ZONA, reportType: 'days', incluirDentroDePaquete: true }),
      dice: ({ totals, items, byPeriod }) => [
        totals.itemsSold,
        totals.grossSales,
        suma(byPeriod, 'grossSales'),
        suma(
          items.flatMap((i: any) => i.promotions),
          'netSales',
        ),
      ],
      sube: [1, 100, 100, 100],
    },
    'L12 · ventas por promoción': {
      lee: r => getPromotionSales(v, { ...iso(r), timezone: ZONA, reportType: 'days' }),
      dice: ({ totals, byPeriod }) => [totals.timesSold, totals.grossSales, suma(byPeriod, 'timesSold')],
      sube: [1, 100, 1],
    },
    'L13 · organización': {
      lee: r => getOrganizationOverview(orgId, r),
      dice: ({ totalOrders, venues }) => [totalOrders, suma(venues, 'orderCount')],
      sube: [1, 1],
      enSuDia: DE_COBROS,
    },
    'L13 · organización, con el periodo anterior': {
      lee: r => getEnhancedOrganizationOverview(orgId, r),
      dice: ({ totalOrders, averageTicketSize, previousPeriod: p }) => [
        totalOrders,
        vendido(averageTicketSize, totalOrders),
        p.totalOrders,
        vendido(p.averageTicketSize, p.totalOrders),
      ],
      sube: [1, 100, 0, 0],
      enSuDia: [...DE_COBROS, ...CRECE],
    },
    'L13 · organización, comparativo': {
      lee: r => getVenueBenchmarks(orgId, r),
      dice: ({ averages, venues: [{ metrics }] }) => [
        averages.orders,
        vendido(averages.averageTicketSize, averages.orders),
        metrics.orders,
        vendido(metrics.averageTicketSize, metrics.orders),
      ],
      sube: [1, 100, 1, 100],
      enSuDia: DE_COBROS,
    },
    'L13 · organización, sucursales': {
      lee: r => getOrganizationVenues(orgId, r),
      dice: ([{ metrics }]) => [metrics.orderCount],
      sube: [1],
      enSuDia: [...DE_COBROS, ...CRECE],
    },
    'L13 · organización, lo más vendido': {
      lee: r => getTopItems(orgId, r),
      dice: filas => [suma(filas, 'quantitySold'), suma(filas, 'totalRevenue')],
      sube: [1, 100],
    },
    'L14 · organización, tendencia': {
      lee: r => getRevenueTrends(orgId, r),
      dice: ({ currentPeriod, previousPeriod }) => [currentPeriod.totals.orders, previousPeriod.totals.orders],
      sube: [1, 0],
      enSuDia: [...DE_COBROS, ...CRECE],
    },
    'L15 · asistente del panel, cuánto vendí': {
      lee: r => SharedQueryService.getSalesForPeriod(v, r),
      dice: ({ orderCount, totalRevenue, averageTicket }) => [orderCount, totalRevenue, vendido(averageTicket, orderCount)],
      sube: [1, 100, 100],
      enSuDia: ['workOrderAdvances'],
    },
    'L16 · asistente del panel, un producto': {
      lee: r => SharedQueryService.getProductSalesByName(v, 'Anillo', r),
      dice: ({ orderCount, quantitySold, revenue }) => [orderCount, quantitySold, revenue],
      sube: [1, 1, 100],
    },
    'L17 · asistente del panel, dos productos': {
      lee: r => SharedQueryService.compareProductSales(v, { leftTerm: 'Anillo', rightTerm: 'Otro', period: r }),
      dice: ({ left }) => [left.orderCount, left.quantitySold, left.revenue],
      sube: [1, 1, 100],
    },
    'L18 · asistente del panel, el personal': {
      lee: r => SharedQueryService.getStaffPerformance(v, r),
      dice: filas => [suma(filas, 'totalOrders'), suma(filas, 'totalRevenue')],
      sube: [1, 100],
    },
    'L19 · meta por número de cuentas': {
      lee: () => getStaffMilestoneProgress(staffId, v),
      dice: ([meta]) => [meta.currentValue],
      sube: [1],
      sinPeriodo: true,
    },
    'L20 · ficha del cliente': {
      // Sus ventas. Lo que debe uno entregado va aparte, en `pendingInWorkOrders` (`entregar.integration`).
      lee: async () => ({ ...(await getCustomerById(v, customerId)), pendingInWorkOrders: undefined }),
      dice: ({ orders }) => [orders.length, suma(orders, 'total')],
      sube: [1, 100],
      sinPeriodo: true,
    },
    'L21 · asistente externo, historial del cliente': {
      lee: () => tool('customer_history', { search: 'Cliente' }),
      dice: ({ orderCount, orders }) => [orderCount, suma(orders, 'total')],
      sube: [1, 100],
      sinPeriodo: true,
    },
    'L22 · descuentos aplicados': {
      lee: r => listarDescuentosAplicados(v, { from: iso(r).startDate, to: iso(r).endDate }),
      dice: ({ totales, porMotivo, rows, pagination }) => [totales.count, suma(porMotivo, 'count'), rows.length, pagination.total],
      sube: [1, 1, 1, 1],
    },
    'L23 · ficha del descuento': {
      lee: async () => (await getDiscountById(v, discountId)).usage,
      dice: ({ total, pos }) => [total, pos],
      sube: [1, 1],
      sinPeriodo: true,
    },
    'L24 · estadísticas de descuentos': {
      lee: () => getDiscountStats(v),
      dice: ({ totalRedemptions, totalSaved, topDiscounts }) => [totalRedemptions, totalSaved, suma(topDiscounts, 'redemptions')],
      sube: [1, 1, 1],
      sinPeriodo: true,
    },
    'L37 · Ventas, la lista': {
      lee: r => getOrders(v, 1, 50, iso(r)),
      dice: ({ data, meta }) => [data.length, meta.total],
      sube: [1, 1],
    },
    'L37 · Ventas, las descargas': {
      lee: async r => ({
        filas: await fetchOrdersForExport(v, iso(r), 50),
        cuantas: await countOrdersForExport(v, iso(r)),
        pagina: await fetchOrdersExportPage(v, iso(r), r.to, {}, 50),
        cuantasHasta: await countOrdersForExportHasta(v, iso(r), r.to),
      }),
      dice: ({ filas, cuantas, pagina, cuantasHasta }) => [filas.length, cuantas, pagina.length, cuantasHasta],
      sube: [1, 1, 1, 1],
    },
    'L38 · Ventas, el total de arriba': {
      lee: r => getOrdersSummary(v, iso(r)),
      dice: ({ total, groups }) => [total, suma(groups, 'total')],
      sube: [1, 100],
    },
    'L38 · Ventas, las opciones de los filtros': {
      lee: () => getOrderFilterOptions(v),
      dice: ({ types }) => [types.length],
      sube: [1],
      sinPeriodo: true,
    },
    'L39 · asistente externo, ventas recientes': {
      lee: () => tool('recent_orders', { limit: 50 }),
      dice: ({ count, orders }) => [count, suma(orders, 'total')],
      sube: [1, 100],
      sinPeriodo: true,
    },
    'L40 · asistente externo, buscar ventas': {
      lee: r => tool('search_orders', { ...enDias(r), limit: 50 }),
      dice: ({ summary, shown }) => [summary.count, summary.total, shown],
      sube: [1, 100, 1],
    },
    'L41 · asistente externo, productos anulados': {
      lee: r => tool('voided_items', enDias(r)),
      dice: ({ cuentas, ordenes }) => [cuentas, ordenes.length],
      sube: [1, 1],
    },
  }

  type Foto = Record<keyof typeof MESES, any>
  const fotografiar = async () => {
    const fotos: Record<string, Foto> = {}
    for (const [nombre, { lee }] of Object.entries(LECTORES))
      fotos[nombre] = JSON.parse(JSON.stringify({ pasado: await lee(MESES.pasado), este: await lee(MESES.este) }))
    return fotos
  }
  let antes: Record<string, Foto>
  let conEncargos: Record<string, Foto>
  let liquidado: Record<string, Foto>

  beforeAll(async () => {
    v = await sucursal()
    orgId = (await prisma.venue.findUniqueOrThrow({ where: { id: v } })).organizationId
    staffId = await persona(v)
    staffVenueId = (await prisma.staffVenue.findFirstOrThrow({ where: { staffId, venueId: v } })).id
    customerId = await cliente(v)
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: v, name: 'Joyas', slug: 'joyas' } })
    productId = (await prisma.product.create({ data: { venueId: v, name: 'Anillo', sku: 'ANILLO', price: 1, categoryId } })).id
    discountId = (await prisma.discount.create({ data: { venueId: v, name: 'Rebaja', type: 'FIXED_AMOUNT', value: 1 } })).id
    promotionId = (await prisma.promotion.create({ data: { venueId: v, name: 'Promo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' } })).id
    await prisma.commissionConfig.create({
      data: {
        venueId: v,
        name: 'Comisión',
        defaultRate: 0,
        createdById: staffId,
        milestones: {
          create: {
            name: 'Meta',
            targetType: 'ORDER_QUANTITY',
            targetValue: 10,
            bonusType: 'FIXED_AMOUNT',
            bonusValue: 1,
            period: 'YEARLY',
            periodStart: hace(365),
            periodEnd: hace(-365),
          },
        },
      } as Prisma.CommissionConfigUncheckedCreateInput,
    })
    const server = { tool: (...a: unknown[]) => tools.set(a[0] as string, a[a.length - 1] as never) } as never
    const scope = { staffId, activeOrg: orgId, allowedVenueIds: [v], perVenueAccess: new Map() } as unknown as McpScope
    for (const registrar of [registerOrderTools, registerCustomerTools, registerVoidedItemsTools]) registrar(server, scope)

    await vender(10, hace(45))
    await vender(20, hace(41))
    await vender(30, hace(3))
    // Ahora mismo, como el cobro de abajo: la tendencia de la organización agrupa por día UTC, y de 18:00 a 20:24 caían en días distintos.
    await vender(40, hace(0))
    antes = await fotografiar()

    const enCurso = await encargo({ total: 1000, abonos: [{ importe: 100, cuando: hace(1) }] })
    // La cortesía de Mesas: un renglón en $0, sin su fila de descuento.
    await prisma.orderItem.create({
      data: { orderId: enCurso.id, quantity: 1, unitPrice: 5, discountAmount: 5, taxAmount: 0, total: 0, isCortesia: true },
    })
    await encargo({ total: 2000, abonos: [{ importe: 200, cuando: hace(1) }], fiada: true })
    // Se canceló sin llegar a ser venta.
    const { id } = await encargo({ total: 4000 })
    await prisma.order.update({ where: { id }, data: { paymentStatus: 'REFUNDED' } })
    // Ya entró todo, pero nadie la ha marcado pagada: su fecha sigue siendo la del primer abono.
    const { id: orderId } = await encargo({ total: 500, abonos: [{ importe: 400, cuando: hace(1) }] })
    await prisma.payment.create({
      data: { venueId: v, orderId, amount: 100, netAmount: 100, feePercentage: 0, feeAmount: 0, method: 'CASH', status: 'COMPLETED' },
    })
    const delMesPasado = await encargo({ total: 100, abonos: [{ importe: 40, cuando: hace(43) }] })
    conEncargos = await fotografiar()

    const [, , liquidar] = COBROS_DE_60[0]
    await liquidar({ venueId: v, staffId, orderId: delMesPasado.id })
    liquidado = await fotografiar()
  }, 120_000)
  afterAll(async () => {
    await limpiarNegocioDePrueba(v)
    await limpiar()
  })

  /** La respuesta sin esos campos, estén donde estén. */
  const sin = (campos: string[] = [], x: any): any =>
    JSON.parse(JSON.stringify(x, (campo, valor) => (campos.includes(campo) ? undefined : valor)))

  it.each(Object.keys(LECTORES))('%s: con encargos sin liquidar, no cambia nada', nombre => {
    const { enSuDia } = LECTORES[nombre]
    expect(sin(enSuDia, conEncargos[nombre])).toEqual(sin(enSuDia, antes[nombre]))
  })

  it.each(Object.keys(LECTORES))('%s: el que se liquida hoy sale una vez, con su total, y el mes pasado sigue igual', nombre => {
    const { dice, sube, sinPeriodo } = LECTORES[nombre]
    const habia = dice(antes[nombre].este)
    expect(dice(liquidado[nombre].este)).toEqual(habia.map((n, i) => n + sube[i]))
    // Ni siquiera el dinero de su abono se mueve de mes.
    if (!sinPeriodo) expect(liquidado[nombre].pasado).toEqual(conEncargos[nombre].pasado)
  })

  it('el dinero de la organización sí suma cada abono el día en que entró; el asistente del panel lo dice aparte', () => {
    const dinero = (fotos: Record<string, Foto>) =>
      (['pasado', 'este'] as const).map(mes => [
        fotos['L13 · organización'][mes].totalRevenue,
        fotos['L14 · organización, tendencia'][mes].currentPeriod.totals.revenue,
      ])
    expect(dinero(antes)).toEqual([Array(2).fill(30), Array(2).fill(70)])
    expect(dinero(conEncargos)).toEqual([Array(2).fill(70), Array(2).fill(870)])
    expect(dinero(liquidado)).toEqual([Array(2).fill(70), Array(2).fill(930)])
    const { pasado, este } = conEncargos['L15 · asistente del panel, cuánto vendí']
    expect([pasado.workOrderAdvances, este.workOrderAdvances]).toEqual([40, 800])
  })

  it('L25 · el aviso de cuentas dañadas del correo diario no nombra la de un encargo en curso', async () => {
    const { id } = await encargo({ total: 50, abonos: [{ importe: 10, cuando: hace(1) }] })
    const avisar = jest.spyOn(logger, 'warn')
    const avisadas = async () => {
      avisar.mockClear()
      await getOrderSourcesBreakdown(v, MESES.este.from, MESES.este.to, ZONA)
      return (avisar.mock.calls as unknown[][]).map(([, datos]) => (datos as { orderId?: string } | undefined)?.orderId)
    }
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`
      await tx.order.update({ where: { id }, data: { discountAmount: 60 } })
    })
    expect(await avisadas()).toEqual([])
    await prisma.order.update({ where: { id }, data: { paymentStatus: 'PAID' } })
    expect(await avisadas()).toEqual([id])
    avisar.mockRestore()
  })
})
