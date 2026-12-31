import { Prisma, ReservationStatus } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '../../utils/prismaClient'
import { getDefaultOperatingHours, isStaffAware, type OperatingHours, type ReservationConfig } from './reservationSettings.service'
import { BadRequestError } from '../../errors/AppError'
import { otroDia, ratosDelDia } from '../reservation/ratoAbierto'
import {
  findEligibleStaffForDayWindows,
  findLegacyStaffAvailabilityForDayWindows,
  isLiveSlotHold,
} from './appointmentStaffAssignment.service'
import {
  applyBufferToEndsAt,
  conSuPreparacion,
  MAX_BOOKED_PRODUCTS,
  MAX_BUFFER_AFTER_MIN,
  resolveAppointmentBaseDurationIfAllAppointments,
  resolveBufferAfterMin,
  resolveCanonicalAppointmentDuration,
} from '../reservation/resolveAppointmentWindow'
import { cupoConMapa } from '@/services/reservation/classBooking.service'
import {
  alMaximo,
  esDeMesa,
  duraSuMesa,
  leerSalon,
  mesaEnLinea,
  mesaLibre,
  minutosAntesDeCerrar,
  minutosDeMesa,
  quedaLugar,
  recibeMesas,
  type Salon,
} from '../reservation/salonDeMesas'

// ==========================================
// AVAILABILITY ENGINE — Slot calculation + conflict detection
// ==========================================

export const ACTIVE_RESERVATION_STATUSES: ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN']
// Kept for internal back-compat with code in this file.
const ACTIVE_STATUSES = ACTIVE_RESERVATION_STATUSES

/**
 * Pacing floor for APPOINTMENTS_SERVICE. Tableless studios default pacingMax
 * to null in DB ("unlimited"), which is correct semantics for restaurants
 * (gated by table assignment) but wrong for 1:1 service venues. Floor to 1
 * unless the operator explicitly overrode it (e.g. 3 cabins → 3).
 *
 * `Math.max(1, ...)` clamps the explicit 0 / negative case defensively: a
 * value of 0 would otherwise make every slot unbookable forever.
 */
export function effectiveAppointmentPacing(pacingMaxFromSettings: number | null | undefined): number {
  const fromSettings = pacingMaxFromSettings ?? 1
  return Math.max(1, fromSettings)
}

/**
 * hz:bea1acdf:D2: cuántos lugares se ocupan A LA VEZ, como máximo, entre lo que toca un rato. Dos que van una después de la otra ocupan uno
 * solo, también si una acaba a las 11:00 y la otra empieza a las 11:00. Recibe sólo lo que toca el rato: lo que ya estaba al empezar sigue
 * ahí, así que el máximo siempre cae adentro.
 */
export function maximoALaVez(ocupan: { desde: Date; hasta: Date; lugares: number }[]): number {
  const cambios = ocupan
    .flatMap(o => [
      { hora: o.desde.getTime(), lugares: o.lugares },
      { hora: o.hasta.getTime(), lugares: -o.lugares },
    ])
    // A la misma hora, primero sale quien acaba.
    .sort((a, b) => a.hora - b.hora || a.lugares - b.lugares)
  let ahora = 0
  let maximo = 0
  for (const cambio of cambios) {
    ahora += cambio.lugares
    maximo = Math.max(maximo, ahora)
  }
  return maximo
}

/** Lo que una cita, un evento o un apartado de la lista le quita a la agenda: hasta el fin de su preparación, si la trae. */
const ocupa = (fila: { startsAt: Date; endsAt: Date; blockedEndsAt?: Date | null }, lugares = 1) => ({
  desde: fila.startsAt,
  hasta: fila.blockedEndsAt ?? fila.endsAt,
  lugares,
})

/**
 * Los apartados vivos que tocan [desde, hasta), para la lista de horas y para el cupo. `conPreparacion` (hz:bea1acdf:D1): cada uno ocupa
 * también la preparación de sus servicios, como la cita que va a ser.
 */
