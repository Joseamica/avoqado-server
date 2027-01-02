/**
 * La regla de `requireOrgOwner`, en un solo lugar: un superadmin de verdad, o la dueña de ESTA organización
 * (`esDuenoDeLaOrganizacion`). La usan las operaciones de organización que mueven dinero o destruyen (migrar una
 * terminal, cambiarle el comercio, borrarla de fábrica).
 *
 * Vive en su propio módulo (y no en `rolVigente`) porque varias pruebas simulan `rolVigente` entero:
 * así esas pruebas siguen ejercitando esta regla real con su `esSuperadminDeLaSesion` simulado.
 */
import { esSuperadminDeLaSesion, esSuperadminReal } from './rolVigente'
import { esDuenoDeLaOrganizacion } from '../staffOrganization.service'
import { ForbiddenError } from '../../errors/AppError'
import { esSucursalReal } from '../../utils/sucursalDelToken'

export async function esDuenoDeEstaOrganizacionOSuperadmin(
  sesion: { userId?: string; role?: string } | undefined | null,
  organizationId: string,
): Promise<boolean> {
  if (await esSuperadminDeLaSesion(sesion)) return true
  if (!sesion?.userId || !organizationId) return false
  return esDuenoDeLaOrganizacion(sesion.userId, organizationId)
}

/**
 * El DUEÑO de ESTA organización, en su propia sesión de negocio, aunque no tenga ficha en la sucursal (hz:34572469:D1):
 * sin esto la dueña sin ficha recibía 403 en «Activar cobros», en el KYC y en las pantallas de organización, mientras
 * `checkPermission` sí la dejaba entrar. Misma fila que arriba (y que el respaldo «dueño de la org» de `checkPermission`),
 * sin superadmin (cada puerta lo resuelve a su modo) y sólo desde el DASHBOARD de la propia persona (`esSesionDelPanel`).
 */
export async function esDuenoDeLaOrgEnSuSesion(sesion: SesionDelPanel | undefined | null, organizationId: string): Promise<boolean> {
  if (!sesion?.userId || !organizationId || !esSesionDelPanel(sesion)) return false
  return esDuenoDeLaOrganizacion(sesion.userId, organizationId)
}

/**
 * ¿Puede esta sesión LEER lo de TODA la organización? Pantallas del negocio, sus ajustes, su Excel de inventario, la bitácora
 * (hz:7dcf398f:D1), ventas, cierre, comercios y terminales (hz:b18b3ed3:D1).
 *
 * - «Ver como»: cuenta lo que vería la persona o el puesto simulado, nunca quién opera, y sólo si quien opera sigue
 *   siendo superadmin en la base (modo persona: esa persona es dueña; modo puesto: el puesto es OWNER en la org del token).
 * - Fuera de «Ver como», sólo desde el propio panel: una sesión de aparato abierta por PIN (TPV, POS) o la de la ayuda
 *   por WhatsApp es de UNA sucursal, aunque la cuenta tenga otro puesto en otro lado. Ahí pasan el superadmin de verdad (en la
 *   base, aunque su token diga otro puesto) y la dueña de la organización.
 */
export async function puedeLeerLoDeTodaLaOrg(
  sesion:
    | (SesionDelPanel & { orgId?: string; role?: string; realUserId?: string; impersonation?: { mode?: string } | null })
    | undefined
    | null,
  orgId: string,
): Promise<boolean> {
  if (!sesion?.userId || !orgId) return false
  if (sesion.isImpersonating) {
    if (!(await esSuperadminReal(sesion.realUserId ?? sesion.userId))) return false
    if (sesion.impersonation?.mode === 'role') return sesion.role === 'OWNER' && sesion.orgId === orgId
    return esDuenoDeLaOrganizacion(sesion.userId, orgId)
  }
  if (!esSesionDelPanel(sesion)) return false
  if (await esSuperadminReal(sesion.userId)) return true
  return esDuenoDeLaOrganizacion(sesion.userId, orgId)
}

/** Lo que el respaldo necesita de la sesión: quién es y desde dónde entró. */
export type SesionDelPanel = {
  userId?: string
  isImpersonating?: boolean
  venueId?: string
  origen?: string
  terminalSerialNumber?: string
}

/**
 * Sólo el DASHBOARD de la propia persona: ni «Ver como», ni la ayuda por WhatsApp, ni una sesión de aparato abierta por
 * PIN (POS, firmada con `origen: 'POS'`; TPV, con `terminalSerialNumber`), que es de UNA sucursal (Codex r1, D1).
 */
export function esSesionDelPanel(sesion: SesionDelPanel): boolean {
  return !sesion.isImpersonating && sesion.venueId !== 'support-personal' && !sesion.origen && !sesion.terminalSerialNumber
}

/**
 * El panel de la propia persona, ya con sucursal: `checkPermission` contra la sucursal de la liga (`:venueId`) basta, aunque sea de otra
 * organización que la de la sesión (hz:0817eb11:D4). Un PIN de gerente prestado (`X-Permission-Override`) autoriza el PERMISO en esa
 * sucursal, no a esta persona: no cuenta (Codex r1 #2 de hz:82a72277:D2).
 */
export function esPanelConSucursal(sesion: SesionDelPanel | undefined | null): boolean {
  const conPinPrestado = !!(sesion as { overrideAuthorizedBy?: string } | undefined | null)?.overrideAuthorizedBy
  return !!sesion && !conPinPrestado && esSesionDelPanel(sesion) && esSucursalReal(sesion.venueId)
}

/**
 * Datos del dueño (CLABE, documentos del KYC): sólo desde una sesión de persona, nunca desde un aparato compartido
 * (hz:9ec1f8a5:D4). Una sesión abierta por PIN (TPV: `terminalSerialNumber`; POS: `origen`) o la de la ayuda por WhatsApp
 * se rechaza aunque diga OWNER, ADMIN o SUPERADMIN: va ANTES de cualquier otra puerta. «Ver como» no se toca aquí: sus
 * escrituras ya son de sólo lectura (impersonationGuard).
 */
export function exigirSesionDePersona(sesion: SesionDelPanel | undefined | null): void {
  if (sesion?.terminalSerialNumber || sesion?.origen || sesion?.venueId === 'support-personal') {
    throw new ForbiddenError('Esto sólo se puede hacer desde el panel de Avoqado, no desde un aparato', 'PANEL_SESSION_REQUIRED')
  }
}
