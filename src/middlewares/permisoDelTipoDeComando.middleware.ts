// src/middlewares/permisoDelTipoDeComando.middleware.ts
//
// 🔴 Cada casilla de comandos limita en el SERVIDOR (hz:30cef9bc:D2, 18-dic-2026).
//
// Las rutas que encolan un comando sólo pedían `tpv:command`: quitarle «Bloquear» o «Reiniciar» a un puesto no cambiaba nada,
// y un gerente podía mandar «Apagar» (ADMIN para arriba de fábrica), instalar una versión, activar a distancia, reactivar
// (que la desbloquea) o cambiar el comercio. Regla «Endpoints with sub-actions» de `.claude/rules/permissions-policy.md`.
//
// Un nombre por acción (regla 1 de la misma política) y lo que decidió «Permisos como Square» (auditoría Astra, 2-dic,
// renglones 63–67: «Bloquear» ya no arrastra el mando general; `tests/unit/lib/dependenciasDelEditor.test.ts`): cada tipo
// con casilla pide SU casilla, que basta sola; «Enviar comandos remotos» (`tpv:command`) es la de los comandos sin casilla.

import { NextFunction, Request, RequestHandler, Response } from 'express'
import { ForbiddenError } from '../errors/AppError'
import { logAction } from '../services/dashboard/activity-log.service'
import { esSuperadminReal } from '../services/access/rolVigente'
import { checkPermission } from './checkPermission.middleware'
import { permisosEnElVenue } from './permissionFlag.middleware'
import { ipDelCliente } from '@/utils/clientIp'

const MANDO_GENERAL = 'tpv:command'

/** Tipo → casilla que pide, con el nombre que ve el dueño en Roles y permisos. `null` = la de «Enviar comandos remotos». */
const REGLA_POR_TIPO: Record<string, { casilla: string; nombre: string } | null> = {
  LOCK: { casilla: 'tpv:command:lock', nombre: 'Bloquear' },
  UNLOCK: { casilla: 'tpv:command:lock', nombre: 'Bloquear' },
  MAINTENANCE_MODE: { casilla: 'tpv:command:maintenance', nombre: 'Modo Mantenimiento' },
  EXIT_MAINTENANCE: { casilla: 'tpv:command:maintenance', nombre: 'Modo Mantenimiento' },
  RESTART: { casilla: 'tpv:command:restart', nombre: 'Reiniciar' },
  SHUTDOWN: { casilla: 'tpv:command:shutdown', nombre: 'Apagar' },
  UPDATE_CONFIG: { casilla: 'tpv:command:config', nombre: 'Configurar Remotamente' },
  CLEAR_CACHE: null,
  SYNC_DATA: null,
  REFRESH_MENU: null,
  EXPORT_LOGS: null,
  REQUEST_UPDATE: null,
  FORCE_UPDATE: null,
  FACTORY_RESET: null, // además, el permiso del dueño: `soloElDuenoBorraDeFabrica`
}
// Todo lo demás (INSTALL_VERSION, REMOTE_ACTIVATE, REACTIVATE, UPDATE_MERCHANT, FETCH_ANGELPAY_MERCHANTS, SCHEDULE,
// GEOFENCE_TRIGGER, TIME_RULE y cualquier tipo nuevo) sólo lo manda Avoqado: falla cerrado hasta que tenga su casilla.

export const CODIGO_FALTA_LA_CASILLA = 'TPV_COMMAND_PERMISSION_REQUIRED'
export const CODIGO_SOLO_AVOQADO = 'TPV_COMMAND_SUPERADMIN_ONLY'

function normalizar(tipo: unknown): string {
  return String(tipo ?? '')
    .trim()
    .toUpperCase()
}

function denegar(req: Request, venueId: string, tipo: string, requerido: string, mensaje: string, codigo: string): never {
  const authContext = (req as any).authContext
  // Igual que `checkPermission`: la bitácora nunca cambia la respuesta, y la ruta va sin query string (A3).
  try {
    void logAction({
      staffId: authContext?.userId ?? null,
      venueId,
      action: 'PERMISSION_DENIED',
      entity: 'permission',
      entityId: requerido,
      data: { permission: requerido, command: tipo.slice(0, 40), method: req.method, path: req.originalUrl?.split('?')[0] },
      ipAddress: ipDelCliente(req),
      userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
    })
  } catch {
    // ponytail: sin log propio; `checkPermission` hace igual y el 403 sale de todas formas
  }
  throw new ForbiddenError(mensaje, codigo)
}

