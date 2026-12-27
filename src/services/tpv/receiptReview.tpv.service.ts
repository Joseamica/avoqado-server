import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { NotFoundError, BadRequestError } from '../../errors/AppError'
import { shouldNotifyBadReview, getReviewContext, sendBadReviewNotifications } from '../dashboard/badReviewNotification.service'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { normalizeGoogleReviewUrl } from '../../utils/googleReviewLink'
import { PREGUNTA_DE_FABRICA, firmarPreguntas, leerPreguntas, motivosDeCalificacion, queSePregunta } from '../../utils/calificacion'

/** Una por pago. El aparato la reconoce por su código y la toma como hecha (su primer envío sí llegó), con las estrellas que quedaron. */
const yaCalificada = (submittedRating?: number) =>
  new BadRequestError('A review has already been submitted for this payment', 'REVIEW_ALREADY_SUBMITTED', { submittedRating })

/**
 * Interface for review submission from receipt
 */
interface ReceiptReviewData {
  accessKey: string
  overallRating: number // 1-5
  foodRating?: number | null // 1-5
  serviceRating?: number | null // 1-5
  ambienceRating?: number | null // 1-5
  comment?: string | null
  customerName?: string | null
  customerEmail?: string | null
  customerPhone?: string | null
  /** Contestada en la terminal o en la segunda pantalla de la caja, no en el celular del cliente. */
  fromDevice?: boolean
  /** El comprobante que dio `canSubmitReview` con las preguntas que vio el cliente. */
  asked?: string | null
  /** Las estrellas de las que agregó el dueño, en el orden en que salieron; null = no la contestó. */
  answers?: (number | null)[] | null
}

/**
 * Submit a review from a digital receipt
 * @param reviewData Review data from receipt form
 * @returns Created review
 */
