import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import {
  assertLegacyStaffEligible,
  assertStaffEligibleForPersistedProducts,
  lockAppointmentVenue,
  resolveStaffAssignment,
  shouldAutoAssign,
} from '@/services/dashboard/appointmentStaffAssignment.service'
import { countAppointmentOccupancy, effectiveAppointmentPacing } from '@/services/dashboard/reservationAvailability.service'
import {
  getReservationSettings,
  isStaffAware,
  type AjustesConHistorial,
  type ReservationConfig,
} from '@/services/dashboard/reservationSettings.service'
import { checkExternalBusyBlock } from '@/services/reservation/external-busy-block.service'
import {
  applyBufferToEndsAt,
  normalizeBookedProductIds,
  reservationBookedProductIds,
  resolveAppointmentWindow,
  resolveBufferAfterMin,
} from '@/services/reservation/resolveAppointmentWindow'
import type { ModifierSelectionInput } from '@/services/reservation/resolveModifierSelections'
import {
  esDeMesa,
  duraSuMesa,
  minutosAntesDeCerrar,
  quedaLugar,
  recibeMesas,
  salonAlCambiar,
  sinMesa,
} from '@/services/reservation/salonDeMesas'
import { enforceBookingWindow } from '@/services/reservation/bookingWindow.service'
import { nocheDelDia } from '@/services/reservation/ratoAbierto'
import { politicaConQueReservo } from '@/services/reservation/politicaConQueReservo'
import { rechazarCambioSiEmpezo } from '@/services/reservation/preguntaDelAnticipo'
import { withSerializableRetry } from '@/utils/serializableRetry'
import prisma from '@/utils/prismaClient'
import { assertCustomerCanCreateReservation } from '@/services/public/customerBookingAccess.service'

export const SLOT_HOLD_TTL_MS = 10 * 60 * 1000

export interface MintNormalAppointmentHoldInput {
  venueId: string
  startsAt: Date
  endsAt: Date
  productIds: string[]
  partySize?: number
  fingerprint?: string | null
  staffId?: string
  modifierSelections?: ModifierSelectionInput[]
  windowSemantics?: 'base'
  /**
   * Fase 1 — identidad de la sesión pública, para el gate de aprobación. `undefined` es
   * "esta llamada no viene de una superficie pública" (staff/MCP) y NO se gatea; `null` es
   * "público sin sesión" y sí pasa por el gate, que decide si el venue admite invitados.
   */
  customerId?: string | null
  /** hz:a71fa74a:D7: el número que escogió la página; sin él lo pone la base. */
  id?: string
  /** hz:bea1acdf:D1: el apartado que la misma clienta pidió antes, sin saber si quedó. Si llegó, éste toma su lugar. */
  reemplaza?: string
}

export interface MintedNormalAppointmentHold {
  id: string
  expiresAt: Date
  staffId: string | null
}

interface LockedNormalAppointmentHold {
  id: string
  venueId: string
  startsAt: Date
  endsAt: Date
  productIds: string[]
  classSessionId: string | null
  staffId: string | null
  heldForReservationId: string | null
  windowSemantics: string | null
  expiresAt: Date
}

export interface LockedRescheduleReservation {
  id: string
  venueId: string
  startsAt: Date
  endsAt: Date
  blockedEndsAt: Date
  duration: number
  productId: string | null
  productIds: string[]
  tableId: string | null
  assignedStaffId: string | null
  partySize: number
  classSessionId: string | null
  customerId: string | null
  status: string
  createdAt: Date
  politicaDesde: Date | null
  updatedAt: Date
}

interface LockedRescheduleAppointmentHold extends LockedNormalAppointmentHold {
  partySize: number
}

export interface MintRescheduleAppointmentHoldInput {
  venueId: string
  reservationId: string
  requestedStartsAt: Date
  requestedEndsAt?: Date
  clock?: () => Date
}

const MENSAJE_APARTADO_INVALIDO = 'Tu reserva temporal ya no es válida. Selecciona el horario de nuevo.'

