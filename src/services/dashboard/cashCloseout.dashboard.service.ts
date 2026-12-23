import prisma from '../../utils/prismaClient'
import { DepositMethod } from '@prisma/client'
import { DRAWER_CASH_WHERE } from '../shared/tenderSemantics'
import logger from '../../config/logger'
import { logAction } from './activity-log.service'

/**
 * Cash Closeout Service (Cortes de Caja)
 *
 * Handles cash register closeouts for venues. This service enables businesses
 * to track expected vs actual cash amounts when they deposit or store cash.
 *
 * Industry standard for: restaurants, retail, hotels
 */

/**
 * Get the date of the last closeout (or venue creation if none)
 */
export async function getLastCloseoutDate(venueId: string): Promise<Date> {
  const lastCloseout = await prisma.cashCloseout.findFirst({
    where: { venueId },
    orderBy: { createdAt: 'desc' },
    select: { periodEnd: true },
  })

  if (lastCloseout) {
    return lastCloseout.periodEnd
  }

  // No closeouts yet - use venue creation date
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { createdAt: true },
  })

  return venue?.createdAt || new Date()
}

/**
 * Calculate expected cash amount since last closeout
 */
export async function getExpectedCashAmount(venueId: string): Promise<{
  expectedAmount: number
  /** Rappi 2b (aditivo): la parte del esperado cobrada por cuenta de terceros (Rappi). */
  thirdPartyCashAmount: number
  periodStart: Date
  transactionCount: number
  daysSinceLastCloseout: number
  hasCloseouts: boolean
  needsCloseout: boolean
}> {
  // Check if there are any closeouts first
  const lastCloseout = await prisma.cashCloseout.findFirst({
    where: { venueId },
    orderBy: { createdAt: 'desc' },
    select: { periodEnd: true },
  })

  const hasCloseouts = !!lastCloseout
  const periodStart =
    lastCloseout?.periodEnd ||
    (
      await prisma.venue.findUnique({
        where: { id: venueId },
        select: { createdAt: true },
      })
    )?.createdAt ||
    new Date()

  // Include both REGULAR and REFUND payments — refund Payments also carry
  // status=COMPLETED with negative amount/tipAmount, so summing signed values
  // naturally subtracts refunds from the expected cash in the drawer. Since
  // 2026-04-19 refunds split across `amount` (sale) and `tipAmount` (tip), so
  // we must sum both fields to capture the full cash impact.
  // Drawer membership is decided by the SHARED rule (tenderSemantics), never a
  // local method check: a cash-counting voucher tender (method=OTHER,
  // tenderCountsAsCash=true) sits in the drawer too.
  //
  // La suma la hace Postgres (query-guard 2026-09-07): antes se hidrataban TODAS las filas
  // de efectivo desde el último corte para sumarlas en Node, y un negocio que nunca ha
  // cortado caja cargaba su historia completa en cada apertura de «Saldo disponible»
  // (Testarudo: 5,449 filas, una más por cada venta). `DRAWER_CASH_WHERE` es el mismo
  // veredicto que `paymentCountsAsDrawerCash`, expresado en el `where`; la paridad
  // exhaustiva entre ambos vive en tenderSemantics.test.ts.
  const efectivo = await prisma.payment.aggregate({
    where: {
      venueId,
      status: 'COMPLETED',
      createdAt: { gt: periodStart },
      OR: DRAWER_CASH_WHERE.OR,
    },
    // Rappi 2b (T11): lo cobrado por cuenta de Rappi también está en el cajón (no es venta ni propina).
    // Redondeo de efectivo: lo que la cajera cobró de más o de menos para no dar centavos también está en el cajón.
    _sum: { amount: true, tipAmount: true, thirdPartyCashAmount: true, cashRoundingAmount: true },
    _count: { _all: true },
  })

  const thirdPartyCashAmount = Number(efectivo._sum.thirdPartyCashAmount ?? 0)
  const expectedAmount =
    Number(efectivo._sum.amount ?? 0) +
    Number(efectivo._sum.tipAmount ?? 0) +
    thirdPartyCashAmount +
    Number(efectivo._sum.cashRoundingAmount ?? 0)
  const transactionCount = efectivo._count._all
  const daysSinceLastCloseout = Math.floor((Date.now() - periodStart.getTime()) / (1000 * 60 * 60 * 24))

  // Only prompt for a cash cut when there's actually cash to cut. A card-only
  // venue (e.g. no efectivo) was getting "Han pasado N días desde el último
  // corte" forever even though there's nothing to close out — the reminder
  // must be gated on real cash activity, not just elapsed days.
  const needsCloseout = transactionCount > 0

  return {
    expectedAmount,
    /** Rappi 2b (aditivo): la parte del esperado que se cobró por cuenta de terceros (Rappi). */
    thirdPartyCashAmount,
    periodStart,
    transactionCount,
    daysSinceLastCloseout,
    hasCloseouts,
    needsCloseout,
  }
}

/**
 * Create a cash closeout record
 */
export async function createCashCloseout(
  venueId: string,
  data: {
    actualAmount: number
    depositMethod: DepositMethod
    bankReference?: string
    notes?: string
  },
  closedById: string,
) {
  const { expectedAmount, periodStart } = await getExpectedCashAmount(venueId)

  const variance = data.actualAmount - expectedAmount
  // Calculate variance percent, but clamp to Decimal(5,2) range (-999.99 to 999.99)
  // If expectedAmount is 0 or very small, use null instead of calculating meaningless percentage
  let variancePercent: number | null = null
  if (expectedAmount > 0) {
    const rawPercent = (variance / expectedAmount) * 100
    // Clamp to valid range for Decimal(5, 2)
    variancePercent = Math.max(-999.99, Math.min(999.99, rawPercent))
  }

  logger.info(`Creating cash closeout for venue ${venueId}`, {
    expectedAmount,
    actualAmount: data.actualAmount,
    variance,
    variancePercent,
  })

  const closeout = await prisma.cashCloseout.create({
    data: {
      venueId,
      periodStart,
      periodEnd: new Date(),
      expectedAmount,
      actualAmount: data.actualAmount,
      variance,
      variancePercent,
      depositMethod: data.depositMethod,
      bankReference: data.bankReference,
      notes: data.notes,
      closedById,
    },
    include: {
      closedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  })

  logAction({
    staffId: closedById,
    venueId,
    action: 'CASH_CLOSEOUT_CREATED',
    entity: 'CashCloseout',
    entityId: closeout.id,
  })

  return closeout
}

/**
 * Get closeout history with pagination
 */
export async function getCloseoutHistory(venueId: string, page: number = 1, pageSize: number = 10) {
  const [closeouts, total] = await prisma.$transaction([
    prisma.cashCloseout.findMany({
      where: { venueId },
      // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
      // on one page and drops another for good (Asana 1217127206664238).
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        closedBy: {
          select: { id: true, firstName: true, lastName: true },
        },
      },
    }),
    prisma.cashCloseout.count({ where: { venueId } }),
  ])

  return {
    data: closeouts,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

/**
 * Get a single closeout by ID
 */
export async function getCloseoutById(venueId: string, closeoutId: string) {
  return prisma.cashCloseout.findFirst({
    where: {
      id: closeoutId,
      venueId,
    },
    include: {
      closedBy: {
        select: { id: true, firstName: true, lastName: true },
      },
    },
  })
}
