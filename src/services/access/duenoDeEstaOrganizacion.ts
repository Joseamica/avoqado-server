/**
 * La regla de `requireOrgOwner`, en un solo lugar: un superadmin de verdad, o una fila ACTIVA de
 * `StaffOrganization` con rol OWNER de ESTA organización, de una persona activa.
 *
 * A propósito más estrecha que `esDuenoDeLaOrganizacion` (que también acepta ser OWNER de una
 * sucursal): la usan las operaciones de organización que mueven dinero o destruyen (migrar una
 * terminal, cambiarle el comercio, borrarla de fábrica). Y a propósito independiente del rol que la
 * persona tenga en una sucursal: un dueño de la org que además es ADMIN en una tienda sigue siendo
 * el dueño.
 *
 * Vive en su propio módulo (y no en `rolVigente`) porque varias pruebas simulan `rolVigente` entero:
 * así esas pruebas siguen ejercitando esta regla real con su `esSuperadminDeLaSesion` simulado.
 */
import prisma from '../../utils/prismaClient'
import { esSuperadminDeLaSesion } from './rolVigente'
import { ForbiddenError } from '../../errors/AppError'
import { esSucursalReal } from '../../utils/sucursalDelToken'

export async function esDuenoDeEstaOrganizacionOSuperadmin(
  sesion: { userId?: string; role?: string } | undefined | null,
  organizationId: string,
): Promise<boolean> {
  if (await esSuperadminDeLaSesion(sesion)) return true
  if (!sesion?.userId || !organizationId) return false
  return tieneFilaDeDueno(sesion.userId, organizationId)
}

/**
 * El DUEÑO de ESTA organización, en su propia sesión de negocio, aunque no tenga ficha en la sucursal (hz:34572469:D1):
 * sin esto la dueña sin ficha recibía 403 en «Activar cobros», en el KYC y en las pantallas de organización, mientras
 * `checkPermission` sí la dejaba entrar. Misma fila que arriba (y que el respaldo «dueño de la org» de `checkPermission`),
 * sin superadmin (cada puerta lo resuelve a su modo) y sólo desde el DASHBOARD de la propia persona (`esSesionDelPanel`).
 */
export async function esDuenoDeLaOrgEnSuSesion(sesion: SesionDelPanel | undefined | null, organizationId: string): Promise<boolean> {
  if (!sesion?.userId || !organizationId || !esSesionDelPanel(sesion)) return false
  return tieneFilaDeDueno(sesion.userId, organizationId)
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

async function tieneFilaDeDueno(staffId: string, organizationId: string): Promise<boolean> {
  const fila = await prisma.staffOrganization.findFirst({
    where: { staffId, organizationId, isActive: true, role: 'OWNER', staff: { active: true } },
    select: { id: true },
  })
  return !!fila
}
