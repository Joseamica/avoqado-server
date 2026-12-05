import { Terminal, TerminalStatus, TerminalType } from '@prisma/client'
import { z } from 'zod'
import { EXISTING_ID_REGEX, existingId } from '../common/existingId.schema'

import { screenLockEnabledRule, screenLockMinutesRule, tipSuggestionsRule } from '../mobile/tpvSettings.mobile.schema'

// Define la estructura de la respuesta paginada para las terminales
export type PaginatedTerminalsResponse = {
  data: Terminal[] // El array de terminales obtenidas
  meta: {
    total: number
    page: number
    pageSize: number
    pageCount: number
  }
  /** Opcional (Aparatos claros, Paso 2): vales por área del negocio. */
  areaTickets?: { enabled: boolean; activeAreaCount: number }
}

// Opcional: Define los tipos para los filtros del query
export type GetTerminalsQuery = {
  page?: string
  pageSize?: string
  // Legacy single-value filters (backward compat)
  status?: TerminalStatus
  type?: TerminalType
  // Multi-select arrays serialized as comma-separated strings
  statuses?: string
  types?: string
  versions?: string
  /** Clase de aparato (device registry): PHONE, TABLET, HANDHELD_POS… */
  formFactors?: string
  connections?: string
  activations?: string
  /** provisioned | selfRegistered — hardware dado de alta por admin vs auto-registrado. */
  origins?: string
  search?: string
}

/**
 * 🔴 Lo ÚNICO que el dashboard puede cambiar de una terminal por `PUT /venues/:venueId/tpv/:tpvId`.
 *
 * Antes el cuerpo entero llegaba a Prisma (auditoría de Codex del spec «pantalla del cliente», 3ª ronda,
 * 2026-09-16, D1): con `tpv:update` en su negocio, un gerente podía mandar `venueId` (mover su terminal a
 * otro negocio), `assignedMerchantIds` (conectarla a cuentas de cobro ajenas) o `deviceUid`. Mover una
 * terminal o asignarle comercios vive en la consola de superadmin, que tiene su propia validación.
 *
 * El servicio escribe SÓLO estos campos, venga de donde venga la llamada: la lista vive aquí para que la
 * ruta, el controlador y el servicio no puedan divergir.
 */
export const UPDATABLE_TPV_FIELDS = [
  'name',
  'serialNumber',
  'type',
  'status',
  'brand',
  'model',
  'config',
  'customerDisplayInverted',
] as const

export type UpdateTpvBody = {
  name?: string
  serialNumber?: string
  type?: TerminalType
  status?: TerminalStatus
  brand?: string // Hardware manufacturer (PAX, Ingenico, etc.)
  model?: string // Hardware model (A910S, D220, etc.)
  /** JSON de la terminal: objeto, o el texto JSON que manda el formulario del dashboard. */
  config?: unknown
  /** Mostrador invertido: el cliente ve la pantalla grande y el cajero la chica. Por dispositivo. */
  customerDisplayInverted?: boolean
}

/** El formulario del dashboard manda '' en los campos opcionales vacíos: eso significa «sin cambio». */
const vacioEsSinCambio = (value: unknown) => (value === '' ? undefined : value)

const textoEditable = (campo: string) => z.string({ invalid_type_error: `${campo} debe ser texto` }).max(255, `${campo} es demasiado largo`)

