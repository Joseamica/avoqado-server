import { Prisma, ReservationStatus } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { NotFoundError } from '@/errors/AppError'
import { withSerializableRetry, type TxConReintento } from '@/utils/serializableRetry'
import { logAction } from '@/services/dashboard/activity-log.service'
import { generateConfirmationCode } from '@/services/dashboard/reservation.dashboard.service'
import {
  cupoConMapa,
  LockedClassSession,
  lockClassSession,
  sumOccupiedSeats,
  sumPassSeats,
} from '@/services/reservation/classBooking.service'
import { resolvePassCap } from './capacityRules'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import { claseCerradaPorSuFecha } from '@/services/reservation/fechasEspeciales.service'
import { resolvePassCustomer } from './customerIdentity.service'
import { receivesEvents } from './inboundEvent.service'
import { enqueuePassOutbox } from './outbox.service'
import { CanonicalEvent, DenyReason, Provider } from './types'

type BookingEv = Extract<CanonicalEvent, { kind: 'BOOKING_REQUESTED' }>
type Conn = { id: string; venueId: string; provider: Provider }
export type BookingIngestionResult = { decision: 'ACCEPTED' | 'DENIED' | 'DUPLICATE'; reservationId?: string; reason?: DenyReason }

/**
 * Lo que sale de la transacción: el resultado más el id de la fila para el rastro (que se escribe ya fuera). Aceptada con
 * `reservationId: null` = la clase no la publicó Avoqado.
 */
type Outcome =
  | { decision: 'ACCEPTED'; reservationId: string | null; bookingId: string }
  | { decision: 'DENIED'; reason: DenyReason; bookingId: string }
  | { decision: 'DUPLICATE'; reservationId?: string }

/** Tope de reglas de lugares que se leen por clase: son pocas por negocio (default + semanales + de sesión). */
const MAX_CAPACITY_RULES = 200
/** Clases de un estudio que empiezan en el mismo minuto: son sus salones. */
const SAME_START_TAKE = 100
const DEFAULT_TZ = 'America/Mexico_City'

/**
 * Reserva nueva de un socio de pase (spec §6-§7): bajo el candado de la sesión decide si cabe y, si cabe, crea la
 * Reservation CONFIRMED de 1 lugar por el canal THIRD_PARTY (sin créditos ni orden). Si no cabe, deja el rechazo con su
 * motivo. En los dos casos encola la respuesta al proveedor; al aceptar, también la nueva cuenta de lugares.
 *
 * Nunca vende el último lugar dos veces: la suma de ocupados se hace bajo el FOR UPDATE de la sesión y en SERIALIZABLE,
 * igual que el widget. Un mismo `externalBookingId` sólo se decide una vez (se revisa otra vez bajo el candado, por si
 * otra copia del mismo evento ganó mientras ésta esperaba).
 *
 * Una ocurrencia que no tenemos ligada se decide por título y hora (`matchUnknownOccurrence`). Si no es nuestra, se acepta sin
 * clase: al conectar, TODAS las reservas de la sucursal esperan nuestro «sí», también las de clases que Avoqado no publicó, y
 * negarlas le apagaba al estudio sus demás clases (hz:a9278bba:D13). Su cupo lo cuida el proveedor, como antes de conectar.
 *
 * Errores de base (incluido un P2002 que `resolvePassCustomer` deje escapar) se propagan: el procesador los reintenta.
 */
