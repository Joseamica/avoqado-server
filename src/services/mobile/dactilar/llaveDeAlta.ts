/**
 * Huella en lugar del PIN (hz:45c542ef:D1): la llave de alta. La sella el SERVIDOR al empezar el alta (ya con el PIN de la persona
 * y la autorización revisados) y la caja sólo la devuelve al guardar. Va cifrada con `DACTILAR_PLANTILLA_KEY` (AES-256-GCM): la caja
 * no la puede leer ni cambiar. `tipo` la distingue de una plantilla cifrada con la misma llave. Vale 3 min.
 */
import { createTokenCipher } from '@/lib/token-encryption'

export const VIGENCIA_DE_LA_LLAVE_MS = 3 * 60_000

export type LlaveDeAlta = {
  tipo: 'alta-dactilar'
  venueId: string
  terminalId: string
  /** `Terminal.dactilarActivadaAt` (ms) al empezar: si la caja se reactivó después (sacarla, retirarla, mudarla), la llave ya no vale. */
  cajaActivadaAt: number
  staffVenueId: string
  revision: string
  /** El `cambio` de la huella de la persona al empezar (0 si no tenía fila). */
  cambioAlEmpezar: number
  autorizoStaffVenueId: string
  consentimientoVersion: string
  /** sha256 del texto del permiso, ya lleno, que la persona vio en la caja y aceptó con su PIN (el que mandó la caja). */
  consentimientoSha256: string
  /** Ese texto (el de `consentimientoSha256`): la constancia lo guarda completo (revisión final #3). */
  consentimientoTexto: string
  venceAt: number
}

const cifrador = createTokenCipher('DACTILAR_PLANTILLA_KEY')

export function sellarLlave(l: LlaveDeAlta): string {
  return cifrador.encryptToBase64(JSON.stringify(l))
}

/** `null` si no descifra (alterada, basura u otra llave del servidor), es de otro tipo o ya venció. */
export function abrirLlave(texto: string, ahora: number): LlaveDeAlta | null {
  try {
    const l = JSON.parse(cifrador.decryptFromBase64(texto))
    if (l?.tipo !== 'alta-dactilar' || typeof l.venceAt !== 'number' || l.venceAt <= ahora) return null
    return l as LlaveDeAlta
  } catch {
    return null
  }
}
