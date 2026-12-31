import { z } from 'zod'
import { StaffRole } from '@prisma/client'
import { pesosPositivos } from '../common/giftCard.common.schema'
import { rejectBodyCustomerId } from '../common/publicIdentity.schema'
import { nocheEncimada } from '@/services/reservation/ratoAbierto'
import { esFechaHoraValida, esHoraSinZona, fechaHoraDelNegocio } from '@/utils/fechaHoraDelNegocio'

// ==========================================
// RESERVATION SCHEMAS — Zod validation (Spanish messages)
// ==========================================

// Time format HH:MM (00:00 - 23:59)
export const timeStringSchema = z
  .string({ required_error: 'La hora es requerida', invalid_type_error: 'La hora debe ser texto' })
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Formato de hora inválido (HH:MM)')

const timeRangeSchema = z
  .object(
    {
      open: timeStringSchema,
      close: timeStringSchema,
    },
    { required_error: 'El rango horario es requerido', invalid_type_error: 'El rango horario debe ser un objeto' },
  )
  // Cerrar «antes» de abrir (18:00 a 02:00) es cerrar al día siguiente (hz:dfe25992:D33; se lee en `ratoAbierto`).
  .refine(data => data.close !== data.open, {
    message: 'La hora de cierre debe ser distinta a la de apertura',
  })

export const dayScheduleSchema = z.object(
  {
    enabled: z.boolean({
      required_error: 'El estado del día es requerido',
      invalid_type_error: 'El estado del día debe ser booleano',
    }),
    ranges: z
      .array(timeRangeSchema, {
        required_error: 'Los rangos del día son requeridos',
        invalid_type_error: 'Los rangos del día deben ser una lista',
      })
      .max(3, 'Máximo 3 rangos por día'),
  },
  {
    required_error: 'La configuración del día es requerida',
    invalid_type_error: 'La configuración del día debe ser un objeto',
  },
)

const DIAS_DE_LA_SEMANA = [
  ['monday', 'lunes'],
  ['tuesday', 'martes'],
  ['wednesday', 'miércoles'],
  ['thursday', 'jueves'],
  ['friday', 'viernes'],
  ['saturday', 'sábado'],
  ['sunday', 'domingo'],
] as const

export const weeklyScheduleSchema = z
  .object(
    {
      monday: dayScheduleSchema,
      tuesday: dayScheduleSchema,
      wednesday: dayScheduleSchema,
      thursday: dayScheduleSchema,
      friday: dayScheduleSchema,
      saturday: dayScheduleSchema,
      sunday: dayScheduleSchema,
    },
    { required_error: 'El horario semanal es requerido', invalid_type_error: 'El horario semanal debe ser un objeto' },
  )
  // Sólo se revisa el turno que cruza la medianoche: dos turnos encimados del mismo día siempre se han podido guardar, y rechazarlos ahora
  // le impediría a ese negocio guardar cualquier otro ajuste de reservas.
  .superRefine((semana, ctx) => {
    DIAS_DE_LA_SEMANA.forEach(([dia, nombre], i) => {
      const [siguiente, nombreSiguiente] = DIAS_DE_LA_SEMANA[(i + 1) % 7]
      const encimada = nocheEncimada(semana[dia], semana[siguiente])
      if (!encimada) return
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [dia, 'ranges', encimada.n],
        message: `El horario del ${nombre} cierra a las ${encimada.cierra} del ${nombreSiguiente} y se encima con el turno del ${encimada.delMismoDia ? nombre : nombreSiguiente} de las ${encimada.abre}`,
      })
    })
  })

export const operatingHoursSchema = weeklyScheduleSchema.optional()

export const localDateStringSchema = z
  .string({ required_error: 'La fecha local es requerida', invalid_type_error: 'La fecha local debe ser texto' })
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato de fecha inválido (YYYY-MM-DD)')
  .refine(value => {
    const [year, month, day] = value.split('-').map(Number)
    const parsed = new Date(Date.UTC(year, month - 1, day))
    return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day
  }, 'Fecha inválida')

// hz:nube0000:na2e9b25: el horario de una sola fecha, o de `from` a `to`.
const deFechaAFecha = z.object({ from: localDateStringSchema, to: localDateStringSchema.optional() })
/** La `outside.version` que vio quien confirma: si ya cambió, 409 `OUTSIDE_CHANGED` y no se guarda. */
const loQueVio = { version: z.string().max(64).optional() }
export const removeSpecialDatesQuerySchema = deFechaAFecha.extend(loQueVio)
export const specialDatesBodySchema = deFechaAFecha.extend(dayScheduleSchema.shape).extend(loQueVio)
/** Con `remove`, lo que pasaría al quitarlas: ese día vuelve a su horario de la semana. */
export const specialDatesPreviewBodySchema = deFechaAFecha.extend({
  remove: z.boolean().optional(),
  enabled: dayScheduleSchema.shape.enabled.default(false),
  ranges: dayScheduleSchema.shape.ranges.default([]),
})

export const staffScheduleExceptionSchema = z
  .object(
    {
      startDate: localDateStringSchema,
      endDate: localDateStringSchema,
      kind: z.enum(['OFF', 'HOURS'], {
        errorMap: issue => ({
          message:
            issue.code === z.ZodIssueCode.invalid_type && issue.received === 'undefined'
              ? 'El tipo de excepcion es requerido'
              : 'El tipo de excepcion debe ser OFF u HOURS',
        }),
      }),
      startTime: timeStringSchema.optional(),
      endTime: timeStringSchema.optional(),
      note: z.string({ invalid_type_error: 'La nota debe ser texto' }).optional(),
    },
    { required_error: 'La excepción es requerida', invalid_type_error: 'La excepción debe ser un objeto' },
  )
  .superRefine((value, ctx) => {
    if (value.endDate < value.startDate) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endDate'], message: 'La fecha final debe ser igual o posterior a la inicial' })
    }
    if (value.kind === 'HOURS') {
      if (!value.startTime) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['startTime'], message: 'La hora inicial es requerida' })
      }
      if (!value.endTime) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endTime'], message: 'La hora final es requerida' })
      }
      if (value.startTime && value.endTime && value.endTime === value.startTime) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endTime'], message: 'La hora final debe ser distinta a la inicial' })
      }
    } else if (value.startTime !== undefined || value.endTime !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['startTime'], message: 'Una excepción OFF no acepta horas' })
    }
  })

