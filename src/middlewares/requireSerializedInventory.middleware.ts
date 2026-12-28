import type { NextFunction, Request, Response } from 'express'
import { isSerializedInventoryOrg } from '@/controllers/dashboard/organizationStockControl.controller'
import { MODULE_CODES, moduleService } from '@/services/modules/module.service'

/**
 * Los permisos de este módulo (`sale-verifications:*`, `sim-custody:*`, `serialized-inventory:*`…) vienen de fábrica en puestos de
 * TODOS los negocios, así que el permiso solo no basta: la ruta también exige el módulo (hz:28afb55e:D2). La lista de fábrica no se
 * toca (founder, 27-dic). Qué rutas lo llevan: tests/unit/routes/moduloDeInventarioSerializado.routes.test.ts.
 */
const exigir = (prendido: (req: Request) => Promise<boolean>) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (await prendido(req)) return next()
    const message = 'Este negocio no tiene activo el módulo de inventario serializado. Pídeselo a Avoqado para habilitarlo.'
    res.status(403).json({ success: false, code: 'MODULE_DISABLED', moduleRequired: true, message })
  } catch (error) {
    next(error)
  }
}

/** Rutas `/organizations/:orgId/…`: la organización de la dirección, o cualquiera de sus sucursales. */
export const requireSerializedInventoryOrg = exigir(req => isSerializedInventoryOrg(req.params.orgId))

/** Rutas de una sucursal: la de la dirección o, en la terminal, la de la sesión. Va después de `authenticateTokenMiddleware`. */
export const requireSerializedInventoryVenue = exigir(req =>
  moduleService.isModuleEnabled(req.params.venueId ?? req.authContext!.venueId, MODULE_CODES.SERIALIZED_INVENTORY),
)
