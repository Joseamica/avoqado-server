import { broadcastSuperadminTerminalUpdate } from '../../communication/sockets'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from '../../errors/AppError'
import crypto from 'crypto'
import { newCommandCredential } from '../tpv/command-credential.service'
import {
  TERMINAL_RETIRADA,
  type TerminalWriteScope,
  scopedTerminalWhere,
  serieBloqueada,
  writeScopedTerminal,
} from '../shared/terminalScopedWrites'

/**
 * Toggle the "AVQD-" prefix the Android TPV client always sends (see
 * src/utils/terminalSerial.ts). Used as a fallback lookup so a terminal
 * registered with/without the prefix by mistake still resolves.
 */
function toggleAvqdPrefix(serialNumber: string): string {
  return serialNumber.toUpperCase().startsWith('AVQD-') ? serialNumber.slice(5) : `AVQD-${serialNumber}`
}

/**
 * Generate Activation Code for Terminal
 *
 * Similar to Square POS device activation flow.
 * Returns a 6-character alphanumeric code good for at least 7 days. In the venue and organization dashboards «Activar» shows
 * the current code while it still works: a terminal bought online already had it emailed, and a new one on every tap silently
 * killed it (hz:710814b0:D7). Without a scope (superadmin, «Regenerar código») it is always a new one.
 *
 * Scoped: the URL-scoped dashboard route passes `{ venueId }` and the organization dashboard passes
 * `{ organizationId }`, so a user cannot generate activation codes for terminals outside their scope. The
 * terminal is read AND written with that scope: if it moves out of it in between, the write fails with a
 * 404 instead of handing out a code for another business's terminal (Codex audit, round 4, 2026-09-17).
 * The superadmin and internal callers omit it.
 *
 * @param terminalId Terminal ID (CUID)
 * @param staffId Staff ID who is generating the code
 * @param scope Venue or organization of the caller (optional for superadmin/internal callers)
 * @returns Activation code, expiry info
 */
export async function generateActivationCode(terminalId: string, staffId: string, scope?: TerminalWriteScope) {
  logger.info(`Generating activation code for terminal ${terminalId} by staff ${staffId}`)

  // Verify terminal exists (and belongs to the caller's scope)
  const terminal = await prisma.terminal.findFirst({
    where: scopedTerminalWhere(terminalId, scope),
    include: {
      venue: {
        select: { id: true, name: true },
      },
    },
    omit: { activationCode: false },
  })

  if (!terminal) {
    throw new NotFoundError('Terminal not found in this venue')
  }

  // The terminal would reject it: `activateTerminal` blocks RETIRED (stolen devices). Say so instead of handing out a dead code.
  if (terminal.status === 'RETIRED') {
    throw new BadRequestError(TERMINAL_RETIRADA)
  }

  // Prevent generating code for already activated terminals
  if (terminal.activatedAt) {
    throw new BadRequestError('Esta terminal ya está activada. Para volver a activarla, primero desactívala o escríbenos a soporte.')
  }

  const now = new Date()
  let expiryDate = new Date(now)
  expiryDate.setUTCDate(expiryDate.getUTCDate() + 7)

  // Same conditions under which `activateTerminal` accepts it. A terminal locked by failed attempts gets a new code.
  const current = terminal.activationCodeExpiry
  const stillWorks = !!scope && !!terminal.activationCode && terminal.activationAttempts < 5 && (!current || current > now)
  // Format: A3F9K2 (36^6 = 2.1 billion combinations)
  const code = stillWorks ? terminal.activationCode! : generateSecureCode(6)
  if (stillWorks && current && current > expiryDate) expiryDate = current

  // Update terminal with activation code, under the same scope it was read with
  await writeScopedTerminal(
    () =>
      prisma.terminal.update({
        where: scopedTerminalWhere(terminalId, scope),
        data: {
          activationCode: code,
          activationCodeExpiry: expiryDate,
          activatedBy: staffId,
          activationAttempts: 0, // Reset attempts counter
          lastActivationAttempt: null,
        },
      }),
    'Terminal not found in this venue',
  )

  logger.info(`Activation code generated for terminal ${terminalId} (expires: ${expiryDate.toISOString()})`)

  return {
    activationCode: code,
    expiresAt: expiryDate.toISOString(),
    expiresIn: Math.round((expiryDate.getTime() - now.getTime()) / 1000),
    terminalId: terminal.id,
    serialNumber: terminal.serialNumber,
    venueName: terminal.venue.name,
  }
}

/**
 * Activate Terminal with Activation Code
 *
 * Validates activation code and marks terminal as activated.
 * Implements anti-brute force protection (max 5 attempts).
 *
 * @param serialNumber Device serial number (e.g., AVQD-1A2B3C4D5E6F)
 * @param activationCode 6-char alphanumeric code (case-insensitive)
 * @returns venueId, terminalId, venue info
 */