export const replaceStaffScheduleBodySchema = z.object(
  {
    weekly: weeklyScheduleSchema.nullable(),
    exceptions: z
      .array(staffScheduleExceptionSchema, {
        required_error: 'Las excepciones son requeridas',
        invalid_type_error: 'Las excepciones deben ser una lista',
      })
      .max(30, 'Máximo 30 excepciones'),
  },
  {
    required_error: 'La configuración del horario es requerida',
    invalid_type_error: 'La configuración del horario debe ser un objeto',
  },
)

const staffVenueIdSchema = z
  .string({ required_error: 'El ID del profesionista es requerido', invalid_type_error: 'El ID del profesionista debe ser texto' })
  .min(1, 'El ID del profesionista es requerido')

export const replaceProductStaffBodySchema = z.object(
  {
    staffVenueIds: z
      .array(staffVenueIdSchema, {
        required_error: 'Los profesionistas son requeridos',
        invalid_type_error: 'Los profesionistas deben ser una lista',
      })
      .max(500, 'Máximo 500 profesionistas'),
    /** La lista que se veía al guardar: si ya cambió, no se pisa. Opcional: los paneles de antes no la mandan. */
    expectedStaffVenueIds: z
      .array(staffVenueIdSchema, { invalid_type_error: 'Los profesionistas deben ser una lista' })
      .max(500, 'Máximo 500 profesionistas')
      .optional(),
  },
  {
    required_error: 'La configuración de profesionistas es requerida',
    invalid_type_error: 'La configuración de profesionistas debe ser un objeto',
  },
)

// Shared enums
export const ReservationStatusSchema = z.enum(['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED', 'NO_SHOW'])

export const ReservationChannelSchema = z.enum(['DASHBOARD', 'WEB', 'PHONE', 'WHATSAPP', 'APP', 'WALK_IN', 'THIRD_PARTY'])
const depositModeSchema = z.enum(['none', 'card_hold', 'deposit', 'prepaid'])
const waitlistPriorityModeSchema = z.enum(['fifo', 'party_size', 'broadcast'])
const upfrontDefaultSchema = z.enum(['required', 'at_venue', 'optional'])

// ---- Query Schemas ----

