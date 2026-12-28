import { broadcastSuperadminTerminalUpdate, broadcastTpvCommand, broadcastTpvStatusUpdate } from '../../communication/sockets'
import { Prisma, TerminalStatus, type TerminalType } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { assertDeviceActionSupported } from '../device-capabilities.service'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, IncompatibleDeviceError, NotFoundError, TerminalBrandChangeBlocked } from '../../errors/AppError'
import { generateActivationCode as generateActivationCodeUtil } from './terminal-activation.service'
import { notifyAffectedTerminals } from '../superadmin/merchantAccount.service'
import {
  AUN_POR_ENTREGAR_O_EJECUTAR,
  estadosCancelables,
  exigirSinMigracionEnCurso,
  tpvCommandQueueService,
} from '../tpv/command-queue.service'
import { updateTpvSettings, type TpvSettings } from './tpv.dashboard.service'
import {
  assertAngelPayLoginsInVenue,
  assertMerchantsTerminalCompatible,
  isProviderCompatibleWithBrand,
} from '../../lib/providerDeviceCompatibility'
import { logAction } from './activity-log.service'
import { DEFAULT_TIMEZONE } from '../../utils/datetime'
import { serieRetirada } from '../../utils/serieRetirada'
import { normalizeTerminalSerialNumber, terminalIdentityKey } from '../../utils/terminalSerial'
import { predicadoDeBloqueo } from '../terminal-payment.service'
import { getVenuesEstrictos } from '../terminal-payment-strictness'
import {
  comoDarDeBaja,
  TERMINAL_RETIRADA,
  type TerminalWriteScope,
  deleteScopedTerminal,
  scopedTerminalWhere,
  serieBloqueada,
  serieDeUnaRetirada,
  siElComandoPuede,
  writeScopedTerminal,
  writeTerminalStatus,
} from '../shared/terminalScopedWrites'
import { esSuperadminDeLaSesion } from '../access/rolVigente'
import { borrarDisenoAlCambiarDeNegocio, invalidateCustomerDisplayCache } from '@/services/customer-display/customerDisplayVenueChange'
import { cajaPorDefectoDelNegocio } from '../shared/cajaPorDefecto'
import { calificacionAlNacer } from '../../utils/calificacion'
import { subirVersionDeCajas } from '@/services/shared/versionDeCajas'
import { olvidarCajasAbiertas } from '@/services/shared/cajasAbiertasEnMemoria'

/**
 * Audit actor — who triggered a terminal mutation. Threaded from the controller
 * so every Terminal change lands in `ActivityLog` (the May 2026 incident had
 * zero audit trail because these services never logged).
 */
export interface TerminalActor {
  staffId?: string | null
  staffName?: string
  /** El puesto de la sesión. Con ámbito de organización decide, confirmado en la base, si es superadmin (`updateTerminal`). */
  role?: string
  ipAddress?: string
  userAgent?: string
}

/**
 * Migration wipe TTL — 7 days.
 *
 * Any venue change on a terminal auto-queues a FACTORY_RESET ("blindar"): the
 * device's Blumon merchant creds are re-synced ONLY by the wipe-and-restart
 * (heartbeat/config-poll does NOT re-sync them), so a re-parented-but-not-wiped
 * terminal would keep charging through the OLD venue's merchant → split-brain
 * money routing. The default FACTORY_RESET TTL is 30 min, which would expire
 * before a multi-day-offline device returns. This long TTL lets the wipe
 * complete whenever the device reconnects.
 *
 * Kept in sync with the same constant in terminal-migration.service.ts.
 */
export const MIGRATION_WIPE_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Per-terminal migration badge shape attached to each terminal in the SUPERADMIN
 * list response. `null` when the terminal has no in-flight migration FACTORY_RESET.
 *
 * Completion requires both a successful device receipt and a different authenticated
 * app boot. Public activation/status timestamps do not prove a wipe.
 */
export interface TerminalMigrationInfo {
  inProgress: boolean
  commandId: string
  fromVenueId: string
  toVenueId: string
}

/**
 * In-flight (non-terminal) command statuses for a migration FACTORY_RESET. These
 * mean the wipe has NOT completed/failed/expired/been cancelled yet.
 */
const MIGRATION_IN_FLIGHT_STATUSES = ['PENDING', 'QUEUED', 'SENT', 'RECEIVED', 'EXECUTING'] as const

/**
 * Minimal shape of a migration FACTORY_RESET command needed to compute the badge.
 * Decoupled from Prisma's generated type so this stays unit-testable in isolation.
 */
export interface MigrationCommandLike {
  id: string
  createdAt: Date | null
  payload: unknown
  status?: string
}

/** Completion requires the device receipt and a new authenticated app boot. */
export function deviceReboundAfter(command: MigrationCommandLike, commandSessionId?: string | null): boolean {
  const payload = command.payload as { _deliveryProtocol?: number; _originCommandSessionId?: string } | null
  return (
    command.status === 'COMPLETED' &&
    payload?._deliveryProtocol === 2 &&
    !!payload._originCommandSessionId &&
    !!commandSessionId &&
    commandSessionId !== payload._originCommandSessionId
  )
}

