/**
 * Cambiar de usuario por PIN — «como un logout/login, pero con PIN» (founder, 2026-08-29).
 *
 * Responde con la MISMA forma que el login para que la app reuse su camino de guardado y refresque
 * la UI entera con los permisos de quien entra.
 */
import { NextFunction, Request, Response } from 'express'

import logger from '../../config/logger'

const aparatoDe = (req: Request) => (typeof req.headers['x-device-id'] === 'string' ? req.headers['x-device-id'] : null)

/** hz:4e87da3e:D2 · la app que pide el relevo, tal como llega: el servicio decide con `relevoAlPrimerUso`. */
const appDe = (req: Request) => ({ plataforma: req.headers['x-device-platform'], version: req.headers['x-app-version'] })
import { personasVigentes, switchUserByPin } from '../../services/mobile/switch-user.mobile.service'
import { huellaDelCuerpo, marcarSiElPinAcerto } from '../../services/mobile/dactilar/pinDeLaHuella'
import {
  learnScreenLockPin as learnScreenLockPinService,
  screenUnlock as screenUnlockService,
} from '../../services/mobile/screenUnlock.mobile.service'
import { ipDelCliente } from '../../utils/clientIp'

/**
 * @route POST /api/v1/mobile/venues/:venueId/auth/switch-user
 */
export const switchUser = async (req: Request, res: Response, next: NextFunction) => {
  const { venueId } = req.params
  const { pin, credencial, conservar } = req.body as { pin?: string | null; credencial?: string | null; conservar?: boolean | null }
  const ctx = (req as any).authContext

  try {
    // 🔴 El `sid` de la sesión ACTUAL es lo que hace segura esta operación: sin él el servicio
    // rechaza, porque un PIN nunca puede abrir una tablet donde nadie inició sesión. Viaja en el
    // authContext desde que se expuso en `security.ts`; un token legacy no lo trae y cae al
    // mismo rechazo genérico, que es el comportamiento correcto: esa app debe re-loguearse.
    const resultado = await switchUserByPin({
      venueId,
      pin,
      credencial,
      conservar,
      sesionActualId: ctx?.sid ?? null,
      staffSalienteId: ctx?.userId ?? null,
      deviceId: aparatoDe(req),
      // Huella en lugar del PIN (hz:45c542ef:D1): null = lo de siempre. El esquema ya validó la forma.
      huella: huellaDelCuerpo(req.body),
      app: appDe(req),
      ipAddress: ipDelCliente(req),
    })

    logger.info('Cambio de usuario por PIN', { venueId, entra: resultado.user.id, sale: ctx?.userId ?? null })

    // Sin envolver en `{ data: ... }`: la respuesta ES la del login, para que el cliente reuse su
    // mismo camino de guardado. Ver el docstring del servicio.
    res.status(200).json(resultado)
  } catch (error) {
    // Un rechazo de huella con el PIN correcto no gasta intento: el limitador lo devuelve.
    marcarSiElPinAcerto(res, error)
    next(error)
  }
}

/**
 * Bloqueo de pantalla: destapar con red. `UNLOCKED` (la titular, sin tocar la sesión), `SWITCHED` (otra persona: la forma de
 * `switch-user` + `result` + `pinVersion`) o 422 PIN_INCORRECTO.
 * @route POST /api/v1/mobile/venues/:venueId/auth/screen-unlock
 */
export const screenUnlock = async (req: Request, res: Response, next: NextFunction) => {
  const ctx = (req as any).authContext
  const { pin, puedeRelevo, conservar } = req.body as { pin: string; puedeRelevo: boolean; conservar?: boolean | null }
  try {
    const resultado = await screenUnlockService({
      venueId: req.params.venueId,
      pin,
      puedeRelevo,
      conservar,
      sesionActualId: ctx?.sid ?? null,
      staffId: ctx?.userId,
      deviceId: aparatoDe(req),
      huella: huellaDelCuerpo(req.body),
      app: appDe(req),
      ipAddress: ipDelCliente(req),
    })
    res.status(200).json(resultado)
  } catch (error) {
    marcarSiElPinAcerto(res, error)
    next(error)
  }
}

/**
 * Bloqueo de pantalla: el POS aprende el PIN de quien tiene la sesión. 200 `{ pinVersion }` o 422.
 * @route POST /api/v1/mobile/venues/:venueId/auth/screen-lock/learn
 */
export const learnScreenLockPin = async (req: Request, res: Response, next: NextFunction) => {
  const ctx = (req as any).authContext
  try {
    const de = { venueId: req.params.venueId, staffId: ctx?.userId, pin: req.body.pin, deviceId: aparatoDe(req) }
    res.status(200).json(await learnScreenLockPinService(de))
  } catch (error) {
    next(error)
  }
}

/**
 * hz:45c542ef:D4 · ¿Quiénes de los que esta caja recuerda siguen pudiendo entrar sin internet?
 * @route POST /api/v1/mobile/venues/:venueId/auth/relevo/vigentes
 */
export const relevoVigentes = async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json({ personas: await personasVigentes(req.params.venueId, req.body.personas) })
  } catch (error) {
    next(error)
  }
}
