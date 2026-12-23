/**
 * Zod schemas de TPV SETTINGS para el namespace /mobile (POS iOS/Android).
 * Mensajes en español; shape/formato aquí, reglas de negocio en el controller.
 */
import { z } from 'zod'

const physicalDisplayValue = z.boolean({ required_error: 'Falta indicar si el mostrador está invertido' })
const boundedRequestId = z
  .string({ required_error: 'La solicitud es requerida' })
  .trim()
  .min(1, 'La solicitud es requerida')
  .max(128, 'La solicitud no puede exceder 128 caracteres')

const legacyDisplayModeBody = z
  .object({
    customerDisplayInverted: physicalDisplayValue,
  })
  .strict()

const appliedDisplayModeAckBody = z
  .object({
    customerDisplayInverted: physicalDisplayValue,
    requestId: boundedRequestId,
    outcome: z.literal('APPLIED'),
  })
  .strict()

const rejectedDisplayModeAckBody = z
  .object({
    customerDisplayInverted: physicalDisplayValue,
    requestId: boundedRequestId,
    outcome: z.literal('REJECTED'),
    resultCode: z.enum(['DISPLAY_NOT_PRESENT', 'DISPLAY_NOT_INVERTIBLE', 'APPLY_FAILED', 'LOCAL_OVERRIDE', 'DEVICE_RETIRED'], {
      required_error: 'Un rechazo requiere indicar el resultado',
    }),
  })
  .strict()

/** PATCH /mobile/venues/:venueId/terminals/:terminalId/display-mode — conserva
 * el reporte local legacy y añade el ACK v1 tipado del propio dispositivo. */
export const updateDisplayModeSchema = z.object({
  body: z.union([legacyDisplayModeBody, appliedDisplayModeAckBody, rejectedDisplayModeAckBody]),
  params: z
    .object({
      venueId: z.string().trim().min(1, 'La sucursal es requerida').max(128, 'La sucursal no puede exceder 128 caracteres'),
      terminalId: z.string().trim().min(1, 'La terminal es requerida').max(128, 'La terminal no puede exceder 128 caracteres'),
    })
    .strict(),
})

export type UpdateDisplayModeInput = z.infer<typeof updateDisplayModeSchema>['body']

/**
 * LA regla de los porcentajes de propina (1 a 100, enteros, sin repetidos, de 1 a 6). La comparten el PATCH del aparato y el
 * PUT del dashboard (F0-B, Task 12): si las dos superficies aceptaran cosas distintas, el mismo negocio acabaría con dos listas
 * según dónde las editó, y el POS no puede mostrar más de 6. La lista vacía se rechaza aparte para poder explicarla.
 */
export const tipSuggestionsRule = z
  .array(
    z
      .number({ invalid_type_error: 'Los porcentajes de propina deben ser números' })
      .int('Los porcentajes de propina deben ser números enteros')
      .min(1, 'Un porcentaje de propina debe ser al menos 1')
      .max(100, 'Un porcentaje de propina no puede pasar de 100'),
    { invalid_type_error: 'Los porcentajes de propina deben ser una lista' },
  )
  .min(1, 'Deja al menos un porcentaje de propina')
  .max(6, 'No puedes ofrecer más de 6 porcentajes de propina')
  .refine(valores => new Set(valores).size === valores.length, 'No repitas el mismo porcentaje')

/** Bloqueo de pantalla: LA forma de sus dos campos; la comparten el PATCH del POS y el PUT del dashboard. */
export const screenLockEnabledRule = z.boolean({ invalid_type_error: 'El bloqueo de pantalla debe ser verdadero o falso' })
export const screenLockMinutesRule = z.union([z.literal(1), z.literal(2), z.literal(5), z.literal(10)], {
  errorMap: () => ({ message: 'El bloqueo de pantalla sólo puede ser de 1, 2, 5 o 10 minutos' }),
})

/**
 * PATCH /mobile/venues/:venueId/terminals/:terminalId/settings — el POS configura SU PROPIA ficha.
 *
 * 🔴 Aquí sólo se declara la FORMA (qué llaves existen y de qué tipo). **Quién puede cambiar qué NO
 * se decide en este archivo**: lo decide `assertSettingsConfigurable` por tipo de aparato
 * (`device-capabilities.service.ts`), que es el único lugar donde vive esa distinción. Si esa regla
 * viviera también aquí, tendríamos dos catálogos que se desincronizan en silencio.
 *
 * `.strict()` rechaza cualquier llave que no esté listada, así que el guard es la segunda barrera:
 * el día que alguien agregue una llave a este schema sin pensar en los aparatos, el guard la rebota.
 */
const configurableTpvSettingsBody = z
  .object({
    showReviewScreen: z.boolean().optional(),
    showTipScreen: z.boolean().optional(),
    // Espejo EXACTO de lo que ya valida el editor del dashboard: la regla es una sola (`tipSuggestionsRule`).
    tipSuggestions: tipSuggestionsRule.optional(),
    // Bloqueo de pantalla con PIN (30-nov): columnas propias, las escribe `setScreenLock` (sólo dueño, administrador o superadmin).
    screenLockEnabled: screenLockEnabledRule.optional(),
    screenLockMinutes: screenLockMinutesRule.optional(),
  })
  .strict()

export const updateTerminalSettingsSchema = z.object({
  body: configurableTpvSettingsBody,
  params: z
    .object({
      venueId: z.string().trim().min(1, 'La sucursal es requerida').max(128, 'La sucursal no puede exceder 128 caracteres'),
      terminalId: z.string().trim().min(1, 'La terminal es requerida').max(128, 'La terminal no puede exceder 128 caracteres'),
    })
    .strict(),
})

export type UpdateTerminalSettingsInput = z.infer<typeof updateTerminalSettingsSchema>['body']