export async function ingestBookingRequested(conn: Conn, ev: BookingEv, now: Date): Promise<BookingIngestionResult> {
  const existing = await findExistingBooking(prisma, conn, ev)
  if (existing) return { decision: 'DUPLICATE', reservationId: existing.reservationId ?? undefined }

  const link = await prisma.aggregatorSessionLink.findFirst({
    where: { connectionId: conn.id, externalOccurrenceId: ev.externalOccurrenceId },
    select: { classSessionId: true },
  })

  const match: MatchedClass | 'CANCELLED' | null = link ?? (await matchUnknownOccurrence(conn, ev))
  let outcome: Outcome
  if (match === null || match === 'CANCELLED') {
    outcome = await withSerializableRetry(async (tx): Promise<Outcome> => {
      const again = await findExistingBooking(tx, conn, ev)
      if (again) return { decision: 'DUPLICATE', reservationId: again.reservationId ?? undefined }
      if (match === 'CANCELLED') return denyTx(tx, conn, ev, null, 'CLASS_CANCELLED')
      const bookingId = await recordWithoutReservationTx(tx, conn, ev, { classSessionId: null, decision: 'ACCEPTED' })
      return { decision: 'ACCEPTED', reservationId: null, bookingId }
    })
  } else {
    outcome = await withSerializableRetry(tx => decideTx(tx, conn, ev, match, now), {
      reintentarInterbloqueo: true,
      etiqueta: 'ingestBookingRequested',
    })
  }

  return finish(conn, ev, outcome)
}

/** `startsAt` sólo cuando se encontró por título y hora: bajo el candado se confirma que la clase sigue a esa hora. */
type MatchedClass = { classSessionId: string; startsAt?: Date }

const normalizedTitle = (s: string): string => s.trim().toLowerCase()

/**
 * ¿Qué tiene Avoqado a la hora de una ocurrencia que no conocemos?
 * - Una clase programada con ese título, cuyo producto está ligado y activo en esta conexión ⇒ es ésa (el estudio la tenía repetida
 *   en el portal, o se perdió la respuesta al publicarla): se decide con su candado y su cupo.
 * - La de ese título está cancelada, o a esa hora sólo hay canceladas de cualquier producto ⇒ `CANCELLED`: esa clase no se da (vacaciones).
 *   Lo segundo va por hora porque el título del proveedor («HATHA») no siempre es el de Avoqado («HATHA YOGA»).
 * - Otra cosa, o una hora que no se puede leer ⇒ `null`: no es nuestra.
 *
 * ponytail: dos clases ligadas con el mismo título en el mismo minuto (dos salones) ⇒ la de menor id, aunque la otra tenga lugar.
 */
async function matchUnknownOccurrence(conn: Conn, ev: BookingEv): Promise<MatchedClass | 'CANCELLED' | null> {
  if (!ev.classLocalStart) return null
  const venue = await prisma.venue.findUniqueOrThrow({ where: { id: conn.venueId }, select: { timezone: true } })
  const start = fromZonedTime(ev.classLocalStart, venue.timezone || DEFAULT_TZ)
  if (Number.isNaN(start.getTime())) return null
  const sessions = await prisma.classSession.findMany({
    // Un minuto: al proveedor se le publica la hora sin segundos.
    where: { venueId: conn.venueId, startsAt: { gte: start, lt: new Date(start.getTime() + 60e3) } },
    select: {
      id: true,
      status: true,
      startsAt: true,
      product: {
        select: {
          name: true,
          aggregatorProductLinks: { where: { connectionId: conn.id, active: true }, select: { id: true }, take: 1 },
        },
      },
    },
    orderBy: { id: 'asc' },
    take: SAME_START_TAKE,
  })
  const title = normalizedTitle(ev.classTitle ?? '')
  const sameTitle = sessions.filter(s => normalizedTitle(s.product.name) === title)
  const ours = sameTitle.find(s => s.status === 'SCHEDULED' && s.product.aggregatorProductLinks.length > 0)
  if (ours) return { classSessionId: ours.id, startsAt: ours.startsAt }
  const atThatTime = sameTitle.length > 0 ? sameTitle : sessions
  return atThatTime.some(s => s.status === 'CANCELLED') && !atThatTime.some(s => s.status === 'SCHEDULED') ? 'CANCELLED' : null
}

