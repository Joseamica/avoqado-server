/**
 * «Entrar al panel (computadora)» (hz:e255fb63:D1; founder, 29-dic: como Square). Diseño: `docs/audit/2026-12-29-acceso-al-panel/` del
 * workspace. Quien no la tiene sigue cobrando igual en la caja y la terminal; sólo no entra desde la computadora.
 */
import { StaffRole } from '@prisma/client'
import type { PermissionSet } from '@prisma/client'
import { efectivosDeFila, type FilaDeRol } from './permisosDelRol'
import { permissionListGrants } from './permissions'
import { PERMISO_ENTRAR_AL_PANEL } from './permisosSinPrender'

/**
 * Apagada: todos siguen entrando hasta el día en que se prende junto con «Ver teléfono y correo del cliente».
 * Fuera de producción se prende con `PANEL_SE_PUEDE_QUITAR=1`.
 */
export const panelSePuedeQuitar = (): boolean => process.env.NODE_ENV !== 'production' && process.env.PANEL_SE_PUEDE_QUITAR === '1'

// Entran por su puesto aunque su lista no la traiga: nadie deja un negocio sin quien lo abra (founder, 29-dic: promesa del panel).
const ENTRAN_POR_SU_PUESTO: readonly StaffRole[] = [StaffRole.SUPERADMIN, StaffRole.OWNER, StaffRole.ADMIN]
export const entraPorSuPuesto = (role: StaffRole): boolean => ENTRAN_POR_SU_PUESTO.includes(role)
/** De fábrica, cuando el negocio no ha guardado nada para el puesto. */
const ENTRAN_DE_FABRICA: readonly StaffRole[] = [StaffRole.MANAGER, StaffRole.HOST, StaffRole.VIEWER]

/** ¿Este puesto, con lo que el negocio le guardó, entra al panel? Pura: la usan el freno, el estado de sesión, los avisos en vivo y el MCP. */
export function entraAlPanel(p: {
  role: StaffRole
  permissionSet?: Pick<PermissionSet, 'permissions'> | null
  fila: FilaDeRol | null | undefined
}): boolean {
  if (entraPorSuPuesto(p.role)) return true
  if (p.permissionSet) return permissionListGrants(p.permissionSet.permissions, PERMISO_ENTRAR_AL_PANEL)
  if (!p.fila) return ENTRAN_DE_FABRICA.includes(p.role)
  return permissionListGrants(efectivosDeFila(p.role, p.fila), PERMISO_ENTRAR_AL_PANEL)
}
