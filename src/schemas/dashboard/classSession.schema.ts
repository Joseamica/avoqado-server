import { z } from 'zod'
import { existingId } from '../common/existingId.schema'

// ==========================================
// CLASS SESSION SCHEMAS
// ==========================================

export const sessionParamsSchema = z.object({
  venueId: z.string().cuid('El ID de la sucursal no es válido'),
  sessionId: z.string().cuid('Session ID inválido'),
})

export const createClassSessionSchema = z
  .object({
    productId: existingId('El ID del producto no es válido'),
    startsAt: z.string().datetime({ message: 'Fecha de inicio inválida' }),
    endsAt: z.string().datetime({ message: 'Fecha de fin inválida' }),
    capacity: z.number().int().min(1, 'La capacidad mínima es 1'),
    assignedStaffId: z.string().cuid('Staff ID inválido').optional().nullable(),
    internalNotes: z.string().max(2000).optional().nullable(),
  })
  .refine(data => new Date(data.startsAt) < new Date(data.endsAt), {
    message: 'La hora de inicio debe ser anterior a la hora de fin',
    path: ['endsAt'],
  })

export const updateClassSessionSchema = z
  .object({
    startsAt: z.string().datetime({ message: 'Fecha de inicio inválida' }).optional(),
    endsAt: z.string().datetime({ message: 'Fecha de fin inválida' }).optional(),
    capacity: z.number().int().min(1, 'La capacidad mínima es 1').optional(),
    assignedStaffId: z.string().cuid('Staff ID inválido').optional().nullable(),
    internalNotes: z.string().max(2000).optional().nullable(),
  })
  .refine(
    data => {
      if (data.startsAt && data.endsAt) return new Date(data.startsAt) < new Date(data.endsAt)
      return true
    },
    { message: 'La hora de inicio debe ser anterior a la hora de fin', path: ['endsAt'] },
  )

export const listClassSessionsQuerySchema = z.object({
  dateFrom: z.coerce.date({ required_error: 'La fecha de inicio es requerida' }),
  dateTo: z.coerce.date({ required_error: 'La fecha de fin es requerida' }),
  productId: existingId('El ID del producto no es válido').optional(),
  status: z.enum(['SCHEDULED', 'CANCELLED', 'COMPLETED']).optional(),
})

export const attendeeParamsSchema = z.object({
  venueId: z.string().cuid('El ID de la sucursal no es válido'),
  sessionId: z.string().cuid('Session ID inválido'),
  reservationId: z.string().cuid('Reservation ID inválido'),
})

export const addAttendeeSchema = z
  .object({
    // Optional when customerId is provided — the service derives the name from
    // the Customer record (mobile clients send only customerId for existing
    // customers). Additive relaxation: every payload that validated before
    // still validates.
    guestName: z.string().min(1, 'El nombre es requerido').max(255).optional().nullable(),
    guestPhone: z.string().min(6, 'Teléfono inválido').optional().nullable(),
    guestEmail: z.string().email('Email inválido').optional().nullable(),
    partySize: z.number().int().min(1).default(1),
    specialRequests: z.string().max(2000).optional().nullable(),
    customerId: z.string().cuid().optional().nullable(),
    // When true, the attendee is created in CHECKED_IN state and an Order is
    // auto-built in the same TX so the cashier can charge immediately (walk-in
    // flow). Default false keeps existing callers on the old CONFIRMED-only
    // behavior — no Android client change is required to keep working.
    checkInImmediately: z.boolean().default(false),
    // hz:99e19f75:D3: usar su paquete si tiene uno que sirva. Opcional: sin ella (apps viejas, iOS) no se descuenta nada.
    usePackage: z.boolean().optional(),
    // Ya se le preguntó (409 ALREADY_ENROLLED / ALREADY_REDEEMED) y es otra.
    addAnother: z.boolean().optional(),
  })
  .refine(d => (d.guestName && d.guestName.trim().length > 0) || d.customerId, {
    message: 'Se requiere guestName o customerId',
    path: ['guestName'],
  })

// ---- Bulk (recurring) creation ----
//
// Lets the dashboard create N sessions in one request based on a recurrence rule.
// Server expands the rule, validates each instance, and creates them in a single
// serializable transaction. Conflicting dates are skipped (not failed) so partial
// runs don't leave the calendar half-populated.
export const createClassSessionBulkSchema = z
  .object({
    productId: existingId('El ID del producto no es válido'),
    /** ISO date (YYYY-MM-DD) in venue timezone — first occurrence */
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)'),
    /** Local time (HH:mm) for every occurrence */
    startTime: z.string().regex(/^\d{2}:\d{2}$/, 'Hora inválida (HH:mm)'),
    /** Local time (HH:mm) for every occurrence */
    endTime: z.string().regex(/^\d{2}:\d{2}$/, 'Hora inválida (HH:mm)'),
    /** Days of week to include (0 = Sunday … 6 = Saturday) — must contain at least one */
    weekdays: z.array(z.number().int().min(0).max(6)).min(1, 'Selecciona al menos un día'),
    /** End condition — exactly one of endDate / occurrences */
    endDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Fecha inválida (YYYY-MM-DD)')
      .optional(),
    occurrences: z.number().int().min(1).max(104).optional(),
    capacity: z.number().int().min(1, 'La capacidad mínima es 1'),
    assignedStaffId: z.string().cuid('Staff ID inválido').optional().nullable(),
    internalNotes: z.string().max(2000).optional().nullable(),
  })
  .refine(d => !!d.endDate !== !!d.occurrences, {
    message: 'Especifica endDate o occurrences (no ambos)',
    path: ['endDate'],
  })
  .refine(d => d.startTime < d.endTime, {
    message: 'La hora de fin debe ser posterior a la de inicio',
    path: ['endTime'],
  })

export type CreateClassSessionDto = z.infer<typeof createClassSessionSchema>
export type UpdateClassSessionDto = z.infer<typeof updateClassSessionSchema>
export type ListClassSessionsQuery = z.infer<typeof listClassSessionsQuerySchema>
export type AddAttendeeDto = z.infer<typeof addAttendeeSchema>
export type CreateClassSessionBulkDto = z.infer<typeof createClassSessionBulkSchema>
