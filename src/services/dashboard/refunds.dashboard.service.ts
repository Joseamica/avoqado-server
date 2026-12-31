import { EXCHANGE_REFUND_ROLE, WHERE_PAYMENT_IS_EXCHANGE_CREDIT } from '../exchanges/exchangeMarks'
import { WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT } from '../reservation/reservationPrepaymentMarks'
/**
 * Refunds Report Dashboard Service
 *
 * Lists refunds issued for a venue within a date range. Refunds are stored as
 * `Payment` rows with `type = REFUND` whose `amount`/`tipAmount` are NEGATIVE and
 * whose `processorData` carries `originalPaymentId`, `refundReason` and `note`
 * (see refund.dashboard.service.ts `issueRefund`). This report surfaces them
 * venue-wide for the "Reembolsos" report in the dashboard.
 *
 * Amounts are returned as POSITIVE magnitudes (the report shows "how much was
 * given back"), which is the opposite sign convention from the raw Payment rows.
 */

import { PaymentType, TransactionStatus } from '@prisma/client'

import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'
import { DE_QUE_ENCARGO, encargoDelCobro, type EncargoDelCobro } from '@/services/shared/cuentaDeEncargo'
import prisma from '@/utils/prismaClient'

// ============================================================
// Types
// ============================================================

export interface RefundsReportFilters {
  startDate: string
  endDate: string
}

export type RefundReason =
  | 'RETURNED_GOODS'
  | 'ACCIDENTAL_CHARGE'
  | 'CANCELLED_ORDER'
  | 'FRAUDULENT_CHARGE'
  | 'OTHER'
  | 'DELIVERY_ITEM_REMOVED'

/** `workOrder` (opcional): de qué encargo es. */
export interface RefundRecord extends EncargoDelCobro {
  id: string
  createdAt: Date
  orderNumber: string | null
  originalPaymentId: string | null
  method: string
  reason: RefundReason | null
  note: string | null
  saleAmount: number // positive magnitude of the refunded sale portion
  tipAmount: number // positive magnitude of the refunded tip portion
  totalAmount: number // saleAmount + tipAmount
  status: TransactionStatus
  processedByName: string | null
  isExchange: boolean
  exchangeId: string | null
  chainOfExchangeId: string | null
}

export interface RefundsReportResponse {
  dateRange: {
    startDate: Date
    endDate: Date
  }
  refunds: RefundRecord[]
  totals: {
    count: number
    totalRefunded: number
    totalSale: number
    totalTips: number
    exchangesCount: number
    exchangeCreditTotal: number
  }
  byReason: Array<{
    reason: RefundReason | 'UNKNOWN'
    count: number
    amount: number
  }>
}

// ============================================================
// Main Service Function
// ============================================================

/**
 * Get the list of refunds issued for a venue within a date range.
 */
