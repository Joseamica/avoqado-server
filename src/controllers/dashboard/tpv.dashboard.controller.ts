import { NextFunction, Request, Response } from 'express'
import logger from '../../config/logger'
import { GetTerminalsQuery, UpdateTpvBody, CreateTpvBody, UPDATABLE_TPV_FIELDS } from '../../schemas/dashboard/tpv.schema'
import * as tpvDashboardService from '../../services/dashboard/tpv.dashboard.service'
import { HeartbeatData, tpvHealthService } from '../../services/tpv/tpv-health.service'
import { generateActivationCode as generateActivationCodeService } from '../../services/dashboard/terminal-activation.service'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { revokeSessionsForDevice } from '@/services/auth/session.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { screenLockChangeFrom, setScreenLock } from '@/services/devices/screenLock.service'
import { setCajaDelAparato } from '@/services/shared/setCajaDelAparato'

const LEGACY_CLIENT_METADATA_MAX_LENGTH = 128

function sanitizeLegacyClientMetadata(value: unknown): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value
  if (typeof raw !== 'string') return undefined
  const normalized = raw
    // eslint-disable-next-line no-control-regex -- strips control chars from client-supplied metadata on purpose
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return normalized ? normalized.slice(0, LEGACY_CLIENT_METADATA_MAX_LENGTH) : undefined
}

/**
 * Controlador para manejar la solicitud GET de terminales.
 */
export async function getTerminals(
  req: Request<{ venueId: string }, {}, {}, GetTerminalsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    // 1. Extraer el ID del venue de los parámetros de la ruta
    const { venueId } = req.params

    // 2. Parsear los query params de paginación y filtros, con valores por defecto
    const page = parseInt(req.query.page || '1', 10)
    const pageSize = parseInt(req.query.pageSize || '10', 10)
    const { status, type } = req.query

    // Helper to parse comma-separated list query param
    const parseList = (raw?: string): string[] | undefined => {
      if (!raw) return undefined
      const list = raw
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      return list.length > 0 ? list : undefined
    }

    // 3. Llamar al servicio con los datos ya procesados
    const terminalsData = await tpvDashboardService.getTerminalsData(venueId, page, pageSize, {
      // Legacy single-value filters
      status,
      type,
      // Multi-select arrays (comma-separated query params)
      statuses: parseList(req.query.statuses as string | undefined) as any,
      types: parseList(req.query.types as string | undefined) as any,
      versions: parseList(req.query.versions as string | undefined),
      formFactors: parseList(req.query.formFactors as string | undefined) as any,
      connections: parseList(req.query.connections as string | undefined) as any,
      activations: parseList(req.query.activations as string | undefined) as any,
      origins: parseList(req.query.origins as string | undefined) as any,
      search: req.query.search as string | undefined,
    })

    // 4. Enviar la respuesta exitosa al cliente
    res.status(200).json(terminalsData)
  } catch (error) {
    // 5. Si algo falla, pasar el error al manejador de errores de Express
    next(error)
  }
}

/**
 * Controlador para obtener una terminal específica por ID.
 */
export async function getTpvById(req: Request<{ venueId: string; tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, tpvId } = req.params

    const tpv = await tpvDashboardService.getTpvById(venueId, tpvId)

    res.status(200).json(tpv)
  } catch (error) {
    next(error)
  }
}

/**
 * Controlador para actualizar una terminal.
 */
export async function updateTpv(
  req: Request<{ venueId: string; tpvId: string }, {}, UpdateTpvBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, tpvId } = req.params
    const updateData = req.body

    // El servicio descarta todo lo que no esté en la lista blanca; aquí sólo se deja constancia de
    // qué llaves llegaron de más (los nombres, nunca los valores), por si alguien lo está intentando.
    const editables: readonly string[] = UPDATABLE_TPV_FIELDS
    const ignoredFields = Object.keys(updateData ?? {})
      .filter(key => !editables.includes(key))
      .sort()
    if (ignoredFields.length > 0) {
      logger.warn('Edición de terminal con campos no editables: se ignoraron', { terminalId: tpvId, venueId, ignoredFields })
    }

    const updatedTpv = await tpvDashboardService.updateTpv(venueId, tpvId, updateData, {
      staffId: req.authContext?.userId,
      role: req.authContext?.role,
    })

    if (Object.prototype.hasOwnProperty.call(updateData, 'customerDisplayInverted')) {
      const appVersion = sanitizeLegacyClientMetadata(req.headers['x-app-version'])
      const userAgent = appVersion ? undefined : sanitizeLegacyClientMetadata(req.headers['user-agent'])
      void logAction({
        action: 'LEGACY_DISPLAY_MODE_UPDATE_USED',
        entity: 'Terminal',
        entityId: tpvId,
        staffId: req.authContext?.userId ?? null,
        venueId,
        data: {
          ...(appVersion ? { appVersion } : {}),
          ...(userAgent ? { userAgent } : {}),
        },
      })
    }

    res.status(200).json(updatedTpv)
  } catch (error) {
    next(error)
  }
}

