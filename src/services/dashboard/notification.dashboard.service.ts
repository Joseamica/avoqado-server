import { Notification, NotificationChannel, NotificationPreference, NotificationPriority, NotificationType, Prisma } from '@prisma/client'
import socketManager from '../../communication/sockets'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { cambiosPorGuardar, canalesAlCrear, MENSAJE_TIPO_RESERVADO, TIPOS_RESERVADOS } from '../notifications/avisosSinCobro'
import { leerPreferenciaDelResumen } from '../notifications/resumenDiario'
import prisma from '../../utils/prismaClient'
import logger from '@/config/logger'
import { telefonoTapado } from '@/observability/contactosTapados'
import * as pushService from '../mobile/push.mobile.service'
import emailService from '../email.service'
import * as whatsappService from '../whatsapp.service'
import { escapeHtml } from '../../controllers/public/publicHtml'

// ===== TYPES =====

export interface CreateNotificationDto {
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

export interface NotificationWithRelations extends Notification {
  recipient: {
    id: string
    firstName: string
    lastName: string
    email: string
  }
  venue?: {
    id: string
    name: string
    slug: string
  } | null
}

export interface NotificationFilters {
  isRead?: boolean
  type?: NotificationType
  priority?: NotificationPriority
  venueId?: string
  entityType?: string
  startDate?: Date
  endDate?: Date
}

export interface PaginationOptions {
  page?: number
  limit?: number
  sortBy?: 'createdAt' | 'updatedAt' | 'priority'
  sortOrder?: 'asc' | 'desc'
}

// ===== NOTIFICATION CRUD =====

/**
 * Create a new notification
 */
export async function createNotification(data: CreateNotificationDto): Promise<Notification> {
  // Plan Básico: su fila sólo guarda lo que la persona eligió; mandar un aviso crearía sola una fila [IN_APP] que la cambia.
  if (TIPOS_RESERVADOS.includes(data.type)) throw new BadRequestError(MENSAJE_TIPO_RESERVADO)
  // Check if recipient exists
  const recipient = await prisma.staff.findUnique({
    where: { id: data.recipientId },
  })

  if (!recipient) {
    throw new NotFoundError(`Staff member with ID ${data.recipientId} not found`)
  }

  // Check venue if provided
  if (data.venueId) {
    const venue = await prisma.venue.findUnique({
      where: { id: data.venueId },
    })

    if (!venue) {
      throw new NotFoundError(`Venue with ID ${data.venueId} not found`)
    }
  }

  // Get user preferences for this notification type
  const preferences = await getUserNotificationPreferences(data.recipientId, data.venueId, data.type)

  // Skip if user has disabled this type
  if (!preferences.enabled) {
    logger.info(`Notification ${data.type} skipped for user ${data.recipientId} - disabled in preferences`)
    throw new Error('Notification disabled in preferences')
  }

  // Check quiet hours
  if (isInQuietHours(preferences.quietStart || undefined, preferences.quietEnd || undefined)) {
    logger.info(`Notification ${data.type} skipped for user ${data.recipientId} - quiet hours`)
    throw new Error('Notification skipped due to quiet hours')
  }

  const channels = data.channels || preferences.channels || [NotificationChannel.IN_APP]

  const notification = await prisma.notification.create({
    data: {
      recipientId: data.recipientId,
      venueId: data.venueId,
      type: data.type,
      title: data.title,
      message: data.message,
      actionUrl: data.actionUrl,
      actionLabel: data.actionLabel,
      entityType: data.entityType,
      entityId: data.entityId,
      metadata: data.metadata,
      priority: data.priority || preferences.priority || NotificationPriority.NORMAL,
      channels,
      sentAt: new Date(),
    },
  })

  // Broadcast via Socket.IO (real-time in-app)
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

  // Dispatch to other channels (non-blocking)
  dispatchToChannels(notification, channels, recipient).catch(err => {
    logger.error(`Failed to dispatch notification ${notification.id} to channels`, { error: err })
  })

  return notification
}

/**
 * Dispatch notification to email and push channels (non-blocking)
 */
async function dispatchToChannels(
  notification: Notification,
  channels: NotificationChannel[],
  recipient: { id: string; email: string; phone?: string | null; firstName: string; lastName: string },
) {
  for (const channel of channels) {
    try {
      switch (channel) {
        case NotificationChannel.IN_APP:
          // Already handled by DB insert + Socket.IO broadcast
          break

        case NotificationChannel.EMAIL:
          if (recipient.email) {
            await emailService.sendEmail({
              to: recipient.email,
              subject: notification.title,
              html: `<p>${escapeHtml(notification.message)}</p>`,
              text: notification.message,
            })
            logger.info(`Email sent for notification ${notification.id} to ${recipient.email}`)
          }
          break

        case NotificationChannel.PUSH:
          const result = await pushService.sendPushToStaff(recipient.id, {
            title: notification.title,
            body: notification.message,
            data: {
              type: notification.type,
              notificationId: notification.id,
              actionUrl: notification.actionUrl || '',
            },
          })
          if (result.success) {
            logger.info(`Push sent for notification ${notification.id}`)
          }
          break

        case NotificationChannel.WHATSAPP:
          if (recipient.phone) {
            await whatsappService.sendOrderStatusUpdateWhatsApp(recipient.phone, {
              customerName: `${recipient.firstName} ${recipient.lastName}`.trim(),
              venueName: (notification.metadata as any)?.venueName || 'Tu negocio',
              status: notification.message,
            })
            logger.info(`WhatsApp sent for notification ${notification.id} to ${telefonoTapado(recipient.phone)}`)
          } else {
            logger.warn(`No phone number for WhatsApp notification ${notification.id}`)
          }
          break
      }
    } catch (error) {
      logger.error(`Failed to dispatch notification ${notification.id} via ${channel}`, { error })
    }
  }
}

/**
 * Campana por negocio: con negocio, sus avisos, los avisos personales sin negocio (`venueId` nulo: KYC, avisos de
 * superadmin; son de la persona, como los anuncios — D7, founder 5-nov) y los anuncios de plataforma (Avoqado). La
 * excepción de anuncios exige la PROCEDENCIA (`entityType`), no sólo el tipo: el POST genérico deja crear `ANNOUNCEMENT`
 * de un negocio y no debe colarse en otro. Esa procedencia está reservada: sólo el reparto de anuncios la escribe. Sin
 * negocio, sin filtro (como hoy). Todo va además acotado a `recipientId`.
 */
export function filtroDeNegocio(venueId?: string): Prisma.NotificationWhereInput {
  return venueId
    ? { AND: [{ OR: [{ venueId }, { venueId: null }, { type: NotificationType.ANNOUNCEMENT, entityType: 'PlatformAnnouncement' }] }] }
    : {}
}

/**
 * Get notifications for a user
 */
export async function getUserNotifications(
  userId: string,
  venueId?: string,
  filters: NotificationFilters = {},
  pagination: PaginationOptions = {},
): Promise<{
  notifications: NotificationWithRelations[]
  total: number
  unreadCount: number
}> {
  const { page = 1, limit = 20, sortBy = 'createdAt', sortOrder = 'desc' } = pagination

  const where: Prisma.NotificationWhereInput = {
    recipientId: userId,
    ...filtroDeNegocio(venueId),
    ...(filters.isRead !== undefined && { isRead: filters.isRead }),
    ...(filters.type && { type: filters.type }),
    ...(filters.priority && { priority: filters.priority }),
    ...(filters.entityType && { entityType: filters.entityType }),
    ...(filters.startDate &&
      filters.endDate && {
        createdAt: {
          gte: filters.startDate,
          lte: filters.endDate,
        },
      }),
  }

  const [notifications, total, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where,
      include: {
        recipient: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
      // `id` is the TIEBREAK and must stay LAST, after whatever field the caller sorted by:
      // `sortBy` is caller-supplied and none of its options is unique, so paging on it alone can
      // drop notifications between pages. (Asana 1217127206664238)
      orderBy: [{ [sortBy]: sortOrder }, { id: sortOrder }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.notification.count({ where }),
    prisma.notification.count({
      where: {
        ...where,
        isRead: false,
      },
    }),
  ])

  return {
    notifications,
    total,
    unreadCount,
  }
}

/**
 * Mark notification as read
 */
export async function markNotificationAsRead(notificationId: string, userId: string): Promise<Notification> {
  const notification = await prisma.notification.findFirst({
    where: {
      id: notificationId,
      recipientId: userId,
    },
  })

  if (!notification) {
    throw new NotFoundError(`Notification with ID ${notificationId} not found`)
  }

  if (notification.isRead) {
    return notification
  }

  const updatedNotification = await prisma.notification.update({
    where: { id: notificationId },
    data: {
      isRead: true,
      readAt: new Date(),
    },
  })

  // Broadcast the notification read event via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastNotificationRead(notificationId, userId, notification.venueId || '')
  }

  return updatedNotification
}

/**
 * Mark all notifications as read for a user
 */
export async function markAllNotificationsAsRead(userId: string, venueId?: string): Promise<{ count: number }> {
  const where = {
    recipientId: userId,
    isRead: false,
    ...filtroDeNegocio(venueId),
  }

  const result = await prisma.notification.updateMany({
    where,
    data: {
      isRead: true,
      readAt: new Date(),
    },
  })

  return { count: result.count }
}

/**
 * Delete notification
 */
/**
 * Borra TODAS las notificaciones de una persona.
 *
 * 🔴 Existe porque "Seleccionar todo" sólo marcaba las 20 que estaban cargadas en
 * pantalla: se borraban 20, la lista se rellenaba con las siguientes y parecía que nada
 * pasaba. El nombre mentía. Lo reportó el founder el 2026-08-27 con 27 notificaciones:
 * borró 20 y le quedaron 7.
 *
 * Acotado al `recipientId` de quien pide: nadie puede vaciar el buzón de otro.
 */
export async function deleteAllNotifications(userId: string, venueId?: string): Promise<{ deleted: number }> {
  const { count } = await prisma.notification.deleteMany({ where: { recipientId: userId, ...filtroDeNegocio(venueId) } })
  logger.info('Buzón vaciado', { userId, venueId, deleted: count })
  return { deleted: count }
}

export async function deleteNotification(notificationId: string, userId: string): Promise<void> {
  const notification = await prisma.notification.findFirst({
    where: {
      id: notificationId,
      recipientId: userId,
    },
  })

  if (!notification) {
    throw new NotFoundError(`Notification with ID ${notificationId} not found`)
  }

  const wasUnread = !notification.isRead

  await prisma.notification.delete({
    where: { id: notificationId },
  })

  // Broadcast the notification deletion event via Socket.IO
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastNotificationDeleted(notificationId, userId, notification.venueId || '', wasUnread)
  }
}

