import { Prisma, StaffRole, type ReservationSettings } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { logAction } from './activity-log.service'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { canVenueChargeOnline } from '../payments/ecommerceCapability'
import { isLiveSlotHold, lockAppointmentVenue } from './appointmentStaffAssignment.service'
import { PIDE_PROFESIONISTA, PROFESIONISTA_ACTIVO } from './productStaff.service'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { getContext } from '@/observability/executionContext'
import { agregarPoliticaAnterior } from '@/services/reservation/politicaConQueReservo'
import { exigirNochesSinEncimar, otroDia } from '@/services/reservation/ratoAbierto'

export { isStaffAware } from '@/services/reservation/reservationStaffMode'

// ==========================================
// RESERVATION SETTINGS — Typed config from ReservationSettings model
// Replaces moduleService.getModuleConfig() for reservations
// ==========================================

export interface DaySchedule {
  enabled: boolean
  ranges: { open: string; close: string }[] // "09:00", "22:00" — venue local time
}

export interface OperatingHours {
  monday: DaySchedule
  tuesday: DaySchedule
  wednesday: DaySchedule
  thursday: DaySchedule
  friday: DaySchedule
  saturday: DaySchedule
  sunday: DaySchedule
  /**
   * hz:nube0000:na2e9b25: el horario de UNA fecha («2027-01-01»), que le gana al de su día. Lo cuelga `getReservationSettings` desde
   * `ReservationDateOverride`; nunca se guarda en `ReservationSettings.operatingHours` ni sale a las apps (`soloLaSemana`).
   */
  fechas?: Record<string, DaySchedule>
}

export function getDefaultOperatingHours(): OperatingHours {
  const defaultDay: DaySchedule = { enabled: true, ranges: [{ open: '09:00', close: '22:00' }] }
  const closedDay: DaySchedule = { enabled: false, ranges: [] }
  return {
    monday: defaultDay,
    tuesday: defaultDay,
    wednesday: defaultDay,
    thursday: defaultDay,
    friday: defaultDay,
    saturday: defaultDay,
    sunday: closedDay,
  }
}

export interface ReservationConfig {
  scheduling: {
    slotIntervalMin: number
    defaultDurationMin: number
    /** Las reservas de MESA en línea (hz:dfe25992:D22). `null` = automático, según cuántas personas son. */
    tableDurationMin: number | null
    autoConfirm: boolean
    maxAdvanceDays: number
    minNoticeMin: number
    noShowGraceMin: number
    /// Fase 9 — aviso nocturno de renovación. Apagado por defecto: manda mensajes al
    /// cliente con el nombre del negocio, así que prenderlo es decisión suya.
    nightlyOutreachEnabled: boolean
    pacingMaxPerSlot: number | null
    onlineCapacityPercent: number
    capacityMode: 'pacing' | 'per_staff'
  }
  deposits: {
    enabled: boolean
    mode: 'none' | 'card_hold' | 'deposit' | 'prepaid'
    percentageOfTotal: number | null
    fixedAmount: number | null
    requiredForPartySizeGte: number | null
    paymentWindowHrs: number | null
  }
  /**
   * Type-aware upfront payment defaults (Phase 3 of public booking redesign).
   * Square's pattern: classes default to 'required' (pay-now to hold the spot),
   * appointments default to 'at_venue' (pay on arrival). Per-product Product.upfrontPolicy
   * overrides these — see resolveUpfrontPolicy() in reservation.public.controller.ts.
   */
  payments: {
    appointmentUpfrontDefault: 'required' | 'at_venue' | 'optional'
    classUpfrontDefault: 'required' | 'at_venue' | 'optional'
  }
  cancellation: {
    allowCustomerCancel: boolean
    minHoursBeforeStart: number | null
    forfeitDeposit: boolean
    noShowFeePercent: number | null
    creditRefundMode: 'NEVER' | 'ALWAYS' | 'TIME_BASED'
    creditFreeRefundHoursBefore: number
    creditLateRefundPercent: number
    creditNoShowRefund: boolean
    allowCustomerReschedule: boolean
  }
  waitlist: {
    enabled: boolean
    maxSize: number
    priorityMode: 'fifo' | 'party_size' | 'broadcast'
    notifyWindowMin: number
  }
  reminders: {
    enabled: boolean
    channels: string[]
    minutesBefore: number[]
  }
  publicBooking: {
    enabled: boolean
    requirePhone: boolean
    requireEmail: boolean
    requireAccount: boolean
    /// Fase 1 — el venue aprueba a mano a cada cliente nuevo antes de dejarlo reservar.
    requireCustomerApproval: boolean
    customerApprovalNotificationRoles: StaffRole[]
    showStaffPicker: boolean
  }
  /**
   * Google Calendar Sync (Phase 2) — controls per-venue behavior when staff or
   * the venue admin has connected a Google Calendar via /api/v1/google-calendar.
   * These fields gate the push direction; pull-direction blocking is always on
   * when a connection exists.
   */
  googleCalendar: {
    pushEnabled: boolean
    dualWrite: boolean
    eventDetailLevel: 'MINIMAL' | 'SERVICE' | 'FULL'
    removeCancelled: boolean
    classRosterInDescription: boolean
  }
  operatingHours: OperatingHours
  /**
   * Computed (read-only) capability flag — NOT stored. Whether the venue can
   * collect money online for booking surfaces (has a chargeable e-commerce
   * merchant). Populated by the dashboard settings GET controller so the UI can
   * disable the deposit/upfront toggles and show the "connect e-commerce" banner.
   * Optional because getDefaultConfig() and hot-path callers don't compute it.
   */
  canChargeOnline?: boolean
  /**
   * Computed (read-only), también sólo en el GET del panel (hz:dfe25992:D22) y sólo en los giros que reciben mesas: cuántas mesas cuentan
   * para reservar en línea, cuántos lugares suman, cuántas no dicen para cuántas personas son y si hay servicios, clases o eventos
   * activos (con ellos su página ofrece eso y no mesas).
   */
  mesasEnLinea?: { mesas: number; lugares: number; sinPersonas: number; ofreceServicios: boolean }
}

