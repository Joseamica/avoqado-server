/**
 * TPV Remote Command Dashboard Controller
 *
 * Handles HTTP requests for the Enterprise TPV Remote Command System.
 * Thin controller pattern: extracts request data, calls services, returns responses.
 *
 * Endpoints:
 * - POST   /venues/:venueId/tpv-commands                    - Send single command
 * - POST   /venues/:venueId/tpv-commands/bulk               - Send bulk command
 * - GET    /venues/:venueId/tpv-commands                    - List commands
 * - GET    /venues/:venueId/tpv-commands/:commandId         - Get command status
 * - POST   /venues/:venueId/tpv-commands/:commandId/cancel  - Cancel command
 * - POST   /venues/:venueId/tpv-commands/:commandId/retry   - Retry command
 * - GET    /venues/:venueId/tpv-commands/history            - Get command history
 * - GET    /venues/:venueId/bulk-operations                 - List bulk operations
 * - GET    /venues/:venueId/bulk-operations/:operationId    - Get bulk operation status
 * - POST   /venues/:venueId/bulk-operations/:operationId/cancel - Cancel bulk operation
 * - GET    /venues/:venueId/scheduled-commands              - List scheduled commands
 * - POST   /venues/:venueId/scheduled-commands              - Create scheduled command
 * - GET    /venues/:venueId/scheduled-commands/:scheduleId  - Get scheduled command
 * - PATCH  /venues/:venueId/scheduled-commands/:scheduleId  - Update scheduled command
 * - DELETE /venues/:venueId/scheduled-commands/:scheduleId  - Delete scheduled command
 * - GET    /venues/:venueId/geofence-rules                  - List geofence rules
 * - POST   /venues/:venueId/geofence-rules                  - Create geofence rule
 * - GET    /venues/:venueId/geofence-rules/:ruleId          - Get geofence rule
 * - PATCH  /venues/:venueId/geofence-rules/:ruleId          - Update geofence rule
 * - DELETE /venues/:venueId/geofence-rules/:ruleId          - Delete geofence rule
 *
 * @see src/services/tpv/command-queue.service.ts
 * @see src/services/tpv/command-execution.service.ts
 */

import { NextFunction, Request, Response } from 'express'
import { tpvCommandExecutionService } from '../../services/tpv/command-execution.service'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import {
  SendCommandBody,
  BulkCommandBody,
  CreateScheduledCommandBody,
  UpdateScheduledCommandBody,
  CreateGeofenceRuleBody,
  UpdateGeofenceRuleBody,
  GetCommandsQuery,
  GetCommandHistoryQuery,
  GetBulkOperationsQuery,
  GetScheduledCommandsQuery,
  GetGeofenceRulesQuery,
  CancelCommandBody,
  RetryCommandBody,
} from '../../schemas/dashboard/tpv-command.schema'
import { GeofenceRule, Prisma, TpvCommandType } from '@prisma/client'
import { esBorradoDeFabrica, exigirPermisoDeBorradoDeFabrica } from '../../middlewares/soloElDuenoBorraDeFabrica.middleware'
import { exigirPermisoDelTipoDeComando } from '../../middlewares/permisoDelTipoDeComando.middleware'
import { logAction } from '../../services/dashboard/activity-log.service'

// ==========================================
// COMMAND OPERATIONS
// ==========================================

/**
 * Send a command to a single terminal
 * @permission tpv-command:send
 */
export async function sendCommand(
  req: Request<{ venueId: string }, {}, SendCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    // Get user's name for audit trail
    const staff = await prisma.staff.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true },
    })

    const staffName = staff ? `${staff.firstName} ${staff.lastName}`.trim() : undefined

    const result = await tpvCommandExecutionService.executeCommand({
      terminalId: req.body.terminalId,
      venueId,
      commandType: req.body.commandType as TpvCommandType,
      payload: req.body.payload,
      priority: req.body.priority as any,
      scheduledFor: req.body.scheduledFor,
      requestedBy: userId,
      requestedByName: staffName,
    })

    res.status(201).json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Send a command to multiple terminals
 * @permission tpv-command:send-bulk
 */