/** hz:a71fa74a:D7: la llave con la que una cita de la página guarda el número de su apartado (`Reservation.idempotencyKey`). */
const APARTADO = 'apartado:'
export const llaveDelApartado = (venueId: string, numero: string) => `${APARTADO}${venueId}:${numero}`
/**
 * hz:0f02ba7c:D5: el final del número de un envío. Con él la página reconoce SU reserva y va en sus direcciones de regreso. El número
 * completo no se contesta: con él se puede repetir el envío. Una reserva sin número guarda otra llave, que no es de ningún envío: `null`.
 */
export const marcaDelEnvio = (llave: string | null) => (llave?.startsWith(APARTADO) ? llave.slice(-10) : null)

/** El 409 de hoy de un apartado que ya no sirve; hz:ea4f509b:D7 lo usa también la apertura de la cita por pagar. */
export function invalidHold(): ConflictError {
  return new ConflictError(MENSAJE_APARTADO_INVALIDO)
}

function appointmentWindowChanged(): ConflictError {
  return new ConflictError('La duración del servicio cambió. Selecciona el horario nuevamente.', 'APPOINTMENT_WINDOW_CHANGED')
}

/** hz:ea4f509b:D7: ¿el alta falló porque el apartado ya no sirve (vencido, borrado, ajeno o con otra ventana)? */
export const esApartadoInvalido = (error: unknown): boolean =>
  error instanceof ConflictError && (error.message === MENSAJE_APARTADO_INVALIDO || error.code === 'APPOINTMENT_WINDOW_CHANGED')

function sameDate(left: Date, right: Date): boolean {
  return left instanceof Date && right instanceof Date && left.getTime() === right.getTime()
}

function sameOrderedStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function validDate(value: Date): boolean {
  return value instanceof Date && Number.isFinite(value.getTime())
}

function fixedReservationEndsAt(reservation: LockedRescheduleReservation, startsAt: Date): Date {
  if (!Number.isInteger(reservation.duration) || reservation.duration < 1 || reservation.duration > 1_440) throw invalidHold()
  return new Date(startsAt.getTime() + reservation.duration * 60_000)
}

/** ¿Esa hora es una de las que ofrece el horario del negocio? */
function targetFitsVenueGrid(startsAt: Date, endsAt: Date, settings: ReservationConfig, timezone: string): boolean {
  try {
    const intervalMin = settings.scheduling.slotIntervalMin
    if (!Number.isInteger(intervalMin) || intervalMin < 1 || !validDate(startsAt) || !validDate(endsAt) || endsAt <= startsAt) {
      return false
    }

    const intervalMs = intervalMin * 60_000
    return nocheDelDia(settings.operatingHours, startsAt, timezone).some(rato => {
      const offsetMs = startsAt.getTime() - rato.startsAt.getTime()
      return offsetMs >= 0 && offsetMs % intervalMs === 0 && endsAt.getTime() <= rato.endsAt.getTime()
    })
  } catch {
    return false
  }
}

/** hz:dfe25992:D22: ¿el negocio recibe a esa hora a un grupo que tendría su mesa `dura` minutos? Lo mismo al guardar y al cambiar de horario. */
export const recibeGrupoALas = (startsAt: Date, dura: number, settings: ReservationConfig, timezone: string): boolean =>
  targetFitsVenueGrid(startsAt, new Date(startsAt.getTime() + minutosAntesDeCerrar(dura) * 60_000), settings, timezone)

/**
 * hz:7adb287b:D1: el dueño pudo cambiar el horario con la página abierta. `endsAt` es el fin que se va a guardar, sin la limpieza, como en la
 * lista. Sólo para la clienta: recepción sí puede fuera de horario.
 */
export async function exigirHorarioDelNegocio(
  tx: Prisma.TransactionClient,
  a: { venueId: string; startsAt: Date; endsAt: Date; settings: ReservationConfig },
): Promise<void> {
  const venue = await tx.venue.findUnique({ where: { id: a.venueId }, select: { timezone: true } })
  if (!venue) throw new NotFoundError('Negocio no encontrado')
  if (!targetFitsVenueGrid(a.startsAt, a.endsAt, a.settings, venue.timezone)) {
    throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
  }
}