async function decideTx(tx: TxConReintento, conn: Conn, ev: BookingEv, match: MatchedClass, now: Date): Promise<Outcome> {
  let session: LockedClassSession
  try {
    session = await lockClassSession(tx, conn.venueId, match.classSessionId)
  } catch (e) {
    // La sesión se borró entre leer la liga y tomar el candado: no hay clase a la cual meterlo.
    if (e instanceof NotFoundError) return denyTx(tx, conn, ev, null, 'OTHER')
    throw e
  }

  const again = await findExistingBooking(tx, conn, ev)
  if (again) return { decision: 'DUPLICATE', reservationId: again.reservationId ?? undefined }

  // El estudio la movió entre buscarla y tomar su candado: el aviso se reintenta y se vuelve a buscar.
  if (match.startsAt && match.startsAt.getTime() !== session.startsAt.getTime())
    throw new Error(`la clase ${session.id} cambió de hora mientras se decidía la reserva`)
  if (session.status !== 'SCHEDULED') return denyTx(tx, conn, ev, session.id, 'CLASS_CANCELLED')
  // El estudio desligó la clase (o se está desligando): no se aceptan socios nuevos aunque la ocurrencia siga viva unos
  // segundos en el proveedor. Igual si ya no es una clase: un evento no se reserva en línea. Corre dentro de la misma transacción SERIALIZABLE que la aceptación (y que el desligue).
  const linked = await tx.aggregatorProductLink.findFirst({
    where: { connectionId: conn.id, productId: session.productId, active: true, product: { type: 'CLASS' } },
    select: { product: { select: { layoutConfig: true } } },
  })
  if (!linked) return denyTx(tx, conn, ev, session.id, 'CLASS_CANCELLED')
  if (await claseCerradaPorSuFecha(tx, conn.venueId, session)) return denyTx(tx, conn, ev, session.id, 'CLASS_CANCELLED')

  const capacity = cupoConMapa(session.capacity, linked.product.layoutConfig)
  const occupied = await sumOccupiedSeats(tx, session.id)
  const passOccupied = await sumPassSeats(tx, session.id)
  const rules = await tx.aggregatorCapacityRule.findMany({
    where: { venueId: conn.venueId, OR: [{ scope: { in: ['DEFAULT', 'WEEKLY'] } }, { classSessionId: session.id }] },
    select: { scope: true, weekday: true, startMinute: true, classSessionId: true, maxSpots: true },
    // R6: entre reglas del mismo nivel gana la editada más reciente (resolvePassCap conserva la primera).
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    take: MAX_CAPACITY_RULES,
  })
  const venue = await tx.venue.findUniqueOrThrow({ where: { id: conn.venueId }, select: { timezone: true } })
  const tz = venue.timezone || DEFAULT_TZ
  const [hh, mm] = formatInTimeZone(session.startsAt, tz, 'HH:mm').split(':').map(Number)
  const cap = resolvePassCap(rules, {
    id: session.id,
    capacity,
    localWeekday: Number(formatInTimeZone(session.startsAt, tz, 'i')) % 7, // ISO 1=lunes … 7=domingo ⇒ 0=domingo
    localStartMinute: hh * 60 + mm,
  })
  if (occupied + 1 > capacity || passOccupied + 1 > cap) return denyTx(tx, conn, ev, session.id, 'CLASS_FULL')

  const { customerId } = await resolvePassCustomer(tx, {
    venueId: conn.venueId,
    provider: conn.provider,
    externalUserId: ev.externalUserId,
    user: ev.user,
  })
  // hz:575c6f3a:D1: si la baja ganó, este evento falla y su reintento ya no encuentra la ficha (la baja suelta su identidad).
  await exigirClienteVivo(tx, conn.venueId, customerId)

  // Mismo reintento de código que la reserva de clase del widget: un choque es improbable, pero se evita el P2002.
  const firstCode = generateConfirmationCode()
  const codeTaken = await tx.reservation.findUnique({
    where: { venueId_confirmationCode: { venueId: conn.venueId, confirmationCode: firstCode } },
    select: { id: true },
  })
  const reservation = await tx.reservation.create({
    data: {
      venueId: conn.venueId,
      confirmationCode: codeTaken ? generateConfirmationCode() : firstCode,
      classSessionId: session.id,
      productId: session.productId,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      // Una clase no lleva buffer post-servicio: el bloque de agenda coincide con la sesión.
      blockedEndsAt: session.endsAt,
      duration: session.duration,
      status: 'CONFIRMED',
      channel: 'THIRD_PARTY',
      customerId,
      guestName: ev.user.name,
      guestPhone: ev.user.phone,
      guestEmail: ev.user.email,
      partySize: 1,
      spotIds: [],
      confirmedAt: now,
      statusLog: [{ status: 'CONFIRMED', at: now.toISOString(), by: null, source: `PASS:${conn.provider}` }],
    },
    select: { id: true },
  })
  const booking = await tx.aggregatorBooking.create({
    data: {
      connectionId: conn.id,
      venueId: conn.venueId,
      provider: conn.provider,
      reservationId: reservation.id,
      classSessionId: session.id,
      externalBookingId: ev.externalBookingId,
      externalOccurrenceId: ev.externalOccurrenceId,
      externalUserId: ev.externalUserId,
      externalPlanCode: ev.externalPlanCode,
      decision: 'ACCEPTED',
    },
    select: { id: true },
  })
  await enqueuePassOutbox(tx, {
    venueId: conn.venueId,
    connectionId: conn.id,
    operation: 'RESPOND_BOOKING',
    aggregatorBookingId: booking.id,
  })
  await enqueuePassOutbox(tx, { venueId: conn.venueId, connectionId: conn.id, operation: 'SYNC_SESSION', classSessionId: session.id })
  return { decision: 'ACCEPTED', reservationId: reservation.id, bookingId: booking.id }
}