async function apartadosVivos(
  client: Prisma.TransactionClient | typeof prisma,
  args: {
    venueId: string
    desde: Date
    hasta: Date
    checkedAt: Date
    conPreparacion: boolean
    excludeHoldId?: string
    excludeReservationId?: string
  },
): Promise<{ startsAt: Date; endsAt: Date }[]> {
  const filas = await client.slotHold.findMany({
    where: {
      venueId: args.venueId,
      classSessionId: null,
      expiresAt: { gt: args.checkedAt },
      startsAt: { lt: args.hasta },
      endsAt: { gt: args.conPreparacion ? new Date(args.desde.getTime() - MAX_BUFFER_AFTER_MIN * 60_000) : args.desde },
      ...(args.excludeHoldId ? { id: { not: args.excludeHoldId } } : {}),
    },
    select: {
      startsAt: true,
      endsAt: true,
      expiresAt: true,
      productIds: true,
      heldForReservationId: true,
      heldForReservation: { select: { status: true, product: { select: { type: true } }, venue: { select: { type: true } } } },
      reservationCheckout: { select: { id: true } },
    },
  })
  // hz:bea1acdf:D2 y hz:dfe25992:D41: quien cambia de hora sólo su evento o su mesa no ocupa el lugar de una cita. Es de mesa si el giro
  // recibe mesas y ninguno de sus servicios es una cita, no sólo el primero.
  const sinCitaAlFrente = filas.filter(
    ({ heldForReservation: suya }) => recibeMesas(suya?.venue?.type) && suya?.product?.type !== 'APPOINTMENTS_SERVICE',
  )
  const servicios = [...new Set(sinCitaAlFrente.flatMap(hold => hold.productIds))]
  const citas = servicios.length
    ? await client.product.findMany({
        where: { venueId: args.venueId, id: { in: servicios }, type: 'APPOINTMENTS_SERVICE' },
        select: { id: true },
        take: servicios.length,
      })
    : []
  const deMesa = new Set(sinCitaAlFrente.filter(hold => !citas.some(cita => hold.productIds.includes(cita.id))))
  const vivos = filas.filter(
    hold =>
      hold.heldForReservation?.product?.type !== 'EVENT' &&
      !deMesa.has(hold) &&
      isLiveSlotHold(hold, args.checkedAt, args.excludeReservationId),
  )
  if (!args.conPreparacion) return vivos
  return (await conSuPreparacion(client, args.venueId, vivos)).filter(hold => hold.endsAt > args.desde)
}

/**
 * Counts active reservations + active slot-holds overlapping the given
 * [startsAt, endsAt) window for the appointment product space (i.e. excludes
 * class sessions; those have their own per-session capacity check).
 *
 * hz:bea1acdf:D2: cuenta los que coinciden A LA VEZ, no todos los que tocan el rato. `reservations + holds` es el máximo de citas y apartados
 * JUNTOS (`holds` es lo que los apartados le agregan al de las citas): sumar dos máximos hechos por separado contaría de más.
 *
 * Used by `createHold` and `createReservation` to enforce per-slot pacing
 * without duplicating the where-clause across files. Pass a transaction
 * client when running inside `prisma.$transaction(...)` so the count is
 * consistent with the surrounding lock.
 */
export async function countAppointmentOccupancy(
  client: Prisma.TransactionClient | typeof prisma,
  args: {
    venueId: string
    startsAt: Date
    endsAt: Date
    /**
     * hz:bea1acdf:D1: el fin con la preparación de esta cita. Lo pasa quien reserva en línea, y entonces también cuenta la preparación de las
     * demás. Sin él cuenta hasta el fin que ve la clienta: así siguen RECEPCIÓN y la IA, que deciden ellas si la encima.
     */
    blockedEndsAt?: Date
    excludeHoldId?: string
    excludeReservationId?: string
    checkedAt?: Date
  },
): Promise<{ reservations: number; holds: number }> {
  const checkedAt = args.checkedAt ?? new Date()
  const hasta = args.blockedEndsAt ?? args.endsAt
  const [filas, holds] = await Promise.all([
    client.reservation.groupBy({
      by: ['startsAt', 'endsAt', 'blockedEndsAt'],
      _count: true,
      where: {
        venueId: args.venueId,
        status: { in: ACTIVE_RESERVATION_STATUSES },
        classSessionId: null,
        product: { is: { type: 'APPOINTMENTS_SERVICE' } },
        startsAt: { lt: hasta },
        ...(args.blockedEndsAt ? { blockedEndsAt: { gt: args.startsAt } } : { endsAt: { gt: args.startsAt } }),
        // Reschedule: don't count the reservation being moved against its own
        // target slot (otherwise a pacing=1 venue blocks itself on an adjacent move).
        ...(args.excludeReservationId ? { id: { not: args.excludeReservationId } } : {}),
      },
    }),
    apartadosVivos(client, { ...args, desde: args.startsAt, hasta, checkedAt, conPreparacion: args.blockedEndsAt !== undefined }),
  ])
  const citas = filas.map(fila => ocupa({ ...fila, blockedEndsAt: args.blockedEndsAt && fila.blockedEndsAt }, fila._count))
  const reservations = maximoALaVez(citas)
  return { reservations, holds: maximoALaVez([...citas, ...holds.map(hold => ocupa(hold))]) - reservations }
}

