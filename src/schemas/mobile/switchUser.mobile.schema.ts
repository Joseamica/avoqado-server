import { z } from 'zod'
import { PIN_REGEX } from '../common/pin.schema'

/**
 * Cambiar de usuario por PIN en el POS móvil.
 *
 * El PIN viaja UNA vez por request, sobre TLS, y NUNCA se guarda en el aparato: guardarlo para
 * validarlo en local convertiría 4 dígitos en algo que se rompe probando 10,000 veces sin red.
 */
export const switchUserSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, { message: 'El ID del establecimiento es requerido.' }),
  }),
  body: z.object({
    // 4-10 dígitos: el MISMO rango que el resto de la casa (tpv, invitación, alta por superadmin).
    // Un rango distinto aquí rechazaría PINs que ya existen y funcionan en la PAX.
    pin: z.string().regex(PIN_REGEX, { message: 'El PIN debe tener entre 4 y 10 dígitos.' }),
  }),
})

const venueParams = z.object({
  venueId: z.string().min(1, { message: 'El ID del establecimiento es requerido.' }),
})
const pinDelPos = z.string().regex(PIN_REGEX, { message: 'El PIN debe tener entre 4 y 10 dígitos.' })

/** Bloqueo de pantalla: destapar con red. `puedeRelevo` lo decide el POS (su «Cambiar usuario» sin pendientes). */
export const screenUnlockSchema = z.object({
  params: venueParams,
  body: z.object({
    pin: pinDelPos,
    puedeRelevo: z.boolean({
      required_error: 'Falta indicar si puede entrar otra persona.',
      invalid_type_error: 'puedeRelevo debe ser verdadero o falso.',
    }),
  }),
})

/** Bloqueo de pantalla: el POS aprende el PIN de quien tiene la sesión. */
export const screenLockLearnSchema = z.object({
  params: venueParams,
  body: z.object({ pin: pinDelPos }),
})
