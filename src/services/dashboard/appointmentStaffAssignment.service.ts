import { Prisma, type ReservationStatus } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { resolveCanonicalAppointmentDuration } from '@/services/reservation/resolveAppointmentWindow'
import { deUnaCitaPorPagar } from '@/services/reservation/apartadosDePago'
import { checkExternalBusyBlock } from '@/services/reservation/external-busy-block.service'
import { horarioDelDia, otroDia, ratoAbierto, type Rato } from '@/services/reservation/ratoAbierto'
import { PIDE_PROFESIONISTA } from './productStaff.service'
import type { OperatingHours, ReservationConfig } from './reservationSettings.service'

const ACTIVE_RESERVATION_STATUSES: ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN']
const LIVE_RESCHEDULE_PARENT_STATUSES: ReservationStatus[] = ['PENDING', 'CONFIRMED']
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/
const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export interface LiveSlotHoldInput {
  expiresAt: Date
  heldForReservationId: string | null
  heldForReservation?: { status: string } | null
}

export interface StaffScheduleExceptionWindow {
  startDate: string
  endDate: string
  kind: string
  startTime?: string | null
  endTime?: string | null
}

export interface OrganizationStaffAvailabilityArgs {
  organizationId: string
  staffId: string
  startsAt: Date
  endsAt: Date
  /** El fin con su tiempo de preparación: cuenta contra otra cita, una clase y un evento (hz:99f43982:D3). Sin él, `endsAt`. */
  blockedEndsAt?: Date
  checkedAt: Date
  excludeReservationId?: string
  excludeHoldId?: string
  excludeClassSessionId?: string
}

export interface StaffEligibilityArgs {
  venueId: string
  staffId: string
  productIds: string[]
  startsAt: Date
  endsAt: Date
  blockedEndsAt?: Date
  checkedAt: Date
  settings: ReservationConfig
  excludeReservationId?: string
  excludeHoldId?: string
}

export interface LegacyStaffEligibilityArgs {
  venueId: string
  staffId: string
  startsAt: Date
  endsAt: Date
  blockedEndsAt?: Date
  checkedAt: Date
  excludeReservationId?: string
  excludeHoldId?: string
}

export interface ResolveStaffAssignmentArgs {
  venueId: string
  productIds: string[]
  startsAt: Date
  endsAt: Date
  blockedEndsAt?: Date
  checkedAt: Date
  settings: ReservationConfig
  requestedStaffId?: string
  excludeReservationId?: string
  excludeHoldId?: string
}

export interface StaffDayWindow {
  startsAt: Date
  endsAt: Date
  /** El fin que ve la clienta, sin la preparación: con ése se mira el horario de la persona, como al guardar. Sin él, `endsAt`. */
  serviceEndsAt?: Date
}

export interface EligibleStaffSummary {
  id: string
  firstName: string
  lastName: string
}

export interface FindEligibleStaffForDayWindowsArgs {
  venueId: string
  canonicalProductIds: string[]
  windows: StaffDayWindow[]
  checkedAt: Date
  settings: ReservationConfig
  requestedStaffId?: string
  excludeReservationId?: string
  excludeHoldId?: string
}

export interface FindLegacyStaffAvailabilityForDayWindowsArgs {
  venueId: string
  staffIds: string[]
  windows: StaffDayWindow[]
  checkedAt: Date
  excludeReservationId?: string
  excludeHoldId?: string
}

interface AllocationCandidate {
  id: string
  staffId: string
  startDate: Date
  venue: { organizationId: string; timezone: string }
}

interface DayAllocationCandidate extends AllocationCandidate {
  staff: EligibleStaffSummary
}

function validDate(value: Date): boolean {
  return value instanceof Date && Number.isFinite(value.getTime())
}

function assertValidWindow(startsAt: Date, endsAt: Date, checkedAt?: Date): void {
  if (!validDate(startsAt) || !validDate(endsAt) || startsAt.getTime() >= endsAt.getTime() || (checkedAt && !validDate(checkedAt))) {
    throw new BadRequestError('La ventana de la cita es inválida')
  }
}

function genericBusy(): ConflictError {
  return new ConflictError('El profesionista no está disponible en ese horario')
}

function noAvailableStaff(): ConflictError {
  return new ConflictError('No hay profesionistas disponibles para este horario')
}

function normalizedIntervals(intervals: Rato[]): Rato[] {
  const ordered = [...intervals].sort((left, right) => left.startsAt.getTime() - right.startsAt.getTime())
  const result: Rato[] = []
  for (const interval of ordered) {
    const previous = result[result.length - 1]
    if (!previous || interval.startsAt.getTime() > previous.endsAt.getTime()) {
      result.push({ ...interval })
    } else if (interval.endsAt.getTime() > previous.endsAt.getTime()) {
      previous.endsAt = interval.endsAt
    }
  }
  return result
}

