import prisma from '../../utils/prismaClient'
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { computeRevenueSplit, type CardType, type MerchantRevenueShareConfig } from '../payments/revenueShare.service'
import { utcTs } from '../../utils/sqlDates'

export interface DateRange {
  startDate?: Date
  endDate?: Date
}

/** Optional scope for the earnings detail pages. Mutually exclusive in practice. */
export interface EarningsFilter {
  venueId?: string
  merchantAccountId?: string
}

export type Granularity = 'daily' | 'weekly' | 'monthly'

const round2 = (n: number) => Math.round(n * 100) / 100

/** EcommerceMerchant stores Avoqado's fee in integer centavos; UI works in MXN. */
export function centsToMxn(cents: number | bigint | null | undefined): number {
  return Number(cents ?? 0) / 100
}

/** UTC time-bucket key for the trend. Weekly keys to the Monday of the week. */
export function bucketKey(date: Date, granularity: Granularity): string {
  const iso = date.toISOString()
  if (granularity === 'monthly') return iso.slice(0, 7) // YYYY-MM
  if (granularity === 'weekly') {
    const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
    const dow = (d.getUTCDay() + 6) % 7 // Monday = 0
    d.setUTCDate(d.getUTCDate() - dow)
    return d.toISOString().slice(0, 10)
  }
  return iso.slice(0, 10) // YYYY-MM-DD
}

function resolveRange(range?: DateRange): { startDate: Date; endDate: Date } {
  const endDate = range?.endDate ?? new Date()
  const startDate = range?.startDate ?? new Date(endDate.getFullYear(), endDate.getMonth(), 1)
  return { startDate, endDate }
}

/** TransactionCost.transactionType may be OTHER; treat as CREDIT (rate already
 *  snapshotted; type only matters to resolve aggregatorPrice[cardType]). */
function toCardType(t: string): CardType {
  if (t === 'DEBIT' || t === 'CREDIT' || t === 'AMEX' || t === 'INTERNATIONAL') return t
  return 'CREDIT'
}

function mapShare(
  ms: {
    aggregatorPrice: unknown
    aggregatorPriceIncludesTax: boolean
    avoqadoShareOfProviderMargin: unknown
    avoqadoShareOfAggregatorMargin: unknown
    intermediaryFeeRate?: unknown
    taxRate: unknown
  } | null,
): MerchantRevenueShareConfig | null {
  if (!ms) return null
  return {
    aggregatorPrice:
      ms.aggregatorPrice && typeof ms.aggregatorPrice === 'object' && !Array.isArray(ms.aggregatorPrice)
        ? (ms.aggregatorPrice as Record<CardType, number>)
        : null,
    aggregatorPriceIncludesTax: ms.aggregatorPriceIncludesTax,
    avoqadoShareOfProviderMargin: Number(ms.avoqadoShareOfProviderMargin),
    intermediaryFeeRate: Number(ms.intermediaryFeeRate ?? 0),
    avoqadoShareOfAggregatorMargin: ms.avoqadoShareOfAggregatorMargin == null ? null : Number(ms.avoqadoShareOfAggregatorMargin),
    taxRate: Number(ms.taxRate),
  }
}

