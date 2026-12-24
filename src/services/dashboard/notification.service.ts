import { NotificationType, NotificationChannel, NotificationPriority, AlertType, Prisma } from '@prisma/client'

import * as resendService from '../resend.service'
import * as pushService from '../mobile/push.mobile.service'
import * as whatsappService from '../whatsapp.service'
import socketManager from '../../communication/sockets'
import prisma from '../../utils/prismaClient'
import AppError from '../../errors/AppError'
import { canalesAlCrear } from '../notifications/avisosSinCobro'
import logger from '../../config/logger'
import { filterDeliverableRecipients } from '../../utils/undeliverableEmail'

/**
 * Template variables interface
 */
interface TemplateVariables {
  [key: string]: string | number | boolean
}

/**
 * Notification payload interface
 */
interface NotificationPayload {
  recipientId: string
  venueId?: string
  type: NotificationType
  title: string
  message: string
  actionUrl?: string
  actionLabel?: string
  entityType?: string
  entityId?: string
  metadata?: any
  priority?: NotificationPriority
  channels?: NotificationChannel[]
}

/**
 * Get notification preferences for a staff member.
 *
 * When no explicit `NotificationPreference` row exists, we return `null`
 * channels — the caller (`sendNotification`) treats that as "no override"
 * and falls back to the channels requested in the payload. Returning
 * a hard-coded `[IN_APP]` array here silently suppressed every EMAIL
 * notification (KYC_APPROVED, KYC_REJECTED, low-stock, etc.) because no
 * default preference row exists for these system notifications.
 */
export async function getNotificationPreferences(staffId: string, venueId: string, type: NotificationType) {
  const preference = await prisma.notificationPreference.findUnique({
    where: {
      staffId_venueId_type: {
        staffId,
        venueId,
        type,
      },
    },
  })

  // No explicit preference: enabled with no channel override → caller's
  // requested channels apply unchanged.
  if (!preference) {
    return {
      enabled: true,
      channels: null as NotificationChannel[] | null,
      priority: NotificationPriority.NORMAL,
      quietStart: null,
      quietEnd: null,
    }
  }

  return preference
}

/**
 * Check if notification should be sent based on quiet hours
 */
export function isWithinQuietHours(quietStart?: string | null, quietEnd?: string | null): boolean {
  if (!quietStart || !quietEnd) return false

  const now = new Date()
  const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

  // Handle quiet hours that span midnight
  if (quietStart > quietEnd) {
    return currentTime >= quietStart || currentTime < quietEnd
  }

  return currentTime >= quietStart && currentTime < quietEnd
}

/**
 * Get notification template
 */
async function getNotificationTemplate(type: NotificationType, language: string = 'es') {
  const template = await prisma.notificationTemplate.findUnique({
    where: {
      type_language: {
        type,
        language,
      },
    },
  })

  // Fallback to English if Spanish not found
  if (!template && language !== 'en') {
    return getNotificationTemplate(type, 'en')
  }

  return template
}

/**
 * Replace template variables in text
 */
function replaceTemplateVariables(text: string, variables: TemplateVariables): string {
  let result = text
  Object.entries(variables).forEach(([key, value]) => {
    const regex = new RegExp(`{{${key}}}`, 'g')
    result = result.replace(regex, String(value))
  })
  return result
}

/**
 * Lo que `sendNotification` hace DESPUÉS de guardar la fila: la entrega por cada canal (socket de la campana, correo, SMS, push,
 * WhatsApp). La usa también quien escribe la fila dentro de su propia transacción (los avisos de caja), ya después del commit.
 * `notification` lleva `recipient` (email, phone, firstName, lastName). Una falla de un canal queda en la fila y no lanza.
 */