async function denyTx(
  tx: Prisma.TransactionClient,
  conn: Conn,
  ev: BookingEv,
  classSessionId: string | null,
  reason: DenyReason,
): Promise<Outcome> {
  const bookingId = await recordWithoutReservationTx(tx, conn, ev, { classSessionId, decision: 'DENIED', denyReason: reason })
  return { decision: 'DENIED', reason, bookingId }
}

/** Guarda una decisión sin Reservation (rechazo, o aceptada de una clase que no es nuestra) y encola la respuesta al proveedor. */
async function recordWithoutReservationTx(
  tx: Prisma.TransactionClient,
  conn: Conn,
  ev: BookingEv,
  data: { classSessionId: string | null; decision: 'ACCEPTED' | 'DENIED'; denyReason?: DenyReason },
): Promise<string> {
  const booking = await tx.aggregatorBooking.create({
    data: {
      connectionId: conn.id,
      venueId: conn.venueId,
      provider: conn.provider,
      reservationId: null,
      externalBookingId: ev.externalBookingId,
      externalOccurrenceId: ev.externalOccurrenceId,
      externalUserId: ev.externalUserId,
      externalPlanCode: ev.externalPlanCode,
      ...data,
    },
    select: { id: true },
  })
  await enqueuePassOutbox(tx, {
    venueId: conn.venueId,
    connectionId: conn.id,
    operation: 'RESPOND_BOOKING',
    aggregatorBookingId: booking.id,
  })
  return booking.id
}

function findExistingBooking(db: Prisma.TransactionClient, conn: Conn, ev: BookingEv) {
  return db.aggregatorBooking.findUnique({
    where: { provider_externalBookingId: { provider: conn.provider, externalBookingId: ev.externalBookingId } },
    select: { id: true, decision: true, reservationId: true },
  })
}