export async function submitReceiptReview(reviewData: ReceiptReviewData) {
  logger.info('Submitting review from receipt', { accessKey: reviewData.accessKey })

  try {
    // Get the digital receipt and verify it exists
    const receipt = await prisma.digitalReceipt.findUnique({
      where: { accessKey: reviewData.accessKey },
      include: {
        payment: {
          include: {
            venue: {
              select: {
                id: true,
                name: true,
              },
            },
            processedBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    })

    if (!receipt) {
      throw new NotFoundError('Receipt not found')
    }

    // Validate rating values (1-5)
    if (reviewData.overallRating < 1 || reviewData.overallRating > 5) {
      throw new BadRequestError('Overall rating must be between 1 and 5')
    }

    if (reviewData.foodRating && (reviewData.foodRating < 1 || reviewData.foodRating > 5)) {
      throw new BadRequestError('Food rating must be between 1 and 5')
    }

    if (reviewData.serviceRating && (reviewData.serviceRating < 1 || reviewData.serviceRating > 5)) {
      throw new BadRequestError('Service rating must be between 1 and 5')
    }

    if (reviewData.ambienceRating && (reviewData.ambienceRating < 1 || reviewData.ambienceRating > 5)) {
      throw new BadRequestError('Ambience rating must be between 1 and 5')
    }

    // Check if a review already exists for this payment
    const existingReview = await prisma.review.findUnique({
      where: { paymentId: receipt.paymentId },
    })

    if (existingReview) {
      throw yaCalificada(existingReview.overallRating)
    }

    // Los textos salen del comprobante, nunca de lo que mande la pantalla: esta ruta es pública.
    const vistas = leerPreguntas(reviewData.asked, reviewData.accessKey)

    // Create the review
    const review = await prisma.review
      .create({
        data: {
          venueId: receipt.payment.venue.id,
          paymentId: receipt.paymentId,
          overallRating: reviewData.overallRating,
          foodRating: reviewData.foodRating,
          serviceRating: reviewData.serviceRating,
          ambienceRating: reviewData.ambienceRating,
          comment: reviewData.comment,
          question: vistas?.principal,
          answers: {
            create: (vistas?.extra ?? []).flatMap((question, i) => {
              const rating = reviewData.answers?.[i]
              return rating ? [{ question, rating }] : []
            }),
          },
          customerName: reviewData.customerName,
          customerEmail: reviewData.customerEmail,
          source: reviewData.fromDevice ? 'TPV' : 'AVOQADO',
          servedById: receipt.payment.processedBy?.id, // Link to staff who processed payment
        },
      })
      .catch(async error => {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')) throw error
        // Dos a la vez (la terminal y el ticket): la base deja una; la otra no es una falla.
        const quedo = await prisma.review.findUnique({ where: { paymentId: receipt.paymentId }, select: { overallRating: true } })
        throw yaCalificada(quedo?.overallRating)
      })

    // Check if we should send bad review notification
    const { shouldNotify } = await shouldNotifyBadReview(receipt.payment.venue.id, reviewData.overallRating)

    if (shouldNotify) {
      // Get context for notification (table, order, waiter info)
      const context = await getReviewContext(receipt.paymentId, receipt.payment.venue.id, review.id)

      if (context) {
        // Enrich context with review data
        context.rating = reviewData.overallRating
        context.comment = reviewData.comment || null
        context.customerName = reviewData.customerName || null
        context.customerEmail = reviewData.customerEmail || null
        context.foodRating = reviewData.foodRating || null
        context.serviceRating = reviewData.serviceRating || null
        context.ambienceRating = reviewData.ambienceRating || null

        // Fire and forget - don't block review submission
        sendBadReviewNotifications(context).catch(err => {
          logger.error('Background bad review notification failed', {
            reviewId: review.id,
            error: err instanceof Error ? err.message : String(err),
          })
        })

        logger.info('Bad review notification triggered', {
          reviewId: review.id,
          rating: reviewData.overallRating,
          venueId: receipt.payment.venue.id,
        })
      }
    }

    logger.info('Review submitted successfully from receipt', {
      reviewId: review.id,
      paymentId: receipt.paymentId,
      venueId: receipt.payment.venue.id,
      rating: reviewData.overallRating,
    })

    return {
      review,
      venue: receipt.payment.venue,
    }
  } catch (error) {
    logger.error('Failed to submit review from receipt', {
      accessKey: reviewData.accessKey,
      error,
    })
    throw error
  }
}

/**
 * Check if a review can be submitted for a receipt
 * @param accessKey Receipt access key
 * @param pantalla La que pregunta; sin ella, el ticket en el celular (o una app anterior)
 * @returns Boolean indicating if review can be submitted
 */
export async function canSubmitReview(
  accessKey: string,
  pantalla?: 'cliente' | 'terminal',
): Promise<{
  canSubmit: boolean
  reason?: string
  venue?: { id: string; name: string }
  /** Sólo dice si el TICKET trae estrellas (Pro). Los aparatos preguntan igual en Gratis. */
  reviewsEnabled: boolean
  googleReviewUrl: string | null
  /** La pregunta del dueño; null = cada pantalla usa la suya. */
  question: string | null
  /** Las que agregó el dueño, para la misma pantalla. */
  extraQuestions: string[]
  /** Se regresa con las estrellas (`firmarPreguntas`). null en la terminal: tiene su propio texto. */
  asked: string | null
  /** Motivos que se ofrecen con 1 a 3 estrellas, con la palabra del giro. */
  reasons: string[]
  submittedRating: number | null
}> {
  const sinTicket = {
    canSubmit: false,
    reviewsEnabled: false,
    googleReviewUrl: null,
    question: null,
    extraQuestions: [],
    asked: null,
    reasons: [],
    submittedRating: null,
  }
  try {
    const receipt = await prisma.digitalReceipt.findUnique({
      where: { accessKey },
      include: {
        payment: {
          include: {
            venue: { select: { id: true, name: true, type: true } },
            review: { select: { overallRating: true } }, // Check if review already exists
            order: {
              select: {
                source: true,
                type: true,
                createdAt: true,
                table: { select: { isTabSlot: true } },
                reservation: { select: { status: true, startsAt: true } },
                items: { select: { creditPackId: true, giftCardId: true } },
              },
            },
          },
        },
      },
    })

    if (!receipt) {
      return { ...sinTicket, reason: 'Receipt not found' }
    }

    const { type, ...venue } = receipt.payment.venue
    const { method, order, terminalPaymentRequestId } = receipt.payment

    // PRO gate (server-side source of truth) + normalized Google URL, computed in parallel.
    const [reviewsEnabled, settings, solicitud] = await Promise.all([
      venueHasFeatureAccess(venue.id, 'GOOGLE_REVIEW_REDIRECT'),
      prisma.venueSettings.findUnique({
        where: { venueId: venue.id },
        select: { googleReviewLink: true, reviewQuestion: true, reviewExtraQuestions: true },
      }),
      pantalla === 'terminal' && terminalPaymentRequestId
        ? prisma.terminalPaymentRequest.findUnique({
            where: { requestId: terminalPaymentRequestId },
            select: { posHandlesReview: true },
          })
        : null,
    ])
    const toca = queSePregunta(pantalla, {
      giro: type,
      origen: order.source,
      tipo: order.type,
      abierta: order.createdAt,
      // Una cuenta con nombre («Sin mesa») usa por dentro una ficha: no es una mesa del salón.
      enMesa: !!order.table && !order.table.isTabSlot,
      metodo: method,
      laCajaSeEncarga: !!solicitud?.posHandlesReview,
      renglones: order.items,
      cita: order.reservation,
    })
    // Las preguntas del dueño son de Pro (founder, 25-dic-2026). Al bajar a Gratis se conservan guardadas y dejan de salir.
    const question = reviewsEnabled ? (settings?.reviewQuestion ?? null) : null
    // La principal se guarda aparte: si el dueño la cambió por una de las otras, no se pregunta dos veces.
    const extraQuestions =
      reviewsEnabled && toca === 'TODAS'
        ? (settings?.reviewExtraQuestions ?? []).filter(otra => otra.toLowerCase() !== (question ?? PREGUNTA_DE_FABRICA).toLowerCase())
        : []
    const datos = {
      venue,
      reviewsEnabled,
      // Sin liga propia no se manda a ningún Google (founder, 25-dic-2026; antes caía en la de Avoqado): docs/audit/2026-12-25-preguntas-de-calificacion.
      googleReviewUrl: reviewsEnabled ? normalizeGoogleReviewUrl(settings?.googleReviewLink) : null,
      question,
      extraQuestions,
      asked: pantalla === 'terminal' ? null : firmarPreguntas(accessKey, { principal: question, extra: extraQuestions }),
      reasons: motivosDeCalificacion(type),
      submittedRating: receipt.payment.review?.overallRating ?? null,
    }

    if (receipt.payment.review) return { canSubmit: false, reason: 'Review already submitted', ...datos }
    if (toca === 'NADA') return { canSubmit: false, reason: 'Not asked on this screen', ...datos }
    return { canSubmit: true, ...datos }
  } catch (error) {
    logger.error('Error checking review eligibility', { accessKey, error })
    return { ...sinTicket, reason: 'Error checking eligibility' }
  }
}

/**
 * Get review status for a receipt
 * @param accessKey Receipt access key
 * @returns Review information if exists
 */
export async function getReceiptReview(accessKey: string) {
  try {
    const receipt = await prisma.digitalReceipt.findUnique({
      where: { accessKey },
      include: {
        payment: {
          include: {
            review: true,
            venue: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    })

    if (!receipt) {
      throw new NotFoundError('Receipt not found')
    }

    return {
      hasReview: !!receipt.payment.review,
      review: receipt.payment.review,
      venue: receipt.payment.venue,
    }
  } catch (error) {
    logger.error('Error getting receipt review', { accessKey, error })
    throw error
  }
}