export const updateTpvSchema = z.object({
  body: z
    .object({
      name: z
        .string({ invalid_type_error: 'El nombre debe ser texto' })
        .trim()
        .min(1, 'El nombre es requerido')
        .max(255, 'El nombre es demasiado largo')
        .optional(),
      serialNumber: z.preprocess(vacioEsSinCambio, textoEditable('La serie').trim().min(1, 'La serie es requerida').optional()),
      type: z.preprocess(
        vacioEsSinCambio,
        z.nativeEnum(TerminalType, { errorMap: () => ({ message: 'El tipo de terminal no es válido' }) }).optional(),
      ),
      status: z.preprocess(
        vacioEsSinCambio,
        z.nativeEnum(TerminalStatus, { errorMap: () => ({ message: 'El estado de la terminal no es válido' }) }).optional(),
      ),
      brand: textoEditable('La marca').optional(),
      model: textoEditable('El modelo').optional(),
      config: z.preprocess(
        vacioEsSinCambio,
        z
          .union([z.string(), z.record(z.string(), z.unknown())], {
            errorMap: () => ({ message: 'La configuración debe ser un objeto JSON' }),
          })
          .optional(),
      ),
      customerDisplayInverted: z.boolean({ invalid_type_error: 'La pantalla invertida debe ser verdadero o falso' }).optional(),
    })
    // Las llaves que no están arriba NO se rechazan: un cliente viejo puede mandar de más. Pasan hasta el
    // controlador, que deja constancia en el log, y el servicio las descarta.
    .passthrough(),
})

// Create TPV body payload
export type CreateTpvBody = {
  name: string
  serialNumber?: string // Optional: can be added later via activation
  type?: TerminalType
  status?: TerminalStatus // Optional: defaults to PENDING_ACTIVATION if no serialNumber
  config?: any
}

/**
 * PUT /dashboard/tpv/:tpvId/settings — sólo la FORMA de lo que el POS no puede mostrar (F0-B, Task 12). El cuerpo sigue
 * parcial y ABIERTO (`passthrough`): el panel manda sólo la llave tocada y el servicio mezcla con lo guardado; validar aquí
 * el resto de llaves rompería clientes que hoy funcionan.
 */
export const updateTerminalTpvSettingsSchema = z.object({
  body: z
    .object({
      tipSuggestions: tipSuggestionsRule.optional(),
      // Bloqueo de pantalla (columnas propias, `setScreenLock`): sólo dueño, administrador o superadmin, y sólo si vienen.
      screenLockEnabled: screenLockEnabledRule.optional(),
      screenLockMinutes: screenLockMinutesRule.optional(),
    })
    .passthrough(),
})

/**
 * PUT …/org-tpv-defaults (stores-analysis y organizations) — LA misma regla de propinas, en `settings`, porque esas dos rutas
 * guardan y EMPUJAN `settings` a TODAS las terminales de la organización (F0-B, ronda final: I1 / Codex P2-3). Igual que arriba:
 * sólo esa forma, todo lo demás pasa intacto. `settings` ausente sigue llegando a la ruta, que conserva su propia respuesta.
 */
export const updateOrgTpvDefaultsSchema = z.object({
  body: z
    .object({
      settings: z
        .object({ tipSuggestions: tipSuggestionsRule.optional() }, { invalid_type_error: 'Los ajustes deben ser un objeto' })
        .passthrough()
        .optional(),
    })
    .passthrough(),
})

/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11): la caja que se ELIGE para un aparato. Misma forma que `deviceTerminal.caja` de la app:
 * `id` null = «Caja principal»; `ninguna: true` = «Ninguna» (no maneja efectivo, sin `id`). Que la caja sea de la sucursal, que el
 * aparato pueda (TPV nunca «Ninguna», app vieja) y el permiso lo decide `setCajaDelAparato`.
 */
export const setCajaDelAparatoSchema = z.object({
  params: z.object({
    venueId: z.string().min(1, 'El negocio es requerido'),
    tpvId: existingId('El aparato no es válido'),
  }),
  body: z
    .object({
      id: z
        .string({ required_error: 'Falta la caja (null = «Caja principal»)', invalid_type_error: 'La caja no es válida' })
        .regex(EXISTING_ID_REGEX, 'La caja no es válida')
        .nullable(),
      ninguna: z.boolean({ invalid_type_error: '«Ninguna» debe ser sí o no' }).optional(),
    })
    .refine(b => !(b.ninguna && b.id), { message: '«Ninguna» no lleva caja', path: ['id'] }),
})
