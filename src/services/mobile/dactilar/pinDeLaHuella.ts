/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: «este PIN debe ser de ESTA persona». UNA sola regla para las 8 rutas que hoy
 * reciben un PIN: cambiar de usuario, la autorización de gerente, destapar el candado y las cinco del checador.
 *
 * La caja reconoce un dedo EN LOCAL y manda por la ruta de siempre el PIN guardado de esa persona, más `paraStaffVenueId` (quién
 * es) y `huellaRevision` (qué alta de su huella usó). El servidor lo acepta sólo como ESA persona y sólo mientras su huella
 * VIGENTE tenga esa revisión; si no, la caja le pide el PIN a mano. Sin esos campos (apps viejas, o `null`) cada ruta contesta
 * exactamente como hoy.
 *
 * 🔴 UN solo rechazo (422 `HUELLA_PIN_VIEJO`) para el PIN de otra persona, el PIN inexistente, la huella quitada y la revisión
 * vieja: misma respuesta exacta, así quien no sabe el PIN no aprende nada nuevo (Codex r2 #13, r3 #16 y #18).
 * 🔴 Sólo el rechazo con el PIN CORRECTO de esa persona (`pinAcerto`) devuelve el intento al limitador: un PIN ajeno o inventado
 * gasta intento como hoy (r3 #15).
 * 🔴 Los cortes que hoy van ANTES de buscar el PIN (asistencia apagada, la titular del candado con operaciones sin enviar, la
 * sesión viva y el aparato) siguen donde estaban y con su respuesta de hoy: nunca se traducen a este rechazo. La excepción es el
 * candado con la huella de la PROPIA titular (Codex código r1 #8): ella no releva a nadie, y su PIN viejo da este rechazo.
 * 🔴 El PIN nunca va a un log. La plantilla del dedo no se toca aquí: sólo se mira que exista su fila vigente.
 */
import type { Response } from 'express'
import prisma from '@/utils/prismaClient'
import { BadRequestError, ValidationError } from '@/errors/AppError'

/** Es el texto de `TEXTOS_DE_HUELLA.HUELLA_PIN_VIEJO` (`plantillaDactilar.service.ts`; una prueba vigila que no se desvíen). Se repite
 *  aquí porque importar ese servicio desde las rutas del PIN cierra un círculo de módulos (checkPermission → override → este). */
const TEXTO_PIN_VIEJO = 'No pude usar tu huella: escribe tu PIN'

/** Quién es y qué alta de su huella usó la caja; los dos juntos o ninguno. */
export interface ParaLaHuella {
  paraStaffVenueId: string
  huellaRevision: string
}

/**
 * El único rechazo por huella. `pinAcerto` = el PIN era el CORRECTO de esa persona (lo que falló fue su huella): el limitador
 * devuelve el intento. Con un PIN ajeno o inventado es `false` y el intento gasta, como un PIN equivocado de hoy.
 */
export class RechazoDeHuellaError extends ValidationError {
  constructor(readonly pinAcerto: boolean) {
    super(TEXTO_PIN_VIEJO, 'HUELLA_PIN_VIEJO')
  }
}

/**
 * La revisión de las 8 rutas, DESPUÉS de buscar el PIN con `id: paraStaffVenueId` en el `where`.
 *  · `encontrado` null (PIN inexistente o de otra persona: la búsqueda ya filtró por su id) ⇒ rechazo, el intento gasta;
 *  · encontrado, pero su huella no está vigente o es de otra revisión ⇒ el MISMO rechazo, con `pinAcerto`.
 */
export async function revisarPinDeLaHuella(p: {
  venueId: string
  paraStaffVenueId: string
  huellaRevision: string
  encontrado: { staffVenueId: string } | null
}): Promise<void> {
  if (!p.encontrado || p.encontrado.staffVenueId !== p.paraStaffVenueId) throw new RechazoDeHuellaError(false)
  // Un índice único (`staffVenueId`): una sola lectura, acotada. Vigente = sin `quitadaAt`.
  const fila = await prisma.plantillaDactilar.findUnique({
    where: { staffVenueId: p.paraStaffVenueId },
    select: { venueId: true, revision: true, quitadaAt: true },
  })
  if (!fila || fila.venueId !== p.venueId || fila.quitadaAt !== null || fila.revision !== p.huellaRevision) {
    throw new RechazoDeHuellaError(true)
  }
}

/** El controlador, al atrapar el error de su servicio: si el PIN era el correcto, avisa al limitador que devuelva el intento. */
export function marcarSiElPinAcerto(res: Response, error: unknown): void {
  if (error instanceof RechazoDeHuellaError && error.pinAcerto) {
    res.locals ??= {}
    res.locals.pinAcerto = true
  }
}

/** La misma forma que `.cuid()` de Zod, para el checador (que no gana esquema): lo que acepta Zod en las otras tres rutas. */
const CUID = /^c[^\s-]{8,}$/i
export const esCuid = (v: unknown): v is string => typeof v === 'string' && CUID.test(v)

/**
 * El checador no gana Zod: su controlador lee el cuerpo a mano, con la misma regla que el esquema de las otras tres rutas. Cada
 * campo es un cuid, `null` o ausente (otro tipo ⇒ 400). Sin `paraStaffVenueId` no hay huella (idéntico a hoy, aunque venga una
 * `huellaRevision` válida); con ella, la revisión es obligatoria. No toca la foto ni lo demás del cuerpo.
 */
export function huellaDelCuerpo(body: unknown): ParaLaHuella | null {
  const { paraStaffVenueId, huellaRevision } = (body ?? {}) as { paraStaffVenueId?: unknown; huellaRevision?: unknown }
  const hay = (v: unknown) => v !== undefined && v !== null
  if ((hay(paraStaffVenueId) && !esCuid(paraStaffVenueId)) || (hay(huellaRevision) && !esCuid(huellaRevision))) {
    throw new BadRequestError('Los datos de la huella no son válidos. Escribe tu PIN.')
  }
  if (!hay(paraStaffVenueId)) return null
  if (!hay(huellaRevision)) throw new BadRequestError('Falta la revisión de la huella. Escribe tu PIN.')
  return { paraStaffVenueId: paraStaffVenueId as string, huellaRevision: huellaRevision as string }
}
