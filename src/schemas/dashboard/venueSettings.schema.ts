// src/schemas/dashboard/venueSettings.schema.ts

import { z } from 'zod'
import { validateGoogleReviewLink } from '../../utils/googleReviewLink'
import { PREGUNTA_DE_CALIFICACION_MAX, PREGUNTAS_EXTRA_MAX } from '../../utils/calificacion'

/**
 * Schema for TPV settings update
 */
export const UpdateTpvSettingsSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El ID de la sucursal es requerido'),
  }),
  body: z.object({
    showReviewScreen: z.boolean().optional(),
    showTipScreen: z.boolean().optional(),
    showReceiptScreen: z.boolean().optional(),
    defaultTipPercentage: z.number().int().min(0).max(100).nullable().optional(),
    // Step 4: Sale Verification (for retail/telecomunicaciones venues)
    showVerificationScreen: z.boolean().optional(),
    requireVerificationPhoto: z.boolean().optional(),
    requireVerificationBarcode: z.boolean().optional(),
    // Venue-level TPV config fields
    attendanceTracking: z.boolean().optional(),
    enableCashPayments: z.boolean().optional(),
    enableCardPayments: z.boolean().optional(),
    enableBarcodeScanner: z.boolean().optional(),
    requireDepositPhoto: z.boolean().optional(),
    requireFacadePhoto: z.boolean().optional(),
    trackPromoterLocation: z.boolean().optional(), // "Cambaceo": captura horaria de ubicación del promotor
  }),
})

export type UpdateTpvSettingsInput = z.infer<typeof UpdateTpvSettingsSchema>

/**
 * Schema for full venue settings update
 */
const preguntaDeCalificacion = z
  .string({ invalid_type_error: 'La pregunta debe ser texto.' })
  .transform(v => v.replace(/\s+/g, ' ').trim() || null)
  .refine(v => !v || v.length <= PREGUNTA_DE_CALIFICACION_MAX, `La pregunta puede tener hasta ${PREGUNTA_DE_CALIFICACION_MAX} caracteres.`)

