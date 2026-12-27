/**
 * Bad Review Notification Service
 *
 * Sends notifications to configured venue staff when customers leave
 * reviews with ratings below the threshold (default: < 4 stars).
 *
 * Channels: In-App (Socket.IO) + Email
 * Recipients: Configurable per venue via VenueSettings.badReviewAlertRoles
 */

import { NotificationChannel, NotificationPriority, NotificationType, StaffRole } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { sendVenueNotification } from './notification.dashboard.service'
import { filterDeliverableRecipients } from '../../utils/undeliverableEmail'
import { omitirPorDemo } from '../demo/candadoDemo'
import { escapeHtml } from '../../controllers/public/publicHtml'

/**
 * Context data for bad review notification
 */
export interface BadReviewContext {
  reviewId: string
  venueId: string
  venueName: string
  venueSlug: string
  rating: number
  comment?: string | null
  customerName?: string | null
  customerEmail?: string | null
  tableNumber?: string | null // Table number (String in Prisma schema)
  orderNumber?: string | null
  orderId?: string | null
  waiterName?: string | null
  waiterId?: string | null
  foodRating?: number | null
  serviceRating?: number | null
  ambienceRating?: number | null
}

/**
 * Check if a bad review notification should be sent for this venue/rating
 */
export async function shouldNotifyBadReview(
  venueId: string,
  rating: number,
): Promise<{
  shouldNotify: boolean
  threshold: number
  alertRoles: string[]
}> {
  const settings = await prisma.venueSettings.findUnique({
    where: { venueId },
  })

  // Default settings if not found
  const notifyEnabled = settings?.notifyBadReviews ?? true
  const threshold = settings?.badReviewThreshold ?? 3
  const alertRoles = settings?.badReviewAlertRoles ?? ['OWNER', 'ADMIN', 'MANAGER']

  // Notify if enabled AND rating is LESS THAN threshold (e.g., 1, 2, 3 for threshold=4)
  const shouldNotify = notifyEnabled && rating < threshold + 1 // threshold=3 means notify for <=3

  logger.debug('Bad review notification check', {
    venueId,
    rating,
    threshold,
    notifyEnabled,
    shouldNotify,
    alertRoles,
  })

  return {
    shouldNotify,
    threshold,
    alertRoles,
  }
}

/**
 * Get full context for a review notification from Payment → Order → Table chain
 */
export async function getReviewContext(paymentId: string, venueId: string, reviewId: string): Promise<BadReviewContext | null> {
  try {
    // Get payment with order and table info
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
        order: {
          include: {
            table: {
              select: {
                id: true,
                number: true,
              },
            },
            servedBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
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
    })

    if (!payment) {
      logger.warn('Payment not found for bad review context', { paymentId })
      return null
    }

    // Build waiter name from either order.servedBy or payment.processedBy
    const waiter = payment.order.servedBy || payment.processedBy
    const waiterName = waiter ? `${waiter.firstName} ${waiter.lastName}`.trim() : null

    return {
      reviewId,
      venueId,
      venueName: payment.venue.name,
      venueSlug: payment.venue.slug,
      rating: 0, // Will be filled by caller
      comment: null, // Will be filled by caller
      customerName: null, // Will be filled by caller
      customerEmail: null, // Will be filled by caller
      tableNumber: payment.order.table?.number || null,
      orderNumber: payment.order.orderNumber || null,
      orderId: payment.order.id || null,
      waiterName,
      waiterId: waiter?.id || null,
    }
  } catch (error) {
    logger.error('Failed to get review context', { paymentId, error })
    return null
  }
}

/**
 * Build notification message with review details
 */
function buildNotificationMessage(context: BadReviewContext): { title: string; message: string } {
  const stars = '★'.repeat(context.rating) + '☆'.repeat(5 - context.rating)

  const title = `⚠️ Calificación baja: ${stars}`

  const messageParts: string[] = []

  // Rating line
  messageParts.push(`Rating: ${context.rating}/5 estrellas`)

  // Table info
  if (context.tableNumber) {
    messageParts.push(`Mesa: ${context.tableNumber}`)
  }

  // Order info
  if (context.orderNumber) {
    messageParts.push(`Orden: #${context.orderNumber}`)
  }

  // Customer info
  if (context.customerName) {
    messageParts.push(`Cliente: ${context.customerName}`)
  }

  // Waiter info
  if (context.waiterName) {
    messageParts.push(`Atendido por: ${context.waiterName}`)
  }

  // Sub-ratings if available
  if (context.foodRating || context.serviceRating || context.ambienceRating) {
    const subRatings: string[] = []
    if (context.foodRating) subRatings.push(`Comida: ${context.foodRating}/5`)
    if (context.serviceRating) subRatings.push(`Servicio: ${context.serviceRating}/5`)
    if (context.ambienceRating) subRatings.push(`Ambiente: ${context.ambienceRating}/5`)
    messageParts.push(subRatings.join(' | '))
  }

  // Comment
  if (context.comment) {
    messageParts.push(`\nComentario: "${context.comment}"`)
  }

  return {
    title,
    message: messageParts.join('\n'),
  }
}