// ===== NOTIFICATION PREFERENCES =====

/**
 * Get user notification preferences
 */
export async function getUserNotificationPreferences(
  staffId: string,
  venueId?: string | null,
  type?: NotificationType,
): Promise<NotificationPreference> {
  const where = {
    staffId,
    venueId,
    ...(type && { type }),
  }

  let preference = await prisma.notificationPreference.findFirst({
    where,
  })

  // If no preference exists, create default one
  if (!preference && type) {
    preference = await prisma.notificationPreference.create({
      data: {
        staffId,
        venueId,
        type,
        enabled: true,
        channels: canalesAlCrear(type) ?? [NotificationChannel.IN_APP],
        priority: NotificationPriority.NORMAL,
      },
    })
  }

  return (
    preference ||
    ({
      enabled: true,
      channels: [NotificationChannel.IN_APP],
      priority: NotificationPriority.NORMAL,
      quietStart: null,
      quietEnd: null,
    } as any)
  )
}

/**
 * Una fila nueva del resumen diario que no dice `enabled` guarda lo que ya valía: el esquema la prendería, y a quien se dio de baja le
 * volvería a llegar.
 */
async function comoEstabaElResumen(staffId: string, venueId: string | null, cambios: NotificationPreferenceUpdate[]) {
  if (!venueId || !cambios.some(c => c.type === NotificationType.DAILY_SALES_SUMMARY && c.enabled === undefined)) return {}
  return { enabled: (await leerPreferenciaDelResumen(staffId, venueId)).enabled }
}

