/**
 * Mobile Auth Service
 *
 * Authentication services for mobile apps (iOS, Android).
 * Includes:
 * - Email/password login with tokens in response body
 * - Token refresh
 * - Passkey (WebAuthn) authentication for passwordless login
 */

import { AuthMethod, StaffRole, type Prisma, type VenueStatus, type Session } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import crypto from 'crypto'
import { AuthenticationError, BadRequestError, ForbiddenError } from '../../errors/AppError'
import * as jwtService from '../../jwt.service'
import { resolveUserRoleForVenue } from '@/middlewares/checkPermission.middleware'
import { SIN_ACCESO_A_LA_SUCURSAL } from '@/middlewares/sinAccesoALaSucursal'
import { superadminSinSesion } from '@/services/access/sesionDeSuperadmin'
import { esCorreoDemo } from '@/services/demo/candadoDemo'
import { activarSiPendiente, codigoDeSesionCerrada, createSession, motivoDelCierre, revokeSession } from '@/services/auth/session.service'
import { huellaDeContrasena } from '@/services/onboarding/boletoDeAlta'
import { comprobarContrasena } from '@/services/auth/comprobarContrasena'
import { invalidateSession } from '@/services/auth/sessionCache'
import socketManager from '@/communication/sockets/managers/socketManager'
import { leerRefreshDelPos } from '@/services/auth/refreshDelPos'
import { issueGrant, rotateGrant } from '@/services/auth/refreshGrant.service'
import { marcaDeCostos } from '../../lib/costosOcultos'
import { resolveStaffVenuePermissions } from '../../lib/resolveEffectivePermissions'
import { SELECT_FILA_DE_ROL } from '../../lib/permisosDelRol'
import { OPERATIONAL_VENUE_STATUSES, venueStatusMessage } from '../../lib/venueStatus.constants'
import { ALTA_DEL_ASISTENTE, ALTA_SIN_TERMINAR, altaSinTerminar, type VenueConAlta } from './altaSinTerminar'
import { mensajeDeCorte, motivoDeSesionInvalidada } from '../../utils/passwordChangeGuard'
import { getRoleDisplayNamesForVenues } from '../dashboard/venueRoleConfig.dashboard.service'
import { logAction } from '../dashboard/activity-log.service'
import logger from '@/config/logger'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server'

// ============================================================================
// REFRESH GRANTS (Parte A — sesiones revocables, Task 10)
// ============================================================================

// Misma regla de duración que `jwtService.generateRefreshToken` (7 días normal, 90 días
// con "recordarme"). Se duplica aquí a propósito en vez de decodificar el token recién
// firmado: en los tests unitarios `generateRefreshToken` suele venir mockeado a un string
// fijo que NO es un JWT real, y verificarlo de vuelta reventaría esos tests con un error de
// formato. Si esa duración cambia en jwt.service.ts, cambia también aquí.
const REFRESH_TOKEN_TTL_SECONDS = 604_800
const REFRESH_TOKEN_TTL_SECONDS_REMEMBER_ME = 7_776_000

/**
 * Fecha de vencimiento para sellar `RefreshGrant.expiresAt` al emitir (login) o rotar (refresh) un grant.
 *
 * Exportada para que `switch-user.mobile.service.ts` selle con LA MISMA regla: duplicar el TTL
 * daría dos vencimientos distintos para el mismo tipo de token según por dónde entró la persona.
 */
export function refreshGrantExpiry(rememberMe?: boolean): Date {
  const ttlSeconds = rememberMe ? REFRESH_TOKEN_TTL_SECONDS_REMEMBER_ME : REFRESH_TOKEN_TTL_SECONDS
  return new Date(Date.now() + ttlSeconds * 1000)
}

// ============================================================================
// PASSKEY (WebAuthn) AUTHENTICATION
// ============================================================================

// Una autorización de alta no sirve para entrar ni para otra cuenta.
const challengeStore = new Map<
  string,
  {
    challenge: string
    expiresAt: number
    registration?: { staffId: string; huella: string }
  }
>()

// Relying Party configuration.
// Default MUST match the mobile apps' hardcoded RP (iOS PasskeyManager uses
// "api.avoqado.io") and the AASA served at api.avoqado.io — a mismatch makes
// every assertion fail signature verification (rpIdHash is part of what's signed).
const RP_ID = process.env.PASSKEY_RP_ID || 'api.avoqado.io'
const RP_ORIGIN = process.env.PASSKEY_RP_ORIGIN || 'https://api.avoqado.io'
const RP_NAME = 'Avoqado'

/**
 * Generate a passkey authentication challenge
 * This is the first step in the passkey sign-in flow.
 * The challenge is stored temporarily and must be verified within 5 minutes.
 *
 * @returns { challenge: string } - Base64URL encoded challenge
 */
export async function generatePasskeyChallenge() {
  logger.info('🔐 [PASSKEY] Generating authentication challenge')

  // Get all registered passkeys to allow authentication with any of them
  // For a discoverable credential flow (modal-only), we don't need to specify allowCredentials
  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    // allowCredentials is empty for discoverable credentials (passkeys)
    // The authenticator will show all available credentials for this RP
    allowCredentials: [],
    userVerification: 'preferred',
    timeout: 300000, // 5 minutes
  })

  // Store challenge with expiration (5 minutes)
  const challengeKey = crypto.randomBytes(16).toString('hex')
  challengeStore.set(challengeKey, {
    challenge: options.challenge,
    expiresAt: Date.now() + 5 * 60 * 1000, // 5 minutes
  })

  // Clean up expired challenges periodically
  cleanupExpiredChallenges()

  logger.info(`🔐 [PASSKEY] Challenge generated, key: ${challengeKey.substring(0, 8)}...`)

  return {
    challenge: options.challenge,
    challengeKey, // Client needs to send this back for verification
    rpId: RP_ID,
    timeout: options.timeout,
    userVerification: options.userVerification,
  }
}

/**
 * Verify a passkey assertion and authenticate the user
 * This is the second step in the passkey sign-in flow.
 *
 * @param credential - The WebAuthn credential assertion from the client
 * @param challengeKey - The challenge key returned from generatePasskeyChallenge
 * @param rememberMe - Whether to extend token expiration
 * @returns Login result with tokens and user data
 */
