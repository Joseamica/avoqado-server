import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma } from '@prisma/client'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import { venueStartOfDay, venueEndOfDay, parseDbDateRange } from '@/utils/datetime'
import {
  DIA_DE_NEGOCIO_EN_LA_SALIDA,
  HORA_DE_CORTE,
  diaDeNegocioDe,
  finDelDiaDeNegocio,
  hoyDeNegocio,
  inicioDelDiaDeNegocio,
} from '@/utils/diaDeNegocio'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { getVenueCategoryMix, getVenueChartData } from '../chartData'
import { dondeHoraRealEntre, sqlRangoHoraRealSql } from '@/services/shared/horaRealDelAparato'
import {
  aggregateGiftCardLoads,
  aggregatePaymentsByMethod,
  aggregateTipsByProcessor,
  type AnalyticsMethodTotal,
  type AnalyticsProcessorTips,
} from '@/services/legacy/mergedPayments.service'
import {
  WHERE_CUENTA_DE_TARJETAS_PAGADA,
  WHERE_ORDEN_DE_TARJETAS,
  WHERE_ORDEN_SIN_TARJETAS,
  sqlCobroNoEsSaldoDeRegaloTexto,
} from '@/services/giftCards/giftCardMarks'
import {
  WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT,
  sqlPaymentIsReservationPrepayment,
} from '@/services/reservation/reservationPrepaymentMarks'
import {
  abonosDeEncargos,
  abonosPorFormaDePago,
  ajusteDeEncargos,
  encargosPorVentana,
  sumarEncargos,
} from '@/services/dashboard/salesSummaryCobradoPorAdelantado'
import { sqlCuentaQueEsVenta } from '@/services/dashboard/salesSummaryPoblacion'
import { planGateMessage } from '../planGate'
import {
  areaDeLaCategoria,
  areasParaReporte,
  etiquetaDeSinCategoria,
  totalesPorArea,
  type TotalDeArea,
} from '@/services/menus/areaDeReportes'
import { SIN_CATEGORIA_DEL_MIX } from '@/services/dashboard/generalStats.dashboard.service'
import {
  computeSettlementProjection,
  getSalesSummary,
  flattenSalesSummaryForExport,
  countSalesSummaryDetailRows,
  fetchSalesSummaryDetailRows,
  type SalesSummaryExportSection,
} from '@/services/dashboard/sales-summary.dashboard.service'
import { getAvailableBalance, getBalanceByCardType } from '@/services/dashboard/availableBalance.dashboard.service'
import { getSettlementsLandingInWeek, venueWeekBounds } from '@/services/dashboard/settlementCalendar.dashboard.service'
import { hasPermission } from '@/services/access/access.service'
import { AVISO_PUENTE_QR_CAIDO } from '@/services/legacy/qrPayments.legacy.service'
import { fechaDelCobro } from '@/services/exports/exportadores/ventasDetalladas.exportador'
import { EXPORT_PDF_ROW_CAP } from '@/services/dashboard/export.helpers'

/**
 * D15: el servicio marcó `legacyUnavailable` porque el puente de cobros QR legacy (sólo MindForm) no contestó. Las cifras
 * de la respuesta pueden estar incompletas y el asistente tiene que decirlo: va la marca y un `aviso` listo para leerse.
 * Sólo agrega texto a la respuesta; con el puente sano (o en cualquier otro negocio) no agrega nada.
 */
const avisoPuenteQr = (puenteCaido: unknown) => (puenteCaido ? { legacyUnavailable: true as const, aviso: AVISO_PUENTE_QR_CAIDO } : {})

export interface SalesInput {
  amount: number | { toString(): string }
  tipAmount?: number | { toString(): string } | null
  method: string
  type: string | null
  status: string
  merchantAccountId?: string | null
  /** Number of payments represented by an aggregate row; raw rows default to one. */
  paymentCount?: number
}

export interface SalesSummary {
  completedCount: number
  gross: number
  byMethod: Record<string, number>
  byType: Record<string, number>
  // Card money grouped by merchant account id (cash/null excluded), INCLUDING tips
  // — what actually lands in the merchant's bank. Lockstep with the dashboard's
  // per-merchant breakdown (tip-inclusive since 2026-06-10). `gross`/`byMethod`
  // stay amount-only (sale value; tips are reported by tips_over_time).
  byMerchantAccount: Record<string, number>
}

/** Pure aggregation over payment rows. Only COMPLETED payments count toward totals. */
export function summarizeSales(payments: SalesInput[]): SalesSummary {
  const s: SalesSummary = { completedCount: 0, gross: 0, byMethod: {}, byType: {}, byMerchantAccount: {} }
  for (const p of payments) {
    if (p.status !== 'COMPLETED') continue
    const amt = Number(p.amount)
    s.completedCount += p.paymentCount ?? 1
    s.gross += amt
    s.byMethod[p.method] = (s.byMethod[p.method] ?? 0) + amt
    const t = p.type ?? 'UNKNOWN'
    s.byType[t] = (s.byType[t] ?? 0) + amt
    if (p.merchantAccountId) {
      const withTip = amt + Number(p.tipAmount ?? 0)
      s.byMerchantAccount[p.merchantAccountId] = (s.byMerchantAccount[p.merchantAccountId] ?? 0) + withTip
    }
  }
  return s
}

export interface BestSellingProduct {
  id: string
  name: string
  type: string
  quantity: number
  price: number
  productGroupId?: string | null
  productGroupName?: string | null
}

export interface RankedProduct {
  name: string
  unitsSold: number
  unitPrice: number
  type: string
}

/** Rank best-selling products by units sold (desc) and take the top N (default 10). */
export function rankTopProducts(products: BestSellingProduct[], limit = 10): RankedProduct[] {
  return [...products]
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, limit)
    .map(p => ({ name: p.name, unitsSold: p.quantity, unitPrice: p.price, type: p.type }))
}

const round2 = (n: number): number => Math.round(n * 100) / 100

/** En `byMethod` y `byType` de `daily_sales`: la parte de la venta de un encargo que se había recibido antes. */
const YA_RECIBIDO = 'WORK_ORDER_ADVANCES_APPLIED'
/** Sin ella, la IA del dueño puede decir esa llave como una forma de pago o como dinero de ese día. */
const NOTA_DE_YA_RECIBIDO =
  `${YA_RECIBIDO} es la parte de las ventas de ese día, de encargos, que ya se había recibido en días anteriores. ` +
  'No es una forma de pago ni dinero que entró ese día. Aquí también se resta lo que se cobró de más en un encargo, y se suma cuando se ' +
  'devuelve: por eso puede salir negativo. Los abonos que entraron ese día, si hubo, van aparte en workOrderAdvances.'
const sinCeros = (porClave: Record<string, number>) =>
  Object.fromEntries(
    Object.entries(porClave)
      .map(([clave, n]) => [clave, round2(n)] as const)
      .filter(([, n]) => n !== 0),
  )

export interface StaffRankingRow {
  name: string
  revenue: number
  orders: number
  tips: number
  averageTicket: number
}

/** Take the top N staff by revenue (service already sorts; re-sort defensively) and round money to cents. */
export function rankTopStaff(rows: StaffRankingRow[], limit = 10): StaffRankingRow[] {
  return [...rows]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit)
    .map(s => ({
      name: s.name,
      revenue: round2(s.revenue),
      orders: s.orders,
      tips: round2(s.tips),
      averageTicket: round2(s.averageTicket),
    }))
}

export interface CategoryMixRow {
  category: string
  revenue: number
  quantity: number
  percentage: number
  /** Área de reportes de la categoría (hz:5fad4f26:D1). Sólo viene si el negocio usa áreas; `null` = sin área. */
  reportArea?: string | null
}

