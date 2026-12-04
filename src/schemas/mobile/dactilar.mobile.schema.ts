import { z } from 'zod'
import { PIN_REGEX } from '../common/pin.schema'
import { esVersionDelPermiso } from '../../services/mobile/dactilar/textosDelPermiso'

/** Huella en lugar del PIN (hz:45c542ef:D1): sólo la forma. Las reglas (caja, persona, PIN, llave) viven en el servicio. */
const params = z.object({ venueId: z.string().min(1, { message: 'El ID del establecimiento es requerido.' }) })
const idDePersona = z.string().cuid({ message: 'La persona no es válida.' })
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

export const empezarAltaSchema = z.object({
  params,
  body: z.object({
    staffVenueId: idDePersona,
    pinDeLaPersona: z.string().regex(PIN_REGEX, { message: 'El PIN debe tener entre 4 y 10 dígitos.' }),
    consentimientoVersion: z
      .string()
      .max(40, { message: 'La versión del permiso es muy larga.' })
      .refine(esVersionDelPermiso, { message: 'Esta versión del permiso ya no existe. Actualiza la caja.' }),
    // El sha256 (hex en minúsculas) del texto que la caja mostró, tal como lo dio `GET …/dactilar/permiso`.
    consentimientoSha256: z
      .string({ required_error: 'Falta el aviso que viste. Léelo otra vez.' })
      .regex(/^[0-9a-f]{64}$/, { message: 'El aviso no es válido. Léelo otra vez.' }),
  }),
})

export const guardarAltaSchema = z.object({
  params,
  body: z.object({
    // La llave lleva cifrado el texto COMPLETO del aviso que la persona aceptó (nombre y dirección de la sucursal incluidos): con una
    // sucursal de datos largos pasa de 2,000 caracteres (Codex código r3 #3). 8,000 alcanza con holgura y sigue siendo un tope.
    llave: z.string().min(1, { message: 'Falta la llave del registro.' }).max(8_000, { message: 'La llave del registro no es válida.' }),
    formato: z.string().max(40, { message: 'El formato de la huella no es válido.' }),
    plantillas: z
      .array(
        z
          .string()
          .max(50_000, { message: 'Una toma de la huella es muy grande.' })
          .regex(BASE64, { message: 'Una toma de la huella no es válida.' }),
      )
      .min(1, { message: 'Faltan las tomas de la huella.' })
      .max(8, { message: 'Son demasiadas tomas de la huella.' }),
    versionComparada: z.number().int().min(0, { message: 'La versión de la lista no es válida.' }),
  }),
})

export const huellasSchema = z.object({
  params,
  query: z.object({ version: z.coerce.number().int().min(0).optional() }),
})

export const personasSchema = z.object({
  params,
  query: z.object({
    buscar: z.string().max(80, { message: 'La búsqueda es muy larga.' }).optional(),
    pagina: z.coerce.number().int().min(1).max(10_000).optional(),
  }),
})

export const permisoSchema = z.object({
  params,
  query: z.object({ staffVenueId: idDePersona }),
})

export const quitarSchema = z.object({
  params: params.extend({ staffVenueId: idDePersona }),
  query: z.object({
    revision: z.string({ required_error: 'Falta la revisión de la huella que viste.' }).cuid({ message: 'La revisión no es válida.' }),
  }),
})
