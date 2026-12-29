import crypto from 'crypto'
import { vencerLigasAlCancelar, type ReservaConLiga } from '@/services/reservation/vencerLigasAlCancelar'
import prisma from '../../utils/prismaClient'
import { fromZonedTime } from 'date-fns-tz'
import { DateTime } from 'luxon'
import { NotFoundError, BadRequestError, ConflictError } from '../../errors/AppError'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import { idVigente } from '@/services/customer/fichaVigente'
import { lockClassSession, sumOccupiedSeats } from '@/services/reservation/classBooking.service'
import type {
  CreateClassSessionDto,
  UpdateClassSessionDto,
  AddAttendeeDto,
  ListClassSessionsQuery,
  CreateClassSessionBulkDto,
} from '../../schemas/dashboard/classSession.schema'
import { Prisma, ReservationStatus, type Reservation, AggregatorConfirmMode, AggregatorVisitStatus } from '@prisma/client'
import { PlazoAgotado, conPlazo } from '@/utils/conPlazo'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import { createOrderFromReservation } from '../reservation/createOrderFromReservation'
import { logAction } from './activity-log.service'
import { writeLegacyActivityAuditTx } from '../activityAudit.service'
import { buildSyncKey, collapseSupersededOps, enqueuePush, resolveClassSessionPushTargets } from '@/services/google-calendar/outbox.service'
import { publishPushNotification } from '@/communication/rabbitmq/gcal-push-consumer'
import { avisarClaseCancelada, avisarClaseMovida, avisarDecisionDelDeposito } from '@/services/reservation/avisosDeClase'
import logger from '../../config/logger'
import { assertOrganizationStaffAvailability } from './appointmentStaffAssignment.service'
import { enqueuePassSessionSync } from '@/services/aggregators/core/sessionSync.service'
import {
  cancelCopiesOfCancelledClass,
  cancelCopiesOfMovedClass,
  trailRescheduledCopies,
} from '@/services/aggregators/core/bookingIngestion.service'
import { passesForSessions } from '@/services/aggregators/passCapacity.service'
import { paqueteAlInscribir, type UsoDelPaquete } from '@/services/credits/paqueteAlInscribir'
import { bloquearSaldosYComprasPorId } from '@/services/reservation/creditRedemption.service'
import { recalcularVigenciaDeReservas } from '@/services/credits/vigenciaDesdePrimeraClase'
import { cancelReservation } from './reservation.dashboard.service'
import { devolucionPedida, devolverDepositoPedido } from '@/services/payments/devolucionDelDeposito'
import { PROVIDER_LABEL, type Provider } from '@/services/aggregators/core/types'
import type { DecisionDelDeposito } from '@/services/reservation/decisionDelDeposito'
import { conQueEntraron, horaDeLlegada, PARA_SABER_CON_QUE_ENTRO } from '@/services/reservation/conQueEntro'

// ==========================================
// CLASS SESSION SERVICE
// ==========================================

const CODE_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function generateConfirmationCode(): string {
  const bytes = crypto.randomBytes(6)
  let code = ''
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARSET[bytes[i] % CODE_CHARSET.length]
  }
  return `RES-${code}`
}

const SESSION_INCLUDE = {
  product: { select: { id: true, name: true, price: true, duration: true, maxParticipants: true } },
  assignedStaff: { select: { id: true, firstName: true, lastName: true } },
  createdBy: { select: { id: true, firstName: true, lastName: true } },
  reservations: {
    where: { status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] as ReservationStatus[] } },
    select: {
      id: true,
      confirmationCode: true,
      status: true,
      partySize: true,
      spotIds: true, // lugares ocupados: el panel los apaga al mover una reserva a esta clase (hz:ea4f509b:D2)
      checkInMethod: true, // cómo llegó (MCP class_session_detail)
      guestName: true,
      guestPhone: true,
      guestEmail: true,
      specialRequests: true,
      customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
      aggregatorBooking: { select: { id: true, provider: true } }, // pase: «Pases: X de Y» y la etiqueta del POS
    },
  },
}

// ---- List ----

export async function getClassSessions(venueId: string, query: ListClassSessionsQuery, tz: string) {
  const fromISO = (query.dateFrom as Date).toISOString().slice(0, 10)
  const toISO = (query.dateTo as Date).toISOString().slice(0, 10)
  const from = fromZonedTime(`${fromISO}T00:00:00`, tz)
  const to = fromZonedTime(`${toISO}T23:59:59.999`, tz)

  const sessions = await prisma.classSession.findMany({
    where: {
      venueId,
      startsAt: { gte: from, lte: to },
      ...(query.productId ? { productId: query.productId } : {}),
      ...(query.status ? { status: query.status } : {}),
    },
    include: SESSION_INCLUDE,
    orderBy: { startsAt: 'asc' },
  })

  // Una sola llamada para todo el calendario (sin N+1). `null` = sin conexión; fuera del mapa = la sesión no se ofrece a pases.
  const passes = await passesForSessions(venueId, sessions, tz)
  // hz:2d212ea6:D4: los lugares «Completada» van aparte, como en el detalle: `enrolled` y `available` son el cupo y no cambian.
  const completadas = await prisma.reservation.groupBy({
    by: ['classSessionId'],
    where: { venueId, classSessionId: { in: sessions.map(s => s.id) }, status: 'COMPLETED' },
    _sum: { partySize: true },
  })
  const completedSeats = new Map(completadas.map(c => [c.classSessionId, c._sum.partySize ?? 0]))
  return sessions.map(s => ({
    ...s,
    enrolled: s.reservations.reduce((sum, r) => sum + r.partySize, 0),
    available: s.capacity - s.reservations.reduce((sum, r) => sum + r.partySize, 0),
    completedSeats: completedSeats.get(s.id) ?? 0,
    passes: passes?.get(s.id) ?? null,
  }))
}

type PassVisitView = { id: string; status: AggregatorVisitStatus; deadlineAt: Date; awaitingVenue: boolean; lastError: string | null }

/**
 * La visita MÁS RECIENTE de cada reserva de pase de la sesión, en cualquier estado: el POS dice «por confirmar»,
 * «confirmando», «confirmada», «vencida» o «rechazada». `awaitingVenue` = le toca al estudio confirmarla (modo
 * ON_VENUE_CHECKIN, todavía PENDING y la reserva sin check-in). Con la conexión pausada o revocada el worker salta la
 * validación sin escribir `lastError`: una visita PENDING lo recibe proyectado para que el POS no diga «Confirmando…» en
 * vano (guardar la asistencia sigue permitido). SQL con DISTINCT ON: ≤ 1 fila por reserva de ESTA
 * sesión (acotado por la capacidad; `reservationId` no es único en AggregatorVisit y un findMany traería todas).
 */