/** Rastro y log ya con la transacción resuelta (nunca dentro). Sin datos personales del socio: sólo ids. */
function finish(conn: Conn, ev: BookingEv, outcome: Outcome): BookingIngestionResult {
  if (outcome.decision === 'DUPLICATE') {
    logger.info(`[PASES] reserva ${ev.externalBookingId} ya decidida; se ignora la copia`)
    return outcome
  }
  if (outcome.decision === 'ACCEPTED') {
    const { reservationId, bookingId } = outcome
    if (!reservationId) {
      logger.info(`[PASES] reserva ${ev.externalBookingId} aceptada sin clase: Avoqado no publicó la ocurrencia ${ev.externalOccurrenceId}`)
      passTrail(conn, 'PASS_BOOKING_ACCEPTED', 'AggregatorBooking', bookingId, { externalBookingId: ev.externalBookingId, sinClase: true })
      return { decision: 'ACCEPTED' }
    }
    logger.info(`[PASES] reserva aceptada ${ev.externalBookingId} → ${reservationId}`)
    passTrail(conn, 'PASS_BOOKING_ACCEPTED', 'Reservation', reservationId, { externalBookingId: ev.externalBookingId })
    return { decision: 'ACCEPTED', reservationId }
  }
  logger.info(`[PASES] reserva rechazada ${ev.externalBookingId}: ${outcome.reason}`)
  passTrail(conn, 'PASS_BOOKING_DENIED', 'AggregatorBooking', outcome.bookingId, {
    externalBookingId: ev.externalBookingId,
    reason: outcome.reason,
  })
  return { decision: 'DENIED', reason: outcome.reason }
}

/**
 * Rastro de un evento de pase en ActivityLog: sin actor humano (`staffId: null`) y sin datos personales del socio, sólo
 * el proveedor y los ids externos. Se llama ya fuera de la transacción; `logAction` nunca lanza.
 */
function passTrail(
  conn: Conn,
  action: 'PASS_BOOKING_ACCEPTED' | 'PASS_BOOKING_DENIED' | 'PASS_BOOKING_CANCELLED',
  entity: 'Reservation' | 'AggregatorBooking',
  entityId: string,
  data: Record<string, string | boolean>,
): void {
  void logAction({ staffId: null, venueId: conn.venueId, action, entity, entityId, data: { provider: conn.provider, ...data } })
}

type CancelEv = Extract<CanonicalEvent, { kind: 'BOOKING_CANCELLED' }>
type CancelResult = 'CANCELLED' | 'NOT_FOUND' | 'ALREADY'

/** Sólo una reserva que todavía no empieza a usarse se cancela: quien ya llegó, terminó o faltó se queda como está. */
const CANCELLABLE_STATUSES: ReservationStatus[] = ['PENDING', 'CONFIRMED']

/**
 * La cancelación de una reserva de pase: CAS de la Reservation desde PENDING/CONFIRMED, la fila del proveedor queda
 * CANCELLED y se encola la nueva cuenta de lugares de la clase. La usan el socio que cancela en el proveedor y el
 * reemplazo de una ocurrencia (la clase cambió de hora).
 */
async function cancelPassReservationTx(
  tx: Prisma.TransactionClient,
  conn: Conn,
  booking: { id: string; reservationId: string; classSessionId: string | null },
  now: Date,
  why: { cancelledBy: 'CUSTOMER' | 'SYSTEM'; reason: string; note: string },
): Promise<'CANCELLED' | 'ALREADY'> {
  const r = await tx.reservation.findFirst({
    where: { id: booking.reservationId, venueId: conn.venueId },
    select: { id: true, status: true, statusLog: true },
  })
  if (!r || !CANCELLABLE_STATUSES.includes(r.status)) return 'ALREADY'

  const log = Array.isArray(r.statusLog) ? (r.statusLog as Prisma.JsonArray) : []
  const cas = await tx.reservation.updateMany({
    where: { id: r.id, status: { in: CANCELLABLE_STATUSES } },
    data: {
      status: 'CANCELLED',
      cancelledAt: now,
      cancelledBy: why.cancelledBy,
      cancellationReason: why.reason,
      statusLog: [...log, { status: 'CANCELLED', at: now.toISOString(), by: null, source: `PASS:${conn.provider}`, note: why.note }],
    },
  })
  if (cas.count === 0) return 'ALREADY'

  await tx.aggregatorBooking.update({ where: { id: booking.id }, data: { decision: 'CANCELLED' } })
  if (booking.classSessionId) {
    await enqueuePassOutbox(tx, {
      venueId: conn.venueId,
      connectionId: conn.id,
      operation: 'SYNC_SESSION',
      classSessionId: booking.classSessionId,
    })
  }
  return 'CANCELLED'
}