/**
 * hz:2790c379:D2: con cómo estaba la política de cancelación antes de cada cambio. Sólo para decidir sobre una reserva que ya existe
 * (`politicaConQueReservo`); nunca sale por la API.
 */
export type AjustesConHistorial = ReservationConfig & { politicasAnteriores: unknown }

type ReservationSettingsUpdateInput = Partial<{
  slotIntervalMin: number
  defaultDurationMin: number
  tableDurationMin: number | null
  autoConfirm: boolean
  maxAdvanceDays: number
  minNoticeMin: number
  noShowGraceMin: number
  /// Fase 9 — aviso nocturno de renovación (apagado por defecto).
  nightlyOutreachEnabled: boolean
  pacingMaxPerSlot: number | null
  onlineCapacityPercent: number
  capacityMode: 'pacing' | 'per_staff'
  depositMode: string
  depositFixedAmount: number | null
  depositPercentage: number | null
  depositPartySizeGte: number | null
  depositPaymentWindow: number | null
  waitlistEnabled: boolean
  waitlistMaxSize: number
  waitlistPriorityMode: string
  waitlistNotifyWindow: number
  /// ¿Sale el Calendario en las cajas de la sucursal? `calendarioEnLaCaja`.
  calendarInPos: boolean
  publicBookingEnabled: boolean
  requirePhone: boolean
  requireEmail: boolean
  requireAccount: boolean
  showStaffPicker: boolean
  requireCustomerApproval: boolean
  customerApprovalNotificationRoles: StaffRole[]
  allowCustomerCancel: boolean
  minHoursBeforeCancel: number | null
  minHoursBeforeStart: number | null
  forfeitDeposit: boolean
  noShowFeePercent: number | null
  creditRefundMode: 'NEVER' | 'ALWAYS' | 'TIME_BASED'
  creditFreeRefundHoursBefore: number
  creditLateRefundPercent: number
  creditNoShowRefund: boolean
  allowCustomerReschedule: boolean
  remindersEnabled: boolean
  reminderChannels: string[]
  reminderMinBefore: number[]
  appointmentUpfrontDefault: 'required' | 'at_venue' | 'optional'
  classUpfrontDefault: 'required' | 'at_venue' | 'optional'
  operatingHours: Prisma.InputJsonValue | typeof Prisma.DbNull
  // Google Calendar (Phase 2) — flat legacy form
  googleCalendarPushEnabled: boolean
  googleCalendarDualWrite: boolean
  googleCalendarEventDetailLevel: 'MINIMAL' | 'SERVICE' | 'FULL'
  googleCalendarRemoveCancelled: boolean
  googleCalendarClassRosterInDescription: boolean
  scheduling: Partial<ReservationConfig['scheduling']>
  deposits: Partial<ReservationConfig['deposits']>
  cancellation: Partial<ReservationConfig['cancellation']>
  waitlist: Partial<ReservationConfig['waitlist']>
  reminders: Partial<ReservationConfig['reminders']>
  publicBooking: Partial<ReservationConfig['publicBooking']>
  payments: Partial<ReservationConfig['payments']>
  googleCalendar: Partial<ReservationConfig['googleCalendar']>
}>

const cancelacionDe = (settings: ReservationSettings): ReservationConfig['cancellation'] => ({
  allowCustomerCancel: settings.allowCustomerCancel,
  minHoursBeforeStart: settings.minHoursBeforeCancel,
  forfeitDeposit: settings.forfeitDeposit,
  noShowFeePercent: settings.noShowFeePercent,
  creditRefundMode: (settings.creditRefundMode as 'NEVER' | 'ALWAYS' | 'TIME_BASED') ?? 'TIME_BASED',
  creditFreeRefundHoursBefore: settings.creditFreeRefundHoursBefore,
  creditLateRefundPercent: settings.creditLateRefundPercent,
  creditNoShowRefund: settings.creditNoShowRefund,
  allowCustomerReschedule: settings.allowCustomerReschedule,
})

/** Las fechas con horario propio que todavía cuentan. Desde dos días antes en UTC: en cualquier zona, eso incluye la noche de ayer. */
async function fechasConHorario(
  venueId: string,
  client: Prisma.TransactionClient | typeof prisma,
): Promise<Pick<OperatingHours, 'fechas'>> {
  const filas = await client.reservationDateOverride.findMany({
    where: { venueId, date: { gte: otroDia(new Date().toISOString().slice(0, 10), -2) } },
    select: { date: true, enabled: true, ranges: true },
    orderBy: { date: 'asc' },
    take: 400, // más que las 366 futuras que se dejan guardar: nunca corta una
  })
  if (filas.length === 0) return {}
  return {
    fechas: Object.fromEntries(filas.map(({ date, enabled, ranges }) => [date, { enabled, ranges: ranges as DaySchedule['ranges'] }])),
  }
}