export async function sendBulkCommand(
  req: Request<{ venueId: string }, {}, BulkCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    // Get user's name for audit trail
    const staff = await prisma.staff.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true },
    })

    const staffName = staff ? `${staff.firstName} ${staff.lastName}`.trim() : undefined

    const result = await tpvCommandExecutionService.executeBulkCommand({
      terminalIds: req.body.terminalIds,
      venueId,
      commandType: req.body.commandType as TpvCommandType,
      payload: req.body.payload,
      requestedBy: userId,
      requestedByName: staffName,
    })

    res.status(201).json({
      success: true,
      data: result,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * List commands for a venue
 * @permission tpv-command:read
 */
export async function getCommands(
  req: Request<{ venueId: string }, {}, {}, GetCommandsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { page = 1, pageSize = 20, terminalId, commandType, status, priority, source, fromDate, toDate } = req.query

    const where: any = { venueId }

    if (terminalId) where.terminalId = terminalId
    if (commandType) where.commandType = commandType
    if (status) where.status = status
    if (priority) where.priority = priority
    if (source) where.source = source
    if (fromDate || toDate) {
      where.createdAt = {}
      if (fromDate) where.createdAt.gte = new Date(fromDate)
      if (toDate) where.createdAt.lte = new Date(toDate)
    }

    const [commands, total] = await Promise.all([
      prisma.tpvCommandQueue.findMany({
        where,
        include: {
          terminal: {
            select: { id: true, name: true, serialNumber: true, status: true },
          },
        },
        // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
        // on one page and drops another for good (Asana 1217127206664238).
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.tpvCommandQueue.count({ where }),
    ])

    const missingNameIds = Array.from(
      new Set(
        commands
          .filter(command => !command.requestedByName && command.requestedBy && command.requestedBy !== 'system')
          .map(command => command.requestedBy),
      ),
    )

    const staffById = missingNameIds.length
      ? await prisma.staff.findMany({
          where: { id: { in: missingNameIds } },
          select: { id: true, firstName: true, lastName: true, email: true },
        })
      : []

    const staffMap = new Map(
      staffById.map(staff => [staff.id, { name: `${staff.firstName} ${staff.lastName}`.trim(), email: staff.email }]),
    )

    const enrichedCommands = commands.map(command => {
      if (command.requestedByName || !command.requestedBy || command.requestedBy === 'system') {
        return command
      }
      const staff = staffMap.get(command.requestedBy)
      if (!staff) return command
      return {
        ...command,
        requestedByName: staff.name,
        requestedByEmail: staff.email,
      }
    })

    res.status(200).json({
      data: enrichedCommands,
      meta: {
        total,
        page,
        pageSize,
        pageCount: Math.ceil(total / pageSize),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get command status by ID
 * @permission tpv-command:read
 */
export async function getCommandStatus(
  req: Request<{ venueId: string; commandId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, commandId } = req.params

    const command = await tpvCommandExecutionService.getCommandStatus(commandId)

    if (!command || command.venueId !== venueId) {
      throw new NotFoundError(`Command ${commandId} not found`)
    }

    res.status(200).json({
      success: true,
      data: command,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Cancel a pending/queued command
 * @permission tpv-command:cancel
 */
export async function cancelCommand(
  req: Request<{ venueId: string; commandId: string }, {}, CancelCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, commandId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    // Verify command belongs to venue
    const command = await prisma.tpvCommandQueue.findUnique({
      where: { id: commandId },
    })

    if (!command || command.venueId !== venueId) {
      throw new NotFoundError(`Command ${commandId} not found`)
    }

    await tpvCommandExecutionService.cancelCommand(commandId, userId, req.body.reason)
    // hz:cf054374:D3: cancelar, reintentar y editar o borrar un programado o una geovalla también quedan en la bitácora.
    void logAction({
      staffId: userId,
      venueId,
      action: 'TPV_COMMAND_CANCELLED',
      entity: 'Terminal',
      entityId: command.terminalId,
      data: { command: command.commandType, reason: req.body.reason },
    })

    res.status(200).json({
      success: true,
      message: `Command ${commandId} cancelled successfully`,
    })
  } catch (error) {
    next(error)
  }
}

const MENSAJE_TERMINAL_TRASLADADA =
  'La terminal ya no está en esta sucursal (o el comando cambió), así que no se reintenta. Si hace falta, mándalo de nuevo desde la sucursal donde está ahora.'

/**
 * Retry a failed command
 * @permission tpv-command:retry
 */
export async function retryCommand(
  req: Request<{ venueId: string; commandId: string }, {}, RetryCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, commandId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    // Verify command belongs to venue and is in retryable state
    const command = await prisma.tpvCommandQueue.findUnique({
      where: { id: commandId },
    })

    if (!command || command.venueId !== venueId) {
      throw new NotFoundError(`Command ${commandId} not found`)
    }

    if (!['FAILED', 'EXPIRED'].includes(command.status)) {
      throw new BadRequestError(`Command ${commandId} cannot be retried (status: ${command.status})`)
    }

    // 🔴 Re-armar un borrado de fábrica es VOLVER a mandarlo: exige el mismo permiso del dueño que mandarlo.
    if (esBorradoDeFabrica(command.commandType)) await exigirPermisoDeBorradoDeFabrica(req, venueId)
    // …y cualquier otro tipo, la casilla que pide al mandarlo (hz:30cef9bc:D2).
    await exigirPermisoDelTipoDeComando(req, venueId, command.commandType, ['tpv-commands:write'])

    // 🔴 La autorización de arriba es contra el venue DEL COMANDO; la entrega va a la terminal donde esté HOY. Si la
    // terminal se trasladó a otro negocio, reintentar mandaría el comando (un borrado de fábrica incluido) a una
    // terminal que ya no es de aquí (P1-2, Codex, 15-oct). Se revisa antes, y el re-armado lo vuelve a exigir en el
    // mismo UPDATE, para que un traslado entre la revisión y la escritura tampoco pase.
    const terminalHoy = await prisma.terminal.findUnique({ where: { id: command.terminalId }, select: { venueId: true } })
    if (terminalHoy?.venueId !== venueId) throw new ConflictError(MENSAJE_TERMINAL_TRASLADADA, 'TERMINAL_MOVED')

    // Reset command for retry — sólo si sigue fallido/vencido y su terminal sigue en este venue.
    const rearmado = await prisma.tpvCommandQueue.updateMany({
      where: { id: commandId, venueId, status: { in: ['FAILED', 'EXPIRED'] }, terminal: { venueId } },
      data: {
        status: 'PENDING',
        attempts: 0,
        maxAttempts: req.body.maxRetries || 3,
        lastAttemptAt: null,
        nextAttemptAt: null,
        executedAt: null,
        resultStatus: null,
        resultMessage: null,
      },
    })
    if (rearmado.count !== 1) throw new ConflictError(MENSAJE_TERMINAL_TRASLADADA, 'TERMINAL_MOVED')

    // Attempt to send again. La entrega vuelve a exigir que la terminal siga aquí (ronda 8): si se trasladó justo
    // después del re-armado, no emite y deja el comando retirado; el reintento lo dice en vez de responder «en cola».
    await tpvCommandExecutionService.sendCommandToTerminal(commandId)
    const updatedCommand = await prisma.tpvCommandQueue.findUnique({ where: { id: commandId } })
    if (updatedCommand?.status === 'CANCELLED') throw new ConflictError(MENSAJE_TERMINAL_TRASLADADA, 'TERMINAL_MOVED')
    void logAction({
      staffId: userId,
      venueId,
      action: 'TPV_COMMAND_RETRIED',
      entity: 'Terminal',
      entityId: command.terminalId,
      data: { command: command.commandType },
    })

    res.status(200).json({
      success: true,
      message: `Command ${commandId} queued for retry`,
      data: updatedCommand,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get command history
 * @permission tpv-command:read
 */
export async function getCommandHistory(
  req: Request<{ venueId: string }, {}, {}, GetCommandHistoryQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { page = 1, pageSize = 20, terminalId, commandType, resultStatus, fromDate, toDate } = req.query

    const where: any = { venueId }

    if (terminalId) where.terminalId = terminalId
    if (commandType) where.commandType = commandType
    if (resultStatus) where.resultStatus = resultStatus
    if (fromDate || toDate) {
      where.executedAt = {}
      if (fromDate) where.executedAt.gte = new Date(fromDate)
      if (toDate) where.executedAt.lte = new Date(toDate)
    }

    const [history, total] = await Promise.all([
      prisma.tpvCommandHistory.findMany({
        where,
        // Terminal data is denormalized in TpvCommandHistory (terminalId, terminalName, terminalSerial)
        // `id` is the TIEBREAK, and here it carries the WHOLE sort: `executedAt` is NULL on every row
        // in prod (299/299), so ordering by it alone leaves the entire table as ONE tie group for
        // Postgres to arrange as it likes per query. Measured against prod by paging this list with N
        // separate OFFSET/LIMIT queries: 6 of 299 rows came back twice and 6 never appeared at all.
        // Do NOT reduce this back to `executedAt` alone. (Asana 1217127206664238)
        orderBy: [{ executedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.tpvCommandHistory.count({ where }),
    ])

    res.status(200).json({
      data: history,
      meta: {
        total,
        page,
        pageSize,
        pageCount: Math.ceil(total / pageSize),
      },
    })
  } catch (error) {
    next(error)
  }
}

// ==========================================
// BULK OPERATIONS
// ==========================================

/**
 * List bulk operations for a venue
 * @permission tpv-command:read
 */
export async function getBulkOperations(
  req: Request<{ venueId: string }, {}, {}, GetBulkOperationsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { page = 1, pageSize = 20, status, fromDate, toDate } = req.query

    const where: any = { venueId }

    if (status) where.status = status
    if (fromDate || toDate) {
      where.createdAt = {}
      if (fromDate) where.createdAt.gte = new Date(fromDate)
      if (toDate) where.createdAt.lte = new Date(toDate)
    }

    const [operations, total] = await Promise.all([
      prisma.bulkCommandOperation.findMany({
        where,
        // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
        // on one page and drops another for good (Asana 1217127206664238).
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.bulkCommandOperation.count({ where }),
    ])

    res.status(200).json({
      data: operations,
      meta: {
        total,
        page,
        pageSize,
        pageCount: Math.ceil(total / pageSize),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get bulk operation status
 * @permission tpv-command:read
 */
export async function getBulkOperationStatus(
  req: Request<{ venueId: string; operationId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, operationId } = req.params

    const operation = await tpvCommandExecutionService.getBulkOperationStatus(operationId)

    if (!operation || operation.venueId !== venueId) {
      throw new NotFoundError(`Bulk operation ${operationId} not found`)
    }

    res.status(200).json({
      success: true,
      data: operation,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Cancel a bulk operation
 * @permission tpv-command:cancel
 */
export async function cancelBulkOperation(
  req: Request<{ venueId: string; operationId: string }, {}, CancelCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, operationId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    // Verify operation belongs to venue
    const operation = await prisma.bulkCommandOperation.findUnique({
      where: { id: operationId },
    })

    if (!operation || operation.venueId !== venueId) {
      throw new NotFoundError(`Bulk operation ${operationId} not found`)
    }

    if (!['PENDING', 'IN_PROGRESS'].includes(operation.status)) {
      throw new BadRequestError(`Cannot cancel operation in ${operation.status} status`)
    }

    // Cancel all pending commands in this operation
    await prisma.tpvCommandQueue.updateMany({
      where: {
        bulkOperationId: operationId,
        status: { in: ['PENDING', 'QUEUED', 'SENT'] },
      },
      data: {
        status: 'CANCELLED',
        resultMessage: `Cancelled by ${userId}: ${req.body.reason || 'Bulk operation cancelled'}`,
      },
    })

    // Update operation status
    await prisma.bulkCommandOperation.update({
      where: { id: operationId },
      data: {
        status: 'CANCELLED',
        completedAt: new Date(),
      },
    })
    void logAction({
      staffId: userId,
      venueId,
      action: 'TPV_BULK_OPERATION_CANCELLED',
      entity: 'BulkCommandOperation',
      entityId: operationId,
      data: { command: operation.commandType, bulk: true, reason: req.body.reason },
    })

    res.status(200).json({
      success: true,
      message: `Bulk operation ${operationId} cancelled`,
    })
  } catch (error) {
    next(error)
  }
}

// ==========================================
// SCHEDULED COMMANDS
// ==========================================

/**
 * List scheduled commands for a venue
 * @permission tpv-command:schedule:read
 */
export async function getScheduledCommands(
  req: Request<{ venueId: string }, {}, {}, GetScheduledCommandsQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { page = 1, pageSize = 20, active, recurring, fromDate, toDate } = req.query

    const where: any = { venueId }

    if (active !== undefined) where.active = active
    if (recurring !== undefined) where.recurring = recurring
    if (fromDate || toDate) {
      where.scheduledFor = {}
      if (fromDate) where.scheduledFor.gte = new Date(fromDate)
      if (toDate) where.scheduledFor.lte = new Date(toDate)
    }

    const [schedules, total] = await Promise.all([
      prisma.scheduledCommand.findMany({
        where,
        // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
        // on one page and drops another for good (Asana 1217127206664238).
        orderBy: [{ nextExecution: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.scheduledCommand.count({ where }),
    ])

    res.status(200).json({
      data: schedules,
      meta: {
        total,
        page,
        pageSize,
        pageCount: Math.ceil(total / pageSize),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:58b9ff48:D1 (Codex r1 #2): una regla (programado, geovalla) sólo apunta a terminales de SU sucursal, como el envío en lote
 * (`executeBulkCommand`). Sin terminales, la regla es para todas las de la sucursal.
 */
/** Quién hizo el cambio, para la bitácora; sin sesión queda sin persona (las rutas ya exigen sesión). */
function quienLoHizo(req: Request<any, any, any, any>): string | null {
  const authContext = (req as any).authContext
  return authContext?.userId || authContext?.staffId || null
}

async function exigirTerminalesDeLaSucursal(venueId: string, terminalIds: string[] | undefined): Promise<void> {
  const ids = [...new Set(terminalIds ?? [])]
  if (ids.length === 0) return
  const propias = await prisma.terminal.count({ where: { id: { in: ids }, venueId } })
  if (propias !== ids.length) throw new BadRequestError('Alguna terminal no existe o no es de esta sucursal')
}

/**
 * Create a scheduled command
 * @permission tpv-command:schedule:create
 */
export async function createScheduledCommand(
  req: Request<{ venueId: string }, {}, CreateScheduledCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    await exigirTerminalesDeLaSucursal(venueId, req.body.terminalIds)

    const schedule = await prisma.scheduledCommand.create({
      data: {
        venueId,
        terminalId: req.body.terminalIds?.[0] || null, // Single terminal or null for all
        commandType: req.body.commandType as TpvCommandType,
        payload: req.body.payload || {},
        nextExecution: req.body.scheduledFor,
        name: req.body.name,
        description: req.body.description,
        scheduleType: req.body.recurring ? 'DAILY' : 'ONCE',
        cronExpression: req.body.cronExpression,
        expiresAt: req.body.recurrenceEndDate,
        createdBy: userId,
        enabled: true,
      },
    })
    // hz:ca1aa9d3:D1: el alta de un programado y de una geovalla queda en la bitácora del dueño, no sólo en su tabla.
    void logAction({
      staffId: userId,
      venueId,
      action: 'TPV_SCHEDULED_COMMAND_CREATED',
      entity: 'ScheduledCommand',
      entityId: schedule.id,
      data: {
        command: req.body.commandType,
        name: req.body.name,
      },
    })

    res.status(201).json({
      success: true,
      data: schedule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get scheduled command by ID
 * @permission tpv-command:schedule:read
 */
export async function getScheduledCommand(
  req: Request<{ venueId: string; scheduleId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, scheduleId } = req.params

    const schedule = await prisma.scheduledCommand.findUnique({
      where: { id: scheduleId },
    })

    if (!schedule || schedule.venueId !== venueId) {
      throw new NotFoundError(`Scheduled command ${scheduleId} not found`)
    }

    res.status(200).json({
      success: true,
      data: schedule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Update scheduled command
 * @permission tpv-command:schedule:update
 */
export async function updateScheduledCommand(
  req: Request<{ venueId: string; scheduleId: string }, {}, UpdateScheduledCommandBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, scheduleId } = req.params

    // Verify schedule belongs to venue
    const existing = await prisma.scheduledCommand.findUnique({
      where: { id: scheduleId },
    })

    if (!existing || existing.venueId !== venueId) {
      throw new NotFoundError(`Scheduled command ${scheduleId} not found`)
    }

    const schedule = await prisma.scheduledCommand.update({
      where: { id: scheduleId },
      data: {
        ...req.body,
        updatedAt: new Date(),
      },
    })
    void logAction({
      staffId: quienLoHizo(req),
      venueId,
      action: 'TPV_SCHEDULED_COMMAND_UPDATED',
      entity: 'ScheduledCommand',
      entityId: scheduleId,
      data: { command: schedule.commandType, name: schedule.name },
    })

    res.status(200).json({
      success: true,
      data: schedule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Delete scheduled command
 * @permission tpv-command:schedule:delete
 */
export async function deleteScheduledCommand(
  req: Request<{ venueId: string; scheduleId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, scheduleId } = req.params

    // Verify schedule belongs to venue
    const existing = await prisma.scheduledCommand.findUnique({
      where: { id: scheduleId },
    })

    if (!existing || existing.venueId !== venueId) {
      throw new NotFoundError(`Scheduled command ${scheduleId} not found`)
    }

    // Lo que de verdad se borró (no la lectura de antes): si otro lo renombró entre las dos, la bitácora dice el nombre final.
    const deleted = await prisma.scheduledCommand.delete({
      where: { id: scheduleId },
    })
    void logAction({
      staffId: quienLoHizo(req),
      venueId,
      action: 'TPV_SCHEDULED_COMMAND_DELETED',
      entity: 'ScheduledCommand',
      entityId: scheduleId,
      data: { command: deleted.commandType, name: deleted.name },
    })

    res.status(200).json({
      success: true,
      message: `Scheduled command ${scheduleId} deleted`,
    })
  } catch (error) {
    next(error)
  }
}

// ==========================================
// GEOFENCE RULES
// ==========================================

/**
 * List geofence rules for a venue
 * @permission tpv-command:geofence:read
 */
export async function getGeofenceRules(
  req: Request<{ venueId: string }, {}, {}, GetGeofenceRulesQuery>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { page = 1, pageSize = 20, active } = req.query

    const where: any = { venueId }

    if (active !== undefined) where.active = active

    const [rules, total] = await Promise.all([
      prisma.geofenceRule.findMany({
        where,
        // `id` is the TIEBREAK — without it a tie group crossing a skip/take page boundary repeats a row
        // on one page and drops another for good (Asana 1217127206664238).
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.geofenceRule.count({ where }),
    ])

    res.status(200).json({
      data: rules,
      meta: {
        total,
        page,
        pageSize,
        pageCount: Math.ceil(total / pageSize),
      },
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Create a geofence rule
 * @permission tpv-command:geofence:create
 */
export async function createGeofenceRule(
  req: Request<{ venueId: string }, {}, CreateGeofenceRuleBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const authContext = (req as any).authContext
    const userId = authContext?.userId || authContext?.staffId

    if (!userId) {
      throw new BadRequestError('User authentication required')
    }

    await exigirTerminalesDeLaSucursal(venueId, req.body.terminalIds)

    const rule = await prisma.geofenceRule.create({
      data: {
        venueId,
        name: req.body.name,
        description: req.body.description,
        centerLat: req.body.latitude,
        centerLng: req.body.longitude,
        radiusMeters: req.body.radiusMeters,
        terminalId: req.body.terminalIds?.[0] || null, // Single terminal or null for all
        onEnter: req.body.triggerType === 'ENTER' ? req.body.action : undefined,
        onEnterPayload: req.body.triggerType === 'ENTER' ? req.body.payload : undefined,
        onExit: req.body.triggerType === 'EXIT' ? req.body.action : undefined,
        onExitPayload: req.body.triggerType === 'EXIT' ? req.body.payload : undefined,
        enabled: req.body.active ?? true,
        createdBy: userId,
      },
    })
    void logAction({
      staffId: userId,
      venueId,
      action: 'TPV_GEOFENCE_RULE_CREATED',
      entity: 'GeofenceRule',
      entityId: rule.id,
      data: {
        name: req.body.name,
        radiusMeters: req.body.radiusMeters,
        triggerType: req.body.triggerType,
        command: req.body.action,
      },
    })

    res.status(201).json({
      success: true,
      data: rule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Get geofence rule by ID
 * @permission tpv-command:geofence:read
 */
export async function getGeofenceRule(req: Request<{ venueId: string; ruleId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, ruleId } = req.params

    const rule = await prisma.geofenceRule.findUnique({
      where: { id: ruleId },
    })

    if (!rule || rule.venueId !== venueId) {
      throw new NotFoundError(`Geofence rule ${ruleId} not found`)
    }

    res.status(200).json({
      success: true,
      data: rule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Traduce lo que manda el dashboard a las columnas de la regla, igual que al crear (hz:1d254750:D1). Antes se esparcía
 * el cuerpo tal cual y Prisma tronaba con 500 por campos que la regla no tiene (latitude, action, active…).
 * La regla guarda UNA orden: al entrar (onEnter) o al salir (onExit). Cambiar el disparador mueve la orden al otro lado.
 */
export function cambiosDeLaGeovalla(
  existing: Pick<GeofenceRule, 'onEnter' | 'onEnterPayload' | 'onExit' | 'onExitPayload'>,
  body: UpdateGeofenceRuleBody,
): Prisma.GeofenceRuleUncheckedUpdateInput {
  const data: Prisma.GeofenceRuleUncheckedUpdateInput = {
    name: body.name,
    description: body.description,
    centerLat: body.latitude,
    centerLng: body.longitude,
    radiusMeters: body.radiusMeters,
    enabled: body.active,
  }
  if (body.terminalIds !== undefined) data.terminalId = body.terminalIds[0] ?? null

  if (body.triggerType === undefined && body.action === undefined && body.payload === undefined) return data

  const disparador = body.triggerType ?? (existing.onExit ? 'EXIT' : existing.onEnter ? 'ENTER' : undefined)
  if (!disparador) throw new BadRequestError('Indica el disparador de la geovalla (triggerType: ENTER o EXIT)')
  const accion = body.action ?? existing.onEnter ?? existing.onExit
  if (!accion) throw new BadRequestError('Indica la acción de la geovalla (action)')
  const payloadAnterior = existing.onEnter ? existing.onEnterPayload : existing.onExitPayload
  const payload = body.payload === undefined ? payloadAnterior : body.payload
  const json = payload == null ? Prisma.DbNull : (payload as Prisma.InputJsonValue)

  data.onEnter = disparador === 'ENTER' ? accion : null
  data.onEnterPayload = disparador === 'ENTER' ? json : Prisma.DbNull
  data.onExit = disparador === 'EXIT' ? accion : null
  data.onExitPayload = disparador === 'EXIT' ? json : Prisma.DbNull
  return data
}

/**
 * Update geofence rule
 * @permission tpv-command:geofence:update
 */
export async function updateGeofenceRule(
  req: Request<{ venueId: string; ruleId: string }, {}, UpdateGeofenceRuleBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, ruleId } = req.params

    // Verify rule belongs to venue
    const existing = await prisma.geofenceRule.findUnique({
      where: { id: ruleId },
    })

    if (!existing || existing.venueId !== venueId) {
      throw new NotFoundError(`Geofence rule ${ruleId} not found`)
    }

    await exigirTerminalesDeLaSucursal(venueId, req.body.terminalIds)

    const rule = await prisma.geofenceRule.update({
      where: { id: ruleId },
      data: cambiosDeLaGeovalla(existing, req.body),
    })
    void logAction({
      staffId: quienLoHizo(req),
      venueId,
      action: 'TPV_GEOFENCE_RULE_UPDATED',
      entity: 'GeofenceRule',
      entityId: ruleId,
      data: { name: rule.name },
    })

    res.status(200).json({
      success: true,
      data: rule,
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Delete geofence rule
 * @permission tpv-command:geofence:delete
 */
export async function deleteGeofenceRule(
  req: Request<{ venueId: string; ruleId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId, ruleId } = req.params

    // Verify rule belongs to venue
    const existing = await prisma.geofenceRule.findUnique({
      where: { id: ruleId },
    })

    if (!existing || existing.venueId !== venueId) {
      throw new NotFoundError(`Geofence rule ${ruleId} not found`)
    }

    const deleted = await prisma.geofenceRule.delete({
      where: { id: ruleId },
    })
    void logAction({
      staffId: quienLoHizo(req),
      venueId,
      action: 'TPV_GEOFENCE_RULE_DELETED',
      entity: 'GeofenceRule',
      entityId: ruleId,
      data: { name: deleted.name },
    })

    res.status(200).json({
      success: true,
      message: `Geofence rule ${ruleId} deleted`,
    })
  } catch (error) {
    next(error)
  }
}

// ==========================================
// TERMINAL HANDLER (for ACK/result from TPV)
// ==========================================

/**
 * Handle command acknowledgment from terminal
 * Called by TPV terminal when it receives a command
 */
export async function handleCommandAck(
  req: Request<{ commandId: string }, {}, { terminalId: string; receivedAt: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { commandId } = req.params
    const { terminalId, receivedAt } = req.body

    await tpvCommandExecutionService.handleCommandAck(commandId, terminalId, new Date(receivedAt))

    res.status(200).json({
      success: true,
      message: 'ACK processed',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Handle command execution start from terminal
 * Called by TPV terminal when it starts executing a command
 */
export async function handleCommandStarted(
  req: Request<{ commandId: string }, {}, { terminalId: string; startedAt: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { commandId } = req.params
    const { terminalId, startedAt } = req.body

    await tpvCommandExecutionService.handleCommandStarted(commandId, terminalId, new Date(startedAt))

    res.status(200).json({
      success: true,
      message: 'Execution start recorded',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Handle command result from terminal
 * Called by TPV terminal when command execution completes
 */
export async function handleCommandResult(
  req: Request<
    { commandId: string },
    {},
    {
      terminalId: string
      success: boolean
      resultData?: Record<string, any>
      errorMessage?: string
      completedAt: string
    }
  >,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { commandId } = req.params
    const { terminalId, success, resultData, errorMessage } = req.body

    // Convert success boolean to result status
    const resultStatus = success ? 'SUCCESS' : 'ERROR'
    await tpvCommandExecutionService.handleCommandResult(commandId, terminalId, resultStatus as any, errorMessage, resultData)

    res.status(200).json({
      success: true,
      message: 'Result processed',
    })
  } catch (error) {
    next(error)
  }
}
