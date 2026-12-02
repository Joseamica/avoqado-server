/**
 * Bloqueo de pantalla con PIN del POS (ANDROID y WINDOWS). Diseño: docs/audit/2026-11-30-kiosco-lo-que-falto/bloqueo-final.md del
 * workspace. Ésta es la ÚNICA escritora de `Terminal.screenLockEnabled` / `screenLockMinutes`; la usan sus tres puertas: la ruta de
 * ajustes del TPV del DASHBOARD, el PATCH de ajustes del propio POS y la herramienta MCP `set_device_screen_lock`.
 *
 * Quién: sólo dueño, administrador o superadmin, con el resolutor de rol de hoy (`getUserAccess`), releído DENTRO de la
 * transacción y para la sucursal del aparato. El permiso de cada puerta (`tpv-settings:update`) se sigue revisando antes; esto es
 * la regla nueva, y sólo aplica cuando la petición trae campos del candado.
 */
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../errors/AppError'
import { getUserAccess, hasPermission } from '../access/access.service'
import { normalizeLegacyActivityActor } from '../../lib/activityAuditActor'
import { lockTerminalRow } from '../shared/terminalScopedWrites'
import { SCREEN_LOCK_TERMINAL_TYPES } from '../device-capabilities.service'

export const SCREEN_LOCK_MINUTES = [1, 2, 5, 10] as const
export const SCREEN_LOCK_ROLES: readonly StaffRole[] = [StaffRole.OWNER, StaffRole.ADMIN, StaffRole.SUPERADMIN]
export const SCREEN_LOCK_ADMIN_ONLY_MESSAGE = 'Sólo un administrador o propietario puede cambiar el bloqueo de pantalla'
export const SCREEN_LOCK_UPDATED_ACTION = 'TERMINAL_SCREEN_LOCK_UPDATED'

export type ScreenLockSource = 'DASHBOARD' | 'POS' | 'MCP'
export interface ScreenLockChange {
  enabled?: boolean
  minutes?: number
}
/** `type` y no `interface`: va dentro del JSON de la bitácora, y una interfaz no cabe en el tipo JSON de Prisma. */
export type ScreenLockState = {
  screenLockEnabled: boolean
  screenLockMinutes: number
}
export interface ScreenLockActor {
  staffId: string
  /** La sucursal en la que se pide el cambio: el aparato tiene que seguir siendo de ella. */
  venueId: string
  /** El POS que lo pidió (PATCH desde el aparato), para la bitácora. */
  deviceUid?: string
  /** Procedencia extra para la bitácora (la app del MCP). Va antes de `source`: no puede pisarlo. */
  extra?: Record<string, unknown>
}

/** Los campos del candado que trae un cuerpo de ajustes (DASHBOARD o POS), o `null` si no trae ninguno. */
export function screenLockChangeFrom(body: { screenLockEnabled?: unknown; screenLockMinutes?: unknown }): ScreenLockChange | null {
  const cambio: ScreenLockChange = {}
  if (body.screenLockEnabled !== undefined) cambio.enabled = body.screenLockEnabled as boolean
  if (body.screenLockMinutes !== undefined) cambio.minutes = body.screenLockMinutes as number
  return Object.keys(cambio).length ? cambio : null
}

/** ¿Puede este rol cambiar el candado? La misma regla que aplica `setScreenLock` (las vistas previas la usan para avisar antes). */
export const canChangeScreenLock = (role: StaffRole | string | undefined | null): boolean =>
  !!role && (SCREEN_LOCK_ROLES as readonly string[]).includes(role)

/** El permiso de las tres puertas; la escritura común lo vuelve a revisar con su propia lectura. */
export const SCREEN_LOCK_PERMISSION = 'tpv-settings:update'

