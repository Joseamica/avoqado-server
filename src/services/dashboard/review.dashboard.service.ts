// src/services/dashboard/review.dashboard.service.ts
import prisma from '../../utils/prismaClient'
import { DateFilter } from '../../schemas/dashboard/home.schema'
import { NotFoundError } from '../../errors/AppError'
import { Review } from '@prisma/client'
import { logAction } from './activity-log.service'
import { getContext } from '@/observability/executionContext'

export async function getReviewsData(venueId: string, dateFilter: DateFilter): Promise<{ reviews: Review[] }> {
  // Verificar que el venue existe
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { id: true },
  })

  if (!venue) {
    throw new NotFoundError(`Venue with ID ${venueId} not found`)
  }

  const dateCondition = {
    createdAt: {
      gte: dateFilter.from,
      lte: dateFilter.to,
    },
  }

  const reviews = await prisma.review.findMany({
    where: { venueId, ...dateCondition },
    orderBy: { createdAt: 'desc' },
  })

  return { reviews }
}

/**
 * Delete a review — ADMIN/OWNER entran por el comodín `reviews:*`, no sólo el superadmin.
 * This is a hard delete - use with caution
 */
export async function deleteReview(venueId: string, reviewId: string): Promise<void> {
  // First verify the review exists
  const review = await prisma.review.findFirst({
    where: {
      id: reviewId,
      venueId,
    },
  })

  if (!review) {
    throw new NotFoundError(`Review con ID ${reviewId} no encontrado en esta sucursal`)
  }

  // Delete the review
  await prisma.review.delete({
    where: { id: reviewId },
  })

  logAction({
    staffId: getContext()?.userId,
    venueId: review.venueId,
    action: 'REVIEW_DELETED',
    entity: 'Review',
    entityId: reviewId,
    data: { rating: review.overallRating },
  })
}
