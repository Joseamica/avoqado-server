/**
 * Bloqueo de pantalla con PIN del POS: destapar con red (`screen-unlock`) y aprender el PIN (`screen-lock/learn`).
 * Diseño: docs/audit/2026-11-30-kiosco-lo-que-falto/bloqueo-final.md del workspace.
 *
 * El POS destapa primero SIN red con su verificador local. Sólo llega aquí si ese verificador no coincide (viejo, ausente) o si
 * el PIN es de otra persona. Las respuestas:
 *  - PIN de quien tiene la sesión ⇒ UNLOCKED, sin tocar la sesión. Se decide ANTES de cualquier relevo y con UNA lectura;
 *  - PIN de otra persona y `puedeRelevo` ⇒ el «Cambiar usuario» de hoy (`switchUserByPin`) con la titular EXCLUIDA;
 *  - cualquier otro caso ⇒ 422 PIN_INCORRECTO. Nunca 401: el POS lo leería como «tu sesión murió».
 *
 * Huella en lugar del PIN (hz:45c542ef:D1): con `huella` el PIN guardado sólo vale como ESA persona y con su huella vigente.
 * Si es la titular, destapa (revisando su huella); si es otra, es el relevo de hoy con su id en la búsqueda. Un PIN ajeno o
 * inexistente da `HUELLA_PIN_VIEJO`. 🔴 Con la huella de la TITULAR, su revisión va ANTES del corte del relevo (Codex código r1
 * #8): ella sólo quiere abrir su propia sesión, y su PIN viejo da `HUELLA_PIN_VIEJO` para que la caja descarte esa copia. Con el
 * dedo de OTRA persona, el corte que va ANTES de buscar el PIN (`puedeRelevo: false`, la titular con operaciones sin enviar)
 * sigue con su respuesta de hoy, 422 PIN_INCORRECTO: nunca se traduce a `HUELLA_PIN_VIEJO` (Codex r2 #13).
 */
import prisma from '../../utils/prismaClient'
import { ValidationError } from '../../errors/AppError'
import { firmarCredencialDeRelevo } from '../../security'
import { PinIncorrectoError, switchUserByPin, validarSesionDelAparato } from './switch-user.mobile.service'
import { ParaLaHuella, revisarPinDeLaHuella } from './dactilar/pinDeLaHuella'

const pinIncorrecto = () => new ValidationError('PIN incorrecto', 'PIN_INCORRECTO')

/** La versión del PIN tal como la ve el POS: «<id de StaffVenue>:<versión>» (la misma forma que `sessionPinVersion`). */
const versionDelPin = (fila: { id: string; pinVersion: number }) => `${fila.id}:${fila.pinVersion}`

/** Lo que la caja guarda de quien acaba de probar su PIN: su versión y, si se sabe qué aparato es, con qué entrar sin internet (hz:45c542ef:D4). */
function loQueGuardaLaCaja(de: { venueId: string; staffId: string; deviceUid?: string | null }, fila: { id: string; pinVersion: number }) {
  const pinVersion = versionDelPin(fila)
  const deviceUid = de.deviceUid?.trim()
  return {
    pinVersion,
    ...(deviceUid
      ? { credencialDeRelevo: firmarCredencialDeRelevo({ staffId: de.staffId, venueId: de.venueId, deviceUid, pinVersion }) }
      : {}),
  }
}

/** La fila de quien tiene la sesión en esta sucursal (con su PIN de hoy), o null. */
function filaDeLaTitular(venueId: string, staffId: string) {
  return prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId, venueId } },
    select: { id: true, pin: true, pinVersion: true, active: true, staff: { select: { active: true } } },
  })
}

/** La fila si `pin` es el PIN de esa titular (activa, persona activa, con PIN); si no, null. */
const siEsSuPin = (fila: Awaited<ReturnType<typeof filaDeLaTitular>>, pin: string) =>
  fila && fila.active && fila.staff?.active !== false && !!fila.pin && fila.pin === pin ? fila : null