/** Top categories by revenue (desc), rounded. The service already sorts; we re-sort defensively. */
export function rankCategories(rows: CategoryMixRow[], limit = 20): CategoryMixRow[] {
  return [...rows]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit)
    .map(c => ({
      category: c.category,
      revenue: round2(c.revenue),
      quantity: c.quantity,
      percentage: round2(c.percentage),
      ...(c.reportArea !== undefined ? { reportArea: c.reportArea } : {}),
    }))
}

/** Un renglón del mix con el DATO de su categoría: `null` = ventas sin categoría. */
export type FilaDelMix = Omit<CategoryMixRow, 'category' | 'reportArea'> & { category: string | null }

/**
 * El mix con el área de reportes de cada categoría y el total por área (hz:5fad4f26:D1). Los totales por área salen de TODAS
 * las categorías, no sólo de las `limit` listadas.
 *
 * El área se liga por el DATO de la categoría y la etiqueta «Sin categoría» se pone al final: las ventas sin categoría nunca
 * reciben área, y una categoría real que se llame así conserva la suya. Si las dos salen en el mix, las ventas sin categoría se
 * enseñan como «Ventas sin categoría», para que no haya dos renglones iguales. Sin áreas (mapa vacío) no agrega ningún campo.
 */
export function mixConAreas(
  rows: FilaDelMix[],
  areas: ReadonlyMap<string, string>,
  limit = 20,
): { categories: CategoryMixRow[]; reportAreas?: TotalDeArea[] } {
  const sinCategoria = etiquetaDeSinCategoria(
    SIN_CATEGORIA_DEL_MIX,
    rows.map(r => r.category),
  )
  const conEtiqueta = (r: FilaDelMix): CategoryMixRow => ({ ...r, category: r.category ?? sinCategoria })
  if (areas.size === 0) return { categories: rankCategories(rows.map(conEtiqueta), limit) }
  return {
    categories: rankCategories(
      rows.map(r => ({ ...conEtiqueta(r), reportArea: areaDeLaCategoria(areas, r.category) })),
      limit,
    ),
    reportAreas: totalesPorArea(rows, areas).map(a => ({ ...a, revenue: round2(a.revenue), percentage: round2(a.percentage) })),
  }
}

export interface AnalyticsPaymentRow {
  amount: number | { toString(): string }
  // WHY: the dashboard "Métodos de Pago" panel sums amount+tipAmount, so any tool
  // claiming to match it must be able to fold tips in. Optional so amount-only
  // callers (net sales) are unaffected.
  tipAmount?: number | { toString(): string } | null
  method: string
}

export interface PaymentMethodTotal {
  method: string
  total: number
  count: number
}

/**
 * Aggregate per-payment analytics rows into per-method totals (desc by total), money rounded to cents.
 * WHY includeTips: the dashboard payment-methods panel is tips-INCLUSIVE (sales-summary
 * .dashboard.service.ts:1041 sums amount+tipAmount). "grossCollected" must pass includeTips=true
 * to actually reconcile with that panel; "netSales" leaves it false because tips are not sales.
 */
export function summarizeByPaymentMethod(payments: AnalyticsPaymentRow[], includeTips = false): PaymentMethodTotal[] {
  const map = new Map<string, { total: number; count: number }>()
  for (const p of payments) {
    const method = p.method || 'UNKNOWN'
    const existing = map.get(method) || { total: 0, count: 0 }
    existing.total += Number(p.amount) + (includeTips ? Number(p.tipAmount ?? 0) : 0)
    existing.count += 1
    map.set(method, existing)
  }
  return Array.from(map.entries())
    .map(([method, d]) => ({ method, total: round2(d.total), count: d.count }))
    .sort((a, b) => b.total - a.total)
}

/**
 * Same output as summarizeByPaymentMethod, but from totals ALREADY summed in Postgres
 * (aggregatePaymentsByMethod) — one row per method instead of one per payment.
 * 2026-09-01: the per-row path materialized the whole range ("this year" = 24k rows).
 */
export function methodTotalsFromAggregates(rows: AnalyticsMethodTotal[], includeTips = false): PaymentMethodTotal[] {
  return (
    rows
      .map(r => ({ method: r.method || 'UNKNOWN', total: round2(r.amount + (includeTips ? r.tips : 0)), count: r.count }))
      // GROUP BY no garantiza orden: el desempate por nombre hace la salida determinista.
      .sort((a, b) => b.total - a.total || a.method.localeCompare(b.method))
  )
}

export interface ChannelMixRow {
  channel: string
  revenue: number
  count: number
  percentage: number
}

/** Top channels by revenue (desc), rounded. The service already sorts; we re-sort defensively. */
export function rankChannels(rows: ChannelMixRow[], limit = 20): ChannelMixRow[] {
  return [...rows]
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit)
    .map(c => ({ channel: c.channel, revenue: round2(c.revenue), count: c.count, percentage: round2(c.percentage) }))
}

export interface PeakHourRow {
  hour: number
  sales: number
  transactions: number
}

/** Order peak-hour buckets by hour ascending (0–23, venue tz) for a readable daily profile; round sales. */
export function summarizePeakHours(rows: PeakHourRow[]): PeakHourRow[] {
  return [...rows].sort((a, b) => a.hour - b.hour).map(h => ({ hour: h.hour, sales: round2(h.sales), transactions: h.transactions }))
}

export interface TipPaymentRow {
  createdAt: string
  tips: Array<{ amount: number | { toString(): string } | null }>
}

export interface DailyTips {
  date: string
  tips: number
  count: number
}

/**
 * Aggregate per-payment tip rows into venue-local daily buckets (date in `timezone`),
 * plus a period total. Counts only payments that actually carried a tip; days with no
 * tips don't appear. Money rounded to cents.
 */
export function summarizeTipsByDay(payments: TipPaymentRow[], timezone: string): { total: number; count: number; byDay: DailyTips[] } {
  const map = new Map<string, { tips: number; count: number }>()
  let total = 0
  let count = 0
  for (const p of payments) {
    const tipSum = p.tips.reduce((s, t) => s + Number(t.amount), 0)
    if (tipSum <= 0) continue
    // El día de NEGOCIO (hz:117e7d39:D6): la propina de la 1:30 a. m. es del día anterior, como en `staff_tips` y el panel.
    const date = diaDeNegocioDe(new Date(p.createdAt), timezone)
    const existing = map.get(date) || { tips: 0, count: 0 }
    existing.tips += tipSum
    existing.count += 1
    map.set(date, existing)
    total += tipSum
    count += 1
  }
  const byDay = Array.from(map.entries())
    .map(([date, d]) => ({ date, tips: round2(d.tips), count: d.count }))
    .sort((a, b) => a.date.localeCompare(b.date))
  return { total: round2(total), count, byDay }
}

export interface StaffTipPaymentRow {
  tipAmount: number | { toString(): string } | null
  processedById?: string | null
  processedByName?: string | null
}

export interface StaffTipsRow {
  staffId: string
  name: string
  tips: number
  payments: number
}

/**
 * Attribute each payment's tip to the staff who PROCESSED it (Payment.processedById) —
 * the SAME rule the cash-closeout (corte de caja) uses — ranked by tips desc. Payments
 * nobody processed (QR/self-serve, legacy) land in `unattributed`, so `total` still
 * matches tips_over_time to the cent. Counts only payments that actually carried a tip
 * (mirrors summarizeTipsByDay).
 */
