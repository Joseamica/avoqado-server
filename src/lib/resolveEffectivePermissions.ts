import type { PermissionSet, StaffRole } from '@prisma/client'
import { efectivosDeFila, SIN_PERMISOS, type FilaDeRol } from './permisosDelRol'

/**
 * Resolves effective permissions for a staff member.
 * If a permission set is assigned, its permissions are used directly.
 * Otherwise, falls back to role-based permissions.
 */
export function getEffectivePermissions(
  staffVenue: { permissionSetId?: string | null; permissionSet?: PermissionSet | null },
  rolePermissions: string[],
): string[] {
  if (staffVenue.permissionSetId && staffVenue.permissionSet) {
    return staffVenue.permissionSet.permissions
  }
  return rolePermissions
}

/**
 * Los permisos EFECTIVOS de una persona en un local, ya resueltos.
 *
 * Es la regla completa en un solo lugar: si tiene un Conjunto de Permisos
 * asignado, manda su lista TAL CUAL (lista exacta, hz:58b9ff48:D2: sin sumarle
 * dependencias que el dueño no ve marcadas); si no, la del puesto (`efectivosDeFila`).
 * Vacío viaja como `SIN_PERMISOS`: las apps leen `[]` como «el servidor no mandó lista».
 *
 * 🔴 Existe porque la MISMA regla estaba escrita tres veces —el middleware de
 * autorización, el endpoint de la terminal y el login móvil— y la del login
 * móvil se había quedado atrás: no miraba el Conjunto ni las exclusiones. El
 * síntoma no era un error sino una asimetría silenciosa: el negocio armaba un
 * permiso a la medida, la terminal lo obedecía y el iPad seguía igual. Cada
 * copia nueva de esta regla es otra oportunidad de que un cliente vuelva a
 * quedarse atrás, así que los llamadores nuevos usan esto y no lo reimplementan.
 */
export function resolveStaffVenuePermissions(
  staffVenue: { role: StaffRole; permissionSetId?: string | null; permissionSet?: PermissionSet | null },
  /** La fila del rol leída con `SELECT_FILA_DE_ROL` (heredada o lista exacta), o nada si el venue no la tiene. */
  filaDelRol?: FilaDeRol | null,
): string[] {
  if (staffVenue.permissionSetId && staffVenue.permissionSet) {
    const lista = staffVenue.permissionSet.permissions
    // `*:*` ya lo concede todo; junto a otros comodines, la marca blanca dejaría pasar el suelto (Codex código r2 #3, hz:58b9ff48:D2).
    if (lista.includes('*:*')) return ['*:*']
    return lista.length > 0 ? [...lista] : [SIN_PERMISOS]
  }

  return efectivosDeFila(staffVenue.role, filaDelRol)
}
