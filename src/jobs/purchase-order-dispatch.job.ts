import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { deliverAutoReorder } from '../services/dashboard/autoReorderDispatch.service'
import { conNegocio } from '../services/demo/candadoDemo'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'

export const purchaseOrderDispatchJob = scheduleJob(
  'purchase-order-dispatch',
  '24 * * * * *',
  async () => {
    try {
      const pending = await retry(
        () =>
          prisma.purchaseOrderDispatch.findMany({
            where: { sentAt: null, needsReviewAt: null, nextAttemptAt: { lte: new Date() } },
            orderBy: [{ nextAttemptAt: 'asc' }, { purchaseOrderId: 'asc' }],
            take: 25,
            select: { purchaseOrderId: true, purchaseOrder: { select: { venueId: true } } },
          }),
        { retries: 2, initialDelay: 1_500, shouldRetry: shouldRetryDbConnectionError, context: 'purchase-order-dispatch' },
      )
      for (const row of pending) {
        try {
          const { venueId } = row.purchaseOrder
          await conNegocio(venueId, () => deliverAutoReorder(venueId, row.purchaseOrderId))
        } catch (error) {
          logger.error('Could not retry purchase order email', { purchaseOrderId: row.purchaseOrderId, error })
        }
      }
    } catch (error) {
      logger.error('Purchase order dispatch job failed', { error })
    }
  },
  null,
  false,
)
