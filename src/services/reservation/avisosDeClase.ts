/**
 * hz:6ecaa6e1:D2 — avisos a la clienta cuando el ESTUDIO mueve o cancela su clase.
 *
 * Se llaman DESPUÉS de guardar (el cambio ya está hecho) y sin esperarlos: un correo o un WhatsApp que falla no deshace ni
 * demora el guardado de RECEPCIÓN, y uno que falla no detiene a los demás. Releen cada reserva antes de avisar: si mientras
 * tanto se canceló o la clase se volvió a mover, ese aviso ya no es el vigente y no sale.
 */
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import emailService from '../email.service'
import { sendReservationRescheduleWhatsApp } from '../whatsapp.service'

const SELECT_DEL_AVISO = {
  id: true,
  status: true,
  startsAt: true,
  confirmationCode: true,
  cancelSecret: true,
  guestName: true,
  guestEmail: true,
  guestPhone: true,
  customer: { select: { email: true, phone: true } },
  product: { select: { name: true } },
} as const

async function leer(venueId: string, reservationIds: string[]) {
  const [venue, reservas] = await Promise.all([
    prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, timezone: true } }),
    // Tope = las reservas de UNA clase (su cupo), que llegan como lista.
    prisma.reservation.findMany({ where: { venueId, id: { in: reservationIds } }, select: SELECT_DEL_AVISO, take: reservationIds.length }),
  ])
  return { venue, reservas }
}

const ligaDeLaReserva = (slug: string, cancelSecret: string) =>
  `${process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'}/${slug}?manage=${encodeURIComponent(cancelSecret)}`

/** El estudio movió la clase de `antes` a `nueva`: aviso de cambio a cada reserva confirmada que se movió con ella. */
export async function avisarClaseMovida(args: { venueId: string; reservationIds: string[]; antes: Date; nueva: Date }): Promise<void> {
  const { venueId, reservationIds, antes, nueva } = args
  if (reservationIds.length === 0) return
  try {
    const { venue, reservas } = await leer(venueId, reservationIds)
    if (!venue) return
    const tz = venue.timezone || 'America/Mexico_City'
    const largo = (d: Date) => formatInTimeZone(d, tz, "EEEE d 'de' MMMM 'de' yyyy, HH:mm", { locale: esLocale })
    const corto = (d: Date) => formatInTimeZone(d, tz, "EEE d 'de' MMM, HH:mm", { locale: esLocale })
    const fecha = formatInTimeZone(nueva, tz, "EEEE d 'de' MMMM", { locale: esLocale })
    for (const r of reservas) {
      // La PENDIENTE no recibe nada, como al reservar: le llega la hora nueva al confirmarla. La que ya tiene otra hora la dejó
      // atrás otro movimiento: el aviso vigente es el de ese.
      if (r.status !== 'CONFIRMED' || r.startsAt.getTime() !== nueva.getTime()) continue
      const email = r.guestEmail || r.customer?.email
      const phone = r.guestPhone || r.customer?.phone
      const clase = r.product?.name ?? 'Clase'
      const manageUrl = ligaDeLaReserva(venue.slug, r.cancelSecret)
      const customerName = r.guestName ?? 'Cliente'
      if (email) {
        try {
          await emailService.sendReservationRescheduledEmail(email, {
            customerName,
            venueName: venue.name,
            serviceName: clase,
            oldDateTime: largo(antes),
            newDateTime: largo(nueva),
            confirmationCode: r.confirmationCode,
            manageUrl,
            customMessage: `${venue.name} cambió la hora de tu clase. Si ya no puedes asistir, cancela o cambia tu reservación desde tu liga.`,
          })
        } catch (err) {
          logger.warn(`[CLASE MOVIDA] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
        }
      }
      if (phone) {
        try {
          // Plantilla aprobada `reservation_reschedule` ({{5}} texto libre), la misma del cambio de clase.
          await sendReservationRescheduleWhatsApp(phone, {
            customerName,
            venueName: venue.name,
            date: fecha.charAt(0).toUpperCase() + fecha.slice(1),
            time: formatInTimeZone(nueva, tz, 'HH:mm'),
            message: `Antes: ${clase} ${corto(antes)}. Si ya no puedes, cancela o cambia aquí: ${manageUrl}`,
          })
        } catch (err) {
          logger.warn(`[CLASE MOVIDA] Falló el WhatsApp de ${r.confirmationCode}: ${(err as Error).message}`)
        }
      }
    }
  } catch (err) {
    logger.error(`❌ [CLASE MOVIDA] No se pudieron mandar los avisos (venue ${venueId})`, err)
  }
}

/** El estudio canceló la clase: correo «canceló tu reservación» a cada reserva que se canceló por eso (sin plantilla de WhatsApp). */
export async function avisarClaseCancelada(args: { venueId: string; reservationIds: string[] }): Promise<void> {
  const { venueId, reservationIds } = args
  if (reservationIds.length === 0) return
  try {
    const { venue, reservas } = await leer(venueId, reservationIds)
    if (!venue) return
    const tz = venue.timezone || 'America/Mexico_City'
    for (const r of reservas) {
      if (r.status !== 'CANCELLED') continue
      const email = r.guestEmail || r.customer?.email
      if (!email) continue
      const dia = formatInTimeZone(r.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
      try {
        await emailService.sendReservationCancelledEmail(email, {
          customerName: r.guestName ?? 'Cliente',
          venueName: venue.name,
          venueSlug: venue.slug,
          confirmationCode: r.confirmationCode,
          dateLong: dia.charAt(0).toUpperCase() + dia.slice(1),
          time: formatInTimeZone(r.startsAt, tz, 'HH:mm'),
          reason: `${venue.name} canceló la clase. Si la reservaste con un paquete, ya te devolvimos tu clase.`,
          cancelledBy: 'STAFF',
        })
      } catch (err) {
        logger.warn(`[CLASE CANCELADA] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
  } catch (err) {
    logger.error(`❌ [CLASE CANCELADA] No se pudieron mandar los avisos (venue ${venueId})`, err)
  }
}
