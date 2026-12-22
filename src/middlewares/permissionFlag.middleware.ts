// src/middlewares/permissionFlag.middleware.ts
//
// Marca en el request si el llamante tiene un permiso, SIN bloquear la petición.
//
// Nace del conteo ciego del cajón: la respuesta no debe traer el efectivo esperado para
// quien no puede verlo, pero el endpoint sí se sirve igual (el cajero necesita el resto de
// la caja). `checkPermission` no sirve para eso: su única salida es un 403.
//
// 🔴 Reusa las MISMAS piezas que `checkPermission` —`resolveRequestVenueId`,
// `resolveUserRoleForVenue`, `evaluatePermissionList`, `hasPermission`— y en el mismo orden,
// para no crear una segunda definición de "quién puede qué", que es como nacen los permisos
// que contestan distinto según por dónde entres. `permissionEquivalence.test.ts` compara las
// dos implementaciones sobre una matriz de casos y falla si divergen.
//
// Diferencia deliberada con `checkPermission`: NO honra el override por PIN de gerente. Ese
// PIN autoriza UNA acción puntual; revelar el esperado no es una acción, es un dato que se
// quedaría visible el resto del turno.

import { NextFunction, Request, Response } from 'express'
import logger from '../config/logger'
import { evaluatePermissionList } from '../lib/permissions'
import { SELECT_FILA_DE_ROL, filaConcede } from '../lib/permisosDelRol'
import prisma from '../utils/prismaClient'
import { resolveRequestVenueId, resolveUserRoleForVenue } from './checkPermission.middleware'
import { esSuperadminReal } from '@/services/access/rolVigente'
import { ForbiddenError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'

/** El permiso que gobierna ver el efectivo esperado del cajón (MANAGER+). */
export const PERMISO_VER_ESPERADO = 'cash-drawer:view-expected'

/**
 * ¿El llamante tiene `permiso` en el venue de este request?
 *
 * 🔴 Falla CERRADO: ante cualquier problema (sin contexto, sin venue, error de base)
 * devuelve `false`. Aquí eso significa ocultar el dato, que es el lado seguro — al revés
 * que en un gate de acceso, donde fallar cerrado deja a alguien sin trabajar.
 */
export async function tienePermisoEnVenue(req: Request, permiso: string): Promise<boolean> {
  const authContext = (req as any).authContext
  if (!authContext?.userId) return false

  const venueId = resolveRequestVenueId(req, authContext)
  if (!venueId) return false

  return tienePermisoEnElVenue(req, venueId, permiso)
}

/**
 * Lo mismo que `tienePermisoEnVenue`, pero en un venue que el llamador YA resolvió y que no
 * tiene por qué ser el de la URL: el de la terminal sobre la que se actúa, por ejemplo, cuando
 * la ruta es de organización (`/organizations/:orgId/terminals/:terminalId/...`). Misma regla,
 * mismas piezas, mismo orden; también falla CERRADO.
 */
export async function tienePermisoEnElVenue(req: Request, venueId: string, permiso: string): Promise<boolean> {
  return (await permisosEnElVenue(req, venueId, [permiso]))[permiso] === true
}

/**
 * Varios permisos con UNA sola lectura del puesto (hz:a3cf9914:D31, Codex r2 #1): quien pide «los dos» no puede pasar con un
 * permiso leído antes de que el dueño cambiara el puesto y el otro leído después. Misma regla y mismo orden que
 * `tienePermisoEnElVenue` (que la usa); falla CERRADO.
 */
export async function permisosEnElVenue(req: Request, venueId: string, permisos: readonly string[]): Promise<Record<string, boolean>> {
  const todos = (valor: boolean) => Object.fromEntries(permisos.map(p => [p, valor]))
  const authContext = (req as any).authContext
  if (!authContext?.userId || !venueId) return todos(false)

  // SUPERADMIN lo ve todo, salvo mientras impersona: ahí manda el rol efectivo, igual
  // que en `checkPermission`.
  // Superadmin de verdad: fila activa de una persona activa (Codex H6, 24-sep).
  if (!authContext.isImpersonating && (await esSuperadminReal(authContext.userId))) return todos(true)

  const { role: userRole, permissionSet } = await resolveUserRoleForVenue({
    userId: authContext.userId,
    targetVenueId: venueId,
    tokenVenueId: authContext.venueId,
    tokenRole: authContext.role,
    req,
  })
  if (!userRole) return todos(false)

  // Un conjunto de permisos asignado se evalúa tal cual, sin mezclar con los defaults.
  if (permissionSet) return Object.fromEntries(permisos.map(p => [p, evaluatePermissionList(permissionSet.permissions, p)]))

  const fila = await prisma.venueRolePermission.findUnique({
    where: { venueId_role: { venueId, role: userRole } },
    select: SELECT_FILA_DE_ROL,
  })
  return Object.fromEntries(permisos.map(p => [p, filaConcede(userRole, fila, p)]))
}

/**
 * Exige TODOS los permisos, leídos juntos (`permisosEnElVenue`), y si falta alguno contesta el 403 en español de `mensaje`
 * (hz:a3cf9914:D31: el portal de Stripe pide «Gestionar Suscripciones» y «Gestionar Métodos de Pago»). No honra el PIN de gerente:
 * con dos `checkPermission` encadenados, cada uno podía gastar el PIN de una persona distinta (Codex r2 #1). Deja su rechazo en la
 * bitácora, como `checkPermission`.
 *
 * `tambien` (hz:433063d4:D18): otros permisos que la operación preguntará DESPUÉS y que no se exigen aquí. Se leen en la misma lectura y
 * todo queda en `req.permisosLeidos`, para que el controlador no vuelva a leer el puesto y toda la operación decida con una sola foto.
 */
export const checkTodosLosPermisos = (permisos: readonly string[], mensaje: string, tambien: readonly string[] = []) => {
  const middleware = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    let rechazo: unknown
    try {
      const venueId = resolveRequestVenueId(req, (req as any).authContext ?? {})
      const tiene = venueId ? await permisosEnElVenue(req, venueId, [...permisos, ...tambien]) : {}
      ;(req as any).permisosLeidos = tiene
      const faltan = permisos.filter(p => !tiene[p])
      if (faltan.length > 0) {
        rechazo = new ForbiddenError(mensaje, 'PERMISSION_DENIED')
        void logAction({
          staffId: (req as any).authContext?.userId ?? null,
          venueId: venueId ?? null,
          action: 'PERMISSION_DENIED',
          entity: 'permission',
          entityId: faltan.join(','),
          data: { permission: faltan.join(','), method: req.method, path: req.originalUrl?.split('?')[0] },
        })
      }
    } catch (error) {
      rechazo = error ?? new Error('No se pudo revisar el permiso')
    }
    return rechazo ? next(rechazo) : next()
  }
  // Para las pruebas de auditoría de rutas, como `checkPermission.requiredPermission`.
  ;(middleware as any).requiredPermissions = [...permisos]
  return middleware
}

/**
 * Middleware que deja la respuesta de `tienePermisoEnVenue` en `req[bandera]` y sigue.
 * Nunca corta la petición: sólo informa al controlador de qué puede incluir.
 */
export const marcarPermiso = (permiso: string, bandera: string) => {
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      ;(req as any)[bandera] = await tienePermisoEnVenue(req, permiso)
    } catch (error) {
      // Un fallo de base no puede tumbar una lectura: se oculta el dato y se sigue.
      ;(req as any)[bandera] = false
      logger.warn('marcarPermiso: no se pudo resolver el permiso, se oculta el dato', {
        permiso,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    next()
  }
}