export interface EarningsTotals {
  netProfit: number // terminalNet + onlineFees — the headline (Avoqado's real take)
  terminalNet: number // Σ avoqadoNet across terminal transactions (both tramos)
  onlineFees: number // Σ applicationFeeCents / 100 (already Avoqado's net)
  tramoProvider: number // Σ Avoqado's cut of the provider→aggregator margin
  tramoAggregator: number // Σ Avoqado's cut of the aggregator→venue margin
  aggregatorKept: number // Σ what the aggregator kept (context)
  volume: number
  transactions: number
  averageMargin: number // terminalNet / terminalVolume (Avoqado's effective take rate)
}
export interface VenueEarnings {
  venueId: string
  venueName: string
  netProfit: number
  terminalNet: number
  onlineFees: number
  volume: number
  transactions: number
  /** True if any of this venue's transactions ran through a merchant with a revenue-share config. */
  hasRevenueShare: boolean
}
export interface MerchantEarnings {
  merchantAccountId: string
  label: string
  providerCode: string
  hasAggregator: boolean
  hasRevenueShare: boolean
  netProfit: number
  tramoProvider: number
  tramoAggregator: number
  volume: number
  transactions: number
}
export interface ProviderEarnings {
  providerId: string
  providerCode: string
  providerName: string
  volume: number
  netProfit: number
  transactions: number
}
export interface CardTypeEarnings {
  type: string
  transactions: number
  volume: number
  netProfit: number
}
export interface ChannelEarnings {
  ecommerceMerchantId: string
  label: string
  providerCode: string
  fees: number
  volume: number
  transactions: number
}
export interface EarningsSummary {
  range: { startDate: string; endDate: string }
  totals: EarningsTotals
  byVenue: VenueEarnings[]
  byMerchant: MerchantEarnings[]
  byProvider: ProviderEarnings[]
  byCardType: CardTypeEarnings[]
  byChannel: ChannelEarnings[]
}
export interface EarningsTimePoint {
  date: string
  terminalNet: number
  onlineFees: number
  net: number
}

/**
 * Página del recorrido de costos y cobros en línea (query-guard 2026-09-08).
 *
 * Estas dos pantallas cargaban de un jalón TODOS los `TransactionCost` del rango, cada uno
 * con su pago→negocio y su comercio→proveedor→reparto. Medido en producción: 3,772 filas
 * por llamada con el rango por defecto (el mes en curso), y crece con cada cobro con
 * tarjeta. Se recorre por páginas para acotar la memoria del proceso —una sola vCPU, ver
 * `.claude/rules/una-sola-instancia.md`— sin mover ningún número.
 *
 * ⚠️ Por qué páginas y NO una agregación en SQL: `computeRevenueSplit` redondea a dos
 * decimales en varios puntos POR TRANSACCIÓN, así que sumar montos antes de repartir
 * cambiaría centavos. Agrupar aquí sería una diferencia de dinero disfrazada de
 * optimización.
 */
const EARNINGS_PAGE_SIZE = 500

function cederElEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

/**
 * Recorre un modelo por páginas con cursor y procesa fila por fila. La página corta
 * termina el recorrido: nunca pide una consulta de más.
 */
async function porPaginas<T extends { id: string }>(
  traerPagina: (cursorId: string | undefined) => Promise<T[]>,
  procesar: (fila: T) => void,
): Promise<void> {
  let cursorId: string | undefined
  while (true) {
    const pagina = await traerPagina(cursorId)
    if (pagina.length === 0) break
    for (const fila of pagina) procesar(fila)
    if (pagina.length < EARNINGS_PAGE_SIZE) break
    cursorId = pagina[pagina.length - 1].id
    await cederElEventLoop()
  }
}

/**
 * D1 (pedidos en línea fase 2): el cobro con tarjeta de un pedido en línea no crea `CheckoutSession` (nace en `OnlineOrderCharge` + su
 * `Payment`), así que Ganancias no lo veía. Sus filas: el `Payment` COMPLETED del cargo (`feeAmount` = la comisión de Avoqado que Stripe
 * sí cobró) y sus devoluciones a la tarjeta (`feeAmount` negativo = la comisión que Stripe regresó). Volumen y transacciones cuentan sólo
 * el cobro, como `CheckoutSession`.
 * Sumar en SQL es exacto aquí: es una suma de pesos ya guardados, no el motor no lineal de `computeRevenueSplit`.
 */
