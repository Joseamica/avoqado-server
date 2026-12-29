import { z } from 'zod'
import { PIN_REGEX } from '../common/pin.schema'

/**
 * Huella en lugar del PIN (hz:45c542ef:D1): la caja reconoció un dedo y manda el PIN guardado de ESA persona más quién es
 * (`paraStaffVenueId`) y qué alta de su huella usó (`huellaRevision`). Cuid o `null` (el POS serializa los opcionales con
 * `encodeDefaults`); ausentes = apps viejas, y la ruta contesta exactamente como hoy. Sólo la forma: la regla (esa persona, su huella
 * vigente) vive en `revisarPinDeLaHuella`. La revisión es obligatoria junto con la persona.
 */
export const camposDeLaHuella = {
  paraStaffVenueId: z.string().cuid({ message: 'La persona de la huella no es válida.' }).nullish(),
  huellaRevision: z.string().cuid({ message: 'La revisión de la huella no es válida.' }).nullish(),
}
/** hz:45c542ef:D4: la sesión de quien sale no se cierra (todavía tiene algo por subir). Ausente o `null` = como siempre. */
const conservar = z.boolean({ invalid_type_error: 'conservar debe ser verdadero o falso.' }).nullish()
export const revisionConLaPersona = (b: { paraStaffVenueId?: string | null; huellaRevision?: string | null }) =>
  b.paraStaffVenueId == null || b.huellaRevision != null
export const SIN_REVISION_DE_LA_HUELLA = { message: 'Falta la revisión de la huella.', path: ['huellaRevision'] }

/**
 * Cambiar de usuario por PIN en el POS móvil.
 *
 * El PIN viaja UNA vez por request, sobre TLS, y NUNCA se guarda en el aparato: guardarlo para
 * validarlo en local convertiría 4 dígitos en algo que se rompe probando 10,000 veces sin red.
 */
export const switchUserSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, { message: 'El ID de la sucursal es requerido.' }),
  }),
  body: z
    .object({
      // 4-10 dígitos: el MISMO rango que el resto de la casa (tpv, invitación, alta por superadmin).
      // Un rango distinto aquí rechazaría PINs que ya existen y funcionan en la PAX.
      pin: z.string().regex(PIN_REGEX, { message: 'El PIN debe tener entre 4 y 10 dígitos.' }).nullish(),
      // hz:45c542ef:D4: en lugar del PIN, lo que la caja guardó de quien entró sin internet. Sólo la forma: si vale lo decide el servicio.
      credencial: z.string().min(1).max(2_000).nullish(),
      conservar,
      ...camposDeLaHuella,
    })
    .refine(b => (b.pin == null) !== (b.credencial == null), { message: 'El PIN debe tener entre 4 y 10 dígitos.', path: ['pin'] })
    .refine(revisionConLaPersona, SIN_REVISION_DE_LA_HUELLA),
})

/** hz:45c542ef:D4: las personas que la caja recuerda, con la versión del PIN que les conoce. Hasta 50 por petición; la caja las parte. */
export const relevoVigentesSchema = z.object({
  params: z.object({ venueId: z.string().min(1, { message: 'El ID de la sucursal es requerido.' }) }),
  body: z.object({ personas: z.array(z.object({ staffId: z.string().min(1), pinVersion: z.string().min(1).max(80) })).max(50) }),
})

const venueParams = z.object({
  venueId: z.string().min(1, { message: 'El ID de la sucursal es requerido.' }),
})
const pinDelPos = z.string().regex(PIN_REGEX, { message: 'El PIN debe tener entre 4 y 10 dígitos.' })

/** Bloqueo de pantalla: destapar con red. `puedeRelevo` lo decide el POS (su «Cambiar usuario» sin pendientes). */
export const screenUnlockSchema = z.object({
  params: venueParams,
  body: z
    .object({
      pin: pinDelPos,
      puedeRelevo: z.boolean({
        required_error: 'Falta indicar si puede entrar otra persona.',
        invalid_type_error: 'puedeRelevo debe ser verdadero o falso.',
      }),
      conservar,
      ...camposDeLaHuella,
    })
    .refine(revisionConLaPersona, SIN_REVISION_DE_LA_HUELLA),
})

/** Bloqueo de pantalla: el POS aprende el PIN de quien tiene la sesión. */
export const screenLockLearnSchema = z.object({
  params: venueParams,
  body: z.object({ pin: pinDelPos }),
})