export function assertReschedulePolicy(
  reservation: Pick<LockedRescheduleReservation, 'status' | 'startsAt'>,
  // La de ESA cita (`politicaConQueReservo`), no la de hoy.
  suya: Pick<ReservationConfig['cancellation'], 'allowCustomerReschedule' | 'minHoursBeforeStart'>,
  checkedAt: Date,
): void {
  if (!validDate(reservation.startsAt) || !validDate(checkedAt)) {
    throw new BadRequestError('La ventana de la cita es inválida')
  }
  if (!suya.allowCustomerReschedule) {
    throw new BadRequestError('Este negocio no permite cambiar horarios en línea. Contacta al negocio directamente.')
  }
  if (reservation.status !== 'CONFIRMED' && reservation.status !== 'PENDING') {
    throw new BadRequestError('Esta reservación ya no se puede cambiar.')
  }
  const minHours = suya.minHoursBeforeStart
  if (minHours !== null && (reservation.startsAt.getTime() - checkedAt.getTime()) / 3_600_000 < minHours) {
    throw new BadRequestError(`No puedes cambiar el horario con menos de ${minHours} horas de anticipación.`)
  }
}

export async function lockReservationForReschedule(
  tx: Prisma.TransactionClient,
  args: { venueId: string; reservationId: string },
): Promise<LockedRescheduleReservation> {
  const rows = await tx.$queryRaw<LockedRescheduleReservation[]>`
    SELECT id, "venueId", "startsAt", "endsAt", "blockedEndsAt", duration, "productId", "productIds", "tableId",
           "assignedStaffId", "partySize", "classSessionId", "customerId", status, "createdAt", "politicaDesde", "updatedAt"
    FROM "Reservation"
    WHERE id = ${args.reservationId} AND "venueId" = ${args.venueId}
    FOR UPDATE
  `
  const reservation = rows[0]
  if (!reservation) throw new NotFoundError('Reservación no encontrada')
  return reservation
}

export async function lockTaggedRescheduleSiblings(
  tx: Prisma.TransactionClient,
  args: { venueId: string; reservationId: string },
): Promise<LockedRescheduleAppointmentHold[]> {
  return tx.$queryRaw<LockedRescheduleAppointmentHold[]>`
    SELECT id, "venueId", "startsAt", "endsAt", "productIds", "classSessionId",
           "staffId", "heldForReservationId", "windowSemantics", "partySize", "expiresAt"
    FROM "SlotHold"
    WHERE "venueId" = ${args.venueId} AND "heldForReservationId" = ${args.reservationId}
    ORDER BY id
    FOR UPDATE
  `
}

function assertHoldInterval(input: MintNormalAppointmentHoldInput): void {
  const startsAtMs = input.startsAt.getTime()
  const endsAtMs = input.endsAt.getTime()
  if (!Number.isFinite(startsAtMs) || !Number.isFinite(endsAtMs) || endsAtMs <= startsAtMs) {
    throw new BadRequestError('La ventana de la cita es inválida')
  }
  const durationMin = (endsAtMs - startsAtMs) / 60_000
  const min = input.windowSemantics === 'base' ? 1 : 5
  const max = input.windowSemantics === 'base' ? 1_440 : 480
  if (durationMin < min || durationMin > max) {
    throw new BadRequestError(`La duración de la reserva temporal debe estar entre ${min} y ${max} minutos`)
  }
}