/** Include receipts until their new app boot is confirmed; public health checks are not proof. */
export function migrationCommandWhere(): Prisma.TpvCommandQueueWhereInput {
  return {
    commandType: 'FACTORY_RESET',
    OR: [
      { status: { in: [...MIGRATION_IN_FLIGHT_STATUSES] }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      { status: 'COMPLETED', payload: { path: ['_deliveryProtocol'], equals: 2 } },
    ],
  }
}

export function computeTerminalMigration(
  command: MigrationCommandLike | null | undefined,
  _lastActivationStatusCheckAt: Date | null | undefined,
  commandSessionId?: string | null,
): TerminalMigrationInfo | null {
  if (!command) return null

  const migration = (command.payload as any)?.migration
  if (!migration || typeof migration.fromVenueId !== 'string' || typeof migration.toVenueId !== 'string') {
    // Not a migration wipe (manual FACTORY_RESET, or legacy command without payload).
    return null
  }

  const rebound = deviceReboundAfter(command, commandSessionId)

  return {
    inProgress: !rebound,
    commandId: command.id,
    fromVenueId: migration.fromVenueId,
    toVenueId: migration.toVenueId,
  }
}

/**
 * Get All Terminals (Cross-Venue)
 *
 * Returns all terminals across all venues with optional filters.
 * Used by superadmin dashboard.
 *
 * Each returned terminal additionally carries a `migration` field
 * (`TerminalMigrationInfo | null`) so the dashboard can show a "Migrando…" badge
 * and offer resume/cancel for terminals with an in-flight migration FACTORY_RESET.
 *
 * @param filters Optional filters: venueId, status, type
 * @returns List of terminals with venue info + migration badge
 */
export async function getAllTerminals(filters?: { venueId?: string; status?: string; type?: string }) {
  logger.info('Fetching all terminals with filters:', filters)

  const where: any = {}

  if (filters?.venueId) {
    where.venueId = filters.venueId
  }

  if (filters?.status) {
    where.status = filters.status
  }

  if (filters?.type) {
    where.type = filters.type
  }

  const terminals = await prisma.terminal.findMany({
    where,
    include: {
      commandQueue: {
        where: { ...migrationCommandWhere(), payload: { path: ['migration', 'toVenueId'], not: Prisma.DbNull } },
        take: 1,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true, createdAt: true, payload: true, status: true },
      },
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
    omit: { activationCode: false },
    orderBy: {
      createdAt: 'desc',
    },
  })

  const terminalsWithMigration = terminals.map(({ commandQueue, ...terminal }) => ({
    ...terminal,
    migration: computeTerminalMigration(commandQueue?.[0], terminal.lastActivationStatusCheckAt, terminal.commandSessionId),
  }))

  logger.info(`Fetched ${terminals.length} terminals`)

  return terminalsWithMigration
}

/**
 * Get Terminal by ID
 *
 * @param terminalId Terminal ID (CUID)
 * @returns Terminal with venue info
 */
export async function getTerminalById(terminalId: string) {
  logger.info(`Fetching terminal: ${terminalId}`)

  const terminal = await prisma.terminal.findUnique({
    where: { id: terminalId },
    omit: { activationCode: false },
    include: {
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
        },
      },
    },
  })

  if (!terminal) {
    throw new NotFoundError('Terminal not found')
  }

  const command = await prisma.tpvCommandQueue.findFirst({
    where: {
      terminalId,
      ...migrationCommandWhere(),
      payload: { path: ['migration', 'toVenueId'], not: Prisma.DbNull },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, createdAt: true, payload: true, status: true },
  })
  // A6 · S6 (para el panel de soporte, E1): el cobro que aparta la terminal, con el MISMO predicado que la admisión. Sin filtro de
  // venue a propósito: la reserva es del aparato (puede venir de la sucursal anterior), y esta ruta es sólo de superadmin.
  const bloqueo = terminal.serialNumber
    ? await prisma.terminalPaymentRequest.findFirst({
        where: { terminalId: terminalIdentityKey(terminal.serialNumber), ...predicadoDeBloqueo(getVenuesEstrictos()) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { requestId: true, venueId: true, amountCents: true, status: true, createdAt: true },
      })
    : null
  return {
    ...terminal,
    migration: computeTerminalMigration(command, terminal.lastActivationStatusCheckAt, terminal.commandSessionId),
    blockingPaymentRequest: bloqueo
      ? {
          requestId: bloqueo.requestId,
          venueId: bloqueo.venueId,
          amount: bloqueo.amountCents / 100, // PESOS
          status: bloqueo.status,
          createdAt: bloqueo.createdAt.toISOString(),
          ageMinutes: Math.floor((Date.now() - bloqueo.createdAt.getTime()) / 60_000),
        }
      : null,
  }
}

/**
 * Create Terminal
 *
 * Creates a new terminal with optional merchant account assignments.
 * Optionally generates activation code immediately.
 *
 * @param data Terminal creation data
 * @returns Created terminal with activation code (if requested)
 */