/**
 * Update notification preferences
 */
export async function updateNotificationPreferences(
  staffId: string,
  venueId: string | null,
  type: NotificationType,
  cambios: {
    enabled?: boolean
    channels?: NotificationChannel[]
    priority?: NotificationPriority
    quietStart?: string
    quietEnd?: string
  },
): Promise<NotificationPreference> {
  const updates = cambiosPorGuardar(type, cambios)
  const existing = await prisma.notificationPreference.findFirst({
    where: {
      staffId,
      venueId,
      type,
    },
  })

  if (existing) {
    return await prisma.notificationPreference.update({
      where: { id: existing.id },
      data: updates,
    })
  } else {
    const channels = canalesAlCrear(type, updates.channels)
    return await prisma.notificationPreference.create({
      data: {
        staffId,
        venueId,
        type,
        ...(await comoEstabaElResumen(staffId, venueId, [{ ...updates, type }])),
        ...updates,
        ...(channels ? { channels } : {}),
      },
    })
  }
}

export interface NotificationPreferenceUpdate {
  type: NotificationType
  enabled?: boolean
  channels?: NotificationChannel[]
  priority?: NotificationPriority
  quietStart?: string
  quietEnd?: string
}

/**
 * Atomically update MANY notification preferences for a user in a single
 * transaction (all-or-nothing).
 *
 * The dashboard "master channel" toggle (turn Email/Web on or off for every
 * notification type at once) used to fire one independent PUT per type via
 * Promise.all. Any single transient failure left that type without a persisted
 * row, so its channel was re-derived from the hardcoded default (which for ~10
 * types includes EMAIL) and the master toggle bounced back ON with a lower
 * count — the "had to disable it 3 times" bug. Applying every change in ONE
 * transaction removes the partial-failure window: either all rows persist or
 * none do, and the derived toggle flips in a single step.
 */