export async function setScreenLock(
  terminalId: string,
  cambio: ScreenLockChange,
  actor: ScreenLockActor,
  source: ScreenLockSource,
): Promise<ScreenLockState & { changed: boolean; antes: ScreenLockState }> {
  if (cambio.enabled === undefined && cambio.minutes === undefined) {
    throw new ValidationError('No se envió ningún cambio del bloqueo de pantalla.', 'NO_SETTINGS_PROVIDED')
  }
  if (cambio.minutes !== undefined && !(SCREEN_LOCK_MINUTES as readonly number[]).includes(cambio.minutes)) {
    throw new ValidationError('El bloqueo de pantalla sólo puede ser de 1, 2, 5 o 10 minutos.', 'SCREEN_LOCK_MINUTES_INVALID')
  }

  const resultado = await prisma.$transaction(async tx => {
    // El candado de la fila: lo que se lee como «antes» es lo que se pisa, y una mudanza de sucursal espera o ya se ve.
    const fila = await lockTerminalRow(tx, terminalId)
    if (!fila) throw new NotFoundError('Este aparato no existe.', 'TERMINAL_NOT_FOUND')
    if (fila.venueId !== actor.venueId) {
      throw new ConflictError('Este aparato ya no es de esta sucursal. Recarga la página.', 'TERMINAL_MOVED')
    }

    // 🔴 El acceso se relee AQUÍ, dentro de la transacción y para la sucursal del aparato: un permiso visto en la puerta no
    // cuenta. Con la MISMA lectura, el rol Y el permiso efectivo de la puerta (Codex bloqueo r1 #6). Sin acceso (el resolutor
    // lanza) es lo mismo que no tener permiso.
    // ponytail: sin candado sobre lo que decide el permiso (Codex bloqueo r2): un cambio de rol o de permisos que confirma en
    // los milisegundos entre esta lectura y el guardado no lo frena. Es un límite aceptado: los FOR SHARE invertían el orden de
    // candados contra el borrado de una sucursal y no protegían una fila nueva. Si llegara a importar, un candado consultivo por
    // sucursal tomado también por los escritores de roles y permisos.
    const acceso = await getUserAccess(actor.staffId, actor.venueId, undefined, undefined, tx).catch(() => null)
    if (!acceso || !canChangeScreenLock(acceso.role) || !hasPermission(acceso, SCREEN_LOCK_PERMISSION)) {
      throw new ForbiddenError(SCREEN_LOCK_ADMIN_ONLY_MESSAGE, 'SCREEN_LOCK_ADMIN_ONLY')
    }

    const aparato = await tx.terminal.findUnique({
      where: { id: terminalId },
      select: { type: true, screenLockEnabled: true, screenLockMinutes: true },
    })
    if (!aparato) throw new NotFoundError('Este aparato no existe.', 'TERMINAL_NOT_FOUND')
    if (!SCREEN_LOCK_TERMINAL_TYPES.includes(aparato.type)) {
      throw new ValidationError(
        'Este aparato no tiene bloqueo de pantalla: es para los POS de Android y de Windows.',
        'SETTING_NOT_SUPPORTED_BY_DEVICE',
      )
    }

    const antes: ScreenLockState = { screenLockEnabled: aparato.screenLockEnabled, screenLockMinutes: aparato.screenLockMinutes }
    const despues: ScreenLockState = {
      screenLockEnabled: cambio.enabled ?? antes.screenLockEnabled,
      screenLockMinutes: cambio.minutes ?? antes.screenLockMinutes,
    }
    const changed = despues.screenLockEnabled !== antes.screenLockEnabled || despues.screenLockMinutes !== antes.screenLockMinutes
    if (changed) {
      try {
        // `data` literal: la red de inventario de escritores de `Terminal` (terminalVenueWriters.test.ts) lo lee y ve que no muda
        // la terminal de negocio.
        await tx.terminal.update({
          where: { id: terminalId, venueId: actor.venueId },
          data: { screenLockEnabled: despues.screenLockEnabled, screenLockMinutes: despues.screenLockMinutes },
        })
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new ConflictError('Este aparato ya no es de esta sucursal. Recarga la página.', 'TERMINAL_MOVED')
        }
        throw error
      }
      // 🔴 La bitácora va en la MISMA transacción, antes de contestar (Codex bloqueo r2 #9): si se escribiera después, el
      // DASHBOARD podía releer la ficha y ver «Último cambio» con el anterior. Si no se puede escribir, no se guarda el cambio.
      const actorDeLaBitacora = normalizeLegacyActivityActor(actor.staffId, {
        antes,
        despues,
        ...(actor.extra ?? {}),
        source,
        ...(actor.deviceUid ? { deviceUid: actor.deviceUid } : {}),
      } as Prisma.InputJsonObject)
      await tx.activityLog.create({
        data: {
          staffId: actorDeLaBitacora.staffId,
          venueId: actor.venueId,
          action: SCREEN_LOCK_UPDATED_ACTION,
          entity: 'Terminal',
          entityId: terminalId,
          data: actorDeLaBitacora.data,
        },
      })
    }
    return { antes, despues, changed }
  })

  return { ...resultado.despues, changed: resultado.changed, antes: resultado.antes }
}
