import type { Request } from 'express'
import { esDemoReiniciadoEnLaApp, RESPUESTA_DEMO_REINICIADO } from '@/services/demo/candadoDemo'

export const SIN_ACCESO_A_LA_SUCURSAL = 'Ya no tienes acceso a esta sucursal. Pide a tu gerente que te active o entra con otra cuenta.'

/**
 * hz:4c6cc82a:D19 · El 401 que cierra la sesión de la caja (ANDROID, WINDOWS, iOS) a quien le quitaron el acceso a SU sucursal, o
 * `null` si va el 403 de siempre. Con el 403, unas 30 pantallas de la caja leían «te falta un permiso» y pedían el PIN del gerente. Con
 * 401 la caja renueva, `refreshAccessToken` lo niega con el motivo y ella cierra esa sesión, no la de quien haya entrado después.
 *
 * Sólo lo llaman las puertas que ya leyeron la base e iban a negar. Dos límites a propósito:
 * - la sucursal pedida es la de su propia llave: a quien pide otra no se le saca de la suya;
 * - la llave es de la caja (`origen`, firmado): la TPV y el panel también usan rutas `/mobile/`, y a una terminal cerrarle la sesión le
 *   deja atorado el efectivo sin subir.
 */
export async function cierreDeSesionSinAcceso(req: Request, venueId: string) {
  if (await esDemoReiniciadoEnLaApp(req, venueId)) return RESPUESTA_DEMO_REINICIADO
  const llave = req.authContext
  if (llave?.origen !== 'POS' || llave.venueId !== venueId) return null
  return { error: 'Unauthorized', code: 'SESSION_CLOSED', message: SIN_ACCESO_A_LA_SUCURSAL }
}