/**
 * Get reservation settings for a venue, creating defaults if not found.
 * Returns a config object compatible with the previous moduleConfig shape.
 */
export async function getReservationSettings(
  venueId: string,
  client: Prisma.TransactionClient | typeof prisma | undefined,
  conHistorial: true,
): Promise<AjustesConHistorial>
export async function getReservationSettings(venueId: string, client?: Prisma.TransactionClient | typeof prisma): Promise<ReservationConfig>
export async function getReservationSettings(
  venueId: string,
  client: Prisma.TransactionClient | typeof prisma = prisma,
  conHistorial = false,
): Promise<ReservationConfig & { politicasAnteriores?: unknown }> {
  const settings = await client.reservationSettings.findUnique({
    where: { venueId },
  })
  const fechas = await fechasConHorario(venueId, client)

  if (!settings) {
    // Return defaults (same as DB defaults in the model)
    const deFabrica = getDefaultConfig()
    return {
      ...(conHistorial && { politicasAnteriores: null }),
      ...deFabrica,
      operatingHours: { ...deFabrica.operatingHours, ...fechas },
    }
  }

  return {
    ...(conHistorial && { politicasAnteriores: settings.politicasAnteriores }),
    scheduling: {
      slotIntervalMin: settings.slotIntervalMin,
      defaultDurationMin: settings.defaultDurationMin,
      tableDurationMin: settings.tableDurationMin,
      autoConfirm: settings.autoConfirm,
      maxAdvanceDays: settings.maxAdvanceDays,
      minNoticeMin: settings.minNoticeMin,
      noShowGraceMin: settings.noShowGraceMin,
      nightlyOutreachEnabled: settings.nightlyOutreachEnabled,
      pacingMaxPerSlot: settings.pacingMaxPerSlot,
      onlineCapacityPercent: settings.onlineCapacityPercent,
      capacityMode: settings.capacityMode === 'per_staff' ? 'per_staff' : 'pacing',
    },
    deposits: {
      enabled: settings.depositMode !== 'none',
      mode: settings.depositMode as ReservationConfig['deposits']['mode'],
      percentageOfTotal: settings.depositPercentage,
      fixedAmount: settings.depositFixedAmount ? Number(settings.depositFixedAmount) : null,
      requiredForPartySizeGte: settings.depositPartySizeGte,
      paymentWindowHrs: settings.depositPaymentWindow,
    },
    payments: {
      appointmentUpfrontDefault:
        (settings.appointmentUpfrontDefault as ReservationConfig['payments']['appointmentUpfrontDefault']) ?? 'at_venue',
      classUpfrontDefault: (settings.classUpfrontDefault as ReservationConfig['payments']['classUpfrontDefault']) ?? 'required',
    },
    cancellation: cancelacionDe(settings),
    waitlist: {
      enabled: settings.waitlistEnabled,
      maxSize: settings.waitlistMaxSize,
      priorityMode: settings.waitlistPriorityMode as ReservationConfig['waitlist']['priorityMode'],
      notifyWindowMin: settings.waitlistNotifyWindow,
    },
    reminders: {
      enabled: settings.remindersEnabled,
      // La MCP los guardaba en minúsculas y el panel no los reconocía.
      channels: settings.reminderChannels.map(channel => channel.toUpperCase()),
      minutesBefore: settings.reminderMinBefore,
    },
    publicBooking: {
      enabled: settings.publicBookingEnabled,
      requirePhone: settings.requirePhone,
      requireEmail: settings.requireEmail,
      requireAccount: settings.requireAccount ?? false,
      requireCustomerApproval: settings.requireCustomerApproval ?? false,
      customerApprovalNotificationRoles: settings.customerApprovalNotificationRoles ?? [],
      showStaffPicker: settings.showStaffPicker ?? false,
    },
    googleCalendar: {
      pushEnabled: settings.googleCalendarPushEnabled,
      dualWrite: settings.googleCalendarDualWrite,
      eventDetailLevel: ((['MINIMAL', 'SERVICE', 'FULL'] as const).includes(
        settings.googleCalendarEventDetailLevel as 'MINIMAL' | 'SERVICE' | 'FULL',
      )
        ? settings.googleCalendarEventDetailLevel
        : 'FULL') as 'MINIMAL' | 'SERVICE' | 'FULL',
      removeCancelled: settings.googleCalendarRemoveCancelled,
      classRosterInDescription: settings.googleCalendarClassRosterInDescription,
    },
    operatingHours: {
      ...(settings.operatingHours ? (settings.operatingHours as unknown as OperatingHours) : getDefaultOperatingHours()),
      ...fechas,
    },
  }
}

/**
 * Ensure settings exist for a venue (upsert with defaults).
 */
export async function ensureReservationSettings(venueId: string) {
  return prisma.reservationSettings.upsert({
    where: { venueId },
    create: { venueId },
    update: {},
  })
}

/**
 * ¿Este cambio PRENDE un cobro en línea (depósito o pago por adelantado) que hoy no rige?
 *
 * «Lo que rige hoy» es la fila guardada o, si no hay fila, el MISMO default con el que ya se leen
 * los ajustes y se reservan clases (getDefaultConfig: clases 'required', citas 'at_venue', sin
 * depósito). 🔴 D18 (5-nov-2026): antes se comparaba contra 'at_venue' y un negocio sin fila ni
 * Stripe recibía 400 al guardar CUALQUIER ajuste, porque el panel reenvía el 'required' que le
 * muestra. Reenviar lo que ya rige no prende ningún cobro nuevo. Lo usan el panel y la MCP.
 */
