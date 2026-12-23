import { NextFunction, Request, Response } from 'express'
import { checkPermission } from './checkPermission.middleware'

/**
 * Permisos 4d-3 (hz:a3cf9914:D28): el cierre de caja (y su consulta por llave) se abre por el permiso de la sesión O por la
 * autorización de un gerente. Con `autorizacionDelCierre` en el cuerpo, o el encabezado `X-Autorizacion-Del-Cierre`, no se mira el permiso
 * aquí: el servicio EXIGE esa autorización (llave de esa caja y ese cierre, token y cajera) y la sesión tiene que ser del negocio. Sin
 * ella, el permiso de siempre. Cada ruta mira SÓLO su fuente (Codex código r1 #1): el cierre, el cuerpo; la consulta, el encabezado.
 * Con el encabezado en el POST, un cuerpo viejo sin operación se cerraba sin revisar permiso.
 */
export const permisoOAutorizacionDelCierre = (permiso: string, fuente: 'cuerpo' | 'encabezado') => {
  const porPermiso = checkPermission(permiso)
  const middleware = (req: Request, res: Response, next: NextFunction) => {
    const conAutorizacion =
      fuente === 'cuerpo' ? req.body?.autorizacionDelCierre != null : typeof req.headers?.['x-autorizacion-del-cierre'] === 'string'
    if (conAutorizacion) return next()
    return porPermiso(req, res, next)
  }
  // Las guardias de rutas leen el permiso de aquí, igual que en `checkPermission`.
  ;(middleware as any).requiredPermission = permiso
  return middleware
}
