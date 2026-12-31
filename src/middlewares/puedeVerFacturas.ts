import type { Request } from 'express'
import logger from '@/config/logger'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { venueHasFeatureAccess, venueIsExemptFromPlanGating } from '@/services/access/basePlan.service'
import { esSuperadminReal } from '@/services/access/rolVigente'

/**
 * ¿Quien pide puede ver el estado fiscal de las ventas? Los mismos dos candados que `GET /cfdi`: `cfdi:view` y la función CFDI.
 * Falla CERRADO (sin el dato), que aquí es el lado seguro: la lista sale igual que siempre.
 */
export async function puedeVerFacturas(req: Request, venueId: string): Promise<boolean> {
  try {
    if (!(await tienePermisoEnVenue(req, 'cfdi:view'))) return false
    // El mismo criterio que `checkFeatureAccess('CFDI')`: superadmin real (sin impersonar), exento, o con la función (Codex código r2 #2).
    const authContext = (req as any).authContext
    if (authContext?.userId && !authContext.isImpersonating && (await esSuperadminReal(authContext.userId))) return true
    return (await venueIsExemptFromPlanGating(venueId)) || (await venueHasFeatureAccess(venueId, 'CFDI'))
  } catch (error) {
    logger.warn('[orders] no se pudo resolver el acceso a facturación; las ventas salen sin su factura', { error })
    return false
  }
}