export function prendeCobroEnLinea(
  current: { depositMode?: string | null; appointmentUpfrontDefault?: string | null; classUpfrontDefault?: string | null } | null,
  next: { depositMode?: unknown; appointmentUpfrontDefault?: unknown; classUpfrontDefault?: unknown },
): boolean {
  const defaults = getDefaultConfig()
  const prende = (siguiente: unknown, actual: string | null | undefined, porDefecto: string, apagado: string) =>
    typeof siguiente === 'string' && siguiente !== apagado && (actual ?? porDefecto) === apagado
  return (
    prende(next.depositMode, current?.depositMode, defaults.deposits.mode, 'none') ||
    prende(next.appointmentUpfrontDefault, current?.appointmentUpfrontDefault, defaults.payments.appointmentUpfrontDefault, 'at_venue') ||
    prende(next.classUpfrontDefault, current?.classUpfrontDefault, defaults.payments.classUpfrontDefault, 'at_venue')
  )
}

interface AjusteDeDeposito {
  depositMode?: unknown
  depositFixedAmount?: unknown
  depositPercentage?: unknown
}

export const MENSAJE_DEPOSITO_SIN_MONTO =
  'Para pedir depósito o prepago elige un monto fijo o un porcentaje (100 % cobra el total). Sin eso no se cobra nada al reservar.'

/**
 * ¿Este cambio deja PRENDIDO un depósito que no cobra nada (sin monto fijo ni porcentaje, o en cero)? `calculateDepositAmount` lo toma
 * como «sin depósito» y nadie avisaba (hz:0ce0cab8:D14). Quien ya lo tenía así sigue pudiendo guardar sus demás ajustes.
 */
export function dejaDepositoSinMonto(current: AjusteDeDeposito | null, next: AjusteDeDeposito): boolean {
  const queda = (campo: keyof AjusteDeDeposito) => (next[campo] !== undefined ? next[campo] : current?.[campo])
  const sinMonto = (modo: unknown, fijo: unknown, porcentaje: unknown) =>
    (modo ?? 'none') !== 'none' && !Number(fijo) && !Number(porcentaje)
  return (
    sinMonto(queda('depositMode'), queda('depositFixedAmount'), queda('depositPercentage')) &&
    !sinMonto(current?.depositMode, current?.depositFixedAmount, current?.depositPercentage)
  )
}

export function exigirCuentaParaAprobar(
  current: { requireAccount?: boolean; requireCustomerApproval?: boolean } | null | undefined,
  normalized: Record<string, unknown>,
): void {
  // 🔴 Fase 1 — aprobar clientes exige que se pida cuenta: sin cuenta no hay a quién
  // aprobar. El CHECK de la migración lo garantiza en la base, pero ahí el fallo sale como
  // un 500 ilegible; aquí sale como una instrucción de qué prender primero. Se evalúa
  // contra la fila ACTUAL, no sólo contra el payload: prender la aprobación en un venue que
  // ya pide cuenta es válido aunque el payload no mencione `requireAccount`.
  const nextRequireApproval =
    typeof normalized.requireCustomerApproval === 'boolean'
      ? normalized.requireCustomerApproval
      : (current?.requireCustomerApproval ?? false)
  const nextRequireAccount = typeof normalized.requireAccount === 'boolean' ? normalized.requireAccount : (current?.requireAccount ?? false)
  if (nextRequireApproval && !nextRequireAccount) {
    throw new BadRequestError(
      'Para aprobar clientes primero activa "Requerir cuenta" en Reservaciones > Configuración: sin cuenta no hay a quién aprobar.',
    )
  }
}

/** hz:15ec4b14:D14: los servicios de cita que nadie activo tiene asignados. Agendando por profesionista no ofrecen ninguna hora en línea. */
export function serviciosSinNadie(
  db: Prisma.TransactionClient | typeof prisma,
  venueId: string,
): Promise<Array<{ id: string; name: string }>> {
  return db.product.findMany({
    where: {
      venueId,
      ...PIDE_PROFESIONISTA,
      productStaff: { none: { venueId, ...PROFESIONISTA_ACTIVO } },
    },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  })
}

/**
 * Update reservation settings for a venue.
 */