export interface ScreenUnlockParams {
  venueId: string
  pin: string
  /** El POS dice si puede entrar otra persona: su contador de «Cambiar usuario» en cero y sin cobros sin desenlace. */
  puedeRelevo: boolean
  /** Ver `SwitchUserParams.conservar`. */
  conservar?: boolean | null
  /** `sid` de la sesión abierta en el aparato. */
  sesionActualId?: string | null
  /** Quien tiene la sesión (la titular). */
  staffId: string
  /** `X-Device-Id`. */
  deviceId?: string | null
  /** Huella en lugar del PIN (hz:45c542ef:D1): quién es y qué alta de su huella usó la caja. Sin ella (o `null`): lo de hoy. */
  huella?: ParaLaHuella | null
  /** hz:4e87da3e:D2 · la app que pide (`x-device-platform`, `x-app-version`): decide si el relevo cierra a la titular ya o al
   *  primer uso de quien entra (`relevoAlPrimerUso`). Obligatorio, como en `switchUserByPin`. */
  app: { plataforma: unknown; version: unknown }
  /** Desde dónde se pide, sólo para la bitácora del relevo. */
  ipAddress?: string
}

export async function screenUnlock(p: ScreenUnlockParams) {
  // La MISMA sesión viva y el MISMO aparato que pide `switch-user` (mismos textos y códigos).
  const { aparato } = await validarSesionDelAparato(p)

  const fila = await filaDeLaTitular(p.venueId, p.staffId)
  const titular = siEsSuPin(fila, p.pin)
  // Con huella, su PIN destapa sólo si la persona de la huella ES la titular; si no (su PIN con la huella de otra, o el de otra),
  // sigue el camino del relevo, que busca el PIN como de ESA persona.
  if (titular && (!p.huella || titular.id === p.huella.paraStaffVenueId)) {
    if (p.huella) await revisarPinDeLaHuella({ venueId: p.venueId, ...p.huella, encontrado: { staffVenueId: titular.id } })
    return { result: 'UNLOCKED' as const, ...loQueGuardaLaCaja({ ...p, deviceUid: aparato }, titular) }
  }
  // La huella es de la titular y el PIN ya no es el suyo (se lo cambiaron): HUELLA_PIN_VIEJO, antes del corte del relevo y sin
  // buscar el PIN de nadie más. El intento gasta, como cualquier PIN equivocado.
  if (p.huella && fila && fila.id === p.huella.paraStaffVenueId) {
    await revisarPinDeLaHuella({ venueId: p.venueId, ...p.huella, encontrado: null })
  }
  if (!p.puedeRelevo) throw pinIncorrecto()

  try {
    const relevo = await switchUserByPin({
      venueId: p.venueId,
      pin: p.pin,
      sesionActualId: p.sesionActualId,
      staffSalienteId: p.staffId,
      deviceId: p.deviceId,
      // 🔴 Si el PIN de la titular cambió entre su lectura y esta búsqueda, sin esto se «relevaría» a sí misma.
      excluirStaffId: p.staffId,
      huella: p.huella,
      conservar: p.conservar,
      app: p.app,
      ipAddress: p.ipAddress,
    })
    return { ...relevo, result: 'SWITCHED' as const }
  } catch (error) {
    if (error instanceof PinIncorrectoError) throw pinIncorrecto()
    throw error
  }
}

/** El POS aprende el PIN de quien tiene la sesión (para su verificador local): 200 con su versión, o 422. */
export async function learnScreenLockPin(p: { venueId: string; staffId: string; pin: string; deviceId?: string | null }) {
  const titular = siEsSuPin(await filaDeLaTitular(p.venueId, p.staffId), p.pin)
  if (!titular) throw pinIncorrecto()
  return loQueGuardaLaCaja({ ...p, deviceUid: p.deviceId }, titular)
}