export async function entregarNotificacion(
  notification: Prisma.NotificationGetPayload<{
    include: { recipient: { select: { id: true; email: true; phone: true; firstName: true; lastName: true } } }
  }>,
  channels: NotificationChannel[],
) {
  const results = {
    inApp: false,
    email: false,
    sms: false,
    push: false,
    whatsapp: false,
  }

  for (const channel of channels) {
    try {
      switch (channel) {
        case NotificationChannel.IN_APP: {
          // In-app notifications are stored in DB; emit Socket.IO so the
          // dashboard bell updates in realtime and the browser fires its
          // native notification (when permission has been granted).
          const broadcastingService = socketManager.getBroadcastingService()
          if (broadcastingService) {
            broadcastingService.broadcastNewNotification({
              notificationId: notification.id,
              recipientId: notification.recipientId,
              venueId: notification.venueId || '',
              userId: notification.recipientId,
              type: notification.type,
              title: notification.title,
              message: notification.message,
              priority: notification.priority as 'LOW' | 'NORMAL' | 'HIGH',
              isRead: notification.isRead,
              actionUrl: notification.actionUrl || undefined,
              actionLabel: notification.actionLabel || undefined,
              metadata: (notification.metadata as Record<string, any>) || undefined,
            })
          }
          results.inApp = true
          logger.info(`In-app notification created: ${notification.id}`)
          break
        }

        case NotificationChannel.EMAIL:
          // TODO: Integrate with email service (SendGrid, AWS SES, etc.)
          results.email = await sendEmailNotification(notification)
          break

        case NotificationChannel.SMS:
          // TODO: Integrate with SMS service (Twilio, etc.)
          results.sms = await sendSMSNotification(notification)
          break

        case NotificationChannel.PUSH:
          results.push = await sendPushNotification(notification)
          break

        case NotificationChannel.WHATSAPP:
          results.whatsapp = await sendWhatsAppNotification(notification)
          break

        default:
          logger.warn(`Unsupported notification channel: ${channel}`)
      }
    } catch (error) {
      logger.error(`Failed to send notification via ${channel}:`, error)
      // Update notification with error
      await prisma.notification.update({
        where: { id: notification.id },
        data: {
          failedAt: new Date(),
          errorMsg: error instanceof Error ? error.message : 'Unknown error',
        },
      })
    }
  }
  return results
}

/**
 * Send notification through multiple channels
 */
export async function sendNotification(payload: NotificationPayload): Promise<any> {
  try {
    // Get user preferences
    const preferences = await getNotificationPreferences(payload.recipientId, payload.venueId || '', payload.type)

    // Check if notifications are enabled for this type
    if (!preferences.enabled) {
      logger.info(`Notifications disabled for ${payload.recipientId} - type ${payload.type}`)
      return null
    }

    // Check quiet hours
    if (isWithinQuietHours(preferences.quietStart, preferences.quietEnd)) {
      logger.info(`Within quiet hours for ${payload.recipientId} - notification queued`)
      // In production, you'd queue this for later delivery
      // For now, we'll just skip it
      return null
    }

    // Determine channels to use:
    //   - Explicit user preference (non-null channels) overrides payload.
    //   - No explicit preference → respect the caller's requested channels.
    //   - Neither → fall back to IN_APP only.
    const channels: NotificationChannel[] =
      preferences.channels && preferences.channels.length > 0
        ? preferences.channels
        : payload.channels && payload.channels.length > 0
          ? payload.channels
          : [NotificationChannel.IN_APP]

    // Create notification record
    const notification = await prisma.notification.create({
      data: {
        recipientId: payload.recipientId,
        venueId: payload.venueId,
        type: payload.type,
        title: payload.title,
        message: payload.message,
        actionUrl: payload.actionUrl,
        actionLabel: payload.actionLabel,
        entityType: payload.entityType,
        entityId: payload.entityId,
        metadata: payload.metadata,
        priority: payload.priority || preferences.priority || NotificationPriority.NORMAL,
        channels,
        sentAt: new Date(),
      },
      include: {
        recipient: {
          select: {
            id: true,
            email: true,
            phone: true,
            firstName: true,
            lastName: true,
          },
        },
      },
    })

    const results = await entregarNotificacion(notification, channels)

    return { notification, results }
  } catch (error) {
    logger.error('Failed to send notification:', error)
    throw new AppError('Failed to send notification', 500)
  }
}