async function passVisitsFor(
  venueId: string,
  reservations: Array<{ id: string; status: string; aggregatorBooking?: { id: string } | null }>,
): Promise<Map<string, PassVisitView>> {
  const byReservation = new Map<string, PassVisitView>()
  const conPase = reservations.filter(r => r.aggregatorBooking)
  if (conPase.length === 0) return byReservation
  const rows = await prisma.$queryRaw<
    Array<{
      id: string
      reservationId: string
      status: AggregatorVisitStatus
      deadlineAt: Date
      confirmMode: AggregatorConfirmMode
      lastError: string | null
      connectionStatus: string
      provider: Provider
    }>
  >`
    SELECT DISTINCT ON (v."reservationId") v."id", v."reservationId", v."status", v."deadlineAt", c."confirmMode", v."lastError",
      c."status" AS "connectionStatus", v."provider"
    FROM "AggregatorVisit" v
    JOIN "AggregatorConnection" c ON c."id" = v."connectionId"
    WHERE v."venueId" = ${venueId} AND v."reservationId" IN (${Prisma.join(conPase.map(r => r.id))})
    ORDER BY v."reservationId", v."startedAt" DESC
  `
  const statusOf = new Map(conPase.map(r => [r.id, r.status]))
  for (const v of rows) {
    byReservation.set(v.reservationId, {
      id: v.id,
      status: v.status,
      deadlineAt: v.deadlineAt,
      awaitingVenue: v.status === 'PENDING' && v.confirmMode === 'ON_VENUE_CHECKIN' && statusOf.get(v.reservationId) !== 'CHECKED_IN',
      lastError:
        v.lastError ??
        (v.status === 'PENDING' && v.connectionStatus !== 'ACTIVE'
          ? `La conexión con ${PROVIDER_LABEL[v.provider]} no está activa: revísala en el panel, en Configuración › Integraciones › Pases.`
          : null),
    })
  }
  return byReservation
}

// ---- Get one ----

/** Lo que sólo necesita el detalle de la clase: a qué hora llegó y con qué entró cada persona (hz:99e19f75:D14). */
const DETALLE_INCLUDE = {
  ...SESSION_INCLUDE,
  reservations: {
    ...SESSION_INCLUDE.reservations,
    select: { ...SESSION_INCLUDE.reservations.select, ...PARA_SABER_CON_QUE_ENTRO },
  },
  product: { select: { ...SESSION_INCLUDE.product.select, requireCreditForBooking: true } },
}
/** Tope de cada lista aparte (faltas, completadas): el total exacto va junto. */
const TOPE_APARTE = 500

/**
 * hz:0e9fdf20:D4 · A quién se le devuelve lo que pagó en línea si el negocio cancela la clase: a quien sigue en ella y a quien quedó en «No
 * asistió», porque la clase no existió. Lo que alguien ya retuvo, devolvió o descontó no se toca, ni a quien ya llegó.
 */
const seDevuelveAlCancelar = (venueId: string, classSessionId: string) =>
  ({
    venueId,
    classSessionId,
    status: { in: ['PENDING', 'CONFIRMED', 'NO_SHOW'] },
    depositStatus: 'PAID',
    depositProcessorRef: { not: null },
    refundStatus: null,
    depositSettledAt: null,
  }) satisfies Prisma.ReservationWhereInput
const cuantoSeDevuelve = (citas: { depositAmount: Prisma.Decimal | null }[]) => ({
  count: citas.length,
  total: Prisma.Decimal.sum(0, ...citas.map(c => c.depositAmount ?? 0)),
})

export async function getClassSession(venueId: string, sessionId: string) {
  const session = await prisma.classSession.findFirst({
    where: { id: sessionId, venueId },
    include: DETALLE_INCLUDE,
  })
  if (!session) throw new NotFoundError('Sesión no encontrada')

  const enrolled = session.reservations.reduce((sum, r) => sum + r.partySize, 0)
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const passes = await passesForSessions(venueId, [session], venue?.timezone || 'America/Mexico_City')
  const visits = await passVisitsFor(venueId, session.reservations)
  // D4: las faltas van APARTE para «Sí llegó»; `reservations` y `enrolled` no cambian (las apps viejas cuentan con ellos).
  // Tope 500 + `noShowsTotal` exacto: el cupo de una clase no tiene máximo, así que si junta más faltas el cliente dice
  // «y N más» en vez de presentar una lista parcial como completa.
  // hz:99e19f75:D14: las «Completada» también van aparte, por lo mismo: antes desaparecían de su clase.
  // ponytail: sin página siguiente; si una clase junta más de 500 faltas, paginar aquí.
  const aparte = (status: 'NO_SHOW' | 'COMPLETED') => {
    const where = { venueId, classSessionId: sessionId, status }
    return Promise.all([
      prisma.reservation.findMany({
        where,
        select: {
          id: true,
          confirmationCode: true,
          partySize: true,
          guestName: true,
          guestPhone: true,
          customer: { select: { id: true, firstName: true, lastName: true, phone: true } },
          noShowAt: true,
          status: true,
          aggregatorBooking: { select: { id: true, provider: true } }, // falta de pase: se etiqueta y no lleva «Sí llegó»
          ...PARA_SABER_CON_QUE_ENTRO,
        },
        orderBy: [status === 'NO_SHOW' ? { noShowAt: 'asc' } : { createdAt: 'asc' }, { id: 'asc' }],
        take: TOPE_APARTE,
      }),
      prisma.reservation.count({ where }),
    ])
  }
  const [[noShows, noShowsTotal], [completed, completedTotal], porDevolver] = await Promise.all([
    aparte('NO_SHOW'),
    aparte('COMPLETED'),
    prisma.reservation.groupBy({
      by: ['status'],
      where: seDevuelveAlCancelar(venueId, sessionId),
      _count: true,
      _sum: { depositAmount: true },
    }),
  ])
  const access = await conQueEntraron(venueId, [...session.reservations, ...noShows, ...completed], session.product)
  // El anticipo, el historial y la hora guardada sólo sirven para decidir `access` y `arrivedAt`: no salen en la respuesta.
  const conAccess = <R extends Prisma.ReservationGetPayload<{ select: typeof PARA_SABER_CON_QUE_ENTRO & { id: true } }>>({
    depositStatus: _s,
    depositAmount: _a,
    refundStatus: _f,
    depositSettledAt: _c,
    checkedInAt,
    statusLog,
    ...r
  }: R) => ({ ...r, arrivedAt: horaDeLlegada(checkedInAt, statusLog, session.endsAt), access: access.get(r.id)! })
  return {
    ...session,
    reservations: session.reservations.map(r => ({ ...conAccess(r), passVisit: visits.get(r.id) ?? null })),
    enrolled,
    available: session.capacity - enrolled,
    passes: passes?.get(session.id) ?? null,
    noShows: noShows.map(conAccess),
    noShowsTotal,
    completed: completed.map(conAccess),
    completedTotal,
    // Lo que dice la ventana antes de cancelar la clase: el panel no lo cuenta, su lista puede estar vieja.
    cancelRefunds: {
      count: porDevolver.reduce((n, g) => n + g._count, 0),
      total: Prisma.Decimal.sum(0, ...porDevolver.map(g => g._sum.depositAmount ?? 0)),
      noShowCount: porDevolver.find(g => g.status === 'NO_SHOW')?._count ?? 0,
    },
  }
}

// ---- Create ----

async function loadActiveClassStaffMembership(tx: Prisma.TransactionClient, venueId: string, staffId: string) {
  return tx.staffVenue.findFirst({
    where: { venueId, staffId, active: true, staff: { active: true } },
    select: {
      id: true,
      venue: { select: { organizationId: true } },
    },
  })
}

