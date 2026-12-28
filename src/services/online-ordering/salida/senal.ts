import type { Request } from 'express'
import { ONLINE_ORDERS_AL_LLEGAR_HEADER, ONLINE_ORDERS_SALIDA_HEADER } from '../constants'

/**
 * Shake al salir (hz:a5bfc2b4:D1): ¿esta caja sabe mostrar lo ya pagado que espera su hora? La cabecera de la fase 1 y la suya, las dos en
 * `1`. No mira la de los pagados «al llegar»: es de otra función (la tarjeta en línea) y cada una se anota y se pregunta aparte.
 */
export const pideLasSalidas = (req: Pick<Request, 'header'>): boolean =>
  req.header(ONLINE_ORDERS_AL_LLEGAR_HEADER) === '1' && req.header(ONLINE_ORDERS_SALIDA_HEADER) === '1'