/** En la campana la liga es relativa al panel; en un correo, sin dominio, el botón no abre nada (hz:7ec64f51:D1). */
function ligaCompleta(actionUrl?: string | null): string | undefined {
  return actionUrl?.startsWith('/') ? `${process.env.FRONTEND_URL || 'https://dashboard.avoqado.io'}${actionUrl}` : actionUrl || undefined
}

/**
 * Send email notification via Resend
 */
async function sendEmailNotification(notification: any): Promise<boolean> {
  try {
    // Handle KYC submission notifications specially (send to admin team)
    if (notification.type === NotificationType.NEW_KYC_SUBMISSION) {
      const venueName = notification.metadata?.venueName || 'Unknown Venue'
      const venueId = notification.entityId || notification.metadata?.venueId || ''
      const actionUrl = notification.actionUrl || ''

      logger.info(`📧 Preparing KYC notification email for venue: ${venueName}`)

      // Get all SUPERADMINs (role is stored in StaffVenue, not Staff)
      const superadminAssignments = await prisma.staffVenue.findMany({
        where: {
          role: 'SUPERADMIN',
        },
        include: {
          staff: {
            select: { email: true },
          },
        },
      })

      // Collect all recipient emails
      const recipients: string[] = []

      // Always CC the onboarding alias so the team has a permanent record
      // even if the SUPERADMIN role assignments change.
      const onboardingAlias = process.env.ONBOARDING_NOTIFICATIONS_EMAIL || 'onboarding@avoqado.io'
      recipients.push(onboardingAlias)

      // Add all superadmin emails (extract unique emails from assignments)
      const superadminEmails = [...new Set(superadminAssignments.map(sv => sv.staff.email))]
      recipients.push(...superadminEmails)

      // El dueño NO va aquí (hz:7ec64f51:D1): éste es el correo interno («asignar procesador de pagos»). El suyo es
      // «Recibimos tus documentos», de `notifyVenueOwnerKycSubmitted`.
      // Sin repetidos, y sin las direcciones que se sabe que no existen (cuentas de demo).
      const uniqueRecipients = filterDeliverableRecipients([...new Set(recipients)], 'kycSubmissionNotification')

      if (uniqueRecipients.length === 0) {
        logger.warn('📧 No deliverable recipients for KYC submission notification', { venueId })
        return false
      }

      logger.info(`📧 Found ${uniqueRecipients.length} recipients for KYC notification:`)
      logger.info(`   - ${onboardingAlias} (onboarding alias)`)
      logger.info(`   - ${superadminEmails.length} SUPERADMIN(s)`)

      // Una PAX sólo cobra con Blumon y una NexGo sólo con AngelPay: quien aprueba elige el procesador de la que ya pagó.
      const pagados = await prisma.terminalOrder
        .findMany({
          where: { venueId, paymentStatus: 'PAID', fulfillmentStatus: 'AWAITING_SERIALS' },
          select: { items: { select: { productName: true, quantity: true } } },
        })
        .catch(() => []) // un dato de más no puede dejar al equipo sin su aviso

      return await resendService.sendKycSubmissionNotification({
        venueName,
        venueId,
        actionUrl,
        recipients: uniqueRecipients,
        terminalPagada: pagados.flatMap(p => p.items.map(i => `${i.productName} × ${i.quantity}`)).join(', ') || undefined,
      })
    }

    // Generic notification email (send to recipient)
    if (!notification.recipient?.email) {
      logger.warn(`No email address for recipient ${notification.recipientId}`)
      return false
    }

    logger.info(`📧 Sending notification email to ${notification.recipient.email}`)

    return await resendService.sendNotificationEmail(
      notification.recipient.email,
      notification.title,
      notification.title,
      notification.message,
      ligaCompleta(notification.actionUrl),
      notification.actionLabel,
    )
  } catch (error) {
    logger.error('Failed to send email via Resend:', error)
    return false
  }
}

/**
 * Send SMS notification (placeholder)
 */