export async function mintNormalAppointmentHold(input: MintNormalAppointmentHoldInput): Promise<MintedNormalAppointmentHold> {
  assertHoldInterval(input)
  const { productIds } = normalizeBookedProductIds({ productIds: input.productIds })

  return withSerializableRetry(
    async tx => {
      // 🔴 Fase 1 — el gate va DENTRO de esta transacción, antes de tocar capacidad. Antes
      // corría en el controlador, en una transacción corta aparte: entre esa lectura y este
      // minteo cabía un rechazo, y el cliente rechazado se quedaba con el lugar apartado diez
      // minutos. `undefined` = no viene de una superficie pública (staff), no se gatea.
      if (input.customerId !== undefined) {
        await assertCustomerCanCreateReservation(tx, { customerId: input.customerId, venueId: input.venueId })
      }

      const settings = await getReservationSettings(input.venueId, tx)
      // hz:390a177e:D1: se aparta el rato que se revisa y que después se guarda: lo que dura hoy, con sus extras una vez.
      const { finalEndsAt: heldEndsAt, blockedEndsAt } = await resolveAppointmentWindow(tx, {
        venueId: input.venueId,
        productIds,
        startsAt: input.startsAt,
        baseEndsAt: input.endsAt,
        traeExtras: input.windowSemantics !== 'base',
        modifierSelections: input.modifierSelections ?? [],
        settings,
      })

      await lockAppointmentVenue(tx, input.venueId)
      const checkedAt = new Date()
      if (!settings.publicBooking.enabled) {
        throw new BadRequestError('Las reservaciones en línea no están habilitadas')
      }
      // hz:a71fa74a:D7: su cita ya quedó y el apartado llegó después: guardarlo ocuparía otro lugar por nadie.
      if (
        input.id &&
        (await tx.reservation.findUnique({ where: { idempotencyKey: llaveDelApartado(input.venueId, input.id) }, select: { id: true } }))
      ) {
        throw invalidHold()
      }
      // hz:a71fa74a:D7: el mismo pedido otra vez (el navegador lo reenvió) recibe el apartado que ya tiene, no un choque consigo mismo.
      if (input.id) {
        const previo = await tx.slotHold.findUnique({
          where: { id: input.id },
          include: { reservationCheckout: { select: { id: true } } },
        })
        if (previo) {
          const esElMismo =
            previo.venueId === input.venueId &&
            previo.expiresAt > checkedAt &&
            sameDate(previo.startsAt, input.startsAt) &&
            sameDate(previo.endsAt, heldEndsAt) &&
            sameOrderedStrings(previo.productIds, productIds) &&
            (!input.staffId || previo.staffId === input.staffId) &&
            !previo.heldForReservationId &&
            !previo.reservationCheckout
          if (!esElMismo) throw invalidHold()
          return { id: previo.id, expiresAt: previo.expiresAt, staffId: previo.staffId }
        }
      }
      if (input.reemplaza) {
        await tx.slotHold.deleteMany({
          where: { id: input.reemplaza, venueId: input.venueId, heldForReservationId: null, reservationCheckout: null },
        })
      }
      enforceBookingWindow(input.startsAt, settings.scheduling, checkedAt)
      await exigirHorarioDelNegocio(tx, { ...input, endsAt: heldEndsAt, settings })

      if (input.staffId && settings.publicBooking.showStaffPicker !== true) {
        throw new BadRequestError('La selección de profesionista no está habilitada para este negocio')
      }

      let effectiveStaffId: string | null = null
      if (input.staffId || shouldAutoAssign(true, settings)) {
        effectiveStaffId = await resolveStaffAssignment(tx, {
          venueId: input.venueId,
          productIds,
          startsAt: input.startsAt,
          endsAt: heldEndsAt,
          blockedEndsAt,
          checkedAt,
          settings,
          requestedStaffId: input.staffId,
        })
      }

      const externalBlock = await checkExternalBusyBlock(tx, {
        venueId: input.venueId,
        staffId: effectiveStaffId,
        startsAt: input.startsAt,
        endsAt: blockedEndsAt,
      })
      if (externalBlock) {
        throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
      }

      const globalLimit = isStaffAware(settings)
        ? (settings.scheduling.pacingMaxPerSlot ?? null)
        : effectiveAppointmentPacing(settings.scheduling.pacingMaxPerSlot)
      if (globalLimit !== null) {
        const { reservations, holds } = await countAppointmentOccupancy(tx, {
          venueId: input.venueId,
          startsAt: input.startsAt,
          endsAt: heldEndsAt,
          blockedEndsAt,
          checkedAt,
        })
        if (reservations + holds >= globalLimit) {
          throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
        }
      }

      const expiresAt = new Date(checkedAt.getTime() + SLOT_HOLD_TTL_MS)
      return tx.slotHold.create({
        data: {
          id: input.id,
          venueId: input.venueId,
          startsAt: input.startsAt,
          endsAt: heldEndsAt,
          productIds,
          classSessionId: null,
          staffId: effectiveStaffId,
          heldForReservationId: null,
          windowSemantics: input.windowSemantics ?? null,
          partySize: Math.max(1, input.partySize ?? 1),
          expiresAt,
          fingerprint: input.fingerprint ?? null,
        },
        select: { id: true, expiresAt: true, staffId: true },
      })
    },
    { reintentarInterbloqueo: true, etiqueta: 'mintNormalAppointmentHold' },
  )
}

