import { StaffRole } from '@prisma/client'
import logger from '@/config/logger'
import { costosSePuedenOcultar, PERMISO_VER_COSTOS } from '@/lib/costosOcultos'
import { permissionListGrants } from '@/lib/permissions'
import { getUserAccess } from '@/services/access/access.service'

export const NO_VE_COSTOS = 'Tu puesto no puede ver costos ni ganancias. Pídeselo a un gerente.'

/**
 * ¿Esa persona ve costos en ese negocio? (hz:e255fb63:D1) Para lo que no tiene la petición a la mano: el asistente del panel. Con petición,
 * `veLosCostos(req)`. Mientras nada se oculta contesta que sí sin leer nada; falla CERRADO.
 */
export async function personaVeLosCostos(staffId: string | null | undefined, venueId: string): Promise<boolean> {
  if (!costosSePuedenOcultar()) return true
  if (!staffId) return false
  try {
    const { role, corePermissions } = await getUserAccess(staffId, venueId)
    return role === StaffRole.SUPERADMIN || permissionListGrants(corePermissions, PERMISO_VER_COSTOS)
  } catch (error) {
    logger.error('No se pudo leer si ve costos: se trata como que no', { error })
    return false
  }
}