/**
 * Send bad review notifications to all configured staff members
 */
export async function sendBadReviewNotifications(context: BadReviewContext): Promise<void> {
  try {
    // Get venue settings for alert roles
    const { alertRoles } = await shouldNotifyBadReview(context.venueId, context.rating)

    const { title, message } = buildNotificationMessage(context)

    logger.info('Sending bad review notifications', {
      reviewId: context.reviewId,
      venueId: context.venueId,
      rating: context.rating,
      alertRoles,
    })

    // Send in-app notifications to all staff with configured roles
    const notifications = await sendVenueNotification(
      context.venueId,
      {
        type: NotificationType.BAD_REVIEW,
        title,
        message,
        actionUrl: `reviews?highlight=${context.reviewId}`, // sin «/»: el DASHBOARD la abre en la sucursal del aviso (hz:dffff673:D2)
        actionLabel: 'Ver reseña',
        entityType: 'Review',
        entityId: context.reviewId,
        metadata: {
          rating: context.rating,
          tableNumber: context.tableNumber,
          orderNumber: context.orderNumber,
          orderId: context.orderId,
          customerName: context.customerName,
          waiterName: context.waiterName,
          waiterId: context.waiterId,
          comment: context.comment,
          foodRating: context.foodRating,
          serviceRating: context.serviceRating,
          ambienceRating: context.ambienceRating,
        },
        priority: NotificationPriority.HIGH,
        channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
      },
      alertRoles, // Role filter
    )

    logger.info(`Bad review notifications sent to ${notifications.length} staff members`, {
      reviewId: context.reviewId,
      venueId: context.venueId,
    })

    // Send dedicated email notifications
    await sendBadReviewEmails(context, alertRoles)
  } catch (error) {
    logger.error('Failed to send bad review notifications', {
      reviewId: context.reviewId,
      error,
    })
    // Don't throw - notification failure shouldn't break the review submission
  }
}

/**
 * Send email notifications to staff with configured roles
 */
async function sendBadReviewEmails(context: BadReviewContext, alertRoles: string[]): Promise<void> {
  try {
    // Get staff emails for configured roles
    const staffToNotify = await prisma.staffVenue.findMany({
      where: {
        venueId: context.venueId,
        active: true,
        role: {
          in: alertRoles as StaffRole[],
        },
      },
      include: {
        staff: {
          select: {
            email: true,
            firstName: true,
          },
        },
      },
    })

    if (staffToNotify.length === 0) {
      logger.warn('No staff found for bad review email notification', {
        venueId: context.venueId,
        alertRoles,
      })
      return
    }

    const emails = staffToNotify.map(sv => sv.staff.email)
    const dashboardUrl = process.env.FRONTEND_URL || 'https://dashboardv2.avoqado.io'
    const actionUrl = `${dashboardUrl}/venues/${context.venueSlug}/reviews?highlight=${context.reviewId}`

    // Send email to each staff member
    await sendBadReviewNotificationEmail({
      venueName: context.venueName,
      venueSlug: context.venueSlug,
      reviewId: context.reviewId,
      rating: context.rating,
      tableNumber: context.tableNumber,
      orderNumber: context.orderNumber,
      customerName: context.customerName,
      waiterName: context.waiterName,
      comment: context.comment,
      foodRating: context.foodRating,
      serviceRating: context.serviceRating,
      ambienceRating: context.ambienceRating,
      actionUrl,
      recipients: emails,
    })

    logger.info(`Bad review emails sent to ${emails.length} recipients`, {
      reviewId: context.reviewId,
    })
  } catch (error) {
    logger.error('Failed to send bad review emails', { error })
  }
}

interface BadReviewEmailData {
  venueName: string
  venueSlug: string
  reviewId: string
  rating: number
  tableNumber?: string | null
  orderNumber?: string | null
  customerName?: string | null
  waiterName?: string | null
  comment?: string | null
  foodRating?: number | null
  serviceRating?: number | null
  ambienceRating?: number | null
  actionUrl: string
  recipients: string[]
}

/**
 * Send bad review notification email with custom template
 */