// Sólo el cobro DEL CARGO (su `processorId` es el PaymentIntent, como lo escribe la captura) y las devoluciones a la tarjeta de ese cargo
// (`OnlineOrderCardRefund.refundPaymentId`). Codex r7: otro cobro de la misma cuenta —el de terminal que la captura registra como cobro
// doble— no es dinero en línea: su margen ya lo cuenta la parte de terminales.
// hz:866db0a4:D5: de una liga de pago, sólo sus devoluciones a la tarjeta (la comisión que Stripe regresó); el cobro ya lo cuenta su
// `CheckoutSession`. hz:42319dbd:D2: igual con Mercado Pago, cuya devolución se anota (no hay `OnlineOrderCardRefund`).
const SQL_COBROS_Y_DEVOLUCIONES_EN_LINEA = Prisma.sql`(
    SELECT p."venueId", p."createdAt", p.type, p.amount, p."feeAmount", c."ecommerceMerchantId"
    FROM "Payment" p
    JOIN "OnlineOrder" oo ON oo."orderId" = p."orderId"
    JOIN "OnlineOrderCharge" c ON c."onlineOrderId" = oo.id
    WHERE p.status = 'COMPLETED' AND (
      (p.type = 'REGULAR' AND p."processorId" = c."paymentIntentId")
      OR (p.type = 'REFUND' AND EXISTS (SELECT 1 FROM "OnlineOrderCardRefund" r WHERE r."refundPaymentId" = p.id AND r."chargeId" = c.id))
    )
    UNION ALL
    SELECT p."venueId", p."createdAt", p.type, p.amount, p."feeAmount", liga."ecommerceMerchantId"
    FROM "OnlineOrderCardRefund" r
    JOIN "Payment" p ON p.id = r."refundPaymentId"
    JOIN "Payment" liga ON liga.id = r."paymentId"
    WHERE p.status = 'COMPLETED'
    UNION ALL
    SELECT p."venueId", p."createdAt", p.type, p.amount, p."feeAmount", liga."ecommerceMerchantId"
    FROM "Payment" liga
    JOIN "Payment" p ON p."venueId" = liga."venueId" AND p."processorData"->>'originalPaymentId' = liga.id
    WHERE liga.source = 'WEB' AND liga.processor = 'mercadopago' AND p.type = 'REFUND' AND p.status = 'COMPLETED' AND p."feeAmount" < 0
  ) p`

const TX_INCLUDE = {
  payment: { select: { venue: { select: { id: true, name: true } } } },
  merchantAccount: {
    select: {
      id: true,
      alias: true,
      displayName: true,
      externalMerchantId: true,
      provider: { select: { id: true, code: true, name: true } },
      merchantRevenueShare: true,
    },
  },
} as const