type CopyBooking = {
  id: string
  connectionId: string
  venueId: string
  provider: Provider
  reservationId: string
  classSessionId: string
  externalBookingId: string
}

/**
 * Socios de pase que reservaron esta clase en una COPIA (`matchUnknownOccurrence`): una ocurrencia del portal del estudio, no la que
 * publicó Avoqado. Dar de baja o mover la ligada no los alcanza; a ellos se les cancela uno por uno en el proveedor.
 */
async function copyBookings(tx: Prisma.TransactionClient, venueId: string, classSessionId: string): Promise<CopyBooking[]> {
  // Por conexión: es el índice de la tabla, y un negocio sin pases no la consulta. Una ya desconectada no cuenta: allá no se les puede
  // dar de baja, así que sus reservas siguen a la clase.
  const all = await tx.aggregatorConnection.findMany({
    where: { venueId },
    select: { id: true, status: true, credentialCiphertext: true },
    take: 10,
  })
  const connections = all.filter(receivesEvents)
  if (connections.length === 0) return []
  const bookings = await tx.aggregatorBooking.findMany({
    where: {
      connectionId: { in: connections.map(c => c.id) },
      classSessionId,
      decision: 'ACCEPTED',
      reservationId: { not: null },
      externalOccurrenceId: { not: null },
    },
    select: {
      id: true,
      connectionId: true,
      venueId: true,
      provider: true,
      reservationId: true,
      classSessionId: true,
      externalBookingId: true,
      externalOccurrenceId: true,
    },
    orderBy: { reservationId: 'asc' },
    take: REPLACED_BOOKINGS_TAKE,
  })
  if (bookings.length === 0) return []
  const links = await tx.aggregatorSessionLink.findMany({
    where: { classSessionId, live: true },
    select: { connectionId: true, externalOccurrenceId: true },
    take: 10, // una por proveedor
  })
  return bookings.filter(
    b => !links.some(l => l.connectionId === b.connectionId && l.externalOccurrenceId === b.externalOccurrenceId),
  ) as CopyBooking[]
}

const enqueueCancelAtProvider = (tx: Prisma.TransactionClient, b: CopyBooking) =>
  enqueuePassOutbox(tx, { venueId: b.venueId, connectionId: b.connectionId, operation: 'CANCEL_BOOKING', aggregatorBookingId: b.id })

/**
 * El estudio canceló la clase, y con ella estas reservas: se da de baja allá a quien reservó en una copia. A los de la ocurrencia ligada NO se
 * les toca uno por uno: el proveedor los cancela y les avisa al dar de baja la ocurrencia, y sin reservas dentro ya no tendría a quién avisar.
 */
export async function cancelCopiesOfCancelledClass(
  tx: Prisma.TransactionClient,
  venueId: string,
  classSessionId: string,
  cancelledReservationIds: string[],
): Promise<void> {
  if (cancelledReservationIds.length === 0) return
  const cancelled = new Set(cancelledReservationIds)
  for (const b of await copyBookings(tx, venueId, classSessionId)) {
    if (!cancelled.has(b.reservationId)) continue // quien ya había llegado se queda como está
    await tx.aggregatorBooking.update({ where: { id: b.id }, data: { decision: 'CANCELLED' } })
    await enqueueCancelAtProvider(tx, b)
  }
}

/**
 * El estudio cambió la hora de la clase: la copia sigue en el portal a la hora vieja, así que quien reservó ahí no puede pasar a la nueva. Se
 * cancela aquí y allá, como a los de la ocurrencia ligada (founder, 3-oct, opción A). Va antes de mover las demás reservas. Devuelve a quiénes
 * canceló, para su rastro ya fuera de la transacción (`trailRescheduledCopies`).
 */