async function sendBadReviewNotificationEmail(data: BadReviewEmailData): Promise<boolean> {
  // Use resendService directly for sending
  const { Resend } = await import('resend')
  const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null

  if (!resend) {
    logger.warn('Resend not configured - skipping bad review email')
    return false
  }

  try {
    const FROM_EMAIL = process.env.EMAIL_FROM || 'Avoqado <noreply@avoqado.io>'

    // Diseño de correos de Avoqado (docs/guides/EMAIL_STANDARDS.md)
    const logoUrl = 'https://avoqado.io/isotipo.svg'
    const stars = '★'.repeat(data.rating) + '☆'.repeat(5 - data.rating)
    const fila = (etiqueta: string, valor: string) =>
      `<tr><td style="padding:12px 16px;border-bottom:1px solid #e5e7eb;width:160px;font-size:13px;color:#666;">${etiqueta}</td><td style="padding:12px 16px;border-bottom:1px solid #e5e7eb;font-size:14px;color:#000;">${valor}</td></tr>`
    const seccion = (titulo: string) =>
      `<h2 style="margin:32px 0 12px;font-size:13px;font-weight:600;color:#666;text-transform:uppercase;letter-spacing:0.5px;">${titulo}</h2>`

    const filas = [
      fila('Calificación', `${stars} ${data.rating} de 5`),
      data.tableNumber ? fila('Mesa', escapeHtml(data.tableNumber)) : '',
      data.orderNumber ? fila('Orden', `#${escapeHtml(data.orderNumber)}`) : '',
      data.customerName ? fila('Cliente', escapeHtml(data.customerName)) : '',
      data.waiterName ? fila('Atendido por', escapeHtml(data.waiterName)) : '',
      data.foodRating ? fila('Comida', `${data.foodRating}/5`) : '',
      data.serviceRating ? fila('Servicio', `${data.serviceRating}/5`) : '',
      data.ambienceRating ? fila('Ambiente', `${data.ambienceRating}/5`) : '',
    ].join('')

    const commentHtml = data.comment
      ? `${seccion('Comentario del cliente')}
      <div style="border:1px solid #e5e7eb;border-radius:8px;padding:16px;font-size:15px;color:#000;white-space:pre-wrap;">${escapeHtml(data.comment)}</div>`
      : ''

    const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Calificación baja en ${escapeHtml(data.venueName)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;margin:0;padding:0;background-color:#ffffff;color:#000000;">
  <div style="max-width:600px;margin:0 auto;padding:32px 24px;">
    <div style="padding-bottom:32px;">
      <img src="${logoUrl}" alt="Avoqado" width="32" height="32" style="display:inline-block;vertical-align:middle;">
      <span style="font-size:18px;font-weight:700;color:#000;vertical-align:middle;margin-left:8px;">Avoqado</span>
    </div>

    <h1 style="margin:0 0 8px 0;font-size:28px;font-weight:400;color:#000;line-height:1.2;">Calificación baja recibida</h1>
    <p style="margin:0 0 24px 0;font-size:14px;color:#666;">${escapeHtml(data.venueName)}</p>

    <table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
      ${filas}
    </table>
    ${commentHtml}

    <div style="margin:32px 0;">
      <a href="${data.actionUrl}" style="display:inline-block;background-color:#000000;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600;">Ver reseña y responder</a>
    </div>
    <p style="margin:0;font-size:13px;color:#666;">Responder rápido a una reseña negativa puede convertir a un cliente insatisfecho en promotor de tu negocio.</p>

    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0;">

    <div style="margin-bottom:16px;">
      <img src="${logoUrl}" alt="Avoqado" width="24" height="24" style="display:inline-block;vertical-align:middle;">
      <span style="font-size:14px;font-weight:700;color:#000;vertical-align:middle;margin-left:6px;">Avoqado</span>
    </div>
    <p style="margin:0 0 8px 0;font-size:12px;color:#999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
    <p style="margin:0;font-size:12px;color:#999;">Notificación automática · Reseña ${data.reviewId} · <a href="https://avoqado.io/privacy" style="color:#999;">Privacidad</a></p>
  </div>
</body>
</html>`

    const text = `
CALIFICACIÓN BAJA RECIBIDA - ${data.venueName}

Calificación: ${data.rating} de 5

${data.tableNumber ? `Mesa: ${data.tableNumber}` : ''}
${data.orderNumber ? `Orden: #${data.orderNumber}` : ''}
${data.customerName ? `Cliente: ${data.customerName}` : ''}
${data.waiterName ? `Atendido por: ${data.waiterName}` : ''}

${data.foodRating ? `Comida: ${data.foodRating}/5` : ''} ${data.serviceRating ? `Servicio: ${data.serviceRating}/5` : ''} ${data.ambienceRating ? `Ambiente: ${data.ambienceRating}/5` : ''}

${data.comment ? `Comentario: "${data.comment}"` : ''}

Ver reseña y responder: ${data.actionUrl}

---
Notificación automática de Avoqado
Reseña ${data.reviewId}
Servicios Tecnologicos Avo S.A. de C.V.
    `

    // Recipients come from the venue's staff, so they carry the same demo/seed
    // and TPV-service-account placeholders the nightly jobs did.
    const recipients = filterDeliverableRecipients(data.recipients, 'sendBadReviewEmail')
    if (recipients.length === 0) {
      logger.warn('📧 No deliverable recipients for bad review email', { reviewId: data.reviewId })
      return false
    }

    if (await omitirPorDemo('correo de calificación baja', recipients)) return false

    logger.info(`📧 Sending bad review email to ${recipients.length} recipients`)

    // Send to all recipients
    const results = await Promise.allSettled(
      recipients.map(email =>
        resend.emails.send({
          from: FROM_EMAIL,
          to: email,
          subject: `Calificación baja (${data.rating}/5) en ${data.venueName}`,
          html,
          text,
        }),
      ),
    )

    const successCount = results.filter(r => r.status === 'fulfilled').length
    logger.info(`✅ Bad review emails sent: ${successCount}/${recipients.length}`)

    return successCount > 0
  } catch (error) {
    logger.error('Error sending bad review email:', error)
    return false
  }
}