export async function getEarningsSummary(range?: DateRange, filter?: EarningsFilter): Promise<EarningsSummary> {
  const { startDate, endDate } = resolveRange(range)
  logger.info('Calculating earnings summary (revenue-share net)', { startDate, endDate, filter })

  const terminalWhere: Prisma.TransactionCostWhereInput = {
    createdAt: { gte: startDate, lte: endDate },
    ...(filter?.venueId ? { payment: { venueId: filter.venueId } } : {}),
    ...(filter?.merchantAccountId ? { merchantAccountId: filter.merchantAccountId } : {}),
  }
  // E-commerce is never tied to a POS merchant account → skip online when merchant-scoped.
  const includeOnline = !filter?.merchantAccountId
  const onlineVenueClause = filter?.venueId ? Prisma.sql`AND em."venueId" = ${filter.venueId}` : Prisma.empty

  let onlineByVenue: Array<{ venueId: string; venueName: string; fees: bigint; volume: unknown; transactions: bigint }> = []
  let onlineFees = 0
  let onlineVolume = 0
  let onlineTxns = 0
  let channelRows: Array<{
    ecommerceMerchantId: string
    channelName: string | null
    businessName: string | null
    providerCode: string
    fees: bigint
    volume: unknown
    transactions: bigint
  }> = []

  if (includeOnline) {
    const [obv, oTotals, cr] = await Promise.all([
      prisma.$queryRaw<Array<{ venueId: string; venueName: string; fees: bigint; volume: unknown; transactions: bigint }>>(Prisma.sql`
        SELECT v.id as "venueId", v.name as "venueName",
               COALESCE(SUM(cs."applicationFeeCents"), 0) as fees,
               COALESCE(SUM(cs.amount), 0) as volume,
               COUNT(*) as transactions
        FROM "CheckoutSession" cs
        JOIN "EcommerceMerchant" em ON cs."ecommerceMerchantId" = em.id
        JOIN "Venue" v ON em."venueId" = v.id
        WHERE cs.status = 'COMPLETED' AND cs."createdAt" >= ${utcTs(startDate)} AND cs."createdAt" <= ${utcTs(endDate)} ${onlineVenueClause}
        GROUP BY v.id, v.name
      `),
      prisma.checkoutSession.aggregate({
        where: {
          status: 'COMPLETED',
          createdAt: { gte: startDate, lte: endDate },
          ...(filter?.venueId ? { ecommerceMerchant: { venueId: filter.venueId } } : {}),
        },
        _count: true,
        _sum: { amount: true, applicationFeeCents: true },
      }),
      prisma.$queryRaw<
        Array<{
          ecommerceMerchantId: string
          channelName: string | null
          businessName: string | null
          providerCode: string
          fees: bigint
          volume: unknown
          transactions: bigint
        }>
      >(Prisma.sql`
        SELECT em.id as "ecommerceMerchantId", em."channelName", em."businessName", pp.code as "providerCode",
               COALESCE(SUM(cs."applicationFeeCents"), 0) as fees,
               COALESCE(SUM(cs.amount), 0) as volume,
               COUNT(*) as transactions
        FROM "CheckoutSession" cs
        JOIN "EcommerceMerchant" em ON cs."ecommerceMerchantId" = em.id
        JOIN "PaymentProvider" pp ON em."providerId" = pp.id
        WHERE cs.status = 'COMPLETED' AND cs."createdAt" >= ${utcTs(startDate)} AND cs."createdAt" <= ${utcTs(endDate)} ${onlineVenueClause}
        GROUP BY em.id, em."channelName", em."businessName", pp.code
        ORDER BY fees DESC
      `),
    ])
    onlineByVenue = obv
    onlineFees = centsToMxn(oTotals._sum.applicationFeeCents)
    onlineVolume = Number(oTotals._sum.amount) || 0
    onlineTxns = oTotals._count
    channelRows = cr

    // D1: los pedidos en línea con tarjeta (y lo que Stripe regresó de las ligas), por negocio y canal (comisión en pesos, ya neta de lo que Stripe regresó).
    const pedidosVenueClause = filter?.venueId ? Prisma.sql`AND p."venueId" = ${filter.venueId}` : Prisma.empty
    const pedidos = await prisma.$queryRaw<
      Array<{
        venueId: string
        venueName: string
        ecommerceMerchantId: string
        channelName: string | null
        businessName: string | null
        providerCode: string
        fees: unknown
        volume: unknown
        transactions: bigint
      }>
    >(Prisma.sql`
      SELECT v.id AS "venueId", v.name AS "venueName", em.id AS "ecommerceMerchantId", em."channelName", em."businessName",
             pp.code AS "providerCode",
             COALESCE(SUM(p."feeAmount"), 0) AS fees,
             COALESCE(SUM(p.amount) FILTER (WHERE p.type = 'REGULAR'), 0) AS volume,
             COUNT(*) FILTER (WHERE p.type = 'REGULAR') AS transactions
      FROM ${SQL_COBROS_Y_DEVOLUCIONES_EN_LINEA}
      JOIN "EcommerceMerchant" em ON em.id = p."ecommerceMerchantId"
      JOIN "PaymentProvider" pp ON pp.id = em."providerId"
      JOIN "Venue" v ON v.id = p."venueId"
      WHERE p."createdAt" >= ${utcTs(startDate)} AND p."createdAt" <= ${utcTs(endDate)} ${pedidosVenueClause}
      GROUP BY v.id, v.name, em.id, em."channelName", em."businessName", pp.code
    `)
    for (const fila of pedidos ?? []) {
      const fees = Number(fila.fees) // ya en pesos (Payment.feeAmount), no en centavos
      const volume = Number(fila.volume)
      const transactions = Number(fila.transactions)
      onlineFees += fees
      onlineVolume += volume
      onlineTxns += transactions
      onlineByVenue.push({
        venueId: fila.venueId,
        venueName: fila.venueName,
        fees: BigInt(Math.round(fees * 100)),
        volume,
        transactions: BigInt(transactions),
      })
      const canal = channelRows.find(c => c.ecommerceMerchantId === fila.ecommerceMerchantId)
      if (canal) {
        canal.fees = BigInt(canal.fees) + BigInt(Math.round(fees * 100))
        canal.volume = Number(canal.volume) + volume
        canal.transactions = BigInt(canal.transactions) + BigInt(transactions)
      } else {
        channelRows.push({ ...fila, fees: BigInt(Math.round(fees * 100)), volume, transactions: BigInt(transactions) })
      }
    }
  }

  const venueMap = new Map<string, VenueEarnings>()
  const merchantMap = new Map<string, MerchantEarnings>()
  const providerMap = new Map<string, ProviderEarnings>()
  const cardMap = new Map<string, CardTypeEarnings>()

  let terminalNet = 0
  let tramoProvider = 0
  let tramoAggregator = 0
  let aggregatorKept = 0
  let terminalVolume = 0
  let terminalTxns = 0

  await porPaginas(
    cursorId =>
      prisma.transactionCost.findMany({
        where: terminalWhere,
        include: TX_INCLUDE,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // el `id` va AL FINAL: sin desempate único una página puede perder filas
        take: EARNINGS_PAGE_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      }),
    tc => {
      const m = tc.merchantAccount
      const cardType = toCardType(tc.transactionType)
      const share = mapShare(m.merchantRevenueShare)
      const split = computeRevenueSplit({
        amount: Number(tc.amount),
        cardType,
        providerCostRate: Number(tc.providerRate),
        providerCostIncludesTax: true,
        venueChargeRate: Number(tc.venueRate),
        venueChargeIncludesTax: true,
        share,
      })
      const amount = Number(tc.amount)
      const net = split.avoqadoNet

      terminalNet += net
      tramoProvider += split.avoqadoFromProviderMargin
      tramoAggregator += split.avoqadoFromAggregatorMargin
      aggregatorKept += split.aggregatorNet
      terminalVolume += amount
      terminalTxns += 1

      const v = tc.payment.venue
      const ve = venueMap.get(v.id) ?? {
        venueId: v.id,
        venueName: v.name,
        netProfit: 0,
        terminalNet: 0,
        onlineFees: 0,
        volume: 0,
        transactions: 0,
        hasRevenueShare: false,
      }
      ve.terminalNet += net
      ve.netProfit += net
      ve.volume += amount
      ve.transactions += 1
      if (share) ve.hasRevenueShare = true
      venueMap.set(v.id, ve)

      const me = merchantMap.get(m.id) ?? {
        merchantAccountId: m.id,
        label: m.displayName || m.alias || m.externalMerchantId,
        providerCode: m.provider.code,
        hasAggregator: !!share?.aggregatorPrice,
        hasRevenueShare: !!share,
        netProfit: 0,
        tramoProvider: 0,
        tramoAggregator: 0,
        volume: 0,
        transactions: 0,
      }
      me.netProfit += net
      me.tramoProvider += split.avoqadoFromProviderMargin
      me.tramoAggregator += split.avoqadoFromAggregatorMargin
      me.volume += amount
      me.transactions += 1
      merchantMap.set(m.id, me)

      const pe = providerMap.get(m.provider.id) ?? {
        providerId: m.provider.id,
        providerCode: m.provider.code,
        providerName: m.provider.name,
        volume: 0,
        netProfit: 0,
        transactions: 0,
      }
      pe.netProfit += net
      pe.volume += amount
      pe.transactions += 1
      providerMap.set(m.provider.id, pe)

      const ce = cardMap.get(cardType) ?? { type: cardType, transactions: 0, volume: 0, netProfit: 0 }
      ce.netProfit += net
      ce.volume += amount
      ce.transactions += 1
      cardMap.set(cardType, ce)
    },
  )

  for (const o of onlineByVenue) {
    const fees = centsToMxn(o.fees)
    const vol = Number(o.volume)
    const txns = Number(o.transactions)
    const ve = venueMap.get(o.venueId) ?? {
      venueId: o.venueId,
      venueName: o.venueName,
      netProfit: 0,
      terminalNet: 0,
      onlineFees: 0,
      volume: 0,
      transactions: 0,
      hasRevenueShare: false,
    }
    ve.onlineFees += fees
    ve.netProfit += fees
    ve.volume += vol
    ve.transactions += txns
    venueMap.set(o.venueId, ve)
  }

  const totals: EarningsTotals = {
    netProfit: round2(terminalNet + onlineFees),
    terminalNet: round2(terminalNet),
    onlineFees: round2(onlineFees),
    tramoProvider: round2(tramoProvider),
    tramoAggregator: round2(tramoAggregator),
    aggregatorKept: round2(aggregatorKept),
    volume: round2(terminalVolume + onlineVolume),
    transactions: terminalTxns + onlineTxns,
    averageMargin: terminalVolume > 0 ? terminalNet / terminalVolume : 0,
  }

  return {
    range: { startDate: startDate.toISOString(), endDate: endDate.toISOString() },
    totals,
    // Orden DETERMINISTA en las cuatro tablas (query-guard 2026-09-08). Antes el desempate
    // caía en el orden de llegada de las filas, que sin `ORDER BY` lo decide Postgres y puede
    // cambiar entre dos peticiones idénticas: dos negocios con la misma ganancia se
    // intercambiaban solos. `byCardType` ni siquiera se ordenaba. Se desempata por id.
    byVenue: Array.from(venueMap.values())
      .map(r => ({
        ...r,
        netProfit: round2(r.netProfit),
        terminalNet: round2(r.terminalNet),
        onlineFees: round2(r.onlineFees),
        volume: round2(r.volume),
      }))
      .sort((a, b) => b.netProfit - a.netProfit || a.venueId.localeCompare(b.venueId)),
    byMerchant: Array.from(merchantMap.values())
      .map(r => ({
        ...r,
        netProfit: round2(r.netProfit),
        tramoProvider: round2(r.tramoProvider),
        tramoAggregator: round2(r.tramoAggregator),
        volume: round2(r.volume),
      }))
      .sort((a, b) => b.netProfit - a.netProfit || a.merchantAccountId.localeCompare(b.merchantAccountId)),
    byProvider: Array.from(providerMap.values())
      .map(r => ({ ...r, netProfit: round2(r.netProfit), volume: round2(r.volume) }))
      .sort((a, b) => b.volume - a.volume || a.providerId.localeCompare(b.providerId)),
    byCardType: Array.from(cardMap.values())
      .map(r => ({ ...r, netProfit: round2(r.netProfit), volume: round2(r.volume) }))
      .sort((a, b) => b.netProfit - a.netProfit || a.type.localeCompare(b.type)),
    byChannel: channelRows.map(r => ({
      ecommerceMerchantId: r.ecommerceMerchantId,
      label: r.channelName || r.businessName || r.ecommerceMerchantId,
      providerCode: r.providerCode,
      fees: centsToMxn(r.fees),
      volume: Number(r.volume),
      transactions: Number(r.transactions),
    })),
  }
}

