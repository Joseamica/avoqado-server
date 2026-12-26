/**
 * hz:dfe25992:D34 · El negocio se entera de lo que una CLIENTA hace con su reserva de MESA en línea: la reserva, la cambia de hora o la
 * cancela. Campana a gerencia, RECEPCIÓN y caja (quien puede ver y cambiar reservas); correo además si la hora es en menos de 24 h.
 * Citas y clases no avisan: ahí la profesionista vive en su agenda. Reúsa la entrega de `noShowNotices.service`.
 */
import { NotificationPriority, NotificationType, StaffRole, VenueType } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { zonaValida } from '@/utils/datetime'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'
import { destinatarios, entregar, nombreCorto } from '@/services/reservation/noShowNotices.service'

export type MovimientoDeMesa = { tipo: 'NUEVA' } | { tipo: 'CAMBIO'; antes: Date } | { tipo: 'CANCELADA' }

const PRONTO_MS = 24 * 60 * 60_000

/** Los giros que reservan MESA (la misma regla que el cupo de mesas, D22). En una estética o una clínica diría «mesa» de una cita. */
const recibeMesas = (tipo: VenueType) =>
  categoryOfVenueType(tipo) === 'FOOD_SERVICE' || tipo === VenueType.HOTEL_RESTAURANT || tipo === VenueType.NIGHTCLUB

/**
 * Se llama ya guardado y sin esperarlo (`void`): nunca lanza y no atrasa la respuesta a la clienta.
 * ponytail: si el proceso muere en ese segundo, el aviso se pierde (la reserva sigue en el calendario). Si pasa, una fila que el barrido retome.
 */
export async function avisarMesaEnLinea(reservationId: string, mov: MovimientoDeMesa): Promise<void> {
  try {
    const r = await prisma.reservation.findUnique({
      where: { id: reservationId },
      select: {
        id: true,
        venueId: true,
        status: true,
        startsAt: true,
        partySize: true,
        classSessionId: true,
        productId: true,
        productIds: true,
        depositStatus: true,
        depositRequestedAt: true,
        guestName: true,
        customer: { select: { firstName: true, lastName: true } },
        venue: { select: { name: true, slug: true, timezone: true, type: true } },
      },
    })
    if (!r || r.classSessionId || !recibeMesas(r.venue.type)) return
    // Sin pagar su depósito en línea, el negocio no sabe que existe: ni nueva, ni movida, ni cancelada. Al pagarse sale como nueva.
    if (!r.depositRequestedAt && (r.depositStatus === 'PENDING' || r.depositStatus === 'EXPIRED')) return
    // La agendó el personal y le pidió un anticipo: que lo pague no la hace nueva.
    if (mov.tipo === 'NUEVA' && r.depositRequestedAt) return
    // Mientras salía el aviso la cancelaron o ya llegó: lo que diría ya no es cierto.
    if (mov.tipo !== 'CANCELADA' && r.status !== 'PENDING' && r.status !== 'CONFIRMED') return
    if (mov.tipo === 'CAMBIO' && mov.antes.getTime() === r.startsAt.getTime()) return

    const { venueId } = r
    // «De mesa» es la que no es de una cita, clase o evento que el negocio ofrece (la misma regla que `mesasReservadas`).
    const productos = [...new Set([r.productId, ...r.productIds].filter((id): id is string => !!id))]
    if (productos.length > 0) {
      const servicio = await prisma.product.findFirst({
        where: { id: { in: productos }, venueId, active: true, type: { in: ['APPOINTMENTS_SERVICE', 'EVENT', 'CLASS'] } },
        select: { id: true },
      })
      if (servicio) return
    }

    const tz = zonaValida(r.venue.timezone)
    // Con su fecha y nunca «hoy»: la campana se puede leer mañana.
    const fecha = (d: Date) => formatInTimeZone(d, tz, "EEEE d 'de' MMMM 'a las' HH:mm", { locale: es })
    const quien = nombreCorto(r.customer, r.guestName)
    const grupo = `${r.partySize} ${r.partySize === 1 ? 'persona' : 'personas'}, ${fecha(r.startsAt)}`
    const porConfirmar = r.status === 'PENDING'
    const texto = {
      NUEVA: porConfirmar
        ? { title: `Reserva de mesa por confirmar: ${grupo}`, message: `${quien} la pidió en línea. Ábrela para confirmarla.` }
        : { title: `Nueva reserva de mesa: ${grupo}`, message: `${quien} reservó en línea.` },
      CAMBIO: {
        title: `Cambió la hora de una reserva de mesa: ${grupo}`,
        message: `${quien} la cambió en línea.${mov.tipo === 'CAMBIO' ? ` Antes era el ${fecha(mov.antes)}.` : ''}`,
      },
      CANCELADA: { title: `Cancelaron una reserva de mesa: ${grupo}`, message: `${quien} la canceló en línea.` },
    }[mov.tipo]

    // Al moverla, también importa la hora que se liberó.
    const ahora = Date.now()
    const pronto = [r.startsAt, ...(mov.tipo === 'CAMBIO' ? [mov.antes] : [])].some(
      d => d.getTime() > ahora && d.getTime() - ahora < PRONTO_MS,
    )
    const para = await destinatarios(venueId, NotificationType.RESERVATION_ONLINE_TABLE, {
      ademas: [StaffRole.HOST, StaffRole.CASHIER],
      permisos: ['reservations:read', 'reservations:update'],
    })
    await entregar(
      {
        venueId,
        venueSlug: r.venue.slug,
        type: NotificationType.RESERVATION_ONLINE_TABLE,
        entityType: 'ReservationOnlineTable',
        // Una vez por persona y por movimiento.
        entityId: [r.id, mov.tipo, ...(mov.tipo === 'CAMBIO' ? [mov.antes.toISOString(), r.startsAt.toISOString()] : [])].join(':'),
        subject: `${r.venue.name}: ${texto.title}`,
        ...texto,
        actionUrl: `reservations/${r.id}`,
        actionLabel: 'Ver reserva',
        priority: pronto ? NotificationPriority.HIGH : NotificationPriority.NORMAL,
        metadata: { reservationId: r.id, movimiento: mov.tipo },
      },
      pronto ? para : para.map(d => ({ ...d, email: null })),
      true,
    )
  } catch (e) {
    logger.error(
      `[mesa-en-linea] no se pudo avisar al negocio de la reserva ${reservationId}: ${e instanceof Error ? e.message : String(e)}`,
    )
  }
}