export function aggregateStaffTips(payments: StaffTipPaymentRow[]): {
  total: number
  count: number
  staff: StaffTipsRow[]
  unattributed: { tips: number; payments: number }
} {
  const map = new Map<string, { name: string; tips: number; payments: number }>()
  const unattributed = { tips: 0, payments: 0 }
  let total = 0
  let count = 0
  for (const p of payments) {
    const tip = Number(p.tipAmount ?? 0)
    if (tip <= 0) continue
    total += tip
    count += 1
    if (!p.processedById) {
      unattributed.tips += tip
      unattributed.payments += 1
      continue
    }
    const existing = map.get(p.processedById) || { name: p.processedByName || 'Sin nombre', tips: 0, payments: 0 }
    existing.tips += tip
    existing.payments += 1
    map.set(p.processedById, existing)
  }
  const staff = Array.from(map.entries())
    .map(([staffId, s]) => ({ staffId, name: s.name, tips: round2(s.tips), payments: s.payments }))
    .sort((a, b) => b.tips - a.tips)
  return { total: round2(total), count, staff, unattributed: { tips: round2(unattributed.tips), payments: unattributed.payments } }
}

/**
 * Same output as aggregateStaffTips, but from tips ALREADY summed per processor in
 * Postgres (aggregateTipsByProcessor) — one row per cashier, never one per payment.
 * The `processedById: null` row is the unattributed bucket (QR/self-serve/legacy).
 */
export function rankProcessorTips(rows: AnalyticsProcessorTips[]): ReturnType<typeof aggregateStaffTips> {
  const unattributed = { tips: 0, payments: 0 }
  const staff: StaffTipsRow[] = []
  let total = 0
  let count = 0
  for (const r of rows) {
    if (r.payments <= 0) continue
    total += r.tips
    count += r.payments
    if (!r.processedById) {
      unattributed.tips += r.tips
      unattributed.payments += r.payments
      continue
    }
    staff.push({ staffId: r.processedById, name: r.processedByName || 'Sin nombre', tips: round2(r.tips), payments: r.payments })
  }
  // GROUP BY no garantiza orden: el desempate por id hace la salida determinista.
  staff.sort((a, b) => b.tips - a.tips || a.staffId.localeCompare(b.staffId))
  return { total: round2(total), count, staff, unattributed: { tips: round2(unattributed.tips), payments: unattributed.payments } }
}

/**
 * YYYY-MM-DD that exists on the calendar — rejects rollover traps like 2026-02-30
 * (JS Date silently becomes March 2) and 2026-13-01 (Invalid Date → RangeError).
 * Component math only (no Date-parsing of the string), so it is host-tz-independent.
 */
const isoVenueDay = () =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato de fecha inválido: usa YYYY-MM-DD')
    .refine(s => {
      const [y, m, d] = s.split('-').map(Number)
      return m >= 1 && m <= 12 && d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
    }, 'Fecha inválida: no existe en el calendario')

/** Cuáles de estos tenders son el de saldo de tarjeta de regalo. Sin tenders, ninguna consulta. */
async function tendersDeSaldoDeRegalo(ids: Array<string | null | undefined>): Promise<Set<string>> {
  const unicos = [...new Set(ids.filter((id): id is string => !!id))]
  if (unicos.length === 0) return new Set()
  const filas = await prisma.venueTenderType.findMany({
    where: { id: { in: unicos }, systemKind: 'GIFT_CARD' },
    select: { id: true },
    take: unicos.length,
  })
  return new Set(filas.map(f => f.id))
}