export async function createTerminal(data: {
  venueId: string
  serialNumber: string
  name: string
  type: string
  brand?: string
  model?: string
  assignedMerchantIds?: string[]
  generateActivationCode?: boolean
  staffId?: string
  configOverrides?: Partial<TpvSettings>
  /**
   * Qué comercios con el MISMO serial puede anexar el alta sola. Sin el campo (consola de superadmin): cualquiera,
   * como siempre. `null`: ninguno. Un filtro: sólo los que lo cumplan — el panel de la org lo acota a los comercios
   * de SU organización (P1-1 de Codex, 15-oct).
   */
  comerciosAutoAdjuntables?: Prisma.MerchantAccountWhereInput | null
  /**
   * La serie de una terminal que borraron estando retirada (hz:7d798c6d:D7). Sólo la manda la consola de superadmin: `avisar` contesta 409
   * con de quién era; `desbloquear`, tras confirmar, la libera y crea la terminal en la misma transacción. Sin el campo no entra.
   */
  serieBloqueada?: 'avisar' | 'desbloquear'
}) {
  logger.info('Creating terminal:', {
    venueId: data.venueId,
    serialNumber: data.serialNumber,
    name: data.name,
  })

  // Validate venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: data.venueId },
  })

  if (!venue) {
    throw new BadRequestError('Venue not found')
  }

  // Check if serial number is unique (compare the normalized form so
  // "N860W173232" and "AVQD-N860W173232" are recognized as the same device)
  const normalizedSerialNumber = normalizeTerminalSerialNumber(data.serialNumber, data.type)
  const bloqueada = data.serieBloqueada ? await serieBloqueada(normalizedSerialNumber) : null
  if (!bloqueada && (await serieDeUnaRetirada([normalizedSerialNumber]))) {
    // A Avoqado no le sirve «escríbenos a soporte».
    if (!data.serieBloqueada) throw serieRetirada()
    throw new ConflictError(
      'Esa terminal sigue en la lista como «Retirada». Si se queda en el mismo negocio, cámbiale el estado. Si va a otro, elimínala en el DASHBOARD (Superadmin › Terminales) y regístrala otra vez.',
      'TERMINAL_SERIAL_TAKEN',
    )
  }
  if (bloqueada && data.serieBloqueada === 'avisar') {
    const { serialNumber, venueName, deletedAt } = bloqueada
    const cuando = formatInTimeZone(deletedAt, DEFAULT_TIMEZONE, 'dd/MM/yyyy')
    throw new ConflictError(
      `Esa serie está bloqueada: era de una terminal retirada de «${venueName ?? 'un negocio que ya no existe'}», borrada el ${cuando}.`,
      'TERMINAL_SERIAL_BLOCKED',
      { serialNumber, venueName, deletedAt },
    )
  }
  const existingTerminal = await prisma.terminal.findFirst({
    where: {
      serialNumber: {
        equals: normalizedSerialNumber,
        mode: 'insensitive',
      },
    },
  })

  if (existingTerminal) {
    throw new BadRequestError(`Terminal with serial number ${normalizedSerialNumber} already exists`)
  }

  // Validate merchant accounts exist (if assigned)
  if (data.assignedMerchantIds && data.assignedMerchantIds.length > 0) {
    const merchantCount = await prisma.merchantAccount.count({
      where: {
        id: { in: data.assignedMerchantIds },
      },
    })

    if (merchantCount !== data.assignedMerchantIds.length) {
      throw new BadRequestError('One or more merchant accounts not found')
    }
    await assertAngelPayLoginsInVenue(data.venueId, data.assignedMerchantIds)

    // Provider ↔ device-brand compatibility guard (Task 11 / validation point #2).
    // For a fresh terminal we don't have an id yet, so we inline the check
    // against the prospective `data.brand` (may be undefined → permissive,
    // re-enforced on activation per the spec).
    if (data.brand) {
      const merchants = await prisma.merchantAccount.findMany({
        where: { id: { in: data.assignedMerchantIds } },
        select: { id: true, provider: { select: { code: true } } },
      })
      const incompatible = merchants.filter(m => !isProviderCompatibleWithBrand(m.provider.code, data.brand!))
      if (incompatible.length > 0) {
        const summary = incompatible.map(m => `${m.id} (${m.provider.code})`).join(', ')
        throw new IncompatibleDeviceError(`Cannot assign incompatible merchants to ${data.brand} terminal: ${summary}`)
      }
    }
  }

  // Create terminal
  const terminal = await prisma.$transaction(async tx => {
    if (bloqueada) await tx.retiredTerminalSerial.deleteMany({ where: { serialKey: bloqueada.serialKey } })
    return tx.terminal.create({
      data: {
        venueId: data.venueId,
        serialNumber: normalizedSerialNumber,
        name: data.name,
        type: data.type as any,
        sinCaja: (await cajaPorDefectoDelNegocio(tx, data.venueId, data.type as TerminalType)).sinCaja,
        brand: data.brand,
        model: data.model,
        status: 'INACTIVE', // Default status (will become ACTIVE after activation)
        assignedMerchantIds: data.assignedMerchantIds || [],
        ...(await calificacionAlNacer(tx, data.venueId)),
      },
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            slug: true,
          },
        },
      },
    })
  })
  if (bloqueada) {
    // Sin sucursal ni organización a propósito: trae de quién era, y la bitácora del negocio que la recibe no debe enseñarlo.
    await logAction({
      staffId: data.staffId ?? null,
      action: 'TERMINAL_SERIAL_UNBLOCKED',
      entity: 'Terminal',
      entityId: terminal.id,
      data: { ...bloqueada, deletedAt: bloqueada.deletedAt.toISOString() },
    })
  }

  logger.info(`Terminal created successfully: ${terminal.id}`)

  // Auto-attach existing merchant accounts with matching serial number
  // Note: Terminal serialNumber may have prefix (e.g., "AVQD-2841548417") while
  // MerchantAccount.blumonSerialNumber has raw serial ("2841548417")
  let autoAttachedMerchants: Array<{ id: string; displayName: string | null }> = []

  if (data.serialNumber && data.comerciosAutoAdjuntables !== null) {
    // Extract raw serial by removing common prefixes (AVQD-, AVQ-, etc.)
    const rawSerial = data.serialNumber.replace(/^(AVQD-|AVQ-|AVO-)/i, '')
    logger.info('[Terminal Create] Searching for merchants to auto-attach', {
      terminalSerial: data.serialNumber,
      rawSerial,
    })

    const matchingMerchants = await prisma.merchantAccount.findMany({
      where: {
        AND: [
          {
            OR: [
              { blumonSerialNumber: data.serialNumber }, // Exact match
              { blumonSerialNumber: rawSerial }, // Match raw serial
            ],
            active: true,
          },
          data.comerciosAutoAdjuntables ?? {},
        ],
      },
      select: {
        id: true,
        displayName: true,
      },
    })

    if (matchingMerchants.length > 0) {
      // Filter out merchants that were already passed in assignedMerchantIds
      const existingIds = new Set(data.assignedMerchantIds || [])
      const newMerchants = matchingMerchants.filter(m => !existingIds.has(m.id))

      if (newMerchants.length > 0) {
        // Update terminal with additional merchants
        const updatedTerminal = await prisma.terminal.update({
          where: { id: terminal.id },
          data: {
            assignedMerchantIds: {
              push: newMerchants.map(m => m.id),
            },
          },
        })

        autoAttachedMerchants = newMerchants

        // Notify terminals about the new merchants
        for (const merchant of newMerchants) {
          await notifyAffectedTerminals(merchant.id, merchant.displayName || `Blumon ${data.serialNumber}`, 'MERCHANT_ADDED', false)
        }

        logger.info(`[Terminal Create] Auto-attached ${newMerchants.length} merchant(s) to terminal`, {
          terminalId: terminal.id,
          merchantIds: newMerchants.map(m => m.id),
        })

        // Update terminal object with new assignedMerchantIds for return
        terminal.assignedMerchantIds = updatedTerminal.assignedMerchantIds
      }
    } else {
      logger.info('[Terminal Create] No existing merchants found with matching serial for auto-attach', {
        serialNumber: data.serialNumber,
      })
    }
  }

  // Apply optional pre-configuration overrides (e.g. tip suggestions, kiosk mode,
  // home-screen visibility flags). Reuses updateTpvSettings so the same diff vs
  // org defaults + config.settings (Android compat) logic runs.
  if (data.configOverrides && Object.keys(data.configOverrides).length > 0) {
    try {
      await updateTpvSettings(terminal.id, data.configOverrides, { staffId: data.staffId ?? undefined })
      logger.info(`Initial TPV settings applied to terminal ${terminal.id}`, {
        keys: Object.keys(data.configOverrides),
      })
    } catch (err) {
      // Don't fail the whole creation if pre-configuration has a problem;
      // the terminal already exists and can be configured later.
      logger.error(`Failed to apply initial TPV settings to terminal ${terminal.id}`, { error: err })
    }
  }

  // Generate activation code if requested
  let activationCodeData = null
  if (data.generateActivationCode && data.staffId) {
    activationCodeData = await generateActivationCodeUtil(terminal.id, data.staffId)
    logger.info(`Activation code generated for terminal ${terminal.id}`)
  }

  await logAction({
    staffId: data.staffId ?? null,
    venueId: terminal.venueId,
    action: 'TERMINAL_CREATED',
    entity: 'Terminal',
    entityId: terminal.id,
    data: {
      serialNumber: terminal.serialNumber,
      name: terminal.name,
      type: terminal.type,
      assignedMerchantIds: terminal.assignedMerchantIds,
      autoAttachedMerchantIds: autoAttachedMerchants.map(m => m.id),
    },
  })

  return {
    terminal,
    activationCode: activationCodeData,
    autoAttachedMerchants,
  }
}