/** hz:3b3000c9:D4: mientras se programa la clase nadie le cambia el tipo; si lo acaban de cambiar, la transacción se repite y ya lo ve. */
const tomarElProducto = (tx: Prisma.TransactionClient, venueId: string, productId: string) =>
  tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${productId} AND "venueId" = ${venueId} FOR SHARE`

export async function createClassSession(venueId: string, data: CreateClassSessionDto, createdById: string) {
  const { session, pushRowIds } = await withSerializableRetry(async tx => {
    await tomarElProducto(tx, venueId, data.productId)
    const product = await tx.product.findFirst({
      where: { id: data.productId, venueId },
      select: { id: true, type: true, maxParticipants: true },
    })
    if (!product) throw new NotFoundError('Producto no encontrado')
    if (product.type !== 'CLASS') throw new BadRequestError('El producto debe ser de tipo Clase')

    const startsAt = new Date(data.startsAt)
    const endsAt = new Date(data.endsAt)
    if (!Number.isFinite(startsAt.getTime()) || !Number.isFinite(endsAt.getTime()) || endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestError('La hora de inicio debe ser anterior a la hora de fin')
    }
    const duration = Math.round((endsAt.getTime() - startsAt.getTime()) / 60000)
    const checkedAt = new Date()

    // Reject scheduling in the past (small grace window for clock skew)
    if (startsAt.getTime() < checkedAt.getTime() - 60_000) {
      throw new BadRequestError('No se puede agendar una clase en el pasado')
    }

    if (data.assignedStaffId) {
      const staffVenue = await loadActiveClassStaffMembership(tx, venueId, data.assignedStaffId)
      if (!staffVenue) throw new BadRequestError('El staff asignado no pertenece a este negocio')
      await assertOrganizationStaffAvailability(tx, {
        organizationId: staffVenue.venue.organizationId,
        staffId: data.assignedStaffId,
        startsAt,
        endsAt,
        checkedAt,
      })
    }

    const session = await tx.classSession.create({
      data: {
        venueId,
        productId: data.productId,
        startsAt,
        endsAt,
        duration,
        capacity: data.capacity,
        assignedStaffId: data.assignedStaffId ?? null,
        // Pago por servicio (spec fase 3 §7.2): la coach con la que nace es la original y se le asignó ahora.
        originalStaffId: data.assignedStaffId ?? null,
        staffAssignedAt: data.assignedStaffId ? checkedAt : null,
        internalNotes: data.internalNotes ?? null,
        createdById,
      },
      include: SESSION_INCLUDE,
    })

    const targets = await resolveClassSessionPushTargets(tx, {
      venueId,
      assignedStaffId: session.assignedStaffId ?? null,
    })
    const pushRowIds =
      targets.length > 0
        ? await enqueuePush(tx, {
            source: { kind: 'class', classSessionId: session.id },
            venueId,
            operation: 'CREATE',
            targetConnectionIds: targets.map(t => t.id),
          })
        : []
    await enqueuePassSessionSync(tx, venueId, session.id)

    return { session, pushRowIds }
  })

  if (pushRowIds.length > 0) {
    publishPushNotification(pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after createClassSession (sweeper will retry)', {
        err,
        rowIds: pushRowIds,
        classSessionId: session.id,
      }),
    )
  }

  logAction({
    staffId: createdById,
    venueId,
    action: 'CLASS_SESSION_CREATED',
    entity: 'ClassSession',
    entityId: session.id,
  })

  return session
}

// ---- Bulk create (recurring) ----

const MAX_BULK_OCCURRENCES = 104 // ~2 years of weekly classes

interface BulkClassSessionInstance {
  startsAt: Date
  endsAt: Date
  duration: number
  localDate: string
}

function expandBulkClassSessionInstances(
  data: CreateClassSessionBulkDto,
  venueTimezone: string,
  checkedAt: Date,
): BulkClassSessionInstance[] {
  const weekdaySet = new Set(data.weekdays)
  const startCursor = DateTime.fromISO(data.startDate, { zone: venueTimezone })
  if (!startCursor.isValid) throw new BadRequestError('startDate inválida')
  const endCursor = data.endDate ? DateTime.fromISO(data.endDate, { zone: venueTimezone }) : null
  if (data.endDate && (!endCursor || !endCursor.isValid)) throw new BadRequestError('endDate inválida')

  // Luxon weekday: 1=Mon..7=Sun. Our schema uses JS convention 0=Sun..6=Sat — translate.
  const luxonWeekday = (jsDay: number) => (jsDay === 0 ? 7 : jsDay)
  const wantedLuxonWeekdays = new Set(Array.from(weekdaySet).map(luxonWeekday))
  const instances: BulkClassSessionInstance[] = []
  let cursor = startCursor
  let occurrencesCreated = 0
  const cap = data.occurrences ?? MAX_BULK_OCCURRENCES
  const hardLimit = endCursor ? Math.ceil(endCursor.diff(startCursor, 'days').days) + 7 : MAX_BULK_OCCURRENCES * 7

  for (let index = 0; index < hardLimit && occurrencesCreated < cap; index += 1) {
    if (endCursor && cursor > endCursor) break
    if (wantedLuxonWeekdays.has(cursor.weekday)) {
      const localDate = cursor.toISODate()!
      const startsAt = fromZonedTime(`${localDate}T${data.startTime}:00`, venueTimezone)
      const endsAt = fromZonedTime(`${localDate}T${data.endTime}:00`, venueTimezone)
      const duration = Math.round((endsAt.getTime() - startsAt.getTime()) / 60000)
      // Skip past instances silently — useful when startDate is today and weekdays
      // include today but we already passed the time.
      if (startsAt.getTime() >= checkedAt.getTime() - 60_000) {
        instances.push({ startsAt, endsAt, duration, localDate })
        occurrencesCreated += 1
      }
    }
    cursor = cursor.plus({ days: 1 })
  }

  if (instances.length === 0) {
    throw new BadRequestError('La regla de recurrencia no genera ninguna sesión válida')
  }
  return instances
}

function assertNoInternalClassSessionOverlaps(instances: BulkClassSessionInstance[]): void {
  const ordered = [...instances].sort((left, right) => left.startsAt.getTime() - right.startsAt.getTime())
  let maxEndSoFar = ordered[0]?.endsAt.getTime() ?? Number.NEGATIVE_INFINITY

  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].startsAt.getTime() < maxEndSoFar) {
      throw new BadRequestError('La regla de recurrencia genera sesiones traslapadas')
    }
    maxEndSoFar = Math.max(maxEndSoFar, ordered[index].endsAt.getTime())
  }
}

export async function createClassSessionsBulk(
  venueId: string,
  data: CreateClassSessionBulkDto,
  createdById: string,
  venueTimezone: string,
) {
  const { created, pushRowIds, skipped } = await withSerializableRetry(async tx => {
    await tomarElProducto(tx, venueId, data.productId)
    const product = await tx.product.findFirst({
      where: { id: data.productId, venueId },
      select: { id: true, type: true },
    })
    if (!product) throw new NotFoundError('Producto no encontrado')
    if (product.type !== 'CLASS') throw new BadRequestError('El producto debe ser de tipo Clase')

    let organizationId: string | null = null
    if (data.assignedStaffId) {
      const staffVenue = await loadActiveClassStaffMembership(tx, venueId, data.assignedStaffId)
      if (!staffVenue) throw new BadRequestError('El staff asignado no pertenece a este negocio')
      organizationId = staffVenue.venue.organizationId
    }
    const checkedAt = new Date()

    // Expand recurrence within every retry so the time filter, occurrence cap,
    // and derived query envelope all reflect the attempt's current clock.
    // Date arithmetic stays in the venue's local timezone via Luxon.
    const instances = expandBulkClassSessionInstances(data, venueTimezone, checkedAt)
    const allStarts = instances.map(instance => instance.startsAt)
    const earliest = new Date(Math.min(...allStarts.map(value => value.getTime())))
    const latest = new Date(Math.max(...allStarts.map(value => value.getTime())))

    const existing = await tx.classSession.findMany({
      where: {
        venueId,
        productId: data.productId,
        startsAt: { gte: earliest, lte: latest },
      },
      select: { startsAt: true },
    })
    const existingTimestamps = new Set(existing.map(row => row.startsAt.getTime()))
    const toCreate = instances.filter(instance => !existingTimestamps.has(instance.startsAt.getTime()))
    const skipped = instances.length - toCreate.length

    for (const instance of toCreate) {
      if (
        !Number.isFinite(instance.startsAt.getTime()) ||
        !Number.isFinite(instance.endsAt.getTime()) ||
        instance.endsAt.getTime() <= instance.startsAt.getTime()
      ) {
        throw new BadRequestError('La hora de inicio debe ser anterior a la hora de fin')
      }
    }
    assertNoInternalClassSessionOverlaps(toCreate)

    if (data.assignedStaffId && organizationId) {
      for (const instance of toCreate) {
        await assertOrganizationStaffAvailability(tx, {
          organizationId,
          staffId: data.assignedStaffId,
          startsAt: instance.startsAt,
          endsAt: instance.endsAt,
          checkedAt,
        })
      }
    }

    const created: { id: string; startsAt: Date; endsAt: Date }[] = []
    for (const i of toCreate) {
      const row = await tx.classSession.create({
        data: {
          venueId,
          productId: data.productId,
          startsAt: i.startsAt,
          endsAt: i.endsAt,
          duration: i.duration,
          capacity: data.capacity,
          assignedStaffId: data.assignedStaffId ?? null,
          originalStaffId: data.assignedStaffId ?? null,
          staffAssignedAt: data.assignedStaffId ? checkedAt : null,
          internalNotes: data.internalNotes ?? null,
          createdById,
        },
        select: { id: true, startsAt: true, endsAt: true },
      })
      created.push(row)
    }

    // Resolve targets ONCE — same venue + same instructor for the whole batch.
    const targets = await resolveClassSessionPushTargets(tx, {
      venueId,
      assignedStaffId: data.assignedStaffId ?? null,
    })
    const pushRowIds: string[] = []
    if (targets.length > 0) {
      for (const row of created) {
        const ids = await enqueuePush(tx, {
          source: { kind: 'class', classSessionId: row.id },
          venueId,
          operation: 'CREATE',
          targetConnectionIds: targets.map(t => t.id),
        })
        pushRowIds.push(...ids)
      }
    }
    for (const row of created) await enqueuePassSessionSync(tx, venueId, row.id)

    return { created, pushRowIds, skipped }
  })

  if (pushRowIds.length > 0) {
    publishPushNotification(pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after createClassSessionsBulk (sweeper will retry)', {
        err,
        rowIds: pushRowIds,
        productId: data.productId,
      }),
    )
  }

  logAction({
    staffId: createdById,
    venueId,
    action: 'CLASS_SESSION_BULK_CREATED',
    entity: 'ClassSession',
    entityId: data.productId,
    data: { created: created.length, skipped, weekdays: data.weekdays },
  })

  return { created, count: created.length, skipped }
}

// ---- Update ----

interface LockedClassSessionRow {
  id: string
  startsAt: Date
  endsAt: Date
  status: string
  assignedStaffId: string | null
  originalStaffId: string | null
}

// D1: mover toma la clase y luego sus reservas; cancelar un lugar las toma al revés (con Google Calendar). Si Postgres elige a la
// edición como la que pierde el bloqueo mutuo, se repite entera (dentro de la transacción sólo hay escrituras a la base).
const SI_SE_TRABA_SE_REPITE = { reintentarInterbloqueo: true, etiqueta: 'updateClassSession' } as const

export async function updateClassSession(venueId: string, sessionId: string, data: UpdateClassSessionDto, actorStaffId?: string) {
  const { updated, pushRowIds, antes, movidas, checkedAt, seMovioUnaClaseFutura, copias } = await withSerializableRetry(async tx => {
    const sessions = await tx.$queryRaw<LockedClassSessionRow[]>(Prisma.sql`
      SELECT id, "startsAt", "endsAt", status, "assignedStaffId", "originalStaffId"
      FROM "ClassSession"
      WHERE id = ${sessionId}
        AND "venueId" = ${venueId}
      FOR UPDATE
    `)
    const checkedAt = new Date()
    if (sessions.length === 0) throw new NotFoundError('Sesión no encontrada')
    const session = sessions[0]
    if (session.status === 'CANCELLED') throw new BadRequestError('No se puede modificar una sesión cancelada')

    // If reducing capacity, ensure it doesn't go below current enrollment.
    if (data.capacity !== undefined) {
      const enrolled = await tx.reservation.aggregate({
        where: { classSessionId: sessionId, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
        _sum: { partySize: true },
      })
      const currentEnrolled = enrolled._sum.partySize ?? 0
      if (data.capacity < currentEnrolled) {
        throw new BadRequestError(`No se puede reducir la capacidad a ${data.capacity} — hay ${currentEnrolled} asistentes inscritos`)
      }
    }

    const effectiveStartsAt = data.startsAt !== undefined ? new Date(data.startsAt) : session.startsAt
    const effectiveEndsAt = data.endsAt !== undefined ? new Date(data.endsAt) : session.endsAt
    if (
      !Number.isFinite(effectiveStartsAt.getTime()) ||
      !Number.isFinite(effectiveEndsAt.getTime()) ||
      effectiveEndsAt.getTime() <= effectiveStartsAt.getTime()
    ) {
      throw new BadRequestError('La hora de inicio debe ser anterior a la hora de fin')
    }

    // D1: una clase que aún no empieza no se manda al pasado con reservas vivas (una fecha mal capturada): sus reservas se irían
    // con ella y el «No Show» automático las marcaría. Corregir la hora de una clase que ya empezó sí se puede.
    if (
      session.startsAt.getTime() > checkedAt.getTime() &&
      effectiveStartsAt.getTime() <= checkedAt.getTime() &&
      (await tx.reservation.count({ where: { venueId, classSessionId: sessionId, status: { in: ['PENDING', 'CONFIRMED'] } } })) > 0
    ) {
      throw new BadRequestError('Esa fecha y hora ya pasó: una clase con reservas no se puede mover al pasado. Revisa la fecha.')
    }

    const hasStaffUpdate = 'assignedStaffId' in data
    const effectiveStaffId = hasStaffUpdate ? (data.assignedStaffId ?? null) : session.assignedStaffId
    const commitmentChanged =
      effectiveStartsAt.getTime() !== session.startsAt.getTime() ||
      effectiveEndsAt.getTime() !== session.endsAt.getTime() ||
      effectiveStaffId !== session.assignedStaffId

    if (commitmentChanged && effectiveStaffId) {
      const staffVenue = await loadActiveClassStaffMembership(tx, venueId, effectiveStaffId)
      if (!staffVenue) throw new BadRequestError('El staff asignado no pertenece a este negocio')
      await assertOrganizationStaffAvailability(tx, {
        organizationId: staffVenue.venue.organizationId,
        staffId: effectiveStaffId,
        startsAt: effectiveStartsAt,
        endsAt: effectiveEndsAt,
        checkedAt,
        excludeClassSessionId: sessionId,
      })
    }

    const updateData: {
      startsAt?: Date
      endsAt?: Date
      duration?: number
      capacity?: number
      assignedStaffId?: string | null
      originalStaffId?: string
      staffAssignedAt?: Date
      internalNotes?: string | null
    } = {}
    if (data.startsAt !== undefined) updateData.startsAt = effectiveStartsAt
    if (data.endsAt !== undefined) updateData.endsAt = effectiveEndsAt
    if (data.startsAt !== undefined || data.endsAt !== undefined) {
      updateData.duration = Math.round((effectiveEndsAt.getTime() - effectiveStartsAt.getTime()) / 60000)
    }
    if (data.capacity !== undefined) updateData.capacity = data.capacity
    if (hasStaffUpdate) {
      updateData.assignedStaffId = effectiveStaffId
      // Spec fase 3 §7.2: cambiar a ALGUIEN (no a nadie) renueva la asignación; la original se fija una sola vez y es
      // la PRIMERA coach que tuvo la clase (si faltara la estampa, la que tenía antes de este cambio), nunca la que llega.
      if (effectiveStaffId && effectiveStaffId !== session.assignedStaffId) {
        updateData.staffAssignedAt = checkedAt
        if (!session.originalStaffId) updateData.originalStaffId = session.assignedStaffId ?? effectiveStaffId
      }
    }
    if ('internalNotes' in data) updateData.internalNotes = data.internalNotes ?? null

    const updated = await tx.classSession.update({
      where: { id: sessionId },
      data: updateData,
      include: SESSION_INCLUDE,
    })

    // D1 (hz:6ecaa6e1:D1): las reservas de una clase copian su hora al nacer. Si la clase se mueve, se mueven con ella; si no, la
    // liga («Cambiar horario» y su plazo), los recordatorios y el «No Show» automático usarían la hora vieja.
    let movidas: { id: string }[] = []
    // Si ya había empezado (la coach llegó tarde), quien reservó en una copia está ahí: no se le cancela.
    const cambioLaHora = updated.startsAt.getTime() !== session.startsAt.getTime() && session.startsAt.getTime() > checkedAt.getTime()
    const copias = cambioLaHora ? await cancelCopiesOfMovedClass(tx, venueId, sessionId, checkedAt) : []
    // Decisión A del founder (8-dic): CUALQUIER cambio de la hora de inicio que deje la clase por venir cuenta, aunque ya hubiera
    // empezado (RECEPCIÓN la corrió porque la coach no llegó): la clienta se entera y cancelar no le cuesta hasta la hora nueva.
    // Antes también se exigía que la hora vieja fuera futura (Codex r2 #2); eso abría carreras con una cancelación en curso y
    // con dos ediciones seguidas (Codex r4 #2 y #4).
    const seMovioUnaClaseFutura =
      updated.startsAt.getTime() !== session.startsAt.getTime() && updated.startsAt.getTime() > checkedAt.getTime()
    if (updated.startsAt.getTime() !== session.startsAt.getTime() || updated.endsAt.getTime() !== session.endsAt.getTime()) {
      try {
        movidas = await tx.reservation.updateManyAndReturn({
          // Sólo las vivas: la cancelada, la «No Show» y la completada conservan su hora (su historial y los reportes por día).
          where: { venueId, classSessionId: sessionId, status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] } },
          data: {
            startsAt: updated.startsAt,
            endsAt: updated.endsAt,
            blockedEndsAt: updated.endsAt,
            duration: updated.duration,
            // hz:6ecaa6e1:D2: el ESTUDIO cambió la hora de inicio de una clase ya reservada: cancelarla o cambiarla ya no le cuesta
            // a la clienta hasta que empiece (`politicaDeCancelacionDeLaReserva`). Cambiar sólo el fin no cuenta, ni pasar la
            // hora a una que ya pasó (Codex r1 #4): eso BORRA la marca anterior y su aviso pendiente ya no sale.
            ...(seMovioUnaClaseFutura
              ? { classTimeChangedAt: checkedAt }
              : updated.startsAt.getTime() !== session.startsAt.getTime()
                ? { classTimeChangedAt: null }
                : {}),
          },
          select: { id: true },
        })
      } catch (e) {
        // Una reserva con staff o mesa asignados que a esa hora ya tienen otra cita: el EXCLUDE de Reservation (23P01) es un 409
        // claro y la clase no se mueve (la transacción entera se revierte), nunca un 500.
        const x = e as { code?: string; meta?: { code?: string }; message?: string } | null
        if (x?.code === '23P01' || x?.meta?.code === '23P01' || /23P01|no_overlap/.test(String(x?.message ?? '')))
          throw new ConflictError(
            'No se puede mover la clase: una de sus reservas tiene personal o mesa asignados que ya tiene otra cita a esa hora. Cambia esa reserva o elige otra hora.',
            'CLASE_CHOCA_CON_RESERVA',
          )
        throw e
      }
    }
    // hz:79185340:D6: la vigencia desde la primera clase cuenta la hora de la CLASE, con todas sus reservas (también «No llegó», que no
    // se mueve arriba). Mover la clase es del estudio: no se frena aunque deje fuera otra reserva del periodo.
    if (updated.startsAt.getTime() !== session.startsAt.getTime()) {
      await recalcularVigenciaDeReservas(tx, { venueId, classSessionId: sessionId })
    }

    await writeLegacyActivityAuditTx(tx, {
      staffId: actorStaffId ?? null,
      venueId,
      action: 'CLASS_SESSION_UPDATED',
      entity: 'ClassSession',
      entityId: sessionId,
      data: {
        antes: {
          assignedStaffId: session.assignedStaffId,
          startsAt: session.startsAt.toISOString(),
          endsAt: session.endsAt.toISOString(),
        },
        despues: {
          assignedStaffId: updated.assignedStaffId ?? null,
          startsAt: updated.startsAt.toISOString(),
          endsAt: updated.endsAt.toISOString(),
        },
      },
    })

    const targets = await resolveClassSessionPushTargets(tx, {
      venueId,
      assignedStaffId: updated.assignedStaffId ?? null,
    })
    const pushRowIds =
      targets.length > 0
        ? await enqueuePush(tx, {
            source: { kind: 'class', classSessionId: updated.id },
            venueId,
            operation: 'UPDATE',
            targetConnectionIds: targets.map(t => t.id),
          })
        : []
    await enqueuePassSessionSync(tx, venueId, updated.id)

    return { updated, pushRowIds, antes: session.startsAt, movidas, checkedAt, seMovioUnaClaseFutura, copias }
  }, SI_SE_TRABA_SE_REPITE)

  trailRescheduledCopies(copias)
  // hz:6ecaa6e1:D2: si el estudio cambió la HORA de inicio de una clase que todavía no empieza, cada clienta confirmada recibe el
  // aviso (correo y WhatsApp) con la hora de antes y la nueva. Ya guardado y sin esperarlo: un aviso que falla no deshace el cambio.
  // Lleva la marca de ESTA edición: si otra la vuelve a mover, este aviso ya no sale (Codex r1 #2).
  if (seMovioUnaClaseFutura) {
    void avisarClaseMovida({ venueId, reservationIds: movidas.map(r => r.id), antes, nueva: updated.startsAt, marca: checkedAt })
  }

  if (pushRowIds.length > 0) {
    publishPushNotification(pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after updateClassSession (sweeper will retry)', {
        err,
        rowIds: pushRowIds,
        classSessionId: updated.id,
      }),
    )
  }

  return updated
}

// ---- Cancel ----

export async function cancelClassSession(venueId: string, sessionId: string, actorStaffId?: string) {
  const session = await prisma.classSession.findFirst({ where: { id: sessionId, venueId } })
  if (!session) throw new NotFoundError('Sesión no encontrada')
  // Codex r8 A#8 (como D1 «B · Como Stripe»): repetir «Cancelar clase» tras perder la respuesta contesta lo que hay, sin tocar nada.
  if (session.status === 'CANCELLED') {
    const yaCancelada = await prisma.classSession.findUniqueOrThrow({ where: { id: sessionId }, include: SESSION_INCLUDE })
    return { ...yaCancelada, depositRefunds: cuantoSeDevuelve([]) }
  }

  const { refundCreditsForReservation } = await import('./creditPack.public.service')
  const { cancelled, pushRowIds, porDevolver, canceladasIds, porPagar } = await prisma.$transaction(
    async tx => {
      // Reclamar la transición (spec fase 3 §7.2): sólo UNA solicitud pasa la clase a CANCELLED y su instante es el que queda.
      // Otra que llegó a la vez espera el candado de la fila, ya no cumple la condición y contesta la clase cancelada sin tocar nada.
      const now = new Date()
      const reclamadas = await tx.$executeRaw`
      UPDATE "ClassSession"
      SET status = 'CANCELLED', "cancelledAt" = ${utcTs(now)}, "updatedAt" = ${utcTs(now)}
      WHERE id = ${sessionId} AND "venueId" = ${venueId} AND status <> 'CANCELLED'`
      if (reclamadas === 0) {
        return {
          cancelled: await tx.classSession.findUniqueOrThrow({ where: { id: sessionId }, include: SESSION_INCLUDE }),
          pushRowIds: [] as string[],
          porDevolver: [] as Pick<Reservation, 'id' | 'status' | 'depositAmount'>[],
          canceladasIds: [] as string[],
          porPagar: [] as ReservaConLiga[],
        }
      }

      // hz:ea4f509b:D2 (Codex r9 #2): se apartan, en orden y después de la clase, las reservas que se cancelan Y las vencidas que un
      // pago tardío podría revivir (`registrarCobroDelDeposito`, que aparta la misma reserva y lee la clase después). Si el pago la
      // revivió antes de este candado, la escritura de abajo (otra sentencia: ve lo ya confirmado) la cancela con su devolución.
      // hz:0e9fdf20:D4: también las de «No asistió» con dinero pagado, que se devuelven sin cambiar de estado. D5: y las que tiene el
      // banco, o que él ya regresó: si la revisión las está volviendo a «pagada» en este momento, o las ve pagadas esta cancelación o ella
      // ve la clase cancelada.
      await tx.$queryRaw`
        SELECT id FROM "Reservation"
         WHERE "classSessionId" = ${sessionId}
           AND (status IN ('PENDING', 'CONFIRMED') OR (status = 'CANCELLED' AND "depositStatus" = 'EXPIRED')
                OR (status = 'NO_SHOW' AND ("depositStatus" IN ('PAID', 'DISPUTED') OR ("depositStatus" = 'REFUNDED' AND "refundStatus" IS NULL))))
         ORDER BY id
           FOR UPDATE`

      // hz:ea4f509b:D2 (dirección A): la devolución del depósito ya pagado queda pedida con la cancelación (el negocio canceló: nunca
      // se retiene). La hace su único dueño: el intento de abajo y, si el proceso muere antes, el reintento de la conciliación.
      // hz:0e9fdf20:D4: en una sola escritura y no con `decidirDeposito`: aquí nadie elige, y fila por fila alargaría una transacción que
      // no se repite.
      const porDevolver = await tx.reservation.updateManyAndReturn({
        where: seDevuelveAlCancelar(venueId, sessionId),
        data: devolucionPedida(now),
        select: { id: true, status: true, depositAmount: true },
      })

      // Cancel all active reservations for this session
      const motivo = 'Sesión cancelada por el negocio'
      const canceladas = await tx.reservation.updateManyAndReturn({
        where: {
          classSessionId: sessionId,
          status: { in: ['PENDING', 'CONFIRMED'] },
        },
        data: {
          status: 'CANCELLED',
          cancelledAt: now,
          cancelledBy: 'SYSTEM',
          cancellationReason: motivo,
        },
        select: { id: true, venueId: true, depositStatus: true, checkoutSessionId: true, ecommerceMerchantId: true },
      })
      // hz:ea4f509b:D2 (Codex r12 #5): el «Historial» de cada asistente suma el mismo evento que la cancelación de una sola
      // ({ status, at, by, reason }), en una sola sentencia y dentro de esta transacción. Codex r13 #5: `at` es la hora de escribirlo
      // (`clock_timestamp()`, ya con los candados tomados), en el mismo formato ISO que el resto del historial; la de antes de esperar
      // los candados podía quedar antes de una confirmación que se hizo durante esa espera.
      if (canceladas.length > 0) {
        await tx.$executeRaw`
          UPDATE "Reservation"
             SET "statusLog" = (CASE WHEN jsonb_typeof("statusLog") = 'array' THEN "statusLog" ELSE '[]'::jsonb END)
                 || jsonb_build_array(jsonb_build_object('status', 'CANCELLED',
                                                         'at', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
                                                         'by', ${actorStaffId ?? null}::text, 'reason', ${motivo}::text))
           WHERE id IN (${Prisma.join(canceladas.map(r => r.id))})`
      }

      // hz:0e9fdf20:D1: el anticipo que pidió el personal y nadie abrió a pagar no tiene liga que venza: se cierra aquí.
      await tx.reservation.updateMany({
        where: {
          id: { in: canceladas.map(r => r.id) },
          venueId,
          depositStatus: 'PENDING',
          depositRequestedAt: { not: null },
          checkoutSessionId: null,
        },
        data: { depositStatus: 'EXPIRED' },
      })

      // Canceló el negocio, no la clienta: cada quien recupera su clase aunque la política diga otra cosa, y dentro de esta
      // transacción, para que un fallo deje la clase sin cancelar y se pueda reintentar (D14, 2-nov-2026).
      // hz:433063d4:D18: los saldos y las compras de TODAS las reservas, antes de devolver la primera: reserva por reserva se cruzaban con
      // otra clase de las mismas clientas, y esta transacción no se reintenta. Las reservas ya van tomadas: no puede llegar otro canje.
      if (canceladas.length > 1) {
        const canjes = await tx.creditTransaction.findMany({
          where: { venueId, type: 'REDEEM', reservationId: { in: canceladas.map(r => r.id) } },
          select: { creditItemBalanceId: true },
          take: canceladas.length * 50, // una reserva tiene pocos canjes (uno por servicio); el tope sólo cuida la consulta
        })
        await bloquearSaldosYComprasPorId(
          tx,
          canjes.flatMap(c => c.creditItemBalanceId ?? []),
        )
      }
      let creditsRefunded = 0
      for (const reserva of canceladas) {
        const devolucion = await refundCreditsForReservation(
          {
            venueId,
            reservationId: reserva.id,
            startsAt: session.startsAt,
            policy: { creditRefundMode: 'ALWAYS', creditFreeRefundHoursBefore: 0, creditLateRefundPercent: 100 },
            reasonPrefix: 'Class cancelled by venue',
          },
          tx,
        )
        creditsRefunded += devolucion.creditsRefunded
      }

      const cancelled = await tx.classSession.findUniqueOrThrow({ where: { id: sessionId }, include: SESSION_INCLUDE })

      // ---- Google Calendar push outbox (Phase 2 — spec §14.3) ----
      // ONE CANCEL row per target connection — NOT one per attendee reservation.
      // Per-attendee reservations were bulk-cancelled above; they never had
      // their own pushed events (the class is the calendar entity).
      const targets = await resolveClassSessionPushTargets(tx, {
        venueId,
        assignedStaffId: cancelled.assignedStaffId ?? null,
      })
      let pushRowIds: string[] = []
      if (targets.length > 0) {
        const ahora = new Date()
        for (const target of targets) {
          const syncKey = buildSyncKey({
            kind: 'class',
            classSessionId: cancelled.id,
            connectionId: target.id,
          })
          await collapseSupersededOps(tx, syncKey, ahora)
        }
        pushRowIds = await enqueuePush(tx, {
          source: { kind: 'class', classSessionId: cancelled.id },
          venueId,
          operation: 'CANCEL',
          targetConnectionIds: targets.map(t => t.id),
        })
      }
      await enqueuePassSessionSync(tx, venueId, cancelled.id)
      await cancelCopiesOfCancelledClass(
        tx,
        venueId,
        cancelled.id,
        canceladas.map(r => r.id),
      )
      const { count, total } = cuantoSeDevuelve(porDevolver)
      // Con quién canceló y dentro de la transacción (spec fase 3 §7.2): una cancelación nunca queda sin su rastro.
      await writeLegacyActivityAuditTx(tx, {
        staffId: actorStaffId ?? null,
        venueId,
        action: 'CLASS_SESSION_CANCELLED',
        entity: 'ClassSession',
        entityId: sessionId,
        data: { cancelledAt: now.toISOString(), creditsRefunded, depositRefunds: { count, total: total.toFixed(2) } },
      })

      return {
        cancelled,
        pushRowIds,
        porDevolver,
        canceladasIds: canceladas.map(r => r.id),
        porPagar: canceladas.filter(r => r.depositStatus === 'PENDING'),
      }
    },
    // hz:ea4f509b:D2 (Codex r14 #3): un solo intento, y con la espera por conexión cabe en 32 s, menos que los 35 s que espera el panel:
    // nunca se guarda después de que RECEPCIÓN ya releyó la clase.
    { timeout: 30_000, maxWait: 2_000 },
  )

  // hz:6ecaa6e1:D2: cada clienta cuya reserva se canceló con la clase recibe el correo «canceló tu reservación». Ya guardado y
  // sin esperarlo: un aviso que falla no deshace la cancelación, y quien no espera dinero no espera a Stripe (Codex r1 #1).
  const conDevolucion = new Set(porDevolver.map(r => r.id))
  void avisarClaseCancelada({ venueId, reservationIds: canceladasIds.filter(id => !conDevolucion.has(id)) })
  // hz:fa9494ad:D1: el anticipo que seguía por pagar ya no se puede pagar: su liga se vence (sin esperar a Stripe), ANTES de esperar
  // las devoluciones de abajo (Codex r1 #1).
  vencerLigasAlCancelar(porPagar)

  // El depósito pasa por Stripe y no cabe en la transacción: la clase YA se canceló, un fallo aquí no puede contestar que no.
  // hz:0e9fdf20:D4: 10 s por intento. Si uno se los pasa, Stripe está mudo: los que faltan ya no se intentan ni se esperan (quedaron
  // pedidos y los termina el reintento de siempre). Un rechazo o un error que contesta no cuenta como mudo: sigue con el siguiente.
  let stripeMudo = false
  for (const { id, status } of porDevolver) {
    if (!stripeMudo)
      await conPlazo(devolverDepositoPedido(id, venueId), 10_000).catch(err => {
        stripeMudo = err instanceof PlazoAgotado
        logger.error(`❌ [RESERVATION DEPOSIT] Failed for reservation ${id} of cancelled class ${sessionId}`, err)
      })
    // Después de SU intento: si el banco no la aceptó, no se le promete. Quien quedó en «No asistió» no recibe el aviso de cancelar.
    if (status === 'NO_SHOW') void avisarDecisionDelDeposito({ venueId, reservationIds: [id] })
    else void avisarClaseCancelada({ venueId, reservationIds: [id] })
  }

  if (pushRowIds.length > 0) {
    publishPushNotification(pushRowIds).catch(err =>
      logger.warn('gcal push publish failed after cancelClassSession (sweeper will retry)', {
        err,
        rowIds: pushRowIds,
        classSessionId: cancelled.id,
      }),
    )
  }

  return { ...cancelled, depositRefunds: cuantoSeDevuelve(porDevolver) }
}

// ---- Add attendee ----

export async function addAttendee(venueId: string, sessionId: string, pedido: AddAttendeeDto, staffId: string) {
  const partySize = pedido.partySize ?? 1
  // Con llave, la ruta no cambia sola la ficha que se juntó con otra (`fichaJuntada.middleware.ts`).
  const data = { ...pedido, customerId: await idVigente(venueId, pedido.customerId) }

  // Validate customerId belongs to this venue; also derive guestName from the
  // Customer when the client sent only customerId (mobile "cliente existente").
  let guestName = data.guestName?.trim() || null
  if (data.customerId) {
    const customer = await prisma.customer.findFirst({
      where: { id: data.customerId, venueId },
      select: { id: true, firstName: true, lastName: true, active: true },
    })
    if (!customer) throw new BadRequestError('El cliente no pertenece a este negocio')
    // hz:575c6f3a:D1: una pantalla que se quedó con una clienta ya eliminada no la inscribe.
    if (customer.active === false) throw new ConflictError('Este cliente fue eliminado.', 'CUSTOMER_DELETED')
    if (!guestName) guestName = `${customer.firstName ?? ''} ${customer.lastName ?? ''}`.trim() || null
  }
  if (!guestName) throw new BadRequestError('Se requiere guestName o customerId')

  // Use serializable transaction to prevent race conditions on capacity
  const inscrita = await withSerializableRetry(
    async tx => {
      // Lock the ClassSession row and verify it exists + belongs to venue
      const session = await lockClassSession(tx, venueId, sessionId, 'Sesión no encontrada')
      if (data.customerId) await exigirClienteVivo(tx, venueId, data.customerId)

      if (session.status !== 'SCHEDULED') {
        throw new BadRequestError('Solo se pueden añadir asistentes a sesiones programadas')
      }

      // Sum enrolled from active reservations (under the ClassSession lock + SERIALIZABLE)
      const enrolled = await sumOccupiedSeats(tx, sessionId)

      if (enrolled + partySize > session.capacity) {
        throw new ConflictError(`Sin capacidad suficiente — disponibles: ${session.capacity - enrolled}, solicitadas: ${partySize}`)
      }

      const confirmationCode = generateConfirmationCode()

      // hz:99e19f75:D3: qué paquete paga (o por qué ninguno) se decide antes de que exista esta reserva; se descuenta después de crearla.
      const usarPaquete = data.usePackage
        ? await paqueteAlInscribir(tx, { venueId, customerId: data.customerId, clase: session, lugares: partySize }, data.addAnother)
        : null

      // Walk-in flow short-circuits: when `checkInImmediately` is true the
      // reservation arrives already-checked-in and we build the cashier Order
      // in the same TX (idempotent helper — see createOrderFromReservation).
      // Default behavior (flag absent) keeps the historical CONFIRMED-only
      // semantics so existing dashboards and online bookings are untouched.
      const targetStatus: ReservationStatus = data.checkInImmediately ? 'CHECKED_IN' : 'CONFIRMED'

      // Una sola hora del SERVIDOR para la llegada y la marca del sello (hz:ca384958:D4; la marca es su identidad, código r2 #2);
      // sin cliente no hay a quién sellar.
      const llegada = data.checkInImmediately ? new Date() : null
      const reservation = await tx.reservation.create({
        data: {
          venueId,
          confirmationCode,
          classSessionId: sessionId,
          productId: session.productId,
          startsAt: session.startsAt,
          endsAt: session.endsAt,
          // Clase: sin buffer post-servicio, el bloque coincide con la sesión.
          blockedEndsAt: session.endsAt,
          duration: session.duration,
          status: targetStatus,
          channel: 'DASHBOARD',
          guestName,
          guestPhone: data.guestPhone ?? null,
          guestEmail: data.guestEmail ?? null,
          partySize,
          specialRequests: data.specialRequests ?? null,
          customerId: data.customerId ?? null,
          createdById: staffId,
          confirmedAt: new Date(),
          checkedInAt: llegada,
          stampEligibleAt: llegada && data.customerId ? llegada : null,
          // La generación de la marca (código r3 #2): reserva nueva, primera marca.
          stampGeneration: 1,
          // Asistencia verificada (16-nov): quien la agrega ya llegada la marca «a mano» (cuenta para «sólo quien llegó»).
          ...(data.checkInImmediately ? { checkInMethod: 'STAFF' as const, checkedInByStaffId: staffId ?? null } : {}),
        },
        include: {
          customer: { select: { id: true, firstName: true, lastName: true } },
        },
      })

      // Antes de armar la cuenta de quien ya llegó: con la clase pagada, nace en $0.
      const packageUse: UsoDelPaquete | null = usarPaquete ? await usarPaquete(reservation) : null

      // ---- Google Calendar push outbox (Phase 2 — spec §14.2) ----
      // Roster changed → bump the class's event description. Debounced 30s so
      // the worker coalesces back-to-back attendee additions.
      const classMeta = await tx.classSession.findUnique({
        where: { id: sessionId },
        select: { assignedStaffId: true },
      })
      if (classMeta) {
        const classTargets = await resolveClassSessionPushTargets(tx, {
          venueId,
          assignedStaffId: classMeta.assignedStaffId ?? null,
        })
        if (classTargets.length > 0) {
          await enqueuePush(tx, {
            source: { kind: 'class', classSessionId: sessionId },
            venueId,
            operation: 'UPDATE_ROSTER',
            targetConnectionIds: classTargets.map(t => t.id),
            debounceUntil: new Date(Date.now() + 30_000),
          })
        }
      }
      await enqueuePassSessionSync(tx, venueId, sessionId)

      // Walk-in flow: build the cashier Order inline so the caller can deep-link
      // to PaymentFlowScreen with no extra navigation. Helper is idempotent and
      // gracefully returns null when the reservation has no productId — that
      // path only triggers if the ClassSession.productId points to a
      // soft-deleted product; we surface the warning rather than fail the TX.
      let orderId: string | null = null
      if (data.checkInImmediately) {
        const orderResult = await createOrderFromReservation(tx, {
          reservationId: reservation.id,
          venueId,
          createdByStaffId: staffId,
        })
        if (!orderResult) {
          logger.warn(
            `[addAttendee] Could not build Order from reservation ${reservation.id} ` +
              `(clase sin costo, o su producto ya no existe: productId=${session.productId}). Reservation is CHECKED_IN but uncharged.`,
          )
        }
        orderId = orderResult?.orderId ?? null
      }

      return { reservation, orderId, packageUse }
    },
    { reintentarInterbloqueo: true, etiqueta: 'addAttendee' },
  )

  // Igual que una cita (`createReservation`): sin esto, nadie sabía quién la inscribió (hz:dfe25992:D15).
  logAction({
    staffId,
    venueId,
    action: 'RESERVATION_CREATED',
    entity: 'Reservation',
    entityId: inscrita.reservation.id,
    data: { status: inscrita.reservation.status, confirmationCode: inscrita.reservation.confirmationCode },
  })
  return inscrita
}

// ---- Remove attendee ----

/**
 * Quitar a alguien de la lista de una clase ES cancelar su reserva: su clase del paquete y su depósito siguen la política del
 * negocio, dos peticiones a la vez no devuelven dos veces y queda a nombre de quien lo quitó (D10, 2-nov-2026). Antes escribía
 * CANCELLED por su cuenta y nada regresaba.
 */
export async function removeAttendee(
  venueId: string,
  sessionId: string,
  reservationId: string,
  staffId: string,
  deposit?: DecisionDelDeposito,
) {
  const reservation = await prisma.reservation.findFirst({
    where: { id: reservationId, venueId, classSessionId: sessionId },
  })
  if (!reservation) throw new NotFoundError('Asistente no encontrado en esta sesión')
  // Ya cancelada (una «×» repetida o la lista vieja de antes de un cambio de clase) sigue por cancelar: contesta «listo» o 409 con la
  // de hoy (hz:ea4f509b:D2, Codex r5 #2 y #4).
  if (['COMPLETED', 'NO_SHOW'].includes(reservation.status)) {
    throw new BadRequestError('Esta reservación ya no puede ser cancelada')
  }
  if (reservation.status === 'CHECKED_IN') throw new BadRequestError('Ya llegó a la clase: no se puede quitar.')

  return cancelReservation(venueId, reservationId, staffId, 'Quitado de la clase por el negocio', { deposit })
}