export function registerSalesTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'daily_sales',
    'Sales for a local calendar day across your venues (or one venue). Each venue is evaluated in its own timezone, so an all-venues total does not shift Cancún/Tijuana edge-of-day payments into the wrong day. Returns completed-payment count, gross total, and a breakdown by payment method, type (REGULAR/FAST), and merchant account (card money by merchantAccountId; cash excluded). Defaults to today; pass venueId to focus one venue (must be in your scope). Gift cards: payments that SELL gift cards are not sales — they are left out of gross/byMethod/byType and reported in giftCardLoads (paid gift-card sales, net of cancellations); byMerchantAccount is card money, so a gift card sold by card stays in it; payments made WITH gift-card balance appear in byMethod as GIFT_CARD (never mixed into OTHER). Reservation prepayments: what a guest paid online when booking is applied to the bill when they arrive; it is not money received that day, so it is left out of gross/byMethod/byType/completedCount and reported in reservationPrepaymentsApplied, only for bills already fully paid (a bill that still owes is not a sale yet; sales of the day = gross + reservationPrepaymentsApplied, like the dashboard sales summary); undoing an arrival is not a refund and is left out too.',
    {
      venueId: z.string().optional().describe('Focus one venue (must be in your scope); omit for all your venues'),
      date: isoVenueDay().optional().describe("ISO date YYYY-MM-DD; defaults to today, evaluated independently in each venue's timezone"),
    },
    async ({ venueId, date }) => {
      const where = guard.venueFilter(venueId) // throws if venueId is out of scope
      if (venueId) guard.requirePermission('analytics:read', venueId) // single-venue focus: hard-deny if the role lacks it
      // All-venues path: restrict to venues where the caller holds analytics:read (mirror the dashboard read gate),
      // so a low-role staffer can't read revenue across the org that the dashboard would 403.
      const readable = venueId
        ? [venueId]
        : scope.allowedVenueIds.filter(v => {
            const access = scope.perVenueAccess.get(v)
            return !!access && hasPermission(access, 'analytics:read')
          })
      where.venueId = { in: readable }
      // A local calendar day is a different UTC range in Cancún, CDMX and Tijuana. A focused
      // venue needs one range; an all-venues roll-up needs one (venueId + range) OR branch per
      // venue. A single CDMX range silently shifts edge-of-day sales for other Mexican zones.
      if (!readable.length)
        return text({ ok: false, permissionDenied: true, error: 'No tienes permiso analytics:read en ninguna sucursal de esta conexión.' })
      const focusedVenue = venueId
        ? await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true, currency: true } })
        : null
      const venueRows = venueId
        ? focusedVenue
          ? [{ id: venueId, ...focusedVenue }]
          : []
        : await prisma.venue.findMany({
            where: { id: { in: readable } },
            select: { id: true, timezone: true, currency: true },
            take: readable.length,
          })
      if (venueRows.length !== readable.length)
        return text({
          ok: false,
          contextChanged: true,
          error: 'Cambió el conjunto de sucursales. Vuelve a consultar; no se calculó un total parcial.',
        })
      // Día de NEGOCIO (hz:117e7d39:D6), de las 4:00 a. m. a 1 ms antes de las 4:00 del día siguiente, en la zona de CADA sucursal: sin
      // fecha, el de hoy (a la 1:30 a. m. todavía es ayer).
      const windows = venueRows.map(v => {
        const timezone = v.timezone || 'America/Mexico_City'
        const dia = date ?? hoyDeNegocio(timezone)
        return { venueId: v.id, timezone, start: inicioDelDiaDeNegocio(dia, timezone), end: finDelDiaDeNegocio(dia, timezone) }
      })
      // D93 («B», como Square): un cobro hecho sin internet cuenta en el día de su hora REAL (la del aparato), no en el de su llegada,
      // igual que el resumen de ventas. `dondeHoraRealEntre` envuelve en AND; los usos de abajo también (nunca se pisan las llaves).
      const rangos = windows.map(w => dondeHoraRealEntre({ venueId: w.venueId }, w.start, w.end))
      const paymentWhere: Prisma.PaymentWhereInput = venueId
        ? { AND: [where, rangos[0]] }
        : windows.length
          ? { AND: [where, { OR: rangos }] }
          : { venueId: { in: [] as string[] } }
      // Tarjetas de regalo (spec §7): lo cargado en tarjetas no es venta; va en `giftCardLoads`. Tres consultas en paralelo, nunca
      // una por sucursal: las ventas; las cargas (cuentas de tarjetas PAGADAS, r1 M-1); y el dinero de cuentas de tarjetas que cayó en
      // un comercio (r1, Fix 1): `byMerchantAccount` es dinero por comercio y tiene que cuadrar con su depósito.
      // hz:fa9494ad:D14 (Codex c2 #6): «Pagado en línea» (lo que la clienta pagó al reservar, aplicado al llegar) y su reverso al
      // deshacer la llegada no son dinero del día: fuera de lo cobrado, como el Resumen de ventas; lo aplicado va aparte
      // (`reservationPrepaymentsApplied`), para que la venta del día = lo cobrado + lo aplicado. c3 #4: sólo de cuentas que YA son
      // venta, con la misma bandera del panel (`sqlCuentaQueEsVenta`): una cuenta que todavía debe va a «Sin cobrar», no a ventas.
      const [groups, cargas, dineroDeTarjetasPorComercio, anticipos, encargos] = await Promise.all([
        prisma.payment.groupBy({
          by: ['venueId', 'method', 'type', 'merchantAccountId', 'tenderTypeId'],
          where: {
            AND: [paymentWhere, { status: 'COMPLETED', order: WHERE_ORDEN_SIN_TARJETAS }, WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT],
          },
          _sum: { amount: true, tipAmount: true },
          _count: { _all: true },
        }),
        prisma.payment.groupBy({
          by: ['venueId'],
          where: { AND: [paymentWhere, { status: 'COMPLETED', order: WHERE_CUENTA_DE_TARJETAS_PAGADA }] },
          _sum: { amount: true },
        }),
        prisma.payment.groupBy({
          by: ['venueId', 'merchantAccountId'],
          where: { AND: [paymentWhere, { status: 'COMPLETED', merchantAccountId: { not: null }, order: WHERE_ORDEN_DE_TARJETAS }] },
          _sum: { amount: true, tipAmount: true },
        }),
        prisma.$queryRaw<Array<{ venueId: string; aplicado: Prisma.Decimal | number | null }>>(Prisma.sql`
          SELECT p."venueId", SUM(p.amount) AS aplicado
          FROM "Payment" p JOIN "Order" o ON o.id = p."orderId"
          WHERE p.status = 'COMPLETED' AND ${sqlPaymentIsReservationPrepayment('p')}
            AND (${Prisma.join(
              windows.map(w => Prisma.sql`(p."venueId" = ${w.venueId} AND ${sqlRangoHoraRealSql('p', w.start, w.end)})`),
              ' OR ',
            )})
            AND o.status NOT IN ('CANCELLED', 'DELETED') AND ${Prisma.raw(sqlCuentaQueEsVenta('o'))}
          GROUP BY p."venueId"`),
        encargosPorVentana(windows, alias =>
          alias === 'o'
            ? `'|'`
            : `(CASE WHEN ${sqlCobroNoEsSaldoDeRegaloTexto('p')} THEN p.method::text ELSE 'GIFT_CARD' END) || '|' || COALESCE(p.type::text, 'UNKNOWN')`,
        ),
      ])
      const tendersDeSaldo = await tendersDeSaldoDeRegalo(groups.map(g => g.tenderTypeId))
      const rows: Array<SalesInput & { venueId: string }> = groups.map(group => ({
        venueId: group.venueId,
        // Lo pagado con saldo es GIFT_CARD, nunca OTHER.
        method: group.tenderTypeId && tendersDeSaldo.has(group.tenderTypeId) ? 'GIFT_CARD' : group.method,
        type: group.type,
        merchantAccountId: group.merchantAccountId,
        amount: group._sum.amount ?? 0,
        tipAmount: group._sum.tipAmount ?? 0,
        status: 'COMPLETED',
        paymentCount: group._count._all,
      }))
      // Un encargo es venta el día en que queda pagado: sus abonos salen de su forma de pago y su tipo (el dinero del comercio no se
      // toca), y ese día entra en su propio renglón lo que ya se había recibido, para que las formas de pago sumen la venta.
      for (const e of encargos) {
        const [method, type] = e.cubeta.split('|')
        const ajuste = ajusteDeEncargos(e)
        const abonado = e.abonos - e.abonosPropina
        const comun = { venueId: e.venueId, status: 'COMPLETED' }
        rows.push(
          { ...comun, method, type, amount: -abonado, paymentCount: ajuste.cobros },
          { ...comun, method: YA_RECIBIDO, type: YA_RECIBIDO, amount: ajuste.importe + abonado, paymentCount: 0 },
        )
      }
      const resumir = (r: SalesInput[]) => {
        const s = summarizeSales(r)
        return encargos.length ? { ...s, gross: round2(s.gross), byMethod: sinCeros(s.byMethod), byType: sinCeros(s.byType) } : s
      }
      const currencies = new Map(venueRows.map(v => [v.id, (v.currency || 'UNKNOWN').toUpperCase()]))
      const cargasPorMoneda = new Map<string, number>()
      for (const c of cargas) {
        const moneda = currencies.get(c.venueId) ?? 'UNKNOWN'
        cargasPorMoneda.set(moneda, (cargasPorMoneda.get(moneda) ?? 0) + Number(c._sum.amount ?? 0))
      }
      const anticiposPorMoneda = new Map<string, number>()
      for (const a of anticipos) {
        const moneda = currencies.get(a.venueId) ?? 'UNKNOWN'
        anticiposPorMoneda.set(moneda, (anticiposPorMoneda.get(moneda) ?? 0) + Number(a.aplicado ?? 0))
      }
      // El dinero de tarjetas vendidas con tarjeta bancaria, sumado al de su comercio (con propina, como `summarizeSales`). Lo pagado
      // con saldo nunca llega aquí: no tiene comercio.
      const conDineroDeTarjetas = (porComercio: Record<string, number>, moneda?: string): Record<string, number> => {
        const total = { ...porComercio }
        for (const f of dineroDeTarjetasPorComercio) {
          if (!f.merchantAccountId || (moneda && (currencies.get(f.venueId) ?? 'UNKNOWN') !== moneda)) continue
          total[f.merchantAccountId] = (total[f.merchantAccountId] ?? 0) + Number(f._sum.amount ?? 0) + Number(f._sum.tipAmount ?? 0)
        }
        return total
      }
      const totalsByCurrency = [...new Set(currencies.values())].sort().map(currency => {
        const deLaMoneda = resumir(rows.filter(row => currencies.get(row.venueId) === currency))
        return {
          currency,
          ...deLaMoneda,
          byMerchantAccount: conDineroDeTarjetas(deLaMoneda.byMerchantAccount, currency),
          giftCardLoads: round2(cargasPorMoneda.get(currency) ?? 0),
          reservationPrepaymentsApplied: round2(anticiposPorMoneda.get(currency) ?? 0),
          ...abonosDeEncargos(sumarEncargos(encargos.filter(e => currencies.get(e.venueId) === currency))),
        }
      })
      const summary = resumir(rows)
      summary.byMerchantAccount = conDineroDeTarjetas(summary.byMerchantAccount)
      const mixedCurrencies = totalsByCurrency.length > 1
      const window = venueId
        ? { start: windows[0].start.toISOString(), end: windows[0].end.toISOString(), timezone: windows[0].timezone }
        : {
            date: date ?? null,
            timezone: 'PER_VENUE',
            byVenue: windows.map(w => ({
              venueId: w.venueId,
              timezone: w.timezone,
              start: w.start.toISOString(),
              end: w.end.toISOString(),
            })),
          }
      return text({
        window,
        diaDeNegocio: DIA_DE_NEGOCIO_EN_LA_SALIDA,
        venuesInScope: readable.length,
        coverage: {
          organizationId: scope.activeOrg,
          requestedVenueCount: venueId ? 1 : scope.allowedVenueIds.length,
          includedVenueCount: readable.length,
          excludedVenueCount: venueId ? 0 : scope.allowedVenueIds.length - readable.length,
          complete: venueId ? true : readable.length === scope.allowedVenueIds.length,
          ...(readable.length < (venueId ? 1 : scope.allowedVenueIds.length)
            ? { message: 'Total parcial: sólo incluye las sucursales donde tienes permiso de consultar ventas.' }
            : {}),
        },
        ...summary,
        giftCardLoads: round2([...cargasPorMoneda.values()].reduce((s, n) => s + n, 0)),
        reservationPrepaymentsApplied: round2([...anticiposPorMoneda.values()].reduce((s, n) => s + n, 0)),
        ...(mixedCurrencies ? {} : abonosDeEncargos(sumarEncargos(encargos))),
        ...(totalsByCurrency.some(t => YA_RECIBIDO in t.byMethod) ? { workOrderNote: NOTA_DE_YA_RECIBIDO } : {}),
        currency: mixedCurrencies ? null : (totalsByCurrency[0]?.currency ?? null),
        totalsByCurrency,
        ...(mixedCurrencies
          ? {
              gross: null,
              byMethod: null,
              byType: null,
              byMerchantAccount: null,
              giftCardLoads: null,
              reservationPrepaymentsApplied: null,
              currencyNote:
                'Monedas distintas: los importes están separados en totalsByCurrency; no se suman ni se convierten automáticamente.',
            }
          : {}),
      })
    },
  )

  server.tool(
    'top_products',
    'Best-selling menu items in a venue you can access, over a date range (defaults to the last 7 days), ranked by units sold. Answers "what sells the most?". Pass venueId; optionally fromDate/toDate (YYYY-MM-DD) and a limit.',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      limit: z.number().int().positive().max(50).optional().describe('How many top items to return (default 10)'),
    },
    async ({ venueId, fromDate, toDate, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const data = (await getVenueChartData(venueId, 'best-selling-products', { fromDate, toDate })) as {
        products: BestSellingProduct[]
      }
      const top = rankTopProducts(data.products, limit ?? 10)
      return text({ venueId, count: top.length, topProducts: top })
    },
  )

  server.tool(
    'staff_ranking',
    'Who sells the most — staff ranked by revenue in a venue you can access, over a date range (default last 7 days). Each entry: name, revenue, orders, tips, average ticket. Answers "¿quién vende más / mejor vendedor?". Revenue here is attributed to the order CREATOR and is total sales — it is NOT a commission base. ⚠️ To answer anything about COMMISSIONS ("¿cuánto de comisión ganó X?") do NOT multiply this revenue by a rate — use the staff_commission tool (commission is paid to the SERVER, only over commissionable categories, at the tiered rate). The `tips` column is ALSO creator-attributed — for the tips an employee COLLECTED use the staff_tips tool, and for what the business OWES someone in its pay receipt (commissions and, if paid there, tips) use staff_service_pay_detail; never this column. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD) and a limit.',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      limit: z.number().int().positive().max(50).optional().describe('How many top staff to return (default 10)'),
    },
    async ({ venueId, fromDate, toDate, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const ranking = (await getVenueChartData(venueId, 'staff-ranking', { fromDate, toDate })) as StaffRankingRow[]
      const top = rankTopStaff(ranking, limit ?? 10)
      return text({ venueId, count: top.length, staff: top })
    },
  )

  server.tool(
    'category_mix',
    'Sales mix by menu category in a venue you can access, over a date range (default last 7 days): revenue, units, and % of revenue per category, ranked by revenue. Answers "¿qué categorías venden más?". When the venue uses reporting areas (an optional label on a category that groups several categories into one total, e.g. "Panadería"), each category also returns its `reportArea` (null = no area) and `reportAreas` returns the total per area over ALL categories of the period (revenue, units, % of revenue, number of categories; the last entry with reportArea null is the categories without an area) — it answers "¿cuánto vendió Panadería?". Pass venueId; optionally fromDate/toDate (YYYY-MM-DD) and a limit.',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      limit: z.number().int().positive().max(50).optional().describe('How many categories to return (default 20)'),
    },
    async ({ venueId, fromDate, toDate, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      // Las áreas son un añadido: si su lectura falla, el mix sale como siempre (sin áreas) en vez de perder la respuesta.
      const areas = await areasParaReporte(venueId, 'category_mix')
      // Un negocio sin áreas recibe lo de siempre, del mismo query de la gráfica. Con áreas el mix se pide con el DATO de la
      // categoría, para ligar cada renglón con la suya (las ventas sin categoría, con ninguna).
      if (!areas || areas.size === 0) {
        const top = rankCategories(
          (await getVenueChartData(venueId, 'category-mix', { fromDate, toDate })) as CategoryMixRow[],
          limit ?? 20,
        )
        return text({ venueId, count: top.length, categories: top })
      }
      const rows = await getVenueCategoryMix(venueId, { fromDate, toDate })
      const { categories, reportAreas } = mixConAreas(rows, areas, limit ?? 20)
      return text({ venueId, count: categories.length, categories, ...(reportAreas ? { reportAreas } : {}) })
    },
  )

  server.tool(
    'sales_by_payment_method',
    'Sales by payment method (cash, card, etc.) in a venue you can access, over a date range (default last 7 days). Returns TWO figures per method: `grossCollected` = everything that landed by method INCLUDING tips, net of refunds (refunds are negative Payment rows) and including cancelled orders — this is the figure that reconciles 1:1 with the dashboard "Métodos de Pago" panel. `netSales` = net SALES: sale value minus refunds, EXCLUDING cancelled orders and EXCLUDING tips. The difference is net tips plus the net contribution of cancelled-order payments; do not assume either figure is always greater. Answers "¿cuánto en efectivo vs tarjeta?". Dates are venue-LOCAL and the full toDate day is included. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD). Gift cards: grossCollected is money received, so a gift card SOLD stays in the method it was paid with and payments made WITH gift-card balance are left out (no new money); netSales is sales, so it leaves gift-card sales out (reported apart in giftCardLoads) and shows payments made with gift-card balance as GIFT_CARD. So when gift cards are involved, the difference between the two figures also includes gift cards sold (only in grossCollected) and payments made with balance (only in netSales).',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD venue-local (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD venue-local, INCLUSIVE of the whole day (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })

      // Venue-local BUSINESS-day boundaries in real UTC (hz:117e7d39:D6) — fromDate→its 4:00 a. m., toDate→1 ms before 4:00 a. m. of the
      // next day (inclusive).
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      const { from, to } = parseDbDateRange(fromDate, toDate, tz, 7, HORA_DE_CORTE)

      // Two passes with DIFFERENT filters, one per figure — WHY each flag is set this way:
      // - grossCollected: includeRefunds=true (subtract refund negatives) + includeCancelled
      //   (excludeCancelledOrders=false) EXACTLY mirrors the dashboard panel query
      //   (COMPLETED, no order-status filter), so the two reconcile 1:1.
      // - netSales: includeRefunds=true too — the OLD code left this false, which meant
      //   "netSales" never actually subtracted refunds (the bug: a field labeled "net of
      //   refunds" that ignored them). excludeCancelledOrders=true keeps it a clean sales figure.
      // Summed in Postgres (one row per method) — the per-payment fetch materialized the
      // whole range in Node (2026-09-01 query-guard incident, "this year" = 24k rows).
      // Tarjetas de regalo (B5 r1): gross es la vista de DINERO (la venta de una tarjeta en su método real, sin lo pagado con saldo);
      // net es la vista de VENTAS (sin la venta de tarjetas, con lo pagado con saldo como GIFT_CARD).
      // Encargos: un abono es dinero el día en que entra y venta el día en que su cuenta queda pagada (hz:57ef22f9).
      const [grossRows, netRows, cargas, { porForma, workOrderPayments }] = await Promise.all([
        aggregatePaymentsByMethod(venueId, { fromDate: from, toDate: to, includeRefunds: true, excludeCancelledOrders: false }, 'dinero'),
        aggregatePaymentsByMethod(venueId, { fromDate: from, toDate: to, includeRefunds: true, excludeCancelledOrders: true }, 'ventas'),
        aggregateGiftCardLoads(venueId, { fromDate: from, toDate: to, includeRefunds: true, excludeCancelledOrders: true }),
        abonosPorFormaDePago(venueId, tz, from, to),
      ])
      const ventas = new Map(netRows.map(r => [r.method, r]))
      for (const { method, amount, count } of porForma) {
        const r = ventas.get(method) ?? { method, amount: 0, tips: 0, count: 0 }
        ventas.set(method, { ...r, amount: r.amount + amount, count: r.count + count })
        if (ventas.get(method)!.count === 0) ventas.delete(method)
      }
      // grossCollected is tips-INCLUSIVE (true) to match the dashboard panel; netSales is
      // amount-only (false) because tips are not sales revenue.
      const grossByMethod = methodTotalsFromAggregates(grossRows, true)
      const netByMethod = methodTotalsFromAggregates([...ventas.values()], false)

      return text({
        venueId,
        window: { from: from.toISOString(), to: to.toISOString(), timezone: tz },
        grossCollected: { total: round2(grossByMethod.reduce((s, m) => s + m.total, 0)), byMethod: grossByMethod },
        netSales: { total: round2(netByMethod.reduce((s, m) => s + m.total, 0)), byMethod: netByMethod },
        giftCardLoads: { total: round2(cargas.amount), count: cargas.count },
        ...(workOrderPayments ? { workOrderPayments } : {}),
        ...avisoPuenteQr(grossRows.legacyUnavailable || netRows.legacyUnavailable),
        note:
          'grossCollected = todo lo que entró por método INCLUYENDO propinas, ya neteados los reembolsos (filas negativas) e incluyendo órdenes canceladas — cuadra 1:1 con el panel "Métodos de Pago" del dashboard. netSales = ventas netas: valor de venta menos reembolsos, SIN canceladas y SIN propinas.' +
          ' Tarjetas de regalo: grossCollected es dinero, así que la venta de una tarjeta se queda en el método con que se pagó y lo pagado con saldo no entra (no es dinero nuevo); netSales es venta, así que deja fuera la venta de tarjetas (va aparte en giftCardLoads) y muestra lo pagado con saldo como GIFT_CARD. Por eso, con tarjetas de regalo, la diferencia entre las dos cifras también incluye las tarjetas vendidas (sólo en grossCollected) y lo pagado con saldo (sólo en netSales).' +
          (workOrderPayments
            ? ' Encargos: workOrderPayments = los abonos que entraron en el periodo y todavía no son venta, con propina y menos lo devuelto; están en grossCollected y no en netSales. Cuando un encargo queda pagado completo, netSales cuenta ese día todos sus cobros, cada uno en su forma de pago, aunque hayan entrado antes.'
            : ''),
      })
    },
  )

  server.tool(
    'channel_mix',
    'Sales by order channel/type (dine-in, takeout, delivery, etc.) in a venue you can access, over a date range (default last 7 days): revenue, order count, and % of revenue per channel, ranked by revenue. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD) and a limit.',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      limit: z.number().int().positive().max(50).optional().describe('How many channels to return (default 20)'),
    },
    async ({ venueId, fromDate, toDate, limit }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const rows = (await getVenueChartData(venueId, 'channel-mix', { fromDate, toDate })) as ChannelMixRow[]
      const channels = rankChannels(rows, limit ?? 20)
      return text({ venueId, count: channels.length, channels })
    },
  )

  server.tool(
    'peak_hours',
    'Busiest hours of the day in a venue you can access, over a date range (default last 7 days): sales and transaction count per hour of day (0–23, venue timezone), ordered by hour. Answers "¿cuáles son mis horas pico?". Pass venueId; optionally fromDate/toDate (YYYY-MM-DD).',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const rows = (await getVenueChartData(venueId, 'peak-hours', { fromDate, toDate })) as PeakHourRow[]
      const hours = summarizePeakHours(rows)
      return text({ venueId, hours })
    },
  )

  server.tool(
    'tips_over_time',
    'Tips collected in a venue you can access, bucketed by day (venue timezone), over a date range (default last 7 days): per-day tip total + tipped-transaction count, plus the period total. Answers "¿cómo van las propinas?". VENUE-level only — for tips collected PER EMPLOYEE use the staff_tips tool, and for what the business OWES someone in its pay receipt use staff_service_pay_detail; never split this total yourself. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD).',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Los reportes avanzados') // PRO tier
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const data = (await getVenueChartData(venueId, 'tips-over-time', { fromDate, toDate })) as {
        payments: TipPaymentRow[]
        legacyUnavailable?: true
      }
      const result = summarizeTipsByDay(data.payments, tz)
      return text({ venueId, ...result, ...avisoPuenteQr(data.legacyUnavailable) })
    },
  )

  server.tool(
    'staff_tips',
    'Tips each employee COLLECTED in a venue you can access, over a date range (default last 7 days). Attribution rule: each payment\'s tip goes to the staff who PROCESSED that payment, the SAME rule as the cash-closeout ("corte de caja"), so figures match what the venue already reviews there. Per staff: total tips + tipped-payment count; QR/self-serve payments nobody processed appear under `unattributed`; `total` equals tips_over_time for the same window. Answers "¿cuánta propina cobró X? / propinas cobradas por empleado". ⚠️ This is NOT what the business owes: when tips are paid inside the pay receipt they go to whoever SERVED the order, so "¿cuánto se le debe a X?" is answered by staff_service_pay_detail. Do NOT answer per-employee tip questions from staff_ranking — its `tips` column is attributed to the order CREATOR. Pass venueId; optionally staffId, fromDate/toDate (YYYY-MM-DD, venue-local, toDate inclusive).',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      staffId: z.string().optional().describe('Focus one employee; omit for all staff'),
      fromDate: isoVenueDay().optional().describe('Start date YYYY-MM-DD venue-local (default: 7 days ago)'),
      toDate: isoVenueDay().optional().describe('End date YYYY-MM-DD venue-local, INCLUSIVE of the whole day (default: today)'),
    },
    async ({ venueId, staffId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'Las propinas por empleado') // PRO tier — same family as staff_ranking/tips_over_time
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const tz = (await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
      // Explicit dates: venue-local BUSINESS-day boundaries (hz:117e7d39:D6), the same construction as getVenueChartData. Omitted
      // dates: rolling last-7-days instants, mirroring tips_over_time's parseDateRange fall-through — so `total == tips_over_time`
      // holds with AND without dates.
      const from = fromDate ? inicioDelDiaDeNegocio(fromDate, tz) : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
      const to = toDate ? finDelDiaDeNegocio(toDate, tz) : new Date()
      // Same payment universe as tips_over_time (COMPLETED, no refunds, no cancelled orders,
      // MindForm legacy QR included) so both tools cuadran to the cent.
      // Summed per cashier in Postgres — never one row per payment (2026-09-01 incident).
      const porCajero = await aggregateTipsByProcessor(venueId, { fromDate: from, toDate: to })
      const result = rankProcessorTips(porCajero)
      const staff = staffId ? result.staff.filter(s => s.staffId === staffId) : result.staff
      return text({
        venueId,
        window: { from: from.toISOString(), to: to.toISOString(), timezone: tz },
        total: result.total, // venue total for the window (== tips_over_time), even when staffId narrows `staff`
        tippedPayments: result.count,
        staff,
        unattributed: result.unattributed,
        ...avisoPuenteQr(porCajero.legacyUnavailable), // se lee del arreglo original: `rankProcessorTips` no la conserva
        note: 'Propina atribuida a quien COBRÓ cada pago — la misma regla que el corte de caja. `unattributed` = pagos sin cajero (QR/autoservicio). NO uses los "tips" de staff_ranking para esta pregunta (ésos van al creador de la orden).',
      })
    },
  )

  server.tool(
    'settlement_calendar',
    'When your card money lands ("¿cuándo cae mi dinero?") for a venue you can access, over a date range (default last 7 days). Estimate based on each merchant account\'s settlement rule (business days + Mexican holidays + cutoff); cash is excluded because it is immediate. Returns a per-day calendar (settlement date + status settled/pending/projected, grouped by merchant with net-to-receive and commission) plus each merchant\'s soonest settlement date. Answers "¿cuándo me depositan / cuándo cae el dinero de tarjeta?". Pass venueId; optionally fromDate/toDate (YYYY-MM-DD).',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('settlements:read', venueId) // settlement data (when/how much money lands) → mirror the dashboard /available-balance/settlement-calendar endpoint gate; more sensitive than general analytics
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'El calendario de liquidación') // PRO tier (same code as the dashboard reconciliation block)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      const start = venueStartOfDay(tz, fromDate ? new Date(`${fromDate}T12:00:00`) : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
      const end = venueEndOfDay(tz, toDate ? new Date(`${toDate}T12:00:00`) : undefined)
      const { calendar, nextByMerchant } = await computeSettlementProjection(venueId, start, end, tz)
      return text({
        venueId,
        window: { start: start.toISOString(), end: end.toISOString() },
        timezone: tz,
        calendar,
        nextByMerchant: Array.from(nextByMerchant.entries()).map(([merchantAccountId, v]) => ({ merchantAccountId, ...v })),
      })
    },
  )

  server.tool(
    'settlement_week',
    'How much card money LANDS in the bank on each day of a Monday–Sunday week ("¿cuánto me cae cada día esta semana?") for a venue you can access. By SETTLEMENT date: a Friday sale that settles Monday shows on Monday, regardless of when it was sold. Recomputed live via the corrected settlement engine (business days + Mexican holidays incl. Semana Santa + cutoff, in the venue timezone). Cash is excluded (immediate). Returns the Monday–Sunday days with gross/commission/net + breakdown by merchant and by card type, plus the week total. Pass venueId; optionally weekStart (YYYY-MM-DD, any day in the target week; default: current week). Plan-gated feature (ADVANCED_REPORTS): the plan that includes it comes from the current plan offer — the server enforces plan access.',
    {
      venueId: z.string().describe('Venue to analyze (must be in your scope)'),
      weekStart: z.string().optional().describe('Any date YYYY-MM-DD in the target week (default: current week)'),
    },
    async ({ venueId, weekStart }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('settlements:read', venueId) // settlement data (when/how much money lands) → mirror the dashboard /available-balance/settlement-week endpoint gate; same as available_balance + settlement_calendar
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'El calendario semanal de liquidación')
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      const bounds = venueWeekBounds(weekStart, tz)
      const week = await getSettlementsLandingInWeek(venueId, bounds.weekStart, bounds.weekEnd, tz)
      return text({ venueId, timezone: tz, ...week })
    },
  )

  server.tool(
    'available_balance',
    'How much money a venue you can access actually has — "¿cuánto tengo disponible? ¿cuánto pendiente? ¿cuándo y cuánto me depositan?". Returns: availableNow (already settled, withdrawable), pendingSettlement (card money still in transit), the estimated NEXT settlement (date + amount), plus the period totalSales and totalFees. Also a per-card-type breakdown (debit/credit/amex/cash) with how much is settled vs pending and the typical settlement days — so you can see which card is slow. If refunds exceeded what landed on a past day, the summary moves that shortfall from availableNow to pendingSettlement and subtracts it from the next deposit, while byCardType does not: when they differ, answer with the summary. pendingDeduction is that shortfall (refunds, or fees larger than the charge): pendingSettlement and the next amount ALREADY have it subtracted, never subtract it again; with no next settlement date, tell them it will come out of their next deposit. Cash counts as instant (0 fees) and only since the last cash closeout. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD) to bound the period (default: all time). Read-only. Plan-gated feature (ADVANCED_REPORTS): the plan that includes it comes from the current plan offer — the server enforces plan access and returns a clear message if the venue is not entitled, so do NOT pre-judge plan eligibility yourself.',
    {
      venueId: z.string().describe('Venue whose balance to read (must be in your scope)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: all time)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
    },
    async ({ venueId, fromDate, toDate }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      guard.requirePermission('settlements:read', venueId) // mirrors the dashboard available-balance permission gate
      const gate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'El saldo disponible') // PRO tier (same as the dashboard available-balance feature gate)
      if (gate) return text({ ok: false, planRequired: true, error: gate })
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = venue?.timezone || 'America/Mexico_City'
      // Only bound the period when the operator gives a date; otherwise it's an all-time balance.
      const dateRange =
        fromDate || toDate
          ? {
              from: venueStartOfDay(tz, fromDate ? new Date(`${fromDate}T12:00:00`) : new Date(0)),
              to: venueEndOfDay(tz, toDate ? new Date(`${toDate}T12:00:00`) : undefined),
            }
          : undefined
      const [summary, byCard] = await Promise.all([getAvailableBalance(venueId, dateRange), getBalanceByCardType(venueId, dateRange)])
      return text({
        venueId,
        timezone: tz,
        window: dateRange ? { from: dateRange.from.toISOString(), to: dateRange.to.toISOString() } : 'all-time',
        availableNow: summary.availableNow, // already settled — withdrawable
        pendingSettlement: summary.pendingSettlement, // card money still in transit
        estimatedNextSettlement: {
          date: summary.estimatedNextSettlement.date ? summary.estimatedNextSettlement.date.toISOString() : null,
          amount: summary.estimatedNextSettlement.amount,
        },
        // Con un rango sólo se ve parte de los días, y lo que falta dependería de dónde se cortó. Sólo en el MCP libre (`redact.ts`).
        ...(!dateRange && summary.pendingDeduction > 0 && { pendingDeduction: summary.pendingDeduction }),
        totalSales: summary.totalSales,
        totalFees: summary.totalFees,
        // Card money counted but not cost (no TransactionCost). byCardType excludes
        // these, so this is the reconciling term: Σ byCardType.netAmount + uncosted ≈ balance.
        uncostedCount: summary.uncostedCount,
        uncostedAmount: summary.uncostedAmount,
        byCardType: byCard.map(c => ({
          cardType: c.cardType,
          // Venta y propina por separado, y en CASH el redondeo de efectivo (pesos con signo; Codex código r2 #3): `totalSales`
          // es lo que entró (venta + propina + redondeo), así $40.00 se distingue de una venta de $39.92 con +$0.08.
          baseSales: c.baseSales,
          tips: c.tips,
          ...(c.cashRounding !== undefined ? { cashRounding: c.cashRounding } : {}),
          totalSales: c.totalSales,
          fees: c.fees,
          netAmount: c.netAmount,
          settledAmount: c.settledAmount,
          pendingAmount: c.pendingAmount,
          settlementDays: c.settlementDays,
          transactionCount: c.transactionCount,
        })),
      })
    },
  )

  server.tool(
    'export_sales_summary',
    'Export the sales summary for a venue you can access ("exporta mis ventas"). mode=summary returns the flattened totals + chosen sections; mode=detailed returns the matching per-transaction rows. Honors the same date range + payment-method/card-type/merchant filters as the dashboard report. Pass venueId; optionally fromDate/toDate (YYYY-MM-DD), mode, sections (comma list), paymentMethod, cardType, merchantAccountId. Totals are cash-basis like the dashboard: gross and net sales count only collected accounts (items plus service charges); open or half-paid accounts are a separate «Sin cobrar» row (what they still owe, without tip, with how many) and are not sales; third-party fees (Rappi, Uber Eats, DiDi, payment types with a commission) are their own row and are already subtracted from «Total cobrado»; transaction counts are charges (refunds are not counted). With paymentMethod or merchantAccountId the totals are a money-movement view: order-level rows (gross/net sales, discounts, taxes, «Sin cobrar») are empty and «Total cobrado» is the payments of that method or merchant. Sections also accept statement (where the money of the period went: collected, refunds, fees, what you keep, cash in hand, to your bank, other methods); byPeriod rows follow reportType (hours, days, weeks, months, hourlySum, dailySum; default days). Detailed rows carry fecha, the real time of each payment in the venue timezone. The server enforces plan access and returns a clear message if the venue is not entitled — do NOT pre-judge plan eligibility yourself.',
    {
      venueId: z.string().describe('Venue to export (must be in your scope)'),
      mode: z
        .enum(['summary', 'detailed'])
        .optional()
        .describe('summary totals (default) or detailed per-transaction rows (the server enforces plan access)'),
      fromDate: z.string().optional().describe('Start date YYYY-MM-DD (default: 7 days ago)'),
      toDate: z.string().optional().describe('End date YYYY-MM-DD (default: today)'),
      sections: z
        .string()
        .optional()
        .describe('Summary sections, comma-separated: totals,paymentMethods,cardTypes,merchantAccounts,byPeriod'),
      reportType: z
        .enum(['hours', 'days', 'weeks', 'months', 'hourlySum', 'dailySum'])
        .optional()
        .describe('Breakdown used by the byPeriod section (default: days)'),
      paymentMethod: z.enum(['CASH', 'CARD', 'QR_LEGACY', 'OTHER']).optional().describe('Filter to one payment bucket'),
      cardType: z.enum(['CREDIT', 'DEBIT', 'AMEX', 'INTERNATIONAL']).optional().describe('Card sub-filter (only when paymentMethod=CARD)'),
      merchantAccountId: z.string().optional().describe('Filter to one merchant account'),
    },
    async ({ venueId, mode, fromDate, toDate, sections, reportType, paymentMethod, cardType, merchantAccountId }) => {
      guard.venueFilter(venueId) // throws ScopeError if out of scope
      guard.requirePermission('analytics:read', venueId) // read gate — mirror the dashboard's advanced-reports permission
      const reportGate = await planGateMessage(venueId, 'ADVANCED_REPORTS', 'La exportación de ventas')
      if (reportGate) return text({ ok: false, planRequired: true, error: reportGate })

      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
      const tz = zonaDelCalculo(venue?.timezone) // Codex D13 r3 #8, r4: «GMT-6» o «GMT» guardados no tumban el rango ni los periodos
      // Días de NEGOCIO (hz:117e7d39:D6): la ventana va de las 4:00 a. m. a las 3:59:59.999 a. m. y los periodos se cortan igual
      // (`diaDeNegocio` abajo): nunca una ventana de 4:00 con barras de medianoche.
      const { from: start, to: end } = parseDbDateRange(fromDate, toDate, tz, 7, HORA_DE_CORTE)
      const range = { startDate: start.toISOString(), endDate: end.toISOString() }

      if (mode === 'detailed') {
        const detailGate = await planGateMessage(venueId, 'TRANSACTION_EXPORT', 'La exportación detallada de transacciones')
        if (detailGate) return text({ ok: false, planRequired: true, error: detailGate })
        // QR_LEGACY has no per-payment representation in the Payment table (legacy QR rows live in
        // the legacy store). Letting it through would reach buildPaymentWhereFilter('QR_LEGACY'),
        // which THROWS. Mirror the HTTP controller's guard (salesSummaryExport) and reject cleanly.
        if (paymentMethod === 'QR_LEGACY') {
          return text({ ok: false, error: 'QR_LEGACY no tiene representación por transacción; usa mode=summary.' })
        }
        const filters = { ...range, paymentMethod, cardType, merchantAccountId }
        const total = await countSalesSummaryDetailRows(venueId, filters)
        const rawRows = await fetchSalesSummaryDetailRows(venueId, filters, 200) // cap MCP payload
        // SECURITY (H2): never hand raw card / processor data to the LLM vendor. guard.redact strips
        // maskedPan (a SENSITIVE_PAYMENT_FIELD); processorData is a nested processor blob it does NOT
        // cover (auth/reference numbers, operation ids), so drop it explicitly. Same redaction policy
        // the platform applies everywhere card data could leave the building.
        const rows = guard.redact(rawRows).map(r => {
          const copy: Record<string, unknown> = { ...(r as Record<string, unknown>), fecha: fechaDelCobro({ ...r, zona: tz }) } // D13.3: hora real, en la MISMA zona del rango de esta respuesta
          delete copy.processorData
          delete copy.zona
          return copy
        })
        return text({
          venueId,
          mode: 'detailed',
          window: range,
          timezone: tz,
          diaDeNegocio: DIA_DE_NEGOCIO_EN_LA_SALIDA,
          total,
          returned: rows.length,
          rows,
        })
      }

      const requested = (sections ?? 'totals,paymentMethods')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean) as SalesSummaryExportSection[]
      // includeMerchantBreakdown: true is SAFE here (no tier leak) — the whole tool already
      // gated on ADVANCED_REPORTS via `reportGate` at the top and returned early if the venue
      // is not entitled. So by this line the venue holds ADVANCED_REPORTS (the same code that
      // unlocks byMerchantAccount). This is the MCP analogue of the report controller's
      // reconciliationAllowed gate — kept in lockstep, never an afterthought.
      const report = await getSalesSummary(venueId, {
        ...range,
        groupBy: 'paymentMethod',
        // D13.2: periods only when byPeriod is asked for (it was forced to 'summary' and the section came out empty).
        reportType: requested.includes('byPeriod') ? (reportType ?? 'days') : 'summary',
        timezone: tz,
        paymentMethod,
        cardType,
        merchantAccountId,
        includeMerchantBreakdown: true,
        diaDeNegocio: true,
      })
      // D13.2: hours over a long range can be thousands of rows; never cut them silently, say so (same cap as the dashboard PDF),
      // before labelling every period (Codex r3 #6).
      const demasiadas = (filas: number, alMenos = false) =>
        text({
          ok: false,
          error: `El resumen tendría ${alMenos ? 'al menos ' : ''}${filas.toLocaleString('es-MX')} filas (máximo ${EXPORT_PDF_ROW_CAP.toLocaleString('es-MX')}). Usa un rango más corto o un desglose más grande (days, weeks o months).`,
        })
      if ((report.byPeriod?.length ?? 0) > EXPORT_PDF_ROW_CAP) return demasiadas(report.byPeriod!.length, true)
      const { rows } = flattenSalesSummaryForExport(report, requested, tz)
      if (rows.length > EXPORT_PDF_ROW_CAP) return demasiadas(rows.length)
      return text({
        venueId,
        mode: 'summary',
        window: range,
        timezone: tz,
        diaDeNegocio: DIA_DE_NEGOCIO_EN_LA_SALIDA,
        sections: requested,
        ...avisoPuenteQr(report.legacyUnavailable),
        rows,
      })
    },
  )
}
