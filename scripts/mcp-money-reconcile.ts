/**
 * MCP money reconciliation — PROVES every money figure the MCP returns matches an
 * INDEPENDENT raw-SQL query against the DB, to the cent, for a venue + date range.
 * This is the standing "no descuadra ni un centavo" guard: run it anytime (or in CI)
 * after touching any analytics/payments tool. Read-only.
 *
 *   DATABASE_URL="postgresql://..." npx tsx -r dotenv/config scripts/mcp-money-reconcile.ts \
 *     --venue <id> --from 2026-06-02 --to 2026-06-15
 *
 * Defaults to an entitled venue with native payments (Mobanq), last 14 days. Compares each MCP tool's totals to a
 * hand-written SQL ground truth that uses the SAME venue-local day boundaries the
 * tools use (venueStartOfDay/venueEndOfDay), so a match proves the tool's window +
 * status/refund definition are correct.
 */
import prisma from '@/utils/prismaClient'
import { sqlPaymentIsNotExchangeCredit } from '@/services/exchanges/exchangeMarks'
import { venueStartOfDay, venueEndOfDay } from '@/utils/datetime'
import { registerSalesTools } from '@/mcp/tools/sales'
import { registerPaymentTools } from '@/mcp/tools/payments'
import { registerSettlementReportTools } from '@/mcp/tools/settlementReport'
import { registerGiftCardTools } from '@/mcp/tools/giftCards'
import { utcTsParam } from '@/utils/sqlDates'
// D2: métodos de pago, tarjetas cargadas y propinas van por la hora real del cobro (como las herramientas); list_payments y las
// dispersiones siguen con la llegada.
import { sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import type { McpScope } from '@/mcp/scope'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const VENUE = arg('venue', 'cmpe64yq2001f9k92m0lbhmf4')! // Mobanq (plan-exempt, native payments)
const FROM = arg('from')
const TO = arg('to')

let pass = 0
let fail = 0
const cents = (n: number) => Math.round(n * 100) / 100
function check(label: string, mcp: number, db: number, mcpCount?: number, dbCount?: number) {
  const moneyOk = cents(mcp) === cents(db)
  const countOk = mcpCount === undefined || mcpCount === dbCount
  const ok = moneyOk && countOk
  if (ok) pass++
  else fail++
  const cnt = mcpCount !== undefined ? `  (count mcp=${mcpCount} db=${dbCount})` : ''
  console.log(
    `${ok ? '✅' : '❌'}  ${label.padEnd(46)} mcp=${cents(mcp).toFixed(2)}  db=${cents(db).toFixed(2)}${cnt}${moneyOk ? '' : `  ⚠️ DIFF $${cents(mcp - db).toFixed(2)}`}`,
  )
}

function requireToolResult(name: string, value: Record<string, any>): Record<string, any> {
  if (!value || value.ok === false || value.planRequired) {
    throw new Error(`${name} no pudo ejecutarse: ${value?.error ?? 'respuesta vacía o inválida'}`)
  }
  return value
}

function checkMethods(
  label: string,
  mcpRows: Array<{ method: string; total: number; count: number }>,
  dbRows: Array<{ method: string; s: number; c: number }>,
) {
  const mcp = new Map(mcpRows.map(r => [r.method, r]))
  const db = new Map(dbRows.map(r => [r.method, r]))
  const methods = new Set([...mcp.keys(), ...db.keys()])
  for (const method of methods) {
    const m = mcp.get(method) ?? { total: 0, count: 0 }
    const d = db.get(method) ?? { s: 0, c: 0 }
    check(`${label} ${method}`, m.total, d.s, m.count, d.c)
  }
}

async function main() {
  const db = (await prisma.$queryRawUnsafe<{ current_database: string }[]>('SELECT current_database()'))[0]?.current_database
  const tz = (await prisma.venue.findUnique({ where: { id: VENUE }, select: { timezone: true } }))?.timezone || 'America/Mexico_City'
  const start = FROM ? venueStartOfDay(tz, new Date(`${FROM}T12:00:00`)) : venueStartOfDay(tz, new Date(Date.now() - 14 * 864e5))
  const end = TO ? venueEndOfDay(tz, new Date(`${TO}T12:00:00`)) : venueEndOfDay(tz)
  const fromStr = FROM ?? start.toISOString().slice(0, 10)
  const toStr = TO ?? end.toISOString().slice(0, 10)

  console.log(`\n===== MCP MONEY RECONCILIATION =====`)
  console.log(`db=${db}  venue=${VENUE}  tz=${tz}`)
  console.log(`window=${start.toISOString()} .. ${end.toISOString()}\n`)

  // Register the tools against a scope that can see this venue.
  const handlers = new Map<string, (a: Record<string, unknown>, e: unknown) => Promise<{ content: Array<{ text: string }> }>>()
  const server = { tool: (...a: unknown[]) => handlers.set(a[0] as string, a[a.length - 1] as never) } as never
  // Synthetic full-read access — guard.requirePermission hard-denies venues missing from perVenueAccess.
  const scope = {
    staffId: 's',
    activeOrg: 'o',
    allowedVenueIds: [VENUE],
    perVenueAccess: new Map([[VENUE, { role: 'OWNER', corePermissions: ['*:*'] }]]),
  } as unknown as McpScope
  registerSalesTools(server, scope)
  registerPaymentTools(server, scope)
  registerSettlementReportTools(server, scope)
  registerGiftCardTools(server, scope)
  const callTool = async (n: string, a: Record<string, unknown>) => {
    const handler = handlers.get(n)
    if (!handler) throw new Error(`Tool ${n} no registrado`)
    const parsed = JSON.parse((await handler(a, {})).content[0].text) as Record<string, any>
    return requireToolResult(n, parsed)
  }

  // ---- 1) sales_by_payment_method: gross + net, per method ----
  const sbpm = await callTool('sales_by_payment_method', { venueId: VENUE, fromDate: fromStr, toDate: toStr })
  // Tarjetas de regalo (ruling del coordinador en B5 r1): `grossCollected` es la vista de DINERO —la venta de una tarjeta se
  // queda en el método con que se pagó y lo pagado CON saldo no entra (no es dinero nuevo)—; `netSales` es la vista de VENTAS
  // —sin la venta de tarjetas (va aparte en `giftCardLoads`) y con lo pagado con saldo como GIFT_CARD (tender de sistema), nunca
  // OTHER—. Formulación INDEPENDIENTE de la herramienta (que usa Prisma `items.none`, `tenderTypeId: null OR systemKind: null`
  // y un groupBy por tender): NOT EXISTS sobre el renglón con giftCardId y `IS DISTINCT FROM` / CASE sobre
  // VenueTenderType.systemKind. Un REFUND hereda el tender de su cobro, así que su reverso también es GIFT_CARD.
  const sinCargas = `NOT EXISTS (SELECT 1 FROM "OrderItem" gc_oi WHERE gc_oi."orderId" = p."orderId" AND gc_oi."giftCardId" IS NOT NULL)`
  const esCarga = `EXISTS (SELECT 1 FROM "OrderItem" gc_oi WHERE gc_oi."orderId" = p."orderId" AND gc_oi."giftCardId" IS NOT NULL)`
  const sinCreditoDeCambio = sqlPaymentIsNotExchangeCredit('p').sql
  const metodo = `CASE WHEN gt."systemKind" = 'GIFT_CARD' THEN 'GIFT_CARD' ELSE p.method::text END`
  // Ground truth GROSS = all COMPLETED by method (incl refunds-as-negatives + cancelled) INCLUDING TIPS —
  // mirrors the dashboard "Métodos de Pago" panel (sum(amount + tipAmount), no type/order filter) — CON las cargas en su
  // método real y SIN lo pagado con saldo (vista de dinero).
  const grossDb = await prisma.$queryRawUnsafe<{ method: string; c: number; s: number }[]>(
    `SELECT p.method::text AS method, count(*)::int c, COALESCE(sum(p.amount + COALESCE(p."tipAmount",0)),0)::float8 s
       FROM "Payment" p LEFT JOIN "VenueTenderType" gt ON gt.id = p."tenderTypeId"
      WHERE p."venueId"=$1 AND p.status='COMPLETED' AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
        AND gt."systemKind" IS DISTINCT FROM 'GIFT_CARD' AND ${sinCreditoDeCambio}
      GROUP BY 1`,
    VENUE,
    start,
    end,
  )
  // Ground truth NET = COMPLETED incl refunds-as-negatives (so refunds ARE subtracted), excl cancelled
  // orders, amount only (no tips). Refund rows keep type=REFUND but are NOT filtered out here — that is
  // exactly what makes netSales "net of refunds". Sin las cargas.
  const netDb = await prisma.$queryRawUnsafe<{ method: string; c: number; s: number }[]>(
    `SELECT ${metodo} AS method, count(*)::int c, COALESCE(sum(p.amount),0)::float8 s
       FROM "Payment" p LEFT JOIN "Order" o ON o.id=p."orderId" LEFT JOIN "VenueTenderType" gt ON gt.id = p."tenderTypeId"
      WHERE p."venueId"=$1 AND p.status='COMPLETED' AND (o.status IS NULL OR o.status!='CANCELLED') AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
        AND ${sinCargas} AND ${sinCreditoDeCambio}
      GROUP BY 1`,
    VENUE,
    start,
    end,
  )
  // Tarjetas cargadas (B5 r1, M-1): los cobros de cuentas de tarjetas PAGADAS, con sus REFUND negativos restando y sin contarse
  // como carga; mismo filtro de canceladas que `netSales` (la herramienta usa `excludeCancelledOrders: true`).
  const cargasDb = (
    await prisma.$queryRawUnsafe<{ c: number; s: number }[]>(
      `SELECT (count(*) FILTER (WHERE p.type IS DISTINCT FROM 'REFUND'))::int c, COALESCE(sum(p.amount),0)::float8 s
         FROM "Payment" p JOIN "Order" o ON o.id=p."orderId"
        WHERE p."venueId"=$1 AND p.status='COMPLETED' AND o.status!='CANCELLED' AND o."paymentStatus"='PAID'
          AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))} AND ${esCarga}`,
      VENUE,
      start,
      end,
    )
  )[0]
  // r2 #3: las consultas del cuadre usan `utcTsParam` (la base local corre en hora de México; un `Date` suelto corre el
  // intervalo 6 h). La siembra del cuadre incluye un cobro a las 23:55 hora del negocio, que debe caer en su día.
  console.log('── sales_by_payment_method ──')
  check(
    'gross total (dinero: cargas en su método, sin saldo)',
    sbpm.grossCollected.total,
    grossDb.reduce((sum, r) => sum + r.s, 0),
  )
  check(
    'net total (ventas: sin tarjetas cargadas)',
    sbpm.netSales.total,
    netDb.reduce((sum, r) => sum + r.s, 0),
  )
  checkMethods('gross', sbpm.grossCollected.byMethod, grossDb)
  checkMethods('net  ', sbpm.netSales.byMethod, netDb)
  // Las dos líneas propias de tarjetas: si la herramienta dejara lo pagado con saldo en OTHER, o las cargas dentro de la venta,
  // descuadran aquí aunque los totales por método coincidieran por casualidad.
  check(
    'tarjetas de regalo cargadas (giftCardLoads, aparte)',
    sbpm.giftCardLoads?.total ?? 0,
    cargasDb.s,
    sbpm.giftCardLoads?.count ?? 0,
    cargasDb.c,
  )
  const saldoMcp = sbpm.netSales.byMethod.find((r: { method: string }) => r.method === 'GIFT_CARD') ?? { total: 0, count: 0 }
  const saldoDb = netDb.find(r => r.method === 'GIFT_CARD') ?? { s: 0, c: 0 }
  check('pagado con saldo de regalo (GIFT_CARD, net)', saldoMcp.total, saldoDb.s, saldoMcp.count, saldoDb.c)

  // ---- 2) list_payments: completed (SALES, refunds excluded) + refunds bucket ----
  // NOTE: since the 2026-07-03 fix, `completed.gross` is COMPLETED minus type=REFUND (true sales),
  // and refunds live in their own bucket (negative). Ground truth must split the same way.
  // Binds UTC aquí y en staff_tips (r2 #3): con `$2` suelto, el cobro de las 23:55 de la siembra se salía del día (−$50 medido).
  const lp = await callTool('list_payments', { venueId: VENUE, fromDate: fromStr, toDate: toStr, status: 'all' })
  const lpSalesDb = (
    await prisma.$queryRawUnsafe<{ c: number; s: number }[]>(
      `SELECT count(*)::int c, COALESCE(sum(amount),0)::float8 s FROM "Payment" WHERE "venueId"=$1 AND status='COMPLETED' AND (type IS NULL OR type!='REFUND') AND "createdAt">=${utcTsParam(2)} AND "createdAt"<=${utcTsParam(3)}`,
      VENUE,
      start,
      end,
    )
  )[0]
  const lpRefundDb = (
    await prisma.$queryRawUnsafe<{ c: number; s: number }[]>(
      `SELECT count(*)::int c, COALESCE(sum(amount),0)::float8 s FROM "Payment" WHERE "venueId"=$1 AND ((type='REFUND' AND status='COMPLETED') OR status='REFUNDED') AND "createdAt">=${utcTsParam(2)} AND "createdAt"<=${utcTsParam(3)}`,
      VENUE,
      start,
      end,
    )
  )[0]
  console.log('── list_payments ──')
  check('completed gross (sales, no refunds)', lp.summary?.completed?.gross ?? 0, lpSalesDb.s, lp.summary?.completed?.count, lpSalesDb.c)
  check('refunds (negative, split out)', lp.summary?.refunds?.amount ?? 0, lpRefundDb.s, lp.summary?.refunds?.count, lpRefundDb.c)

  // ---- 3) staff_tips: per-staff tips == DB grouped by processedById (corte-de-caja rule) ----
  // Ground truth mirrors fetchPaymentsForAnalytics defaults: COMPLETED, no REFUND, no cancelled orders,
  // tipped payments only. NOTE: for MindForm, legacy QR rows live in another DB and land in `unattributed`
  // on the MCP side but not in this SQL — per-staff rows are exact for every venue regardless.
  const st = await callTool('staff_tips', { venueId: VENUE, fromDate: fromStr, toDate: toStr })
  const tipsDb = await prisma.$queryRawUnsafe<{ sid: string | null; name: string | null; c: number; s: number }[]>(
    `SELECT p."processedById" sid, trim(concat(st."firstName", ' ', st."lastName")) name, count(*)::int c, COALESCE(sum(p."tipAmount"),0)::float8 s
     FROM "Payment" p LEFT JOIN "Order" o ON o.id=p."orderId" LEFT JOIN "Staff" st ON st.id=p."processedById"
     WHERE p."venueId"=$1 AND p.status='COMPLETED' AND p.type!='REFUND' AND (o.status IS NULL OR o.status!='CANCELLED')
       AND ${sinCreditoDeCambio} AND p."tipAmount">0 AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
     GROUP BY p."processedById", name ORDER BY s DESC`,
    VENUE,
    start,
    end,
  )
  console.log('── staff_tips ──')
  for (const r of tipsDb) {
    if (r.sid === null) {
      check('unattributed (sin cajero)', st.unattributed.tips, r.s, st.unattributed.payments, r.c)
      continue
    }
    const mcpS = st.staff.find((x: { staffId: string }) => x.staffId === r.sid) ?? { tips: 0, payments: 0 }
    check(`tips ${(r.name || r.sid).slice(0, 24)}`, mcpS.tips, r.s, mcpS.payments, r.c)
  }
  // Internal consistency: staff_tips venue total must equal tips_over_time for the same window.
  const tot = await callTool('tips_over_time', { venueId: VENUE, fromDate: fromStr, toDate: toStr })
  check('total == tips_over_time', st.total, tot.total, st.tippedPayments, tot.count)

  // ---- 4) settlement_deposits_report: Dispersiones == detalle; bruto, comisión, neto y «Sin calcular» contra SQL independiente ----
  console.log('── settlement_deposits_report ──')
  // Un solo corte para todas las comprobaciones del reporte (Codex código #4): cada llamada lo recibe y el SQL se limita a min(fin, asOf).
  const asOfDate = new Date()
  const asOf = asOfDate.toISOString()
  const finSql = asOfDate < end ? asOfDate : end
  const pagina = async (basis: string, extra: Record<string, unknown>) => {
    const items: any[] = []
    let cursor: string | null = null
    do {
      const pg: any = await callTool('settlement_deposits_report', {
        venueId: VENUE,
        fromDate: fromStr,
        toDate: toStr,
        dateBasis: basis,
        asOf,
        ...extra,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
      items.push(...pg.items)
      cursor = pg.nextCursor
    } while (cursor !== null)
    return items
  }
  for (const basis of ['charge', 'deposit'] as const) {
    const sd = await callTool('settlement_deposits_report', { venueId: VENUE, fromDate: fromStr, toDate: toStr, dateBasis: basis, asOf })
    let detalle = 0
    let detalleN = 0
    for (const d of sd.deposits) {
      for (const it of await pagina(basis, { depositDate: d.fechaDeposito })) {
        detalle += it.total
        detalleN += 1
      }
    }
    const dias = sd.deposits.reduce((s: number, d: any) => s + d.total, 0)
    const diasN = sd.deposits.reduce((s: number, d: any) => s + d.cobros, 0)
    check(`dispersiones == detalle (${basis})`, dias, detalle, diasN, detalleN)
  }
  // Base cobro, contra SQL independiente. Predicado canónico = paymentIsAvoqadoSettled; binds UTC.
  const sdc = await callTool('settlement_deposits_report', { venueId: VENUE, fromDate: fromStr, toDate: toStr, dateBasis: 'charge', asOf })
  const sinFecha = await pagina('charge', { unscheduled: true })
  const liquidado = `p."venueId"=$1 AND p.status='COMPLETED' AND (p.type IS NULL OR p.type NOT IN ('TEST','ADJUSTMENT'))
      AND p.method<>'CASH' AND (p."fundsFlow"='AVOQADO_PROCESSED' OR (p."fundsFlow" IS NULL AND NOT (p."tenderTypeId" IS NOT NULL AND p.method='OTHER') AND p.method<>'CASH'))
      AND NOT EXISTS (SELECT 1 FROM "Payment" o WHERE o."venueId"=p."venueId" AND o.id = p."processorData"->>'originalPaymentId' AND o.type IN ('TEST','ADJUSTMENT'))
      AND p."createdAt">=${utcTsParam(2)} AND p."createdAt"<=${utcTsParam(3)}`
  const dbRow = (
    await prisma.$queryRawUnsafe<{ bruto: number; n: number; com: number; sinTc: number }[]>(
      `SELECT COALESCE(sum(p.amount + COALESCE(p."tipAmount",0)),0)::float8 bruto, count(*)::int n,
              COALESCE(sum(round((tc."venueChargeAmount" + tc."venueFixedFee")::numeric, 2)),0)::float8 com,
              count(*) FILTER (WHERE tc.id IS NULL)::int "sinTc"
         FROM "Payment" p LEFT JOIN "TransactionCost" tc ON tc."paymentId" = p.id WHERE ${liquidado}`,
      VENUE,
      start,
      finSql,
    )
  )[0]
  const brutoDias = sdc.deposits.reduce((s: number, d: any) => s + d.total, 0)
  const cobrosDias = sdc.deposits.reduce((s: number, d: any) => s + d.cobros, 0)
  const brutoReporte = brutoDias + (sdc.unscheduled?.total ?? 0)
  const cobrosReporte = cobrosDias + (sdc.unscheduled?.cobros ?? 0)
  check('bruto del reporte == DB', brutoReporte, dbRow.bruto, cobrosReporte, dbRow.n)
  const comDias = sdc.deposits.reduce((s: number, d: any) => s + d.totalComision, 0)
  const comSinFecha = sinFecha.reduce((s: number, i: any) => s + (i.totalComision ?? 0), 0)
  check('total comisión del reporte == DB', comDias + comSinFecha, dbRow.com)
  const netoDias = sdc.deposits.reduce((s: number, d: any) => s + d.depositoNeto, 0)
  check(
    'neto de los días == bruto con fecha − su comisión (DB)',
    netoDias,
    dbRow.bruto - (sdc.unscheduled?.total ?? 0) - (dbRow.com - comSinFecha),
  )
  const sinFechaConCosto = sinFecha.filter((i: any) => i.totalComision !== null).length
  check('«Sin calcular» == sin costo + con costo sin regla vigente', sdc.unscheduled?.cobros ?? 0, dbRow.sinTc + sinFechaConCosto)

  // ---- 5) gift_cards_summary: vendido, usado neto y cancelado contra la libreta; saldo vivo contra los sobres; antigüedad
  //         contra una formulación INDEPENDIENTE (DISTINCT ON en vez del LATERAL de la herramienta) ----
  console.log('── gift_cards_summary ──')
  const gc = await callTool('gift_cards_summary', { venueId: VENUE, fromDate: fromStr, toDate: toStr })
  const libreta = await prisma.$queryRawUnsafe<{ type: string; c: number; s: number }[]>(
    `SELECT type::text AS type, count(*)::int c, COALESCE(sum(amount),0)::float8 s FROM "GiftCardActivity"
      WHERE "venueId"=$1 AND "createdAt">=${utcTsParam(2)} AND "createdAt"<=${utcTsParam(3)} GROUP BY type`,
    VENUE,
    start,
    end,
  )
  const tipo = (t: string) => libreta.find(r => r.type === t) ?? { c: 0, s: 0 }
  check('tarjetas vendidas (ACTIVATE)', gc.sold.amount, tipo('ACTIVATE').s, gc.sold.cards, tipo('ACTIVATE').c)
  check('saldo usado neto (REDEEM − REDEEM_REVERSAL)', gc.redeemed.net, tipo('REDEEM').s - tipo('REDEEM_REVERSAL').s)
  check('ventas canceladas (DEACTIVATE)', gc.cancelled.amount, tipo('DEACTIVATE').s, gc.cancelled.cards, tipo('DEACTIVATE').c)
  const vivoDb = (
    await prisma.$queryRawUnsafe<{ c: number; s: number }[]>(
      `SELECT count(*)::int c, COALESCE(sum(balance),0)::float8 s FROM "GiftCard" WHERE "venueId"=$1 AND status IN ('ACTIVE','BLOCKED') AND balance > 0`,
      VENUE,
    )
  )[0]
  check('saldo vivo de hoy', gc.liveBalance.amount, vivoDb.s, gc.liveBalance.cards, vivoDb.c)
  const corteDb = (
    await prisma.$queryRawUnsafe<{ c: number; s: number }[]>(
      `SELECT count(*)::int c, COALESCE(sum(x."balanceAfter"),0)::float8 s FROM (
         SELECT DISTINCT ON (a."giftCardId") a."balanceAfter"
           FROM "GiftCardActivity" a JOIN "GiftCard" g ON g.id = a."giftCardId"
          WHERE a."venueId"=$1 AND a."createdAt"<=${utcTsParam(2)} AND g."activatedAt" IS NOT NULL AND g."activatedAt"<=${utcTsParam(2)}
          ORDER BY a."giftCardId", a."createdAt" DESC, a.id DESC) x
       WHERE x."balanceAfter" > 0`,
      VENUE,
      end,
    )
  )[0]
  check('antigüedad: saldo al cierre del periodo', gc.aging.total.amount, corteDb.s, gc.aging.total.cards, corteDb.c)

  console.log(`\n  ${pass} ✅ / ${fail} ❌  — todo verde = cada cifra del MCP cuadra al centavo con la DB\n`)
  await prisma.$disconnect()
  if (fail > 0) process.exitCode = 1
}
main().catch(e => {
  console.error('reconcile failed:', e)
  process.exit(1)
})
