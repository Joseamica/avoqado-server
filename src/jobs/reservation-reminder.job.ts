import { CronJob } from 'cron'
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import prisma from '../utils/prismaClient'
import { NON_OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { getDefaultReminders } from '@/services/dashboard/reservationSettings.service'
import { sinColgarse } from '@/services/reservation/avisosDeClase'
import logger from '../config/logger'
import emailService from '../services/email.service'
import { sendReservationReminderWhatsApp } from '../services/whatsapp.service'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { scheduleJob } from '../observability/jobContext'

type ReminderChannel = 'EMAIL' | 'SMS' | 'WHATSAPP'

/**
 * Reservation reminder worker.
 *
 * Runs every 5 minutes and dispatches pre-reservation reminders via the channels
 * configured per venue. Reminders are scheduled relative to `reservation.startsAt`
 * and `settings.reminderMinBefore` (e.g. `[1440, 120]` = 24h before + 2h before).
 *
 * Idempotency is enforced by `ReservationReminderSent` — the unique constraint
 * `(reservationId, offsetMinutes, channel)` keeps one row per reminder, and its
 * `sentAt` says for which date it went out: if the booking was moved afterwards,
 * the reminder goes out again for the new date (hz:0adff0ce:D4).
 */
export class ReservationReminderJob {
  private job: CronJob | null = null
  private corriendo = false
  // Offset 20s off the minute mark — several other */5 jobs (marketing, auto no-show,
  // POS monitor, stale-pending alert) share this cadence; firing on the exact same
  // tick can exhaust the connection pool (P2024 incident 2026-07-03).
  // See .claude/rules/cron-jobs.md checklist item 4.
  private readonly CRON_PATTERN = '20 */5 * * * *'
  // Se manda desde 2 min antes de su momento hasta 12 después: cubre una vuelta perdida (un reinicio al publicar, la base caída).
  // No repite: `ReservationReminderSent` recuerda lo que ya salió.
  private readonly DUE_WINDOW_BEFORE_MIN = 12
  private readonly DUE_WINDOW_AFTER_MIN = 2
  // Moverla unos 10 min no repite el aviso (serían dos seguidos). Desde 15 sí, si a la hora nueva todavía le falta esa anticipación: el
  // aviso de cambio de hora es opcional («Sin notificación»), y sin repetirlo lo último que leyó la clienta sería la hora vieja.
  private readonly SAME_DATE_MARGIN_MIN = 10
  // Una vuelta sólo lee lo que ya toca (ventana de 14 min por anticipo), así que este tope es de envíos, no de la agenda.
  private readonly MAX_PER_TICK = 500

  constructor() {
    this.job = scheduleJob('reservation-reminder', this.CRON_PATTERN, this.run.bind(this), null, false, 'America/Mexico_City')
  }

  start(): void {
    this.job?.start()
    logger.info('📩 Reservation Reminder Job started - running every 5 minutes')
  }

  stop(): void {
    this.job?.stop()
    logger.info('📩 Reservation Reminder Job stopped')
  }

  async runNow(): Promise<void> {
    await this.run()
  }

  private async run(): Promise<void> {
    // Se manda antes de anotar: dos vueltas encimadas (una de más de 5 min) mandarían dos veces.
    if (this.corriendo) {
      logger.warn('📩 [RESERVATION REMINDERS] La vuelta anterior sigue; ésta se salta')
      return
    }
    this.corriendo = true
    try {
      const now = new Date()
      const minutesFromNow = (min: number) => new Date(now.getTime() + min * 60_000)

      // Los anticipos que usan los negocios (24 h, 2 h, 1 semana…). Antes se leían las próximas 25 h y los de 48 h y 1 semana, que el
      // panel sí deja elegir, no salían nunca (hz:0ce0cab8:D13).
      const configured = await retry(
        () => prisma.$queryRaw<{ minutes: number }[]>`
          SELECT DISTINCT unnest("reminderMinBefore") AS "minutes" FROM "ReservationSettings" WHERE "remindersEnabled"
        `,
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'reservation-reminder.offsets' },
      )
      // Quien nunca guardó Configuración ve los de fábrica prendidos: también le salen.
      const deFabrica = getDefaultReminders()
      const dueOffsets = [...new Set([...configured.map(c => c.minutes), ...deFabrica.minutesBefore])]

      // Entry read only. Retry on transient DB connection blips (P1001 during the cron
      // stampede); the email/WhatsApp dispatch below is NOT retried. See .claude/rules/cron-jobs.md
      const reservations = await retry(
        () =>
          prisma.reservation.findMany({
            where: {
              // La PENDIENTE no recibe nada hasta confirmarse, como en los demás avisos (founder, 7-dic): hz:ea4f509b:D2.
              status: 'CONFIRMED',
              // A la socia de un pase (TotalPass, Wellhub) le avisa su app, como en `avisosDeClase.ts`.
              aggregatorBooking: { is: null },
              startsAt: { gt: now },
              venue: {
                // Sin LIVE_DEMO: el cliente que un prospecto agende en el demo no recibe recordatorios (candado demo, capa 3).
                // Ni los suspendidos o cerrados: esa cita quizá ya no se atiende.
                status: { not: 'LIVE_DEMO', notIn: NON_OPERATIONAL_VENUE_STATUSES },
              },
              OR: dueOffsets.map(offset => ({
                startsAt: {
                  gte: minutesFromNow(offset - this.DUE_WINDOW_BEFORE_MIN),
                  lte: minutesFromNow(offset + this.DUE_WINDOW_AFTER_MIN),
                },
                OR: [
                  { venue: { reservationSettings: { is: { remindersEnabled: true, reminderMinBefore: { has: offset } } } } },
                  ...(deFabrica.minutesBefore.includes(offset) ? [{ venue: { reservationSettings: { is: null } } }] : []),
                ],
              })),
            },
            include: {
              customer: { select: { firstName: true, lastName: true, email: true, phone: true } },
              venue: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  timezone: true,
                  reservationSettings: {
                    select: { reminderChannels: true, reminderMinBefore: true },
                  },
                },
              },
            },
            orderBy: { startsAt: 'asc' },
            take: this.MAX_PER_TICK,
          }),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'reservation-reminder.findDue' },
      )

      if (reservations.length === this.MAX_PER_TICK) {
        logger.warn(
          `📩 [RESERVATION REMINDERS] ${this.MAX_PER_TICK} o más por mandar en una vuelta: las que pasen del tope pueden quedarse sin recordatorio`,
        )
      }

      let scanned = 0
      let sent = 0
      let skipped = 0

      for (const reservation of reservations) {
        const settings = reservation.venue.reservationSettings
        const offsets = settings ? settings.reminderMinBefore : deFabrica.minutesBefore
        // La MCP los guardaba en minúsculas («email») y no salía ninguno.
        const channels = (settings ? settings.reminderChannels : deFabrica.channels).map(c => c.toUpperCase()) as ReminderChannel[]
        if (offsets.length === 0 || channels.length === 0) continue

        const minutesUntilStart = (reservation.startsAt.getTime() - now.getTime()) / 60_000

        for (const offset of offsets) {
          // "Due now" = the offset target lies within the (offset - 5, offset + 2) window.
          const isDue = minutesUntilStart <= offset + this.DUE_WINDOW_AFTER_MIN && minutesUntilStart >= offset - this.DUE_WINDOW_BEFORE_MIN
          if (!isDue) continue

          for (const channel of channels) {
            scanned += 1
            const existing = await prisma.reservationReminderSent.findUnique({
              where: {
                reservationId_offsetMinutes_channel: {
                  reservationId: reservation.id,
                  offsetMinutes: offset,
                  channel,
                },
              },
              select: { sentAt: true },
            })
            // Una marca de antes de que abriera esta ventana es de la fecha que tenía la cita antes de moverse.
            const windowOpensAt = reservation.startsAt.getTime() - (offset + this.DUE_WINDOW_AFTER_MIN) * 60_000
            if (existing && existing.sentAt.getTime() >= windowOpensAt - this.SAME_DATE_MARGIN_MIN * 60_000) {
              skipped += 1
              continue
            }

            const result = await this.dispatch(channel, reservation, offset)

            // upsert — the row may already exist: from the date before the booking was moved, or from
            // another worker that created it between our findUnique and here.
            const outcome = { success: result.success, errorMessage: result.errorMessage ?? null }
            await prisma.reservationReminderSent.upsert({
              where: {
                reservationId_offsetMinutes_channel: {
                  reservationId: reservation.id,
                  offsetMinutes: offset,
                  channel,
                },
              },
              create: {
                reservationId: reservation.id,
                offsetMinutes: offset,
                channel,
                ...outcome,
              },
              update: { ...outcome, sentAt: new Date() },
            })

            if (result.success) sent += 1
          }
        }
      }

      logger.info(`📩 [RESERVATION REMINDERS] tick: scanned ${scanned}, sent ${sent}, skipped ${skipped} (already sent)`)
    } catch (error) {
      logger.error('❌ [RESERVATION REMINDERS] Job failed', error)
    } finally {
      this.corriendo = false
    }
  }

  /**
   * Dispatch a single reminder via the requested channel. Errors are caught and
   * recorded — they never bubble up so one bad reservation can't kill the tick.
   */
  private async dispatch(
    channel: ReminderChannel,
    reservation: {
      id: string
      confirmationCode: string
      cancelSecret: string | null
      guestName: string | null
      guestEmail: string | null
      guestPhone: string | null
      customer: { firstName: string | null; lastName: string | null; email: string | null; phone: string | null } | null
      startsAt: Date
      venue: { name: string; slug: string; timezone: string }
    },
    offsetMinutes: number,
  ): Promise<{ success: boolean; errorMessage?: string }> {
    // Primero la ficha (si cambió su número en «Mi cuenta», ése vale), como en los demás avisos; la cita hecha con un cliente de
    // la lista no lleva sus datos copiados.
    const { customer } = reservation
    const customerName = reservation.guestName || [customer?.firstName, customer?.lastName].filter(Boolean).join(' ') || 'Cliente'
    const phone = customer?.phone || reservation.guestPhone
    const email = customer?.email || reservation.guestEmail
    const venueName = reservation.venue.name
    const tz = reservation.venue.timezone || 'America/Mexico_City'
    // Short format for WhatsApp (limited characters), long format for email
    // body (renders nicely in the highlight card).
    const date = formatInTimeZone(reservation.startsAt, tz, 'dd/MM/yyyy')
    const time = formatInTimeZone(reservation.startsAt, tz, 'HH:mm')
    const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
    const dateLong = dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1)

    try {
      switch (channel) {
        case 'WHATSAPP': {
          if (!phone) {
            return { success: false, errorMessage: 'No phone on reservation or customer' }
          }
          const envio = sendReservationReminderWhatsApp(phone, {
            customerName,
            venueName,
            date,
            time,
            // Feeds the optional "Gestionar mi cita" WhatsApp button so the
            // customer can self-cancel from the reminder, not just the email.
            venueSlug: reservation.venue.slug,
            cancelSecret: reservation.cancelSecret,
          })
          const ok = await sinColgarse(envio, `[RESERVATION REMINDERS] El WhatsApp de ${reservation.confirmationCode}`)
          return ok === true ? { success: true } : { success: false, errorMessage: ok || 'WhatsApp send returned false' }
        }
        case 'EMAIL': {
          if (!email) {
            return { success: false, errorMessage: 'No email on reservation or customer' }
          }
          const envio = emailService.sendReservationReminderEmail(email, {
            customerName,
            venueName,
            venueSlug: reservation.venue.slug,
            confirmationCode: reservation.confirmationCode,
            cancelSecret: reservation.cancelSecret,
            dateLong,
            time,
            offsetMinutes,
          })
          const ok = await sinColgarse(envio, `[RESERVATION REMINDERS] El correo de ${reservation.confirmationCode}`)
          return ok === true ? { success: true } : { success: false, errorMessage: ok || 'Email send returned false' }
        }
        case 'SMS': {
          // No SMS service exists in the project yet. Don't fail the whole tick —
          // record the skip in the ledger so we don't spam this every 5 minutes.
          logger.warn(`📩 [RESERVATION REMINDERS] SMS channel requested but no SMS service available (reservation=${reservation.id})`)
          return { success: false, errorMessage: 'SMS service not available' }
        }
        default:
          return { success: false, errorMessage: `Unknown channel: ${channel}` }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      logger.error(`❌ [RESERVATION REMINDERS] dispatch failed reservation=${reservation.id} channel=${channel}`, err)
      return { success: false, errorMessage: message }
    }
  }
}

export const reservationReminderJob = new ReservationReminderJob()