export async function updateReservationSettings(venueId: string, data: ReservationSettingsUpdateInput) {
  const normalized = normalizeReservationSettingsUpdate(data)

  // card_hold exists in the schema (DepositStatus.CARD_HOLD — the SetupIntent design) but the
  // charge path is NOT built: reservation.public.controller and reservation.consumer.service
  // both throw on it, so PERSISTING it breaks every public/app booking for the venue
  // (config-trap found 2026-07-29 during the Square competitive sweep). Reject at write time
  // until the feature ships. The dashboard shows the option disabled and the MCP no longer
  // offers it — this is the backstop for raw API calls. Covers flat AND nested payloads
  // because normalize maps both into normalized.depositMode.
  if (normalized.depositMode === 'card_hold') {
    throw new BadRequestError('La retención de tarjeta aún no está disponible. Usa depósito o prepago mientras tanto.')
  }

  const settings = await withSerializableRetry(async tx => {
    const current = await tx.reservationSettings.findUnique({ where: { venueId } })

    // Only a genuine off→on transition needs the merchant rail. A legacy venue
    // may safely resave an already-charging value even when its rail is missing.
    const enablesCharging = prendeCobroEnLinea(current, {
      depositMode: normalized.depositMode,
      appointmentUpfrontDefault: normalized.appointmentUpfrontDefault,
      classUpfrontDefault: normalized.classUpfrontDefault,
    })

    if (enablesCharging && !(await canVenueChargeOnline(venueId))) {
      // Hoy sólo Stripe Connect cobra reservaciones en línea (canVenueChargeOnline); Mercado Pago no.
      throw new BadRequestError(
        'Para cobrar por adelantado o pedir depósito en reservaciones necesitas conectar Stripe en Configuración › Integraciones. Mientras tanto elige «Pagar en el local» (y «Sin depósito»).',
      )
    }

    if (dejaDepositoSinMonto(current, normalized)) throw new BadRequestError(MENSAJE_DEPOSITO_SIN_MONTO)

    exigirCuentaParaAprobar(current, normalized)

    const wasStaffAware = current?.capacityMode === 'per_staff' || current?.showStaffPicker === true
    const nextCapacityMode = typeof normalized.capacityMode === 'string' ? normalized.capacityMode : (current?.capacityMode ?? 'pacing')
    const nextShowStaffPicker =
      typeof normalized.showStaffPicker === 'boolean' ? normalized.showStaffPicker : (current?.showStaffPicker ?? false)
    const activatesStaffAware = !wasStaffAware && (nextCapacityMode === 'per_staff' || nextShowStaffPicker)

    if (activatesStaffAware) {
      const services = await serviciosSinNadie(tx, venueId)
      if (services.length > 0) {
        const nombres = services.slice(0, 5).map(service => service.name)
        const lista = services.length > 5 ? `${nombres.join(', ')} y ${services.length - 5} más` : nombres.join(', ')
        throw new BadRequestError(
          `Falta decir quién atiende: ${lista}. Elígelo en «Profesionistas por servicio» y vuelve a guardar.`,
          'SERVICES_WITHOUT_STAFF',
          { services },
        )
      }

      await lockAppointmentVenue(tx, venueId)
      const checkedAt = new Date()
      const sinNadie: Prisma.ReservationWhereInput = {
        venueId,
        assignedStaffId: null,
        classSessionId: null,
        status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] },
        endsAt: { gt: checkedAt },
        product: { type: 'APPOINTMENTS_SERVICE' },
      }
      // hz:15ec4b14:D14: van las primeras 50 con lo que hace falta para reconocerlas y asignarlas en la misma pantalla.
      const unstaffedReservations = await tx.reservation.findMany({
        where: sinNadie,
        select: {
          id: true,
          confirmationCode: true,
          status: true,
          startsAt: true,
          guestName: true,
          productId: true,
          product: { select: { name: true } },
          customer: { select: { firstName: true, lastName: true } },
        },
        orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
        take: 50,
      })
      if (unstaffedReservations.length > 0) {
        const total = await tx.reservation.count({ where: sinNadie })
        const cuantas =
          total === 1
            ? 'Hay 1 cita próxima sin nadie asignado. Pon quién la atiende'
            : `Hay ${total} citas próximas sin nadie asignado. Pon quién atiende cada una`
        throw new ConflictError(`${cuantas} y vuelve a guardar.`, 'APPOINTMENTS_WITHOUT_STAFF', {
          confirmationCodes: unstaffedReservations.map(reservation => reservation.confirmationCode).sort(),
          total,
          reservations: unstaffedReservations.map(({ product, customer, guestName, ...reservation }) => ({
            ...reservation,
            serviceName: product?.name ?? null,
            customerName: [customer?.firstName, customer?.lastName].filter(Boolean).join(' ') || guestName || null, // como lo dice la ficha de la cita
          })),
        })
      }

      const nullStaffHolds = await tx.slotHold.findMany({
        where: {
          venueId,
          classSessionId: null,
          staffId: null,
          productIds: { isEmpty: false },
          expiresAt: { gt: checkedAt },
        },
        select: {
          expiresAt: true,
          heldForReservationId: true,
          heldForReservation: { select: { status: true } },
        },
      })
      if (nullStaffHolds.some(hold => isLiveSlotHold(hold, checkedAt))) {
        throw new ConflictError('Hay clientes reservando en este momento; intenta de nuevo en unos minutos.')
      }
    }

    // Una semana nueva no se puede encimar con la noche de una fecha que ya tiene su horario (ni al revés: `fechasEspeciales`).
    if (data.operatingHours) {
      const { fechas } = await fechasConHorario(venueId, tx)
      const semana = data.operatingHours === Prisma.DbNull ? getDefaultOperatingHours() : (data.operatingHours as unknown as OperatingHours)
      if (fechas) {
        const { timezone } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
        exigirNochesSinEncimar({ ...semana, fechas }, Object.keys(fechas), timezone)
      }
    }

    // hz:2790c379:D2: quien ya reservó conserva la política de cancelación que regía hasta ahora (sin fila, la de fábrica).
    const regia = current ? cancelacionDe(current) : getDefaultConfig().cancellation
    const { minHoursBeforeCancel = regia.minHoursBeforeStart } = normalized
    const politicasAnteriores = agregarPoliticaAnterior(
      current?.politicasAnteriores,
      regia,
      { ...regia, ...normalized, minHoursBeforeStart: minHoursBeforeCancel } as ReservationConfig['cancellation'],
      new Date(),
    )
    // En una copia: `normalized` vive fuera del reintento.
    const datos = {
      ...normalized,
      ...(politicasAnteriores && { politicasAnteriores: politicasAnteriores as unknown as Prisma.InputJsonValue }),
    }

    return tx.reservationSettings.upsert({
      where: { venueId },
      create: { venueId, ...(datos as Omit<Prisma.ReservationSettingsUncheckedCreateInput, 'venueId'>) },
      update: datos,
      omit: { politicasAnteriores: true },
    })
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'RESERVATION_SETTINGS_UPDATED',
    entity: 'ReservationSettings',
    entityId: settings.id,
    data: { venueId },
  })

  return settings
}

