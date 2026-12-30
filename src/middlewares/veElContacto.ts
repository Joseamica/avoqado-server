import type { NextFunction, Request, Response } from 'express'
import logger from '@/config/logger'
import { PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import { appQueNoSabeOcultar } from '@/services/customers/appsSinContactoOculto'
import { tienePermisoEnVenue } from './permissionFlag.middleware'

const preguntas = new WeakMap<object, Map<string, Promise<boolean>>>()

/**
 * ¿Quien pide ve el teléfono y el correo de los clientes? (hz:e255fb63:D1). Una caja o terminal de una versión que todavía no sabe de
 * contactos ocultos recibe lo de siempre: se trabaría cobrando. Falla CERRADO. El controlador se lo pasa a su servicio como dato.
 */
export async function veElContacto(req: Request<any, any, any, any>): Promise<boolean> {
  if (!req.authContext?.esDelPanel && appQueNoSabeOcultar(req.headers)) return true
  // Lo preguntan la validación, el servicio y la salida de la misma petición: una sola lectura por negocio.
  const venueId = String(req.params?.venueId ?? '')
  const yaPreguntado = preguntas.get(req) ?? new Map<string, Promise<boolean>>()
  preguntas.set(req, yaPreguntado)
  let respuesta = yaPreguntado.get(venueId)
  if (!respuesta) {
    respuesta = tienePermisoEnVenue(req as Request, PERMISO_VER_CONTACTO).catch(error => {
      logger.error('No se pudo leer si ve el contacto del cliente: se trata como que no', { error })
      return false
    })
    yaPreguntado.set(venueId, respuesta)
  }
  return respuesta
}

/**
 * Antes de validar «Editar cliente» (hz:e255fb63:D1): las pantallas que no saben de contactos ocultos lo mandan vacío o `null` porque no
 * lo recibieron. No es una orden de borrarlo, y el esquema rechazaría la edición entera.
 */
export async function descartarContactoVacio(req: Request, _res: Response, next: NextFunction): Promise<void> {
  if (!(await veElContacto(req)) && req.body && typeof req.body === 'object') {
    for (const campo of ['phone', 'email']) {
      const v = req.body[campo]
      if (v === null || (typeof v === 'string' && v.trim() === '')) delete req.body[campo]
    }
  }
  next()
}
