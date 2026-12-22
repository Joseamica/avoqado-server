/**
 * Permisos 4d-2 (hz:a3cf9914:D28): las rutas de pedidos en línea de la TPV que un gerente puede autorizar con su PIN (`autorizacion` en el
 * cuerpo, atada a la llave del folio y la acción).
 * - Sin `autorizacion`: la MISMA cadena de `checkPermission` de hoy, permiso por permiso (Codex plan r1 #2: nunca un atajo que deje pasar
 *   con un solo permiso de dos).
 * - Con `autorizacion`: UNA lectura de los permisos de la sesión (r1 #3). Si le falta alguno, la autorización se revisa SIN gastarla antes
 *   de llegar al servicio (r2 #5: ningún camino que no escribe contesta con una autorización que no sirve); el servicio la gasta en su
 *   transacción. Con todos, sólo queda marcada para reconocer un reenvío ya aplicado.
 * - Con `enEncabezado` (lecturas; permisos 4e-4, hz:1c2e2347:D7): sale de `X-Autorizacion-Atada`, nunca del cuerpo, y no se gasta.
 */
import type { NextFunction, Request, RequestHandler, Response } from 'express'
import prisma from '@/utils/prismaClient'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import { permisosEnElVenue } from '@/middlewares/permissionFlag.middleware'
import {
  AutorizacionNoSirveError,
  autorizacionValeParaLeer,
  type AutorizacionAtada,
} from '@/services/mobile/permission-override.mobile.service'

const MARCA = Symbol('autorizacionAtada')

export const autorizacionDelRequest = (req: Request): AutorizacionAtada | undefined => (req as any)[MARCA]

function enOrden(cadena: RequestHandler[], req: Request, res: Response, next: NextFunction) {
  const paso = (i: number): unknown => (i === cadena.length ? next() : cadena[i](req, res, err => (err ? next(err) : paso(i + 1))))
  return paso(0)
}

/**
 * Permisos 4e-1 (hz:1c2e2347:D7): `soloAplicada` = la ruta no escribe nada que el PIN autorice (la comanda): sólo sirve un PIN que YA se
 * gastó en su llave, y nunca se gasta aquí. Sin la opción, todo igual que hoy.
 */
export interface OpcionesDeAutorizacion {
  soloAplicada?: boolean
  /**
   * Permisos 4e-4 (hz:1c2e2347:D7): una lectura presenta el PIN en `X-Autorizacion-Atada`, nunca en el cuerpo; sin la opción, nunca en el
   * encabezado. Enseña información de hoy: el PIN tiene que seguir vigente aunque ya se haya gastado en su llave. Aquí nunca se gasta.
   */
  enEncabezado?: boolean
}

/** Permisos 4e-3 (hz:1c2e2347:D7): `llave` puede leer la base (la venta de tarjetas); sólo se calcula si viene `autorizacion`. */
export function conAutorizacionAtada(
  permisos: string[],
  llave: (req: Request) => string | Promise<string>,
  opciones: OpcionesDeAutorizacion = {},
): RequestHandler {
  const deHoy = permisos.map(p => checkPermission(p))
  const middleware: RequestHandler = async (req, res, next) => {
    const recibido = opciones.enEncabezado ? req.get('x-autorizacion-atada') : req.body?.autorizacion
    const token = typeof recibido === 'string' ? recibido : undefined
    if (!token) return enOrden(deHoy, req, res, next)
    try {
      const venueId = req.params.venueId
      const userId = (req as any).authContext?.userId
      const sesion = userId
        ? await prisma.staffVenue.findUnique({
            where: { staffId_venueId: { staffId: userId, venueId } },
            select: { id: true, active: true, staff: { select: { active: true } } },
          })
        : null
      // Quitada de la sucursal o dada de baja: la cadena de hoy y su 403, aunque traiga un PIN que pidió antes (Codex plan r3 nuevo #1).
      if (!sesion?.active || !sesion.staff.active) return enOrden(deHoy, req, res, next)
      const tiene = await permisosEnElVenue(req, venueId, permisos)
      const faltan = permisos.filter(p => !tiene[p])
      const a: AutorizacionAtada = { token, llave: await llave(req), permisos, pidio: sesion.id, requerido: faltan.length > 0, faltan }
      if (a.requerido) {
        const v = await autorizacionValeParaLeer(prisma, venueId, a, undefined, { vigente: opciones.enEncabezado })
        if (!v.vale) return next(new AutorizacionNoSirveError(v.motivo, a.llave))
        if (opciones.soloAplicada && !v.aplicada) return next(new AutorizacionNoSirveError('NO_SIRVE', a.llave))
        // Permisos 4e-3 (hz:1c2e2347:D7): un PIN ya aplicado no se vuelve a gastar; aquí se sabe quién autorizó.
        if (v.autorizadoPor) a.autorizadoPor = v.autorizadoPor
      }
      ;(req as any)[MARCA] = a
      return next()
    } catch (error) {
      return next(error)
    }
  }
  // Permisos 4e-1 (hz:1c2e2347:D7): para las pruebas de rutas, como `requiredPermissions` de `checkTodosLosPermisos`.
  ;(middleware as any).requiredPermissions = [...permisos]
  return middleware
}
