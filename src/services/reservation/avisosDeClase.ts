/**
 * hz:6ecaa6e1:D2 — avisos a la clienta cuando el ESTUDIO mueve o cancela su clase.
 *
 * Se llaman DESPUÉS de guardar (el cambio ya está hecho) y sin esperarlos: un correo o un WhatsApp que falla no deshace ni
 * demora el guardado de RECEPCIÓN, y uno que falla no detiene a los demás. Releen la reserva justo antes de CADA envío: si mientras
 * tanto se canceló o la clase se volvió a mover (otra marca), ese aviso ya no es el vigente y no sale (Codex r1 #2).
 * Son de mejor esfuerzo, como el resto de los avisos de reservas: no hay reintento si el proceso muere a medio envío (Codex r1 #1,
 * muy raro); la clienta conserva su liga con la hora vigente.
 * La socia de un pase (TotalPass, Wellhub) no los recibe: el cambio se lo comunica su app (Codex r1 #3).
 */
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import emailService from '../email.service'
import { sendReservationRescheduleWhatsApp } from '../whatsapp.service'
import { getReservationSettings } from '../dashboard/reservationSettings.service'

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
  aggregatorBooking: { select: { id: true } },
} as const

async function leer(venueId: string, reservationIds: string[]) {
  const [venue, reservas] = await Promise.all([
    prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, timezone: true } }),
    // Tope = las reservas de UNA clase (su cupo), que llegan como lista.
    prisma.reservation.findMany({ where: { venueId, id: { in: reservationIds } }, select: SELECT_DEL_AVISO, take: reservationIds.length }),
  ])
  return { venue, reservas: reservas.filter(r => !r.aggregatorBooking) }
}

/**
 * ¿Este aviso de clase movida sigue siendo el vigente? Se pregunta justo antes de cada envío. Si no se puede leer, ese envío se
 * salta y el ciclo sigue con las demás (Codex r2 #4): nunca corta los avisos de toda la clase.
 */
async function sigueVigente(venueId: string, id: string, marca: Date): Promise<boolean> {
  try {
    const r = await prisma.reservation.findFirst({ where: { id, venueId }, select: { status: true, classTimeChangedAt: true } })
    return r?.status === 'CONFIRMED' && r.classTimeChangedAt?.getTime() === marca.getTime()
  } catch (err) {
    logger.warn(`[CLASE MOVIDA] No se pudo releer la reserva ${id}; se salta su aviso: ${(err as Error).message}`)
    return false
  }
}

/** Qué le decimos que puede hacer: sólo lo que el negocio deja hacer en línea (Codex r1 #7). */
function queSePuedeHacer(c: { allowCustomerCancel: boolean; allowCustomerReschedule: boolean }, venueName: string) {
  if (c.allowCustomerCancel && c.allowCustomerReschedule)
    return { correo: 'cancela o cambia tu reservación desde tu liga', whats: 'cancela o cambia aquí' }
  if (c.allowCustomerCancel) return { correo: 'cancela tu reservación desde tu liga', whats: 'cancela aquí' }
  if (c.allowCustomerReschedule) return { correo: 'cambia tu reservación desde tu liga', whats: 'cambia aquí' }
  return { correo: `comunícate con ${venueName}`, whats: `comunícate con ${venueName}. Tu reservación` }
}

const ligaDeLaReserva = (slug: string, cancelSecret: string) =>
  `${process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'}/${slug}?manage=${encodeURIComponent(cancelSecret)}`

/**
 * El estudio movió la clase de `antes` a `nueva` (la edición que puso `marca` en sus reservas): aviso de cambio a cada reserva
 * confirmada que se movió con ella.
 */