export const getReservationsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  status: z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (!val) return undefined
      const values = val.includes(',') ? val.split(',') : [val]
      const valid = ['PENDING', 'CONFIRMED', 'CHECKED_IN', 'COMPLETED', 'CANCELLED', 'NO_SHOW']
      for (const v of values) {
        if (!valid.includes(v)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Estado inválido: ${v}` })
          return z.NEVER
        }
      }
      return values.length === 1 ? values[0] : values
    }),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  tableId: z.string().optional(),
  staffId: z.string().optional(),
  productId: z.string().optional(),
  channel: ReservationChannelSchema.optional(),
  search: z.string().optional(),
})

const bookedProductIdWireSchema = z.string({ invalid_type_error: 'productId debe ser texto' })

const bookedProductIdsWireSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (typeof value === 'string') return
    if (Array.isArray(value)) {
      if (value.every(item => typeof item === 'string')) return
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Cada ID de producto debe ser texto' })
      return
    }
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Los IDs de productos deben ser texto o una lista de textos' })
  })
  .transform(value => value as string | string[])

const availabilityBooleanSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (value !== 'true' && value !== 'false') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'includeFull debe ser true o false' })
    }
  })
  .transform(value => value === 'true')

const availabilityWindowSemanticsSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    if (value !== 'base') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'windowSemantics debe ser base' })
    }
  })
  .transform(() => 'base' as const)

export const getAvailabilityQuerySchema = z
  .object({
    // Single-day mode: date is required.
    // Range mode (used by /classes date-first listing): dateFrom + dateTo replace date.
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato de fecha inválido (YYYY-MM-DD)')
      .optional(),
    dateFrom: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato dateFrom inválido (YYYY-MM-DD)')
      .optional(),
    dateTo: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Formato dateTo inválido (YYYY-MM-DD)')
      .optional(),
    duration: z.coerce.number().int().min(1, 'La duración mínima es 1 minuto').max(1440, 'La duración máxima es 1440 minutos').optional(),
    partySize: z.coerce.number().int().min(1).max(100).optional(),
    tableId: z.string().optional(),
    staffId: z.string().optional(),
    reservationId: z.string().min(1, 'reservationId no puede estar vacío').optional(),
    productId: bookedProductIdWireSchema.optional(),
    productIds: bookedProductIdsWireSchema.optional(),
    includeFull: availabilityBooleanSchema.optional(),
    // Sólo la atiende el panel (`SlotOptions.includePast`).
    includePast: availabilityBooleanSchema.optional(),
    // Sólo la atiende la página de reservas (`SlotOptions.serviceDay`).
    serviceDay: availabilityBooleanSchema.optional(),
    windowSemantics: availabilityWindowSemanticsSchema.optional(),
    type: z.enum(['class', 'appointment']).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.duration !== undefined && data.windowSemantics !== 'base' && data.duration < 5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La duración mínima sin windowSemantics=base es 5 minutos',
        path: ['duration'],
      })
    }
    if (data.duration !== undefined && data.windowSemantics !== 'base' && data.duration > 480) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La duración máxima sin windowSemantics=base es 480 minutos',
        path: ['duration'],
      })
    }
  })
  .refine(data => Boolean(data.date) || Boolean(data.dateFrom), {
    message: 'La fecha es requerida (envía date o dateFrom)',
    path: ['date'],
  })

export const getWaitlistQuerySchema = z.object({
  status: z.enum(['WAITING', 'NOTIFIED', 'PROMOTED', 'EXPIRED', 'CANCELLED']).optional(),
})

export const getStatsQuerySchema = z.object({
  dateFrom: z.coerce.date({ required_error: 'La fecha de inicio es requerida' }),
  dateTo: z.coerce.date({ required_error: 'La fecha de fin es requerida' }),
})

export const getCalendarQuerySchema = z.object({
  dateFrom: z.coerce.date({ required_error: 'La fecha de inicio es requerida' }),
  dateTo: z.coerce.date({ required_error: 'La fecha de fin es requerida' }),
  groupBy: z.enum(['table', 'staff']).optional(),
  // D112: el DASHBOARD pide también terminadas, «no llegó» y canceladas. Las apps del POS (ANDROID, WINDOWS, iOS) no lo
  // mandan y siguen recibiendo sólo las activas: su agenda no reparte encimadas ni deja de ofrecer arrastrar esas.
  allStatuses: z.enum(['1', 'true']).optional(),
})

// ---- Body Schemas ----

export const reservationModifierSelectionsSchema = z
  .array(
    z.object({
      productId: z.string().min(1, 'productId del modificador es requerido'),
      modifierId: z.string().min(1, 'modifierId es requerido'),
      quantity: z.number().int().min(1).max(99).optional(),
    }),
  )
  .max(100)

/** hz:dfe25992:D27: qué mesas necesita otra reserva a esa hora exacta (o, al editar, en el rato de `reservationId`). */
export const getReservedTablesQuerySchema = z
  .object({
    reservationId: z.string().min(1).optional(),
    startsAt: z.string().datetime({ offset: true, message: 'La fecha de inicio no es válida' }).optional(),
    duration: z.coerce.number().int().min(1, 'La duración mínima es 1 minuto').max(1440, 'La duración máxima es 1440 minutos').optional(),
    productId: z.string().min(1).optional(),
  })
  .refine(q => q.reservationId || q.startsAt, { message: 'La fecha de inicio es requerida', path: ['startsAt'] })

export const createReservationBodySchema = z
  .object({
    startsAt: z.coerce.date({ required_error: 'La fecha de inicio es requerida' }),
    endsAt: z.coerce.date({ required_error: 'La fecha de fin es requerida' }),
    duration: z.number().int().min(1, 'La duración mínima es 1 minuto').max(1440, 'La duración máxima es 1440 minutos'),
    channel: ReservationChannelSchema.optional(),
    customerId: z.string().optional(),
    guestName: z.string().min(1, 'El nombre del cliente es requerido').max(200).optional(),
    guestPhone: z.string().max(20).optional(),
    guestEmail: z.string().email('Email inválido').max(200).optional(),
    partySize: z.number().int().min(1, 'Mínimo 1 persona').max(100, 'Máximo 100 personas').optional(),
    tableId: z.string().optional(),
    productId: z.string().optional(),
    productIds: z.array(z.string().min(1)).max(20).optional(),
    modifierSelections: reservationModifierSelectionsSchema.optional(),
    windowSemantics: z.literal('base', { invalid_type_error: 'windowSemantics debe ser base' }).optional(),
    assignedStaffId: z.string().optional(),
    allowOverCapacity: z.boolean({ invalid_type_error: 'allowOverCapacity debe ser true o false' }).optional(),
    checkDuplicates: z.boolean({ invalid_type_error: 'checkDuplicates debe ser true o false' }).optional(),
    allowDuplicate: z.boolean({ invalid_type_error: 'allowDuplicate debe ser true o false' }).optional(),
    specialRequests: z.string().max(2000).optional(),
    internalNotes: z.string().max(2000).optional(),
    tags: z.array(z.string().max(50)).max(20).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.windowSemantics !== 'base' && data.duration < 5) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La duración mínima sin windowSemantics=base es 5 minutos',
        path: ['duration'],
      })
    }
    if (data.windowSemantics !== 'base' && data.duration > 480) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'La duración máxima sin windowSemantics=base es 480 minutos',
        path: ['duration'],
      })
    }
  })
  .refine(data => data.endsAt > data.startsAt, {
    message: 'La fecha de fin debe ser posterior a la fecha de inicio',
    path: ['endsAt'],
  })
  .refine(
    data => {
      if (data.windowSemantics === 'base') return true
      const diffMin = Math.round((data.endsAt.getTime() - data.startsAt.getTime()) / 60000)
      return Math.abs(diffMin - data.duration) <= 1 // 1-min rounding tolerance
    },
    {
      message: 'La duración no coincide con el rango de fechas',
      path: ['duration'],
    },
  )

export const updateReservationBodySchema = z
  .object({
    // hz:01434b10:D5: las apps mandan aquí al cliente. No se cambia: si es otro, `updateReservation` lo rechaza en vez de callar.
    customerId: z.string().nullish(),
    startsAt: z.coerce.date().optional(),
    endsAt: z.coerce.date().optional(),
    duration: z.number().int().min(1, 'La duración mínima es 1 minuto').max(1440, 'La duración máxima es 1440 minutos').optional(),
    guestName: z.string().max(200).optional(),
    guestPhone: z.string().max(20).optional(),
    guestEmail: z.string().email('Email inválido').max(200).optional().nullable(),
    partySize: z.number().int().min(1).max(100).optional(),
    tableId: z.string().optional().nullable(),
    productId: z.string().optional().nullable(),
    assignedStaffId: z.string().optional().nullable(),
    // hz:15ec4b14:D14: la hora, la persona y los servicios que enseñaba la pantalla de quien asigna. Opcionales: las apps no los mandan.
    expectedStartsAt: z.coerce.date().optional(),
    expectedStaffId: z.string().optional().nullable(),
    expectedProductIds: z.array(z.string()).max(20).optional(),
    allowOverCapacity: z.boolean({ invalid_type_error: 'allowOverCapacity debe ser true o false' }).optional(),
    specialRequests: z.string().max(2000).optional().nullable(),
    internalNotes: z.string().max(2000).optional().nullable(),
    tags: z.array(z.string().max(50)).max(20).optional(),
  })
  .refine(data => !data.startsAt || !data.endsAt || data.endsAt > data.startsAt, {
    message: 'La fecha de fin debe ser posterior a la fecha de inicio',
    path: ['endsAt'],
  })
  .refine(
    data => {
      if (!data.duration || !data.startsAt || !data.endsAt) return true
      const diffMin = Math.round((data.endsAt.getTime() - data.startsAt.getTime()) / 60000)
      return Math.abs(diffMin - data.duration) <= 1
    },
    {
      message: 'La duración no coincide con el rango de fechas',
      path: ['duration'],
    },
  )

export const rescheduleNotificationChannelSchema = z.enum(['push', 'whatsapp', 'email', 'sms', 'none'])

// La hora llega tal cual (texto o Date): una hora SIN zona es hora del negocio y sólo el servicio,
// que conoce la zona del venue, la convierte. `z.coerce.date` la leía en la zona del proceso (UTC en
// Render) y la cita quedaba 6 h antes en México (encargo e781ce).
const fechaHoraDeReagendar = (requerido: string) =>
  z
    .union([z.date(), z.string()], { required_error: requerido, invalid_type_error: requerido })
    .refine(esFechaHoraValida, { message: 'La fecha u hora no es válida' })

// hz:ea4f509b:D2 (Codex r5 #6): la hora de la clase nueva que enseñó la pantalla al elegirla. Si la movieron, 409 CLASS_TIME_CHANGED.
// Opcional: las pantallas ya publicadas no la mandan.
const horaDeLaClaseVista = z.string().datetime({ offset: true, message: 'La hora de la clase no es válida' }).optional()

// hz:0e9fdf20:D4: la hora de la cita que enseñaba la pantalla (la que mandó el SERVIDOR, tal cual) cuando una persona dijo qué se hace con su
// depósito. La lee el controlador, no la ruta: cancelar y «No se presentó» aceptan cualquier cuerpo. También la usa «Reagendar» (hz:4088e050:D6).
export const horaDeLaCitaVista = z
  .string({ invalid_type_error: 'La hora de la cita no es válida' })
  .datetime({ offset: true, message: 'La hora de la cita no es válida' })

/** hz:0e9fdf20:D23: el anticipo que se vio, por cuándo se pidió (`depositRequestedAt`, tal cual lo mandó el SERVIDOR). */
export const anticipoVisto = z
  .string({ invalid_type_error: 'El anticipo que se vio no es válido' })
  .datetime({ offset: true, message: 'El anticipo que se vio no es válido' })

// hz:ea4f509b:D2 (dirección B, 7-dic): la llave de ESTE cambio de clase. La pantalla manda una por cambio y la repite sólo al reintentar.
// Opcional: las pantallas ya publicadas no la mandan.
const llaveDelCambio = z
  .string()
  .min(8, 'La llave del cambio no es válida')
  .max(100, 'La llave del cambio no es válida')
  .regex(/^[A-Za-z0-9_-]+$/, 'La llave del cambio no es válida')
  .optional()

// hz:ea4f509b:D2: una reserva de CLASE se cambia a otra clase del mismo servicio (cancelar y reservar en un paso); con mapa, con sus lugares.
export const rescheduleClassBodySchema = z.object({
  classSessionId: z.string({ required_error: 'Elige la clase nueva' }).min(1, 'Elige la clase nueva').max(64),
  spotIds: z.array(z.string().min(1).max(64)).max(100).optional(),
  expectedStartsAt: horaDeLaClaseVista,
  changeKey: llaveDelCambio,
})

const lugares = z.array(z.string().min(1)).max(100)

// hz:02940462:D1: otro lugar en la MISMA clase. `previousSpotIds`: los que enseñaba la pantalla; si alguien ya los cambió, 409 y no se guarda.
export const changeSpotsBodySchema = z.object({ spotIds: lugares.min(1, 'Elige el lugar nuevo'), previousSpotIds: lugares })

export const rescheduleBodySchema = z
  .object({
    startsAt: fechaHoraDeReagendar('La nueva fecha de inicio es requerida'),
    endsAt: fechaHoraDeReagendar('La nueva fecha de fin es requerida'),
    notificationChannel: rescheduleNotificationChannelSchema.optional(),
    customMessage: z.string().max(500).optional(),
    allowOverCapacity: z.boolean({ invalid_type_error: 'allowOverCapacity debe ser true o false' }).optional(),
    // hz:4088e050:D3: la duración que eligió la persona. Sin ella (apps ya instaladas), una cita por profesionista dura lo mismo.
    duration: z.number().int().min(1, 'La duración mínima es 1 minuto').max(1440, 'La duración máxima es 1440 minutos').optional(),
    // hz:4088e050:D6: el horario del que partió la pantalla. Si alguien ya se lo cambió, 409 APPOINTMENT_TIME_CHANGED y no se guarda.
    // Opcionales: las apps ya instaladas no los mandan.
    expectedStartsAt: horaDeLaCitaVista.optional(),
    expectedEndsAt: horaDeLaCitaVista.optional(),
  })
  // Sólo se comparan dos horas del mismo tipo (las dos sin zona, o las dos con zona): mezcladas, el
  // orden depende de la zona del negocio y lo revisa el servicio.
  .refine(
    data =>
      esHoraSinZona(data.startsAt) !== esHoraSinZona(data.endsAt) ||
      fechaHoraDelNegocio(data.endsAt, 'UTC') > fechaHoraDelNegocio(data.startsAt, 'UTC'),
    {
      message: 'La fecha de fin debe ser posterior a la fecha de inicio',
      path: ['endsAt'],
    },
  )
  // Con media hora vista no se sabe si alguien ya le cambió la otra media.
  .refine(data => (data.expectedStartsAt === undefined) === (data.expectedEndsAt === undefined), {
    message: 'El horario que se veía va completo: inicio y fin',
    path: ['expectedEndsAt'],
  })

// hz:ea4f509b:D2 (7-dic): el código de la reserva que la página tiene en pantalla. Sin él, el SERVIDOR toma la reserva dueña de la liga
// (página vieja). Si el validador lo tirara, una página al día recibiría 409 «tu reserva cambió» para siempre.
const codigoVisto = z.string().min(1).max(64).optional()

export const cancelBodySchema = z.object({
  reason: z.string().max(1000).optional(),
  expectedConfirmationCode: codigoVisto,
  // hz:6ecaa6e1:D2 (Codex r5 #1): las clases que la página prometió devolver («Si cancelas ahora, te devolvemos N»). Si al confirmar
  // se devolverían menos (empezó la clase, cruzó un plazo), 409 REFUND_CHANGED y la página relee. Sin él, como siempre.
  expectedCreditsRefunded: z.number().int().min(0).max(10_000).optional(),
})

// hz:0e9fdf20:D1: la CLIENTA paga el anticipo que pidió el personal. Como al reservar, una dirección que no sirve se ignora.
export const publicDepositCheckoutBodySchema = z.object({
  successUrl: z.string().max(2048).optional(),
  cancelUrl: z.string().max(2048).optional(),
})

// hz:0e9fdf20:D1: el tope (lo que va a cobrar la cita) lo pone el servicio.
export const requestDepositBodySchema = z.object({
  amount: pesosPositivos('el importe'),
  sendWhatsApp: z.boolean({ invalid_type_error: 'Indica si quieres mandarlo por WhatsApp' }).optional(),
})

// hz:0e9fdf20:D24 · lo que se deja o se devuelve en la caja. Con efectivo hace falta decir en cuál (lo revisa el servicio).
const enLaCaja = {
  paidWith: z.enum(['CASH', 'TRANSFER'], { errorMap: () => ({ message: 'Indica si es en efectivo o por transferencia' }) }),
  cashSessionId: z.string().trim().min(1).max(64).optional(),
}
export const receiveDepositBodySchema = z.object({
  ...enLaCaja,
  amount: pesosPositivos('el importe'),
  expectedRequestedAt: z.string().datetime('La fecha del anticipo no es válida').nullable(),
})
export const payBackDepositBodySchema = z.object({ ...enLaCaja, answersDepositQuestion: z.boolean().optional() })
export const depositAttemptOutcomeBodySchema = z.object({
  movement: z.enum(['RECEIVED', 'PAID_BACK'], { errorMap: () => ({ message: 'Indica si se recibió o se devolvió' }) }),
  attemptKey: z.string({ required_error: 'Falta decir cuál intento' }).trim().min(1, 'Falta decir cuál intento').max(200),
})

// D4 — «Sí llegó» y «Marcar resuelto». `nullish`: un POS que manda `null` no debe quedarse sin poder corregir.
const textoCorto = (campo: string) => z.string().trim().max(280, `${campo} no puede pasar de 280 caracteres`).nullish()
export const undoNoShowBodySchema = z.object({ reason: textoCorto('El motivo') })
// hz:nube0000:na59c6c6: `expectedCheckedInAt` = la hora de llegada que enseñaba la pantalla. Si la reserva ya trae otra, 409.
export const undoCheckInBodySchema = z.object({
  reason: textoCorto('El motivo'),
  expectedCheckedInAt: z.string().datetime('La hora de llegada no es válida').nullish(),
})
export const resolveNoShowCorrectionBodySchema = z.object({ note: textoCorto('La nota') })

export const publicRescheduleBodySchema = z
  .object({
    // Clase: cancelar y reservar en otra clase del mismo servicio (hz:ea4f509b:D2).
    classSessionId: z.string().min(1).optional(),
    spotIds: z.array(z.string().min(1)).max(100).optional(),
    expectedStartsAt: horaDeLaClaseVista,
    changeKey: llaveDelCambio,
    reason: z.string().max(1000).optional(),
    // Appointment reschedule (move to a new slot of the same service).
    startsAt: z.string().min(1).optional(),
    holdId: z.string().min(1).optional(),
    expectedConfirmationCode: codigoVisto,
  })
  .refine(d => Boolean(d.classSessionId) || Boolean(d.startsAt), {
    message: 'Debes proporcionar classSessionId (clase) o startsAt (cita)',
    path: ['startsAt'],
  })

// Reschedule availability (appointments): same shape as a single-date slot query,
// but scoped by cancelSecret server-side so it can exclude the moving reservation.
export const rescheduleAvailabilityQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date debe ser YYYY-MM-DD'),
  serviceDay: availabilityBooleanSchema.optional(),
})

// Reschedule hold (appointments): reserve the target slot for ~10 min before confirm.
export const rescheduleHoldBodySchema = z.object({
  startsAt: z.string().min(1, 'startsAt es requerido'),
  endsAt: z.string().min(1, 'endsAt es requerido').optional(),
  windowSemantics: z
    .unknown()
    .superRefine((_value, ctx) => {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'windowSemantics no está permitido al reservar un horario de reprogramación',
      })
    })
    .optional(),
})

export const addToWaitlistBodySchema = z
  .object({
    customerId: z.string().optional(),
    guestName: z.string().min(1, 'El nombre del cliente es requerido').max(200).optional(),
    guestPhone: z.string().max(20).optional(),
    partySize: z.number().int().min(1).max(100).optional(),
    desiredStartAt: z.coerce.date({ required_error: 'La hora deseada es requerida' }),
    desiredEndAt: z.coerce.date().optional(),
    notes: z.string().max(2000).optional(),
  })
  .refine(data => Boolean(data.customerId || data.guestName), {
    message: 'Debes proporcionar customerId o guestName',
    path: ['guestName'],
  })

export const promoteWaitlistBodySchema = z.object({
  reservationId: z.string().min(1, 'reservationId es requerido'),
})

/** `null` = automática, según cuántas personas son (hz:dfe25992:D22). */
const duracionDeMesaSchema = z
  .number()
  .int('La duración de la mesa va en minutos enteros')
  .min(15, 'La duración mínima de una mesa es 15 minutos')
  .max(480, 'La duración máxima de una mesa es 8 horas (480 minutos)')
  .nullable()
  .optional()

export const updateReservationSettingsBodySchema = z
  .object({
    // Flat payload support
    slotIntervalMin: z.number().int().min(5).max(480).optional(),
    defaultDurationMin: z.number().int().min(5).max(480).optional(),
    tableDurationMin: duracionDeMesaSchema,
    autoConfirm: z.boolean().optional(),
    maxAdvanceDays: z.number().int().min(0).max(365).optional(),
    minNoticeMin: z.number().int().min(0).max(10080).optional(),
    noShowGraceMin: z.number().int().min(0).max(240).optional(),
    nightlyOutreachEnabled: z.boolean().optional(),
    pacingMaxPerSlot: z.number().int().min(1).max(1000).nullable().optional(),
    onlineCapacityPercent: z.number().int().min(1).max(100).optional(),
    capacityMode: z.enum(['pacing', 'per_staff']).optional(),
    depositMode: depositModeSchema.optional(),
    depositFixedAmount: z.number().min(0).nullable().optional(),
    depositPercentage: z.number().int().min(0).max(100).nullable().optional(),
    depositPartySizeGte: z.number().int().min(1).max(1000).nullable().optional(),
    // En MINUTOS (tope 24 h), también `deposits.paymentWindowHrs` a pesar de su nombre: `minutosParaPagarElAnticipo`.
    depositPaymentWindow: z.number().int().min(1).max(1440).nullable().optional(),
    waitlistEnabled: z.boolean().optional(),
    waitlistMaxSize: z.number().int().min(1).max(5000).optional(),
    waitlistPriorityMode: waitlistPriorityModeSchema.optional(),
    waitlistNotifyWindow: z.number().int().min(1).max(1440).optional(),
    calendarInPos: z.boolean({ invalid_type_error: '«Calendario en la caja» debe ser true o false' }).optional(),
    publicBookingEnabled: z.boolean().optional(),
    showStaffPicker: z.boolean().optional(),
    requirePhone: z.boolean().optional(),
    requireEmail: z.boolean().optional(),
    requireAccount: z.boolean().optional(),
    allowCustomerCancel: z.boolean().optional(),
    minHoursBeforeCancel: z.number().int().min(0).max(720).nullable().optional(),
    minHoursBeforeStart: z.number().int().min(0).max(720).nullable().optional(),
    forfeitDeposit: z.boolean().optional(),
    noShowFeePercent: z.number().int().min(0).max(100).nullable().optional(),
    remindersEnabled: z.boolean().optional(),
    reminderChannels: z.array(z.string().min(1).max(50)).max(10).optional(),
    reminderMinBefore: z.array(z.number().int().min(1).max(10080)).max(10).optional(),
    appointmentUpfrontDefault: upfrontDefaultSchema.optional(),
    classUpfrontDefault: upfrontDefaultSchema.optional(),
    operatingHours: operatingHoursSchema,

    // Nested payload support
    scheduling: z
      .object({
        slotIntervalMin: z.number().int().min(5).max(480).optional(),
        defaultDurationMin: z.number().int().min(5).max(480).optional(),
        tableDurationMin: duracionDeMesaSchema,
        autoConfirm: z.boolean().optional(),
        maxAdvanceDays: z.number().int().min(0).max(365).optional(),
        minNoticeMin: z.number().int().min(0).max(10080).optional(),
        noShowGraceMin: z.number().int().min(0).max(240).optional(),
        nightlyOutreachEnabled: z.boolean().optional(),
        pacingMaxPerSlot: z.number().int().min(1).max(1000).nullable().optional(),
        onlineCapacityPercent: z.number().int().min(1).max(100).optional(),
        capacityMode: z.enum(['pacing', 'per_staff']).optional(),
      })
      .optional(),
    deposits: z
      .object({
        mode: depositModeSchema.optional(),
        percentageOfTotal: z.number().int().min(0).max(100).nullable().optional(),
        fixedAmount: z.number().min(0).nullable().optional(),
        requiredForPartySizeGte: z.number().int().min(1).max(1000).nullable().optional(),
        paymentWindowHrs: z.number().int().min(1).max(1440).nullable().optional(),
      })
      .optional(),
    cancellation: z
      .object({
        allowCustomerCancel: z.boolean().optional(),
        minHoursBeforeStart: z.number().int().min(0).max(720).nullable().optional(),
        forfeitDeposit: z.boolean().optional(),
        noShowFeePercent: z.number().int().min(0).max(100).nullable().optional(),
        creditRefundMode: z.enum(['NEVER', 'ALWAYS', 'TIME_BASED']).optional(),
        creditFreeRefundHoursBefore: z.number().int().min(0).max(720).optional(),
        creditLateRefundPercent: z.number().int().min(0).max(100).optional(),
        creditNoShowRefund: z.boolean().optional(),
        allowCustomerReschedule: z.boolean().optional(),
      })
      .optional(),
    waitlist: z
      .object({
        enabled: z.boolean().optional(),
        maxSize: z.number().int().min(1).max(5000).optional(),
        priorityMode: waitlistPriorityModeSchema.optional(),
        notifyWindowMin: z.number().int().min(1).max(1440).optional(),
      })
      .optional(),
    reminders: z
      .object({
        enabled: z.boolean().optional(),
        channels: z.array(z.string().min(1).max(50)).max(10).optional(),
        minutesBefore: z.array(z.number().int().min(1).max(10080)).max(10).optional(),
      })
      .optional(),
    publicBooking: z
      .object({
        enabled: z.boolean().optional(),
        requirePhone: z.boolean().optional(),
        requireEmail: z.boolean().optional(),
        requireAccount: z.boolean().optional(),
        showStaffPicker: z.boolean().optional(),
        // Fase 1 — el negocio aprueba a mano a cada cliente nuevo antes de dejarlo reservar.
        requireCustomerApproval: z.boolean().optional(),
        // Lista NO vacía a propósito: prender el switch sin avisarle a nadie deja las
        // solicitudes esperando en una bandeja que nadie sabe que existe.
        customerApprovalNotificationRoles: z
          .array(z.nativeEnum(StaffRole))
          .min(1, 'Elige al menos un rol que reciba el aviso de aprobación')
          .max(9)
          .optional(),
      })
      .refine(pb => !(pb.requireCustomerApproval === true) || pb.requireAccount === true, {
        message:
          'Para aprobar clientes primero activa "Requerir cuenta" en Reservaciones > Configuración: sin cuenta no hay a quién aprobar',
        path: ['requireCustomerApproval'],
      })
      .optional(),
    payments: z
      .object({
        appointmentUpfrontDefault: upfrontDefaultSchema.optional(),
        classUpfrontDefault: upfrontDefaultSchema.optional(),
      })
      .optional(),
  })
  .refine(data => Object.keys(data).length > 0, {
    message: 'Se requiere al menos un campo para actualizar configuración',
  })

// ---- Public Booking ----

/** hz:cf6cbc51:D1: lo que la página manda para saber cuánto paga la cita hoy y en la cita. */
export const publicQuoteAppointmentBodySchema = z.object({
  productId: bookedProductIdWireSchema.optional(),
  productIds: bookedProductIdsWireSchema.optional(),
  partySize: z.number().int().min(1).max(100).optional(),
  modifierSelections: reservationModifierSelectionsSchema.optional(),
})

export const publicCreateReservationBodySchema = rejectBodyCustomerId(
  z
    .object({
      startsAt: z.coerce.date({ required_error: 'La fecha de inicio es requerida' }).optional(),
      endsAt: z.coerce.date({ required_error: 'La fecha de fin es requerida' }).optional(),
      duration: z.number().int().min(1, 'La duración mínima es 1 minuto').max(1440).optional(),
      guestName: z.string().min(1, 'El nombre es requerido').max(200),
      guestPhone: z.string().min(1, 'El teléfono es requerido').max(20).optional(),
      guestEmail: z.string().email('Email inválido').max(200).optional(),
      partySize: z.number().int().min(1).max(100).optional(),
      productId: bookedProductIdWireSchema.optional(),
      // Multi-service appointments (Square pattern). When present, the controller
      // sets productId (the appointment first) for back-compat; `createReservation` resolves the duration.
      productIds: bookedProductIdsWireSchema.optional(),
      staffId: z.string({ invalid_type_error: 'staffId debe ser texto' }).min(1, 'staffId es requerido').optional(),
      windowSemantics: z.literal('base', { invalid_type_error: 'windowSemantics debe ser base' }).optional(),
      classSessionId: z.string().optional(),
      // hz:79185340:D6 (Codex código r2 H3): la hora de la clase que enseñó «Confirma tu reserva»; si la movieron, 409 CLASS_TIME_CHANGED.
      // Opcional: las páginas ya publicadas no la mandan.
      expectedStartsAt: horaDeLaClaseVista,
      spotIds: z.array(z.string().min(1)).max(100).optional(),
      specialRequests: z.string().max(2000).optional(),
      creditItemBalanceId: z.string().optional(), // Credit pack: redeems N credits on booking (N = partySize / spotIds.length)
      // Multi-service /appointments — one balance per selected service. Server
      // iterates and redeems creditsPerBalance from each. When both fields are
      // present, the array wins.
      creditItemBalanceIds: z.array(z.string().min(1)).max(20).optional(),
      // Transitional hold bridge — when present and valid, create excludes this
      // trusted row from its authoritative checks and deletes it best-effort
      // after commit. Atomic consumption arrives with the Release A protocol.
      holdId: z.string().optional(),
      // hz:a71fa74a:D7: el apartado que la página pidió sin saber si quedó (se perdió la respuesta). Vivo, se usa; si no, se reserva sin él.
      holdIdSinConfirmar: z.string().max(100).optional(),
      modifierSelections: reservationModifierSelectionsSchema.optional(),
      // Syntax and hostname policy are enforced by the checkout controller.
      // Keep malformed candidates parseable so they can be ignored in favor of
      // the server default instead of failing an otherwise valid reservation.
      successUrl: z.string().max(2048).optional(),
      cancelUrl: z.string().max(2048).optional(),
      // hz:cf6cbc51:D1: el «A pagar hoy» que la clienta vio; si el SERVIDOR ya calcula otro, 409 APPOINTMENT_AMOUNT_CHANGED.
      aPagarHoyEsperado: z.number({ invalid_type_error: 'aPagarHoyEsperado debe ser un número' }).min(0).max(10_000_000).optional(),
      // r4 #9: sin tope: un grupo grande puede deber más de $10 millones en el local y la cotización ya lo devolvió así.
      aPagarEnLaCitaEsperado: z.number({ invalid_type_error: 'aPagarEnLaCitaEsperado debe ser un número' }).min(0).optional(),
      // Compatibilidad de D1 (r1 #1): la página nueva cobra por servicio aunque no haya podido cotizar. Sin esta marca ni los
      // importes, es una página publicada antes de D1 y el prepago sigue la regla de antes (sólo el primer servicio).
      cobroPorServicio: z.literal(true, { invalid_type_error: 'cobroPorServicio sólo puede ser true' }).optional(),
    })
    .superRefine((data, ctx) => {
      if (data.duration !== undefined && data.windowSemantics !== 'base' && data.duration < 5) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'La duración mínima sin windowSemantics=base es 5 minutos',
          path: ['duration'],
        })
      }
      if (data.duration !== undefined && data.windowSemantics !== 'base' && data.duration > 480) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'La duración máxima sin windowSemantics=base es 480 minutos',
          path: ['duration'],
        })
      }
    })
    .refine(
      data => {
        // CLASS bookings get times from the session — startsAt/endsAt/duration not required
        if (data.classSessionId) return true
        return data.startsAt != null && data.endsAt != null && data.duration != null
      },
      {
        message: 'startsAt, endsAt y duration son requeridos para reservaciones sin classSessionId',
        path: ['startsAt'],
      },
    )
    .refine(
      data => {
        if (data.classSessionId) return true
        if (!data.startsAt || !data.endsAt) return true // validated above
        return data.endsAt > data.startsAt
      },
      {
        message: 'La fecha de fin debe ser posterior a la fecha de inicio',
        path: ['endsAt'],
      },
    )
    .refine(
      data => {
        // Skip duration check for CLASS bookings — duration comes from the session
        // Con un producto lo revisa `createReservation`, que sabe si es una cita: ahí «cambió la duración» es un 409 que la página entiende.
        if (data.classSessionId || data.windowSemantics === 'base' || data.productId || data.productIds) return true
        if (!data.startsAt || !data.endsAt || data.duration == null) return true // validated above
        const diffMin = Math.round((data.endsAt.getTime() - data.startsAt.getTime()) / 60000)
        return Math.abs(diffMin - data.duration) <= 1
      },
      {
        message: 'La duración no coincide con el rango de fechas',
        path: ['duration'],
      },
    ),
)

// ---- Param Schemas ----

export const venueParamsSchema = z.object({
  venueId: z.string().min(1),
})

const staffConfigVenueIdSchema = z
  .string({ required_error: 'El ID de la sucursal es requerido', invalid_type_error: 'El ID de la sucursal debe ser texto' })
  .min(1, 'El ID de la sucursal es requerido')

const staffConfigProductIdSchema = z
  .string({ required_error: 'El ID del producto es requerido', invalid_type_error: 'El ID del producto debe ser texto' })
  .min(1, 'El ID del producto es requerido')

export const staffScheduleParamsSchema = z.object(
  {
    venueId: staffConfigVenueIdSchema,
    staffVenueId: staffVenueIdSchema,
  },
  {
    required_error: 'Los parametros del horario son requeridos',
    invalid_type_error: 'Los parametros del horario deben ser un objeto',
  },
)

export const productStaffParamsSchema = z.object(
  {
    venueId: staffConfigVenueIdSchema,
    productId: staffConfigProductIdSchema,
  },
  {
    required_error: 'Los parametros del servicio son requeridos',
    invalid_type_error: 'Los parametros del servicio deben ser un objeto',
  },
)

export const reservationParamsSchema = z.object({
  venueId: z.string().min(1),
  id: z.string().min(1),
})

export const waitlistEntryParamsSchema = z.object({
  venueId: z.string().min(1),
  entryId: z.string().min(1),
})

export const publicVenueParamsSchema = z.object({
  venueSlug: z.string().min(1),
})

export const publicReservationParamsSchema = z.object({
  venueSlug: z.string().min(1),
  cancelSecret: z.string().uuid('Token de reservación inválido'),
})

// Slot hold (Square countdown UX) ------------------------------------------
export const publicCreateHoldBodySchema = z
  .object({
    startsAt: z.coerce.date({ required_error: 'La fecha de inicio es requerida' }),
    endsAt: z.coerce.date({ required_error: 'La fecha de fin es requerida' }),
    productId: bookedProductIdWireSchema.optional(),
    productIds: bookedProductIdsWireSchema.optional(),
    staffId: z.string({ invalid_type_error: 'staffId debe ser texto' }).min(1, 'staffId es requerido').optional(),
    modifierSelections: reservationModifierSelectionsSchema.optional(),
    windowSemantics: z.literal('base', { invalid_type_error: 'windowSemantics debe ser base' }).optional(),
    classSessionId: z.string().optional(),
    partySize: z.number().int().min(1).max(100).optional(),
    fingerprint: z.string().max(200).optional(),
    // hz:a71fa74a:D7: el número (cuid v1) que escogió la página, para saber cuál es su apartado aunque no le llegue la respuesta.
    holdId: z
      .string({ invalid_type_error: 'holdId debe ser texto' })
      .regex(/^c[a-z0-9]{24}$/, 'holdId inválido')
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.classSessionId) return
    const productParts = [
      ...(typeof data.productId === 'string' ? [data.productId] : []),
      ...(typeof data.productIds === 'string' ? [data.productIds] : Array.isArray(data.productIds) ? data.productIds : []),
    ]
    const appointmentShaped = productParts.some(part => part.split(',').some(id => id.trim().length > 0))
    if (!appointmentShaped) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Selecciona un producto de cita o una sesión de clase',
        path: ['productIds'],
      })
      return
    }

    const durationMin = (data.endsAt.getTime() - data.startsAt.getTime()) / 60_000
    const min = data.windowSemantics === 'base' ? 1 : 5
    const max = data.windowSemantics === 'base' ? 1_440 : 480
    if (durationMin < min || durationMin > max) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `La duración de la reserva temporal debe estar entre ${min} y ${max} minutos`,
        path: ['endsAt'],
      })
    }
  })
  .refine(data => data.endsAt > data.startsAt, {
    message: 'endsAt debe ser posterior a startsAt',
    path: ['endsAt'],
  })

export const publicHoldParamsSchema = z.object({
  venueSlug: z.string().min(1),
  holdId: z.string().min(1),
})