/**
 * Update Terminal
 *
 * Updates terminal metadata (name, status, assignedMerchantIds, etc.)
 *
 * @param terminalId Terminal ID (CUID)
 * @param data Update data
 * @returns Updated terminal
 */
export async function updateTerminal(
  terminalId: string,
  data: {
    name?: string
    status?: string
    assignedMerchantIds?: string[]
    brand?: string
    model?: string
    /**
     * Task 12 / validation point #3: when changing `brand`, if any currently
     * assigned merchant becomes incompatible, the service returns a warning
     * payload (no mutation) by default. Pass `forceUnassign: true` after
     * operator confirmation to atomically (a) change the brand and (b)
     * remove the incompatible merchants from `assignedMerchantIds`.
     */
    forceUnassign?: boolean
    /**
     * Task 54: move terminal to a different venue. When set and differs from
     * the current venueId, the service (a) verifies the target venue exists,
     * (b) clears `assignedMerchantIds` (cross-tenant assignments are invalid),
     * and (c) writes the new venueId. The TPV picks up the new venue context
     * on its next `/tpv/terminals/:serial/config` poll (~30s).
     */
    venueId?: string
  },
  actor?: TerminalActor,
  /**
   * El dashboard de la ORGANIZACIÓN pasa `{ organizationId }`: las escrituras quedan acotadas a la organización del
   * venue actual de la terminal, y si pasó a otra entre la validación y la escritura responden 404 (auditoría de Codex
   * del spec «pantalla del cliente», 4ª ronda, 2026-09-17). El superadmin no lo pasa y escribe sólo por id.
   */
  scope?: TerminalWriteScope,
  migrationOptions?: {
    expectedVenueId: string
    paymentConfig?: Omit<Prisma.VenuePaymentConfigUncheckedCreateInput, 'venueId'>
  },
) {
  logger.info(`Updating terminal ${terminalId}:`, data)

  // Verify terminal exists
  const terminal = await prisma.terminal.findUnique({
    where: { id: terminalId },
  })

  if (!terminal) {
    throw new NotFoundError('Terminal not found')
  }

  // hz:7d798c6d:D3 — por la organización entra también un supervisor: sacar de RETIRED y activar sin código son sólo del superadmin
  // comprobado en la base, igual que en la ruta del negocio (`updateTpv`). Sin ámbito quien llama ya es la ruta del superadmin.
  const esSuperadmin =
    !scope || (!!data.status && (await esSuperadminDeLaSesion({ userId: actor?.staffId ?? undefined, role: actor?.role })))
  const activa = data.status === 'ACTIVE' && !terminal.activatedAt && esSuperadmin

  // ---------------------------------------------------------------------------
  // Task 54: venue-move guard.
  // ---------------------------------------------------------------------------
  // If the caller wants to move the terminal to a different venue, validate
  // the target venue and clear merchant assignments (a MerchantAccount lives
  // in the global pool but is wired to a venue via VenuePaymentConfig — keeping
  // assignedMerchantIds across a venue move would leak cross-tenant routing).
  let venueChanged = false
  if (data.venueId && data.venueId !== terminal.venueId) {
    const targetVenue = await prisma.venue.findUnique({ where: { id: data.venueId } })
    if (!targetVenue) {
      throw new NotFoundError(`Target venue ${data.venueId} not found`)
    }
    venueChanged = true
    logger.info(`Moving terminal ${terminalId} from venue ${terminal.venueId} → ${data.venueId} (clearing assignedMerchantIds)`)
  }

  if (venueChanged && data.brand && data.brand !== terminal.brand) {
    throw new BadRequestError('Cambia la marca antes de migrar la terminal.')
  }

  // ---------------------------------------------------------------------------
  // Validation point #3 (Task 12 / spec §3.1 point 2c, §4.4): brand-change guard
  // ---------------------------------------------------------------------------
  // When `brand` changes, scan currently-assigned merchants. If any become
  // incompatible with the NEW brand, return a warning payload (no mutation)
  // unless `forceUnassign: true` — in which case prune them atomically.
  let prunedAssignedMerchantIds: string[] | undefined
  if (data.brand && data.brand !== terminal.brand) {
    const assignedIds = terminal.assignedMerchantIds ?? []
    if (assignedIds.length > 0) {
      const assignedMerchants = await prisma.merchantAccount.findMany({
        where: { id: { in: assignedIds } },
        select: {
          id: true,
          displayName: true,
          externalMerchantId: true,
          provider: { select: { code: true } },
        },
      })

      const incompatible = assignedMerchants.filter(m => !isProviderCompatibleWithBrand(m.provider.code, data.brand!))

      if (incompatible.length > 0) {
        if (!data.forceUnassign) {
          logger.warn(
            `Brand change for terminal ${terminalId} (${terminal.brand} → ${data.brand}) blocked: ${incompatible.length} incompatible merchant(s). Throwing TerminalBrandChangeBlocked.`,
          )
          throw new TerminalBrandChangeBlocked(
            incompatible.map(m => ({
              id: m.id,
              name: m.displayName ?? m.externalMerchantId,
              code: m.provider.code,
            })),
          )
        }

        // forceUnassign:true — atomic brand change + assigned list pruning
        const incompatibleIds = new Set(incompatible.map(m => m.id))
        prunedAssignedMerchantIds = assignedIds.filter(id => !incompatibleIds.has(id))
        logger.info(
          `Brand change for terminal ${terminalId} confirmed with forceUnassign — pruning ${incompatible.length} incompatible merchant(s): ${[...incompatibleIds].join(', ')}`,
        )

        const updated = await writeTerminalStatus(
          scopedTerminalWhere(terminalId, scope),
          data.status,
          esSuperadmin,
          where =>
            prisma.$transaction(async tx => {
              return tx.terminal.update({
                where,
                data: {
                  ...(data.name && { name: data.name }),
                  ...(data.status && { status: data.status as any }),
                  brand: data.brand,
                  assignedMerchantIds: prunedAssignedMerchantIds!,
                  ...(data.model && { model: data.model }),
                },
                include: {
                  venue: { select: { id: true, name: true, slug: true } },
                },
              })
            }),
          'Terminal not found',
        )
        logger.info(`Terminal ${terminalId} brand changed atomically with merchant pruning`)
        await logAction({
          staffId: actor?.staffId ?? null,
          venueId: updated.venueId,
          action: 'TERMINAL_UPDATED',
          entity: 'Terminal',
          entityId: terminalId,
          data: {
            updatedFields: ['brand', 'assignedMerchantIds'],
            brand: { before: terminal.brand, after: updated.brand },
            assignedMerchantIds: { before: terminal.assignedMerchantIds, after: updated.assignedMerchantIds },
            reason: 'brand-change forceUnassign pruning',
          },
          ipAddress: actor?.ipAddress,
          userAgent: actor?.userAgent,
        })
        return updated
      }
    }
  }

  // Validate merchant accounts if being updated
  if (data.assignedMerchantIds && data.assignedMerchantIds.length > 0) {
    const merchants = await prisma.merchantAccount.findMany({
      where: {
        id: { in: data.assignedMerchantIds },
      },
      select: { id: true, displayName: true },
    })

    logger.info(`Validation: Requested ${data.assignedMerchantIds.length} merchants, found ${merchants.length}`)
    logger.info('Requested IDs:', data.assignedMerchantIds)
    logger.info(
      'Found merchants:',
      merchants.map(m => ({ id: m.id, name: m.displayName })),
    )

    if (merchants.length !== data.assignedMerchantIds.length) {
      const foundIds = merchants.map(m => m.id)
      const missingIds = data.assignedMerchantIds.filter(id => !foundIds.includes(id))
      logger.error('Missing merchant IDs:', missingIds)
      throw new BadRequestError(`Merchant accounts not found: ${missingIds.join(', ')}`)
    }

    // Provider ↔ device-brand compatibility guard (Task 11 / validation point #2).
    // Rejects e.g. ANGELPAY merchants → PAX terminals, BLUMON merchants → NEXGO.
    // Permissive on unconstrained providers (STRIPE/MENTA) and null brand
    // (PENDING_ACTIVATION terminals).
    await assertMerchantsTerminalCompatible(terminalId, data.assignedMerchantIds, undefined, data.venueId)
  }

  if (venueChanged) {
    // A venue move, its merchants and the wipe must commit together. Every caller
    // (wizard, direct PATCH and org dashboard) uses this same boundary.
    assertDeviceActionSupported(terminal, { kind: 'REMOTE_COMMAND', commandType: 'FACTORY_RESET' })
    if (data.brand && data.brand !== terminal.brand) {
      throw new BadRequestError('Cambia la marca antes de migrar la terminal.')
    }
    const deferMove = (terminal.commandProtocolVersion ?? 0) >= 2
    const fromVenueId = migrationOptions?.expectedVenueId ?? terminal.venueId
    if (fromVenueId !== terminal.venueId) throw new ConflictError('La terminal cambió de sucursal. Actualiza y vuelve a validar.')
    const moved = await writeScopedTerminal(
      () =>
        prisma.$transaction(async tx => {
          // A deferred move can have empty update data; Prisma then only reads, so lock explicitly.
          if (deferMove) await tx.$queryRaw`SELECT id FROM "Terminal" WHERE id = ${terminalId} FOR UPDATE`
          // Pantalla del cliente (§4.3): la terminal cambia de negocio AQUÍ (en el protocolo 2 la muda después el permiso de
          // ejecución), así que su diseño y su acuse se borran en esta misma transacción, antes de escribir `venueId`.
          if (!deferMove)
            await borrarDisenoAlCambiarDeNegocio(tx, {
              terminalId,
              toVenueId: data.venueId!,
              reason: 'terminal_moved',
              staffId: actor?.staffId ?? null,
            })
          // Varias cajas (D-M18): en la sucursal nueva su caja de antes no existe; toma la que le toca ahí.
          const caja = deferMove ? null : await cajaPorDefectoDelNegocio(tx, data.venueId!, terminal.type)
          // Conditional write rejects concurrent moves and retains the caller's tenant scope.
          const updated = await tx.terminal.update({
            where: { ...scopedTerminalWhere(terminalId, scope), venueId: fromVenueId },
            data: {
              ...(!deferMove && { venueId: data.venueId!, assignedMerchantIds: data.assignedMerchantIds ?? [] }),
              ...(caja && { cashRegisterId: caja.cashRegisterId, sinCaja: caja.sinCaja }),
              ...(data.name !== undefined && { name: data.name }),
              ...(data.model !== undefined && { model: data.model }),
              ...(data.status && { status: data.status as TerminalStatus }),
              ...(activa ? { activatedAt: new Date(), activatedBy: actor?.staffId ?? null } : {}),
            },
            include: { venue: { select: { id: true, name: true, slug: true } } },
          })
          if (data.assignedMerchantIds?.length) {
            const active = await tx.merchantAccount.findMany({
              where: { id: { in: data.assignedMerchantIds }, active: true },
              take: data.assignedMerchantIds.length,
              select: { id: true },
            })
            if (active.length !== data.assignedMerchantIds.length) throw new BadRequestError('Los merchants deben existir y estar activos.')
            await assertMerchantsTerminalCompatible(terminalId, data.assignedMerchantIds, tx, data.venueId!)
          }
          const pending = await tx.tpvCommandQueue.findFirst({
            where: {
              terminalId,
              ...migrationCommandWhere(),
            },
          })
          if (pending && !deviceReboundAfter(pending, terminal.commandSessionId)) {
            throw new ConflictError('Hay un borrado pendiente. Resuélvelo antes de migrar.')
          }
          const createdConfig = migrationOptions?.paymentConfig
            ? await tx.venuePaymentConfig.create({ data: { ...migrationOptions.paymentConfig, venueId: data.venueId! } })
            : null
          const queued = await tpvCommandQueueService.queueCommand(
            {
              terminalId,
              venueId: deferMove ? fromVenueId : data.venueId!,
              ...(deferMove && {
                migrationIntent: {
                  toVenueId: data.venueId!,
                  assignedMerchantIds: data.assignedMerchantIds ?? [],
                  ...(scope && 'organizationId' in scope && { organizationId: scope.organizationId }),
                },
              }),
              commandType: 'FACTORY_RESET',
              priority: 'CRITICAL',
              requestedBy: actor?.staffId ?? 'system',
              requestedByName: actor?.staffName,
              source: 'DASHBOARD',
              expiresAt: new Date(Date.now() + MIGRATION_WIPE_TTL_MS),
              payload: {
                migration: {
                  fromVenueId,
                  previousMerchantIds: terminal.assignedMerchantIds ?? [],
                  toVenueId: data.venueId!,
                  ...(createdConfig && { createdVenuePaymentConfigId: createdConfig.id }),
                },
              },
            },
            tx,
          )
          // hz:de3ca3e4:D1 (salida A, S1): con protocolo viejo la terminal cambia de sucursal y de caja AQUÍ; el número de las cajas de
          // las DOS sucursales sube como última escritura, en orden fijo (igual que la mudanza diferida y la reversión).
          if (!deferMove) for (const sucursal of [...new Set([fromVenueId, data.venueId!])].sort()) await subirVersionDeCajas(tx, sucursal)
          return { ...updated, migrationCommandId: queued.commandId, createdPaymentConfigId: createdConfig?.id }
        }),
      'La terminal cambió de sucursal. Actualiza y vuelve a validar.',
    )
    // Después del commit: antes, un cálculo concurrente de la ficha podría leer el diseño todavía sin borrar.
    if (!deferMove) invalidateCustomerDisplayCache(terminalId)
    // Codex plan r3 #1: la foto de las cajas guardada todavía trae a la terminal en su sucursal y su caja de antes.
    if (!deferMove) for (const v of [fromVenueId, data.venueId!]) olvidarCajasAbiertas(v)
    await logAction({
      staffId: actor?.staffId ?? null,
      venueId: moved.venueId,
      action: deferMove ? 'TERMINAL_MIGRATION_QUEUED' : 'TERMINAL_UPDATED',
      entity: 'Terminal',
      entityId: terminalId,
      data: {
        requestedVenueId: data.venueId,
        updatedFields: [
          'venueId',
          'assignedMerchantIds',
          ...(['name', 'model', 'status'] as const).filter(field => data[field] !== undefined),
        ],
        venue: { before: fromVenueId, after: moved.venueId },
        assignedMerchantIds: { before: terminal.assignedMerchantIds, after: moved.assignedMerchantIds },
        commandId: moved.migrationCommandId,
      },
      ipAddress: actor?.ipAddress,
      userAgent: actor?.userAgent,
    })
    if (moved.createdPaymentConfigId) {
      await logAction({
        staffId: actor?.staffId ?? null,
        venueId: data.venueId!,
        action: 'VENUE_PAYMENT_CONFIG_CREATED',
        entity: 'VenuePaymentConfig',
        entityId: moved.createdPaymentConfigId,
        data: { source: 'TERMINAL_MIGRATION', terminalId, fromVenueId },
      })
    }
    // The transactional queue cannot notify until the venue intent has committed.
    if (deferMove) {
      broadcastTpvCommand(terminal.serialNumber || terminalId, fromVenueId, {
        type: 'FACTORY_RESET',
        requestedBy: actor?.staffId ?? 'system',
        commandId: moved.migrationCommandId,
        payload: { _deliveryProtocol: 2 },
      })
    }
    broadcastSuperadminTerminalUpdate(terminalId)
    return moved
  }

  // Update terminal (scoped to the organization when the org dashboard calls; see `scope`)
  const updatedTerminal = await writeTerminalStatus(
    scopedTerminalWhere(terminalId, scope),
    data.status,
    esSuperadmin,
    where =>
      prisma.terminal.update({
        where,
        data: {
          ...(data.name && { name: data.name }),
          ...(data.status && { status: data.status as any }),
          // A superadmin setting a terminal to ACTIVE that was never activated
          // counts as activation — stamp activatedAt (and activatedBy) so the
          // heartbeat/login/payment layers treat it as a real activated terminal.
          // Without this the terminal logs "Heartbeat from unactivated terminal"
          // and login/payment endpoints stay blocked even though status=ACTIVE.
          ...(activa ? { activatedAt: new Date(), activatedBy: actor?.staffId ?? null } : {}),
          ...(data.assignedMerchantIds !== undefined ? { assignedMerchantIds: data.assignedMerchantIds } : {}),
          ...(data.brand && { brand: data.brand }),
          ...(data.model && { model: data.model }),
        },
        include: {
          venue: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },
        },
      }),
    'Terminal not found',
  )

  const updatedFields: string[] = []
  for (const f of ['name', 'status', 'brand', 'model'] as const) {
    if (data[f] !== undefined) updatedFields.push(f)
  }
  if (activa) updatedFields.push('activatedAt')
  const merchantsChanged = data.assignedMerchantIds !== undefined
  if (merchantsChanged) updatedFields.push('assignedMerchantIds')

  await logAction({
    staffId: actor?.staffId ?? null,
    venueId: updatedTerminal.venueId,
    action: 'TERMINAL_UPDATED',
    entity: 'Terminal',
    entityId: terminalId,
    data: {
      updatedFields,
      ...(merchantsChanged && {
        assignedMerchantIds: { before: terminal.assignedMerchantIds, after: updatedTerminal.assignedMerchantIds },
      }),
    },
    ipAddress: actor?.ipAddress,
    userAgent: actor?.userAgent,
  })

  logger.info(`Terminal ${terminalId} updated successfully`)

  broadcastSuperadminTerminalUpdate(terminalId)
  return updatedTerminal
}