export const UpdateVenueSettingsSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El ID del negocio es obligatorio'),
  }),
  body: z.object({
    // Operations
    autoCloseShifts: z.boolean().optional(),
    shiftDuration: z.number().int().min(1).max(24).optional(),
    enableShifts: z.boolean().optional(),
    // Asistencia: minutos de gracia antes de contar un retardo (fase 2 del checador).
    attendanceEnabled: z.boolean().optional(),
    attendanceGraceMinutes: z.coerce.number().int().min(0).max(120).optional(),
    attendanceLateAlertEnabled: z.boolean().optional(),
    // Turnos rotativos (fase 1 "como Sesame"): interruptor explícito por venue.
    rotatingShiftsEnabled: z.boolean().optional(),
    // «Salida olvidada» (hz:f0a89d19:D3): prendida de fábrica; el negocio la apaga en Equipo → Asistencia.
    salidaOlvidadaEnabled: z.boolean().optional(),
    // Su hora de corte («HH:mm» en la zona de la sucursal); null regresa a la de fábrica (04:00).
    salidaOlvidadaCorte: z
      .string({ invalid_type_error: 'La hora de corte debe ser un texto HH:mm' })
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'La hora de corte debe ir de 00:00 a 23:59, como 22:00')
      .nullable()
      .optional(),
    cashReconciliationEnabled: z.boolean().optional(),
    requirePinLogin: z.boolean().optional(),
    // Propiedad de mesa (PRO): solo el mesero dueño modifica/cierra sus mesas;
    // override = permiso 'tables:manage-all'. Enforcement en mobile routes.
    enforceTableOwnership: z.boolean().optional(),
    // PIN de autorización de gerente: el switch canónico vive aquí (dashboard);
    // el POS sólo lo lee. Sin esta línea el PUT descartaba el campo en silencio
    // y el switch parecería funcionar sin guardar nada.
    managerPinOverrideEnabled: z.boolean().optional(),
    // hz:80ad6cb1:D1 «Corte que cuadra con el banco»: el switch canónico vive aquí. Sin esta línea el middleware lo tiraría en silencio.
    corteQueCuadraEnabled: z.boolean().optional(),
    // Redondeo de efectivo (spec 2026-11-27): el switch canónico vive aquí; el POS sólo lo lee. Sin esta línea el middleware
    // tiraría el campo en silencio.
    cashRoundingMode: z
      .enum(['OFF', 'DOWN', 'NEAREST', 'UP'], {
        errorMap: () => ({ message: 'El redondeo de efectivo debe ser OFF, DOWN, NEAREST o UP' }),
      })
      .optional(),
    // Motivo en los descuentos (encargo f998c8). Sólo la forma; las reglas (tope, repetidos, lista vacía) viven en el servicio.
    discountReasonRequired: z
      .boolean({ invalid_type_error: 'El ajuste «Pedir motivo en los descuentos» debe ser true o false' })
      .optional(),
    discountReasons: z
      .array(z.string({ invalid_type_error: 'Cada motivo debe ser un texto' }), { invalid_type_error: 'Los motivos deben ser una lista' })
      .max(100, 'Demasiados motivos')
      .optional(),
    exchangesEnabled: z.boolean({ invalid_type_error: 'El ajuste de cambios debe ser true o false' }).optional(),
    // «Sólo saldo a favor» (spec 2026-10-30): sin esta línea el middleware tiraría el campo en silencio y el switch no guardaría nada.
    storeCreditOnly: z.boolean({ invalid_type_error: 'El ajuste «Sólo saldo a favor» debe ser true o false' }).optional(),
    requireClockInPhoto: z.boolean().optional(), // Anti-fraud: require photo on clock-in
    trackPromoterLocation: z.boolean().optional(), // "Cambaceo": emit/accept periodic promoter location pings

    // Attendance — lateness detection
    // null = remove venue-level override so the venue inherits from
    // OrganizationAttendanceConfig. A string/number = explicit venue override.
    expectedCheckInTime: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .nullable()
      .optional(),
    latenessThresholdMinutes: z.number().int().min(0).max(120).nullable().optional(),
    geofenceRadiusMeters: z.number().int().min(50).max(5000).nullable().optional(),

    // Reviews
    autoReplyReviews: z.boolean().optional(),
    notifyBadReviews: z.boolean().optional(),
    badReviewThreshold: z.number().int().min(1).max(5).optional(),
    badReviewAlertRoles: z.array(z.enum(['OWNER', 'ADMIN', 'MANAGER', 'CASHIER', 'WAITER', 'KITCHEN', 'HOST', 'VIEWER'])).optional(),
    reviewQuestion: preguntaDeCalificacion.nullable().optional(),
    reviewExtraQuestions: z
      .array(preguntaDeCalificacion, { invalid_type_error: 'Las otras preguntas deben ser una lista.' })
      .max(20, `Puedes agregar hasta ${PREGUNTAS_EXTRA_MAX} preguntas.`)
      .transform(lista =>
        lista
          .filter((v): v is string => !!v)
          .filter((v, i, todas) => todas.findIndex(otra => otra.toLowerCase() === v.toLowerCase()) === i),
      )
      .refine(lista => lista.length <= PREGUNTAS_EXTRA_MAX, `Puedes agregar hasta ${PREGUNTAS_EXTRA_MAX} preguntas.`)
      .optional(),
    googleReviewLink: z
      .union([
        z.literal('').transform(() => null),
        z
          .string()
          .trim()
          .max(300, 'El link es demasiado largo.')
          .refine(
            v => validateGoogleReviewLink(v) === null,
            v => ({ message: validateGoogleReviewLink(v) ?? 'Link de Google inválido.' }),
          ),
      ])
      .nullable()
      .optional(),

    // Inventory
    trackInventory: z.boolean().optional(),
    lowStockAlert: z.boolean().optional(),
    lowStockThreshold: z.number().int().min(1).optional(),
    costingMethod: z.enum(['FIFO', 'LIFO', 'AVERAGE']).optional(),

    // Customer features
    allowTakeout: z.boolean().optional(),
    allowDelivery: z.boolean().optional(),

    // Payment
    acceptCash: z.boolean().optional(),
    acceptCard: z.boolean().optional(),
    acceptDigitalWallet: z.boolean().optional(),
    tipSuggestions: z.array(z.number().int().min(0).max(100)).max(6).optional(),
    paymentTiming: z.enum(['PAY_BEFORE', 'PAY_AFTER', 'PAY_AT_TABLE']).optional(),
    inventoryDeduction: z.enum(['ON_ORDER_CREATE', 'ON_PAYMENT_COMPLETE']).optional(),

    // TPV kill-switches
    requireAvoqadoServerForCardPayment: z.boolean().optional(),

    // TPV Screen Configuration
    tpvShowReviewScreen: z.boolean().optional(),
    tpvShowTipScreen: z.boolean().optional(),
    tpvShowReceiptScreen: z.boolean().optional(),
    tpvDefaultTipPercentage: z.number().int().min(0).max(100).nullable().optional(),

    // Sidebar visibility (superadmin toggle per venue)
    hiddenSidebarItems: z.array(z.string()).optional(),

    // Dónde salen las promociones en el POS (pantalla del cajero / del cliente).
    // HIDDEN es preferencia de layout del propio local, NO el candado de tier.
    promotionsPanelCashier: z.enum(['HIDDEN', 'TAB', 'SIDE_PANEL'], { message: 'Valor de panel inválido' }).optional(),
    promotionsPanelCustomer: z.enum(['HIDDEN', 'TAB', 'SIDE_PANEL'], { message: 'Valor de panel inválido' }).optional(),
  }),
})

export type UpdateVenueSettingsInput = z.infer<typeof UpdateVenueSettingsSchema>

/**
 * Response schema for TPV settings
 */
export const TpvSettingsResponseSchema = z.object({
  showReviewScreen: z.boolean(),
  showTipScreen: z.boolean(),
  showReceiptScreen: z.boolean(),
  defaultTipPercentage: z.number().nullable(),
  tipSuggestions: z.array(z.number()),
  requirePinLogin: z.boolean(),
  // Step 4: Sale Verification (for retail/telecomunicaciones venues)
  showVerificationScreen: z.boolean(),
  requireVerificationPhoto: z.boolean(),
  requireVerificationBarcode: z.boolean(),
})

export type TpvSettingsResponse = z.infer<typeof TpvSettingsResponseSchema>
