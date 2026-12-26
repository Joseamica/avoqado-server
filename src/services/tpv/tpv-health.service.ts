// services/tpv/tpv-health.service.ts

import { Prisma, TerminalStatus, TerminalType, TpvCommandType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../../errors/AppError'
import { looksLikeAndroidIdFallback, sameTerminalSerial } from '../../utils/terminalSerial'
import { broadcastSuperadminTerminalUpdate, broadcastTpvStatusUpdate, broadcastTpvCommandStatusChanged } from '../../communication/sockets'
// import { tpvCommandExecutionService } from './command-execution.service'
import { tpvCommandQueueService } from './command-queue.service'
import { SI_NO_ESTA_RETIRADA, serieBloqueada } from '../shared/terminalScopedWrites'
import type { BoundTpvCommandTarget } from '../../middlewares/bindTpvCommandTarget.middleware'

/**
 * Map of command types to terminal status changes
 * Used to update terminal status after successful command execution
 */
const COMMAND_STATUS_UPDATES: Partial<Record<TpvCommandType, TerminalStatus>> = {
  MAINTENANCE_MODE: TerminalStatus.MAINTENANCE,
  EXIT_MAINTENANCE: TerminalStatus.ACTIVE,
  SHUTDOWN: TerminalStatus.INACTIVE,
  REACTIVATE: TerminalStatus.ACTIVE,
  REMOTE_ACTIVATE: TerminalStatus.ACTIVE, // Remote activation sets terminal to ACTIVE
}

// Un intento de autorización local reportado por el batching de telemetría del TPV
// (Task 7). Sin datos de tarjeta ni montos — solo resultado/duración/riel/hora.
export interface HeartbeatAuthAttempt {
  code: string
  durationMs: number
  rail: string
  timestamp?: string
}

export interface HeartbeatData {
  terminalId: string
  timestamp: string
  status: 'ACTIVE' | 'MAINTENANCE'
  version?: string
  systemInfo?: {
    platform?: string
    memory?: any
    uptime?: number
    [key: string]: any
  }
  // Additive/opcional (Task 7): lote de telemetría de autorización local piggybacked
  // en el heartbeat periódico. Terminales viejas nunca lo envían — persistido dentro
  // de Terminal.systemInfo (mismo campo Json que ya recibe "platform/memory/uptime, etc.").
  authAttempts?: HeartbeatAuthAttempt[]
}

export interface TpvCommand {
  type: 'SHUTDOWN' | 'RESTART' | 'MAINTENANCE_MODE' | 'EXIT_MAINTENANCE' | 'UPDATE_STATUS' | 'REACTIVATE'
  payload?: any
  requestedBy: string
  requestedByName?: string
  idempotencyKey?: string
}

/**
 * Service to handle TPV health monitoring and remote commandss
 */
export class TpvHealthService {
  /**
   * Process heartbeat from a TPV terminal
   *
   * **Concurrency Safety (Square/Toast Pattern):**
   * - ✅ Idempotent: Multiple simultaneous heartbeats are safe
   * - ✅ Atomic: Database update is atomic (no partial updates)
   * - ✅ No race conditions: Uses Prisma's atomic update operation
   *
   * **Race Condition Prevention:**
   * - Terminal lookup is read-only (no locks needed)
   * - Status calculation is deterministic (same inputs → same output)
   * - Database update is atomic (PostgreSQL handles concurrency)
   * - Multiple heartbeats arriving simultaneously will be serialized by DB
   *
   * **Edge Cases Handled:**
   * - Terminal not found → 404 error (safe to retry)
   * - Device clock drift → Contact time always uses the server clock
   * - Concurrent updates → Last write wins (acceptable for heartbeats)
   */
  async processHeartbeat(heartbeatData: HeartbeatData, clientIp?: string): Promise<void> {
    const { terminalId, status, version, systemInfo, authAttempts } = heartbeatData
    try {
      // Try to find terminal by multiple identifiers for compatibility
      // ✅ CASE-INSENSITIVE MATCHING: Android may send lowercase, DB stores uppercase
      //
      // 1. Try internal database ID first (exact match)
      let terminal = await prisma.terminal.findUnique({
        where: { id: terminalId },
      })

      // 2. If not found by internal ID, try serialNumber (hardware serial)
      // Android removes "AVQD-" prefix, so try both with and without prefix
      // ✅ CASE-INSENSITIVE: Use mode: 'insensitive'
      if (!terminal) {
        terminal = await prisma.terminal.findFirst({
          where: {
            serialNumber: {
              equals: terminalId,
              mode: 'insensitive', // Case-insensitive matching
            },
          },
        })
      }

      // 2b. If still not found, try WITH AVQD- prefix (case-insensitive)
      if (!terminal && !terminalId.toUpperCase().startsWith('AVQD-')) {
        terminal = await prisma.terminal.findFirst({
          where: {
            serialNumber: {
              equals: `AVQD-${terminalId}`,
              mode: 'insensitive', // Case-insensitive matching
            },
          },
        })
      }

      // 3. If not found by serial, try Menta terminal ID (case-insensitive)
      // 🚫 NOTE: Menta integration is disabled, but keeping this for backwards compatibility
      // with existing terminals that have mentaTerminalId stored in database
      if (!terminal) {
        terminal = await prisma.terminal.findFirst({
          where: {
            mentaTerminalId: {
              equals: terminalId,
              mode: 'insensitive', // Case-insensitive matching
            },
          },
        })
      }

      // hz:7d798c6d:D7: la borraron estando retirada: recibe lo mismo que una RETIRED (la TPV borra sus datos al leer «retired»), no el 404
      // que la dejaría trabajar diez latidos más.
      if (!terminal && (await serieBloqueada(terminalId))) {
        logger.error(`Heartbeat rejected from deleted RETIRED terminal ${terminalId} - possible stolen device`)
        throw new UnauthorizedError('Terminal has been retired and cannot be used')
      }

      if (!terminal) {
        // An unknown terminal id is the ONLY signal we get about a device that lost its
        // identity, so log every scrap of context the payload carries. Without this the
        // 404 is anonymous: the request IP is the CDN edge, and the serial we were sent
        // is exactly the one that matches nothing — leaving no way to tell which physical
        // device in which venue is failing. `uptimeSeconds` is the strongest fingerprint
        // (boot time = now - uptime) followed by model + app version + battery.
        const androidIdFallbackSuspected = looksLikeAndroidIdFallback(terminalId)
        const unknownTerminalContext = {
          terminalId,
          androidIdFallbackSuspected,
          clientIp: clientIp ?? 'unknown',
          appVersion: version ?? 'unknown',
          deviceModel: systemInfo?.deviceModel ?? 'unknown',
          manufacturer: systemInfo?.manufacturer ?? 'unknown',
          osVersion: systemInfo?.osVersion ?? 'unknown',
          appVersionCode: systemInfo?.versionCode ?? 'unknown',
          uptimeSeconds: systemInfo?.uptime ?? 'unknown',
          bootedAt: typeof systemInfo?.uptime === 'number' ? new Date(Date.now() - systemInfo.uptime * 1000).toISOString() : 'unknown',
          batteryLevel: systemInfo?.batteryLevel ?? 'unknown',
          networkType: systemInfo?.networkType ?? 'unknown',
          storageAvailableGB: systemInfo?.storageAvailableGB ?? 'unknown',
          reportedStatus: status,
        }

        // Severity is split on purpose, because these are two different problems and only
        // one of them is an incident. An ANDROID_ID-shaped id means a PROVISIONED terminal
        // in the field lost its hardware serial and is now counting down to wiping its own
        // activation (10 consecutive 404s in HeartbeatWorker) — that must page. A plausible
        // hardware serial that simply isn't registered is a provisioning gap; logging those
        // at error would bury the real incident under the noise of every new PAX setup.
        if (androidIdFallbackSuspected) {
          logger.error(
            '🚨 [Heartbeat] Terminal lost its hardware serial — heartbeating as ANDROID_ID, will self-wipe activation',
            unknownTerminalContext,
          )
        } else {
          logger.warn('🔍 [Heartbeat] Unknown terminal — serial looks real but is not provisioned', unknownTerminalContext)
        }

        throw new NotFoundError(`Terminal with ID, serial number, or Menta terminal ID ${terminalId} not found`)
      }

      // ✅ SECURITY: Block heartbeats from RETIRED terminals (Square/Toast pattern)
      // RETIRED = Intentionally disabled (stolen device, fired employee, security breach)
      // This prevents stolen/compromised terminals from appearing "online"
      if (terminal.status === TerminalStatus.RETIRED) {
        logger.error(`Heartbeat rejected from RETIRED terminal ${terminalId} - possible stolen device`)
        throw new UnauthorizedError('Terminal has been retired and cannot be used')
      }

      // ✅ Allow heartbeats from unactivated terminals (monitoring before activation)
      // Heartbeat = health check only (battery, network, status) - safe to allow
      // This allows backend to monitor terminals before full activation
      // and survives database resets without manual SQL updates
      if (!terminal.activatedAt) {
        logger.warn(`Heartbeat from unactivated terminal ${terminalId}, allowing for monitoring purposes`)
        // Don't throw error - just log and continue
        // Login/Payment endpoints still require activation (security layer remains)
      }

      // Update terminal status and health data
      // Device clocks can drift; liveness is when the server receives contact.
      const heartbeatDate = new Date()

      // Determine the status to set based on current terminal status and heartbeat
      // **Design Decision (2025-12-01):**
      // Heartbeat does NOT change terminal status EXCEPT for INACTIVE → ACTIVE transition.
      // Status changes should ONLY happen via explicit commands (MAINTENANCE_MODE, EXIT_MAINTENANCE, etc.)
      // This prevents race conditions where:
      //   1. Dashboard sends MAINTENANCE_MODE command
      //   2. TPV sends heartbeat with status=ACTIVE (before command is processed)
      //   3. Server resets terminal to ACTIVE (BUG!)
      //   4. Command arrives and sets maintenance locally, but server already reset it
      let newStatus: TerminalStatus = terminal.status // Keep current status by default

      if (terminal.status === TerminalStatus.INACTIVE && status === 'ACTIVE') {
        // Only allow status change: INACTIVE → ACTIVE (terminal coming online after being inactive)
        newStatus = TerminalStatus.ACTIVE
        logger.info(`Terminal ${terminal.id} came online (INACTIVE → ACTIVE via heartbeat)`)
      }
      // MAINTENANCE status can ONLY be changed via EXIT_MAINTENANCE command
      // ACTIVE → MAINTENANCE via MAINTENANCE_MODE command
      // This prevents race conditions with heartbeat

      // Task 7: merge authAttempts (if the batch sent any) into the SAME systemInfo Json
      // column that already stores platform/memory/uptime. Old TPVs that omit the field
      // keep the previous fallback behavior untouched (systemInfo || terminal.systemInfo).
      const mergedSystemInfo =
        systemInfo || authAttempts
          ? {
              ...((systemInfo as any) || (terminal.systemInfo as any) || {}),
              ...(authAttempts ? { authAttempts } : {}),
              // `lastHeartbeat` lo mueve cualquier petición suya: ésta es la hora en que ELLA dijo con cuál motor cobra.
              ...((systemInfo as any)?.lectorDeTarjetas ? { lectorDeTarjetasEn: heartbeatDate.toISOString() } : {}),
            }
          : terminal.systemInfo

      // `newStatus` sale de la lectura de arriba: si la retiraron mientras tanto, este latido no la regresa (hz:7d798c6d:D3).
      const updatedTerminal = await prisma.terminal
        .update({
          where: { id: terminal.id, ...SI_NO_ESTA_RETIRADA },
          data: {
            status: newStatus,
            lastHeartbeat: heartbeatDate,
            version: version || terminal.version,
            systemInfo: mergedSystemInfo as any,
            ipAddress: clientIp || terminal.ipAddress,
            updatedAt: new Date(),
          },
        })
        .catch(error => {
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')
            throw new UnauthorizedError('Terminal has been retired and cannot be used')
          throw error
        })

      // Broadcast status update to venue
      broadcastTpvStatusUpdate(terminal.id, terminal.venueId, {
        status: updatedTerminal.status,
        lastHeartbeat: updatedTerminal.lastHeartbeat || undefined,
        version: updatedTerminal.version || undefined,
        ipAddress: updatedTerminal.ipAddress || undefined,
        systemInfo: updatedTerminal.systemInfo,
      })
      // La ficha del SUPERADMIN dice con qué motor cobra la terminal AHORA: se refresca cuando eso cambia, nunca en cada latido.
      if ((mergedSystemInfo as any)?.lectorDeTarjetas !== (terminal.systemInfo as any)?.lectorDeTarjetas) {
        broadcastSuperadminTerminalUpdate(terminal.id)
      }

      logger.debug(`Heartbeat processed for terminal ${terminalId}`, {
        terminalId,
        status,
        version,
        ipAddress: clientIp,
      })

      // Note: Command delivery is now handled via the polling pattern in heartbeat.tpv.controller.ts
      // Commands are returned in the heartbeat HTTP response via getPendingCommands()
      // This ensures commands reach the terminal even when Socket.IO is not connected (login screen)
      // The old processOfflineQueue approach (Socket.IO broadcast) was removed as it conflicted
      // with the polling pattern - it marked commands as SENT before they could be returned in HTTP response
    } catch (error) {
      logger.error(`Failed to process heartbeat for terminal ${terminalId}:`, error)
      throw error
    }
  }

  /**
   * Send command to a specific TPV terminal
   *
   * Protocol 2 receives a socket hint and recovers on safe lifecycle/connection events.
   * Released legacy clients retain authenticated heartbeat delivery and their old TTL.
   */
  async sendCommand(terminal: BoundTpvCommandTarget, command: TpvCommand) {
    const terminalId = terminal.id
    try {
      // Map command.type string to TpvCommandType enum
      const commandType = command.type as TpvCommandType

      // Persist before any notification; duplicate requests reuse the original command.
      const queueResult = await tpvCommandQueueService.queueCommand({
        terminalId: terminal.id,
        venueId: terminal.venueId,
        commandType,
        payload: command.payload,
        requestedBy: command.requestedBy,
        requestedByName: command.requestedByName,
        source: 'DASHBOARD',
        idempotencyKey: command.idempotencyKey,
      })

      logger.info(`Command queued for terminal ${terminal.id}:`, {
        terminalId: terminal.id,
        serialNumber: terminal.serialNumber,
        command: command.type,
        commandId: queueResult.commandId,
        correlationId: queueResult.correlationId,
        requestedBy: command.requestedBy,
        venueId: terminal.venueId,
        terminalOnline: queueResult.terminalOnline,
        message: queueResult.message,
      })

      // Also broadcast via Socket.IO for immediate delivery (best-effort)
      // A retry never repeats the socket delivery to legacy clients.
      const cutoff = new Date(Date.now() - 2 * 60 * 1000)
      const isOnline = terminal.lastHeartbeat && terminal.lastHeartbeat > cutoff

      if (isOnline && !queueResult.replayed && queueResult.deliveryProtocolVersion !== 2) {
        const { broadcastTpvCommand } = require('../../communication/sockets')
        // Use serial number for Android device compatibility
        broadcastTpvCommand(terminal.serialNumber || terminal.id, terminal.venueId, {
          ...command,
          payload: queueResult.deliveryProtocolVersion === 2 ? { ...command.payload, _deliveryProtocol: 2 } : command.payload,
          commandId: queueResult.commandId,
          correlationId: queueResult.correlationId,
          expiresAt: queueResult.expiresAt,
        })
        logger.info(`Command also broadcast via Socket.IO to terminal ${terminal.id}`)
      }

      // Note: Terminal state updates are handled by TpvCommandQueueService
      // when command result is received (via acknowledgeCommand)
      return queueResult
    } catch (error) {
      logger.error(`Failed to send command to terminal ${terminalId}:`, error)
      throw error
    }
  }

  /**
   * Check for offline terminals and update their status
   * Should be called periodically (every 1-2 minutes)
   */
  async checkOfflineTerminals(): Promise<void> {
    try {
      // Consider terminals offline if no heartbeat in the last 2 minutes
      const cutoff = new Date(Date.now() - 2 * 60 * 1000)

      const result = await prisma.terminal.updateMany({
        where: {
          lastHeartbeat: {
            lt: cutoff,
          },
          status: {
            in: [TerminalStatus.ACTIVE], // Only mark ACTIVE terminals as offline, preserve MAINTENANCE state
          },
          activatedAt: null, // Only mark as INACTIVE if never activated (e.g. before initial setup)
          // POS_* status is lifecycle state, not a liveness signal. These devices
          // self-register without activation and must stay ACTIVE when offline.
          type: {
            notIn: [TerminalType.POS_ANDROID, TerminalType.POS_IOS, TerminalType.POS_DESKTOP],
          },
        },
        data: {
          status: TerminalStatus.INACTIVE,
          updatedAt: new Date(),
        },
      })

      if (result.count > 0) {
        logger.warn(`Marked ${result.count} terminals as offline due to missing heartbeat`)
      }
    } catch (error) {
      logger.error('Failed to check offline terminals:', error)
      throw error
    }
  }

  /**
   * Get health summary for all terminals in a venue
   */
  async getVenueTerminalHealth(venueId: string): Promise<{
    total: number
    online: number
    offline: number
    maintenance: number
    inactive: number
  }> {
    try {
      const cutoff = new Date(Date.now() - 2 * 60 * 1000)

      const terminals = await prisma.terminal.findMany({
        where: { venueId },
        select: {
          id: true,
          status: true,
          lastHeartbeat: true,
        },
      })

      const summary = {
        total: terminals.length,
        online: 0,
        offline: 0,
        maintenance: 0,
        inactive: 0,
      }

      terminals.forEach(terminal => {
        const isOnline = terminal.lastHeartbeat && terminal.lastHeartbeat > cutoff

        if (terminal.status === TerminalStatus.ACTIVE && isOnline) {
          summary.online++
        } else if (terminal.status === TerminalStatus.ACTIVE && !isOnline) {
          summary.offline++
        } else if (terminal.status === TerminalStatus.MAINTENANCE) {
          summary.maintenance++
        } else {
          summary.inactive++
        }
      })

      return summary
    } catch (error) {
      logger.error(`Failed to get health summary for venue ${venueId}:`, error)
      throw error
    }
  }

  /**
   * Get detailed health info for a specific terminal.
   *
   * Venue-scoped: if `venueId` is provided, all lookups are constrained to
   * that venue so a user cannot read health data from another venue's
   * terminal by guessing an id/serial. Legacy callers that don't pass
   * venueId fall back to the unscoped behavior.
   */
  async getTerminalHealth(terminalId: string, venueId?: string): Promise<any> {
    try {
      const selectFields = {
        id: true,
        name: true,
        status: true,
        lastHeartbeat: true,
        version: true,
        systemInfo: true,
        ipAddress: true,
        createdAt: true,
        updatedAt: true,
      }
      const venueFilter = venueId ? { venueId } : {}

      // 1. First try to find by ID (CUID) - Dashboard sends terminal ID
      let terminal = await prisma.terminal.findFirst({
        where: { id: terminalId, ...venueFilter },
        select: selectFields,
      })

      // 2. If not found, try by serial number (Android sends serialNumber)
      // ✅ CASE-INSENSITIVE: Android may send lowercase, DB stores uppercase
      if (!terminal) {
        terminal = await prisma.terminal.findFirst({
          where: {
            serialNumber: {
              equals: terminalId,
              mode: 'insensitive', // Case-insensitive matching
            },
            ...venueFilter,
          },
          select: selectFields,
        })
      }

      // 3. If still not found and doesn't start with AVQD-, try with prefix (case-insensitive)
      // Android removes "AVQD-" prefix before sending, but database stores it with prefix
      if (!terminal && !terminalId.toUpperCase().startsWith('AVQD-')) {
        terminal = await prisma.terminal.findFirst({
          where: {
            serialNumber: {
              equals: `AVQD-${terminalId}`,
              mode: 'insensitive', // Case-insensitive matching
            },
            ...venueFilter,
          },
          select: selectFields,
        })
      }

      if (!terminal) {
        throw new NotFoundError(`Terminal with ID or serial number ${terminalId} not found in this venue`)
      }

      const cutoff = new Date(Date.now() - 2 * 60 * 1000)
      const isOnline = terminal.lastHeartbeat && terminal.lastHeartbeat > cutoff

      return {
        ...terminal,
        isOnline,
        connectionStatus:
          terminal.status === TerminalStatus.ACTIVE && isOnline
            ? 'ONLINE'
            : terminal.status === TerminalStatus.ACTIVE && !isOnline
              ? 'OFFLINE'
              : terminal.status.toString(),
      }
    } catch (error) {
      logger.error(`Failed to get health info for terminal ${terminalId}:`, error)
      throw error
    }
  }

  /**
   * Get pending commands for a terminal (Square Terminal API polling pattern)
   * Called during heartbeat to deliver commands without requiring socket connection
   *
   * @param terminalId - Terminal ID or serial number
   * @returns Array of pending commands to execute
   */
  async getPendingCommands(
    terminalId: string,
    durable = false,
  ): Promise<
    Array<{
      commandId: string
      correlationId: string
      type: string
      payload: any
      priority: string
      requiresPin: boolean
      expiresAt: string | null
      expiresInSeconds: number | null
      requestedBy: string
      requestedByName: string | null
      createdAt: string
    }>
  > {
    try {
      // Find terminal by ID or serial number (case-insensitive)
      let terminal = await prisma.terminal.findUnique({
        where: { id: terminalId },
        select: { id: true, venueId: true },
      })

      if (!terminal) {
        terminal = await prisma.terminal.findFirst({
          where: {
            serialNumber: {
              equals: terminalId,
              mode: 'insensitive',
            },
          },
          select: { id: true, venueId: true },
        })
      }

      if (!terminal && !terminalId.toUpperCase().startsWith('AVQD-')) {
        terminal = await prisma.terminal.findFirst({
          where: {
            serialNumber: {
              equals: `AVQD-${terminalId}`,
              mode: 'insensitive',
            },
          },
          select: { id: true, venueId: true },
        })
      }

      if (!terminal) {
        return []
      }

      const now = new Date()

      // Expire this terminal's stale in-flight commands, piggybacked on the heartbeat
      // that is already here.
      //
      // A command is handed to the terminal exactly once (PENDING/QUEUED → SENT) and is
      // never re-delivered, so one that is never acknowledged sits in SENT forever and
      // the dashboard reads it as "in flight". `processExpiredCommands()` exists for this
      // but nothing ever calls it — prod had 61 already-expired FACTORY_RESETs (some since
      // April) still showing as SENT, which makes "the terminal was wiped" and "the command
      // never landed" look identical.
      //
      // Scoped to THIS terminal on purpose: it rides traffic that already exists instead of
      // a cron sweeping the whole table, it uses the terminalId index the query below
      // already relies on, and it matches 0 rows on virtually every heartbeat. Each
      // terminal heals its own backlog the next time it checks in.
      //
      // Trade-off: a terminal that never heartbeats again (stolen, dead) keeps its stale
      // rows. That is the case where nobody is waiting on the status anyway, and a
      // venue-scoped sweep on the dashboard list can close it if it ever matters.
      await prisma.tpvCommandQueue.updateMany({
        where: {
          terminalId: terminal.id,
          status: { in: ['SENT', 'RECEIVED', 'EXECUTING'] },
          expiresAt: { lt: now },
        },
        data: {
          status: 'EXPIRED',
          resultStatus: 'TIMEOUT',
          resultMessage: 'Command expired before execution',
        },
      })

      // Get pending/queued commands that haven't expired
      // Note: Commands are created with status 'QUEUED' when terminal is online,
      // 'PENDING' when terminal is offline. Both should be delivered via heartbeat.
      const pendingCommands = await prisma.tpvCommandQueue.findMany({
        where: {
          terminalId: terminal.id,
          OR: [
            { status: { in: ['PENDING', 'QUEUED'] } },
            ...(durable
              ? [
                  {
                    status: 'SENT' as const,
                    payload: { path: ['_deliveryProtocol'], equals: 2 },
                    OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
                  },
                ]
              : []),
          ],
          AND: [
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            { OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }] },
          ],
        },
        orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
        take: 10, // Limit to prevent overwhelming the terminal
      })

      // Claim each row conditionally. A cancellation or another delivery can win
      // after the read; never return a command whose claim we did not acquire.
      const delivered: typeof pendingCommands = []
      for (const command of pendingCommands) {
        // 🔴 Un comando de OTRO venue (la terminal se trasladó o se migró después de encolarlo) no se entrega:
        // queda CANCELLED con TERMINAL_MOVED (Codex r2, 16-oct). La ubicación de arriba puede ser VIEJA (una migración a
        // mitad de este latido): el retiro sólo cancela si la discrepancia es real HOY, y si no lo era, el reclamo de
        // abajo entrega sólo si la terminal está HOY en el venue del comando (Codex r3).
        if ((await tpvCommandQueueService.revisarTraslado(command, terminal.venueId, 'latido')).retirado) continue
        const claimed = await prisma.tpvCommandQueue.updateMany({
          where: {
            id: command.id,
            status: command.status,
            terminal: { venueId: command.venueId },
            ...(command.status === 'SENT' ? { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] } : {}),
          },
          data: {
            status: 'SENT',
            lastAttemptAt: now,
            nextAttemptAt: durable ? new Date(now.getTime() + 60000) : undefined,
            attempts: { increment: 1 },
          },
        })
        if (claimed.count === 1) delivered.push(command)
      }

      const ahora = Date.now()
      return delivered.map(cmd => ({
        commandId: cmd.id,
        correlationId: cmd.correlationId,
        type: cmd.commandType,
        payload: cmd.payload,
        priority: cmd.priority,
        requiresPin: cmd.requiresPin,
        expiresAt: cmd.expiresAt?.toISOString() || null,
        // Segundos que le QUEDAN: la terminal los suma a su «ahora» y su reloj de pared no importa.
        expiresInSeconds: cmd.expiresAt ? Math.max(0, Math.round((cmd.expiresAt.getTime() - ahora) / 1000)) : null,
        requestedBy: cmd.requestedBy,
        requestedByName: cmd.requestedByName,
        createdAt: cmd.createdAt.toISOString(),
      }))
    } catch (error) {
      logger.error(`Failed to get pending commands for terminal ${terminalId}:`, error)
      return []
    }
  }

  /**
   * Acknowledge command receipt/execution from terminal
   * Called by terminal after processing a command received via heartbeat
   *
   * **Security: Terminal Ownership Validation**
   * Validates that the terminal sending the ACK actually owns the command.
   * This prevents attackers from spoofing ACKs for commands they don't own.
   *
   * @param commandId - The command to acknowledge
   * @param terminalSerialNumber - The serial number of the terminal sending the ACK (for ownership validation)
   * @param resultStatus - The execution result status
   * @param resultMessage - Optional message describing the result
   * @param resultPayload - Optional payload with additional result data
   * @throws ForbiddenError (403) if terminal doesn't own the command
   */
  async acknowledgeCommand(
    commandId: string,
    terminalSerialNumber: string,
    resultStatus: 'SUCCESS' | 'FAILED' | 'REJECTED' | 'TIMEOUT',
    resultMessage?: string,
    resultPayload?: any,
  ): Promise<void> {
    try {
      const notifications: Array<() => void> = []
      await prisma.$transaction(async tx => {
        // Try to find by id first (CUID like cminjwbv5...)
        let command = await tx.tpvCommandQueue.findUnique({
          where: { id: commandId },
          include: { terminal: { select: { id: true, name: true, venueId: true, serialNumber: true, status: true } } },
        })

        // Fallback: Try to find by correlationId (UUID like ab5985e5-...)
        // This handles the case where Socket.IO broadcast sends correlationId as commandId
        if (!command) {
          command = await tx.tpvCommandQueue.findFirst({
            where: { correlationId: commandId },
            include: { terminal: { select: { id: true, name: true, venueId: true, serialNumber: true, status: true } } },
          })

          if (command) {
            logger.info(`Command found by correlationId fallback: ${commandId} → ${command.id}`)
          }
        }

        if (!command) {
          logger.warn(`Command ${commandId} not found for acknowledgment (tried both id and correlationId)`)
          return
        }

        // Security: Validate terminal ownership
        // The terminal sending the ACK must be the one that owns the command. Misma definición
        // de «misma terminal» que el carril de sockets (`sameTerminalSerial`): con o sin AVQD-,
        // en cualquier caja, en las DOS direcciones — la comparación a tres vías que vivía aquí
        // rechazaba un acuse sin prefijo cuando la base guarda el serial con él.
        if (!sameTerminalSerial(command.terminal.serialNumber, terminalSerialNumber)) {
          logger.warn(
            `Security: Terminal ${terminalSerialNumber} attempted to ACK command ${commandId} owned by terminal ${command.terminal.serialNumber}`,
          )
          // 🔴 403, no un Error pelón (que salía como 500 con isOperational:false): para la cola
          // offline de la TPV un 5xx es TRANSITORIO y la invitaba a reintentar para siempre un
          // acuse que jamás va a aceptarse. Un 403 es definitivo y se descarta.
          throw new ForbiddenError('La terminal no es dueña de este comando', 'TPV_COMMAND_NOT_OWNED')
        }

        if (['COMPLETED', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(command.status)) return

        // Map result status to command status
        const statusMap: Record<string, 'COMPLETED' | 'FAILED'> = {
          SUCCESS: 'COMPLETED',
          FAILED: 'FAILED',
          REJECTED: 'FAILED',
          TIMEOUT: 'FAILED',
        }

        // CRITICAL: Use command.id (CUID) not commandId parameter
        // When command was found via correlationId fallback, commandId is the UUID but we need the CUID
        const claimed = await tx.tpvCommandQueue.updateMany({
          where: { id: command.id, status: command.status },
          data: {
            status: statusMap[resultStatus] || 'FAILED',
            resultStatus: resultStatus as any,
            resultMessage,
            resultPayload: resultPayload || undefined,
            executedAt: new Date(),
          },
        })

        if (claimed.count !== 1) return

        // Update terminal status if command was successful and affects terminal state
        if (resultStatus === 'SUCCESS') {
          const newTerminalStatus = COMMAND_STATUS_UPDATES[command.commandType as TpvCommandType]
          const updateData: any = { updatedAt: new Date() }
          let shouldUpdate = false

          // Handle status-changing commands
          if (newTerminalStatus) {
            updateData.status = newTerminalStatus
            shouldUpdate = true
          }

          // Handle lock-related state changes
          if (command.commandType === 'LOCK') {
            updateData.isLocked = true
            updateData.lockedAt = new Date()
            shouldUpdate = true
          } else if (command.commandType === 'UNLOCK') {
            updateData.isLocked = false
            updateData.lockReason = null
            updateData.lockMessage = null
            updateData.lockedAt = null
            updateData.lockedBy = null
            shouldUpdate = true
          } else if (command.commandType === 'REACTIVATE') {
            // REACTIVATE also clears lock state
            updateData.isLocked = false
            updateData.lockReason = null
            updateData.lockMessage = null
            updateData.lockedAt = null
            updateData.lockedBy = null
          } else if (command.commandType === 'REMOTE_ACTIVATE') {
            // REMOTE_ACTIVATE sets the terminal as activated (same as activation code flow)
            updateData.activatedAt = new Date()
            updateData.activatedBy = command.requestedBy // SUPERADMIN who sent the command
            // Clear any existing activation code since we're activating remotely
            updateData.activationCode = null
            updateData.activationCodeExpiry = null
            updateData.activationAttempts = 0
            shouldUpdate = true
            logger.info(`Terminal ${command.terminal.id} remotely activated by ${command.requestedBy}`)
          }

          // Una retirada no cambia de estado por contestar un comando que ya iba en camino (hz:7d798c6d:D3). `updateMany`, y no `update`:
          // si no la encuentra no truena, el comando queda cerrado y la terminal no reintenta el acuse.
          if (
            shouldUpdate &&
            (
              await tx.terminal.updateMany({
                where: { id: command.terminal.id, ...(updateData.status && SI_NO_ESTA_RETIRADA) },
                data: updateData,
              })
            ).count === 1
          ) {
            logger.info(`Terminal ${command.terminal.id} state updated after ${command.commandType}`, {
              terminalId: command.terminal.id,
              commandType: command.commandType,
              newStatus: newTerminalStatus || 'unchanged',
              isLocked: updateData.isLocked,
            })

            // Broadcast terminal status update to dashboard
            notifications.push(() =>
              broadcastTpvStatusUpdate(command.terminal.id, command.terminal.venueId, {
                status: newTerminalStatus || (command.terminal.status as any),
              }),
            )
          }
        }

        // **State Sync on REJECTED (2025-12-01):**
        // When a command is REJECTED, it means the terminal is already in the opposite state.
        // This is important for syncing state when dashboard and terminal are out of sync.
        // Example: Dashboard shows MAINTENANCE but terminal says "I'm not in maintenance" → sync to ACTIVE
        if (resultStatus === 'REJECTED') {
          const syncUpdateData: any = { updatedAt: new Date() }
          let shouldSyncState = false
          let syncedStatus: TerminalStatus | undefined

          // EXIT_MAINTENANCE REJECTED = Terminal is NOT in maintenance → sync to ACTIVE
          if (command.commandType === 'EXIT_MAINTENANCE') {
            syncUpdateData.status = TerminalStatus.ACTIVE
            syncedStatus = TerminalStatus.ACTIVE
            shouldSyncState = true
            logger.info(`State sync: EXIT_MAINTENANCE rejected, terminal ${command.terminal.id} is not in maintenance → syncing to ACTIVE`)
          }
          // MAINTENANCE_MODE REJECTED = Terminal IS in maintenance → sync to MAINTENANCE
          else if (command.commandType === 'MAINTENANCE_MODE') {
            syncUpdateData.status = TerminalStatus.MAINTENANCE
            syncedStatus = TerminalStatus.MAINTENANCE
            shouldSyncState = true
            logger.info(
              `State sync: MAINTENANCE_MODE rejected, terminal ${command.terminal.id} is already in maintenance → syncing to MAINTENANCE`,
            )
          }
          // LOCK REJECTED = Terminal IS locked → sync isLocked = true
          else if (command.commandType === 'LOCK') {
            syncUpdateData.isLocked = true
            shouldSyncState = true
            logger.info(`State sync: LOCK rejected, terminal ${command.terminal.id} is already locked → syncing isLocked=true`)
          }
          // UNLOCK REJECTED = Terminal is NOT locked → sync isLocked = false
          else if (command.commandType === 'UNLOCK') {
            syncUpdateData.isLocked = false
            syncUpdateData.lockReason = null
            syncUpdateData.lockMessage = null
            syncUpdateData.lockedAt = null
            syncUpdateData.lockedBy = null
            shouldSyncState = true
            logger.info(`State sync: UNLOCK rejected, terminal ${command.terminal.id} is not locked → syncing isLocked=false`)
          }

          if (
            shouldSyncState &&
            (
              await tx.terminal.updateMany({
                where: { id: command.terminal.id, ...(syncUpdateData.status && SI_NO_ESTA_RETIRADA) },
                data: syncUpdateData,
              })
            ).count === 1
          ) {
            // Broadcast the corrected state to dashboard
            notifications.push(() =>
              broadcastTpvStatusUpdate(command.terminal.id, command.terminal.venueId, {
                status: syncedStatus || (command.terminal.status as any),
                isLocked: syncUpdateData.isLocked,
              }),
            )
          }
        }

        // Broadcast result to dashboard via socket
        notifications.push(() =>
          broadcastTpvCommandStatusChanged(command.terminal.id, command.terminal.venueId, {
            terminalId: command.terminal.id,
            terminalName: command.terminal.name || 'Unknown',
            commandId,
            correlationId: command.correlationId,
            commandType: command.commandType,
            previousStatus: command.status,
            newStatus: statusMap[resultStatus] || 'FAILED',
            message: resultMessage,
            statusChangedAt: new Date(),
          }),
        )

        logger.info(`Command ${commandId} acknowledged: ${resultStatus}`, {
          commandId,
          terminalId: command.terminalId,
          terminalSerialNumber,
          type: command.commandType,
          resultStatus,
          resultMessage,
        })
      })
      for (const notify of notifications) notify()
    } catch (error) {
      logger.error(`Failed to acknowledge command ${commandId}:`, error)
      throw error
    }
  }
}

// Export singleton instance
export const tpvHealthService = new TpvHealthService()