/**
 * Generate Activation Code for Terminal (Wrapper)
 *
 * Generates a 6-character activation code for a terminal.
 *
 * @param terminalId Terminal ID (CUID)
 * @param staffId Staff ID who is generating the code
 * @returns Activation code data
 */
export async function generateActivationCodeForTerminal(terminalId: string, staffId: string, scope?: TerminalWriteScope) {
  logger.info(`Generating activation code for terminal ${terminalId} by staff ${staffId}`)

  return generateActivationCodeUtil(terminalId, staffId, scope)
}

/**
 * Delete Terminal
 *
 * Deletes a terminal (only if not activated or RETIRED status). La serie de una RETIRED queda bloqueada (hz:7d798c6d:D7).
 *
 * @param terminalId Terminal ID (CUID)
 */
export async function deleteTerminal(terminalId: string, actor?: TerminalActor, scope?: TerminalWriteScope) {
  logger.info(`Deleting terminal: ${terminalId}`)

  const terminal = await prisma.terminal.findUnique({
    where: { id: terminalId },
  })

  if (!terminal) {
    throw new NotFoundError('Terminal not found')
  }

  const isPosDevice =
    terminal.selfRegistered || terminal.type === 'POS_ANDROID' || terminal.type === 'POS_IOS' || terminal.type === 'POS_DESKTOP'
  if (isPosDevice) {
    throw new ConflictError(
      `No se puede eliminar un dispositivo POS: se perdería su historial.${comoDarDeBaja(terminal.status)}`,
      'POS_DEVICE_MUST_BE_RETIRED',
    )
  }

  // Prevent deletion of ACTIVE terminals (must be retired first)
  if (terminal.status === 'ACTIVE' && terminal.activatedAt) {
    throw new BadRequestError(`Esta terminal está activa y no se puede eliminar.${comoDarDeBaja(terminal.status)}`)
  }

  // Acotado a la organización cuando llama su dashboard: si la terminal pasó a otra en medio, 404 (ver `updateTerminal`).
  await deleteScopedTerminal(
    // La regla de arriba, otra vez al borrar: pudieron activarla en medio.
    tx =>
      tx.terminal.delete({
        where: { ...scopedTerminalWhere(terminalId, scope), NOT: { status: 'ACTIVE', activatedAt: { not: null } } },
      }),
    actor?.staffId,
    'La terminal cambió mientras se eliminaba. Actualiza y vuelve a intentarlo.',
  )

  logger.info(`Terminal ${terminalId} deleted successfully`)

  await logAction({
    staffId: actor?.staffId ?? null,
    venueId: terminal.venueId,
    action: 'TERMINAL_DELETED',
    entity: 'Terminal',
    entityId: terminalId,
    data: {
      serialNumber: terminal.serialNumber,
      name: terminal.name,
      assignedMerchantIds: terminal.assignedMerchantIds,
    },
    ipAddress: actor?.ipAddress,
    userAgent: actor?.userAgent,
  })

  return { success: true }
}