export async function updateManyNotificationPreferences(
  staffId: string,
  venueId: string | null,
  updates: NotificationPreferenceUpdate[],
): Promise<NotificationPreference[]> {
  if (updates.length === 0) return []
  // Antes de la transacción: lee con otra conexión.
  const delResumen = await comoEstabaElResumen(staffId, venueId, updates)

  return await prisma.$transaction(
    async tx => {
      const results: NotificationPreference[] = []
      for (const { type, ...cambios } of updates) {
        const data = cambiosPorGuardar(type, cambios)
        const existing = await tx.notificationPreference.findFirst({
          where: { staffId, venueId, type },
        })

        if (existing) {
          results.push(
            await tx.notificationPreference.update({
              where: { id: existing.id },
              data,
            }),
          )
        } else {
          const nacen = canalesAlCrear(type, data.channels)
          results.push(
            await tx.notificationPreference.create({
              data: {
                staffId,
                venueId,
                type,
                ...(type === NotificationType.DAILY_SALES_SUMMARY ? delResumen : {}),
                ...data,
                ...(nacen ? { channels: nacen } : {}),
              },
            }),
          )
        }
      }
      return results
    },
    // The loop does up to ~2 round-trips per type (schema caps the batch at 100).
    // Give it a generous ceiling so a slow DB can't trip Prisma's default 5s
    // interactive-transaction timeout — a rollback here would persist NOTHING and
    // re-create the exact "toggle bounces back" symptom this fix removes.
    { timeout: 20000, maxWait: 10000 },
  )
}

/** Una preferencia que todavía no se guarda no trae `id` ni fechas. */
export type PreferenciaParaElPanel = Omit<NotificationPreference, 'id' | 'createdAt' | 'updatedAt'> & Partial<NotificationPreference>

/**
 * Get all preferences for a user. Con sucursal, el resumen diario sale siempre y dice lo que la persona eligió para ella
 * (`resumenDiario.ts`), aunque no tenga fila propia. No promete que mañana llegue: falta que la sucursal venda. Leer no guarda nada.
 */
