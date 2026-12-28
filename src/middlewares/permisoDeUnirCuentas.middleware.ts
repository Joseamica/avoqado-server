import type { NextFunction, Request, Response } from 'express'
import { permisoDeUnir } from '../services/mobile/separarCuenta/unirPartes'
import { checkPermission } from './checkPermission.middleware'

/** `POST …/orders/:id/merge` del POS y de la terminal: el permiso depende del cuerpo (ver `permisoDeUnir`). */
export const permisoDeUnirCuentas = Object.assign(
  (req: Request, res: Response, next: NextFunction) => checkPermission(permisoDeUnir(req.body?.deshacerSeparacion))(req, res, next),
  { requiredPermission: 'orders:merge' as const }, // lo que leen las pruebas de rutas: el de juntar
)