/** ¿Se puede activar? Se pregunta al leerla y otra vez si la escritura no la encontró: ya cambió, y se dice qué pasó. */
function exigirActivable<T extends { status: TerminalStatus; activatedAt: Date | null }>(terminal: T | null): asserts terminal is T {
  if (!terminal) throw new NotFoundError('Terminal not found')
  // Va primero: a una retirada no se le pide encenderla ni conectarla.
  if (terminal.status === 'RETIRED') throw new BadRequestError(TERMINAL_RETIRADA)
  if (terminal.activatedAt) throw new BadRequestError('Esta terminal ya está activada.')
}

/**
 * Activa a distancia, sin código, una terminal sin activar, aunque nunca se haya encendido (hz:4c6cc82a:D6). La llaman el SUPERADMIN y
 * Mi Organización.
 *
 * La activa aquí y no con un comando: sin activar, la app no late ni pide comandos, así que la orden nunca le llegaba. Lo que sí hace es
 * preguntar `activation-status` al arrancar y cada 10 s desde «Activar Terminal»: al ver que ya está activada guarda su sucursal y pasa
 * al PIN. El renglón del comando se guarda ya cerrado, para el historial; nada queda pendiente.
 *
 * @param terminalId Terminal ID (CUID)
 * @param staffId Quién la activa
 */