export async function getAllUserPreferences(staffId: string, venueId?: string): Promise<PreferenciaParaElPanel[]> {
  const guardadas = await prisma.notificationPreference.findMany({
    where: {
      staffId,
      ...(venueId && { venueId }),
    },
    orderBy: {
      type: 'asc',
    },
  })
  if (!venueId) return guardadas

  const type = NotificationType.DAILY_SALES_SUMMARY
  const resumen = await leerPreferenciaDelResumen(staffId, venueId)
  if (guardadas.some(p => p.type === type)) return guardadas.map(p => (p.type === type ? { ...p, ...resumen } : p))
  return [...guardadas, { staffId, venueId, type, ...resumen, priority: NotificationPriority.NORMAL, quietStart: null, quietEnd: null }]
}

// ===== NOTIFICATION TEMPLATES =====

/**
 * Create notification from template
 */
export async function createNotificationFromTemplate(
  type: NotificationType,
  recipientId: string,
  variables: Record<string, any> = {},
  options: Partial<CreateNotificationDto> = {},
): Promise<Notification> {
  const template = await prisma.notificationTemplate.findFirst({
    where: {
      type,
      active: true,
      language: 'es', // Default language
    },
  })

  if (!template) {
    throw new NotFoundError(`No active template found for notification type ${type}`)
  }

  // Replace variables in template
  const title = replaceTemplateVariables(template.title, variables)
  const message = replaceTemplateVariables(template.message, variables)
  const actionLabel = template.actionLabel ? replaceTemplateVariables(template.actionLabel, variables) : undefined

  return await createNotification({
    recipientId,
    type,
    title,
    message,
    actionLabel,
    ...options,
  })
}

// ===== BULK NOTIFICATIONS =====

/**
 * Send notification to multiple users
 */
export async function sendBulkNotification(
  recipientIds: string[],
  notificationData: Omit<CreateNotificationDto, 'recipientId'>,
): Promise<Notification[]> {
  const notifications = await Promise.all(
    recipientIds.map(recipientId =>
      createNotification({
        ...notificationData,
        recipientId,
      }),
    ),
  )

  return notifications.filter(Boolean) // Remove null results (disabled notifications)
}

/**
 * Send notification to all staff in a venue
 */
export async function sendVenueNotification(
  venueId: string,
  notificationData: Omit<CreateNotificationDto, 'recipientId' | 'venueId'>,
  roleFilter?: string[],
): Promise<Notification[]> {
  const venueStaff = await prisma.staffVenue.findMany({
    where: {
      venueId,
      active: true,
      ...(roleFilter &&
        roleFilter.length > 0 && {
          role: {
            in: roleFilter as any[],
          },
        }),
    },
    include: {
      staff: {
        select: {
          id: true,
        },
      },
    },
  })

  const recipientIds = venueStaff.map(sv => sv.staff.id)

  return await sendBulkNotification(recipientIds, {
    ...notificationData,
    venueId,
  })
}

// ===== UTILITY FUNCTIONS =====

/**
 * Check if current time is in quiet hours
 */
export function isInQuietHours(quietStart?: string, quietEnd?: string): boolean {
  if (!quietStart || !quietEnd) return false

  const now = new Date()
  const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`

  const start = quietStart
  const end = quietEnd

  // Handle overnight quiet hours (e.g., 22:00 to 08:00)
  if (start > end) {
    return currentTime >= start || currentTime <= end
  }

  // Handle same-day quiet hours (e.g., 13:00 to 14:00)
  return currentTime >= start && currentTime <= end
}

/**
 * Replace template variables with actual values
 */
function replaceTemplateVariables(template: string, variables: Record<string, any>): string {
  let result = template

  Object.entries(variables).forEach(([key, value]) => {
    const regex = new RegExp(`{{${key}}}`, 'g')
    result = result.replace(regex, String(value))
  })

  return result
}

// ===== CLEANUP =====

/**
 * Delete old notifications
 */
export async function cleanupOldNotifications(olderThanDays: number = 30): Promise<number> {
  const cutoffDate = new Date()
  cutoffDate.setDate(cutoffDate.getDate() - olderThanDays)

  const result = await prisma.notification.deleteMany({
    where: {
      createdAt: {
        lt: cutoffDate,
      },
      isRead: true,
    },
  })

  return result.count
}