/** Superadmin de verdad y no mientras impersona: mismo criterio que `permisosEnElVenue`. */
async function exigirSuperadmin(req: Request, venueId: string, tipo: string): Promise<void> {
  const authContext = (req as any).authContext
  if (authContext?.userId && !authContext.isImpersonating && (await esSuperadminReal(authContext.userId))) return
  denegar(req, venueId, tipo, 'superadmin', 'Este comando sólo lo puede mandar el equipo de Avoqado.', CODIGO_SOLO_AVOQADO)
}

const puertas = new Map<string, RequestHandler>()
function puerta(permiso: string): RequestHandler {
  if (!puertas.has(permiso)) puertas.set(permiso, checkPermission(permiso) as RequestHandler)
  return puertas.get(permiso)!
}

/**
 * Rutas del comando SUELTO (las que usa el panel): en lugar de `checkPermission('tpv:command')`, el `checkPermission` del permiso
 * que pide el tipo. Va después de `bindTpvCommandTarget` (el venue es el de la terminal).
 */
export const checkPermisoDelComando =
  (leerTipo: (req: Request) => unknown) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const tipo = normalizar(leerTipo(req))
    // Sin tipo, el mando general como siempre: el controlador contesta su 400.
    if (!tipo) return void puerta(MANDO_GENERAL)(req, res, next)
    const regla = REGLA_POR_TIPO[tipo]
    if (regla !== undefined) return void puerta(regla?.casilla ?? MANDO_GENERAL)(req, res, next)
    const venueId = req.tpvCommandTarget?.venueId ?? req.params?.venueId ?? ''
    exigirSuperadmin(req, venueId, tipo).then(() => next(), next)
  }

/**
 * Para las rutas que ya tienen su propio permiso (`/tpv-commands`, reintentar, lote): exige ADEMÁS la casilla del tipo (o
 * superadmin si el tipo no tiene). Lanza 403 en español y deja la denegación en la bitácora.
 *
 * `laRutaPide`: los permisos que la ruta ya revisó. Se vuelven a pedir JUNTO con la casilla, en una sola lectura del puesto
 * (Codex r4): si el dueño cambia el puesto entre la lectura de la ruta y ésta, no se pasa con el permiso del puesto viejo y la
 * casilla del nuevo. Sin casilla (`null`) no hay segunda lectura: decide la de la ruta.
 */
export async function exigirPermisoDelTipoDeComando(
  req: Request,
  venueId: string,
  tipoCrudo: unknown,
  laRutaPide: readonly string[] = [],
): Promise<void> {
  const tipo = normalizar(tipoCrudo)
  const regla = REGLA_POR_TIPO[tipo]
  if (regla === null) return
  if (regla === undefined) return exigirSuperadmin(req, venueId, tipo)
  const tiene = await permisosEnElVenue(req, venueId, [regla.casilla, ...laRutaPide])
  const faltaDeLaRuta = laRutaPide.find(p => !tiene[p])
  if (tiene[regla.casilla] && !faltaDeLaRuta) return
  if (faltaDeLaRuta && tiene[regla.casilla]) {
    denegar(
      req,
      venueId,
      tipo,
      faltaDeLaRuta,
      'No tienes permiso para enviar comandos a las terminales. Pídeselo al dueño o administrador del negocio (Ajustes › Roles y permisos).',
      CODIGO_FALTA_LA_CASILLA,
    )
  }
  denegar(
    req,
    venueId,
    tipo,
    regla.casilla,
    `No tienes permiso para «${regla.nombre}» terminales. Pídeselo al dueño o administrador del negocio (Ajustes › Roles y permisos).`,
    CODIGO_FALTA_LA_CASILLA,
  )
}

/** El mismo candado como middleware. `leerTipos` devuelve el o los tipos del cuerpo; los vacíos se saltan. */
export const exigirPermisoDelTipoDeComandoMw =
  (leerTipos: (req: Request) => unknown[], laRutaPide: readonly string[] = []) =>
  async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const venueId = req.tpvCommandTarget?.venueId ?? req.params?.venueId ?? ''
      for (const tipo of leerTipos(req)) {
        if (tipo === undefined || tipo === null || tipo === '') continue
        await exigirPermisoDelTipoDeComando(req, venueId, tipo, laRutaPide)
      }
      next()
    } catch (error) {
      next(error)
    }
  }
