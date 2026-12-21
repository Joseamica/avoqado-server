import { StaffRole } from '@prisma/client'

import { listaDeMigracion } from '@/lib/migracionListaExacta'
import { filaConcedeElCatalogoDeSucursal, type FilaDeRol } from '@/lib/permisosDelRol'

/**
 * Fase 3c de «Permisos como Square» (hz:e255fb63:D3): la base ya no acepta filas heredadas (CHECK `exactSince IS NOT NULL`).
 * Lo que una prueba sembraba como fila heredada («la fábrica + `permissions` − `deniedPermissions`») se siembra como la lista
 * exacta EQUIVALENTE, calculada igual que el script de la fase 3 (`listaDeMigracion`, con las casillas del catálogo de sucursal
 * fijadas a lo que hoy contesta su ruta). Las columnas viejas se conservan tal cual, como quedaron las filas de producción.
 */
export function listaExacta(role: StaffRole, permissions: string[], deniedPermissions: string[] = []) {
  const fila: FilaDeRol = { permissions, deniedPermissions, exactPermissions: [], exactSince: null }
  const exactPermissions = listaDeMigracion(role, fila, {
    read: filaConcedeElCatalogoDeSucursal(role, fila, 'catalog-venue:read'),
    requestOverride: filaConcedeElCatalogoDeSucursal(role, fila, 'catalog-venue:request-override'),
  })
  return { permissions, deniedPermissions, exactPermissions, exactSince: new Date() }
}