export async function mintRescheduleAppointmentHold(input: MintRescheduleAppointmentHoldInput): Promise<MintedNormalAppointmentHold> {
  if (!validDate(input.requestedStartsAt) || (input.requestedEndsAt !== undefined && !validDate(input.requestedEndsAt))) {
    throw new BadRequestError('Fechas inválidas')
  }

  return withSerializableRetry(async tx => {
    const settings = await getReservationSettings(input.venueId, tx, true)
    await lockAppointmentVenue(tx, input.venueId)
    const reservation = await lockReservationForReschedule(tx, {
      venueId: input.venueId,
      reservationId: input.reservationId,
    })
    await lockTaggedRescheduleSiblings(tx, {
      venueId: input.venueId,
      reservationId: reservation.id,
    })
    const venue = await tx.venue.findUnique({
      where: { id: input.venueId },
      select: { type: true, timezone: true },
    })
    if (!venue) throw new NotFoundError('Negocio no encontrado')
    const checkedAt = (input.clock ?? (() => new Date()))()

    if (reservation.classSessionId !== null) {
      throw new BadRequestError('Las clases se reagendan eligiendo otra sesión; no requieren reservar el horario.')
    }
    assertReschedulePolicy(reservation, politicaConQueReservo(settings, reservation), checkedAt)
    await rechazarCambioSiEmpezo(tx, { venueId: input.venueId, reservationId: reservation.id }, reservation.startsAt, checkedAt)
    const productIds = reservationBookedProductIds(reservation)
    const derivedEndsAt = fixedReservationEndsAt(reservation, input.requestedStartsAt)
    const blockedEndsAt = applyBufferToEndsAt(derivedEndsAt, await resolveBufferAfterMin(tx, { venueId: input.venueId, productIds }))
    if (input.requestedEndsAt && Math.abs(input.requestedEndsAt.getTime() - derivedEndsAt.getTime()) > 60_000) {
      throw new BadRequestError('La duración del horario no coincide con el servicio.')
    }
    if (input.requestedStartsAt.getTime() < checkedAt.getTime()) {
      throw new ConflictError('Ese horario ya pasó, elige otro.')
    }
    const { scheduling } = settings
    const deMesa = recibeMesas(venue.type) && (await esDeMesa(tx, input.venueId, productIds))
    const dura = duraSuMesa(reservation.duration, scheduling.tableDurationMin, reservation.partySize)
    const recibe = deMesa
      ? recibeGrupoALas(input.requestedStartsAt, dura, settings, venue.timezone)
      : targetFitsVenueGrid(input.requestedStartsAt, derivedEndsAt, settings, venue.timezone)
    if (!recibe) {
      throw new ConflictError('Ese horario ya no está disponible, elige otro.')
    }

    await tx.slotHold.deleteMany({
      where: { venueId: input.venueId, heldForReservationId: reservation.id },
    })

    enforceBookingWindow(input.requestedStartsAt, settings.scheduling, checkedAt)
    if (isStaffAware(settings) && reservation.assignedStaffId === null) {
      throw new ConflictError('El profesionista de esta cita ya no está disponible. Contacta al negocio.')
    }
    if (reservation.assignedStaffId) {
      if (isStaffAware(settings)) {
        await assertStaffEligibleForPersistedProducts(tx, {
          venueId: input.venueId,
          staffId: reservation.assignedStaffId,
          productIds,
          startsAt: input.requestedStartsAt,
          endsAt: derivedEndsAt,
          blockedEndsAt,
          checkedAt,
          settings,
          excludeReservationId: reservation.id,
        })
      } else {
        await assertLegacyStaffEligible(tx, {
          venueId: input.venueId,
          staffId: reservation.assignedStaffId,
          startsAt: input.requestedStartsAt,
          endsAt: derivedEndsAt,
          blockedEndsAt,
          checkedAt,
          excludeReservationId: reservation.id,
        })
      }
    } else {
      const venueBlock = await checkExternalBusyBlock(tx, {
        venueId: input.venueId,
        staffId: null,
        startsAt: input.requestedStartsAt,
        endsAt: blockedEndsAt,
      })
      if (venueBlock) {
        throw new ConflictError('Este horario fue bloqueado por un evento de calendario externo')
      }
    }

    // hz:dfe25992:D22: una reserva de MESA no se topa como una cita (una a la vez) sino con las mesas y con «Máximo por horario».
    const salon = await salonAlCambiar(tx, { reserva: reservation, venue, fecha: input.requestedStartsAt, scheduling })
    if (salon) {
      const nueva = { inicio: input.requestedStartsAt.getTime(), fin: derivedEndsAt.getTime(), personas: reservation.partySize }
      if (!quedaLugar(salon, scheduling.pacingMaxPerSlot, nueva)) throw sinMesa()
    }

    const globalLimit = isStaffAware(settings)
      ? (settings.scheduling.pacingMaxPerSlot ?? null)
      : effectiveAppointmentPacing(settings.scheduling.pacingMaxPerSlot)
    // hz:bea1acdf:D2: un evento solo no ocupa el lugar de una cita; su cupo se revisa al confirmar, igual que al reservarlo.
    const principal = await tx.product.findFirst({ where: { id: productIds[0], venueId: input.venueId }, select: { type: true } })
    if (!salon && globalLimit !== null && principal?.type !== 'EVENT') {
      const { reservations, holds } = await countAppointmentOccupancy(tx, {
        venueId: input.venueId,
        startsAt: input.requestedStartsAt,
        endsAt: derivedEndsAt,
        blockedEndsAt,
        checkedAt,
        excludeReservationId: reservation.id,
      })
      if (reservations + holds >= globalLimit) {
        throw new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')
      }
    }

    const expiresAt = new Date(checkedAt.getTime() + SLOT_HOLD_TTL_MS)
    return tx.slotHold.create({
      data: {
        venueId: reservation.venueId,
        startsAt: input.requestedStartsAt,
        endsAt: derivedEndsAt,
        productIds,
        classSessionId: null,
        staffId: reservation.assignedStaffId,
        heldForReservationId: reservation.id,
        windowSemantics: null,
        partySize: reservation.partySize,
        expiresAt,
        fingerprint: null,
      },
      select: { id: true, expiresAt: true, staffId: true },
    })
  })
}