async function sendSMSNotification(notification: any): Promise<boolean> {
  // TODO: Implement SMS sending logic
  // Integration options:
  // - Twilio
  // - AWS SNS
  // - MessageBird

  logger.info(`SMS notification would be sent to: ${notification.recipient.phone}`)
  logger.info(`Message: ${notification.message}`)

  // For now, just log and return true
  return true
}

/**
 * Send push notification via Firebase Cloud Messaging (FCM)
 */
async function sendPushNotification(notification: any): Promise<boolean> {
  try {
    const result = await pushService.sendPushToStaff(notification.recipientId, {
      title: notification.title,
      body: notification.message,
      data: {
        type: notification.type,
        notificationId: notification.id,
        entityType: notification.entityType || '',
        entityId: notification.entityId || '',
        actionUrl: notification.actionUrl || '',
      },
    })

    return result.success
  } catch (error) {
    logger.error(`❌ [Push] Error sending push notification:`, error)
    return false
  }
}

/**
 * Send WhatsApp notification using the generic order_status_update template
 */
async function sendWhatsAppNotification(notification: any): Promise<boolean> {
  try {
    if (!notification.recipient?.phone) {
      logger.warn(`No phone number for WhatsApp notification ${notification.recipientId}`)
      return false
    }

    const customerName = `${notification.recipient.firstName || ''} ${notification.recipient.lastName || ''}`.trim() || 'Cliente'
    const venueName = (notification.metadata as any)?.venueName || 'Tu negocio'

    await whatsappService.sendOrderStatusUpdateWhatsApp(notification.recipient.phone, {
      customerName,
      venueName,
      status: notification.message,
    })

    logger.info(`WhatsApp notification sent to ${notification.recipient.phone}`)
    return true
  } catch (error) {
    logger.error('Failed to send WhatsApp notification:', error)
    return false
  }
}

/**
 * Send notification using template
 */
export async function sendNotificationFromTemplate(
  recipientId: string,
  venueId: string,
  type: NotificationType,
  variables: TemplateVariables,
  options?: {
    actionUrl?: string
    actionLabel?: string
    entityType?: string
    entityId?: string
    metadata?: any
    priority?: NotificationPriority
    channels?: NotificationChannel[]
  },
): Promise<any> {
  // Get template
  const template = await getNotificationTemplate(type)

  if (!template) {
    throw new AppError(`Notification template not found for type: ${type}`, 404)
  }

  // Replace variables in template
  const title = replaceTemplateVariables(template.title, variables)
  const message = replaceTemplateVariables(template.message, variables)
  const actionLabel = template.actionLabel ? replaceTemplateVariables(template.actionLabel, variables) : options?.actionLabel

  // Send notification
  return sendNotification({
    recipientId,
    venueId,
    type,
    title,
    message,
    actionLabel,
    ...options,
  })
}

/**
 * Send low stock alert notification
 */
