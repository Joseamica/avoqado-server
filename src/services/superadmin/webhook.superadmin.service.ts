/**
 * Webhook Monitoring Service (SUPERADMIN)
 *
 * Provides webhook event monitoring, debugging, and retry capabilities
 */

import { WebhookEventStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'

// NOTE: no Stripe client here anymore — `retryWebhookEvent` used to re-fetch the
// event via `stripe.events.retrieve`, but the replay now reuses the payload
// stored on the row (same as a Stripe redelivery), so the retry keeps working
// even when the Stripe API is the thing that's down.

/**
 * List webhook events with filtering and pagination
 */
export async function listWebhookEvents(filters: {
  eventType?: string
  status?: WebhookEventStatus
  venueId?: string
  startDate?: Date
  endDate?: Date
  limit?: number
  offset?: number
}) {
  const { eventType, status, venueId, startDate, endDate, limit = 50, offset = 0 } = filters

  // Build where clause
  const where: any = {}

  if (eventType) {
    where.eventType = { contains: eventType }
  }

  if (status) {
    where.status = status
  }

  if (venueId) {
    where.venueId = venueId
  }

  if (startDate || endDate) {
    where.createdAt = {}
    if (startDate) where.createdAt.gte = startDate
    if (endDate) where.createdAt.lte = endDate
  }

  // Fetch events with pagination
  const [events, total] = await Promise.all([
    prisma.webhookEvent.findMany({
      where,
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
      // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
      // on one page and drops another for good (Asana 1217127206664238).
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      skip: offset,
    }),
    prisma.webhookEvent.count({ where }),
  ])

  return {
    events,
    total,
    limit,
    offset,
    hasMore: offset + events.length < total,
  }
}

/**
 * Get detailed information about a specific webhook event
 */
export async function getWebhookEventDetails(eventId: string) {
  const event = await prisma.webhookEvent.findUnique({
    where: { id: eventId },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
          stripeCustomerId: true,
        },
      },
    },
  })

  if (!event) {
    throw new Error('Webhook event not found')
  }

  return event
}

/**
 * Get webhook health metrics
 */
export async function getWebhookMetrics(timeRange: { startDate: Date; endDate: Date }) {
  const { startDate, endDate } = timeRange

  const where = {
    createdAt: {
      gte: startDate,
      lte: endDate,
    },
  }

  // Get counts by status
  const [totalEvents, successCount, failedCount, pendingCount] = await Promise.all([
    prisma.webhookEvent.count({ where }),
    prisma.webhookEvent.count({ where: { ...where, status: 'SUCCESS' } }),
    prisma.webhookEvent.count({ where: { ...where, status: 'FAILED' } }),
    prisma.webhookEvent.count({ where: { ...where, status: 'PENDING' } }),
  ])

  // Get average processing time (only successful events)
  const avgProcessingTime = await prisma.webhookEvent.aggregate({
    where: {
      ...where,
      status: 'SUCCESS',
      processingTime: { not: null },
    },
    _avg: {
      processingTime: true,
    },
  })

  // Get events by type (top 10)
  const eventsByType = await prisma.webhookEvent.groupBy({
    by: ['eventType'],
    where,
    _count: {
      id: true,
    },
    orderBy: {
      _count: {
        id: 'desc',
      },
    },
    take: 10,
  })

  // Get events with high retry counts (potential issues)
  const failingEvents = await prisma.webhookEvent.findMany({
    where: {
      ...where,
      retryCount: { gte: 3 },
      status: 'FAILED',
    },
    select: {
      id: true,
      stripeEventId: true,
      eventType: true,
      retryCount: true,
      errorMessage: true,
      createdAt: true,
    },
    orderBy: { retryCount: 'desc' },
    take: 10,
  })

  const successRate = totalEvents > 0 ? (successCount / totalEvents) * 100 : 0

  return {
    summary: {
      totalEvents,
      successCount,
      failedCount,
      pendingCount,
      successRate: Number(successRate.toFixed(2)),
      avgProcessingTime: avgProcessingTime._avg.processingTime || 0,
    },
    eventsByType: eventsByType.map(e => ({
      type: e.eventType,
      count: e._count.id,
    })),
    failingEvents,
  }
}

/**
 * Retry a failed webhook event
 *
 * Replays the payload stored on the row via `replayStripeWebhookEvent`.
 */
export async function retryWebhookEvent(eventId: string) {
  // Get the webhook event from database
  const webhookEvent = await prisma.webhookEvent.findUnique({
    where: { id: eventId },
  })

  if (!webhookEvent) {
    throw new Error('Webhook event not found')
  }

  if (webhookEvent.status === 'SUCCESS') {
    throw new Error('Cannot retry successful event')
  }

  logger.info('🔄 Retrying webhook event', {
    webhookEventId: eventId,
    stripeEventId: webhookEvent.stripeEventId,
    eventType: webhookEvent.eventType,
    previousRetries: webhookEvent.retryCount,
  })

  try {
    // Delegate to the shared replay path. Do NOT call `handleStripeWebhookEvent`
    // directly here: this row is already claimed, so its idempotency `create`
    // would hit P2002 and return early — the retry did NOTHING while this
    // function reported success. `replayStripeWebhookEvent` also owns the
    // RETRYING flip and the attempt counter, so neither is done here anymore.
    const { replayStripeWebhookEvent } = await import('../stripe.webhook.service')
    // Esta ruta la dispara una PERSONA desde superadmin: puede saltarse el tope de reintentos
    // automáticos, que existe para frenar al cron y no para bloquear una recuperación manual.
    const result = await replayStripeWebhookEvent(eventId, { forzadoPorPersona: true })

    if (!result.replayed) {
      logger.info('ℹ️ Webhook retry skipped', {
        webhookEventId: eventId,
        stripeEventId: webhookEvent.stripeEventId,
        reason: result.reason,
      })
      return {
        success: false,
        message:
          result.reason === 'MAX_RETRIES_EXHAUSTED'
            ? 'El evento agotó sus reintentos automáticos. Requiere revisión manual.'
            : result.reason === 'CLAIMED_ELSEWHERE'
              ? 'Otro proceso ya lo está reintentando. Revisa su estado en un momento.'
              : 'El evento no es elegible para reintento.',
      }
    }

    logger.info('✅ Webhook retry successful', {
      webhookEventId: eventId,
      stripeEventId: webhookEvent.stripeEventId,
    })

    return {
      success: true,
      message: 'Webhook event reprocessed successfully',
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error'

    logger.error('❌ Webhook retry failed', {
      webhookEventId: eventId,
      stripeEventId: webhookEvent.stripeEventId,
      error: errorMessage,
    })

    // No status write here (hz:e5b93316:D4, Codex r4 H1): whoever processed the replay already left the row FAILED with its error
    // and released its lease. A blind FAILED from here could free a row the sweeper has meanwhile taken again (RETRYING).
    throw new Error(`Retry failed: ${errorMessage}`)
  }
}

/**
 * Get list of unique event types for filtering
 */
export async function getEventTypes() {
  const eventTypes = await prisma.webhookEvent.groupBy({
    by: ['eventType'],
    _count: {
      id: true,
    },
    orderBy: {
      eventType: 'asc',
    },
  })

  return eventTypes.map(e => ({
    type: e.eventType,
    count: e._count.id,
  }))
}

export default {
  listWebhookEvents,
  getWebhookEventDetails,
  getWebhookMetrics,
  retryWebhookEvent,
  getEventTypes,
}
