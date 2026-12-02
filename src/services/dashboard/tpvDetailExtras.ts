/**
 * Aparatos claros, Paso 1 (8-nov-2026): lo que la ficha del aparato del DASHBOARD agrega para decir, arriba, su papel
 * («Emite vales de Panadería» o «Cobra») y su menú. Campos nuevos y opcionales: un dashboard viejo los ignora.
 * Son letreros: si su lectura falla, la ficha se ve como siempre.
 */

import type { TerminalType } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { DEVICE_MENUS_CODE, MAX_MENUS_POR_APARATO, POS_TERMINAL_TYPES } from '../devices/deviceMenus.service'
import { appliesDeviceMenus } from '../devices/deviceMenusAppVersion'
import { SCREEN_LOCK_UPDATED_ACTION } from '../devices/screenLock.service'
import { SCREEN_LOCK_TERMINAL_TYPES } from '../device-capabilities.service'

export interface ExtrasDeLaFicha {
  /** Los vales por área están prendidos en el negocio (plan + interruptor): sólo así «Emitir vales» cambia lo que hace la PC. */
  areaTicketsEnabled?: boolean
  /** Sólo en los POS. `menus` vacío = «Todos los menús» (también sin el plan: la PC ignora la elección). */
  deviceMenus?: { menus: Array<{ id: string; name: string }>; needsAppUpdate: boolean }
  /** Bloqueo de pantalla (sólo POS de ANDROID y WINDOWS): el último cambio de la bitácora, para la pestaña «Seguridad». */
  screenLock?: { lastChange: { at: Date; by: string | null; source: string | null } | null }
}

export async function extrasDeLaFicha(
  venueId: string,
  terminal: { id: string; type: TerminalType; version: string | null },
): Promise<ExtrasDeLaFicha> {
  try {
    const esPos = POS_TERMINAL_TYPES.includes(terminal.type)
    const [ajustes, filas] = await Promise.all([
      prisma.venueAreaTicketSettings.findUnique({ where: { venueId }, select: { enabled: true } }),
      esPos
        ? prisma.terminalMenu.findMany({
            where: { terminalId: terminal.id, menu: { venueId, active: true, appliesToDevices: true } },
            select: { menu: { select: { id: true, name: true } } },
            orderBy: [{ menu: { name: 'asc' } }, { menuId: 'asc' }],
            take: MAX_MENUS_POR_APARATO,
          })
        : Promise.resolve(null),
    ])
    const areaTicketsEnabled = Boolean(ajustes?.enabled) && (await venueHasFeatureAccess(venueId, 'AREA_TICKETS'))
    if (!filas) return { areaTicketsEnabled }
    // Un letrero más: si su lectura falla, la ficha sale sin él (no sin los demás).
    const screenLock = SCREEN_LOCK_TERMINAL_TYPES.includes(terminal.type)
      ? await ultimoCambioDelCandado(venueId, terminal.id).catch(() => undefined)
      : undefined
    const conPlan = filas.length > 0 && (await venueHasFeatureAccess(venueId, DEVICE_MENUS_CODE))
    const menus = conPlan ? filas.map(f => f.menu) : []
    return {
      areaTicketsEnabled,
      deviceMenus: { menus, needsAppUpdate: menus.length > 0 && !appliesDeviceMenus(terminal.type, terminal.version) },
      ...(screenLock ? { screenLock } : {}),
    }
  } catch (error) {
    logger.warn('[Ficha del aparato] no se pudieron leer papel y menú; se muestra sin ellos', { venueId, terminalId: terminal.id, error })
    return {}
  }
}

/** El renglón más nuevo de la bitácora del candado de ESTE aparato (índice `[entity, entityId]`, uno solo). */
async function ultimoCambioDelCandado(venueId: string, terminalId: string): Promise<NonNullable<ExtrasDeLaFicha['screenLock']>> {
  const fila = await prisma.activityLog.findFirst({
    where: { entity: 'Terminal', entityId: terminalId, venueId, action: SCREEN_LOCK_UPDATED_ACTION },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { createdAt: true, data: true, staff: { select: { firstName: true, lastName: true } } },
  })
  if (!fila) return { lastChange: null }
  const datos = (fila.data ?? {}) as { source?: unknown }
  const nombre = fila.staff ? `${fila.staff.firstName ?? ''} ${fila.staff.lastName ?? ''}`.trim() || null : null
  return { lastChange: { at: fila.createdAt, by: nombre, source: typeof datos.source === 'string' ? datos.source : null } }
}