export async function sendLowStockAlertNotification(
  venueId: string,
  rawMaterialId: string,
  alertType: AlertType,
  currentStock: number,
  unit: string,
  threshold: number,
): Promise<void> {
  try {
    const rawMaterial = await prisma.rawMaterial.findUnique({
      where: { id: rawMaterialId },
      select: {
        id: true,
        name: true,
        sku: true,
        category: true,
      },
    })

    if (!rawMaterial) {
      logger.warn(`Raw material not found: ${rawMaterialId}`)
      return
    }

    // Get managers and admins for this venue
    const staffToNotify = await prisma.staffVenue.findMany({
      where: {
        venueId,
        active: true,
        role: {
          in: ['MANAGER', 'ADMIN', 'OWNER'],
        },
      },
      select: {
        staffId: true,
      },
    })

    // Determine notification type and message
    const notificationType = NotificationType.LOW_INVENTORY
    const isOutOfStock = alertType === 'OUT_OF_STOCK'

    const title = isOutOfStock ? `⚠️ Out of Stock Alert` : `📉 Low Stock Alert`

    const message = isOutOfStock
      ? `${rawMaterial.name} (${rawMaterial.sku}) is out of stock. Please reorder immediately.`
      : `${rawMaterial.name} (${rawMaterial.sku}) is running low. Current stock: ${currentStock} ${unit} (Threshold: ${threshold} ${unit})`

    // Get venue slug for proper URL construction
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { slug: true },
    })

    if (!venue) {
      logger.warn(`Venue not found: ${venueId}`)
      return
    }

    // Send notification to each relevant staff member
    for (const staff of staffToNotify) {
      await sendNotification({
        recipientId: staff.staffId,
        venueId,
        type: notificationType,
        title,
        message,
        actionUrl: `/inventory/raw-materials?highlight=${rawMaterialId}`,
        actionLabel: 'Gestionar Inventario',
        entityType: 'RawMaterial',
        entityId: rawMaterialId,
        metadata: {
          rawMaterialName: rawMaterial.name,
          sku: rawMaterial.sku,
          category: rawMaterial.category,
          currentStock,
          unit,
          threshold,
          alertType,
        },
        priority: isOutOfStock ? NotificationPriority.URGENT : NotificationPriority.HIGH,
        channels: [NotificationChannel.IN_APP, NotificationChannel.EMAIL],
      })
    }

    logger.info(`Low stock alert notifications sent for ${rawMaterial.name}`)
  } catch (error) {
    logger.error('Failed to send low stock alert notifications:', error)
    // Don't throw - notification failure shouldn't break the alert creation
  }
}

/**
 * Get unread notifications for a user
 */
export async function getUnreadNotifications(recipientId: string, venueId?: string) {
  const where: Prisma.NotificationWhereInput = {
    recipientId,
    isRead: false,
    ...(venueId && { venueId }),
  }

  return prisma.notification.findMany({
    where,
    orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }],
    take: 50,
  })
}

/**
 * Mark notification as read
 */
export async function markNotificationAsRead(notificationId: string, recipientId: string) {
  const notification = await prisma.notification.findFirst({
    where: {
      id: notificationId,
      recipientId,
    },
  })

  if (!notification) {
    throw new AppError('Notification not found', 404)
  }

  return prisma.notification.update({
    where: { id: notificationId },
    data: {
      isRead: true,
      readAt: new Date(),
    },
  })
}

/**
 * Mark all notifications as read for a user
 */
export async function markAllNotificationsAsRead(recipientId: string, venueId?: string) {
  const where: Prisma.NotificationWhereInput = {
    recipientId,
    isRead: false,
    ...(venueId && { venueId }),
  }

  return prisma.notification.updateMany({
    where,
    data: {
      isRead: true,
      readAt: new Date(),
    },
  })
}

/**
 * Get notification count
 */
export async function getUnreadNotificationCount(recipientId: string, venueId?: string): Promise<number> {
  const where: Prisma.NotificationWhereInput = {
    recipientId,
    isRead: false,
    ...(venueId && { venueId }),
  }

  return prisma.notification.count({ where })
}

/**
 * Delete notification
 */
export async function deleteNotification(notificationId: string, recipientId: string) {
  const notification = await prisma.notification.findFirst({
    where: {
      id: notificationId,
      recipientId,
    },
  })

  if (!notification) {
    throw new AppError('Notification not found', 404)
  }

  return prisma.notification.delete({
    where: { id: notificationId },
  })
}

/**
 * Create or update notification preference
 */
export async function updateNotificationPreference(
  staffId: string,
  venueId: string,
  type: NotificationType,
  data: {
    enabled?: boolean
    channels?: NotificationChannel[]
    priority?: NotificationPriority
    quietStart?: string
    quietEnd?: string
  },
) {
  return prisma.notificationPreference.upsert({
    where: {
      staffId_venueId_type: {
        staffId,
        venueId,
        type,
      },
    },
    create: {
      staffId,
      venueId,
      type,
      ...data,
      // Plan Básico: una fila de los avisos sin cobro nace con correo, salvo canales explícitos (`avisosSinCobro.ts`).
      ...(canalesAlCrear(type, data.channels) ? { channels: canalesAlCrear(type, data.channels)! } : {}),
    },
    update: data,
  })
}
