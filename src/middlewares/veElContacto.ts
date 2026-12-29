import type { Request } from 'express'
import logger from '@/config/logger'
import { contactoSePuedeOcultar, PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import { tienePermisoEnVenue } from './permissionFlag.middleware'

/**
 * ¿Quien pide ve el teléfono y el correo de los clientes? (hz:e255fb63:D1). Mientras nada se oculta contesta que sí sin leer nada. Falla
 * CERRADO. El controlador se lo pasa a su servicio como dato.
 */
export async function veElContacto(req: Request<any, any, any, any>): Promise<boolean> {
  if (!contactoSePuedeOcultar()) return true
  return tienePermisoEnVenue(req as Request, PERMISO_VER_CONTACTO).catch(error => {
    logger.error('No se pudo leer si ve el contacto del cliente: se trata como que no', { error })
    return false
  })
}