/** Tenant/live preflight only. Exact authorization is repeated under row lock. */
export async function fastFailLiveHold(args: { venueId: string; holdId: string; checkedAt?: Date }): Promise<{ id: string }> {
  const hold = await prisma.slotHold.findFirst({
    where: { id: args.holdId, venueId: args.venueId },
    select: { id: true, expiresAt: true },
  })
  const checkedAt = args.checkedAt ?? new Date()
  if (!hold || hold.expiresAt.getTime() <= checkedAt.getTime()) throw invalidHold()
  return { id: hold.id }
}

export async function lockAndValidateNormalAppointmentHold(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    holdId: string
    startsAt: Date
    rawEndsAt: Date
    finalEndsAt: Date
    productIds: string[]
    requestedStaffId?: string
    requestedStaffWasProvided: boolean
    windowSemantics?: 'base'
    /**
     * hz:ea4f509b:D7 (A4): sólo la finalización de SU cita por pagar consume un apartado ligado a una cita ESPERANDO_PAGO; a ella
     * se le acepta además el apartado que ya cubre la preparación (`endsAt` = `blockedEndsAt`). Cualquier otra alta lo rechaza.
     */
    apartadoDePago?: { checkoutId: string; blockedEndsAt: Date }
    clock?: () => Date
  },
): Promise<{ id: string; staffId: string | null; checkedAt: Date }> {
  const rows = await tx.$queryRaw<(LockedNormalAppointmentHold & { citaPorPagarId?: string | null })[]>`
    SELECT id, "venueId", "startsAt", "endsAt", "productIds", "classSessionId",
           "staffId", "heldForReservationId", "windowSemantics", "expiresAt",
           (SELECT rc.id FROM "ReservationCheckout" rc
             WHERE rc."holdId" = "SlotHold".id AND rc.status = 'ESPERANDO_PAGO') AS "citaPorPagarId"
    FROM "SlotHold"
    WHERE id = ${args.holdId} AND "venueId" = ${args.venueId}
    FOR UPDATE
  `
  const checkedAt = (args.clock ?? (() => new Date()))()
  const hold = rows[0]
  if (
    !hold ||
    hold.expiresAt.getTime() <= checkedAt.getTime() ||
    hold.classSessionId !== null ||
    hold.heldForReservationId !== null ||
    hold.windowSemantics !== (args.windowSemantics ?? null) ||
    !sameOrderedStrings(hold.productIds, args.productIds) ||
    !sameDate(hold.startsAt, args.startsAt) ||
    (hold.citaPorPagarId ?? null) !== (args.apartadoDePago?.checkoutId ?? null)
  ) {
    throw invalidHold()
  }

  const expectedEndsAt = args.windowSemantics === 'base' ? args.finalEndsAt : args.rawEndsAt
  const cubreLaPreparacion = args.apartadoDePago !== undefined && sameDate(hold.endsAt, args.apartadoDePago.blockedEndsAt)
  if (!sameDate(hold.endsAt, expectedEndsAt) && !cubreLaPreparacion) {
    if (args.windowSemantics === 'base') throw appointmentWindowChanged()
    throw invalidHold()
  }
  if (args.requestedStaffWasProvided && (args.requestedStaffId ?? null) !== hold.staffId) throw invalidHold()

  return { id: hold.id, staffId: hold.staffId, checkedAt }
}