/**
 * Controlador para crear una nueva terminal.
 */
export async function createTpv(req: Request<{ venueId: string }, {}, CreateTpvBody>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const body = req.body
    const created = await tpvDashboardService.createTpv(venueId, body)
    res.status(201).json(created)
  } catch (error) {
    next(error)
  }
}

/**
 * Controlador para procesar heartbeat de TPV
 */
export async function processHeartbeat(req: Request<{}, {}, HeartbeatData>, res: Response, next: NextFunction): Promise<void> {
  try {
    const heartbeatData = req.body
    const clientIp = req.ip || req.connection.remoteAddress

    await tpvHealthService.processHeartbeat(heartbeatData, clientIp)

    res.status(200).json({
      success: true,
      message: 'Heartbeat processed successfully',
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Controlador para enviar comando a TPV
 */
export async function sendTpvCommand(
  req: Request<{ venueId?: string; terminalId: string }, {}, { command: string; payload?: any }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const target = req.tpvCommandTarget
    if (!target) throw new NotFoundError('Terminal no encontrada')
    const terminalId = target.id
    const { command, payload } = req.body
    const requestedBy = (req as any).authContext?.userId || 'system'
    const staff =
      requestedBy !== 'system'
        ? await prisma.staff.findUnique({
            where: { id: requestedBy },
            select: { firstName: true, lastName: true },
          })
        : null
    const requestedByName = staff ? `${staff.firstName} ${staff.lastName}`.trim() : undefined

    // Validate command logic
    if (command === 'EXIT_MAINTENANCE') {
      // Check if terminal is actually in maintenance mode
      const terminalHealth = await tpvHealthService.getTerminalHealth(terminalId, target.venueId)
      if (terminalHealth.status !== 'MAINTENANCE') {
        throw new BadRequestError(`Terminal ${terminalId} is not in maintenance mode (current status: ${terminalHealth.status})`)
      }
    } else if (command === 'MAINTENANCE_MODE') {
      // Check if terminal is already in maintenance mode
      const terminalHealth = await tpvHealthService.getTerminalHealth(terminalId, target.venueId)
      if (terminalHealth.status === 'MAINTENANCE') {
        throw new BadRequestError(`Terminal ${terminalId} is already in maintenance mode`)
      }
    } else if (command === 'REACTIVATE') {
      // Check if terminal is actually inactive
      const terminalHealth = await tpvHealthService.getTerminalHealth(terminalId, target.venueId)
      if (terminalHealth.status !== 'INACTIVE') {
        throw new BadRequestError(`Terminal ${terminalId} is not inactive (current status: ${terminalHealth.status})`)
      }
    }

    const queued = await tpvHealthService.sendCommand(target, {
      type: command as any,
      payload,
      requestedBy,
      requestedByName,
    })
    // hz:ca1aa9d3:D1: la orden queda en la bitácora del dueño, con el mismo asiento que la del panel de la organización
    // (`COMMAND_SENT`, orgTerminals.service.ts). Un reintento del mismo envío (`replayed`) no escribe otra fila.
    if (!queued?.replayed) {
      void logAction({
        staffId: requestedBy === 'system' ? null : requestedBy,
        venueId: target.venueId,
        action: 'COMMAND_SENT',
        entity: 'Terminal',
        entityId: terminalId,
        data: { command },
      })
    }

    // Update terminal state in database based on command type
    // This ensures the dashboard shows the correct state immediately
    if (command === 'LOCK') {
      const updated = await prisma.terminal.updateMany({
        where: { id: terminalId, venueId: target.venueId },
        data: {
          isLocked: true,
          lockedAt: new Date(),
          lockedBy: requestedBy,
          lockReason: payload?.reason || null,
        },
      })
      if (updated.count !== 1) throw new NotFoundError('Terminal no encontrada')
    } else if (command === 'UNLOCK') {
      const updated = await prisma.terminal.updateMany({
        where: { id: terminalId, venueId: target.venueId },
        data: {
          isLocked: false,
          lockedAt: null,
          lockedBy: null,
          lockReason: null,
        },
      })
      if (updated.count !== 1) throw new NotFoundError('Terminal no encontrada')
    }

    res.status(200).json({
      success: true,
      message: `Command ${command} sent to terminal ${terminalId}`,
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Controlador para obtener salud de terminales del venue
 */
export async function getVenueTerminalHealth(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params

    const healthSummary = await tpvHealthService.getVenueTerminalHealth(venueId)

    res.status(200).json(healthSummary)
  } catch (error) {
    next(error)
  }
}

/**
 * Controlador para obtener información detallada de salud de un terminal
 */
export async function getTerminalHealth(
  req: Request<{ venueId: string; tpvId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, tpvId } = req.params

    const terminalHealth = await tpvHealthService.getTerminalHealth(tpvId, venueId)

    res.status(200).json(terminalHealth)
  } catch (error) {
    next(error)
  }
}

/**
 * Generate activation code for terminal
 * Similar to Square POS device activation flow
 */
export async function generateActivationCode(
  req: Request<{ venueId: string; terminalId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, terminalId } = req.params
    const authContext = (req as any).authContext
    const staffId = authContext?.userId || authContext?.staffId

    if (!staffId) {
      throw new BadRequestError('Staff ID required to generate activation code')
    }

    const activationData = await generateActivationCodeService(terminalId, staffId, { venueId })

    res.status(200).json(activationData)
  } catch (error) {
    next(error)
  }
}

/**
 * Delete terminal (only if not activated)
 */
export async function deleteTpv(req: Request<{ venueId: string; tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, tpvId } = req.params

    await tpvDashboardService.deleteTpv(venueId, tpvId)

    res.status(200).json({
      success: true,
      message: 'Terminal eliminada exitosamente',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Deactivate terminal (clear activatedAt to allow reactivation)
 * SUPERADMIN only: Allows regenerating activation code for activated terminals
 */
export async function deactivateTpv(req: Request<{ venueId: string; tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, tpvId } = req.params

    const deactivatedTerminal = await tpvDashboardService.deactivateTpv(venueId, tpvId)

    res.status(200).json({
      success: true,
      message: 'Terminal desactivada exitosamente',
      data: deactivatedTerminal,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * La terminal que `bindTpvSettingsTarget` amarró a su venue real.
 *
 * 🔴 Si la ruta no pasó por el amarrador, NO se opera: sin él, el permiso se evaluó en el venue del
 * header y la terminal podría ser de otro negocio (IDOR cerrado el 2026-09-16). Falla cerrado.
 */
function boundTpvSettingsTarget(req: Request): NonNullable<Request['tpvSettingsTarget']> {
  const target = req.tpvSettingsTarget
  if (!target || target.id !== req.params.tpvId) {
    throw new NotFoundError('Terminal no encontrada')
  }
  return target
}

/**
 * Get TPV settings for a specific terminal
 * @permission tpv-settings:read (MANAGER+)
 */
export async function getTpvSettings(req: Request<{ tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const target = boundTpvSettingsTarget(req)

    const settings = await tpvDashboardService.getTpvSettings(target.id, { venueId: target.venueId })

    // Bloqueo de pantalla (pestaña «Seguridad» del DASHBOARD): sólo en un POS de ANDROID o WINDOWS, leído en la misma búsqueda que
    // amarró la ruta a su sucursal. Aquí y no en `getTpvSettings`: ese lector lo comparten el SUPERADMIN y el POS.
    res.status(200).json({ ...settings, ...(target.screenLock ?? {}) })
  } catch (error) {
    next(error)
  }
}

/**
 * Update TPV settings for a specific terminal
 * @permission tpv-settings:update (ADMIN+)
 */
export async function updateTpvSettings(req: Request<{ tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const target = boundTpvSettingsTarget(req)
    // Bloqueo de pantalla (30-nov): sus campos NO van al JSON de ajustes; los escribe `setScreenLock` (sólo dueño, administrador o
    // superadmin) ANTES que lo demás, para que un 403 no deje guardada la mitad. Sin ellos, todo sigue como siempre.
    const { screenLockEnabled, screenLockMinutes, ...settingsUpdate } = req.body ?? {}
    const staffId = req.authContext?.userId
    const cambioDelCandado = screenLockChangeFrom({ screenLockEnabled, screenLockMinutes })
    const candado = cambioDelCandado
      ? await setScreenLock(target.id, cambioDelCandado, { staffId: staffId as string, venueId: target.venueId }, 'DASHBOARD')
      : null

    const updatedSettings =
      !candado || Object.keys(settingsUpdate).length > 0
        ? await tpvDashboardService.updateTpvSettings(target.id, settingsUpdate, { venueId: target.venueId, staffId })
        : await tpvDashboardService.getTpvSettings(target.id, { venueId: target.venueId })

    res
      .status(200)
      .json(
        candado
          ? { ...updatedSettings, screenLockEnabled: candado.screenLockEnabled, screenLockMinutes: candado.screenLockMinutes }
          : updatedSettings,
      )
  } catch (error) {
    next(error)
  }
}

/**
 * Reset terminal settings to org defaults.
 * Clears configOverrides and recomputes config.settings.
 * @permission tpv-settings:update (ADMIN+)
 */
export async function resetTpvToDefaults(req: Request<{ tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const target = boundTpvSettingsTarget(req)

    const resetSettings = await tpvDashboardService.resetTerminalToDefaults(target.id, {
      venueId: target.venueId,
      staffId: req.authContext?.userId,
    })

    res.status(200).json(resetSettings)
  } catch (error) {
    next(error)
  }
}

/**
 * Activate a terminal by registering its hardware serial number
 * @permission tpv:update (MANAGER+)
 */
export async function activateTerminal(
  req: Request<{ venueId: string; tpvId: string }, {}, { serialNumber: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, tpvId } = req.params
    const { serialNumber } = req.body

    if (!serialNumber || serialNumber.trim().length === 0) {
      throw new BadRequestError('Serial number is required')
    }

    const activatedTpv = await tpvDashboardService.activateTerminal(venueId, tpvId, serialNumber.trim())

    res.status(200).json(activatedTpv)
  } catch (error) {
    next(error)
  }
}

/**
 * Get merchants assigned to a specific terminal
 * Used for kiosk default merchant dropdown in Dashboard
 * @permission tpv-settings:read (MANAGER+)
 */
export async function getTerminalMerchants(req: Request<{ tpvId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const target = boundTpvSettingsTarget(req)

    const merchants = await tpvDashboardService.getTerminalMerchants(target.id, false, { venueId: target.venueId })

    res.status(200).json({ data: merchants })
  } catch (error) {
    next(error)
  }
}

/**
 * Sacar un aparato: cierra las sesiones abiertas en él.
 *
 * El caso real es una tablet perdida o robada, o la que se llevó alguien que ya no trabaja ahí.
 * Cerrar por PERSONA no sirve para eso: la sacaría también de su propio teléfono.
 *
 * @permission tpv:update (MANAGER+)
 */
export async function revokeDeviceSessions(
  req: Request<{ venueId: string; deviceId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, deviceId } = req.params
    const actor = (req as any).authContext?.userId ?? null

    const closed = await revokeSessionsForDevice({ venueId, deviceId, reason: 'device_removed_from_dashboard' })

    // Sacar un aparato es exactamente lo que un dueño audita después ("¿quién echó esta tablet
    // el martes?"). Fire-and-forget, fuera de cualquier transacción, como manda la regla: que la
    // bitácora falle no puede impedir que alguien saque una tablet robada.
    void logAction({
      action: 'DEVICE_SESSIONS_REVOKED',
      entity: 'Session',
      entityId: deviceId,
      staffId: actor,
      venueId,
      data: { deviceId, closed },
    })

    res.status(200).json({ data: { deviceId, closed } })
  } catch (error) {
    next(error)
  }
}

/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11): elegir la caja de un aparato (`PUT /venues/:venueId/tpv/:tpvId/caja`). Lo usan el DASHBOARD y
 * la tablet; todo lo decide el escritor único `setCajaDelAparato`. `efectivoHoyEnLaAnterior` (centavos) es para el aviso de media
 * jornada: «Hoy ya cobró $X en efectivo en «Y». Ese dinero se queda en el corte de «Y»».
 * @permission cash-registers:manage (GERENTE+)
 */
export async function setCajaDelAparatoHandler(
  req: Request<{ venueId: string; tpvId: string }, unknown, { id: string | null; ninguna?: boolean }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, tpvId } = req.params
    const { id, ninguna } = req.body
    const r = await setCajaDelAparato({
      venueId,
      terminalId: tpvId,
      destino: ninguna ? 'NINGUNA' : id ? { id } : 'PRINCIPAL',
      actor: { staffId: req.authContext?.userId as string, source: 'DASHBOARD' },
    })
    res.status(200).json({
      caja: {
        id: r.caja.tipo === 'EXTRA' ? r.caja.id : null,
        nombre: r.cajaNombre,
        ninguna: r.caja.tipo === 'NINGUNA',
        efectiva: r.efectiva,
      },
      cambio: r.cambio,
      efectivoHoyEnLaAnterior: r.efectivoHoyEnLaAnterior,
    })
  } catch (error) {
    next(error)
  }
}