export async function activateTerminal(serialNumber: string, activationCode: string) {
  logger.info(`Terminal activation attempt: serial=${serialNumber}`)

  // Find terminal by serial number (case-insensitive)
  // ✅ CASE-INSENSITIVE: Android may send lowercase, DB stores uppercase
  const conSuCodigo = {
    include: { venue: { select: { id: true, name: true, slug: true } } },
    omit: { activationCode: false },
  } as const
  let terminal = await prisma.terminal.findFirst({
    where: {
      serialNumber: {
        equals: serialNumber,
        mode: 'insensitive', // Case-insensitive matching
      },
    },
    ...conSuCodigo,
  })

  // Fallback: tolerate a stored serial that's missing/has the "AVQD-" prefix
  // the device always sends (e.g. registered by hand from the printed serial)
  if (!terminal) {
    terminal = await prisma.terminal.findFirst({
      where: {
        serialNumber: {
          equals: toggleAvqdPrefix(serialNumber),
          mode: 'insensitive',
        },
      },
      ...conSuCodigo,
    })
  }

  // hz:7d798c6d:D7: borrada estando retirada contesta igual que retirada
  if (!terminal && !(await serieBloqueada(serialNumber))) {
    throw new NotFoundError('Terminal not registered. Contact your administrator.')
  }

  // 🚨 SECURITY: Block activation of RETIRED terminals (stolen devices)
  // RETIRED terminals must be manually un-retired by SUPERADMIN before activation
  if (!terminal || terminal.status === 'RETIRED') {
    logger.error(`Activation attempt blocked for RETIRED terminal ${serialNumber} - possible stolen device`)
    throw new UnauthorizedError('Terminal has been retired and cannot be activated. Contact support.')
  }

  // Check if already activated
  if (terminal.activatedAt) {
    logger.warn(`Terminal ${serialNumber} already activated - returning activation data for re-sync`)

    // ✅ Return activation data instead of error
    // This handles app reinstalls / data clears gracefully
    // Android needs venueId to proceed to login screen

    // IMPORTANT: Reactivate terminal if status is INACTIVE (but NOT RETIRED)
    // This handles the case where terminal went offline temporarily
    // 🚨 SECURITY: Never auto-reactivate RETIRED terminals
    // 🚨 SECURITY: Nor MAINTENANCE — this path is public and asks for no code (only the printed serial); leaving
    // maintenance is the owner's EXIT_MAINTENANCE command, the same rule the heartbeat follows (tpv-health.service).
    if (terminal.status === 'INACTIVE') {
      // Guarded write: if the owner saved MAINTENANCE after our read, that wins (Codex r1 P2).
      const { count } = await prisma.terminal.updateMany({
        where: { id: terminal.id, status: 'INACTIVE' },
        data: { status: 'ACTIVE' },
      })
      if (count === 1) logger.info(`Terminal ${serialNumber} status updated from ${terminal.status} to ACTIVE`)
    }

    return {
      venueId: terminal.venueId,
      terminalId: terminal.id,
      venueName: terminal.venue.name,
      venueSlug: terminal.venue.slug,
      activatedAt: terminal.activatedAt.toISOString(),
    }
  }

  // Anti-brute force: Check if locked (>5 failed attempts)
  if (terminal.activationAttempts >= 5) {
    logger.warn(`Terminal ${serialNumber} locked due to too many failed attempts`)
    throw new UnauthorizedError('Terminal locked due to too many failed activation attempts. Contact support.')
  }

  // Check if activation code exists
  if (!terminal.activationCode) {
    throw new BadRequestError('No activation code generated for this terminal. Contact administrator.')
  }

  // Check if code expired (>7 days)
  if (terminal.activationCodeExpiry && new Date() > terminal.activationCodeExpiry) {
    logger.warn(`Activation code expired for terminal ${serialNumber}`)
    throw new BadRequestError('Activation code expired. Request a new code from administrator.')
  }

  // Validate activation code (case-insensitive)
  const isCodeValid = terminal.activationCode.toUpperCase() === activationCode.toUpperCase()

  if (!isCodeValid) {
    // Increment failed attempts
    await prisma.terminal.update({
      where: { id: terminal.id },
      data: {
        activationAttempts: terminal.activationAttempts + 1,
        lastActivationAttempt: new Date(),
      },
    })

    const remainingAttempts = 5 - (terminal.activationAttempts + 1)
    logger.warn(`Invalid activation code for terminal ${serialNumber}. Attempts remaining: ${remainingAttempts}`)

    throw new UnauthorizedError(`Invalid activation code. ${remainingAttempts} attempt(s) remaining before lockout.`)
  }

  const credential = newCommandCredential()
  // Compare-and-set consumes the proof once; concurrent requests cannot rotate the credential.
  const activatedAt = new Date()
  const consumed = await prisma.terminal.updateMany({
    where: {
      id: terminal.id,
      venueId: terminal.venueId,
      activationCode: terminal.activationCode,
      activatedAt: null,
      status: terminal.status,
      activationAttempts: { lt: 5 },
      OR: [{ activationCodeExpiry: null }, { activationCodeExpiry: { gt: activatedAt } }],
    },
    data: {
      commandTokenHash: credential.hash,
      activatedAt,
      status: 'ACTIVE', // Change from INACTIVE to ACTIVE
      activationCode: null, // Clear code (single-use)
      activationCodeExpiry: null,
      activationAttempts: 0, // Reset counter
      lastActivationAttempt: new Date(),
    },
  })

  if (consumed.count !== 1) throw new ConflictError('Activation changed; retry with the current code.')

  logger.info(`Terminal ${serialNumber} activated successfully for venue ${terminal.venue.name}`)

  return {
    venueId: terminal.venueId,
    terminalId: terminal.id,
    venueName: terminal.venue.name,
    venueSlug: terminal.venue.slug,
    activatedAt: activatedAt.toISOString(),
    commandToken: credential.token,
  }
}