// Exportada sólo para poder probarla: es el mapeo del contrato de la API a columnas, y un
// campo que se cae aquí desaparece EN SILENCIO — el PUT responde 200 y no cambia nada. Así
// se perdió el switch de aprobación de clientes hasta que lo cazó una auditoría.
export function normalizeReservationSettingsUpdate(data: ReservationSettingsUpdateInput): Prisma.ReservationSettingsUpdateInput {
  const normalized: Prisma.ReservationSettingsUpdateInput = {}

  // Flat payload support (legacy)
  if (data.slotIntervalMin !== undefined) normalized.slotIntervalMin = data.slotIntervalMin
  if (data.defaultDurationMin !== undefined) normalized.defaultDurationMin = data.defaultDurationMin
  if (data.tableDurationMin !== undefined) normalized.tableDurationMin = data.tableDurationMin
  if (data.autoConfirm !== undefined) normalized.autoConfirm = data.autoConfirm
  if (data.maxAdvanceDays !== undefined) normalized.maxAdvanceDays = data.maxAdvanceDays
  if (data.minNoticeMin !== undefined) normalized.minNoticeMin = data.minNoticeMin
  if (data.noShowGraceMin !== undefined) normalized.noShowGraceMin = data.noShowGraceMin
  if (data.nightlyOutreachEnabled !== undefined) normalized.nightlyOutreachEnabled = data.nightlyOutreachEnabled
  if (data.pacingMaxPerSlot !== undefined) normalized.pacingMaxPerSlot = data.pacingMaxPerSlot
  if (data.onlineCapacityPercent !== undefined) normalized.onlineCapacityPercent = data.onlineCapacityPercent
  if (data.capacityMode !== undefined) normalized.capacityMode = data.capacityMode
  if (data.depositMode !== undefined) normalized.depositMode = data.depositMode
  if (data.depositFixedAmount !== undefined) normalized.depositFixedAmount = data.depositFixedAmount
  if (data.depositPercentage !== undefined) normalized.depositPercentage = data.depositPercentage
  if (data.depositPartySizeGte !== undefined) normalized.depositPartySizeGte = data.depositPartySizeGte
  if (data.depositPaymentWindow !== undefined) normalized.depositPaymentWindow = data.depositPaymentWindow
  if (data.waitlistEnabled !== undefined) normalized.waitlistEnabled = data.waitlistEnabled
  if (data.waitlistMaxSize !== undefined) normalized.waitlistMaxSize = data.waitlistMaxSize
  if (data.waitlistPriorityMode !== undefined) normalized.waitlistPriorityMode = data.waitlistPriorityMode
  if (data.waitlistNotifyWindow !== undefined) normalized.waitlistNotifyWindow = data.waitlistNotifyWindow
  if (data.calendarInPos !== undefined) normalized.calendarInPos = data.calendarInPos
  if (data.publicBookingEnabled !== undefined) normalized.publicBookingEnabled = data.publicBookingEnabled
  if (data.requirePhone !== undefined) normalized.requirePhone = data.requirePhone
  if (data.requireEmail !== undefined) normalized.requireEmail = data.requireEmail
  if (data.requireAccount !== undefined) normalized.requireAccount = data.requireAccount
  if (data.showStaffPicker !== undefined) normalized.showStaffPicker = data.showStaffPicker
  // Fase 1 — el payload PLANO es el que usa el MCP. Sin estas dos líneas, `configure_reservations`
  // respondería "listo" sin cambiar nada.
  if (data.requireCustomerApproval !== undefined) normalized.requireCustomerApproval = data.requireCustomerApproval
  if (data.customerApprovalNotificationRoles !== undefined)
    normalized.customerApprovalNotificationRoles = data.customerApprovalNotificationRoles
  if (data.allowCustomerCancel !== undefined) normalized.allowCustomerCancel = data.allowCustomerCancel
  if (data.minHoursBeforeCancel !== undefined) normalized.minHoursBeforeCancel = data.minHoursBeforeCancel
  if (data.minHoursBeforeStart !== undefined) normalized.minHoursBeforeCancel = data.minHoursBeforeStart
  if (data.forfeitDeposit !== undefined) normalized.forfeitDeposit = data.forfeitDeposit
  if (data.noShowFeePercent !== undefined) normalized.noShowFeePercent = data.noShowFeePercent
  if (data.creditRefundMode !== undefined) normalized.creditRefundMode = data.creditRefundMode
  if (data.creditFreeRefundHoursBefore !== undefined) normalized.creditFreeRefundHoursBefore = data.creditFreeRefundHoursBefore
  if (data.creditLateRefundPercent !== undefined) normalized.creditLateRefundPercent = data.creditLateRefundPercent
  if (data.creditNoShowRefund !== undefined) normalized.creditNoShowRefund = data.creditNoShowRefund
  if (data.allowCustomerReschedule !== undefined) normalized.allowCustomerReschedule = data.allowCustomerReschedule
  if (data.remindersEnabled !== undefined) normalized.remindersEnabled = data.remindersEnabled
  // En mayúsculas: la MCP manda «email» y el envío sólo conoce «EMAIL» (hz:0ce0cab8:D13).
  if (data.reminderChannels !== undefined) normalized.reminderChannels = data.reminderChannels.map(c => c.toUpperCase())
  if (data.reminderMinBefore !== undefined) normalized.reminderMinBefore = data.reminderMinBefore
  if (data.appointmentUpfrontDefault !== undefined) normalized.appointmentUpfrontDefault = data.appointmentUpfrontDefault
  if (data.classUpfrontDefault !== undefined) normalized.classUpfrontDefault = data.classUpfrontDefault
  if (data.operatingHours !== undefined) normalized.operatingHours = data.operatingHours

  // Nested payload support (dashboard UI)
  if (data.scheduling) {
    if (data.scheduling.slotIntervalMin !== undefined) normalized.slotIntervalMin = data.scheduling.slotIntervalMin
    if (data.scheduling.defaultDurationMin !== undefined) normalized.defaultDurationMin = data.scheduling.defaultDurationMin
    if (data.scheduling.tableDurationMin !== undefined) normalized.tableDurationMin = data.scheduling.tableDurationMin
    if (data.scheduling.autoConfirm !== undefined) normalized.autoConfirm = data.scheduling.autoConfirm
    if (data.scheduling.maxAdvanceDays !== undefined) normalized.maxAdvanceDays = data.scheduling.maxAdvanceDays
    if (data.scheduling.minNoticeMin !== undefined) normalized.minNoticeMin = data.scheduling.minNoticeMin
    if (data.scheduling.noShowGraceMin !== undefined) normalized.noShowGraceMin = data.scheduling.noShowGraceMin
    if (data.scheduling.nightlyOutreachEnabled !== undefined) normalized.nightlyOutreachEnabled = data.scheduling.nightlyOutreachEnabled
    if (data.scheduling.pacingMaxPerSlot !== undefined) normalized.pacingMaxPerSlot = data.scheduling.pacingMaxPerSlot
    if (data.scheduling.onlineCapacityPercent !== undefined) normalized.onlineCapacityPercent = data.scheduling.onlineCapacityPercent
    if (data.scheduling.capacityMode !== undefined) normalized.capacityMode = data.scheduling.capacityMode
  }

  if (data.deposits) {
    if (data.deposits.mode !== undefined) normalized.depositMode = data.deposits.mode
    if (data.deposits.fixedAmount !== undefined) normalized.depositFixedAmount = data.deposits.fixedAmount
    if (data.deposits.percentageOfTotal !== undefined) normalized.depositPercentage = data.deposits.percentageOfTotal
    if (data.deposits.requiredForPartySizeGte !== undefined) normalized.depositPartySizeGte = data.deposits.requiredForPartySizeGte
    // `null` no lo borra: el panel anterior a hz:0adff0ce:D5 lo mandaba en cada guardado. Para borrarlo, `depositPaymentWindow: null`.
    if (data.deposits.paymentWindowHrs != null) normalized.depositPaymentWindow = data.deposits.paymentWindowHrs
  }

  if (data.publicBooking) {
    if (data.publicBooking.enabled !== undefined) normalized.publicBookingEnabled = data.publicBooking.enabled
    if (data.publicBooking.requirePhone !== undefined) normalized.requirePhone = data.publicBooking.requirePhone
    if (data.publicBooking.requireEmail !== undefined) normalized.requireEmail = data.publicBooking.requireEmail
    if (data.publicBooking.requireAccount !== undefined) normalized.requireAccount = data.publicBooking.requireAccount
    if (data.publicBooking.showStaffPicker !== undefined) normalized.showStaffPicker = data.publicBooking.showStaffPicker
    // Fase 1. El schema ya garantiza que prender esto viene con `requireAccount: true`; aquí
    // sólo se copia. El CHECK de la migración es la última red, no la primera.
    if (data.publicBooking.requireCustomerApproval !== undefined)
      normalized.requireCustomerApproval = data.publicBooking.requireCustomerApproval
    if (data.publicBooking.customerApprovalNotificationRoles !== undefined)
      normalized.customerApprovalNotificationRoles = data.publicBooking.customerApprovalNotificationRoles
  }

  if (data.cancellation) {
    if (data.cancellation.allowCustomerCancel !== undefined) normalized.allowCustomerCancel = data.cancellation.allowCustomerCancel
    if (data.cancellation.minHoursBeforeStart !== undefined) normalized.minHoursBeforeCancel = data.cancellation.minHoursBeforeStart
    if (data.cancellation.forfeitDeposit !== undefined) normalized.forfeitDeposit = data.cancellation.forfeitDeposit
    if (data.cancellation.noShowFeePercent !== undefined) normalized.noShowFeePercent = data.cancellation.noShowFeePercent
    if (data.cancellation.creditRefundMode !== undefined) normalized.creditRefundMode = data.cancellation.creditRefundMode
    if (data.cancellation.creditFreeRefundHoursBefore !== undefined)
      normalized.creditFreeRefundHoursBefore = data.cancellation.creditFreeRefundHoursBefore
    if (data.cancellation.creditLateRefundPercent !== undefined)
      normalized.creditLateRefundPercent = data.cancellation.creditLateRefundPercent
    if (data.cancellation.creditNoShowRefund !== undefined) normalized.creditNoShowRefund = data.cancellation.creditNoShowRefund
    if (data.cancellation.allowCustomerReschedule !== undefined)
      normalized.allowCustomerReschedule = data.cancellation.allowCustomerReschedule
  }

  if (data.waitlist) {
    if (data.waitlist.enabled !== undefined) normalized.waitlistEnabled = data.waitlist.enabled
    if (data.waitlist.maxSize !== undefined) normalized.waitlistMaxSize = data.waitlist.maxSize
    if (data.waitlist.priorityMode !== undefined) normalized.waitlistPriorityMode = data.waitlist.priorityMode
    if (data.waitlist.notifyWindowMin !== undefined) normalized.waitlistNotifyWindow = data.waitlist.notifyWindowMin
  }

  if (data.reminders) {
    if (data.reminders.enabled !== undefined) normalized.remindersEnabled = data.reminders.enabled
    if (data.reminders.channels !== undefined) normalized.reminderChannels = data.reminders.channels.map(c => c.toUpperCase())
    if (data.reminders.minutesBefore !== undefined) normalized.reminderMinBefore = data.reminders.minutesBefore
  }

  if (data.payments) {
    if (data.payments.appointmentUpfrontDefault !== undefined)
      normalized.appointmentUpfrontDefault = data.payments.appointmentUpfrontDefault
    if (data.payments.classUpfrontDefault !== undefined) normalized.classUpfrontDefault = data.payments.classUpfrontDefault
  }

  // Google Calendar (Phase 2) — flat legacy keys
  if (data.googleCalendarPushEnabled !== undefined) normalized.googleCalendarPushEnabled = data.googleCalendarPushEnabled
  if (data.googleCalendarDualWrite !== undefined) normalized.googleCalendarDualWrite = data.googleCalendarDualWrite
  if (data.googleCalendarEventDetailLevel !== undefined) normalized.googleCalendarEventDetailLevel = data.googleCalendarEventDetailLevel
  if (data.googleCalendarRemoveCancelled !== undefined) normalized.googleCalendarRemoveCancelled = data.googleCalendarRemoveCancelled
  if (data.googleCalendarClassRosterInDescription !== undefined)
    normalized.googleCalendarClassRosterInDescription = data.googleCalendarClassRosterInDescription

  // Nested form `googleCalendar: { ... }` — dashboard UI shape
  if (data.googleCalendar) {
    if (data.googleCalendar.pushEnabled !== undefined) normalized.googleCalendarPushEnabled = data.googleCalendar.pushEnabled
    if (data.googleCalendar.dualWrite !== undefined) normalized.googleCalendarDualWrite = data.googleCalendar.dualWrite
    if (data.googleCalendar.eventDetailLevel !== undefined) normalized.googleCalendarEventDetailLevel = data.googleCalendar.eventDetailLevel
    if (data.googleCalendar.removeCancelled !== undefined) normalized.googleCalendarRemoveCancelled = data.googleCalendar.removeCancelled
    if (data.googleCalendar.classRosterInDescription !== undefined)
      normalized.googleCalendarClassRosterInDescription = data.googleCalendar.classRosterInDescription
  }

  return normalized
}