export interface SlotOptions {
  duration?: number // minutes
  partySize?: number
  tableId?: string
  staffId?: string
  productId?: string
  productIds?: string[]
  includeFull?: boolean
  windowSemantics?: 'base'
  /** Server-owned reschedule duration. Never populate this from a public query. */
  fixedDurationMin?: number
  /**
   * Reschedule: exclude this reservation from per-slot occupancy so the customer
   * can move to an adjacent/overlapping slot without colliding with their own
   * current booking. Resolved server-side from the cancelSecret.
   */
  excludeReservationId?: string
  /**
   * D110: el aviso mínimo (`minNoticeMin`) y el máximo de días son reglas de las reservas EN LÍNEA (como Square: «Appointments
   * must be made in advance» vive en Online Booking). El panel lo pide para el personal, que sí puede agendar a quien llega
   * «ya». Lo que ya pasó se sigue escondiendo. Nunca se llena desde una consulta pública.
   */
  ignoreMinNotice?: boolean
  /**
   * hz:0ce0cab8:D9: «Crear cita» del panel sí puede agendar una hora que ya empezó (quien llegó sin cita), así que la pide con sus mesas
   * y su personal. Nunca se llena desde una consulta pública.
   */
  includePast?: boolean
  /**
   * hz:dfe25992:D33: con un horario que cierra después de la medianoche, la página de reservas pide la NOCHE completa del día (el viernes
   * trae hasta la 1:00 a. m. del sábado). Sin esto cada hora sale en su fecha verdadera: el POS y «Crear cita» del panel pegan la hora a la
   * fecha elegida, y con la noche completa guardarían la 1:00 a. m. un día antes.
   */
  serviceDay?: boolean

  /**
   * hz:dfe25992:D22: pregunta la CLIENTA (la página de reservas o su liga «Cambiar horario»), para un grupo de tantas personas. Sólo cambia
   * algo en una reserva de MESA: la hora sale si queda lugar para su grupo. Al personal se le dice qué mesas quedan, pero puede sentar de
   * más.
   *
   * hz:bea1acdf:D2: las personas de la reserva que se cambia de hora (desde la liga o en el panel), para el cupo de sus eventos. No es
   * `partySize`, que además filtra las mesas de una cita normal. Lo pone el controlador, nunca una consulta pública.
   */
  personasDeLaClienta?: number
}

export interface AvailableSlot {
  startsAt: Date
  endsAt: Date
  availableTables: { id: string; number: string; capacity: number }[]
  availableStaff: { id: string; firstName: string; lastName: string }[]
  available?: false
  reason?: 'FULL'
}

export interface ConflictResult {
  hasConflict: boolean
  conflicts: { id: string; confirmationCode: string; startsAt: Date; endsAt: Date; status: ReservationStatus }[]
}

/**
 * Generate available time slots for a given date.
 * Computed on-the-fly (no materialized slots).
 */