export async function cancelCopiesOfMovedClass(
  tx: Prisma.TransactionClient,
  venueId: string,
  classSessionId: string,
  now: Date,
): Promise<CopyBooking[]> {
  const copies = await copyBookings(tx, venueId, classSessionId)
  if (copies.length === 0) return []
  // Las reservas de la clase antes que la bandeja, y en orden: cancelar una sola las toma así, y al revés las dos se trabarían.
  await tx.$queryRaw`
    SELECT id FROM "Reservation"
     WHERE "classSessionId" = ${classSessionId} AND status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
     ORDER BY id
       FOR UPDATE`
  const cancelled: CopyBooking[] = []
  for (const b of copies) {
    const r = await cancelPassReservationTx(tx, { id: b.connectionId, venueId: b.venueId, provider: b.provider }, b, now, {
      cancelledBy: 'SYSTEM',
      reason: `La clase cambió de hora y la reserva era de la hora anterior en ${b.provider}`,
      note: 'class-rescheduled',
    })
    if (r !== 'CANCELLED') continue
    await enqueueCancelAtProvider(tx, b)
    cancelled.push(b)
  }
  return cancelled
}

export function trailRescheduledCopies(cancelled: CopyBooking[]): void {
  for (const b of cancelled) {
    passTrail({ id: b.connectionId, venueId: b.venueId, provider: b.provider }, 'PASS_BOOKING_CANCELLED', 'Reservation', b.reservationId, {
      externalBookingId: b.externalBookingId,
      cause: 'CLASS_RESCHEDULED',
    })
  }
}

/** Tope por reemplazo: una clase no tiene más socios de pase que esto. */
const REPLACED_BOOKINGS_TAKE = 500

/**
 * El proveedor no deja mover una clase de hora (TotalPass): la ocurrencia vieja se borró — el proveedor ya canceló a sus
 * socios y les avisó — y se publicó otra. Aquí esas reservas quedaban vivas como fantasmas, ocupando lugares. Se cancelan
 * con el mismo CAS que la cancelación del socio (decisión del founder del 3-oct, opción A: es lo que TotalPass permite y lo
 * que hace buq; con Wellhub, como Mindbody, el adaptador mueve la ocurrencia y esto no se llama).
 *
 * Sólo las de ESA ocurrencia (las de una copia las cancela `cancelCopiesOfMovedClass`); las filas que no guardaron la suya, por fecha. Quien ya hizo
 * check-in o faltó se queda como está. Devuelve cuántas canceló; cada una deja rastro con `cause: CLASS_RESCHEDULED`, que
 * es lo que el estudio ve para saber a quién avisar.
 */