/**
 * Check Terminal Activation Status
 *
 * Returns activation status for a terminal by serial number.
 * Used by SplashScreen to verify backend activation before routing.
 *
 * @param serialNumber Device serial number (e.g., AVQD-1A2B3C4D5E6F)
 * @returns Activation status, venueId if activated
 */
export async function checkTerminalActivationStatus(serialNumber: string) {
  logger.info(`Checking activation status for terminal: ${serialNumber}`)

  // Find terminal by serial number (case-insensitive)
  const terminalSelect = {
    id: true,
    serialNumber: true,
    status: true,
    activatedAt: true,
    venueId: true,
    venue: {
      select: {
        id: true,
        name: true,
        slug: true,
      },
    },
  } as const
  let terminal = await prisma.terminal.findFirst({
    where: {
      serialNumber: {
        equals: serialNumber,
        mode: 'insensitive', // Case-insensitive matching
      },
    },
    select: terminalSelect,
  })

  // Fallback: tolerate a stored serial that's missing/has the "AVQD-" prefix
  // the device always sends (e.g. registered by hand from the printed serial)
  if (!terminal) {
    terminal = await prisma.terminal.findFirst({
      where: {
        serialNumber: {
          equals: toggleAvqdPrefix(serialNumber),
          mode: 'insensitive',
        },
      },
      select: terminalSelect,
    })
  }

  const retirada = {
    isActivated: false, // Force re-activation (won't succeed due to RETIRED check)
    status: 'RETIRED' as const,
    venueId: null,
    message: 'Terminal ha sido desactivado. Contacta soporte.',
  }

  if (!terminal) {
    // hz:7d798c6d:D7: borrada estando retirada contesta igual que retirada
    if (await serieBloqueada(serialNumber)) return retirada
    logger.warn(`Terminal not found for serial: ${serialNumber}`)
    throw new NotFoundError('Terminal no registrado. Contacta a tu administrador.')
  }

  // Activation contact after boot/reopen is useful to migration observers, but
  // does not prove a wipe completed. Stamp it without blocking the response.
  void prisma.terminal
    .update({ where: { id: terminal.id }, data: { lastActivationStatusCheckAt: new Date() } })
    .then(() => broadcastSuperadminTerminalUpdate(terminal.id))
    .catch(err => logger.warn(`Failed to stamp lastActivationStatusCheckAt for ${terminal.id}: ${err}`))

  // Check if activated
  const isActivated = terminal.activatedAt !== null

  // 🚨 SECURITY: Return RETIRED status to force logout
  if (terminal.status === 'RETIRED') {
    logger.warn(`Activation check for RETIRED terminal ${serialNumber}`)
    return retirada
  }

  if (!isActivated) {
    logger.info(`Terminal ${serialNumber} not activated (activatedAt is NULL)`)
    return {
      isActivated: false,
      status: terminal.status,
      venueId: null,
      message: 'Terminal no activado. Por favor, ingresa el código de activación.',
    }
  }

  // ✅ Terminal is activated
  logger.info(`Terminal ${serialNumber} is activated (activatedAt: ${terminal.activatedAt})`)
  return {
    isActivated: true,
    status: terminal.status,
    venueId: terminal.venueId,
    venueName: terminal.venue.name,
    venueSlug: terminal.venue.slug,
    activatedAt: terminal.activatedAt!.toISOString(), // Safe: checked isActivated above
  }
}

/**
 * Generate secure alphanumeric code
 * @param length Code length (default: 6)
 * @returns Uppercase alphanumeric code
 */
export function generateSecureCode(length: number = 6): string {
  const charset = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // Exclude confusing chars (0,O,1,I)
  let code = ''

  // Use crypto.randomBytes for cryptographically secure randomness
  const randomBytes = crypto.randomBytes(length)

  for (let i = 0; i < length; i++) {
    const randomIndex = randomBytes[i] % charset.length
    code += charset[randomIndex]
  }

  return code
}