export async function getRefundsReport(venueId: string, filters: RefundsReportFilters): Promise<RefundsReportResponse> {
  const { startDate, endDate } = filters

  const parsedStartDate = new Date(startDate)
  const parsedEndDate = new Date(endDate)

  if (isNaN(parsedStartDate.getTime())) {
    throw new BadRequestError(`Invalid startDate: ${startDate}`)
  }
  if (isNaN(parsedEndDate.getTime())) {
    throw new BadRequestError(`Invalid endDate: ${endDate}`)
  }

  logger.info('Calculating refunds report', { venueId, startDate, endDate })

  const [exchangesCount, exchangeCredit] = await Promise.all([
    prisma.exchange.count({ where: { venueId, createdAt: { gte: parsedStartDate, lte: parsedEndDate } } }),
    prisma.payment.aggregate({
      where: {
        venueId,
        status: TransactionStatus.COMPLETED,
        type: { not: PaymentType.REFUND },
        createdAt: { gte: parsedStartDate, lte: parsedEndDate },
        AND: [WHERE_PAYMENT_IS_EXCHANGE_CREDIT],
      },
      _sum: { amount: true },
    }),
  ])

  const rows = await prisma.payment.findMany({
    where: {
      venueId,
      type: PaymentType.REFUND,
      // Sólo lo que sí se devolvió, como el Resumen: la pantalla no enseña el estado, y uno que falló se vería como bueno (hz:2949dded:D3).
      status: TransactionStatus.COMPLETED,
      createdAt: { gte: parsedStartDate, lte: parsedEndDate },
      // hz:fa9494ad:D14: el reverso del anticipo «Pagado en línea» («Deshacer llegada») no le devuelve nada al cliente: el dinero se
      // queda en la reserva y su cancelación lo devuelve aparte.
      AND: [WHERE_PAYMENT_IS_NOT_RESERVATION_PREPAYMENT],
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      amount: true,
      tipAmount: true,
      status: true,
      method: true,
      createdAt: true,
      processorData: true,
      processedBy: { select: { firstName: true, lastName: true } },
      order: { select: { orderNumber: true, ...DE_QUE_ENCARGO } },
    },
  })

  const refunds: RefundRecord[] = rows.map(r => {
    const pd = (r.processorData as Record<string, unknown> | null) || {}
    const exchange = pd.exchange as { role?: unknown; exchangeId?: unknown } | null | undefined
    const isExchange = exchange?.role === EXCHANGE_REFUND_ROLE.CREDIT || exchange?.role === EXCHANGE_REFUND_ROLE.DIFFERENCE
    const exchangeId = typeof exchange?.exchangeId === 'string' ? exchange.exchangeId : null
    // Stored amounts are negative for refunds — present positive magnitudes.
    const saleAmount = Math.abs(Number(r.amount))
    const tipAmount = Math.abs(Number(r.tipAmount ?? 0))
    const processedByName = r.processedBy ? `${r.processedBy.firstName} ${r.processedBy.lastName}`.trim() : null

    return {
      id: r.id,
      createdAt: r.createdAt,
      orderNumber: r.order?.orderNumber ?? null,
      ...encargoDelCobro(r.order),
      originalPaymentId: typeof pd.originalPaymentId === 'string' ? pd.originalPaymentId : null,
      method: r.method,
      reason: typeof pd.refundReason === 'string' ? (pd.refundReason as RefundReason) : null,
      note: typeof pd.note === 'string' ? pd.note : null,
      saleAmount,
      tipAmount,
      totalAmount: saleAmount + tipAmount,
      status: r.status,
      processedByName,
      isExchange,
      exchangeId: isExchange ? exchangeId : null,
      chainOfExchangeId: exchange?.role === EXCHANGE_REFUND_ROLE.CHAIN ? exchangeId : null,
    }
  })

  // Totals
  const totals = refunds.reduce(
    (acc, r) => ({
      count: acc.count + 1,
      totalRefunded: acc.totalRefunded + r.totalAmount,
      totalSale: acc.totalSale + r.saleAmount,
      totalTips: acc.totalTips + r.tipAmount,
    }),
    { count: 0, totalRefunded: 0, totalSale: 0, totalTips: 0 },
  )

  // Breakdown by reason
  const reasonMap = new Map<RefundReason | 'UNKNOWN', { count: number; amount: number }>()
  for (const r of refunds) {
    const key = r.reason ?? 'UNKNOWN'
    const existing = reasonMap.get(key) || { count: 0, amount: 0 }
    existing.count += 1
    existing.amount += r.totalAmount
    reasonMap.set(key, existing)
  }
  const byReason = Array.from(reasonMap.entries())
    .map(([reason, data]) => ({ reason, count: data.count, amount: data.amount }))
    .sort((a, b) => b.amount - a.amount)

  logger.info('Refunds report calculated', { venueId, count: totals.count, totalRefunded: totals.totalRefunded })

  return {
    dateRange: { startDate: parsedStartDate, endDate: parsedEndDate },
    refunds,
    totals: { ...totals, exchangesCount, exchangeCreditTotal: Number(exchangeCredit._sum.amount ?? 0) },
    byReason,
  }
}
