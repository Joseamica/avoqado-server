import prisma from '../../utils/prismaClient'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import { AuthenticationError, ForbiddenError, BadRequestError } from '../../errors/AppError'
import { LoginDto, RequestPasswordResetDto, ResetPasswordDto } from '../../schemas/dashboard/auth.schema'
import { StaffRole, InvitationStatus, AuthMethod } from '@prisma/client'
import * as jwtService from '../../jwt.service'
import { SELECT_FILA_DE_ROL, efectivosDeFilaParaLaSesionDelPanel } from '../../lib/permisosDelRol'
import { resolveStaffVenuePermissions } from '../../lib/resolveEffectivePermissions'
import logger from '@/config/logger'
import { esDuenoDeLaOrganizacion, getPrimaryOrganizationId } from '../staffOrganization.service'
import { OPERATIONAL_VENUE_STATUSES, ROLES_THAT_OPEN_A_SUSPENDED_VENUE, SUSPENDED_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { logAction } from './activity-log.service'
import { getRoleDisplayNames, DEFAULT_ROLE_DISPLAY_NAMES } from './venueRoleConfig.dashboard.service'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { issueGrant } from '@/services/auth/refreshGrant.service'
import { refreshGrantExpiry } from '@/services/mobile/auth.mobile.service'
import { cerrarSesionesNuevasPorCambioDeContrasena } from '@/utils/passwordChangeGuard'
import { createSession } from '@/services/auth/session.service'
import { createSupportPersonalLogin } from '@/services/support/personalLogin.service'
// 🔐 Master TOTP Login imports
import { TOTP, NobleCryptoPlugin, ScureBase32Plugin } from 'otplib'
import { enviarEnlaceDeRestablecimiento } from './enlaceDeRestablecimiento'
import { esProspectoDeLanding } from '@/services/onboarding/signup.service'
import { firmarBoletoDeAlta, huellaDeContrasena } from '@/services/onboarding/boletoDeAlta'
import { altaLandingConCodigo } from '@/config/altaLandingConCodigo'

/**
 * 🔐 MASTER TOTP LOGIN - Dashboard Emergency Access
 *
 * Static email for master login. When this email is used with an 8-digit
 * TOTP code as password, the system authenticates as SUPERADMIN.
 *
 * Usage:
 * - Email configured via MASTER_LOGIN_EMAIL environment variable
 * - Password: TOTP code from authenticator app
 *
 * Security:
 * - All master logins are audited
 * - Uses same TOTP_MASTER_SECRET as TPV
 * - 60-second code validity with tolerance
 */
const MASTER_LOGIN_EMAIL = process.env.MASTER_LOGIN_EMAIL || 'master@avoqado.io'

/**
 * 🔐 Handle Master TOTP Login for Dashboard
 *
 * Validates 8-digit TOTP code and returns synthetic SUPERADMIN session.
 * No real user is created in the database.
 *
 * @param totpCode - 8-digit code from Google Authenticator
 * @param rememberMe - Whether to extend token expiration
 * @returns Login response with synthetic SUPERADMIN staff
 */
async function handleMasterTotpLogin(totpCode: string, rememberMe?: boolean) {
  logger.warn(`🔐 [MASTER LOGIN] Dashboard master login attempt`)

  // Get TOTP secret from environment
  const totpSecret = process.env.TOTP_MASTER_SECRET
  if (!totpSecret) {
    logger.error('🔐 [MASTER LOGIN] TOTP_MASTER_SECRET not configured!')
    throw new AuthenticationError('Sistema de autenticación no configurado')
  }

  // Configure TOTP for 8 digits and 60-second window
  const totp = new TOTP({
    digits: 8,
    period: 60,
    secret: totpSecret,
    crypto: new NobleCryptoPlugin(),
    base32: new ScureBase32Plugin(),
  })

  // Validate TOTP code with 60-second tolerance
  const verifyResult = await totp.verify(totpCode, { epochTolerance: 60 })
  const isValid = verifyResult.valid

  if (!isValid) {
    logger.warn(`🔐 [MASTER LOGIN] FAILED - Invalid TOTP code for dashboard`)
    // Audit the failed attempt on the platform break-glass login — a wrong master
    // TOTP is a high-value security anomaly. venueId is null (no venue context on a
    // dashboard master attempt); logAction accepts null, so it lands in the global /
    // superadmin audit view. Fire-and-forget: never blocks the auth path. Mirrors the
    // MASTER_LOGIN_FAILED write the TPV master login already does.
    void logAction({
      staffId: MASTER_ADMIN_PRINCIPAL_ID,
      venueId: null,
      action: 'MASTER_LOGIN_FAILED',
      entity: 'Dashboard',
      entityId: 'DASHBOARD_MASTER',
      data: {
        reason: 'Invalid TOTP code',
        source: 'dashboard',
        timestamp: new Date().toISOString(),
      },
    })
    throw new AuthenticationError('Código inválido o expirado')
  }

  // Get first available venue for context (SUPERADMIN can switch to any)
  const firstVenue = await prisma.venue.findFirst({
    select: {
      id: true,
      name: true,
      slug: true,
      logo: true,
      currency: true,
      status: true,
      organizationId: true,
    },
    orderBy: { createdAt: 'asc' },
  })

  if (!firstVenue) {
    throw new AuthenticationError('No hay sucursales disponibles en el sistema')
  }

  // Generate JWT tokens with SUPERADMIN role
  const accessToken = jwtService.generateAccessToken(
    MASTER_ADMIN_PRINCIPAL_ID,
    firstVenue.organizationId || firstVenue.id,
    firstVenue.id,
    StaffRole.SUPERADMIN,
    rememberMe,
  )
  const refreshToken = jwtService.generateRefreshToken(MASTER_ADMIN_PRINCIPAL_ID, firstVenue.organizationId || firstVenue.id, rememberMe)

  // Audit log for successful master login
  logAction({
    staffId: MASTER_ADMIN_PRINCIPAL_ID,
    venueId: firstVenue.id,
    action: 'MASTER_LOGIN_SUCCESS',
    entity: 'Dashboard',
    entityId: 'DASHBOARD_MASTER',
    data: {
      venueName: firstVenue.name,
      timestamp: new Date().toISOString(),
      source: 'dashboard',
    },
  })

  logger.warn(`🔐 [MASTER LOGIN] SUCCESS - Dashboard master login, initial venue: ${firstVenue.name}`)

  // Return synthetic SUPERADMIN staff (matches normal login response structure)
  return {
    accessToken,
    refreshToken,
    staff: {
      id: MASTER_ADMIN_PRINCIPAL_ID,
      email: MASTER_LOGIN_EMAIL,
      firstName: 'Master',
      lastName: 'Admin',
      organizationId: firstVenue.organizationId,
      photoUrl: null,
      phone: null,
      createdAt: new Date(),
      lastLogin: new Date(),
      role: StaffRole.SUPERADMIN, // Include role for frontend
      isMasterLogin: true, // 🔐 Flag so frontend knows this is master access
      venues: [
        {
          id: firstVenue.id,
          name: firstVenue.name,
          slug: firstVenue.slug,
          logo: firstVenue.logo,
          currency: firstVenue.currency,
          role: StaffRole.SUPERADMIN,
          roleDisplayName: DEFAULT_ROLE_DISPLAY_NAMES[StaffRole.SUPERADMIN],
          status: firstVenue.status,
          permissions: ['*'], // Full permissions
        },
      ],
    },
  }
}

/**
 * Where the sign-in came from. An access log with no IP and no device is worth little:
 * the first thing an auditor asks when they spot a strange entry is "from where?".
 * Optional so we don't break any caller that doesn't have the request at hand.
 */
export interface AccessOrigin {
  ipAddress?: string
  userAgent?: string
}

export async function loginStaff(loginData: LoginDto, origin?: AccessOrigin) {
  const strongAuthAt = new Date()
  const { email, password, venueId, rememberMe } = loginData

  // 🔐 MASTER TOTP LOGIN - Check if this is a master login attempt
  // Condition: email matches master email AND password is 8 digits (TOTP code)
  const isMasterLoginAttempt = email.toLowerCase() === MASTER_LOGIN_EMAIL.toLowerCase() && /^\d{8}$/.test(password)

  if (isMasterLoginAttempt) {
    return handleMasterTotpLogin(password, rememberMe)
  }

  // 1. Buscar staff con TODOS sus venues (no solo el solicitado)
  // First query: get basic staff info to check if SUPERADMIN
  const staffBasic = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
    select: {
      id: true,
      venues: {
        where: { active: true },
        select: { role: true },
      },
    },
  })

  const isSuperadmin = staffBasic?.venues.some(sv => sv.role === StaffRole.SUPERADMIN) ?? false

  // Second query: get full staff with venues
  // SUPERADMIN can see ALL venues; OWNER/ADMIN also their suspended ones (hz:627e2d60:D8); others only operational venues
  const staff = await prisma.staff.findUnique({
    where: { email: email.toLowerCase() },
    include: {
      organizations: {
        where: { isPrimary: true, isActive: true },
        include: { organization: true },
        take: 1,
      },
      venues: {
        where: {
          active: true,
          ...(isSuperadmin
            ? {}
            : {
                OR: [
                  { venue: { status: { in: OPERATIONAL_VENUE_STATUSES } } },
                  { role: { in: ROLES_THAT_OPEN_A_SUSPENDED_VENUE }, venue: { status: { in: SUSPENDED_VENUE_STATUSES } } },
                ],
              }),
        },
        include: {
          venue: {
            select: {
              id: true,
              name: true,
              slug: true,
              logo: true,
              currency: true, // Locale-aware money formatting on the dashboard
              status: true, // Single source of truth for venue state
              kycStatus: true, // Include KYC status for frontend
              organizationId: true, // For deriving orgId in token generation
              // El login era PEOR que auth/status: omitía settings por completo, así que hasta
              // el primer refresco el sidebar no sabía ni de turnos ni de asistencia (Codex, hallazgo 1).
              settings: {
                select: {
                  enableShifts: true,
                  hiddenSidebarItems: true,
                  attendanceEnabled: true,
                  attendanceGraceMinutes: true,
                  requireClockInPhoto: true,
                },
              },
            },
          },
          permissionSet: true,
        },
      },
    },
  })

  if (!staff || !staff.password) {
    throw new AuthenticationError('Correo electrónico o contraseña incorrectos.')
  }
  // Una que opera va primero: con varias sucursales nunca se entra a la suspendida por default.
  if (!isSuperadmin)
    staff.venues.sort(
      (a, b) => Number(SUSPENDED_VENUE_STATUSES.includes(a.venue.status)) - Number(SUSPENDED_VENUE_STATUSES.includes(b.venue.status)),
    )

  if (!staff.active) {
    throw new AuthenticationError('Tu cuenta está desactivada')
  }

  // 2. Check if account is locked (FAANG security pattern)
  if (staff.lockedUntil && new Date() < staff.lockedUntil) {
    const minutesLeft = Math.ceil((staff.lockedUntil.getTime() - Date.now()) / 60000)
    throw new ForbiddenError(
      `Account temporarily locked due to too many failed login attempts. Please try again in ${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}.`,
    )
  }

  // 3. Verificar contraseña
  const passwordMatch = await bcrypt.compare(password, staff.password)
  if (!passwordMatch) {
    // Increment failed attempts
    const newAttempts = staff.failedLoginAttempts + 1
    const updates: any = { failedLoginAttempts: newAttempts }

    // Lock account after 5 failed attempts (FAANG best practice)
    // SECURITY: 60 min lockout (30 min was too short - 240 attempts/day possible)
    if (newAttempts >= 5) {
      updates.lockedUntil = new Date(Date.now() + 60 * 60 * 1000) // 60 minutes
      await prisma.staff.update({
        where: { id: staff.id },
        data: updates,
      })
      // Audit trail: an account lockout from repeated failed logins is a security
      // anomaly an owner audits — dual-write to ActivityLog. Fire-and-forget: never
      // block or fail the auth path. Individual wrong-password attempts (1-4) are
      // intentionally NOT logged here — that is high-frequency noise, and the 401
      // flood is already alertable from the request logs.
      void logAction({
        staffId: staff.id,
        venueId: venueId ?? staff.venues[0]?.venue?.id ?? null,
        action: 'ACCOUNT_LOCKED',
        entity: 'Staff',
        entityId: staff.id,
        data: { reason: 'too_many_failed_logins', failedAttempts: newAttempts },
      })
      throw new ForbiddenError('Account locked due to too many failed login attempts. Please try again in 60 minutes.')
    }

    await prisma.staff.update({
      where: { id: staff.id },
      data: updates,
    })
    throw new AuthenticationError('Correo electrónico o contraseña incorrectos.')
  }

  // 2.5. Verificar que el email esté verificado (FAANG pattern)
  if (!staff.emailVerified) {
    throw new ForbiddenError('Please verify your email before logging in. Check your inbox for the verification code.')
  }

  // 3. Si se especificó un venue, verificar acceso
  let selectedVenue = staff.venues[0] // Por defecto el primero

  if (venueId) {
    const venueAccess = staff.venues.find(sv => sv.venueId === venueId)
    if (!venueAccess) {
      throw new ForbiddenError('No tienes acceso a este establecimiento')
    }
    selectedVenue = venueAccess
  }

  // 3.5. World-Class Pattern (Stripe/Shopify): Allow OWNER login without venues if onboarding incomplete
  // This prevents chicken-and-egg problem: User needs to login to complete onboarding, but onboarding creates first venue
  if (!selectedVenue) {
    if (loginData.purpose === 'support-whatsapp') return createSupportPersonalLogin(staff, strongAuthAt, rememberMe)
    // Check if user has OWNER role in any venue (even if no active venues)
    const organization = staff.organizations[0]?.organization
    const hasOwnerRole = organization ? staff.email === organization.email : false // Primary owner (created during signup)

    // If OWNER and onboarding not completed, allow login with placeholder venueId
    if (hasOwnerRole && organization && !organization.onboardingCompletedAt) {
      // Generate token with placeholder venueId for onboarding flow
      const orgId = await getPrimaryOrganizationId(staff.id)
      const accessToken = jwtService.generateAccessToken(staff.id, orgId, 'pending', StaffRole.OWNER)
      const refreshToken = jwtService.generateRefreshToken(staff.id, orgId)

      // Reset failed attempts
      await prisma.staff.update({
        where: { id: staff.id },
        data: {
          lastLoginAt: new Date(),
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      })

      // Return with onboarding flag
      return {
        accessToken,
        refreshToken,
        staff: {
          id: staff.id,
          email: staff.email,
          firstName: staff.firstName,
          lastName: staff.lastName,
          organizationId: staff.organizations[0]?.organizationId ?? null,
          photoUrl: staff.photoUrl,
          phone: staff.phone,
          createdAt: staff.createdAt,
          lastLogin: staff.lastLoginAt,
          role: StaffRole.OWNER, // CRITICAL: Include role so frontend can detect OWNER status
          venues: [], // Empty venues array (user needs to complete onboarding)
        },
      }
    }

    // 3.6. Enterprise Pattern: Check for pending invitations before blocking
    // This allows users with no active venues but pending invitations to login
    // and be redirected to accept their invitations
    const pendingInvitations = await prisma.invitation.findMany({
      where: {
        email: staff.email.toLowerCase(),
        status: InvitationStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      select: {
        id: true,
        token: true,
        role: true,
        venue: { select: { id: true, name: true } },
        organization: { select: { id: true, name: true } },
        expiresAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 10, // Limit to 10 most recent
    })

    if (pendingInvitations.length > 0) {
      // User has pending invitations - allow login with limited access
      // Frontend will redirect to invitation acceptance flow
      const orgId = staff.organizations[0]?.organizationId ?? pendingInvitations[0].organization.id
      const accessToken = jwtService.generateAccessToken(staff.id, orgId, 'pending-invitation', StaffRole.VIEWER)
      const refreshToken = jwtService.generateRefreshToken(staff.id, orgId)

      // Reset failed attempts
      await prisma.staff.update({
        where: { id: staff.id },
        data: {
          lastLoginAt: new Date(),
          failedLoginAttempts: 0,
          lockedUntil: null,
        },
      })

      logger.info('User logged in with pending invitations (no active venues)', {
        staffId: staff.id,
        email: staff.email,
        pendingInvitationsCount: pendingInvitations.length,
      })

      return {
        accessToken,
        refreshToken,
        staff: {
          id: staff.id,
          email: staff.email,
          firstName: staff.firstName,
          lastName: staff.lastName,
          organizationId: orgId,
          photoUrl: staff.photoUrl,
          phone: staff.phone,
          createdAt: staff.createdAt,
          lastLogin: staff.lastLoginAt,
          role: StaffRole.VIEWER,
          venues: [],
        },
        // NEW: Include pending invitations for frontend to handle
        pendingInvitations: pendingInvitations.map(inv => ({
          id: inv.id,
          token: inv.token,
          role: inv.role,
          venueName: inv.venue?.name ?? null,
          venueId: inv.venue?.id ?? null,
          organizationName: inv.organization.name,
          organizationId: inv.organization.id,
          expiresAt: inv.expiresAt.toISOString(),
        })),
      }
    }

    // Not OWNER, no pending invitations, no venue access → error
    throw new ForbiddenError('No tienes acceso a ninguna sucursal', 'NO_VENUE_ACCESS')
  }

  // 4. Generar tokens con el venue seleccionado (derive orgId from venue)
  const selectedVenueOrgId = selectedVenue.venue.organizationId ?? staff.organizations[0]?.organizationId
  // Parte A (sesiones revocables): la Session nace ANTES que los tokens, porque su id
  // viaja como `sid` dentro de ambos. Sin ella el acceso web no se puede cancelar: el
  // middleware sólo sabe revocar un token que trae `sid`.
  //
  // 🔴 Sin `pos: true` a propósito. Ese flag baja el access a 10 minutos porque el POS
  // tiene carril de refresco; el dashboard NO refresca (ante un 401 manda al login), así
  // que marcarlo echaría al dueño de su panel cada 10 minutos.
  const session = await createSession({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    authMethod: AuthMethod.PASSWORD,
    strongAuthAt,
  })

  const accessToken = jwtService.generateAccessToken(staff.id, selectedVenueOrgId, selectedVenue.venueId, selectedVenue.role, rememberMe, {
    sid: session.id,
  })

  // `venueId` (4º) iba vacío hasta ahora; hay que rellenarlo para poder llegar a `opts` (5º).
  const refreshToken = jwtService.generateRefreshToken(staff.id, selectedVenueOrgId, rememberMe, selectedVenue.venueId, {
    sid: session.id,
  })

  // 🔴 [Auditoría 2026-08-30, P2] Sin este grant el refresh token queda HUÉRFANO: lleva `sid`,
  // así que `rotateGrant` lo trata como parte de una familia, no encuentra su fila y devuelve
  // REUTILIZADO — que no sólo rechaza el refresco, además REVOCA la sesión. Un token que se
  // suicida en su primer uso. Misma línea, mismo motivo, que en los dos logins móviles.
  await issueGrant(session.id, crypto.randomUUID(), refreshToken, refreshGrantExpiry(rememberMe))

  // 5. Actualizar último login y resetear intentos fallidos
  await prisma.staff.update({
    where: { id: staff.id },
    data: {
      lastLoginAt: new Date(),
      failedLoginAttempts: 0, // Reset failed attempts on successful login
      lockedUntil: null, // Clear any lock
    },
  })

  // 5.1. Access log. `lastLoginAt` keeps ONLY the most recent one: there is no history, and
  // the owner's audit screen reads exclusively from ActivityLog, so until now an auditor
  // could not see who signed in or when. We stamp the selected venue because that screen
  // filters by venueId; a sign-in with a null venueId would be invisible there.
  // Failed attempts are deliberately NOT recorded — they are high-frequency noise and are
  // already covered by ACCOUNT_LOCKED, which is the anomaly worth auditing.
  void logAction({
    staffId: staff.id,
    venueId: selectedVenue.venueId,
    action: 'STAFF_LOGIN',
    entity: 'Staff',
    entityId: staff.id,
    data: { source: 'dashboard', method: 'password', rememberMe: Boolean(rememberMe) },
    ipAddress: origin?.ipAddress,
    userAgent: origin?.userAgent,
  })

  // 6. Fetch custom role permissions for all venues
  const venueIds = staff.venues.map(sv => sv.venueId)
  const customRolePermissions = await prisma.venueRolePermission.findMany({
    where: {
      venueId: { in: venueIds },
    },
    select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
  })

  // 7. Fetch role display names for all venues (batch for efficiency)
  const uniqueRoles = [...new Set(staff.venues.map(sv => sv.role))]
  // Use first venue's ID for batch lookup (all venues may have different configs, so fetch per-venue)
  const roleDisplayNamesByVenue = new Map<string, Map<StaffRole, string>>()
  await Promise.all(
    venueIds.map(async vid => {
      const displayNames = await getRoleDisplayNames(vid, uniqueRoles)
      roleDisplayNamesByVenue.set(vid, displayNames)
    }),
  )

  // 8. Formatear respuesta with merged permissions
  const sanitizedStaff = {
    id: staff.id,
    email: staff.email,
    firstName: staff.firstName,
    lastName: staff.lastName,
    organizationId: staff.organizations[0]?.organizationId ?? null,
    photoUrl: staff.photoUrl,
    phone: staff.phone,
    createdAt: staff.createdAt,
    lastLogin: staff.lastLoginAt,
    venues: staff.venues.map(sv => {
      let permissions: string[]

      if (sv.permissionSet) {
        // Conjunto de Permisos: su lista exacta, con la misma función con la que autoriza el servidor (hz:58b9ff48:D2)
        permissions = resolveStaffVenuePermissions(sv)
      } else {
        // No permission set: use role-based resolution
        // Por el lector único: una lista exacta se lee como es; una fila heredada, como siempre (ver la función).
        const customPerms = customRolePermissions.find(crp => crp.venueId === sv.venueId && crp.role === sv.role)
        permissions = efectivosDeFilaParaLaSesionDelPanel(sv.role, customPerms)
      }

      const venueDisplayNames = roleDisplayNamesByVenue.get(sv.venueId)
      const roleDisplayName = venueDisplayNames?.get(sv.role) ?? DEFAULT_ROLE_DISPLAY_NAMES[sv.role]

      return {
        id: sv.venue.id,
        name: sv.venue.name,
        slug: sv.venue.slug,
        logo: sv.venue.logo,
        currency: sv.venue.currency,
        role: sv.role,
        roleDisplayName,
        status: sv.venue.status, // Single source of truth for venue state
        kycStatus: sv.venue.kycStatus, // KYC compliance status
        settings: sv.venue.settings ?? null,
        permissions, // Include permissions in response
        permissionSetId: sv.permissionSet?.id ?? null,
        permissionSetName: sv.permissionSet?.name ?? null,
      }
    }),
  }

  return {
    accessToken,
    refreshToken,
    staff: sanitizedStaff,
  }
}

/**
 * Permite a un Staff cambiar su contexto a un nuevo Venue y obtener nuevos tokens.
 * @param staffId - El ID del Staff que realiza la petición (del token actual).
 * @param orgId - El ID de la Organización del Staff (del token actual).
 * @param targetVenueId - El ID del Venue al que se desea cambiar.
 * @returns Nuevos accessToken y refreshToken con el contexto actualizado.
 */
export async function switchVenueForStaff(
  staffId: string,
  orgId: string,
  targetVenueId: string,
  source?: { sid?: string; origen?: 'POS'; terminalSerialNumber?: string },
) {
  // Declare roleInNewVenue variable at function scope with StaffRole type
  let roleInNewVenue: StaffRole

  // Get the staff with his venues to check roles
  const staff = await prisma.staff.findUnique({
    where: { id: staffId },
    include: {
      venues: {
        where: { active: true },
        select: {
          role: true,
          venue: { select: { id: true } },
        },
      },
    },
  })

  if (!staff) {
    throw new ForbiddenError('Usuario no encontrado.')
  }

  // Check roles
  const isSuperAdmin = staff.venues.some(sv => sv.role === StaffRole.SUPERADMIN)
  const isOwner = staff.venues.some(sv => sv.role === StaffRole.OWNER)

  // First check if venue exists
  const targetVenue = await prisma.venue.findUnique({
    where: { id: targetVenueId },
    select: {
      id: true,
      organizationId: true,
      status: true, // Include venue status for operational check
    },
  })

  if (!targetVenue) {
    throw new ForbiddenError('La sucursal solicitada no existe.')
  }

  // Si es SUPERADMIN, permitir acceso a cualquier venue
  if (isSuperAdmin) {
    // Los SUPERADMINs mantienen su rol SUPERADMIN incluso al cambiar de venue
    roleInNewVenue = StaffRole.SUPERADMIN
  }
  // Si es DUEÑO de la organización DESTINO, entra a cualquier sucursal de ella como OWNER.
  // 🔴 De ESA organización: ser dueño en otra no convierte a un mesero en dueño aquí.
  else if (isOwner && (await esDuenoDeLaOrganizacion(staffId, targetVenue.organizationId))) {
    roleInNewVenue = StaffRole.OWNER
  }
  // Para otros usuarios, verificar acceso normal al venue
  else {
    const staffVenueAccess = await prisma.staffVenue.findFirst({
      where: {
        staffId: staffId,
        venueId: targetVenueId,
        active: true,
      },
    })

    if (!staffVenueAccess) {
      throw new ForbiddenError('No tienes acceso a esta sucursal o el acceso está inactivo.')
    }

    roleInNewVenue = staffVenueAccess.role
  }

  // Security Enhancement: a non-operational venue only opens for SUPERADMIN and, if suspended (never CLOSED), for its OWNER/ADMIN: they
  // have to be able to see until when the plan is paid and to reactivate it (hz:627e2d60:D8).
  const abreLaSuspendida =
    ROLES_THAT_OPEN_A_SUSPENDED_VENUE.includes(roleInNewVenue) && SUSPENDED_VENUE_STATUSES.includes(targetVenue.status)
  if (!isSuperAdmin && !OPERATIONAL_VENUE_STATUSES.includes(targetVenue.status) && !abreLaSuspendida) {
    logger.warn('switchVenue rejected: venue not operational', {
      staffId,
      targetVenueId,
      venueStatus: targetVenue.status,
    })
    throw new ForbiddenError('La sucursal no está operacional. Contacta a soporte para más información.')
  }

  // 2. Generar un nuevo set de tokens (derive orgId from target venue)
  const targetOrgId = targetVenue.organizationId
  const sourceSession = source?.sid ? await prisma.session.findUnique({ where: { id: source.sid } }) : null
  if (source?.sid && (!sourceSession || sourceSession.staffId !== staffId || sourceSession.revokedAt)) {
    throw new ForbiddenError('Tu sesión ya no está disponible. Vuelve a iniciar sesión.')
  }
  // Parte A: cambiar de sucursal emite tokens NUEVOS, así que necesita su propia Session
  // — si no, el token del venue destino vuelve a ser uno que nadie puede cancelar.
  //
  // 🔴 `undefined` explícito en el 5º (rememberMe) para poder llegar al 6º (opts). Aquí
  // sólo se pasaban 4 argumentos, y `opts` en la posición de `rememberMe` no lo cacha
  // ningún tipo: los dos son opcionales.
  const session = await createSession({
    staffId,
    venueId: targetVenueId,
    authMethod: sourceSession?.authMethod ?? AuthMethod.PASSWORD,
    deviceId: sourceSession?.deviceId ?? null,
    parentSessionId: sourceSession?.id ?? null,
    strongAuthAt: sourceSession?.strongAuthAt ?? null,
  })

  const accessToken = jwtService.generateAccessToken(staffId, targetOrgId, targetVenueId, roleInNewVenue, undefined, {
    sid: session.id,
    ...(source?.origen === 'POS' || source?.terminalSerialNumber || sourceSession?.deviceId || sourceSession?.authMethod === 'PIN'
      ? { pos: true }
      : {}),
  })
  const refreshToken = jwtService.generateRefreshToken(staffId, targetOrgId, undefined, targetVenueId, { sid: session.id })

  // 🔴 [Auditoría 2026-08-30, P2] Sin este grant el refresh token queda HUÉRFANO: lleva `sid`,
  // así que `rotateGrant` lo trata como parte de una familia, no encuentra su fila y devuelve
  // REUTILIZADO — que no sólo rechaza el refresco, además REVOCA la sesión. Un token que se
  // suicida en su primer uso. Misma línea, mismo motivo, que en los dos logins móviles.
  await issueGrant(session.id, crypto.randomUUID(), refreshToken, refreshGrantExpiry())

  // `sessionId`: quien reemite a partir de otra sesión (fin del alta) tiene que poder cerrar ÉSTA si hubo un corte.
  return { accessToken, refreshToken, sessionId: session.id }
}

/**
 * Request password reset - generates token and sends email
 * SECURITY: Always returns success (no user enumeration)
 * @param data - Email address for reset
 */
export async function requestPasswordReset(data: RequestPasswordResetDto) {
  const { email } = data
  const normalizedEmail = email.toLowerCase()

  try {
    // 1. Find staff by email (case-insensitive)
    const staff = await prisma.staff.findUnique({
      where: { email: normalizedEmail },
      select: {
        id: true,
        email: true,
        emailVerified: true,
        firstName: true,
        active: true,
      },
    })

    // SECURITY: If email doesn't exist, return success anyway (no user enumeration)
    if (!staff) {
      logger.info(`Password reset requested for non-existent email: ${normalizedEmail}`)
      return { message: 'Si existe una cuenta con este email, recibirás un enlace de restablecimiento.' }
    }

    // 2. Check if email is verified.
    // Excepción (alta de landing con código): el prospecto nace con `emailVerified: false`, y si
    // pierde el correo de bienvenida o su código ESTE es su camino de regreso. Sólo a él: un
    // empleado sin contraseña y sin verificar entra aceptando su invitación, y una cuenta con
    // contraseña sin verificar sigue callada. Por eso lo decide `esProspectoDeLanding` y no
    // `password === null`. El link prueba el correo: `resetPassword` lo deja verificado.
    if (!staff.emailVerified && !(await esProspectoDeLanding(staff.id))) {
      logger.warn(`Password reset attempted for unverified email: ${normalizedEmail}`)
      // SECURITY: Don't reveal that email is unverified
      return { message: 'Si existe una cuenta con este email, recibirás un enlace de restablecimiento.' }
    }

    // 3. Check if account is active
    if (!staff.active) {
      logger.warn(`Password reset attempted for inactive account: ${normalizedEmail}`)
      // SECURITY: Don't reveal that account is inactive
      return { message: 'Si existe una cuenta con este email, recibirás un enlace de restablecimiento.' }
    }

    // 4-9. Token de un solo uso + correo con el enlace (compartido con el restablecimiento que pide el dueño).
    const emailSent = await enviarEnlaceDeRestablecimiento(staff)

    if (!emailSent) {
      logger.error(`Failed to send password reset email to: ${normalizedEmail}`)
      // Don't throw error - still return success for security
    } else {
      logger.info(`Password reset email sent successfully to: ${normalizedEmail}`)
    }

    // SECURITY: Always return same success message
    return { message: 'Si existe una cuenta con este email, recibirás un enlace de restablecimiento.' }
  } catch (error) {
    logger.error('Error in requestPasswordReset:', error)
    // SECURITY: Don't reveal internal errors
    return { message: 'Si existe una cuenta con este email, recibirás un enlace de restablecimiento.' }
  }
}

/**
 * Validate reset token
 * SECURITY: Uses SHA256 for O(1) lookup (prevents timing attacks)
 * @param token - Plain reset token from URL
 * @returns { valid: true } if valid (no email exposed)
 */
export async function validateResetToken(token: string) {
  // 1. SECURITY: SHA256 hash for O(1) database lookup (prevents timing attack)
  // With bcrypt, we'd need to iterate all tokens and compare each (O(n))
  // which reveals information via response timing
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex')

  // 2. Direct database lookup (constant time)
  const staff = await prisma.staff.findFirst({
    where: {
      resetToken: hashedToken,
    },
    select: {
      id: true,
      resetTokenExpiry: true,
      resetTokenUsedAt: true,
      password: true,
    },
  })

  // 3. Token not found
  if (!staff) {
    throw new BadRequestError('Este enlace de restablecimiento es inválido. Por favor solicita uno nuevo.')
  }

  // 4. Check if token has expired
  if (!staff.resetTokenExpiry || new Date() > staff.resetTokenExpiry) {
    throw new BadRequestError('Este enlace de restablecimiento ha expirado. Por favor solicita uno nuevo.')
  }

  // 5. Check if token has already been used
  if (staff.resetTokenUsedAt) {
    throw new BadRequestError('Este enlace de restablecimiento ya fue utilizado. Por favor solicita uno nuevo.')
  }

  // 6. SECURITY: Don't return email (even masked) - reduces information leakage
  // Email domain was previously exposed via masked format
  //
  // `isNewAccount` dice si esta cuenta NUNCA ha tenido contrasena — el caso del
  // alta por landing, que llega aqui por el magic link de bienvenida. La
  // pantalla lo usa para decir "Crea tu contrasena" en vez de "Restablecer
  // contrasena": a alguien que se registro hace un minuto, pedirle que
  // "restablezca" algo que nunca tuvo lo hace dudar de si se equivoco de correo.
  //
  // No filtra nada: para llegar hasta aqui ya hay que traer un token valido,
  // vigente y sin usar de ESA cuenta.
  return { valid: true, isNewAccount: staff.password === null }
}

/**
 * Reset password with token
 * SECURITY: Uses SHA256 for O(1) lookup + atomic update to prevent race conditions
 * @param data - Token and new password
 */
export async function resetPassword(data: ResetPasswordDto) {
  const { token, newPassword } = data

  // 1. SECURITY: SHA256 hash for O(1) database lookup (prevents timing attack)
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex')

  // 2. First verify token exists and is valid (for proper error messages)
  const staff = await prisma.staff.findFirst({
    where: {
      resetToken: hashedToken,
    },
    select: {
      id: true,
      email: true,
      resetTokenExpiry: true,
      resetTokenUsedAt: true,
    },
  })

  // 3. Token not found
  if (!staff) {
    throw new BadRequestError('Este enlace de restablecimiento es inválido. Por favor solicita uno nuevo.')
  }

  // 4. Check if token has expired
  if (!staff.resetTokenExpiry || new Date() > staff.resetTokenExpiry) {
    throw new BadRequestError('Este enlace de restablecimiento ha expirado. Por favor solicita uno nuevo.')
  }

  // 5. Check if token has already been used (informational only - atomic check below)
  if (staff.resetTokenUsedAt) {
    throw new BadRequestError('Este enlace de restablecimiento ya fue utilizado. Por favor solicita uno nuevo.')
  }

  // 🔴 D10 (28-oct): ¿es el prospecto de la landing que vuelve por «Continúa tu alta»? Se pregunta ANTES de fijar la
  // contraseña (sin contraseña es parte de la definición). Sólo a él se le da el boleto de entrada; una duda = como hoy.
  // Con el alta con código APAGADA su canje responde 404: no se entrega un boleto que nadie puede canjear (Codex r2).
  const eraProspectoDeLanding =
    altaLandingConCodigo() &&
    (await esProspectoDeLanding(staff.id).catch(error => {
      logger.warn('resetPassword: no se pudo saber si la cuenta era prospecto de la landing', { staffId: staff.id, error })
      return false
    }))
  // La fecha de ESTE cambio: el boleto queda atado a ella (abajo).
  const cambio = new Date()

  // 6. Hash new password
  const hashedPassword = await bcrypt.hash(newPassword, 10)

  // 7. SECURITY: Atomic update with condition to prevent race condition
  // Two simultaneous requests with the same token:
  // - Request A: Checks resetTokenUsedAt is null ✓
  // - Request B: Checks resetTokenUsedAt is null ✓ (same time)
  // - Request A: Updates password to "pass1"
  // - Request B: Updates password to "pass2" (overwrites!)
  // Solution: Include the condition IN the update query itself
  const updateResult = await prisma.staff.updateMany({
    where: {
      id: staff.id,
      resetToken: hashedToken, // Verify token hasn't changed
      resetTokenUsedAt: null, // CRITICAL: Only update if NOT already used
    },
    data: {
      password: hashedPassword,
      // El token llegó al correo de la cuenta: abrirlo PRUEBA ese correo. Misma escritura que la
      // contraseña (atómica con el token), así no hay cuenta con contraseña y sin verificar.
      emailVerified: true,
      resetToken: null, // Clear token
      resetTokenExpiry: null,
      resetTokenUsedAt: new Date(), // Mark as used
      lastPasswordReset: cambio,
      // Reset failed login attempts (fresh start)
      failedLoginAttempts: 0,
      lockedUntil: null,
    },
  })

  // 8. Check if update actually happened (race condition lost)
  if (updateResult.count === 0) {
    // Another request already used this token
    throw new BadRequestError('Este enlace de restablecimiento ya fue utilizado. Por favor solicita uno nuevo.')
  }

  // 9. Every open session on every device is already dead: `lastPasswordReset`
  // above is the cutoff `passwordChangeGuard` compares each token's `iat`
  // against, and it is enforced on all three rails — the auth middleware, the
  // TPV refresh and the mobile refresh.
  //
  // Same reset, second lever (Task 7): a JWT that carries a `sid` (Session
  // table, T1-T6) also needs its `Session` row closed — otherwise the corte
  // above and the Session rows stop agreeing. Best-effort, see
  // `cerrarSesionesNuevasPorCambioDeContrasena`.
  await cerrarSesionesNuevasPorCambioDeContrasena(staff.id)

  logger.info(`Password reset successfully for staff: ${staff.email}`)

  if (eraProspectoDeLanding) {
    // El MISMO boleto de 5 min del alta con código (`verificarCodigoDeLanding`): se firma DESPUÉS del corte de arriba, y su
    // canje es de un solo uso y vuelve a revisar los cortes con los tokens ya firmados (Codex codex-d10-r1.md #1–#3).
    const boleto = firmarBoletoDeAlta(staff.id, staff.email, { cambioMs: cambio.getTime(), huella: huellaDeContrasena(hashedPassword) })
    // 🔴 Codex r2: atado a ESTE cambio. Si mientras se cerraban las sesiones hubo otro cambio de contraseña (soporte), una
    // revocación de sesiones o una baja, no se entrega. Lo que pase DESPUÉS de esta lectura ya es posterior a la firma, y
    // eso lo rechaza el canje (`lastPasswordReset`/`sessionsRevokedAt` < fecha del boleto).
    const sigueSiendoEsteCambio = await prisma.staff.findFirst({
      where: {
        id: staff.id,
        active: true,
        password: hashedPassword,
        lastPasswordReset: cambio,
        // Estricto: una revocación en el mismo milisegundo también cuenta (Codex r4).
        OR: [{ sessionsRevokedAt: null }, { sessionsRevokedAt: { lt: cambio } }],
      },
      select: { id: true },
    })
    if (sigueSiendoEsteCambio) {
      const frontend = process.env.FRONTEND_URL || 'https://dashboard.avoqado.io'
      return { message: 'Listo, tu contraseña quedó guardada.', entrarUrl: `${frontend}/auth/entrar#boleto=${boleto}` }
    }
    logger.warn('resetPassword: la cuenta cambió mientras se cerraban las sesiones — sin boleto de entrada', { staffId: staff.id })
  }

  return { message: 'Contraseña restablecida exitosamente. Ya puedes iniciar sesión con tu nueva contraseña.' }
}