export async function lockAndValidateRescheduleAppointmentHold(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    holdId: string
    reservation: LockedRescheduleReservation
    requestedStartsAt: Date
    settings: AjustesConHistorial
    clock?: () => Date
  },
): Promise<{
  id: string
  checkedAt: Date
  endsAt: Date
  productIds: string[]
  staffId: string | null
}> {
  const rows = await tx.$queryRaw<LockedRescheduleAppointmentHold[]>`
    SELECT id, "venueId", "startsAt", "endsAt", "productIds", "classSessionId",
           "staffId", "heldForReservationId", "windowSemantics", "partySize", "expiresAt"
    FROM "SlotHold"
    WHERE id = ${args.holdId} AND "venueId" = ${args.venueId}
    FOR UPDATE
  `
  const checkedAt = (args.clock ?? (() => new Date()))()
  const hold = rows[0]
  // hz:dfe25992:D31: con apartado, éste es el único lugar que revisa las reglas del cambio: la clienta lee la razón, no «tu reserva temporal».
  await rechazarCambioSiEmpezo(tx, { venueId: args.venueId, reservationId: args.reservation.id }, args.reservation.startsAt, checkedAt)
  assertReschedulePolicy(args.reservation, politicaConQueReservo(args.settings, args.reservation), checkedAt)
  let productIds: string[]
  let endsAt: Date
  try {
    productIds = reservationBookedProductIds(args.reservation)
    endsAt = fixedReservationEndsAt(args.reservation, args.requestedStartsAt)
  } catch {
    throw invalidHold()
  }

  if (
    !hold ||
    !validDate(args.requestedStartsAt) ||
    hold.expiresAt.getTime() <= checkedAt.getTime() ||
    args.reservation.classSessionId !== null ||
    hold.classSessionId !== null ||
    hold.windowSemantics !== null ||
    !sameDate(hold.startsAt, args.requestedStartsAt) ||
    !sameDate(hold.endsAt, endsAt) ||
    hold.partySize !== args.reservation.partySize
  ) {
    throw invalidHold()
  }

  const taggedIdentity =
    hold.heldForReservationId === args.reservation.id &&
    sameOrderedStrings(hold.productIds, productIds) &&
    hold.staffId === args.reservation.assignedStaffId
  if (!taggedIdentity) throw invalidHold()

  return {
    id: hold.id,
    checkedAt,
    endsAt,
    productIds,
    staffId: args.reservation.assignedStaffId,
  }
}
