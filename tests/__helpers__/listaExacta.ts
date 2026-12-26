import { StaffRole } from '@prisma/client'

import { permisosDeFabrica } from '@/lib/permissions'
import { abrirComodines } from '@/lib/permisosDelRol'

/**
 * La fila de `VenueRolePermission` de un puesto al que el negocio le agregó `agregados` y le quitó `quitados`: la fábrica más unos,
 * menos los otros, tal cual (nada se suma ni revive por dependencia). Para una lista escrita entera basta `{ exactPermissions }`.
 */
export function listaExacta(role: StaffRole, agregados: string[] = [], quitados: string[] = []) {
  const lista = [...new Set([...permisosDeFabrica(role), ...agregados])]
  return { exactPermissions: quitados.length === 0 ? lista : abrirComodines(lista).filter(p => !quitados.includes(p)) }
}