export async function cancelPassBookingsOfReplacedOccurrence(
  conn: Conn,
  classSessionId: string,
  replacedOccurrenceId: string,
  replacedAt: Date,
  now: Date,
): Promise<number> {
  const bookings = await prisma.aggregatorBooking.findMany({
    where: {
      connectionId: conn.id,
      classSessionId,
      decision: 'ACCEPTED',
      reservationId: { not: null },
      OR: [{ externalOccurrenceId: replacedOccurrenceId }, { externalOccurrenceId: null, createdAt: { lt: replacedAt } }],
    },
    select: { id: true, reservationId: true, classSessionId: true, externalBookingId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: REPLACED_BOOKINGS_TAKE,
  })
  let cancelled = 0
  for (const b of bookings) {
    const reservationId = b.reservationId as string
    const result = await withSerializableRetry(tx =>
      cancelPassReservationTx(tx, conn, { id: b.id, reservationId, classSessionId: b.classSessionId }, now, {
        cancelledBy: 'SYSTEM',
        reason: `La clase cambió de hora: ${conn.provider} no deja moverla y canceló la reserva del socio`,
        note: 'class-rescheduled',
      }),
    )
    if (result !== 'CANCELLED') continue
    cancelled++
    passTrail(conn, 'PASS_BOOKING_CANCELLED', 'Reservation', reservationId, {
      externalBookingId: b.externalBookingId,
      cause: 'CLASS_RESCHEDULED',
    })
  }
  if (cancelled > 0) {
    logger.warn(
      `[PASES] la clase ${classSessionId} cambió de hora: ${conn.provider} canceló a ${cancelled} socio(s); se cancelaron aquí también`,
    )
  }
  return cancelled
}

/**
 * El socio canceló su reserva en el proveedor (spec §6): la Reservation pasa a CANCELLED con un CAS desde
 * PENDING/CONFIRMED, la fila del proveedor queda CANCELLED y se encola la nueva cuenta de lugares de la clase.
 *
 * - `NOT_FOUND`: todavía no conocemos esa reserva (puede venir en camino: el procesador reintenta). No se toca nada.
 * - Aceptada sin clase (no la publicó Avoqado): no hay Reservation; su fila pasa a CANCELLED con un CAS sobre `decision`.
 * - `ALREADY`: la rechazamos (nunca tendrá Reservation), o la Reservation ya no está en un estado cancelable (check-in,
 *   completada, no-show, ya cancelada), es de otro negocio, u otro proceso la cambió entre leer y escribir. Nunca se le
 *   cancela a quien ya llegó.
 *
 * Una cancelación tardía (`ev.late`) se cancela igual; sólo cambia la nota del renglón de `statusLog`.
 */
export async function ingestBookingCancelled(conn: Conn, ev: CancelEv, now: Date): Promise<CancelResult> {
  const booking = await prisma.aggregatorBooking.findUnique({
    where: { provider_externalBookingId: { provider: conn.provider, externalBookingId: ev.externalBookingId } },
    select: { id: true, reservationId: true, classSessionId: true, decision: true },
  })
  if (!booking) {
    logger.info(`[PASES] cancelación de una reserva que aún no tenemos (${ev.externalBookingId}); se reintentará`)
    return 'NOT_FOUND'
  }
  if (!booking.reservationId && booking.decision === 'ACCEPTED') {
    const cas = await prisma.aggregatorBooking.updateMany({
      where: { id: booking.id, decision: 'ACCEPTED' },
      data: { decision: 'CANCELLED' },
    })
    if (cas.count === 0) return 'ALREADY'
    logger.info(`[PASES] reserva ${ev.externalBookingId} (sin clase) cancelada por el socio${ev.late ? ' (tarde)' : ''}`)
    passTrail(conn, 'PASS_BOOKING_CANCELLED', 'AggregatorBooking', booking.id, {
      externalBookingId: ev.externalBookingId,
      late: ev.late,
      sinClase: true,
    })
    return 'CANCELLED'
  }
  if (!booking.reservationId) {
    logger.info(`[PASES] cancelación de una reserva que rechazamos (${ev.externalBookingId}); nada que cancelar`)
    return 'ALREADY'
  }
  const reservationId = booking.reservationId

  const result = await withSerializableRetry(tx =>
    cancelPassReservationTx(tx, conn, { id: booking.id, reservationId, classSessionId: booking.classSessionId }, now, {
      cancelledBy: 'CUSTOMER', // mismo centinela que la cancelación del cliente en el widget: quien canceló es el socio
      reason: `Cancelada por el socio en ${conn.provider}`,
      note: ev.late ? 'late-cancel' : 'cancel',
    }),
  )

  if (result === 'ALREADY') {
    logger.info(`[PASES] cancelación de ${ev.externalBookingId} ignorada: la reserva ya no es cancelable`)
    return result
  }
  logger.info(`[PASES] reserva ${ev.externalBookingId} cancelada por el socio${ev.late ? ' (tarde)' : ''}`)
  passTrail(conn, 'PASS_BOOKING_CANCELLED', 'Reservation', reservationId, { externalBookingId: ev.externalBookingId, late: ev.late })
  return result
}