function scheduleDayIntervals(schedule: OperatingHours, localDate: string, timezone: string): Rato[] | null {
  if (!schedule || typeof schedule !== 'object') return null
  const day = horarioDelDia(schedule, localDate) as unknown // la semana propia de una persona no trae `fechas`; la del negocio, sí
  if (!day || typeof day !== 'object') return null
  const candidate = day as { enabled?: unknown; ranges?: unknown }
  if (typeof candidate.enabled !== 'boolean' || !Array.isArray(candidate.ranges)) return null
  if (!candidate.enabled) return []

  const intervals: Rato[] = []
  for (const range of candidate.ranges) {
    if (!range || typeof range !== 'object') return null
    const persisted = range as { open?: unknown; close?: unknown }
    const interval = ratoAbierto(localDate, timezone, persisted.open, persisted.close)
    if (!interval) return null
    intervals.push(interval)
  }
  return intervals
}

function isValidLocalDate(value: string): boolean {
  if (!LOCAL_DATE_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  const parsed = new Date(Date.UTC(year, month - 1, day))
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
}

function localDateInTimezone(value: Date, timezone: string): string | null {
  try {
    const localDate = formatInTimeZone(value, timezone, 'yyyy-MM-dd')
    return isValidLocalDate(localDate) ? localDate : null
  } catch {
    return null
  }
}

function isValidPersistedException(exception: StaffScheduleExceptionWindow): boolean {
  if (!isValidLocalDate(exception.startDate) || !isValidLocalDate(exception.endDate) || exception.endDate < exception.startDate)
    return false
  if (exception.kind === 'OFF') return exception.startTime == null && exception.endTime == null
  if (exception.kind !== 'HOURS') return false
  return (
    typeof exception.startTime === 'string' &&
    typeof exception.endTime === 'string' &&
    TIME_PATTERN.test(exception.startTime) &&
    TIME_PATTERN.test(exception.endTime) &&
    exception.endTime !== exception.startTime
  )
}

/**
 * `excludeReservationId` es la reserva que se está moviendo: el apartado de «Cambiar horario» es suyo y no cuenta contra ella. Sin esto, a la
 * clienta que volvía a entrar le faltaban las horas que ella misma apartó, hasta por 10 minutos (hz:dfe25992:D30).
 */
export function isLiveSlotHold(hold: LiveSlotHoldInput, checkedAt: Date, excludeReservationId?: string): boolean {
  if (!validDate(hold.expiresAt) || !validDate(checkedAt) || hold.expiresAt.getTime() <= checkedAt.getTime()) return false
  if (hold.heldForReservationId === null) return true
  if (hold.heldForReservationId === excludeReservationId) return false
  return Boolean(hold.heldForReservation && LIVE_RESCHEDULE_PARENT_STATUSES.includes(hold.heldForReservation.status as ReservationStatus))
}

interface HorarioDeLaPersona {
  timezone: string
  weekly: OperatingHours | null
  exceptions: StaffScheduleExceptionWindow[]
  venueOperatingHours: OperatingHours
}

/** Los turnos de esa persona que EMPIEZAN en esa fecha, con el descanso o el horario especial de esa fecha; null si lo guardado está mal. */
function ratosDeLaPersona(persona: HorarioDeLaPersona, localDate: string): Rato[] | null {
  const applicable = persona.exceptions.filter(exception => exception.startDate <= localDate && exception.endDate >= localDate)
  if (applicable.some(exception => exception.kind === 'OFF')) return []
  if (applicable.length === 0) return scheduleDayIntervals(persona.weekly ?? persona.venueOperatingHours, localDate, persona.timezone)
  const especiales = applicable.map(exception => ratoAbierto(localDate, persona.timezone, exception.startTime, exception.endTime))
  return especiales.every(rato => rato !== null) ? especiales : null
}

export function staffScheduleAllowsWindow(args: HorarioDeLaPersona & { startsAt: Date; endsAt: Date }): boolean {
  try {
    if (!validDate(args.startsAt) || !validDate(args.endsAt) || args.startsAt.getTime() >= args.endsAt.getTime()) return false
    const localDate = formatInTimeZone(args.startsAt, args.timezone, 'yyyy-MM-dd')
    if (!Array.isArray(args.exceptions) || args.exceptions.some(exception => !isValidPersistedException(exception))) return false
    const turnos = ratosDeLaPersona(args, localDate)
    if (!turnos) return false
    const cubren = (ratos: Rato[]) =>
      normalizedIntervals(ratos).some(
        interval => interval.startsAt.getTime() <= args.startsAt.getTime() && interval.endsAt.getTime() >= args.endsAt.getTime(),
      )
    if (cubren(turnos)) return true
    // Y la noche que empezó ayer (a la 1:00 a. m. del sábado atiende quien trabajó el viernes) o la que sigue mañana sin corte, para quien
    // capturó viernes hasta las 12 y sábado desde las 12 (hz:dfe25992:D33).
    const vecinos = [-1, 1].flatMap(dias => ratosDeLaPersona(args, otroDia(localDate, dias)) ?? [])
    return cubren([...turnos, ...vecinos])
  } catch {
    return false
  }
}

export function shouldAutoAssign(isAppointmentService: boolean, settings: ReservationConfig): boolean {
  return isAppointmentService && (settings.scheduling.capacityMode === 'per_staff' || settings.publicBooking.showStaffPicker === true)
}

export async function lockAppointmentVenue(tx: Prisma.TransactionClient, venueId: string): Promise<void> {
  await tx.$executeRaw`SET LOCAL lock_timeout = '1500ms'`
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'apt-hold:' + venueId}))`
}

export async function assertOrganizationStaffAvailability(
  tx: Prisma.TransactionClient,
  args: OrganizationStaffAvailabilityArgs,
): Promise<void> {
  assertValidWindow(args.startsAt, args.endsAt, args.checkedAt)
  const memberships = await tx.staffVenue.findMany({
    where: { staffId: args.staffId, venue: { organizationId: args.organizationId } },
    select: { venueId: true },
  })
  const venueIds = [...new Set(memberships.map(membership => membership.venueId))]
  // La que se guarda ocupa hasta el fin de su preparación. De lo que ya está, sólo una RESERVA trae la suya (`blockedEndsAt`).
  const overlap = { startsAt: { lt: args.blockedEndsAt ?? args.endsAt }, endsAt: { gt: args.startsAt } }
  const reservationOverlap = { startsAt: overlap.startsAt, blockedEndsAt: { gt: args.startsAt } }
  // Un apartado no cuenta contra la preparación, gana quien confirma primero (hz:bea1acdf:D1); el de pago, sí: `choqueConApartadoDePago`.

  const [reservation, classSession, hold, personalBlock] = await Promise.all([
    tx.reservation.findFirst({
      where: {
        assignedStaffId: args.staffId,
        venueId: { in: venueIds },
        status: { in: ACTIVE_RESERVATION_STATUSES },
        ...reservationOverlap,
        ...(args.excludeReservationId && { id: { not: args.excludeReservationId } }),
      },
      select: { id: true },
    }),
    tx.classSession.findFirst({
      where: {
        assignedStaffId: args.staffId,
        venueId: { in: venueIds },
        status: 'SCHEDULED',
        ...overlap,
        ...(args.excludeClassSessionId && { id: { not: args.excludeClassSessionId } }),
      },
      select: { id: true },
    }),
    tx.slotHold.findFirst({
      where: {
        staffId: args.staffId,
        venueId: { in: venueIds },
        ...overlap,
        startsAt: { lt: args.endsAt },
        expiresAt: { gt: args.checkedAt },
        // La misma regla de `isLiveSlotHold`, en la consulta.
        OR: [
          { heldForReservationId: null },
          {
            ...(args.excludeReservationId && { heldForReservationId: { not: args.excludeReservationId } }),
            heldForReservation: { status: { in: LIVE_RESCHEDULE_PARENT_STATUSES } },
          },
        ],
        ...(args.excludeHoldId && { id: { not: args.excludeHoldId } }),
      },
      select: { id: true },
    }),
    tx.externalBusyBlock.findFirst({
      where: { staffId: args.staffId, ...overlap },
      select: { id: true },
    }),
  ])

  if (reservation || classSession || hold || personalBlock) throw genericBusy()
}

async function loadExplicitMembership(tx: Prisma.TransactionClient, venueId: string, staffId: string) {
  return tx.staffVenue.findFirst({
    where: { venueId, staffId, active: true, staff: { active: true } },
    select: {
      id: true,
      staffId: true,
      startDate: true,
      venue: { select: { organizationId: true, timezone: true } },
    },
  })
}

/**
 * Preserve the pre-staff-aware contract for already assigned reservations:
 * active venue membership plus authoritative busy checks, without requiring
 * ProductStaff mappings or a StaffSchedule that legacy venues never needed.
 */
export async function assertLegacyStaffEligible(tx: Prisma.TransactionClient, args: LegacyStaffEligibilityArgs): Promise<void> {
  assertValidWindow(args.startsAt, args.endsAt, args.checkedAt)
  const member = await loadExplicitMembership(tx, args.venueId, args.staffId)
  if (!member) throw genericBusy()

  const venueMasterBlock = await checkExternalBusyBlock(tx, {
    venueId: args.venueId,
    staffId: null,
    startsAt: args.startsAt,
    endsAt: args.blockedEndsAt ?? args.endsAt,
  })
  if (venueMasterBlock) throw genericBusy()

  await assertOrganizationStaffAvailability(tx, {
    organizationId: member.venue.organizationId,
    staffId: member.staffId,
    startsAt: args.startsAt,
    endsAt: args.endsAt,
    blockedEndsAt: args.blockedEndsAt,
    checkedAt: args.checkedAt,
    excludeReservationId: args.excludeReservationId,
    excludeHoldId: args.excludeHoldId,
  })
}

export async function assertStaffEligible(tx: Prisma.TransactionClient, args: StaffEligibilityArgs): Promise<void> {
  assertValidWindow(args.startsAt, args.endsAt, args.checkedAt)
  const member = await loadExplicitMembership(tx, args.venueId, args.staffId)
  if (!member) throw genericBusy()

  const canonical = await resolveCanonicalAppointmentDuration(tx, {
    venueId: args.venueId,
    productIds: args.productIds,
    settings: args.settings,
  })
  await assertLoadedStaffEligible(tx, args, member, canonical.productIds)
}

/**
 * Revalidate an existing reservation's exact persisted service identity.
 * Reschedules keep their historical duration, so this path deliberately does
 * not read Product duration/type or otherwise canonicalize against today's
 * catalog. ProductStaff mappings, schedules and personal conflicts remain
 * authoritative at the target instant, salvo la de un servicio que ya no pide profesionista (`PIDE_PROFESIONISTA`).
 */
export async function assertStaffEligibleForPersistedProducts(tx: Prisma.TransactionClient, args: StaffEligibilityArgs): Promise<void> {
  assertValidWindow(args.startsAt, args.endsAt, args.checkedAt)
  const member = await loadExplicitMembership(tx, args.venueId, args.staffId)
  if (!member) throw genericBusy()

  const productIds = args.productIds.map(id => id.trim()).filter(Boolean)
  if (productIds.length === 0 || productIds.length > 20 || new Set(productIds).size !== productIds.length) {
    throw new BadRequestError('Los servicios guardados de la cita son inválidos')
  }
  await assertLoadedStaffEligible(tx, args, member, productIds)
}

async function assertLoadedStaffEligible(
  tx: Prisma.TransactionClient,
  args: StaffEligibilityArgs,
  member: NonNullable<Awaited<ReturnType<typeof loadExplicitMembership>>>,
  productIds: string[],
): Promise<void> {
  const mappings = await tx.productStaff.findMany({
    where: {
      venueId: args.venueId,
      staffVenueId: member.id,
      productId: { in: productIds },
    },
    select: { productId: true },
  })
  const losHace = new Set(mappings.map(mapping => mapping.productId))
  const faltan = productIds.filter(id => !losHace.has(id))
  if (faltan.length > 0) {
    // Sólo una cita que ya existe: la que nace al pagarse sigue pidiendo que esa persona haga el servicio.
    const loPiden = args.excludeReservationId
      ? await tx.product.count({ where: { id: { in: faltan }, venueId: args.venueId, ...PIDE_PROFESIONISTA } })
      : faltan.length
    if (loPiden > 0) throw genericBusy()
  }

  const localDate = localDateInTimezone(args.startsAt, member.venue.timezone)
  if (!localDate) throw genericBusy()
  const [schedule, exceptions] = await Promise.all([
    tx.staffSchedule.findFirst({
      where: { staffVenueId: member.id, venueId: args.venueId },
      select: { weekly: true },
    }),
    tx.staffScheduleException.findMany({
      where: {
        staffVenueId: member.id,
        venueId: args.venueId,
        startDate: { lte: otroDia(localDate, 1) },
        endDate: { gte: otroDia(localDate, -1) },
      },
      select: { startDate: true, endDate: true, kind: true, startTime: true, endTime: true },
    }),
  ])
  if (
    !staffScheduleAllowsWindow({
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      timezone: member.venue.timezone,
      weekly: (schedule?.weekly as unknown as OperatingHours | undefined) ?? null,
      exceptions,
      venueOperatingHours: args.settings.operatingHours,
    })
  ) {
    throw genericBusy()
  }

  const venueMasterBlock = await checkExternalBusyBlock(tx, {
    venueId: args.venueId,
    staffId: null,
    startsAt: args.startsAt,
    endsAt: args.blockedEndsAt ?? args.endsAt,
  })
  if (venueMasterBlock) throw genericBusy()

  await assertOrganizationStaffAvailability(tx, {
    organizationId: member.venue.organizationId,
    staffId: member.staffId,
    startsAt: args.startsAt,
    endsAt: args.endsAt,
    blockedEndsAt: args.blockedEndsAt,
    checkedAt: args.checkedAt,
    excludeReservationId: args.excludeReservationId,
    excludeHoldId: args.excludeHoldId,
  })
}

function candidateConflictOr(
  candidates: Pick<AllocationCandidate, 'staffId'>[],
  venuesByStaff: Map<string, string[]>,
  staffField: 'assignedStaffId' | 'staffId',
) {
  return candidates.map(candidate => ({
    [staffField]: candidate.staffId,
    venueId: { in: venuesByStaff.get(candidate.staffId) ?? [] },
  }))
}

function groupVenuesByStaff(memberships: { staffId: string; venueId: string }[]): Map<string, string[]> {
  const venuesByStaff = new Map<string, string[]>()
  for (const membership of memberships) {
    const venueIds = venuesByStaff.get(membership.staffId) ?? []
    if (!venueIds.includes(membership.venueId)) venueIds.push(membership.venueId)
    venuesByStaff.set(membership.staffId, venueIds)
  }
  return venuesByStaff
}

function candidateSupportsProducts(mappingsByMember: Map<string, Set<string>>, candidateId: string, productCount: number): boolean {
  return (mappingsByMember.get(candidateId)?.size ?? 0) === productCount
}

function sortAllocationCandidates<T extends AllocationCandidate>(candidates: T[], counts: Map<string, number>): T[] {
  return [...candidates].sort((left, right) => {
    const countDifference = (counts.get(left.staffId) ?? 0) - (counts.get(right.staffId) ?? 0)
    if (countDifference !== 0) return countDifference
    const startDifference = left.startDate.getTime() - right.startDate.getTime()
    if (startDifference !== 0) return startDifference
    return left.id.localeCompare(right.id)
  })
}

function intervalsOverlap(left: Rato, right: Rato): boolean {
  return left.startsAt.getTime() < right.endsAt.getTime() && left.endsAt.getTime() > right.startsAt.getTime()
}

/**
 * Read-side counterpart of assertLegacyStaffEligible, for one or many people: who is free in each window. It intentionally skips
 * ProductStaff and StaffSchedule, but still filters every generated window by active membership, venue-master blocks, and
 * organization-wide commitments (hz:dfe25992:D38). One read per table for the whole day, never per person or per hour.
 */
export async function findLegacyStaffAvailabilityForDayWindows(
  db: Prisma.TransactionClient,
  args: FindLegacyStaffAvailabilityForDayWindowsArgs,
): Promise<Set<string>[]> {
  if (!validDate(args.checkedAt)) throw new BadRequestError('La ventana de la cita es inválida')
  for (const window of args.windows) assertValidWindow(window.startsAt, window.endsAt, args.checkedAt)
  if (args.windows.length === 0) return []

  // En qué sucursales de la organización de ésta trabaja cada quien: con ésta se sabe quién es miembro activo, con las demás dónde buscar.
  const memberships = await db.staffVenue.findMany({
    where: { staffId: { in: args.staffIds }, venue: { organization: { venues: { some: { id: args.venueId } } } } },
    select: { staffId: true, venueId: true, active: true, staff: { select: { active: true } } },
  })
  const members = memberships.filter(row => row.venueId === args.venueId && row.active && row.staff.active)
  if (members.length === 0) return args.windows.map(() => new Set())
  const staffIds = members.map(member => member.staffId)
  const venuesByStaff = groupVenuesByStaff(memberships)

  const envelope = {
    startsAt: new Date(Math.min(...args.windows.map(window => window.startsAt.getTime()))),
    endsAt: new Date(Math.max(...args.windows.map(window => window.endsAt.getTime()))),
  }
  const overlap = { startsAt: { lt: envelope.endsAt }, endsAt: { gt: envelope.startsAt } }
  // Ver nota en `assertOrganizationStaffAvailability`: sólo Reservation tiene buffer.
  const reservationOverlap = { startsAt: { lt: envelope.endsAt }, blockedEndsAt: { gt: envelope.startsAt } }

  const [reservations, classes, holds, externalBlocks] = await Promise.all([
    db.reservation.findMany({
      where: {
        OR: candidateConflictOr(members, venuesByStaff, 'assignedStaffId'),
        status: { in: ACTIVE_RESERVATION_STATUSES },
        ...reservationOverlap,
        ...(args.excludeReservationId && { id: { not: args.excludeReservationId } }),
      },
      select: { assignedStaffId: true, startsAt: true, endsAt: true, blockedEndsAt: true },
    }),
    db.classSession.findMany({
      where: { OR: candidateConflictOr(members, venuesByStaff, 'assignedStaffId'), status: 'SCHEDULED', ...overlap },
      select: { assignedStaffId: true, startsAt: true, endsAt: true },
    }),
    db.slotHold.findMany({
      where: {
        OR: candidateConflictOr(members, venuesByStaff, 'staffId'),
        ...overlap,
        expiresAt: { gt: args.checkedAt },
        ...(args.excludeHoldId && { id: { not: args.excludeHoldId } }),
      },
      select: {
        staffId: true,
        startsAt: true,
        endsAt: true,
        expiresAt: true,
        heldForReservationId: true,
        heldForReservation: { select: { status: true } },
      },
    }),
    db.externalBusyBlock.findMany({
      where: {
        OR: [
          { venueId: args.venueId, staffId: null, ...overlap },
          { staffId: { in: staffIds }, ...overlap },
        ],
      },
      select: { startsAt: true, endsAt: true, staffId: true },
    }),
  ])

  // `staffId: null` es un bloqueo del calendario del negocio: ocupa a todos.
  const busy: (Rato & { staffId: string | null })[] = [
    // El intervalo ocupado termina en el fin de BLOQUE, no en el del servicio.
    // `?? endsAt` es la red: sin el dato, la cita sigue ocupando su horario.
    ...reservations.map(row => ({ staffId: row.assignedStaffId, startsAt: row.startsAt, endsAt: row.blockedEndsAt ?? row.endsAt })),
    ...classes.map(row => ({ staffId: row.assignedStaffId, startsAt: row.startsAt, endsAt: row.endsAt })),
    ...holds.filter(row => isLiveSlotHold(row, args.checkedAt, args.excludeReservationId)),
    ...externalBlocks,
  ]

  return args.windows.map(window => {
    const free = new Set(staffIds)
    for (const row of busy) {
      if (!intervalsOverlap(row, window)) continue
      if (row.staffId === null) return new Set()
      free.delete(row.staffId)
    }
    return free
  })
}

/**
 * Batched read-side eligibility for a generated availability day. Unlike the
 * mutation allocator this returns an aligned list per window and never turns a
 * busy/absent requested staff member into a 409 or a silent reassignment.
 */
export async function findEligibleStaffForDayWindows(
  db: Prisma.TransactionClient,
  args: FindEligibleStaffForDayWindowsArgs,
): Promise<EligibleStaffSummary[][]> {
  if (!validDate(args.checkedAt)) throw new BadRequestError('La ventana de la cita es inválida')
  for (const window of args.windows) assertValidWindow(window.startsAt, window.endsAt, args.checkedAt)
  if (args.windows.length === 0) return []

  const canonicalProductIds = [...new Set(args.canonicalProductIds.map(id => id.trim()).filter(Boolean))]
  if (canonicalProductIds.length === 0 || canonicalProductIds.length > 20) {
    throw new BadRequestError('Selecciona entre 1 y 20 servicios de cita válidos')
  }

  const envelope = {
    startsAt: new Date(Math.min(...args.windows.map(window => window.startsAt.getTime()))),
    endsAt: new Date(Math.max(...args.windows.map(window => window.endsAt.getTime()))),
  }
  const loadedCandidates = (await db.staffVenue.findMany({
    where: {
      venueId: args.venueId,
      active: true,
      staff: { active: true },
      ...(args.requestedStaffId ? { staffId: args.requestedStaffId } : {}),
    },
    select: {
      id: true,
      staffId: true,
      startDate: true,
      venue: { select: { organizationId: true, timezone: true } },
      staff: { select: { id: true, firstName: true, lastName: true } },
    },
  })) as DayAllocationCandidate[]
  // Defend the requested-staff contract even for non-Prisma clients/test
  // doubles that do not apply the where clause themselves.
  const candidates = args.requestedStaffId
    ? loadedCandidates.filter(candidate => candidate.staffId === args.requestedStaffId)
    : loadedCandidates
  if (candidates.length === 0) return args.windows.map(() => [])

  const timezone = candidates[0].venue.timezone
  const organizationId = candidates[0].venue.organizationId
  const localDates = args.windows.map(window => localDateInTimezone(window.startsAt, timezone))
  if (localDates.some(localDate => localDate === null)) return args.windows.map(() => [])
  const sortedLocalDates = (localDates as string[]).sort()
  const firstLocalDate = sortedLocalDates[0]
  const lastLocalDate = sortedLocalDates[sortedLocalDates.length - 1]
  const staffIds = candidates.map(candidate => candidate.staffId)
  const staffVenueIds = candidates.map(candidate => candidate.id)

  const [mappings, schedules, exceptions, organizationMemberships, externalBlocks] = await Promise.all([
    db.productStaff.findMany({
      where: { venueId: args.venueId, staffVenueId: { in: staffVenueIds }, productId: { in: canonicalProductIds } },
      select: { productId: true, staffVenueId: true },
    }),
    db.staffSchedule.findMany({
      where: { venueId: args.venueId, staffVenueId: { in: staffVenueIds } },
      select: { staffVenueId: true, weekly: true },
    }),
    db.staffScheduleException.findMany({
      where: {
        venueId: args.venueId,
        staffVenueId: { in: staffVenueIds },
        startDate: { lte: otroDia(lastLocalDate, 1) },
        endDate: { gte: otroDia(firstLocalDate, -1) },
      },
      select: { staffVenueId: true, startDate: true, endDate: true, kind: true, startTime: true, endTime: true },
    }),
    db.staffVenue.findMany({
      where: { staffId: { in: staffIds }, venue: { organizationId } },
      select: { staffId: true, venueId: true },
    }),
    db.externalBusyBlock.findMany({
      where: {
        OR: [
          { venueId: args.venueId, staffId: null, startsAt: { lt: envelope.endsAt }, endsAt: { gt: envelope.startsAt } },
          { staffId: { in: staffIds }, startsAt: { lt: envelope.endsAt }, endsAt: { gt: envelope.startsAt } },
        ],
      },
      select: { startsAt: true, endsAt: true, staffId: true, venueId: true },
    }),
  ])

  const venuesByStaff = groupVenuesByStaff(organizationMemberships)
  const envelopeOverlap = { startsAt: { lt: envelope.endsAt }, endsAt: { gt: envelope.startsAt } }
  // Ver nota en `assertOrganizationStaffAvailability`: sólo Reservation tiene buffer.
  const reservationEnvelopeOverlap = { startsAt: { lt: envelope.endsAt }, blockedEndsAt: { gt: envelope.startsAt } }
  const [reservations, classes, holds, dailyCounts] = await Promise.all([
    db.reservation
      .findMany({
        where: {
          OR: candidateConflictOr(candidates, venuesByStaff, 'assignedStaffId'),
          status: { in: ACTIVE_RESERVATION_STATUSES },
          ...reservationEnvelopeOverlap,
          ...(args.excludeReservationId && { id: { not: args.excludeReservationId } }),
        },
        select: { assignedStaffId: true, startsAt: true, endsAt: true, blockedEndsAt: true },
      })
      // El intervalo ocupado termina en el fin de BLOQUE, no en el del servicio.
      // `?? endsAt` es la red: sin el dato, la cita sigue ocupando su horario.
      .then(rows =>
        rows.map(row => ({ assignedStaffId: row.assignedStaffId, startsAt: row.startsAt, endsAt: row.blockedEndsAt ?? row.endsAt })),
      ),
    db.classSession.findMany({
      where: {
        OR: candidateConflictOr(candidates, venuesByStaff, 'assignedStaffId'),
        status: 'SCHEDULED',
        ...envelopeOverlap,
      },
      select: { assignedStaffId: true, startsAt: true, endsAt: true },
    }),
    db.slotHold.findMany({
      where: {
        OR: candidateConflictOr(candidates, venuesByStaff, 'staffId'),
        ...envelopeOverlap,
        expiresAt: { gt: args.checkedAt },
        ...(args.excludeHoldId && { id: { not: args.excludeHoldId } }),
      },
      select: {
        staffId: true,
        startsAt: true,
        endsAt: true,
        expiresAt: true,
        heldForReservationId: true,
        heldForReservation: { select: { status: true } },
      },
    }),
    db.reservation.groupBy({
      by: ['assignedStaffId'],
      where: {
        venueId: args.venueId,
        assignedStaffId: { in: staffIds },
        status: { in: ACTIVE_RESERVATION_STATUSES },
        startsAt: {
          gte: fromZonedTime(`${firstLocalDate}T00:00:00`, timezone),
          lt: fromZonedTime(`${otroDia(firstLocalDate, 1)}T00:00:00`, timezone),
        },
        ...(args.excludeReservationId && { id: { not: args.excludeReservationId } }),
      },
      _count: { _all: true },
    }),
  ])

  const mappingsByMember = new Map<string, Set<string>>()
  for (const mapping of mappings) {
    const productIds = mappingsByMember.get(mapping.staffVenueId) ?? new Set<string>()
    productIds.add(mapping.productId)
    mappingsByMember.set(mapping.staffVenueId, productIds)
  }
  const scheduleByMember = new Map(schedules.map(schedule => [schedule.staffVenueId, schedule.weekly]))
  const exceptionsByMember = new Map<string, StaffScheduleExceptionWindow[]>()
  for (const exception of exceptions) {
    const memberExceptions = exceptionsByMember.get(exception.staffVenueId) ?? []
    memberExceptions.push(exception)
    exceptionsByMember.set(exception.staffVenueId, memberExceptions)
  }
  const counts = new Map<string, number>()
  for (const row of dailyCounts) {
    if (row.assignedStaffId) counts.set(row.assignedStaffId, row._count._all)
  }
  const orderedCandidates = sortAllocationCandidates(candidates, counts)

  return args.windows.map(window => {
    const interval = { startsAt: window.startsAt, endsAt: window.endsAt }
    const venueBlocked = externalBlocks.some(
      block => block.staffId === null && block.venueId === args.venueId && intervalsOverlap(block, interval),
    )
    if (venueBlocked) return []

    return orderedCandidates
      .filter(candidate => {
        if (!candidateSupportsProducts(mappingsByMember, candidate.id, canonicalProductIds.length)) return false
        if (
          !staffScheduleAllowsWindow({
            startsAt: window.startsAt,
            endsAt: window.serviceEndsAt ?? window.endsAt,
            timezone: candidate.venue.timezone,
            weekly: (scheduleByMember.get(candidate.id) as unknown as OperatingHours | undefined) ?? null,
            exceptions: exceptionsByMember.get(candidate.id) ?? [],
            venueOperatingHours: args.settings.operatingHours,
          })
        ) {
          return false
        }
        if (
          reservations.some(row => row.assignedStaffId === candidate.staffId && intervalsOverlap(row, interval)) ||
          classes.some(row => row.assignedStaffId === candidate.staffId && intervalsOverlap(row, interval)) ||
          holds.some(
            row =>
              row.staffId === candidate.staffId &&
              isLiveSlotHold(row, args.checkedAt, args.excludeReservationId) &&
              intervalsOverlap(row, interval),
          ) ||
          externalBlocks.some(block => block.staffId === candidate.staffId && intervalsOverlap(block, interval))
        ) {
          return false
        }
        return true
      })
      .map(candidate => ({
        id: candidate.staffId,
        firstName: candidate.staff.firstName,
        lastName: candidate.staff.lastName,
      }))
  })
}

export async function resolveStaffAssignment(tx: Prisma.TransactionClient, args: ResolveStaffAssignmentArgs): Promise<string> {
  assertValidWindow(args.startsAt, args.endsAt, args.checkedAt)

  if (args.requestedStaffId) {
    await assertStaffEligible(tx, { ...args, staffId: args.requestedStaffId })
    return args.requestedStaffId
  }

  const canonical = await resolveCanonicalAppointmentDuration(tx, {
    venueId: args.venueId,
    productIds: args.productIds,
    settings: args.settings,
  })
  const candidates = (await tx.staffVenue.findMany({
    where: { venueId: args.venueId, active: true, staff: { active: true } },
    select: {
      id: true,
      staffId: true,
      startDate: true,
      venue: { select: { organizationId: true, timezone: true } },
    },
  })) as AllocationCandidate[]
  if (candidates.length === 0) throw noAvailableStaff()

  const timezone = candidates[0].venue.timezone
  const organizationId = candidates[0].venue.organizationId
  const localDate = localDateInTimezone(args.startsAt, timezone)
  if (!localDate) throw noAvailableStaff()
  const staffIds = candidates.map(candidate => candidate.staffId)
  const staffVenueIds = candidates.map(candidate => candidate.id)

  const [mappings, schedules, exceptions, organizationMemberships, venueMasterBlock] = await Promise.all([
    tx.productStaff.findMany({
      where: { venueId: args.venueId, staffVenueId: { in: staffVenueIds }, productId: { in: canonical.productIds } },
      select: { productId: true, staffVenueId: true },
    }),
    tx.staffSchedule.findMany({
      where: { venueId: args.venueId, staffVenueId: { in: staffVenueIds } },
      select: { staffVenueId: true, weekly: true },
    }),
    tx.staffScheduleException.findMany({
      where: {
        venueId: args.venueId,
        staffVenueId: { in: staffVenueIds },
        startDate: { lte: otroDia(localDate, 1) },
        endDate: { gte: otroDia(localDate, -1) },
      },
      select: { staffVenueId: true, startDate: true, endDate: true, kind: true, startTime: true, endTime: true },
    }),
    tx.staffVenue.findMany({
      where: { staffId: { in: staffIds }, venue: { organizationId } },
      select: { staffId: true, venueId: true },
    }),
    checkExternalBusyBlock(tx, {
      venueId: args.venueId,
      staffId: null,
      startsAt: args.startsAt,
      endsAt: args.blockedEndsAt ?? args.endsAt,
    }),
  ])
  if (venueMasterBlock) throw noAvailableStaff()

  const venuesByStaff = groupVenuesByStaff(organizationMemberships)
  // Ver nota en `assertOrganizationStaffAvailability`.
  const overlap = { startsAt: { lt: args.blockedEndsAt ?? args.endsAt }, endsAt: { gt: args.startsAt } }
  const reservationOverlap = { startsAt: overlap.startsAt, blockedEndsAt: { gt: args.startsAt } }

  const [reservations, classes, holds, personalBlocks, dailyCounts] = await Promise.all([
    tx.reservation.findMany({
      where: {
        OR: candidateConflictOr(candidates, venuesByStaff, 'assignedStaffId'),
        status: { in: ACTIVE_RESERVATION_STATUSES },
        ...reservationOverlap,
        ...(args.excludeReservationId && { id: { not: args.excludeReservationId } }),
      },
      select: { assignedStaffId: true },
    }),
    tx.classSession.findMany({
      where: {
        OR: candidateConflictOr(candidates, venuesByStaff, 'assignedStaffId'),
        status: 'SCHEDULED',
        ...overlap,
      },
      select: { assignedStaffId: true },
    }),
    tx.slotHold.findMany({
      where: {
        OR: candidateConflictOr(candidates, venuesByStaff, 'staffId'),
        ...overlap,
        // El de pago cuenta también contra la preparación: `choqueConApartadoDePago` la rechazaría al guardar.
        AND: { OR: [{ startsAt: { lt: args.endsAt } }, deUnaCitaPorPagar] },
        expiresAt: { gt: args.checkedAt },
        ...(args.excludeHoldId && { id: { not: args.excludeHoldId } }),
      },
      select: {
        staffId: true,
        expiresAt: true,
        heldForReservationId: true,
        heldForReservation: { select: { status: true } },
      },
    }),
    tx.externalBusyBlock.findMany({
      where: { staffId: { in: staffIds }, ...overlap },
      select: { staffId: true },
    }),
    tx.reservation.groupBy({
      by: ['assignedStaffId'],
      where: {
        venueId: args.venueId,
        assignedStaffId: { in: staffIds },
        status: { in: ACTIVE_RESERVATION_STATUSES },
        startsAt: {
          gte: fromZonedTime(`${localDate}T00:00:00`, timezone),
          lt: fromZonedTime(`${otroDia(localDate, 1)}T00:00:00`, timezone),
        },
        ...(args.excludeReservationId && { id: { not: args.excludeReservationId } }),
      },
      _count: { _all: true },
    }),
  ])

  const mappingsByMember = new Map<string, Set<string>>()
  for (const mapping of mappings) {
    const productIds = mappingsByMember.get(mapping.staffVenueId) ?? new Set<string>()
    productIds.add(mapping.productId)
    mappingsByMember.set(mapping.staffVenueId, productIds)
  }
  const scheduleByMember = new Map(schedules.map(schedule => [schedule.staffVenueId, schedule.weekly]))
  const exceptionsByMember = new Map<string, StaffScheduleExceptionWindow[]>()
  for (const exception of exceptions) {
    const memberExceptions = exceptionsByMember.get(exception.staffVenueId) ?? []
    memberExceptions.push(exception)
    exceptionsByMember.set(exception.staffVenueId, memberExceptions)
  }

  const busyStaff = new Set<string>()
  for (const reservation of reservations) if (reservation.assignedStaffId) busyStaff.add(reservation.assignedStaffId)
  for (const classSession of classes) if (classSession.assignedStaffId) busyStaff.add(classSession.assignedStaffId)
  for (const hold of holds) {
    if (hold.staffId && isLiveSlotHold(hold, args.checkedAt, args.excludeReservationId)) busyStaff.add(hold.staffId)
  }
  for (const block of personalBlocks) if (block.staffId) busyStaff.add(block.staffId)

  const counts = new Map<string, number>()
  for (const row of dailyCounts) {
    if (row.assignedStaffId) counts.set(row.assignedStaffId, row._count._all)
  }

  const eligible = candidates.filter(candidate => {
    if (!candidateSupportsProducts(mappingsByMember, candidate.id, canonical.productIds.length)) return false
    if (busyStaff.has(candidate.staffId)) return false
    return staffScheduleAllowsWindow({
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      timezone: candidate.venue.timezone,
      weekly: (scheduleByMember.get(candidate.id) as unknown as OperatingHours | undefined) ?? null,
      exceptions: exceptionsByMember.get(candidate.id) ?? [],
      venueOperatingHours: args.settings.operatingHours,
    })
  })
  const orderedEligible = sortAllocationCandidates(eligible, counts)

  if (!orderedEligible[0]) throw noAvailableStaff()
  return orderedEligible[0].staffId
}