export async function avisarClaseMovida(args: {
  venueId: string
  reservationIds: string[]
  antes: Date
  nueva: Date
  marca: Date
}): Promise<void> {
  const { venueId, reservationIds, antes, nueva, marca } = args
  if (reservationIds.length === 0) return
  try {
    const [{ venue, reservas }, ajustes] = await Promise.all([leer(venueId, reservationIds), getReservationSettings(venueId)])
    if (!venue) return
    const puede = queSePuedeHacer(ajustes.cancellation, venue.name)
    const tz = venue.timezone || 'America/Mexico_City'
    const largo = (d: Date) => formatInTimeZone(d, tz, "EEEE d 'de' MMMM 'de' yyyy, HH:mm", { locale: esLocale })
    const corto = (d: Date) => formatInTimeZone(d, tz, "EEE d 'de' MMM, HH:mm", { locale: esLocale })
    const fecha = formatInTimeZone(nueva, tz, "EEEE d 'de' MMMM", { locale: esLocale })
    // Cada clienta por su lado (Codex r3 #4): un envío que se queda colgado no deja a las demás sin aviso hasta que empieza la clase.
    // ponytail: sin tope de envíos a la vez; lo acota el cupo de la clase.
    const avisarA = async (r: (typeof reservas)[number]) => {
      // La PENDIENTE no recibe nada, como al reservar. La que ya tiene otra hora la dejó atrás otro movimiento: el vigente es ese.
      if (r.status !== 'CONFIRMED' || r.startsAt.getTime() !== nueva.getTime()) return
      const email = r.guestEmail || r.customer?.email
      const phone = r.guestPhone || r.customer?.phone
      const clase = r.product?.name ?? 'Clase'
      const manageUrl = ligaDeLaReserva(venue.slug, r.cancelSecret)
      const customerName = r.guestName ?? 'Cliente'
      if (email && (await sigueVigente(venueId, r.id, marca))) {
        try {
          const enviado = await emailService.sendReservationRescheduledEmail(email, {
            customerName,
            venueName: venue.name,
            serviceName: clase,
            oldDateTime: largo(antes),
            newDateTime: largo(nueva),
            confirmationCode: r.confirmationCode,
            manageUrl,
            customMessage: `${venue.name} cambió la hora de tu clase. Si ya no puedes asistir, ${puede.correo}.`,
          })
          if (enviado === false) logger.warn(`[CLASE MOVIDA] El correo de ${r.confirmationCode} no salió`)
        } catch (err) {
          logger.warn(`[CLASE MOVIDA] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
        }
      }
      if (phone && (await sigueVigente(venueId, r.id, marca))) {
        try {
          // Plantilla aprobada `reservation_reschedule` ({{5}} texto libre), la misma del cambio de clase.
          await sendReservationRescheduleWhatsApp(phone, {
            customerName,
            venueName: venue.name,
            date: fecha.charAt(0).toUpperCase() + fecha.slice(1),
            time: formatInTimeZone(nueva, tz, 'HH:mm'),
            message: `Antes: ${clase} ${corto(antes)}. Si ya no puedes, ${puede.whats}: ${manageUrl}`,
          })
        } catch (err) {
          logger.warn(`[CLASE MOVIDA] Falló el WhatsApp de ${r.confirmationCode}: ${(err as Error).message}`)
        }
      }
    }
    await Promise.allSettled(reservas.map(avisarA))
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
        const enviado = await emailService.sendReservationCancelledEmail(email, {
          customerName: r.guestName ?? 'Cliente',
          venueName: venue.name,
          venueSlug: venue.slug,
          confirmationCode: r.confirmationCode,
          dateLong: dia.charAt(0).toUpperCase() + dia.slice(1),
          time: formatInTimeZone(r.startsAt, tz, 'HH:mm'),
          reason: `${venue.name} canceló la clase. Si la reservaste con un paquete, ya te devolvimos tu clase.`,
          cancelledBy: 'STAFF',
          // «Reservar nuevo horario» va a la página del estudio, que enseña sus clases (la de citas las esconde; Codex r2 #6).
          bookAgainUrl: `${process.env.BOOKING_PUBLIC_URL || 'https://book.avoqado.io'}/${venue.slug}`,
        })
        if (enviado === false) logger.warn(`[CLASE CANCELADA] El correo de ${r.confirmationCode} no salió`)
      } catch (err) {
        logger.warn(`[CLASE CANCELADA] Falló el correo de ${r.confirmationCode}: ${(err as Error).message}`)
      }
    }
  } catch (err) {
    logger.error(`❌ [CLASE CANCELADA] No se pudieron mandar los avisos (venue ${venueId})`, err)
  }
}
