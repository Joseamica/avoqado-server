import type { NextFunction, Request, Response } from 'express'
import { contactoSePuedeOcultar, PERMISO_VER_CONTACTO, taparContacto } from '@/lib/contactoDelCliente'
import logger from '@/config/logger'
import { tienePermisoEnVenue } from './permissionFlag.middleware'

/**
 * Aquí se sigue viendo el contacto con el permiso de cada pantalla (promesa aprobada por el founder, 29-dic): hay que poder llamarle a
 * quien reservó o pidió. Cada app le puso su nombre a los pedidos en línea: `online-ordering` en el panel, `online-orders` en la caja y
 * la terminal.
 */
const HAY_QUE_PODER_LLAMAR = /\/(reservations|class-sessions|waitlist|online-ordering|online-orders)(\/|$)/
/** Rutas que devuelven clientes sin una llave que lo diga. */
const DE_CLIENTES = /\/customers(\/|$)/

/**
 * «Ver teléfono y correo del cliente» (hz:e255fb63:D1): la ÚNICA salida donde se tapa el contacto para quien no tiene la casilla. Va
 * antes de los routers del personal, así que una ruta nueva queda cubierta sin acordarse de ella. Falla CERRADO: si el permiso no se
 * puede leer, se tapa.
 *
 * Primero se tapa y luego se pregunta: sin contacto en la respuesta, `taparContacto` devuelve el mismo cuerpo y no se consulta nada.
 */
export function ocultarContacto(req: Request, res: Response, next: NextFunction): void {
  if (!contactoSePuedeOcultar()) return next()
  const ruta = req.originalUrl.split('?')[0]
  if (HAY_QUE_PODER_LLAMAR.test(ruta)) return next()

  const json = res.json.bind(res)
  res.json = (cuerpo: unknown) => {
    const tapado = taparContacto(cuerpo, { raizEsCliente: DE_CLIENTES.test(ruta) })
    if (tapado === cuerpo) return json(cuerpo)
    void tienePermisoEnVenue(req, PERMISO_VER_CONTACTO)
      .catch(error => {
        logger.error('No se pudo leer si ve el contacto del cliente: se tapa', { error })
        return false
      })
      .then(loVe => {
        if (!res.headersSent) json(loVe ? cuerpo : tapado)
      })
      .catch(next)
    return res
  }
  next()
}