export async function getAvailableSlots(
  venueId: string,
  date: Date | string,
  options: SlotOptions,
  moduleConfig: any,
  venueTimezone: string = 'America/Mexico_City',
): Promise<AvailableSlot[]> {
  const checkedAt = new Date()
  const slotInterval = moduleConfig?.scheduling?.slotIntervalMin ?? 15
  const normalizedSettings = {
    ...moduleConfig,
    scheduling: { capacityMode: 'pacing', ...moduleConfig?.scheduling },
    publicBooking: { showStaffPicker: false, ...moduleConfig?.publicBooking },
  } as ReservationConfig
  const staffAware = isStaffAware(normalizedSettings)
  const legacyRescheduleStaffId =
    !staffAware && options.fixedDurationMin !== undefined && options.staffId !== undefined ? options.staffId : undefined
  const requestedProductIds = [
    ...new Set((options.productIds ?? (options.productId ? [options.productId] : [])).map(id => id.trim()).filter(Boolean)),
  ]
  let canonicalProductIds = requestedProductIds
  let defaultDuration: number
  let canonicalBufferAfterMin: number | undefined

  if (options.fixedDurationMin !== undefined) {
    if (!Number.isInteger(options.fixedDurationMin) || options.fixedDurationMin < 1 || options.fixedDurationMin > 1440) {
      throw new BadRequestError('La duración fija debe estar entre 1 y 1440 minutos')
    }
    defaultDuration = options.fixedDurationMin
  } else if (staffAware || options.windowSemantics === 'base') {
    const canonical = await resolveCanonicalAppointmentDuration(prisma, {
      venueId,
      productIds: requestedProductIds,
      settings: normalizedSettings,
    })
    canonicalProductIds = canonical.productIds
    canonicalBufferAfterMin = canonical.bufferAfterMin
    const advisoryDuration = options.duration ?? canonical.canonicalBaseDurationMin
    if (
      !Number.isInteger(advisoryDuration) ||
      advisoryDuration < 1 ||
      advisoryDuration > 1440 ||
      canonical.canonicalBaseDurationMin > 1440
    ) {
      throw new BadRequestError('La duración de la cita debe estar entre 1 y 1440 minutos')
    }
    defaultDuration = Math.max(canonical.canonicalBaseDurationMin, advisoryDuration)
  } else {
    // Camino legacy (venue sin staff-aware, cliente sin `windowSemantics`).
    // La duración que manda el cliente es una PISTA, no la verdad: el widget
    // suma en el navegador y un servicio sin duración le suma cero, así que
    // pedía 35 min para una cita que el catálogo dice que dura 2 h 5 min y
    // ofrecía horarios que en realidad no caben (Amaena, 2026-08-05). El
    // catálogo manda; si los productos no son servicios de cita, no cambia nada.
    const requested = options.duration ?? moduleConfig?.scheduling?.defaultDurationMin ?? 60
    const canonicalBaseMin = await resolveAppointmentBaseDurationIfAllAppointments(prisma, {
      venueId,
      productIds: requestedProductIds,
      settings: normalizedSettings,
    })
    defaultDuration = canonicalBaseMin === null ? requested : Math.max(requested, canonicalBaseMin)
  }
  // hz:dfe25992:D22: en un giro que recibe mesas, lo que no es una cita o clase suya pregunta por una MESA. A la CLIENTA, cuánto la
  // tendrá se lo dice el SERVIDOR y no su página, y la última hora que ve es una antes de cerrar. RECEPCIÓN ve también esas horas, aunque la
  // reserva que apunta acabe después del cierre.
  const tipo = (await prisma.venue.findUnique({ where: { id: venueId }, select: { type: true } }))?.type
  const conMesas = recibeMesas(tipo)
  const deMesa = conMesas && (await esDeMesa(prisma, venueId, requestedProductIds))
  // El panel también manda `personasDeLaClienta` al cambiar de hora un evento (hz:bea1acdf:D2), y ahí pregunta el personal.
  const clienta = options.ignoreMinNotice ? undefined : options.personasDeLaClienta
  const minutos = moduleConfig?.scheduling?.tableDurationMin
  const recibeEnLinea =
    conMesas &&
    (clienta !== undefined ||
      (normalizedSettings.publicBooking.enabled && !!(await mesaEnLinea(prisma, { id: venueId, type: tipo }, normalizedSettings))))
  let antesDeCerrar = defaultDuration
  if (deMesa && clienta !== undefined) {
    if (options.fixedDurationMin === undefined) defaultDuration = minutosDeMesa(minutos, clienta)
    antesDeCerrar = minutosAntesDeCerrar(duraSuMesa(defaultDuration, minutos, clienta))
  } else if (deMesa && recibeEnLinea) {
    antesDeCerrar = Math.min(defaultDuration, minutosAntesDeCerrar(minutosDeMesa(minutos, options.partySize ?? 1)))
  }

  const requestedBufferAfterMin =
    canonicalBufferAfterMin ?? (await resolveBufferAfterMin(prisma, { venueId, productIds: canonicalProductIds }))
  const onlineCapacityPercent = moduleConfig?.scheduling?.onlineCapacityPercent ?? 100
  const pacingMax = moduleConfig?.scheduling?.pacingMaxPerSlot ?? null

  const operatingHours: OperatingHours = moduleConfig?.operatingHours ?? getDefaultOperatingHours()
  const dateStr = resolveVenueCalendarDate(date, venueTimezone)
  // A la 1:00 a. m. del sábado sigue abierta la noche del viernes. Por fecha verdadera siempre cuenta; por noche, sólo si «hoy» ya es sábado.
  const cuentaLaNocheDeAyer = !options.serviceDay || dateStr === formatInTimeZone(checkedAt, venueTimezone, 'yyyy-MM-dd')
  const turnos = [
    ...(cuentaLaNocheDeAyer ? ratosDelDia(operatingHours, otroDia(dateStr, -1), venueTimezone) : []).map(rato => ({
      ...rato,
      entero: false,
    })),
    ...ratosDelDia(operatingHours, dateStr, venueTimezone).map(rato => ({ ...rato, entero: options.serviceDay === true })),
  ]

  // Un slot que ya no se puede reservar (pasado o dentro del aviso mínimo) no
  // debe OFRECERSE: antes solo createReservation lo validaba (422) y los
  // pickers mostraban horas imposibles que morían al confirmar.
  const minNoticeMin = options.ignoreMinNotice ? 0 : (moduleConfig?.scheduling?.minNoticeMin ?? 0)
  const earliestBookable = options.includePast ? new Date(0) : new Date(checkedAt.getTime() + minNoticeMin * 60000)
  // Y el último día, las horas de más tarde que ahora (`enforceBookingWindow` las rechaza al guardar).
  const maxDias = options.ignoreMinNotice ? 0 : (moduleConfig?.scheduling?.maxAdvanceDays ?? 0)
  const latestBookable = maxDias > 0 ? checkedAt.getTime() + maxDias * 86_400_000 : Infinity

  // For each time range, generate slot start times (converted to UTC)
  const slotStarts: Date[] = []
  for (const turno of turnos) {
    const cursor = new Date(turno.startsAt)
    while (cursor.getTime() + antesDeCerrar * 60000 <= turno.endsAt.getTime()) {
      if (cursor.getTime() >= earliestBookable.getTime() && cursor.getTime() <= latestBookable) {
        if (turno.entero || formatInTimeZone(cursor, venueTimezone, 'yyyy-MM-dd') === dateStr) slotStarts.push(new Date(cursor))
      }
      cursor.setTime(cursor.getTime() + slotInterval * 60000)
    }
  }

  if (slotStarts.length === 0) {
    return []
  }
  // Los turnos se guardan como se capturaron, y abajo el primero y el último son el inicio y el fin del día.
  slotStarts.sort((a, b) => a.getTime() - b.getTime())

  // Use the full operating hours range for the reservation query
  const dayStart = slotStarts[0]
  const dayEnd = new Date(slotStarts[slotStarts.length - 1].getTime() + defaultDuration * 60000)
  const dayBlockedEnd = applyBufferToEndsAt(dayEnd, requestedBufferAfterMin)

  // Get existing reservations for the date range
  const existingReservations = await prisma.reservation.findMany({
    where: {
      venueId,
      status: { in: ACTIVE_STATUSES },
      startsAt: { lt: dayBlockedEnd },
      // El BLOQUE de agenda, no el fin del servicio: una cita que terminó antes
      // del inicio del día pero cuyo tiempo de limpieza entra en él sigue
      // ocupando. Con buffer 0 `blockedEndsAt` === `endsAt`, así que este filtro
      // es idéntico al anterior para todo venue que no configure buffer.
      blockedEndsAt: { gt: dayStart },
      // Reschedule self-exclusion: the reservation being moved must not occupy
      // its own target slots (see SlotOptions.excludeReservationId).
      ...(options.excludeReservationId ? { id: { not: options.excludeReservationId } } : {}),
    },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      blockedEndsAt: true,
      tableId: true,
      assignedStaffId: true,
      productId: true,
      productIds: true,
      product: { select: { type: true } },
      partySize: true,
      status: true,
    },
  })

  // Una ficha de barra no se reserva (guardarla da 400 TAB_SLOT_NOT_ALLOWED): pedirla por id no ofrece horarios. Sin esto, el modo
  // anterior seguía ofreciendo horarios con la lista de mesas vacía.
  if (options.tableId && (await prisma.table.findFirst({ where: { id: options.tableId, venueId, isTabSlot: true }, select: { id: true } })))
    return []

  // Get tables and staff for availability
  const [tables, staff] = await Promise.all([
    // Las fichas de barra (cuentas con nombre) no se reservan: ni en la lista ni pidiéndolas por id (la rama de abajo filtra esta lista).
    prisma.table.findMany({
      where: { venueId, active: true, isTabSlot: false },
      select: { id: true, number: true, capacity: true },
      orderBy: { number: 'asc' },
    }),
    staffAware
      ? Promise.resolve([])
      : prisma.staff.findMany({
          where: {
            ...(legacyRescheduleStaffId !== undefined ? { id: legacyRescheduleStaffId, active: true } : {}),
            venues: { some: { venueId, active: true } },
          },
          select: { id: true, firstName: true, lastName: true },
        }),
  ])

  // hz:dfe25992:D22: una reserva en línea no trae mesa puesta, así que «libre» no es «nadie la tiene puesta» sino «se le puede dar sin
  // quitársela a nadie». Al personal se le enseñan mesas también al apuntar una cita.
  let salon: Salon | null = null
  if (conMesas && (deMesa || clienta === undefined)) {
    const enLinea = recibeEnLinea ? { minutos, ahora: checkedAt, personal: clienta === undefined } : undefined
    salon = await leerSalon(prisma, { venueId, timezone: venueTimezone, fecha: dateStr, sinContar: options.excludeReservationId, enLinea })
  }

  // hz:bea1acdf:D2: el cupo de cada evento que se pide, los mismos que revisa el guardado: todos, y si RECEPCIÓN crea, sólo el primero.
  const pedidos: { id: string; type: string; eventCapacity: number | null }[] = []
  let productType: string | null = null
  const leadProductId = options.productId ?? canonicalProductIds[0]
  if (leadProductId) {
    const product = await prisma.product.findFirst({
      where: { id: leadProductId, venueId },
      select: { eventCapacity: true, type: true },
    })
    productType = product?.type ?? null
    if (product) pedidos.push({ ...product, id: leadProductId })
    if (canonicalProductIds.length > 1 && !(options.ignoreMinNotice && options.fixedDurationMin === undefined)) {
      const otros = await prisma.product.findMany({
        where: { id: { in: canonicalProductIds.filter(id => id !== leadProductId) }, venueId },
        select: { id: true, eventCapacity: true, type: true },
        take: MAX_BOOKED_PRODUCTS,
      })
      pedidos.push(...otros)
    }
    // En línea, la cita ocupa su lugar aunque la clienta haya elegido antes el evento.
    if (!options.ignoreMinNotice && pedidos.some(p => p.type === 'APPOINTMENTS_SERVICE')) productType = 'APPOINTMENTS_SERVICE'
  }
  const cupos = pedidos.flatMap(({ id, type, eventCapacity }) =>
    eventCapacity && type !== 'APPOINTMENTS_SERVICE' ? [{ id, cupo: Math.floor((eventCapacity * onlineCapacityPercent) / 100) }] : [],
  )
  const personas = options.personasDeLaClienta ?? options.partySize ?? 1

  // Active slot holds for APPOINTMENTS_SERVICE — counted as soft-reservations
  // so a customer holding a slot via the Square countdown doesn't have it
  // offered to someone else mid-checkout. Classes already gate via
  // ClassSession.capacity, so we skip the lookup for them (and explicitly
  // filter classSessionId:null in case a future feature adds class-side
  // holds — those should not bleed into appointment availability).
  const isAppointment = productType === 'APPOINTMENTS_SERVICE' && !deMesa
  const activeHolds =
    isAppointment || staffAware
      ? await apartadosVivos(prisma, {
          venueId,
          desde: dayStart,
          hasta: dayBlockedEnd,
          checkedAt,
          excludeReservationId: options.excludeReservationId,
          // hz:bea1acdf:D1: al personal (panel y POS) le siguen saliendo las horas de antes: a él el cupo no le cuenta la preparación.
          conPreparacion: !options.ignoreMinNotice,
        })
      : []

  // External calendar busy blocks (Google Calendar et al.) — merged into the
  // same busy-intervals data structure the per-slot logic uses below.
  // Venue-master blocks always apply; staff-personal blocks only apply when
  // the caller asked for availability scoped to a specific staff member.
  const externalBlocks =
    staffAware || legacyRescheduleStaffId !== undefined
      ? []
      : await prisma.externalBusyBlock.findMany({
          where: {
            OR: [
              { venueId, startsAt: { lt: dayBlockedEnd }, endsAt: { gt: dayStart } },
              ...(options.staffId ? [{ staffId: options.staffId, startsAt: { lt: dayBlockedEnd }, endsAt: { gt: dayStart } }] : []),
            ],
          },
          select: { startsAt: true, endsAt: true, staffId: true, venueId: true },
        })

  const windows = slotStarts.map(startsAt => {
    const serviceEndsAt = new Date(startsAt.getTime() + defaultDuration * 60000)
    return { startsAt, serviceEndsAt, endsAt: applyBufferToEndsAt(serviceEndsAt, requestedBufferAfterMin) }
  })
  const eligibleStaffByWindow = staffAware
    ? await findEligibleStaffForDayWindows(prisma, {
        venueId,
        canonicalProductIds,
        windows,
        checkedAt,
        settings: normalizedSettings,
        requestedStaffId: options.staffId,
        excludeReservationId: options.excludeReservationId,
      })
    : null
  // hz:dfe25992:D38: sin agenda por personal, quién está libre se pregunta igual que al guardar: también cuentan sus reservas en otra
  // sucursal, sus clases, sus apartados y su calendario.
  const freeStaffByWindow = staffAware
    ? null
    : await findLegacyStaffAvailabilityForDayWindows(prisma, {
        venueId,
        staffIds: options.staffId ? [options.staffId] : staff.map(member => member.id),
        windows,
        checkedAt,
        excludeReservationId: options.excludeReservationId,
      })

  // Tableless studios (Mindform pattern) have NO resource model gating
  // concurrent appointments — the table-collision logic below is a no-op
  // when tables.length === 0, and pacingMax defaults to null. Without this
  // floor of 1, /availability happily offered the SAME slot to N customers
  // and the controller happily wrote N CONFIRMED reservations for it.
  // Table bookings keep null = unlimited here (hz:dfe25992:D22): the customer is
  // capped by the table count (`quedaLugar`, below); staff are not capped.
  // Venues can opt back to overbooking by setting an explicit
  // pacingMaxPerSlot (e.g. 3 for a studio with 3 cabins).
  const effectivePacing = staffAware
    ? (pacingMax ?? Number.POSITIVE_INFINITY)
    : isAppointment
      ? effectiveAppointmentPacing(pacingMax)
      : pacingMax

  // Evaluate each slot
  const availableSlots: AvailableSlot[] = []

  for (const [slotIndex, slotStart] of slotStarts.entries()) {
    const slotEnd = new Date(slotStart.getTime() + defaultDuration * 60000)
    const slotBlockedEnd = applyBufferToEndsAt(slotEnd, requestedBufferAfterMin)

    // Find reservations overlapping this slot
    // Solapamiento contra el BLOQUE de agenda de la cita existente (servicio +
    // su tiempo de limpieza), no contra la hora en que el cliente se va.
    // El `?? endsAt` es la red: una fila sin el dato sigue bloqueando al menos
    // su horario de servicio. Desaparecer del cálculo sería peor que no tener
    // buffer — dejaría vendible un horario realmente ocupado.
    const overlapping = existingReservations.filter(r => r.startsAt < slotBlockedEnd && (r.blockedEndsAt ?? r.endsAt) > slotStart)
    const overlappingHolds = activeHolds.filter(hold => hold.startsAt < slotBlockedEnd && hold.endsAt > slotStart)
    const overlappingAppointments = overlapping.filter(reservation => reservation.product?.type === 'APPOINTMENTS_SERVICE')

    // External calendar busy-block check — a single overlap fully blocks the
    // slot regardless of pacing/capacity (the venue or the requested staff
    // member is unavailable for the entire window). Staff-personal blocks are
    // only considered when the caller asked for a specific staff member;
    // venue-master blocks always apply.
    const overlappingExternal = externalBlocks.some(b => b.startsAt < slotBlockedEnd && b.endsAt > slotStart)
    const enEsteRato = { inicio: slotStart.getTime(), fin: slotBlockedEnd.getTime(), personas }
    if (overlappingExternal) {
      continue
    }
    // hz:dfe25992:D22: la hora que da la página también le sale a RECEPCIÓN, aunque la que ella apunta dure más que la mesa de la CLIENTA o no
    // haya mesa que ponerle: se guarda sin mesa, igual. Menos la que se cruza con un bloqueo de calendario (arriba): ésa no se deja guardar.
    const laDaLaPagina = () =>
      !!salon && deMesa && recibeEnLinea && clienta === undefined && quedaLugar(salon, pacingMax, { ...enEsteRato, fin: enEsteRato.inicio })

    // Pacing check: bookings + active holds that coincide in this slot (hz:bea1acdf:D2), not every one that touches it. El máximo nunca pasa
    // de la suma: sólo se calcula si la suma ya llenaría la hora.
    const tocan = isAppointment || staffAware ? [...overlappingAppointments, ...overlappingHolds] : overlapping
    const cuentaALaVez = isAppointment || staffAware || productType === 'EVENT'
    const pacingFull =
      salon && deMesa && !staffAware
        ? alMaximo(salon, pacingMax, enEsteRato)
        : effectivePacing !== null &&
          tocan.length >= effectivePacing &&
          (!cuentaALaVez || maximoALaVez(tocan.map(r => ocupa(r))) >= effectivePacing)
    if (!staffAware && pacingFull && !laDaLaPagina()) {
      continue
    }

    // Cupo de cada evento: personas, no reservas, y las que coinciden a la vez, como al guardar (`exigirCupoDeEventos`).
    const eventoLleno = cupos.some(({ id, cupo }) => {
      const delEvento = overlapping.filter(r => r.productId === id || r.productIds.includes(id))
      const llena = (lugares: number) => lugares + personas > cupo
      return llena(delEvento.reduce((n, r) => n + r.partySize, 0)) && llena(maximoALaVez(delEvento.map(r => ocupa(r, r.partySize))))
    })
    if (eventoLleno) continue

    // Table availability
    let slotAvailableTables = tables
    const bookedTableIds = new Set(overlapping.map(r => r.tableId).filter(Boolean))
    // Con el máximo lleno en todo su rato no hay mesa que dar, aunque sobren
    const estaLibre = (id: string) =>
      salon && deMesa ? !(recibeEnLinea && pacingFull) && mesaLibre(salon, id, enEsteRato) : !bookedTableIds.has(id)
    if (salon && clienta !== undefined) {
      if (!quedaLugar(salon, pacingMax, enEsteRato)) continue
      slotAvailableTables = [] // su página no enseña mesas
    } else if (options.tableId) {
      // Check specific table
      if (!estaLibre(options.tableId)) continue
      slotAvailableTables = tables.filter(
        table => table.id === options.tableId && (!staffAware || options.partySize === undefined || table.capacity >= options.partySize),
      )
      if (staffAware && slotAvailableTables.length === 0) continue
    } else if (options.partySize) {
      // Find tables with sufficient capacity that aren't booked
      slotAvailableTables = tables.filter(t => t.capacity >= (options.partySize ?? 1) && estaLibre(t.id))
      // Tableless businesses (e.g. studios) should still be able to reserve by product capacity. Y hz:dfe25992:D41: el masaje de un
      // hotel tampoco depende de las mesas de su restaurante.
      const pideMesa = deMesa || !conMesas
      if (pideMesa && tables.length > 0 && slotAvailableTables.length === 0 && !laDaLaPagina()) continue
    } else {
      // No specific table or party size — still filter out booked tables
      slotAvailableTables = tables.filter(t => estaLibre(t.id))
    }
    // La hora de una cita no depende de las mesas, pero tampoco se le enseña libre la que ya le toca a un grupo.
    if (salon && !deMesa) slotAvailableTables = slotAvailableTables.filter(t => mesaLibre(salon, t.id, enEsteRato))

    // Staff availability
    let slotAvailableStaff
    if (staffAware) {
      slotAvailableStaff = eligibleStaffByWindow?.[slotIndex] ?? []
      if (slotAvailableStaff.length === 0) continue
    } else {
      slotAvailableStaff = staff.filter(member => freeStaffByWindow?.[slotIndex].has(member.id))
      if (options.staffId && slotAvailableStaff.length === 0) continue
    }

    if (staffAware && pacingFull) {
      if (options.includeFull === true) {
        availableSlots.push({
          startsAt: slotStart,
          endsAt: slotEnd,
          availableTables: slotAvailableTables,
          availableStaff: slotAvailableStaff,
          available: false,
          reason: 'FULL',
        })
      }
      continue
    }

    availableSlots.push({
      startsAt: slotStart,
      endsAt: slotEnd,
      availableTables: slotAvailableTables,
      availableStaff: slotAvailableStaff,
    })
  }

  // Al atrasarse el reloj (frontera norte) la 1:30 pasa dos veces y quien elige sólo ve «1:30»: se ofrece una, la primera que esté libre.
  const porHora = new Map<string, AvailableSlot>()
  for (const slot of availableSlots) {
    const hora = formatInTimeZone(slot.startsAt, venueTimezone, "yyyy-MM-dd'T'HH:mm")
    const antes = porHora.get(hora)
    if (!antes || (antes.available === false && slot.available !== false)) porHora.set(hora, slot)
  }
  return [...porHora.values()]
}

