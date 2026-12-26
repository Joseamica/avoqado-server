import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import emailService from '@/services/email.service'
import { sendReservationConfirmationWhatsApp, formatModifiersForWhatsApp } from '@/services/whatsapp.service'
import { CONTACTO_DE_LA_FICHA, contactoDeLaReserva } from '@/services/reservation/contactoDeLaReserva'
import { enLaCitaAceptado } from '@/services/reservation/saldoEnLaCita'
import { formatInTimeZone } from 'date-fns-tz'
import { es as esLocale } from 'date-fns/locale'

/**
 * El correo y el WhatsApp de «Reservación confirmada» de una cita con su anticipo pagado. Lo mandan el aviso de Stripe del depósito
 * de hoy y, con hz:ea4f509b:D7, la cita que nace pagada (aviso, GET de la clienta o barrido: sólo el que la creó). Siempre después
 * del commit y releyendo la cita: si en medio la cancelaron, la regresaron a «Pendiente» o ya no está pagada, no sale. Nunca lanza.
 */
export async function avisarCitaConfirmada(reservationId: string): Promise<void> {
  try {
    const leida = await prisma.reservation.findUnique({
      where: { id: reservationId },
      select: {
        id: true,
        status: true,
        depositStatus: true,
        confirmationCode: true,
        cancelSecret: true,
        guestName: true,
        guestEmail: true,
        guestPhone: true,
        startsAt: true,
        productId: true,
        productIds: true,
        depositAmount: true,
        depositPaidAt: true,
        depositRequestedAt: true,
        refundStatus: true,
        customer: { select: CONTACTO_DE_LA_FICHA },
        cobroAceptado: true,
        venue: { select: { name: true, slug: true, timezone: true } },
      },
    })
    // hz:cf6cbc51:D1 r5 #3: el aviso sale fuera de la transacción. Si en medio la cancelaron (y se devolvió el anticipo), no se le
    // dice «Reservación confirmada» ni lo que pagaría en la cita. r6 #6: si RECEPCIÓN ya registró su llegada, la cita sigue pagada
    // y el aviso sale. r7 #4 + r8 #3: confirmada, con llegada o ya completada (el correo es también el recibo de lo pagado); se
    // calla si murió (cancelada, no-show) o volvió a «Pendiente» porque deshicieron la llegada.
    const sigueVigente = leida != null && (leida.status === 'CONFIRMED' || leida.status === 'CHECKED_IN' || leida.status === 'COMPLETED')
    const reservation = sigueVigente && leida.depositStatus === 'PAID' ? leida : null
    if (leida && !reservation)
      logger.info(`[CITA CONFIRMADA] confirmation skipped for reservation ${leida.id}: now ${leida.status}/${leida.depositStatus}`)
    // hz:0e9fdf20:D1 (R12): la cita que agendó el personal puede no traer contacto; el de una reserva en línea no cambia.
    const contacto =
      reservation &&
      (reservation.depositRequestedAt
        ? contactoDeLaReserva(reservation)
        : { name: reservation.guestName, phone: reservation.guestPhone, email: reservation.guestEmail })
    if (reservation && contacto?.email) {
      const productIds =
        reservation.productIds && reservation.productIds.length > 0
          ? reservation.productIds
          : reservation.productId
            ? [reservation.productId]
            : []
      const products =
        productIds.length > 0
          ? await prisma.product.findMany({
              where: { id: { in: productIds } },
              select: { id: true, name: true },
              take: productIds.length,
            })
          : []
      const nameById = new Map(products.map(p => [p.id, p.name]))
      // Fetch picked modifiers so the email shows the full breakdown.
      const modifierRows = await prisma.reservationModifier.findMany({
        where: { reservationId: reservation.id },
        select: { productId: true, name: true, quantity: true, price: true },
        orderBy: { createdAt: 'asc' },
        // Los extras de UNA cita (unos cuantos); el tope sólo cumple la regla de lecturas acotadas.
        take: 100,
      })
      const modifiersByProduct = new Map<string, Array<{ name: string; quantity: number; price: number }>>()
      for (const m of modifierRows) {
        if (!m.name) continue
        if (!modifiersByProduct.has(m.productId)) modifiersByProduct.set(m.productId, [])
        modifiersByProduct.get(m.productId)!.push({ name: m.name, quantity: m.quantity, price: Number(m.price) })
      }
      const services = productIds
        .map(id => {
          const name = nameById.get(id)
          if (!name) return null
          return { name, modifiers: modifiersByProduct.get(id) ?? [] }
        })
        .filter((s): s is { name: string; modifiers: Array<{ name: string; quantity: number; price: number }> } => !!s)
      const tz = reservation.venue.timezone || 'America/Mexico_City'
      const dateLongRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
      await emailService.sendReservationConfirmedEmail(contacto.email, {
        customerName: contacto.name ?? 'Cliente',
        venueName: reservation.venue.name,
        venueSlug: reservation.venue.slug,
        confirmationCode: reservation.confirmationCode,
        cancelSecret: reservation.cancelSecret,
        dateLong: dateLongRaw.charAt(0).toUpperCase() + dateLongRaw.slice(1),
        time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
        services,
        // Deposit path: payment cleared this very webhook tick.
        depositPaidMxn: reservation.depositAmount ? Number(reservation.depositAmount) : null,
        // hz:cf6cbc51:D1: lo que la clienta aceptó pagar en la cita, tal cual se guardó al reservar (antes `null`).
        owedAtVenueMxn: enLaCitaAceptado(reservation.cobroAceptado, reservation.status, reservation),
      })
    }
    // WhatsApp confirmation (parallel to email, fire-and-forget). Routes to
    // `reservation_confirmation_with_extras` when modifiers are present.
    if (reservation && contacto?.phone) {
      try {
        const productIdsForWa =
          reservation.productIds && reservation.productIds.length > 0
            ? reservation.productIds
            : reservation.productId
              ? [reservation.productId]
              : []
        const waModifierRows = await prisma.reservationModifier.findMany({
          where: { reservationId: reservation.id },
          select: { name: true, quantity: true, price: true },
          orderBy: { createdAt: 'asc' },
          take: 100,
        })
        const tz = reservation.venue.timezone || 'America/Mexico_City'
        const waDateRaw = formatInTimeZone(reservation.startsAt, tz, "EEEE d 'de' MMMM 'de' yyyy", { locale: esLocale })
        await sendReservationConfirmationWhatsApp(contacto.phone, {
          customerName: contacto.name ?? 'Cliente',
          venueName: reservation.venue.name,
          date: waDateRaw.charAt(0).toUpperCase() + waDateRaw.slice(1),
          time: formatInTimeZone(reservation.startsAt, tz, 'HH:mm'),
          extras:
            productIdsForWa.length > 0
              ? formatModifiersForWhatsApp(waModifierRows.map(m => ({ name: m.name, quantity: m.quantity, price: Number(m.price) })))
              : '',
          // Feeds the optional "Gestionar mi cita" WhatsApp button.
          venueSlug: reservation.venue.slug,
          cancelSecret: reservation.cancelSecret,
        })
      } catch (waError) {
        logger.warn(`[CITA CONFIRMADA] confirmation whatsapp failed for reservation ${reservationId}: ${(waError as Error).message}`)
      }
    }
  } catch (mailError) {
    logger.warn(`[CITA CONFIRMADA] confirmation email failed for reservation ${reservationId}: ${(mailError as Error).message}`)
  }
}