export async function sendRemoteActivation(terminalId: string, staffId: string) {
  const terminal = await prisma.terminal.findUnique({
    where: { id: terminalId },
    include: { venue: { select: { id: true, name: true, slug: true, timezone: true } } },
  })
  exigirActivable(terminal)
  if (!terminal.serialNumber) {
    throw new BadRequestError('Esta terminal no tiene número de serie, y sin él no se puede activar a distancia.')
  }
  assertDeviceActionSupported(terminal, { kind: 'REMOTE_COMMAND', commandType: 'REMOTE_ACTIVATE' })

  // Una que nunca se ha activado no late, pero sí pregunta si ya lo está. Sólo decide qué se le dice a quien la activa.
  const ultimoContacto = Math.max(terminal.lastHeartbeat?.getTime() ?? 0, terminal.lastActivationStatusCheckAt?.getTime() ?? 0)
  const terminalOnline = ultimoContacto > Date.now() - 2 * 60 * 1000

  const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } })
  const ahora = new Date()

  const comando = await prisma.$transaction(async tx => {
    // Primero los comandos y luego la terminal, como el acuse: en otro orden, los dos se esperarían. Uno viejo la reiniciaría a media
    // venta. El que la terminal ya empezó no se puede cancelar: termina, y su acuse no cambia a una ya activada (`siElComandoPuede`).
    const viejos = await tx.tpvCommandQueue.findMany({
      where: { terminalId, commandType: 'REMOTE_ACTIVATE', status: { in: AUN_POR_ENTREGAR_O_EJECUTAR } },
      select: { id: true, payload: true },
      orderBy: { id: 'asc' },
      take: 20,
    })
    for (const { id, payload } of viejos) {
      await tx.tpvCommandQueue.updateMany({
        where: { id, status: { in: estadosCancelables(payload) } },
        data: { status: 'CANCELLED', resultMessage: 'La terminal ya se activó sin esta orden.' },
      })
    }
    const activada = await tx.terminal.updateMany({
      where: { id: terminalId, venueId: terminal.venueId, ...siElComandoPuede('REMOTE_ACTIVATE') },
      data: {
        status: 'ACTIVE',
        activatedAt: ahora,
        activatedBy: staffId,
        activationCode: null,
        activationCodeExpiry: null,
        activationAttempts: 0,
      },
    })
    if (activada.count !== 1) {
      exigirActivable(await tx.terminal.findUnique({ where: { id: terminalId } }))
      throw new ConflictError('La terminal cambió de sucursal. Actualiza y vuelve a intentarlo.')
    }
    // Ya con el candado de la terminal, el mismo que toma la migración: una que empiece a la vez se ve aquí, o espera a que esto termine.
    await exigirSinMigracionEnCurso(terminalId, terminal.venueId, tx)
    return tx.tpvCommandQueue.create({
      data: {
        terminalId,
        venueId: terminal.venueId,
        commandType: 'REMOTE_ACTIVATE',
        priority: 'HIGH',
        status: 'COMPLETED',
        resultStatus: 'SUCCESS',
        resultMessage: 'Se activó a distancia, sin código.',
        executedAt: ahora,
        requestedBy: staffId,
        requestedByName: staff ? `${staff.firstName} ${staff.lastName}`.trim() : 'SUPERADMIN',
      },
    })
  })

  // hz:ca1aa9d3:D1: la activación a distancia (SUPERADMIN y panel de la organización) queda en la bitácora del dueño,
  // con el mismo asiento que las demás órdenes a una terminal.
  void logAction({
    staffId,
    venueId: terminal.venueId,
    action: 'COMMAND_SENT',
    entity: 'Terminal',
    entityId: terminal.id,
    data: { command: 'REMOTE_ACTIVATE' },
  })
  broadcastTpvStatusUpdate(terminal.id, terminal.venueId, { status: TerminalStatus.ACTIVE })
  broadcastSuperadminTerminalUpdate(terminal.id)
  logger.info(`Terminal ${terminalId} activated remotely by staff ${staffId}`)

  return {
    commandId: comando.id,
    correlationId: comando.correlationId,
    status: comando.status,
    queued: false,
    terminalOnline,
    // Al pasar sola desde «Activar Terminal», la app no recarga sus cuentas para tarjeta; al abrirla de nuevo, sí.
    message: terminalOnline
      ? 'Terminal activada. Si está en «Activar Terminal», pide el PIN sola en unos segundos. Si «Tarjeta» sale apagada, cierra la app y vuelve a abrirla.'
      : 'Terminal activada. En cuanto se encienda con internet, pide el PIN.',
    expiresAt: null,
    terminal: {
      id: terminal.id,
      name: terminal.name,
      serialNumber: terminal.serialNumber,
      venue: terminal.venue,
    },
  }
}