/** La fecha del calendario del negocio; una fecha suelta («2027-01-16») ya lo es. */
function resolveVenueCalendarDate(date: Date | string, venueTimezone: string): string {
  const parsed = new Date(date)
  const suelta = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
  // JavaScript lee «2027-02-29» como el 1 de marzo.
  if (Number.isNaN(parsed.getTime()) || (suelta && parsed.toISOString().slice(0, 10) !== date)) {
    throw new BadRequestError('Fecha de disponibilidad inválida')
  }
  return suelta ? date : formatInTimeZone(parsed, venueTimezone, 'yyyy-MM-dd')
}

// ==========================================
// CLASS SESSION SLOTS — For CLASS products
// ==========================================

export interface ClassSlot {
  classSessionId: string
  startsAt: Date
  endsAt: Date
  duration: number
  capacity: number
  enrolled: number
  remaining: number
  available: boolean
  takenSpotIds: string[]
  instructor?: { firstName: string; lastName: string } | null
}

/**
 * Generate available slots for a CLASS product from its ClassSession records.
 * Unlike operating-hours-based slots, these come directly from the sessions the venue has created.
 */
export async function getClassSessionSlots(
  venueId: string,
  productId: string,
  date: Date | string,
  onlineCapacityPercent: number,
  venueTimezone: string = 'America/Mexico_City',
): Promise<ClassSlot[]> {
  const dateStr = resolveVenueCalendarDate(date, venueTimezone)

  // Date range for the requested day in venue timezone
  const dayStart = fromZonedTime(`${dateStr}T00:00:00`, venueTimezone)
  const dayEnd = fromZonedTime(`${dateStr}T23:59:59.999`, venueTimezone)

  const sessions = await prisma.classSession.findMany({
    where: {
      venueId,
      productId,
      status: 'SCHEDULED',
      startsAt: { gte: dayStart, lte: dayEnd },
    },
    include: {
      product: { select: { layoutConfig: true } },
      assignedStaff: {
        select: { firstName: true, lastName: true },
      },
      reservations: {
        where: { status: { in: ACTIVE_STATUSES } },
        select: { partySize: true, spotIds: true },
      },
    },
    orderBy: { startsAt: 'asc' },
  })

  return sessions.map(session => {
    const enrolled = session.reservations.reduce((sum, r) => sum + r.partySize, 0)
    const effectiveCapacity = Math.floor((cupoConMapa(session.capacity, session.product.layoutConfig) * onlineCapacityPercent) / 100)
    const remaining = Math.max(0, effectiveCapacity - enrolled)

    // Collect all taken spot IDs across active reservations
    const takenSpotIds: string[] = []
    for (const r of session.reservations) {
      if (r.spotIds && r.spotIds.length > 0) {
        takenSpotIds.push(...r.spotIds)
      }
    }

    return {
      classSessionId: session.id,
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      duration: session.duration,
      capacity: effectiveCapacity,
      enrolled,
      remaining,
      available: remaining > 0,
      takenSpotIds,
      instructor: session.assignedStaff ?? null,
    }
  })
}

/**
 * Check if a proposed time range conflicts with existing reservations.
 */
export async function checkConflicts(
  venueId: string,
  startsAt: Date,
  endsAt: Date,
  options: { tableId?: string; staffId?: string; excludeReservationId?: string },
): Promise<ConflictResult> {
  const where: any = {
    venueId,
    status: { in: ACTIVE_STATUSES },
    startsAt: { lt: endsAt },
    endsAt: { gt: startsAt },
  }

  if (options.tableId) where.tableId = options.tableId
  if (options.staffId) where.assignedStaffId = options.staffId
  if (options.excludeReservationId) where.id = { not: options.excludeReservationId }

  const conflicts = await prisma.reservation.findMany({
    where,
    select: {
      id: true,
      confirmationCode: true,
      startsAt: true,
      endsAt: true,
      status: true,
    },
  })

  return {
    hasConflict: conflicts.length > 0,
    conflicts,
  }
}