export async function getEarningsTimeSeries(
  range?: DateRange,
  granularity: Granularity = 'daily',
  filter?: EarningsFilter,
): Promise<EarningsTimePoint[]> {
  const { startDate, endDate } = resolveRange(range)

  const terminalWhere: Prisma.TransactionCostWhereInput = {
    createdAt: { gte: startDate, lte: endDate },
    ...(filter?.venueId ? { payment: { venueId: filter.venueId } } : {}),
    ...(filter?.merchantAccountId ? { merchantAccountId: filter.merchantAccountId } : {}),
  }

  const map = new Map<string, EarningsTimePoint>()
  const at = (k: string): EarningsTimePoint => {
    let p = map.get(k)
    if (!p) {
      p = { date: k, terminalNet: 0, onlineFees: 0, net: 0 }
      map.set(k, p)
    }
    return p
  }

  await porPaginas(
    cursorId =>
      prisma.transactionCost.findMany({
        where: terminalWhere,
        include: TX_INCLUDE,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // el `id` va AL FINAL: sin desempate único una página puede perder filas
        take: EARNINGS_PAGE_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      }),
    tc => {
      const m = tc.merchantAccount
      const split = computeRevenueSplit({
        amount: Number(tc.amount),
        cardType: toCardType(tc.transactionType),
        providerCostRate: Number(tc.providerRate),
        providerCostIncludesTax: true,
        venueChargeRate: Number(tc.venueRate),
        venueChargeIncludesTax: true,
        share: mapShare(m.merchantRevenueShare),
      })
      const p = at(bucketKey(tc.createdAt, granularity))
      p.terminalNet += split.avoqadoNet
      p.net += split.avoqadoNet
    },
  )

  // El dinero en línea no cuelga de un comercio POS: con filtro por comercio no aplica.
  if (!filter?.merchantAccountId) {
    await porPaginas(
      cursorId =>
        prisma.checkoutSession.findMany({
          where: {
            status: 'COMPLETED',
            createdAt: { gte: startDate, lte: endDate },
            ...(filter?.venueId ? { ecommerceMerchant: { venueId: filter.venueId } } : {}),
          },
          select: { id: true, createdAt: true, applicationFeeCents: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], // el `id` va AL FINAL: sin desempate único una página puede perder filas
          take: EARNINGS_PAGE_SIZE,
          ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
        }),
      cs => {
        const fees = centsToMxn(cs.applicationFeeCents)
        const p = at(bucketKey(cs.createdAt, granularity))
        p.onlineFees += fees
        p.net += fees
      },
    )

    // D1: los pedidos en línea con tarjeta (y lo que Stripe regresó de las ligas), sumados por la misma cubeta UTC que `bucketKey` (lunes para la semana).
    const formato = granularity === 'monthly' ? 'YYYY-MM' : 'YYYY-MM-DD'
    const corte = granularity === 'monthly' ? 'month' : granularity === 'weekly' ? 'week' : 'day'
    const pedidosVenueClause = filter?.venueId ? Prisma.sql`AND p."venueId" = ${filter.venueId}` : Prisma.empty
    const pedidos = await prisma.$queryRaw<Array<{ bucket: string; fees: unknown }>>(Prisma.sql`
      SELECT to_char(date_trunc(${corte}, p."createdAt"), ${formato}) AS bucket, COALESCE(SUM(p."feeAmount"), 0) AS fees
      FROM ${SQL_COBROS_Y_DEVOLUCIONES_EN_LINEA}
      WHERE p."createdAt" >= ${utcTs(startDate)} AND p."createdAt" <= ${utcTs(endDate)} ${pedidosVenueClause}
      GROUP BY 1
    `)
    for (const fila of pedidos ?? []) {
      const p = at(fila.bucket)
      p.onlineFees += Number(fila.fees)
      p.net += Number(fila.fees)
    }
  }

  return Array.from(map.values())
    .map(p => ({ date: p.date, terminalNet: round2(p.terminalNet), onlineFees: round2(p.onlineFees), net: round2(p.net) }))
    .sort((a, b) => (a.date < b.date ? -1 : 1))
}