export async function verifyPasskeyAssertion(
  credential: AuthenticationResponseJSON,
  challengeKey?: string,
  rememberMe?: boolean,
  deviceId?: string,
  ipAddress?: string,
) {
  logger.info(`🔐 [PASSKEY] Verifying assertion for credential: ${credential.id.substring(0, 20)}...`)

  // 1. Find the stored challenge
  let expectedChallenge: string | undefined

  if (challengeKey) {
    const storedChallenge = challengeStore.get(challengeKey)
    if (!storedChallenge || storedChallenge.registration) {
      throw new AuthenticationError('Challenge expirado o inválido. Por favor intenta de nuevo.')
    }
    if (Date.now() > storedChallenge.expiresAt) {
      challengeStore.delete(challengeKey)
      throw new AuthenticationError('Challenge expirado. Por favor intenta de nuevo.')
    }
    expectedChallenge = storedChallenge.challenge
    // Delete challenge after use (single-use)
    challengeStore.delete(challengeKey)
  } else {
    // For clients that don't send challengeKey, try to find the most recent unexpired challenge
    // This is less secure but provides backward compatibility
    const now = Date.now()
    for (const [key, value] of challengeStore.entries()) {
      if (!value.registration && value.expiresAt > now) {
        expectedChallenge = value.challenge
        challengeStore.delete(key)
        break
      }
    }
    if (!expectedChallenge) {
      throw new AuthenticationError('No se encontró un challenge válido. Por favor intenta de nuevo.')
    }
  }

  // 2. Find the passkey credential in database
  const passkey = await prisma.staffPasskey.findUnique({
    where: { credentialId: credential.id },
    include: {
      staff: {
        select: {
          id: true,
          email: true,
          emailVerified: true,
          firstName: true,
          lastName: true,
          active: true,
          photoUrl: true,
          phone: true,
          createdAt: true,
          lastLoginAt: true,
          lockedUntil: true,
          venues: {
            where: { active: true },
            include: {
              permissionSet: true,
              venue: {
                select: {
                  id: true,
                  name: true,
                  slug: true,
                  logo: true,
                  type: true,
                  status: true,
                  kycStatus: true,
                  organizationId: true,
                  timezone: true,
                  // hz:ddfcd1d0:D5: el POS guarda por sucursal si es almacén y si vende (sirve sin red).
                  operationalRole: true,
                  salesEnabled: true,
                  organization: ALTA_DEL_ASISTENTE,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!passkey) {
    logger.warn(`🔐 [PASSKEY] Credential not found: ${credential.id.substring(0, 20)}...`)
    throw new AuthenticationError('Passkey no registrado. Por favor usa otro método de autenticación.')
  }

  const staff = passkey.staff

  // 3. Validate staff account status
  if (!staff.active) {
    throw new AuthenticationError('Tu cuenta está desactivada')
  }

  if (!staff.emailVerified) {
    throw new ForbiddenError('Por favor verifica tu email antes de iniciar sesión.')
  }

  if (staff.lockedUntil && new Date() < staff.lockedUntil) {
    const minutesLeft = Math.ceil((staff.lockedUntil.getTime() - Date.now()) / 60000)
    throw new ForbiddenError(`Cuenta bloqueada. Intenta de nuevo en ${minutesLeft} minuto${minutesLeft > 1 ? 's' : ''}.`)
  }

  // 4. Verify the WebAuthn assertion
  try {
    const verification = await verifyAuthenticationResponse({
      response: credential,
      expectedChallenge,
      expectedOrigin: [RP_ORIGIN, 'https://api.avoqado.io', 'https://dashboard.avoqado.io'],
      expectedRPID: RP_ID,
      credential: {
        id: passkey.credentialId,
        publicKey: Buffer.from(passkey.publicKey, 'base64'),
        counter: passkey.counter,
        transports: (passkey.deviceType === 'platform' ? ['internal'] : ['usb', 'ble', 'nfc']) as AuthenticatorTransportFuture[],
      },
    })

    if (!verification.verified) {
      logger.warn(`🔐 [PASSKEY] Verification failed for staff: ${staff.email}`)
      throw new AuthenticationError('Verificación de passkey fallida')
    }

    // 5. Update counter to prevent replay attacks
    await prisma.staffPasskey.update({
      where: { id: passkey.id },
      data: {
        counter: verification.authenticationInfo.newCounter,
        lastUsedAt: new Date(),
      },
    })

    logger.info(`🔐 [PASSKEY] Verification successful for staff: ${staff.email}`)
  } catch (error) {
    if (error instanceof AuthenticationError || error instanceof ForbiddenError) throw error
    logger.error(`🔐 [PASSKEY] Verification error: ${error}`)
    throw new AuthenticationError('Error al verificar el passkey')
  }

  // 6. Check venue access
  staff.venues = await ordenarSucursalesParaEntrar(staff.id, staff.venues, deviceId)
  const selectedVenue = pickOperationalVenueForLogin(staff.venues)

  // 6.1. Crear la Session ANTES de los tokens — su id viaja como `sid` en ambos. El passkey
  // es biometría/PIN del dispositivo, no una contraseña: authMethod queda BIOMETRIC.
  const session = await createSession({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    authMethod: AuthMethod.BIOMETRIC,
    // 🔴 [Auditoría 2026-08-30, P2] Faltaba, y el hueco era silencioso: la tablet SÍ aparece en el
    // registro de terminales, pero «sacar aparato» busca sesiones por `deviceId` y cerraba CERO.
    // Es decir, el dueño tocaba el botón, el dashboard le decía que sí, y la sesión biométrica de
    // la tablet perdida seguía cobrando. Peor que no tener el botón.
    deviceId,
  })

  // 7. Generate tokens (derive orgId from venue)
  const venueOrgId = selectedVenue.venue.organizationId
  // Task 12: mismo criterio que el login por contraseña — este servicio sólo lo usan
  // avoqado-android/avoqado-ios (el POS).
  const accessToken = jwtService.generateAccessToken(staff.id, venueOrgId, selectedVenue.venueId, selectedVenue.role, rememberMe, {
    sid: session.id,
    pos: true,
  })
  const refreshToken = jwtService.generateRefreshToken(staff.id, venueOrgId, rememberMe, selectedVenue.venueId, { sid: session.id })

  // 7.1. Task 10: emitir el PRIMER RefreshGrant de la sesión — sin esto no hay nada que
  // `rotateGrant` pueda rotar en el primer refresco, y ese refresco fallaría como
  // "reutilizado" para toda sesión nacida de un passkey. Una familia nueva por sesión.
  await issueGrant(session.id, crypto.randomUUID(), refreshToken, refreshGrantExpiry(rememberMe))

  // Al terminar, la misma llave debe seguir vigente aunque se haya cambiado la contraseña en paralelo.
  const login = await prisma.staff.updateMany({
    where: { id: staff.id, active: true, passkeys: { some: { id: passkey.id } } },
    data: {
      lastLoginAt: new Date(),
      failedLoginAttempts: 0,
      lockedUntil: null,
    },
  })
  if (!login.count) {
    await revokeSession(session.id, 'passkey_revoked')
    throw new AuthenticationError('Passkey no registrado. Por favor usa otro método de autenticación.')
  }

  // 8.1. Owner-facing access log. `lastLoginAt` only keeps the most recent sign-in: there
  // is no history. Fire-and-forget write that does NOT touch the shape of the response, so
  // there is no contract risk for iOS/Android.
  void logAction({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    action: 'STAFF_LOGIN',
    entity: 'Staff',
    entityId: staff.id,
    data: { source: 'mobile', method: 'passkey', role: selectedVenue.role },
    ipAddress,
  })

  // 9. Fetch custom role permissions
  const venueIds = staff.venues.map(sv => sv.venueId)
  const customRolePermissions = await prisma.venueRolePermission.findMany({
    where: { venueId: { in: venueIds } },
    select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
  })
  const roleDisplayNames = await getRoleDisplayNamesForVenues(staff.venues.map(sv => ({ venueId: sv.venueId, role: sv.role })))

  // 10. Format response (same structure as email login)
  const sanitizedStaff = {
    id: staff.id,
    email: staff.email,
    firstName: staff.firstName,
    lastName: staff.lastName,
    organizationId: venueOrgId,
    photoUrl: staff.photoUrl,
    phone: staff.phone,
    createdAt: staff.createdAt,
    lastLogin: staff.lastLoginAt,
    venues: staff.venues
      .filter(sv => !altaSinTerminar(sv.venue))
      .map(sv => {
        const customPerms = customRolePermissions.find(crp => crp.venueId === sv.venueId && crp.role === sv.role)
        const permissions = resolveStaffVenuePermissions(sv, customPerms)

        return {
          id: sv.venue.id,
          name: sv.venue.name,
          slug: sv.venue.slug,
          logo: sv.venue.logo,
          type: sv.venue.type,
          role: sv.role,
          roleDisplayName: roleDisplayNames.get(`${sv.venueId}:${sv.role}`),
          status: sv.venue.status,
          kycStatus: sv.venue.kycStatus,
          timezone: sv.venue.timezone,
          // hz:ddfcd1d0:D5 (campos nuevos, opcionales): una app vieja los ignora.
          operationalRole: sv.venue.operationalRole,
          salesEnabled: vendeAhora(sv.venue),
          permissions,
          ...marcaDeCostos(permissions),
          // Esta lista es la efectiva de ESTE servidor e incluye los permisos nuevos (las apps la distinguen de una guardada vieja).
          permisosVigentes: true,
        }
      }),
  }

  logger.info(`🔐 [PASSKEY] Login successful for staff: ${staff.email}`)

  return {
    accessToken,
    refreshToken,
    staff: sanitizedStaff,
    // Interno (el controlador no lo manda): la sucursal de la sesión, para dar de alta el aparato al entrar.
    selectedVenueId: selectedVenue.venueId,
  }
}

/**
 * Clean up expired challenges from memory
 */
function cleanupExpiredChallenges() {
  const now = Date.now()
  for (const [key, value] of challengeStore.entries()) {
    if (value.expiresAt < now) {
      challengeStore.delete(key)
    }
  }
}

// ============================================================================
// PASSKEY (WebAuthn) REGISTRATION
// ============================================================================

/**
 * Generate passkey registration options for the authenticated staff member.
 * First step of creating a passkey on a device. The staff must already be
 * logged in (email/password) — a passkey is an additional credential, not
 * an account.
 */
export async function generatePasskeyRegistrationOptions(staffId: string, password: unknown, venueId: string | null = null) {
  if (typeof password !== 'string' || !password) {
    throw new BadRequestError('Confirma tu contraseña para registrar la llave de acceso.')
  }
  const staff = await prisma.staff.findUnique({
    where: { id: staffId },
    select: { id: true, email: true, firstName: true, lastName: true, active: true, password: true, lockedUntil: true },
  })
  if (!staff || !staff.active) {
    throw new AuthenticationError('Cuenta no válida')
  }

  if (
    !staff.password ||
    !(await comprobarContrasena({ id: staffId, password: staff.password, lockedUntil: staff.lockedUntil }, password, venueId))
  ) {
    throw new BadRequestError('Verifica tu contraseña para registrar la llave de acceso.')
  }

  // Exclude already-registered credentials so the authenticator doesn't
  // offer to create a duplicate on the same device.
  const existing = await prisma.staffPasskey.findMany({
    where: { staffId },
    select: { credentialId: true, deviceType: true },
  })

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
    userName: staff.email,
    userDisplayName: [staff.firstName, staff.lastName].filter(Boolean).join(' ') || staff.email,
    // Stable user handle so assertions map back to the same account
    userID: Buffer.from(staff.id, 'utf8'),
    attestationType: 'none',
    excludeCredentials: existing.map(c => ({
      id: c.credentialId,
      transports: (c.deviceType === 'platform' ? ['internal'] : ['usb', 'ble', 'nfc']) as AuthenticatorTransportFuture[],
    })),
    authenticatorSelection: {
      residentKey: 'required', // discoverable credential — required for the login flow (empty allowCredentials)
      userVerification: 'preferred',
    },
    timeout: 300000,
  })

  const challengeKey = crypto.randomBytes(16).toString('hex')
  challengeStore.set(challengeKey, {
    challenge: options.challenge,
    registration: { staffId, huella: huellaDeContrasena(staff.password) },
    expiresAt: Date.now() + 5 * 60 * 1000,
  })
  cleanupExpiredChallenges()

  logger.info(`🔐 [PASSKEY] Registration options generated for staff: ${staff.email}`)

  return {
    challenge: options.challenge,
    challengeKey,
    rpId: RP_ID,
    userId: options.user.id, // base64url user handle the authenticator must store
    userName: staff.email,
    timeout: options.timeout,
  }
}

/**
 * Verify a passkey registration (attestation) and persist the credential.
 * Second step of creating a passkey. Accepts the standard WebAuthn
 * RegistrationResponseJSON shape.
 */
export async function verifyPasskeyRegistration(
  staffId: string,
  credential: RegistrationResponseJSON,
  challengeKey?: string,
  deviceName?: string,
) {
  logger.info(`🔐 [PASSKEY] Verifying registration for staff: ${staffId}`)

  const stored = challengeKey && challengeStore.get(challengeKey)
  if (!challengeKey || !stored || stored.registration?.staffId !== staffId || Date.now() >= stored.expiresAt) {
    throw new BadRequestError('Confirma tu contraseña de nuevo para registrar la llave de acceso.')
  }
  challengeStore.delete(challengeKey)
  const { challenge: expectedChallenge, registration } = stored

  let verification
  try {
    verification = await verifyRegistrationResponse({
      response: credential,
      expectedChallenge,
      expectedOrigin: [RP_ORIGIN, 'https://api.avoqado.io', 'https://dashboard.avoqado.io'],
      expectedRPID: RP_ID,
    })
  } catch (error) {
    logger.error(`🔐 [PASSKEY] Registration verification error: ${error}`)
    throw new AuthenticationError('No se pudo verificar el passkey')
  }

  if (!verification.verified || !verification.registrationInfo) {
    throw new AuthenticationError('Verificación de registro fallida')
  }

  const info = verification.registrationInfo
  const passkey = await withDeadlockRetry(
    async tx => {
      // El cambio de contraseña y el alta se ordenan por la misma fila de Staff.
      const [current] = await tx.$queryRaw<
        { password: string | null }[]
      >`SELECT password FROM "Staff" WHERE id = ${staffId} AND active FOR UPDATE`
      if (!current?.password || huellaDeContrasena(current.password) !== registration.huella) {
        throw new BadRequestError('Confirma tu contraseña de nuevo para registrar la llave de acceso.')
      }
      return tx.staffPasskey.create({
        data: {
          staffId,
          credentialId: info.credential.id,
          publicKey: Buffer.from(info.credential.publicKey).toString('base64'),
          counter: info.credential.counter,
          credentialType: 'public-key',
          deviceName: deviceName || null,
          deviceType: info.credentialDeviceType === 'singleDevice' ? 'platform' : 'multiDevice',
          aaguid: info.aaguid || null,
        },
      })
    },
    { etiqueta: 'verifyPasskeyRegistration' },
  )

  void logAction({ staffId, venueId: null, action: 'PASSKEY_REGISTERED', entity: 'Staff', entityId: staffId, data: {} })
  logger.info(`🔐 [PASSKEY] Registered credential ${passkey.credentialId.substring(0, 12)}… for staff ${staffId}`)

  return {
    id: passkey.id,
    credentialId: passkey.credentialId,
    deviceName: passkey.deviceName,
    createdAt: passkey.createdAt,
  }
}

/**
 * List the authenticated staff member's registered passkeys (for settings UI).
 */
export async function listPasskeys(staffId: string) {
  const passkeys = await prisma.staffPasskey.findMany({
    where: { staffId },
    select: { id: true, deviceName: true, deviceType: true, createdAt: true, lastUsedAt: true },
    orderBy: { createdAt: 'desc' },
  })
  return passkeys
}

/**
 * Delete one of the authenticated staff member's passkeys.
 * Scoped by staffId so a user can only remove their own credentials.
 */
export async function deletePasskey(staffId: string, passkeyId: string) {
  const result = await prisma.staffPasskey.deleteMany({
    where: { id: passkeyId, staffId },
  })
  if (result.count === 0) {
    throw new AuthenticationError('Passkey no encontrado')
  }
  return { deleted: true }
}

// ============================================================================
// EMAIL/PASSWORD AUTHENTICATION
// ============================================================================

/** Lo que el login del POS lee del Staff (contraseña y Google comparten la forma de armar la sesión). */
export const STAFF_DEL_LOGIN_POS = {
  id: true,
  email: true,
  emailVerified: true,
  firstName: true,
  lastName: true,
  password: true,
  active: true,
  photoUrl: true,
  phone: true,
  lockedUntil: true,
  createdAt: true,
  lastLoginAt: true,
  venues: {
    where: { active: true },
    include: {
      permissionSet: true,
      venue: {
        select: {
          id: true,
          name: true,
          slug: true,
          logo: true,
          status: true,
          kycStatus: true,
          organizationId: true,
          type: true,
          timezone: true,
          // hz:ddfcd1d0:D5: el POS guarda por sucursal si es almacén y si vende (sirve sin red).
          operationalRole: true,
          salesEnabled: true,
          organization: ALTA_DEL_ASISTENTE,
        },
      },
    },
  },
  googleId: true,
} satisfies Prisma.StaffSelect

export type StaffDelLoginPos = Prisma.StaffGetPayload<{ select: typeof STAFF_DEL_LOGIN_POS }>

/**
 * Login with email and password
 * Returns tokens in response body (mobile apps can't read httpOnly cookies)
 *
 * @param email - User email
 * @param password - User password
 * @param rememberMe - Whether to extend token expiration (30 days vs 24 hours)
 * @returns Login result with tokens and user data
 */
export async function loginWithEmail(
  email: string,
  password: string,
  rememberMe?: boolean,
  deviceId?: string,
  puedeElegir = false,
  ipAddress?: string,
) {
  logger.info(`🔐 [MOBILE AUTH] Login attempt for: ${email}`)

  // 1. Find staff with all active venues
  const staff = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
    select: STAFF_DEL_LOGIN_POS,
  })

  if (!staff || !staff.password) {
    throw new AuthenticationError('Correo electrónico o contraseña incorrectos.')
  }

  if (!staff.active) {
    throw new AuthenticationError('Tu cuenta está desactivada')
  }

  // 2-3. Contraseña, con la cuenta de fallos y el bloqueo que comparten todas las entradas (hz:99e19f75:D13)
  const cuenta = { id: staff.id, password: staff.password, lockedUntil: staff.lockedUntil }
  if (!(await comprobarContrasena(cuenta, password, staff.venues[0]?.venueId ?? null))) {
    throw new AuthenticationError('Correo electrónico o contraseña incorrectos.')
  }

  // 4. Verify email is verified
  if (!staff.emailVerified) {
    throw new ForbiddenError('Por favor verifica tu correo electrónico antes de iniciar sesión.')
  }

  return emitirSesionDelPos(staff, 'password', rememberMe, deviceId, puedeElegir, ipAddress)
}

/**
 * Pasos 5–9 del login del POS: venue operativo, Session, tokens, primer RefreshGrant, última entrada,
 * bitácora y respuesta. `metodo` decide AuthMethod y lo que se limpia (hz:6bfcd3a1:D1).
 *
 * [puedeElegir]: la app sabe preguntar a qué sucursal entrar (hz:23ae0a89:D3). Con dos o más y un aparato donde nadie ha entrado a
 * ninguna de ellas, la respuesta trae `elegirSucursalEntre` (la sugerida primero) y la entrada queda a medias: ni se anota el aparato ni
 * va a la bitácora hasta que la app renueve con la elegida (`refreshAccessToken`, `entrando`).
 */
export async function emitirSesionDelPos(
  cuenta: StaffDelLoginPos,
  metodo: 'password' | 'google',
  rememberMe: boolean | undefined,
  deviceId: string | undefined,
  puedeElegir = false,
  ipAddress?: string,
) {
  // 5. Check venue access
  const staff = { ...cuenta, venues: await ordenarSucursalesParaEntrar(cuenta.id, cuenta.venues, deviceId) }
  const selectedVenue = pickOperationalVenueForLogin(staff.venues, 'NO_VENUE_ACCESS')
  const operativas = staff.venues.filter(sv => puedeEntrarALaApp(sv.venue)).map(sv => sv.venueId)
  const preguntar = puedeElegir && operativas.length > 1 && !(await ultimaSucursalDelAparato(deviceId, operativas))

  // 5.1. Crear la Session ANTES de los tokens — su id viaja como `sid` en ambos, que es lo
  // que hace que revocarla (cerrar sesión desde otro lado) signifique algo de verdad.
  const session = await createSession({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    authMethod: metodo === 'google' ? AuthMethod.GOOGLE : AuthMethod.PASSWORD,
    // El aparato donde nació la sesión. Es lo que permite «sacar esta tablet» sin echar a la
    // persona de su teléfono: se revoca por aparato, no por persona.
    deviceId,
  })

  // 6. Generate tokens (derive orgId from venue)
  const emailLoginOrgId = selectedVenue.venue.organizationId
  // Task 12: este login sólo lo usan avoqado-android/avoqado-ios (el POS) — `pos: true`
  // acorta el access a 600s, ganándole a `rememberMe`. Ver el porqué en jwt.service.ts.
  const accessToken = jwtService.generateAccessToken(staff.id, emailLoginOrgId, selectedVenue.venueId, selectedVenue.role, rememberMe, {
    sid: session.id,
    pos: true,
  })
  const refreshToken = jwtService.generateRefreshToken(staff.id, emailLoginOrgId, rememberMe, selectedVenue.venueId, { sid: session.id })

  // 6.1. Task 10: emitir el PRIMER RefreshGrant de la sesión — sin esto no hay nada que
  // `rotateGrant` pueda rotar en el primer refresco, y ese refresco fallaría como
  // "reutilizado" para toda sesión nacida de un login por contraseña. Una familia nueva
  // por sesión.
  await issueGrant(session.id, crypto.randomUUID(), refreshToken, refreshGrantExpiry(rememberMe))

  // 7. Update last login (la cuenta de fallos sólo la escribe `comprobarContrasena`)
  await prisma.staff.update({ where: { id: staff.id }, data: { lastLoginAt: new Date() } })

  // 7.1. Owner-facing access log — see the note on the passkey sign-in above.
  if (!preguntar) {
    void logAction({
      staffId: staff.id,
      venueId: selectedVenue.venueId,
      action: 'STAFF_LOGIN',
      entity: 'Staff',
      entityId: staff.id,
      data: { source: 'mobile', method: metodo, role: selectedVenue.role },
      ipAddress,
    })
  }

  // 8. Fetch custom role permissions
  const venueIds = staff.venues.map(sv => sv.venueId)
  const customRolePermissions = await prisma.venueRolePermission.findMany({
    where: { venueId: { in: venueIds } },
    select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
  })
  const roleDisplayNames = await getRoleDisplayNamesForVenues(staff.venues.map(sv => ({ venueId: sv.venueId, role: sv.role })))

  // 9. Format response
  const sanitizedStaff = {
    id: staff.id,
    email: staff.email,
    firstName: staff.firstName,
    lastName: staff.lastName,
    organizationId: emailLoginOrgId,
    photoUrl: staff.photoUrl,
    phone: staff.phone,
    createdAt: staff.createdAt,
    lastLogin: staff.lastLoginAt,
    venues: staff.venues
      .filter(sv => !altaSinTerminar(sv.venue))
      .map(sv => {
        const customPerms = customRolePermissions.find(crp => crp.venueId === sv.venueId && crp.role === sv.role)
        const permissions = resolveStaffVenuePermissions(sv, customPerms)

        return {
          id: sv.venue.id,
          name: sv.venue.name,
          slug: sv.venue.slug,
          logo: sv.venue.logo,
          type: sv.venue.type,
          role: sv.role,
          roleDisplayName: roleDisplayNames.get(`${sv.venueId}:${sv.role}`),
          status: sv.venue.status,
          kycStatus: sv.venue.kycStatus,
          timezone: sv.venue.timezone,
          // hz:ddfcd1d0:D5 (campos nuevos, opcionales): una app vieja los ignora.
          operationalRole: sv.venue.operationalRole,
          salesEnabled: vendeAhora(sv.venue),
          permissions,
          ...marcaDeCostos(permissions),
          // Esta lista es la efectiva de ESTE servidor e incluye los permisos nuevos (las apps la distinguen de una guardada vieja).
          permisosVigentes: true,
        }
      }),
  }

  logger.info(`🔐 [MOBILE AUTH] Login successful (${metodo})`, { staffId: staff.id })

  return {
    accessToken,
    refreshToken,
    staff: sanitizedStaff,
    // La sucursal a la que quedó atada la sesión — la MISMA variable que ya eligió el
    // token, nunca recalculada. Aditivo: `staff.venues[]` sigue completo salvo los negocios a medio alta (D7).
    selectedVenueId: selectedVenue.venueId,
    ...(preguntar && { elegirSucursalEntre: operativas }),
  }
}

function puedeEntrarALaApp(venue: VenueConAlta): boolean {
  return OPERATIONAL_VENUE_STATUSES.includes(venue.status) && !altaSinTerminar(venue)
}

/**
 * hz:77a30fe8:D8: lo que el POS sabe de cada sucursal es «vende o no vende». Una suspendida o cerrada no vende hoy: si la persona se
 * cambia a ella, «Cobrar» y «Mesas» lo dicen. No toca `Venue.salesEnabled`; al reactivarla, la siguiente renovación la prende.
 */
const vendeAhora = (venue: { salesEnabled: boolean; status: VenueStatus }) =>
  venue.salesEnabled && OPERATIONAL_VENUE_STATUSES.includes(venue.status)

/**
 * Las sucursales de la persona con la que le toca al entrar en primer lugar (hz:23ae0a89:D1). La base las devolvía sin orden y
 * quien tiene dos negocios caía en uno u otro. Le toca, en este orden: la última que usó ESTE aparato; en un aparato nuevo, la
 * de la entrada más reciente de la persona; y sin historial, la primera que le dieron.
 *
 * 🔴 La elegida va primero también en la respuesta: iOS y ANDROID anterior al 26-nov abren `user.venues[0]`, no `selectedVenueId`;
 * en otro lugar, la app abriría una sucursal con la llave de otra. Por eso las que no operan van siempre al final.
 */
export async function ordenarSucursalesParaEntrar<T extends { venueId: string; startDate: Date; venue: VenueConAlta }>(
  staffId: string,
  venues: T[],
  deviceId: string | undefined,
): Promise<T[]> {
  const operativas = venues.filter(sv => puedeEntrarALaApp(sv.venue))
  const demas = venues.filter(sv => !puedeEntrarALaApp(sv.venue))
  if (operativas.length < 2) return [...operativas, ...demas]

  operativas.sort((a, b) => a.startDate.getTime() - b.startDate.getTime() || a.venueId.localeCompare(b.venueId))
  const ids = operativas.map(sv => sv.venueId)
  const ultima = (await ultimaSucursalDelAparato(deviceId, ids)) ?? (await ultimaSucursalDeLaPersona(staffId, ids))
  return [...operativas.filter(sv => sv.venueId === ultima), ...operativas.filter(sv => sv.venueId !== ultima), ...demas]
}

/** Donde alguien entró o se cambió por última vez con este aparato (`asegurarAparatoAlEntrar`), aunque el panel lo haya retirado. */
async function ultimaSucursalDelAparato(deviceId: string | undefined, venueIds: string[]): Promise<string | undefined> {
  const deviceUid = deviceId?.trim()
  if (!deviceUid) return undefined
  const aparato = await prisma.terminal.findFirst({
    where: { deviceUid, venueId: { in: venueIds }, lastPosEntryAt: { not: null } },
    orderBy: { lastPosEntryAt: 'desc' },
    select: { venueId: true },
  })
  return aparato?.venueId
}

/**
 * `Session.venueId` es donde ENTRÓ y nunca se mueve; a dónde se cambió después queda, en orden, en `venuesConLlave`. Un relevo por
 * PIN que nunca se usó (`pendienteDeUso`) no cuenta.
 * ponytail: dónde ENTRÓ la última vez, no dónde trabajó al último (una sesión más vieja que sigue abierta en otro aparato no cuenta);
 * sólo es la sugerencia para la PRIMERA entrada en un aparato: ahí la app nueva pregunta (hz:23ae0a89:D3) y la vieja entra a ésta.
 */
async function ultimaSucursalDeLaPersona(staffId: string, venueIds: string[]): Promise<string | undefined> {
  const sesion = await prisma.session.findFirst({
    where: { staffId, pendienteDeUso: false, OR: [{ venueId: { in: venueIds } }, { venuesConLlave: { hasSome: venueIds } }] },
    orderBy: { createdAt: 'desc' },
    select: { venueId: true, venuesConLlave: true },
  })
  return sesion ? [sesion.venueId, ...sesion.venuesConLlave].filter(id => venueIds.includes(id)).at(-1) : undefined
}

/**
 * The venue a mobile login lands on — never a suspended or closed one.
 *
 * The PAX has blocked this since day one and the dashboard simply does not list
 * a non-operational venue; mobile was the rail nobody applied it to, so a shop
 * cut off for non-payment kept handing out fresh 24h sessions.
 *
 * 🔴 It FILTERS, it does not slam the door. Someone with three shops and one
 * suspended keeps working in the other two, exactly like the dashboard. Only
 * when nothing of theirs is operational does the login stop — and then it says
 * WHICH state it is, because the rule in this repo is that switched-off has to
 * be visible and explained, never a bare "no puedes entrar".
 *
 * The specific reason is given only for a SINGLE venue. With several, naming
 * one state would lie about the others ("cerrado permanentemente" to someone
 * whose other shop is merely paused for a week).
 *
 * `noAccessCode` keeps each rail's existing error code untouched: the email
 * login has always answered `NO_VENUE_ACCESS` and the passkey one nothing, and
 * an error code is part of the contract the apps in the field already read.
 */
export function pickOperationalVenueForLogin<T extends { venue: VenueConAlta }>(venues: T[], noAccessCode?: string): T {
  if (venues.length === 0) {
    throw new ForbiddenError('No tienes acceso a ninguna sucursal', noAccessCode)
  }

  const operational = venues.filter(sv => puedeEntrarALaApp(sv.venue))
  if (operational.length > 0) return operational[0]

  if (venues.length === 1 && altaSinTerminar(venues[0].venue)) throw new ForbiddenError(ALTA_SIN_TERMINAR, 'ALTA_SIN_TERMINAR')
  throw new ForbiddenError(
    venues.length === 1
      ? venueStatusMessage(venues[0].venue.status)
      : 'Ninguna de tus sucursales está disponible en este momento. Contacta a soporte.',
    'VENUE_NOT_OPERATIONAL',
  )
}

// ============================================================================
// TOKEN REFRESH
// ============================================================================

/** Quien entra a una sucursal sin fila propia ahí: un SUPERADMIN, la dueña de la organización o el usuario del demo (su negocio se recrea a diario). */
async function conservaPuestoSinFila(staff: { id: string; email: string; venues: { role: StaffRole }[] }, venueId: string) {
  if (esCorreoDemo(staff.email) || staff.venues.some(v => v.role === StaffRole.SUPERADMIN)) return true
  return !!(await resolveUserRoleForVenue({ userId: staff.id, targetVenueId: venueId })).role
}

/**
 * Refresh access token using refresh token
 * Mobile apps send refresh token in request body (not cookies)
 *
 * @param refreshToken - The refresh token from the client
 * @param requestedVenueId - Venue al que debe quedar atada la sesión renovada.
 *   Lo manda el POS al CAMBIAR de local; sin él se conserva el venue que ya
 *   traía el refresh token.
 * @param sucursalDeLaCaja - La que pinta la caja al renovar sola (opcional; las apps anteriores no la mandan). No cambia de local: si la
 *   persona ya no la tiene, su sesión se cierra con el motivo.
 * @returns New access token and optionally new refresh token
 */
export async function refreshAccessToken(
  refreshToken: string,
  requestedVenueId?: string,
  entrando = false,
  ipAddress?: string,
  sucursalDeLaCaja?: string,
) {
  logger.info('🔐 [MOBILE AUTH] Token refresh attempt')

  // 1. Verify refresh token
  const payload = await leerRefreshDelPos(refreshToken)
  if (!payload) {
    logger.warn('🔐 [MOBILE AUTH] Invalid refresh token')
    throw new AuthenticationError('Token de refresco inválido o expirado')
  }

  // SECURITY: a refresh token older than the last password change is dead.
  //
  // Without this the middleware guard is decorative: the fired manager's access
  // token gets killed, the app refreshes on its own, and out comes a new one
  // with a fresh `iat` that sails straight past the guard — for up to 90 days,
  // the life of a "remember me" refresh token. A session has to die on BOTH
  // rails or it doesn't die at all. Same check the TPV rail already does.
  const motivoDelCorte = await motivoDeSesionInvalidada(payload.sub, payload.iat)
  if (motivoDelCorte) {
    logger.warn('🔐 [MOBILE AUTH] Refresh rejected: token predates the session cutoff', { motivo: motivoDelCorte })
    throw new AuthenticationError(mensajeDeCorte(motivoDelCorte))
  }

  // 1.1. Task 10: la Session del token — SÓLO si el token trae `sid`. Uno LEGACY (emitido
  // antes de esta sesión revocable) no tiene sesión ni grant que rotar y sigue el camino
  // de siempre, sin tocar nada de lo de abajo.
  let session: Session | null = null
  if (payload.sid) {
    session = await prisma.session.findUnique({ where: { id: payload.sid } })

    // Una sesión inexistente (borrada) o ya revocada no puede seguir renovando tokens —
    // hoy sólo pasa vía `rotateGrant` (que ya lo cacha por el lado del grant), pero es la
    // misma garantía al nivel de la Session, para cuando exista otra vía de revocación.
    if (!session || session.revokedAt) {
      logger.warn('🔐 [MOBILE AUTH] Refresh rejected: session missing or revoked', { motivo: session?.revokedReason ?? null })
      // hz:5e806e4b:D7: la fila ya está leída; si la cerró un relevo, el mismo 401 lleva `code: SESSION_SWITCHED_USER`.
      throw new AuthenticationError('Tu sesión ya no es válida. Vuelve a iniciar sesión.', codigoDeSesionCerrada(session?.revokedReason))
    }

    // hz:4e87da3e:D2 (dirección F): renovar con la llave de una sesión de relevo pendiente es su primer uso: cierra a quien salió.
    // Si perdió (quien salía ya estaba cerrada por otra cosa), el 401 de siempre con su código.
    if (session.pendienteDeUso) {
      const activada = await activarSiPendiente(session.id)
      if (!activada.viva) {
        throw new AuthenticationError('Tu sesión ya no es válida. Vuelve a iniciar sesión.', codigoDeSesionCerrada(activada.motivo))
      }
    }

    // 🔴 Ruling Task 10 (desviación deliberada del spec, que pedía rechazar `requestedVenueId`
    // SIEMPRE): sólo una sesión por PIN queda anclada a su sucursal — es el hueco real que
    // encontró Codex, una sesión PIN escapándose a otro local sin contraseña. PASSWORD/
    // BIOMETRIC conservan el comportamiento de hoy (auth.mobile.controller.ts:64-66). Hoy es
    // inerte: la Parte C (cambio de usuario por PIN) todavía no existe.
    if (session.authMethod === AuthMethod.PIN && requestedVenueId && requestedVenueId !== session.venueId) {
      throw new ForbiddenError('Para cambiar de sucursal necesitas iniciar sesión con tu contraseña.')
    }
  } else {
    // hz:1122f93f:D4: las que quedan de antes de las sesiones revocables no tienen huella: al cambiar la llave tendrían que volver a entrar.
    // Se cuentan antes de cambiarla (cada una vive 7 días desde su última renovación).
    logger.warn('🔐 [MOBILE AUTH] Refresh sin sesión (entrada vieja)', { staffId: payload.sub, venueId: payload.venueId })
  }

  // hz:4c6cc82a:D1: a la persona SUPERADMIN sin su sesión no se le renueva: la entrada nueva daría 401 y la app se quedaría en ciclo.
  if (await superadminSinSesion(payload)) {
    throw new AuthenticationError('Tu sesión ya no es válida. Vuelve a iniciar sesión.', codigoDeSesionCerrada(null))
  }

  // 2. Find the staff
  const staff = await prisma.staff.findUnique({
    where: { id: payload.sub },
    select: {
      id: true,
      email: true,
      active: true,
      venues: {
        where: { active: true },
        include: {
          venue: {
            select: {
              id: true,
              status: true,
              organizationId: true,
              timezone: true,
              operationalRole: true,
              salesEnabled: true,
              organization: ALTA_DEL_ASISTENTE,
            },
          },
        },
      },
    },
  })

  if (!staff) {
    throw new AuthenticationError('Usuario no encontrado')
  }

  // hz:4c6cc82a:D19: las cajas publicadas sólo enseñan el texto con el código de la sucursal suspendida (D8, abajo). La que dice dónde está sí
  // distingue: abre con esta sesión la de quien entró sin internet, y a esa persona nadie le quitó el acceso.
  const sinAcceso = () =>
    new AuthenticationError(SIN_ACCESO_A_LA_SUCURSAL, sucursalDeLaCaja ? 'VENUE_ACCESS_REVOKED' : 'VENUE_NOT_OPERATIONAL')
  if (!staff.active) throw sinAcceso()

  // 3. Get first active venue
  if (staff.venues.length === 0) {
    if (!requestedVenueId) throw sinAcceso()
    throw new ForbiddenError('No tienes acceso a ninguna sucursal')
  }

  // 🔴 El venue NO puede salir de `venues[0]`.
  //
  // Antes sí: renovar el token devolvía la sesión al PRIMER venue del staff,
  // aunque estuviera trabajando en otro. Nadie tocaba nada — bastaba con dejar
  // la app abierta hasta que expirara el access token. A partir de ahí el token
  // decía un local y la app operaba en otro, y `sync/intents` (la única ruta que
  // valida el venue de la URL contra el del token) respondía 403 en bucle: los
  // cobros hechos sin red se quedaban atorados en el outbox para siempre.
  //
  // Orden de preferencia: el que pide el cliente (cambio de local) → el que ya
  // traía el refresh token → el primero (sólo para tokens viejos, que no lo traen).
  const requested = requestedVenueId ? staff.venues.find(v => v.venueId === requestedVenueId) : undefined
  if (requestedVenueId && !requested) {
    throw new ForbiddenError('No tienes acceso a este establecimiento')
  }

  // SECURITY: a suspended or closed venue cannot keep minting sessions.
  //
  // `venue.status` was already being read here and then ignored, so a venue cut
  // off for non-payment — or closed for good — went on renewing its staff's
  // tokens forever. The TPV rail has blocked this since day one; this is the
  // mobile half of the same rule.
  const operationalVenues = staff.venues.filter(sv => puedeEntrarALaApp(sv.venue))

  // Alta sin terminar (D7): mismo texto que el login, para que la app diga qué hacer en vez de «no está operativo».
  // También para el negocio que ya traía la sesión: si se cambiara en silencio a otro operativo, la app seguiría
  // pintando y vendiendo el pendiente con un token de otro negocio (Codex r2). Mejor cortar y que vuelva a entrar.
  // hz:4e87da3e:D14: una sesión por PIN vive en SU sucursal (la de la fila `Session`), no en la que diga la llave: el servidor
  // anterior pudo dejarle una llave de otra sucursal (Codex D14 r1 #1 y #2). Con la suya operativa, regresa a ella.
  const venueDeLaSesion = session?.authMethod === AuthMethod.PIN ? session.venueId : (sucursalDeLaCaja ?? payload.venueId)
  let sesionEn = requested ?? (venueDeLaSesion ? staff.venues.find(v => v.venueId === venueDeLaSesion) : undefined)
  // hz:4c6cc82a:D19 (28-dic): le quitaron el acceso a la sucursal de su sesión. Caer a otra suya le daba una llave de B a una caja que sigue
  // pintando A: todo se le negaba y nunca salía. Se corta con el motivo y al volver a entrar cae en la suya. Va antes de la guarda de PIN.
  // La llave puede venir atrasada (se perdió la respuesta de una renovación y la caja se cambió antes de 60 s: el eco trae la llave anterior).
  // Una caja que no dice dónde está (apps anteriores): su aparato anota cada entrada y cada cambio. Si ya estaba en otra suya, sigue en ésa.
  // Ahí no se distingue a quien se cambió sin internet; con `sucursalDeLaCaja` sí.
  if (!requested && venueDeLaSesion && !sesionEn && !(await conservaPuestoSinFila(staff, venueDeLaSesion))) {
    const deLaCaja =
      session && session.authMethod !== AuthMethod.PIN && !sucursalDeLaCaja
        ? await ultimaSucursalDelAparato(session.deviceId ?? undefined, [venueDeLaSesion, ...staff.venues.map(v => v.venueId)])
        : undefined
    sesionEn = staff.venues.find(v => v.venueId === deLaCaja)
    if (!sesionEn) throw sinAcceso()
  }
  if (sesionEn && altaSinTerminar(sesionEn.venue)) throw new ForbiddenError(ALTA_SIN_TERMINAR, 'ALTA_SIN_TERMINAR')
  if (requested && !OPERATIONAL_VENUE_STATUSES.includes(requested.venue.status)) {
    throw new ForbiddenError('Esta sucursal no está operativa')
  }
  // hz:77a30fe8:D8 (23-dic): la sucursal de la sesión dejó de operar. Si la persona tenía otra, caer a ella le daba una llave de B a una
  // tablet que sigue pintando y cobrando en A, sin límite. Se corta con el motivo de SU sucursal, tenga otras o no, y al volver a entrar
  // cae en la que opera. Es 401 y no 403: las apps publicadas cierran la sesión con los dos, pero con 403 ANDROID deja además un aviso
  // falso de «No tienes permiso». Va antes de la guarda de PIN para que también lea el motivo.
  if (!requested && sesionEn && !OPERATIONAL_VENUE_STATUSES.includes(sesionEn.venue.status)) {
    throw new AuthenticationError(venueStatusMessage(sesionEn.venue.status), 'VENUE_NOT_OPERATIONAL')
  }
  if (operationalVenues.length === 0) {
    if (staff.venues.every(sv => altaSinTerminar(sv.venue))) throw new ForbiddenError(ALTA_SIN_TERMINAR, 'ALTA_SIN_TERMINAR')
    throw new ForbiddenError('Ninguna de tus sucursales está operativa')
  }

  const carried = sesionEn ? operationalVenues.find(v => v.venueId === sesionEn.venueId) : undefined
  const selectedVenue = requested ?? carried ?? operationalVenues[0]

  // hz:4e87da3e:D14: la guarda de arriba sólo mira la sucursal PEDIDA. Si a una sesión por PIN le quitan el acceso a la suya, la caída
  // a `operationalVenues[0]` la llevaría a otra sin contraseña: mismo rechazo, antes de rotar o emitir nada.
  if (session?.authMethod === AuthMethod.PIN && selectedVenue.venueId !== session.venueId) {
    throw new ForbiddenError('Para cambiar de sucursal necesitas iniciar sesión con tu contraseña.')
  }

  // 4. Generate new tokens (derive orgId from venue) — conserva `sid` cuando el token
  // viejo tenía sesión; un legacy sin `session` sigue emitiendo tokens sin `sid`, tal
  // cual como hoy.
  const refreshOrgId = selectedVenue.venue.organizationId
  const sidOpts = session ? { sid: session.id } : undefined
  // Task 12: este endpoint (`POST /mobile/auth/refresh`) sólo lo llaman avoqado-android/
  // avoqado-ios — nunca el dashboard ni la TPV, que refrescan por su propio carril — así
  // que el access que sale de aquí es tan POS como el que salió del login. Sin re-marcar
  // `pos: true` en CADA refresco, el primer ciclo (~10 min después de entrar) devolvería
  // un access de 24h y el acortamiento sólo protegería los primeros 10 minutos de la
  // sesión, no la sesión completa. `pos` NO se mete en el refresh token (sidOpts se queda
  // igual abajo) — no tiene consumidor ahí, sólo `generateAccessToken` lee `opts.pos`.
  const newAccessToken = jwtService.generateAccessToken(staff.id, refreshOrgId, selectedVenue.venueId, selectedVenue.role, undefined, {
    ...sidOpts,
    pos: true,
  })
  let newRefreshToken = jwtService.generateRefreshToken(staff.id, refreshOrgId, undefined, selectedVenue.venueId, sidOpts)

  // hz:4e87da3e:D13 · la fila de la sesión NO se mueve de sucursal (Codex r1, 30-nov: moverla abría carreras con respuestas
  // perdidas y relevos, y la sucursal de entrada dejaba de poder sacarla). Pero «Sacar aparato» en la sucursal a la que se
  // cambió tiene que encontrarla: se anota en la lista, que sólo crece, la sucursal que la tablet PIDIÓ o cuya llave PRESENTA
  // (ya la tiene), ANTES de guardar la llave nueva: así una retransmisión sólo puede entregar la llave de esa sucursal con la
  // sucursal ya anotada (D13 Codex r3 #1). La que el SERVIDOR elige solo (ya no tiene acceso a la de la llave) NO se anota: la respuesta
  // puede perderse y nunca llegar (Codex r2 y r3 #2); se anota en la siguiente renovación, cuando la tablet presente su llave.
  // Si la fila ya no está viva (la sacaron entre la lectura y aquí), no se rota ni sale nada: el 401 de siempre.
  const anotable = requested ?? carried
  if (session && anotable && anotable.venueId !== session.venueId && !session.venuesConLlave.includes(anotable.venueId)) {
    const anotada = await prisma.session.updateMany({
      where: { id: session.id, revokedAt: null },
      data: { venuesConLlave: { push: anotable.venueId } },
    })
    if (anotada.count === 0) {
      throw new AuthenticationError(
        'Tu sesión ya no es válida. Vuelve a iniciar sesión.',
        codigoDeSesionCerrada(await motivoDelCierre(session.id)),
      )
    }
  }

  // 4.1. Task 10: rotar el grant de verdad — `issueGrant`/`rotateGrant` (Tasks 8 y 9) no
  // tenían ningún llamador hasta aquí. Un refresh token reutilizado (robado y reproducido
  // después de que el legítimo ya rotó) se rechaza; uno legítimo consume su grant viejo y
  // el sucesor (que puede ser el mismo token de arriba, o uno anterior si esto es una
  // retransmisión — Task 9) es el que se devuelve.
  if (session) {
    // Igual que hoy: un refresco NUNCA extiende a 90 días — sólo el login con
    // "recordarme" lo hace. Por eso aquí siempre es la duración corta (7 días).
    const resultado = await rotateGrant(refreshToken, newRefreshToken, refreshGrantExpiry())
    if ('reutilizado' in resultado) {
      logger.warn('🔐 [MOBILE AUTH] Refresh rejected: grant reuse detected', { sessionId: session.id })
      // hz:5e806e4b:D7 (Codex código r1 #3 y r2 #3): la sesión se leyó viva arriba, pero un relevo por PIN pudo cerrarla mientras
      // tanto. La rotación trae el motivo que leyó en SU transacción: si fue un relevo, este 401 lo dice (sin otra consulta).
      throw new AuthenticationError(
        'Tu sesión ya no es válida. Vuelve a iniciar sesión.',
        resultado.motivoDelCierre ? codigoDeSesionCerrada(resultado.motivoDelCierre) : undefined,
      )
    }
    if (resultado.retransmision) {
      // El cliente ya había rotado este grant: o reintentó porque se perdió la respuesta, o
      // mandó dos refrescos que se solaparon. Se le devuelve el MISMO sucesor y sigue
      // trabajando. Se registra para poder MEDIRLO: hasta el 2026-09-02 este caso terminaba
      // en un 401 que sacaba al cajero, y sin esta línea no hay forma de saber si sigue
      // ocurriendo ni con qué frecuencia.
      logger.info('🔐 [MOBILE AUTH] Refresh retransmitido (eco del mismo cliente)', { sessionId: session.id })
    }
    if (resultado.ecoTardio) {
      // D19: la respuesta de una renovación anterior se perdió (WiFi caído justo después de rotar) y el aparato volvió
      // con su refresh viejo cuando su sucesor nunca se había usado: recibe uno nuevo y el cajero sigue trabajando. Se
      // registra para MEDIR cuántas veces pasa y con cuánto tiempo sin red (y para notar abuso). Nunca tokens ni hashes.
      logger.info('🔐 [MOBILE AUTH] Refresh tardío tras respuesta perdida', {
        sessionId: session.id,
        minutosDesdeElConsumo: resultado.ecoTardio.minutosDesdeElConsumo,
      })
    }
    newRefreshToken = resultado.sucesor
  }

  logger.info(`🔐 [MOBILE AUTH] Token refreshed for: ${staff.email}`)

  // hz:23ae0a89:D3: aquí termina la entrada de quien eligió sucursal; en la bitácora va la elegida, no la sugerida.
  if (entrando && requested) {
    void logAction({
      staffId: staff.id,
      venueId: requested.venueId,
      action: 'STAFF_LOGIN',
      entity: 'Staff',
      entityId: staff.id,
      data: { source: 'mobile', method: session?.authMethod.toLowerCase() ?? 'password', role: requested.role },
      ipAddress,
    })
  }

  return {
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
    // Internos (el controlador no los manda): quién y en qué sucursal quedó la sesión, para el alta del aparato.
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    // hz:ddfcd1d0:D5 (S12, nuevo y opcional): de CADA sucursal de la persona, si es almacén y si vende. El POS lo guarda por id en
    // sus tres renovaciones: una sesión de una versión anterior lo aprende sin volver a entrar, y «Cambiar sucursal» sin red ya lo tiene.
    marcasDeSucursal: staff.venues.map(sv => ({
      venueId: sv.venueId,
      operationalRole: sv.venue.operationalRole,
      salesEnabled: vendeAhora(sv.venue),
    })),
  }
}

/**
 * Delete the requesting staff member's own account (App Store 5.1.1(v)).
 *
 * Avoqado is a regulated payments company: transaction records (Order,
 * Payment, ActivityLog…) reference the staff and MUST be retained. So this is
 * a soft delete — it anonymizes the person's PII and revokes ALL access, while
 * leaving the immutable financial/audit rows intact but pointing at a
 * scrubbed, deactivated account.
 *
 * After this the person can no longer sign in anywhere (memberships, passkeys
 * and device tokens are removed; the account is deactivated and its email is
 * scrubbed so it can't be used to authenticate).
 */
export async function deleteOwnAccount(staffId: string): Promise<void> {
  const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { id: true, active: true } })
  if (!staff) throw new AuthenticationError('Cuenta no encontrada')

  await withDeadlockRetry(
    async tx => {
      // Revoke every way in: venue/org memberships, passkeys, push tokens.
      await tx.staffVenue.deleteMany({ where: { staffId } })
      await tx.staffOrganization.deleteMany({ where: { staffId } })
      await tx.staffPasskey.deleteMany({ where: { staffId } })
      await tx.deviceToken.deleteMany({ where: { staffId } })

      // Scrub PII and deactivate. Email is globally unique, so replace it with a
      // stable non-routable sentinel to free the real address and block re-login.
      await tx.staff.update({
        where: { id: staffId },
        data: {
          active: false,
          email: `deleted-${staffId}@deleted.avoqado.io`,
          firstName: 'Cuenta',
          lastName: 'eliminada',
          phone: null,
          photoUrl: null,
          password: null,
          googleId: null,
          emailVerified: false,
          emailVerificationCode: null,
          emailVerificationExpires: null,
        },
      })
    },
    { etiqueta: 'deleteOwnAccount' },
  )

  logger.info('[mobile] account deleted (self-service)', { staffId })
}

/**
 * hz:4e87da3e:D7 · «Cerrar sesión» del POS (ANDROID/WINDOWS): cierra la sesión también en el SERVIDOR. Antes sólo se borraba en la
 * tablet y la sesión seguía viva aquí: su llave de renovación servía días. Se identifica con la llave de renovación (firmada; la
 * tablet siempre la tiene, aunque la de acceso ya haya vencido). Una llave inválida, vencida o sin `sid` no hace nada: salir
 * nunca falla. Devuelve si ESTA llamada cerró la sesión (la lápida de la caché, sólo entonces, con su motivo).
 */
export async function cerrarSesionDelPos(refreshToken: unknown): Promise<boolean> {
  if (typeof refreshToken !== 'string' || !refreshToken) return false
  const sid = (await leerRefreshDelPos(refreshToken))?.sid
  if (!sid) return false
  // hz:4e87da3e:D2 N1: si «Cerrar sesión» es el primer uso de una sesión de relevo pendiente, primero cierra a quien salió.
  await activarSiPendiente(sid)
  const cerro = (await revokeSession(sid, 'logout')) === 1
  if (cerro) await invalidateSession(sid, 'logout')
  socketManager.disconnectBySession(sid)
  return cerro
}