/** Los recordatorios que ve prendidos quien nunca guardó Configuración: el trabajo manda con los mismos. */
export const getDefaultReminders = () => getDefaultConfig().reminders

function getDefaultConfig(): ReservationConfig {
  return {
    scheduling: {
      slotIntervalMin: 15,
      defaultDurationMin: 60,
      tableDurationMin: null,
      autoConfirm: true,
      maxAdvanceDays: 60,
      minNoticeMin: 60,
      noShowGraceMin: 15,
      nightlyOutreachEnabled: false,
      pacingMaxPerSlot: null,
      onlineCapacityPercent: 100,
      capacityMode: 'pacing',
    },
    deposits: {
      enabled: false,
      mode: 'none',
      percentageOfTotal: null,
      fixedAmount: null,
      requiredForPartySizeGte: null,
      paymentWindowHrs: null,
    },
    payments: {
      appointmentUpfrontDefault: 'at_venue',
      classUpfrontDefault: 'required',
    },
    cancellation: {
      allowCustomerCancel: true,
      minHoursBeforeStart: 2,
      forfeitDeposit: false,
      noShowFeePercent: null,
      creditRefundMode: 'TIME_BASED',
      creditFreeRefundHoursBefore: 12,
      creditLateRefundPercent: 0,
      creditNoShowRefund: false,
      allowCustomerReschedule: true,
    },
    waitlist: {
      enabled: true,
      maxSize: 50,
      priorityMode: 'fifo',
      notifyWindowMin: 30,
    },
    reminders: {
      enabled: true,
      channels: ['EMAIL'],
      minutesBefore: [1440, 120],
    },
    publicBooking: {
      enabled: false,
      requirePhone: true,
      requireEmail: false,
      requireAccount: false,
      requireCustomerApproval: false,
      customerApprovalNotificationRoles: [StaffRole.OWNER, StaffRole.ADMIN],
      showStaffPicker: false,
    },
    googleCalendar: {
      pushEnabled: true,
      dualWrite: false,
      eventDetailLevel: 'FULL',
      removeCancelled: false,
      classRosterInDescription: true,
    },
    operatingHours: getDefaultOperatingHours(),
  }
}
