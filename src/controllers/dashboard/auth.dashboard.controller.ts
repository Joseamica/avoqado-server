import { NextFunction, Request, Response } from 'express'
import { ipDelCliente } from '@/utils/clientIp'
import { confirmarCambioDeCorreo, solicitarCambioDeCorreo } from '../../services/dashboard/cambioDeCorreo.service'
import jwt from 'jsonwebtoken'
import { esTokenDeLaApi } from '../../utils/tokenDeLaApi'
import { ponerCookiesDeSesion } from '../../utils/cookiesDeSesion'
import prisma from '../../utils/prismaClient' // Corrected import path
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { AuthenticationError, GoneError } from '../../errors/AppError'
import { StaffRole, VenueStatus } from '@prisma/client'
import { UpdateAccountDto, RequestPasswordResetDto, ResetPasswordDto } from '../../schemas/dashboard/auth.schema'
import { motivoPinNuevoInvalido } from '../../schemas/common/pin.schema'
import logger from '../../config/logger'
import { requestEmailCode } from '../../services/dashboard/emailCode.service'
import * as authService from '../../services/dashboard/auth.service'
import bcrypt from 'bcrypt'
import { DEFAULT_PERMISSIONS, evaluatePermissionList } from '../../lib/permissions'
import { SELECT_FILA_DE_ROL, efectivosDeFila } from '../../lib/permisosDelRol'
import { resolveStaffVenuePermissions } from '../../lib/resolveEffectivePermissions'
import { getRoleDisplayNamesForVenues, DEFAULT_ROLE_DISPLAY_NAMES } from '../../services/dashboard/venueRoleConfig.dashboard.service'
import { logAction } from '../../services/dashboard/activity-log.service'
import { esChoqueDePin } from '../../services/invitation.service'
import { canjearBoletoDeAlta } from '../../services/onboarding/signup.service'
import { renovarSesionConLaSucursal, sucursalParaSesionSinSucursal } from '../../services/onboarding/sesionTrasElAlta'
import { buildAuthContextFromPayload } from '../../security'
import { esSuperadminReal, superadminPorConfirmar } from '../../services/access/rolVigente'
import { exigirPanelEn, panelEnSucursales } from '../../services/access/accesoAlPanel'
import { esSesionDelPanel } from '../../services/access/duenoDeEstaOrganizacion'
import { superadminSinSesion } from '../../services/access/sesionDeSuperadmin'
import { esSucursalReal } from '../../utils/sucursalDelToken'
import { verifyAccessToken } from '../../jwt.service'
import { decirDeQuienEs } from '../../middlewares/envioUnico.middleware'
import { isJtiRevoked } from '../../utils/tokenRevocation'
import {
  mensajeDeCorte,
  motivoDeSesionInvalidada,
  revokeAllSessions,
  cerrarSesionesDeStaff,
  cerrarSesionesNuevasPorCambioDeContrasena,
  olvidarCorteEnCache,
} from '../../utils/passwordChangeGuard'
import { activarSiPendiente, revokeSession } from '@/services/auth/session.service'
import { invalidateSession, isSessionAliveCached } from '@/services/auth/sessionCache'
import { faseDelRolloutLegacy } from '@/middlewares/authenticateToken.middleware'
import { esperaParaCambiarPinPropio } from '@/middlewares/pin-login-rate-limit.middleware'
import socketManager from '@/communication/sockets/managers/socketManager'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { SUSPENDED_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { zonaValida } from '@/utils/datetime'
import { resolveMasterCatalogAccess } from '@/services/master-catalog/masterCatalogAccess.service'
import { organizacionesDelDueno, panelDeLaSesion, type BusinessPanel } from '@/services/negocios/sucursalesDelDueno'
import { zonaDeLaSesion } from '@/services/negocios/sucursalesDelGerente'

/**
 * Simple deep merge for module config objects.
 * Matches the behavior of ModuleService.deepMerge for consistency.
 */
function deepMergeConfig(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
  const result = { ...target }
  for (const key in source) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      result[key] = deepMergeConfig((result[key] as Record<string, any>) || {}, source[key] as Record<string, any>)
    } else {
      result[key] = source[key]
    }
  }
  return result
}

/**
 * Enrich venues with organization-level inherited modules.
 * When a module is enabled at org level (OrganizationModule) but the venue
 * has no explicit VenueModule record for it, the module appears as inherited.
 *
 * Resolution: VenueModule (explicit, any state) → OrganizationModule (inherited) → absent
 */
async function enrichVenuesWithOrgModules(venues: Array<{ id?: string; organizationId?: string | null; modules?: any[] }>): Promise<void> {
  const orgIds = [...new Set(venues.map(v => v.organizationId).filter((id): id is string => !!id))]
  if (orgIds.length === 0) return

  const orgModules = await prisma.organizationModule.findMany({
    where: {
      organizationId: { in: orgIds },
      enabled: true,
      module: { active: true },
    },
    select: {
      organizationId: true,
      config: true,
      module: { select: { code: true, name: true, defaultConfig: true } },
    },
  })

  // Group by orgId for O(1) lookup
  const byOrg = new Map<string, typeof orgModules>()
  for (const om of orgModules) {
    if (!byOrg.has(om.organizationId)) byOrg.set(om.organizationId, [])
    byOrg.get(om.organizationId)!.push(om)
  }

  for (const venue of venues) {
    if (!venue.organizationId) continue
    const inherited = byOrg.get(venue.organizationId)
    if (!inherited) continue

    // Existing module codes (including disabled overrides) prevent inheritance
    const existingCodes = new Set((venue.modules || []).map((m: any) => m.module?.code).filter(Boolean))

    for (const om of inherited) {
      if (!existingCodes.has(om.module.code)) {
        if (!venue.modules) venue.modules = []
        // Deep merge: Module.defaultConfig + OrganizationModule.config (consistent with ModuleService)
        const baseConfig = (om.module.defaultConfig as Record<string, any>) || {}
        const orgConfig = (om.config as Record<string, any>) || {}
        const mergedConfig = deepMergeConfig(baseConfig, orgConfig)
        venue.modules.push({
          enabled: true,
          config: mergedConfig,
          module: { code: om.module.code, name: om.module.name },
        })
      }
    }
  }
}

const conMarcaBlanca = (venue: { modules?: any[] }) => !!venue.modules?.some(m => m.enabled && m.module?.code === 'WHITE_LABEL_DASHBOARD')

/**
 * Endpoint para verificar el estado de autenticación de un usuario.
 * Adaptado para el nuevo schema de Avoqado con Staff y StaffVenue.
 *
 * @param {Request} req - El objeto de la solicitud de Express.
 * @param {Response} res - El objeto de la respuesta de Express.
 */
export const getAuthStatus = async (req: Request, res: Response) => {
  const token = req.cookies?.accessToken // Consistente con el login
  logger.info('[AUTH] 📊 Status check', { hasToken: !!token })

  if (!token) {
    logger.info('[AUTH] 📊 No token - returning unauthenticated')
    return res.status(200).json({
      authenticated: false,
      user: null,
    })
  }

  try {
    const decoded = jwt.verify(token, process.env.ACCESS_TOKEN_SECRET!, { algorithms: ['HS256'] }) as any

    // Codex S2: la misma llave firma tokens que no son de acceso (MCP, clientes, refresh TPV).
    if (!esTokenDeLaApi(decoded)) {
      res.clearCookie('accessToken')
      return res.status(200).json({ authenticated: false, user: null })
    }

    // 🔴 Esta ruta NO lleva `authenticateTokenMiddleware` a proposito ("controller
    // handles token presence internally for flexibility"), asi que el corte de
    // sesion hay que aplicarlo AQUI o no se aplica: sin esto, tras "cerrar sesion
    // en todos mis dispositivos" —o tras un cambio de contrasena— los endpoints de
    // datos contestaban 401 y esta ruta seguia diciendo `authenticated: true`, y el
    // otro navegador o tablet se seguia pintando con sesion viva. Encontrado en la
    // pasada en vivo de /full-testing, no por una prueba.
    const motivoDelCorte = await motivoDeSesionInvalidada(decoded.sub, decoded.iat)
    if (motivoDelCorte) {
      logger.info('[AUTH] 📊 Session cut off - returning unauthenticated', { motivo: motivoDelCorte })
      res.clearCookie('accessToken')
      return res.status(200).json({
        authenticated: false,
        user: null,
        message: mensajeDeCorte(motivoDelCorte),
      })
    }

    // 🔴 hz:f26b3afc:D2, hz:0817eb11:D6, hz:89b928ef:D1 y hz:4c6cc82a:D1: esta ruta no pasa por `authenticateTokenMiddleware`, así que
    // hace SUS mismas revisiones: token revocado (`jti`), sesión cerrada (`sid`) o fase 4 sin ella; quien actúa en «Ver como», o el dueño
    // de un token SUPERADMIN, lo sigue siendo en la base; y la entrada de una persona SUPERADMIN trae su propia sesión. Si aquí dijera
    // `authenticated: true` a lo que la API contesta 401, el panel iría del login al inicio y de regreso, en ciclo.
    // Si la base no contesta: 503 sin borrar la cookie (una falla no cierra la sesión; el panel conserva su estado anterior).
    const superadmin = superadminPorConfirmar(decoded)
    let sesionCerrada = false
    let sigueSiendoSuperadmin = true
    try {
      sesionCerrada =
        (await isJtiRevoked(decoded.jti)) || (decoded.sid ? !(await isSessionAliveCached(decoded.sid)) : faseDelRolloutLegacy() >= 4)
      if (!sesionCerrada && superadmin) sigueSiendoSuperadmin = await esSuperadminReal(superadmin)
      if (!sesionCerrada && sigueSiendoSuperadmin) sesionCerrada = await superadminSinSesion(decoded, req)
    } catch (error) {
      logger.error('[AUTH] 📊 No se pudo confirmar la sesión', { staffId: decoded.sub, error })
      return res
        .status(503)
        .json({ error: 'ServiceUnavailable', message: 'No se pudo verificar tu sesión en este momento. Intenta de nuevo.' })
    }
    if (sesionCerrada) {
      logger.info('[AUTH] 📊 Session closed - returning unauthenticated', { conSid: !!decoded.sid })
      res.clearCookie('accessToken')
      return res.status(200).json({ authenticated: false, user: null, message: 'Sesión cerrada. Inicia sesión de nuevo.' })
    }

    const sesion = buildAuthContextFromPayload(decoded)

    if (!sigueSiendoSuperadmin) {
      res.clearCookie('accessToken')
      return res.status(200).json({ authenticated: false, user: null, message: 'Ya no eres SUPERADMIN. Inicia sesión de nuevo.' })
    }

    // La sesión nació sin sucursal (a media alta o con una invitación pendiente) y la persona ya tiene una: el alta se terminó sin el
    // navegador (H0, 28-oct) o aceptó una invitación, que no da sesión (hz:99e19f75:D9, D22). Aquí recibe la suya; sin esto, el asistente
    // de IA y Google Calendar le fallaban hasta 24 h. Nunca tumba el estado de sesión.
    if (!esSucursalReal(sesion.venueId) && !sesion.isImpersonating) {
      const sucursal = await sucursalParaSesionSinSucursal(sesion.userId).catch(error => {
        logger.warn('[AUTH] 📊 No se pudo buscar la sucursal de una sesión sin sucursal', { error })
        return null
      })
      if (sucursal) await renovarSesionConLaSucursal(sesion, res, sucursal)
    }

    // Buscar staff con venues y organization (World-Class Pattern: Need org to detect OWNER during onboarding)
    // hz:89b928ef:D1 (Codex r1 #2): sólo una persona ACTIVA. Dada de baja, su token de otro puesto ya no recibe el perfil (que,
    // con una fila SUPERADMIN activa, traería la lista de todas las sucursales) mientras se guardan los cortes de su sesión.
    const staff = await prisma.staff.findUnique({
      where: { id: decoded.sub, active: true },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        emailVerified: true,
        photoUrl: true,
        phone: true,
        createdAt: true,
        lastLoginAt: true,
        organizations: {
          where: { isActive: true, leftAt: null },
          include: { organization: true },
          // Fetch all active organizations (not just primary) to find OWNER orgs
        },
        venues: {
          where: { active: true },
          select: {
            role: true,
            pin: true,
            // El Conjunto de Permisos manda sobre el puesto, como en el login y en getUserAccess (hz:58b9ff48:D2).
            permissionSetId: true,
            permissionSet: true,
            venue: {
              select: {
                id: true,
                name: true,
                slug: true,
                logo: true,
                currency: true, // Locale-aware money formatting on the dashboard
                timezone: true, // Zona del negocio: el panel arma días y rangos con ella (D4)
                type: true, // Business type for sector-aware UI terminology
                status: true, // Single source of truth for venue state
                kycStatus: true, // Include KYC status for access control
                onboardingCompletedAt: true, // Sólo la trae la sucursal que creó el alta propia; la del equipo, no (hz:99e19f75:D9)
                // Contact & Address fields (needed for TPV purchase wizard pre-fill)
                address: true,
                city: true,
                state: true,
                zipCode: true,
                country: true,
                email: true,
                phone: true,
                // Organization info (needed for PlayTelecom white-label and multi-venue orgs)
                organizationId: true,
                organization: {
                  select: {
                    id: true,
                    name: true,
                    slug: true,
                  },
                },
                features: {
                  select: {
                    active: true,
                    feature: {
                      select: {
                        code: true,
                        name: true,
                      },
                    },
                  },
                },
                // Include modules for module-based access control (e.g., SERIALIZED_INVENTORY)
                venueModules: {
                  select: {
                    enabled: true,
                    config: true,
                    module: {
                      select: {
                        code: true,
                        name: true,
                      },
                    },
                  },
                },
                // Sidebar visibility settings
                settings: {
                  select: {
                    enableShifts: true,
                    hiddenSidebarItems: true,
                    attendanceEnabled: true, // el sidebar y la pantalla de asistencia lo necesitan para VER que está apagado
                    rotatingShiftsEnabled: true,
                    attendanceGraceMinutes: true,
                    requireClockInPhoto: true, // «Foto de entrada»: Asistencia marca «Sin foto» cuando la pide
                  },
                },
              },
            },
          },
        },
      },
    })

    if (!staff) {
      // 🔐 Special handling for Master TOTP login (synthetic SUPERADMIN user)
      if (decoded.sub === MASTER_ADMIN_PRINCIPAL_ID) {
        logger.info('🔐 [AUTH STATUS] Master Admin session detected')

        // Fetch ALL venues for SUPERADMIN access
        const allVenues = await prisma.venue.findMany({
          select: {
            id: true,
            name: true,
            slug: true,
            logo: true,
            currency: true,
            timezone: true,
            status: true,
            kycStatus: true,
            address: true,
            city: true,
            state: true,
            zipCode: true,
            country: true,
            email: true,
            phone: true,
            organizationId: true,
            organization: { select: { id: true, name: true } },
            features: {
              select: {
                active: true,
                feature: { select: { code: true, name: true } },
              },
            },
            venueModules: {
              select: {
                enabled: true,
                config: true,
                module: { select: { code: true, name: true } },
              },
            },
            settings: {
              select: {
                enableShifts: true,
                hiddenSidebarItems: true,
                attendanceEnabled: true, // el sidebar y la pantalla de asistencia lo necesitan para VER que está apagado
                rotatingShiftsEnabled: true,
                attendanceGraceMinutes: true,
                requireClockInPhoto: true, // «Foto de entrada»: Asistencia marca «Sin foto» cuando la pide
              },
            },
          },
        })

        const masterVenues = allVenues.map(venue => ({
          id: venue.id,
          name: venue.name,
          slug: venue.slug,
          logo: venue.logo,
          currency: venue.currency,
          timezone: zonaValida(venue.timezone),
          role: StaffRole.SUPERADMIN,
          roleDisplayName: DEFAULT_ROLE_DISPLAY_NAMES[StaffRole.SUPERADMIN],
          status: venue.status,
          kycStatus: venue.kycStatus,
          features: venue.features,
          modules: venue.venueModules,
          address: venue.address,
          city: venue.city,
          state: venue.state,
          zipCode: venue.zipCode,
          country: venue.country,
          email: venue.email,
          phone: venue.phone,
          organizationId: venue.organizationId,
          organization: venue.organization,
          settings: venue.settings,
          permissions: DEFAULT_PERMISSIONS[StaffRole.SUPERADMIN] || [],
        }))

        // Enrich with org-level inherited modules
        await enrichVenuesWithOrgModules(masterVenues)

        // Disable caching for sensitive auth status data
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
        res.setHeader('Pragma', 'no-cache')
        res.setHeader('Expires', '0')
        decirDeQuienEs(req, res, sesion)

        return res.status(200).json({
          authenticated: true,
          user: {
            id: MASTER_ADMIN_PRINCIPAL_ID,
            firstName: 'Master',
            lastName: 'Admin',
            email: process.env.MASTER_LOGIN_EMAIL || 'master@avoqado.io',
            emailVerified: true,
            photoUrl: null,
            phone: null,
            organizationId: null,
            role: StaffRole.SUPERADMIN, // Explicit role for frontend redirect
            isMasterLogin: true, // Flag for frontend to identify master session
            createdAt: new Date(),
            lastLogin: new Date(),
            venues: masterVenues,
          },
          allVenues: masterVenues,
        })
      }

      res.clearCookie('accessToken') // Nombre correcto
      return res.status(200).json({
        authenticated: false,
        user: null,
      })
    }

    // Define venue type with features, modules and role
    interface VenueWithFeatures {
      id: string
      name: string
      slug: string
      logo: string | null
      currency?: string // ISO 4217 code for money formatting
      timezone?: string // IANA; una inválida sale como America/Mexico_City (zonaValida)
      type?: string // Business type for sector-aware UI terminology
      role?: any
      roleDisplayName?: string // Custom display name for the role (per-venue)
      status?: VenueStatus // Single source of truth for venue state
      kycStatus?: string | null // Include KYC verification status
      features?: any[]
      modules?: any[] // VenueModule with Module data for module-based access control
      // Contact & Address fields (needed for TPV purchase wizard pre-fill)
      address?: string | null
      city?: string | null
      state?: string | null
      zipCode?: string | null
      country?: string | null
      email?: string | null
      phone?: string | null
      // Organization info (needed for VenuesSwitcher grouping)
      organizationId?: string
      organization?: { id: string; name: string } | null
      // Sidebar visibility settings
      settings?: {
        enableShifts: boolean
        hiddenSidebarItems: string[]
        attendanceEnabled?: boolean
        rotatingShiftsEnabled?: boolean
        attendanceGraceMinutes?: number
      } | null
      // PIN for TPV access (user's own PIN, venue-specific)
      pin?: string | null
    }

    // Check if user is a SUPERADMIN in any venue
    const isSuperAdmin = staff.venues.some(sv => sv.role === StaffRole.SUPERADMIN)
    const isOwner = staff.venues.some(sv => sv.role === StaffRole.OWNER)
    let allVenues: VenueWithFeatures[] = []

    const roleDisplayNames = await getRoleDisplayNamesForVenues(staff.venues.map(sv => ({ venueId: sv.venue.id, role: sv.role })))

    const directVenues: VenueWithFeatures[] = staff.venues.map(sv => ({
      id: sv.venue.id,
      name: sv.venue.name,
      slug: sv.venue.slug,
      logo: sv.venue.logo,
      currency: sv.venue.currency,
      timezone: zonaValida(sv.venue.timezone), // sin ella todo el panel usaba la hora de CDMX en cualquier sucursal (D4)
      type: sv.venue.type, // Business type for sector-aware UI
      role: sv.role,
      roleDisplayName: roleDisplayNames.get(`${sv.venue.id}:${sv.role}`) ?? DEFAULT_ROLE_DISPLAY_NAMES[sv.role as StaffRole],
      status: sv.venue.status, // Single source of truth
      kycStatus: sv.venue.kycStatus, // Include KYC status
      features: sv.venue.features, // Incluir las features
      modules: sv.venue.venueModules, // Include modules for module-based access control
      // Contact & Address fields (needed for TPV purchase wizard pre-fill)
      address: sv.venue.address,
      city: sv.venue.city,
      state: sv.venue.state,
      zipCode: sv.venue.zipCode,
      country: sv.venue.country,
      email: sv.venue.email,
      phone: sv.venue.phone,
      // Organization info (needed for PlayTelecom white-label and multi-venue orgs)
      organizationId: sv.venue.organizationId,
      organization: sv.venue.organization,
      settings: sv.venue.settings,
      // hz:c2c36bfb:D3: en «Ver como» no sale el PIN de la persona suplantada (la identifica en la terminal); el campo se queda.
      pin: sesion.isImpersonating ? null : sv.pin,
    }))

    // Create a map of venue IDs that user already has a direct relationship with
    const directVenueIds = new Set(directVenues.map(v => v.id))

    // Fetch custom role permissions for direct venues
    const venueIds = staff.venues.map(sv => sv.venue.id)
    const customRolePermissions = await prisma.venueRolePermission.findMany({
      where: {
        venueId: { in: venueIds },
      },
      select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
    })

    // If SUPERADMIN, fetch ALL venues in the system (including suspended/closed for management)
    if (isSuperAdmin) {
      const allSystemVenues = await prisma.venue.findMany({
        // SUPERADMIN sees ALL venues - no status filter (they need to manage suspended venues too)
        select: {
          id: true,
          name: true,
          slug: true,
          logo: true,
          currency: true,
          timezone: true,
          type: true, // Business type for sector-aware UI terminology
          status: true, // Single source of truth
          kycStatus: true, // Include KYC status
          // Contact & Address fields (needed for TPV purchase wizard pre-fill)
          address: true,
          city: true,
          state: true,
          zipCode: true,
          country: true,
          email: true,
          phone: true,
          // Organization info (needed for VenuesSwitcher grouping)
          organizationId: true,
          organization: {
            select: {
              id: true,
              name: true,
            },
          },
          features: {
            select: {
              active: true,
              feature: {
                select: {
                  code: true,
                  name: true,
                },
              },
            },
          },
          // Include modules for module-based access control (e.g., SERIALIZED_INVENTORY)
          venueModules: {
            select: {
              enabled: true,
              config: true,
              module: {
                select: {
                  code: true,
                  name: true,
                },
              },
            },
          },
          settings: {
            select: {
              enableShifts: true,
              hiddenSidebarItems: true,
              attendanceEnabled: true, // el sidebar y la pantalla de asistencia lo necesitan para VER que está apagado
              rotatingShiftsEnabled: true,
              attendanceGraceMinutes: true,
              requireClockInPhoto: true, // «Foto de entrada»: Asistencia marca «Sin foto» cuando la pide
            },
          },
        },
      })

      allVenues = allSystemVenues.map(venue => ({
        id: venue.id,
        name: venue.name,
        slug: venue.slug,
        logo: venue.logo,
        currency: venue.currency,
        timezone: zonaValida(venue.timezone),
        type: venue.type, // Business type for sector-aware UI
        status: venue.status, // Single source of truth
        kycStatus: venue.kycStatus, // Include KYC status
        features: venue.features,
        modules: venue.venueModules, // Include modules
        // Contact & Address fields (needed for TPV purchase wizard pre-fill)
        address: venue.address,
        city: venue.city,
        state: venue.state,
        zipCode: venue.zipCode,
        country: venue.country,
        email: venue.email,
        phone: venue.phone,
        // Organization info (needed for VenuesSwitcher grouping)
        organizationId: venue.organizationId,
        organization: venue.organization,
        settings: venue.settings,
      }))

      // Add all system venues to user's venues array (if not already there)
      // with SUPERADMIN role
      for (const venue of allVenues) {
        if (!directVenueIds.has(venue.id)) {
          directVenues.push({
            ...venue,
            role: StaffRole.SUPERADMIN,
            roleDisplayName: DEFAULT_ROLE_DISPLAY_NAMES[StaffRole.SUPERADMIN],
          })
        }
      }
    } else if (isOwner) {
      // For OWNER, fetch all venues from organizations where user has OWNER role
      // This fixes the bug where primary org was used instead of the org where user is OWNER
      const ownerOrgIds = organizacionesDelDueno(staff.organizations, staff.venues)

      if (ownerOrgIds.length === 0) {
        // Ni membresía OWNER ni ficha OWNER con membresía activa: la organización de su primera ficha OWNER.
        const ownerVenue = staff.venues.find(sv => sv.role === StaffRole.OWNER)
        if (ownerVenue?.venue.organizationId) {
          ownerOrgIds.push(ownerVenue.venue.organizationId)
        }
      }

      if (ownerOrgIds.length === 0) {
        // No owner orgs found, just use direct venues
        allVenues = directVenues
      } else {
        const orgVenues = await prisma.venue.findMany({
          where: {
            organizationId: { in: ownerOrgIds },
            // Suspender apaga `active`: sin esto, a su dueño se le desaparece y no puede reactivarla (hz:627e2d60:D8).
            OR: [{ active: true }, { status: { in: SUSPENDED_VENUE_STATUSES } }],
          },
          select: {
            id: true,
            name: true,
            slug: true,
            logo: true,
            currency: true,
            timezone: true,
            type: true, // Business type for sector-aware UI terminology
            status: true, // Single source of truth
            kycStatus: true, // Include KYC status
            // Contact & Address fields (needed for TPV purchase wizard pre-fill)
            address: true,
            city: true,
            state: true,
            zipCode: true,
            country: true,
            email: true,
            phone: true,
            // Organization info (needed for VenuesSwitcher grouping)
            organizationId: true,
            organization: {
              select: {
                id: true,
                name: true,
              },
            },
            features: {
              select: {
                active: true,
                feature: {
                  select: {
                    code: true,
                    name: true,
                  },
                },
              },
            },
            // Include modules for module-based access control (e.g., SERIALIZED_INVENTORY)
            venueModules: {
              select: {
                enabled: true,
                config: true,
                module: {
                  select: {
                    code: true,
                    name: true,
                  },
                },
              },
            },
            settings: {
              select: {
                enableShifts: true,
                hiddenSidebarItems: true,
                attendanceEnabled: true, // el sidebar y la pantalla de asistencia lo necesitan para VER que está apagado
                rotatingShiftsEnabled: true,
                attendanceGraceMinutes: true,
                requireClockInPhoto: true, // «Foto de entrada»: Asistencia marca «Sin foto» cuando la pide
              },
            },
          },
        })

        allVenues = orgVenues.map(venue => ({
          id: venue.id,
          name: venue.name,
          slug: venue.slug,
          logo: venue.logo,
          currency: venue.currency,
          timezone: zonaValida(venue.timezone),
          type: venue.type, // Business type for sector-aware UI
          status: venue.status, // Single source of truth
          kycStatus: venue.kycStatus, // Include KYC status
          features: venue.features,
          modules: venue.venueModules, // Include modules
          // Contact & Address fields (needed for TPV purchase wizard pre-fill)
          address: venue.address,
          city: venue.city,
          state: venue.state,
          zipCode: venue.zipCode,
          country: venue.country,
          email: venue.email,
          phone: venue.phone,
          // Organization info (needed for VenuesSwitcher grouping)
          organizationId: venue.organizationId,
          organization: venue.organization,
          settings: venue.settings,
        }))

        // Add all organization venues to user's venues array (if not already there)
        // with OWNER role
        for (const venue of allVenues) {
          if (!directVenueIds.has(venue.id)) {
            directVenues.push({
              ...venue,
              role: StaffRole.OWNER,
              roleDisplayName: DEFAULT_ROLE_DISPLAY_NAMES[StaffRole.OWNER],
            })
          }
        }
      } // Close the else block for ownerOrgIds.length > 0
    }

    // Enrich venues with org-level inherited modules (e.g., WHITE_LABEL_DASHBOARD at org level)
    await enrichVenuesWithOrgModules(directVenues)
    await enrichVenuesWithOrgModules(allVenues)

    // Determine highest role (World-Class Pattern: Detect OWNER even without venues during onboarding)
    let highestRole = staff.venues.length > 0 ? staff.venues[0].role : null
    if (isSuperAdmin) {
      highestRole = StaffRole.SUPERADMIN
    } else if (staff.venues.some(sv => sv.role === StaffRole.OWNER)) {
      highestRole = StaffRole.OWNER
    } else if (staff.venues.length === 0) {
      // Check if staff is primary OWNER during onboarding (Stripe/Shopify pattern)
      const primaryStaffOrg = staff.organizations.find(so => so.isPrimary)
      const primaryOrg = primaryStaffOrg?.organization
      const isPrimaryOwner = primaryOrg ? staff.email === primaryOrg.email : false
      const onboardingIncomplete = primaryOrg ? !primaryOrg.onboardingCompletedAt : false

      if (isPrimaryOwner && onboardingIncomplete) {
        highestRole = StaffRole.OWNER
      }
    }

    // hz:e255fb63:D1: sin el campo, entra (así lo lee también un panel de antes). «Ver como» no lo mira. Si la base falla aquí no se cierra
    // la sesión: el que manda es el freno de cada petición.
    const panel = sesion.isImpersonating
      ? new Map<string, boolean>()
      : await panelEnSucursales(
          staff.id,
          directVenues.map(v => v.id),
        ).catch((error: unknown) => {
          logger.warn('[AUTH] No se pudo leer a qué sucursales entra por el panel', { userId: staff.id, error })
          return null
        })

    const veReportes = new Set<string>()
    // Enrich all venues with custom role permissions
    const enrichedVenues = directVenues.map(venue => {
      const customPerms = customRolePermissions.find(crp => crp.venueId === venue.id && crp.role === venue.role)

      // Un Conjunto de Permisos es su lista exacta, la misma con la que autoriza el servidor (hz:58b9ff48:D2). Sin conjunto, por el
      // lector único (hz:e255fb63:D3).
      const asignacion = staff.venues.find(sv => sv.venue.id === venue.id)
      const permissions = asignacion?.permissionSet
        ? resolveStaffVenuePermissions(asignacion)
        : efectivosDeFila(venue.role as StaffRole, customPerms)
      if (evaluatePermissionList(permissions, 'reports:read')) veReportes.add(venue.id)

      return {
        ...venue,
        permissions, // Add permissions to each venue
        ...(panel?.get(venue.id) === false && { panel: false }),
      }
    })

    // Onboarding completion signal — authoritative and INDEPENDENT of venue count.
    // The V2 wizard can now create a PROVISIONAL venue mid-onboarding (so Steps 8/9
    // — payment providers + buy TPV — have a real venueId). That means "has venues"
    // is no longer a reliable "onboarding done" proxy. The frontend routing must
    // gate on this flag instead, otherwise a mid-onboarding OWNER with a provisional
    // venue would be bounced into a half-built dashboard.
    const primaryStaffOrgForOnboarding = staff.organizations.find(so => so.isPrimary) ?? staff.organizations[0]
    // Su alta quedó a medias, pero el equipo ya le creó una sucursal ahí y ella la aceptó como dueña: entra a su panel (hz:99e19f75:D9).
    // Se decide aquí y NO marcando la organización: esa marca en null es lo que recupera un alta ya pagada (`altas-a-medio-pago`), frena un
    // segundo cobro mientras el primero va en vuelo y le da su código a quien se registró desde la landing.
    const altaTerminada = primaryStaffOrgForOnboarding?.organization?.onboardingCompletedAt != null
    const onboardingCompleted =
      altaTerminada ||
      staff.venues.some(
        sv =>
          sv.role === StaffRole.OWNER &&
          sv.venue.organizationId === primaryStaffOrgForOnboarding?.organizationId &&
          sv.venue.onboardingCompletedAt === null,
      )

    // V2 wizard detection: resolve wizardVersion whenever onboarding is incomplete
    // (not only when there are zero venues — a provisional venue would otherwise
    // leave this null and the frontend would fall back to the deprecated /onboarding).
    let wizardVersion: number | null = null
    if (highestRole === StaffRole.OWNER && (enrichedVenues.length === 0 || !onboardingCompleted)) {
      const primaryOrgId = staff.organizations[0]?.organizationId
      if (primaryOrgId) {
        const progress = await prisma.onboardingProgress.findUnique({
          where: { organizationId: primaryOrgId },
          select: { wizardVersion: true },
        })
        wizardVersion = progress?.wizardVersion ?? null
      }
    }

    // WHY: This is a visibility hint, never an authorization cache. Reuse the
    // same live tenant/entitlement/module/config authority as the endpoint so
    // hidden or malformed organizations cause no catalog probe in the client.
    const organizationMemberships = await Promise.all(
      staff.organizations.map(async membership => {
        let masterCatalogVisible = false
        try {
          const access = await resolveMasterCatalogAccess({
            organizationId: membership.organizationId,
            principal: { type: 'HUMAN', staffId: staff.id, impersonating: false },
            capability: 'READ_CONTENT',
            requiredGate: 'CORE',
          })
          masterCatalogVisible = access.reasonCode === 'ACCESSIBLE' && access.canRead
        } catch (error) {
          // WHY: this field is only a fail-closed navigation hint. A catalog
          // dependency outage must hide that entry, never invalidate the
          // user's otherwise healthy dashboard session.
          logger.warn('[AUTH] Master catalog visibility unavailable', {
            organizationId: membership.organizationId,
            staffId: staff.id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        return {
          organizationId: membership.organizationId,
          organizationName: membership.organization.name,
          role: membership.role,
          masterCatalogVisible,
        }
      }),
    )

    // «Todos mis negocios». Tres formas en la respuesta: sin el campo = no le toca; null = no se pudo leer; objeto = leído.
    let businessPanel: BusinessPanel | null | undefined
    if (highestRole === StaffRole.OWNER && !sesion.isImpersonating && directVenues.length >= 2) {
      try {
        const organizacionesConMarcaBlanca = new Set<string>()
        for (const venue of directVenues) {
          if (venue.organizationId && conMarcaBlanca(venue)) organizacionesConMarcaBlanca.add(venue.organizationId)
        }
        businessPanel = await panelDeLaSesion(staff.id, organizacionesConMarcaBlanca)
      } catch (error) {
        logger.warn('[AUTH] 📊 No se pudo leer el panel de varios negocios', { userId: staff.id, error })
        businessPanel = null
      }
    }

    // Las que ve juntas sin ser su dueño, con las mismas tres formas. Lo que falta revisar lo revisa `zonaDeLaSesion`, igual que la ruta.
    let zonePanel: { venues: number } | null | undefined
    if (!isSuperAdmin && esSesionDelPanel(sesion)) {
      const negociosSuyos = new Set(organizacionesDelDueno(staff.organizations, staff.venues))
      const esSuya = (v: VenueWithFeatures) =>
        (directVenueIds.has(v.id) && v.role === StaffRole.OWNER) || negociosSuyos.has(v.organizationId!)
      const candidatas = enrichedVenues
        .filter(v => directVenueIds.has(v.id) && !esSuya(v) && !conMarcaBlanca(v) && veReportes.has(v.id))
        .map(v => v.id)
      const propias = isOwner ? enrichedVenues.filter(esSuya) : []
      // Casi todos trabajan en una sola sucursal: a ésos no les cuesta ninguna consulta.
      // Con marca blanca en lo suyo no se ofrece: el panel regresa a ese dueño a su sucursal.
      if (candidatas.length > 0 && candidatas.length + propias.length >= 2 && !propias.some(conMarcaBlanca)) {
        zonePanel = panel
          ? await zonaDeLaSesion(
              candidatas.filter(id => panel.get(id) === true),
              propias.map(v => v.id),
              staff.id,
            )
          : null
      }
    }

    // Formatear respuesta
    const userPayload = {
      id: staff.id,
      firstName: staff.firstName,
      lastName: staff.lastName,
      email: staff.email,
      emailVerified: staff.emailVerified, // Changed from isVerified to emailVerified for frontend compatibility
      photoUrl: staff.photoUrl,
      phone: staff.phone,
      organizationId: staff.organizations[0]?.organizationId ?? null,
      role: highestRole, // Add explicit role field
      wizardVersion, // V2 onboarding wizard version (null = legacy/v1, 2 = new setup wizard)
      onboardingCompleted, // Authoritative onboarding-done flag (independent of venue count)
      createdAt: staff.createdAt,
      lastLogin: staff.lastLoginAt,
      venues: enrichedVenues, // Use enriched venues with permissions
      organizationMemberships,
      ...(businessPanel !== undefined && { businessPanel }),
      ...(zonePanel !== undefined && { zonePanel }),
    }

    // Disable caching for sensitive auth status data
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.setHeader('Expires', '0')

    logger.info('[AUTH] 📊 Status check complete - authenticated', {
      userId: staff.id,
      role: highestRole,
      venueCount: enrichedVenues.length,
    })

    decirDeQuienEs(req, res, sesion)
    return res.status(200).json({
      authenticated: true,
      user: userPayload,
      allVenues: isSuperAdmin || highestRole === StaffRole.OWNER ? allVenues : [], // Provide all venues for SUPERADMIN and OWNER
    })
  } catch (error) {
    logger.warn('[AUTH] 📊 Status check failed - clearing cookie', { error: (error as Error).message })
    res.clearCookie('accessToken')

    if (error instanceof jwt.TokenExpiredError) {
      return res.status(200).json({
        authenticated: false,
        user: null,
        message: 'Token expired',
      })
    }

    return res.status(200).json({
      authenticated: false,
      user: null,
    })
  }
}

function setLoginCookies(res: Response, accessToken: string, refreshToken: string, rememberMe: boolean) {
  // Cookie maxAge must match JWT expiration to prevent premature logout
  // JWT expires in: 24h (normal) or 30 days (rememberMe)
  const accessTokenMaxAge = rememberMe ? 30 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000
  const refreshTokenMaxAge = rememberMe ? 90 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000

  // Establecer cookies
  res.cookie('accessToken', accessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
    sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax', // Use 'none' for cross-domain in production and staging
    maxAge: accessTokenMaxAge,
    path: '/',
    // No domain specified for cross-domain deployment (Cloudflare + Render)
  })

  res.cookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
    sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax', // Use 'none' for cross-domain in production and staging
    maxAge: refreshTokenMaxAge,
    path: '/',
    // No domain specified for cross-domain deployment (Cloudflare + Render)
  })
}

export async function requestEmailCodeController(req: Request, res: Response, next: NextFunction) {
  try {
    res.json(await requestEmailCode(req.body))
  } catch (error) {
    next(error)
  }
}

export async function verifyEmailCodeController(req: Request, res: Response, next: NextFunction) {
  try {
    const result = await authService.loginWithEmailCode(req.body, { ipAddress: ipDelCliente(req), userAgent: req.get('user-agent') })
    setLoginCookies(res, result.accessToken, result.refreshToken, false)
    res.json({
      success: true,
      user: result.staff,
      businessCreated: result.businessCreated,
      recoveredSignup: result.recoveredSignup,
      ...('pendingInvitations' in result ? { pendingInvitations: result.pendingInvitations } : {}),
    })
  } catch (error) {
    next(error)
  }
}

export async function dashboardLoginController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    logger.info('[AUTH] 🔐 Login attempt started', { email: req.body.email })
    const loginData = req.body
    const rememberMe = loginData.rememberMe === true

    // Llamar al servicio
    const result = await authService.loginStaff(loginData, {
      ipAddress: ipDelCliente(req),
      userAgent: req.get('user-agent'),
    })
    const { accessToken, refreshToken, staff } = result
    logger.info('[AUTH] 🔐 Login service success', { staffId: staff.id, email: staff.email })

    setLoginCookies(res, accessToken, refreshToken, rememberMe)
    logger.info('[AUTH] 🔐 Login complete - cookies set', { staffId: staff.id })

    // Respuesta exitosa
    // Include tokens in body for mobile apps (iOS/Android) that can't read httpOnly cookies
    // Web dashboard uses the cookies, mobile apps use the body tokens
    res.status(200).json({
      success: true,
      message: 'Login exitoso',
      user: staff, // Ya viene sanitizado del servicio
      accessToken, // For mobile apps (stored in Keychain/SecureStorage)
      refreshToken, // For mobile apps
      // Igual que la entrada con Google: sin esto la pantalla nunca lleva a la invitación pendiente (hz:99e19f75:D15).
      ...('pendingInvitations' in result ? { pendingInvitations: result.pendingInvitations } : {}),
    })
  } catch (error) {
    logger.error('[AUTH] 🔐 Login failed', { email: req.body?.email, error })
    next(error)
  }
}

export const dashboardLogoutController = async (req: Request, res: Response) => {
  logger.info('[AUTH] 🚪 Logout request received')
  try {
    // Sign-out audit entry. This route deliberately carries NO authentication middleware
    // (logging out has to work even after the token has expired), so the identity is taken
    // from the token by verifying its SIGNATURE. Never with `jwt.decode`: unverified,
    // anyone could send a forged cookie and pollute the audit trail with sign-outs under
    // someone else's name, which is worse than having no record at all.
    // If there is no verifiable identity we write nothing — a row without an actor says
    // nothing — and the logout proceeds as usual: this can never prevent signing out.
    // The dedicated try/catch is NOT decorative: the catch below turns ANY exception into
    // "Error al cerrar sesión", so without this guard a stumble while writing the audit
    // entry would leave someone unable to sign out. The audit trail is best-effort;
    // signing out is not.
    // "Cerrar sesión en TODOS mis dispositivos" travels as a flag on the sign-out
    // the client already calls, which is where Square puts it too: signing out
    // offers "this session" or "all sessions", and "all" reaches the Dashboard,
    // the POS and the KDS alike. It is answered honestly below — `allDevices`
    // in the response is what ACTUALLY happened, never what was requested.
    const wantsAllDevices = req.body?.allDevices === true
    let revokedEverywhere = false

    try {
      const authHeader = req.headers?.authorization
      const logoutToken = req.cookies?.accessToken ?? (authHeader?.startsWith('Bearer ') ? authHeader.substring(7) : undefined)
      if (logoutToken) {
        const payload = verifyAccessToken(logoutToken)
        if (payload?.sub) {
          // 🔴 `payload` comes from verifyAccessToken — the SIGNATURE, never
          // `jwt.decode`. This route deliberately carries no auth middleware, so
          // a decoded-not-verified `sub` would let anyone post a forged cookie
          // and kill every session of any staff id they can guess: a one-request
          // lockout of the owner, from an endpoint that asks for no credentials.
          // 🔴 [Auditoría 2026-08-30, P1] Revocar LA sesión de este token. Al darle sesiones
          // revocables al dashboard le puse el claim `sid` al login y no toqué el logout: quedó
          // la maquinaria de revocar con el botón desconectado, así que «cerrar sesión» sólo
          // borraba la cookie y el token seguía valiendo hasta 24 h (30 días con «recuérdame»).
          // Una copia guardada —laptop compartida, token pegado en un ticket de soporte— seguía
          // dentro después de que el dueño creyera haber salido.
          //
          // Los tres pasos van juntos siempre, por lo que ya se midió en vivo en el relevo por
          // PIN: revocar escribe en la base, pero el middleware pregunta a una caché de 60 s y el
          // socket abierto vive aparte. Best-effort con su propio try: salir NO puede fallar
          // porque Postgres tropiece — lo peor que pasa entonces es que el token muera por
          // vencimiento, que es exactamente donde estábamos antes de este arreglo.
          // hz:4e87da3e:D11: «en todos lados» sólo con una llave cuya sesión seguía VIVA al salir. Una llave ya revocada (robada
          // y cerrada, aún sin vencer) no puede sacar a su dueño de todos sus aparatos. Sin `sid` (llave vieja), como siempre.
          let sesionVivaAlSalir = !payload.sid
          if (payload.sid) {
            try {
              // hz:4e87da3e:D2 (Codex código r1 #4): salir con la llave de un relevo que no se había usado es su primer uso:
              // cierra antes a quien salía en esa tablet, como el «Cerrar sesión» del POS. En su propio try (Codex código r2 #5):
              // si tropieza, esta sesión se revoca igual.
              try {
                await activarSiPendiente(payload.sid)
              } catch (activarError) {
                logger.error('[AUTH] 🚪 No se pudo activar el relevo de este token al cerrar sesión', activarError)
              }
              // hz:5e806e4b:D7: la lápida sólo si ESTA salida cerró la fila; si ya la había cerrado otro (un relevo),
              // conserva su motivo.
              if ((await revokeSession(payload.sid, 'logout')) === 1) {
                sesionVivaAlSalir = true
                await invalidateSession(payload.sid, 'logout')
              }
              socketManager.disconnectBySession(payload.sid)
            } catch (revokeError) {
              logger.error('[AUTH] 🚪 No se pudo revocar la sesión de este token al cerrar sesión', revokeError)
            }
          }

          if (wantsAllDevices && !sesionVivaAlSalir) {
            logger.warn('[AUTH] 🚪 «Cerrar sesión en todos lados» con una llave cuya sesión ya estaba cerrada: no se cierra nada más')
          }
          if (wantsAllDevices && sesionVivaAlSalir) {
            try {
              // 🔴 El ORDEN importa y lo destapó un test: el corte principal es este
              // `revokeAllSessions` (`Staff.sessionsRevokedAt`), que es lo que de verdad mata el
              // acceso HTTP. En cuanto ocurre, la respuesta y la bitácora ya pueden afirmarlo.
              // La limpieza de abajo es defensa en profundidad y NO puede desmentirlo: ponerla
              // antes hacía que un tropiezo suyo contestara «allDevices: false» y se comiera el
              // renglón de auditoría de un corte que SÍ había pasado — mentirle al dueño sobre
              // si echó a los demás es peor que no cerrar un socket.
              await revokeAllSessions(payload.sub)
              revokedEverywhere = true
              void logAction({
                staffId: payload.sub,
                venueId: payload.venueId ?? null,
                action: 'STAFF_SESSIONS_REVOKED',
                entity: 'Staff',
                entityId: payload.sub,
                data: { source: 'dashboard', reason: 'logout_all_devices' },
                ipAddress: ipDelCliente(req),
                userAgent: req.get?.('user-agent'),
              })
            } catch (revokeError) {
              // Signing out of THIS device must never be blocked by a failure to
              // reach the others; the response just won't claim it happened.
              logger.error('[AUTH] 🚪 Failed to revoke the sessions on the other devices', revokeError)
            }

            // Defensa en profundidad, con su PROPIO try: el corte de arriba mata el acceso HTTP,
            // pero la revalidación de sockets consulta las filas `Session` — sin cerrarlas, la
            // pantalla que acabas de expulsar sigue recibiendo los eventos del negocio en vivo.
            try {
              await cerrarSesionesDeStaff(payload.sub, 'logout_all_devices')
            } catch (sessionError) {
              logger.error('[AUTH] 🚪 No se pudieron cerrar las filas Session al salir de todos los aparatos', sessionError)
            }
          }

          void logAction({
            staffId: payload.sub,
            venueId: payload.venueId ?? null,
            action: 'STAFF_LOGOUT',
            entity: 'Staff',
            entityId: payload.sub,
            data: { source: 'dashboard', allDevices: revokedEverywhere },
            ipAddress: ipDelCliente(req),
            userAgent: req.get?.('user-agent'),
          })
        }
      }
    } catch (auditLogError) {
      logger.error('[AUTH] 🚪 Failed to record the sign-out in the audit log', auditLogError)
    }

    // Limpiar cookies con las mismas opciones
    res.clearCookie('accessToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
      sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax', // Use 'none' for cross-domain in production and staging
      path: '/',
      // No domain specified for cross-domain deployment (Cloudflare + Render)
    })
    logger.info('[AUTH] 🚪 accessToken cookie cleared')

    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging',
      sameSite: process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging' ? 'none' : 'lax', // Use 'none' for cross-domain in production and staging
      path: '/',
      // No domain specified for cross-domain deployment (Cloudflare + Render)
    })
    logger.info('[AUTH] 🚪 refreshToken cookie cleared')

    // Destruir sesión si existe
    if (req.session) {
      req.session.destroy(err => {
        if (err) {
          logger.error('[AUTH] 🚪 Error destroying session:', err)
        } else {
          logger.info('[AUTH] 🚪 Session destroyed')
        }
      })
    }

    logger.info('[AUTH] 🚪 Logout complete - sending response')
    res.status(200).json({
      success: true,
      message: revokedEverywhere ? 'Cerramos tu sesión en todos tus dispositivos' : 'Logout exitoso',
      // What ACTUALLY happened, so the UI never promises the other devices are
      // out when the write failed or the token could not be verified.
      allDevices: revokedEverywhere,
    })
  } catch (error) {
    logger.error('[AUTH] 🚪 Logout error:', error)
    throw new AuthenticationError('Error al cerrar sesión')
  }
}

export async function switchVenueController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId: targetVenueId } = req.body
    const staffId = req.authContext?.userId
    const orgId = req.authContext?.orgId

    if (!staffId || !orgId) {
      // Este error no debería ocurrir si el middleware de autenticación funciona
      throw new AuthenticationError('Contexto de autenticación inválido.')
    }

    await exigirPanelEn(req.authContext, targetVenueId)
    // Llamar al servicio para realizar la lógica y obtener los nuevos tokens
    const { accessToken, refreshToken } = await authService.switchVenueForStaff(staffId, orgId, targetVenueId, req.authContext)

    // Establecer las nuevas cookies, sobrescribiendo las anteriores
    ponerCookiesDeSesion(res, accessToken, refreshToken)

    res.status(200).json({ success: true, message: 'Contexto de sucursal actualizado correctamente.' })
  } catch (error) {
    next(error)
  }
}

const PIN_OCUPADO = 'Este PIN ya está en uso por otro miembro del equipo.'

export async function updateAccountController(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const updateData = req.body as UpdateAccountDto
    const staffId = req.authContext?.userId

    if (!staffId) {
      throw new AuthenticationError('Usuario no autenticado.')
    }

    // Buscar el staff actual
    const currentStaff = await prisma.staff.findUnique({
      where: { id: staffId },
      select: { password: true, email: true },
    })

    if (!currentStaff) {
      throw new AuthenticationError('Usuario no encontrado.')
    }

    // PIN (vive en StaffVenue). La regla del PIN nuevo (nunca 8) sólo si CAMBIA: el DASHBOARD anterior reenvía el PIN guardado
    // aunque sólo cambie el teléfono, y un PIN histórico de 8 debe seguir dejando guardar. Se revisa antes de guardar nada.
    const venueId = req.authContext?.venueId
    const pinValue = updateData.pin === '' || updateData.pin === null ? null : updateData.pin
    let pinCambia = pinValue !== undefined
    if (venueId && pinValue) {
      const actual = await prisma.staffVenue.findFirst({ where: { staffId, venueId, active: true }, select: { pin: true } })
      // La dueña ve sucursales donde no está en el equipo: ahí no hay dónde guardar su PIN y antes se le decía que quedó (hz:99e19f75:D25).
      if (!actual) {
        res.status(400).json({ success: false, message: 'Para tener un PIN aquí, primero agrégate al equipo de esta sucursal.' })
        return
      }
      pinCambia = actual.pin !== pinValue
      let motivo = pinCambia ? motivoPinNuevoInvalido(pinValue) : null
      if (motivo) {
        // Una pestaña vieja abierta en OTRA sucursal reenvía el PIN que la persona tiene allá (la sucursal de la sesión pudo
        // cambiar en otra pestaña). No es un cambio: se guarda lo demás y ese PIN no se escribe aquí.
        const esSuyoEnOtra = await prisma.staffVenue.findFirst({ where: { staffId, pin: pinValue }, select: { id: true } })
        if (esSuyoEnOtra) {
          pinCambia = false
          motivo = null
        }
      }
      if (motivo) {
        res.status(400).json({ success: false, message: motivo })
        return
      }
      // El tope va antes de buscar el PIN en el equipo (hz:4c6cc82a:D9).
      const espera = pinCambia ? esperaParaCambiarPinPropio(staffId) : 0
      if (espera) {
        const horas = Math.ceil(espera / 3600)
        res.status(429).json({
          success: false,
          code: 'RATE_LIMIT_EXCEEDED',
          message: `No se guardó nada: probaste demasiados PIN. Deja el que tenías para guardar lo demás. Podrás cambiarlo en ${horas} ${horas === 1 ? 'hora' : 'horas'} o pedírselo a tu gerente.`,
          retryAfter: espera,
        })
        return
      }
      // También cuentan las fichas apagadas: la base no deja repetir su PIN (@@unique([venueId, pin])).
      if (
        pinCambia &&
        (await prisma.staffVenue.findFirst({ where: { venueId, pin: pinValue, staffId: { not: staffId } }, select: { id: true } }))
      ) {
        res.status(400).json({ success: false, message: PIN_OCUPADO })
        return
      }
    }

    // Preparar datos de actualización
    const updateFields: any = {}

    // Actualizar campos básicos si se proporcionan
    if (updateData.firstName) updateFields.firstName = updateData.firstName
    if (updateData.lastName) updateFields.lastName = updateData.lastName
    if (updateData.phone) updateFields.phone = updateData.phone
    // 🔴 El correo NO se cambia aquí: se manda un enlace al correo NUEVO y cambia al abrirlo
    // (`cambioDeCorreo.service`). Cambiarlo al instante permitía ponerse el correo de otra persona.
    let correoPendiente: string | null = null
    if (updateData.email && updateData.email.trim().toLowerCase() !== currentStaff.email) {
      const existingStaff = await prisma.staff.findUnique({
        where: { email: updateData.email.trim().toLowerCase() },
      })
      if (existingStaff && existingStaff.id !== staffId) {
        res.status(400).json({
          success: false,
          message: 'El correo electrónico ya está en uso por otro usuario.',
        })
        return
      }
      correoPendiente = (await solicitarCambioDeCorreo(staffId, updateData.email)).correoNuevo
    }

    // Manejar cambio de contraseña
    if (updateData.password && updateData.old_password) {
      // Verificar contraseña actual
      const isValidPassword = await bcrypt.compare(updateData.old_password, currentStaff.password || '')
      if (!isValidPassword) {
        res.status(400).json({
          success: false,
          message: 'La contraseña actual es incorrecta.',
        })
        return
      }

      // Hashear nueva contraseña
      const saltRounds = 10
      const hashedPassword = await bcrypt.hash(updateData.password, saltRounds)
      updateFields.password = hashedPassword
      // El mismo corte que el restablecimiento por correo: todo token emitido antes muere
      // (Codex H7, 24-sep). Sin esto, quien ya tenía la sesión —el motivo típico del cambio— seguía dentro.
      updateFields.lastPasswordReset = new Date()
      updateFields.passkeys = { deleteMany: {} }
    }

    // Los datos de la persona y su PIN (en StaffVenue) se guardan juntos: si alguien más ganó ese PIN, no queda nada a medias.
    const updatedStaff = await withDeadlockRetry(
      async tx => {
        const guardado = await tx.staff.update({
          where: { id: staffId },
          data: updateFields,
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            phone: true,
            emailVerified: true,
            photoUrl: true,
            createdAt: true,
            updatedAt: true,
          },
        })
        if (venueId && pinValue !== undefined && pinCambia) {
          await tx.staffVenue.updateMany({ where: { staffId, venueId }, data: { pin: pinValue } })
        }
        return guardado
      },
      { etiqueta: 'updateAccount' },
    )

    // Contraseña cambiada: cerrar las demás sesiones y darle tokens NUEVOS a ésta, emitidos después
    // del corte, para no echar a la persona de la pantalla desde la que la cambió.
    if (updateFields.lastPasswordReset) {
      olvidarCorteEnCache(staffId)
      await cerrarSesionesNuevasPorCambioDeContrasena(staffId)
      // Hallazgo del /full-testing (25-sep): el cambio de contraseña —que echa a todas las demás
      // sesiones— no quedaba en la bitácora. Nunca se guarda nada de la contraseña, sólo el hecho.
      const venueDelCambio = req.authContext?.venueId
      void logAction({
        staffId,
        organizationId: req.authContext?.orgId ?? null,
        venueId: venueDelCambio && venueDelCambio !== 'pending' ? venueDelCambio : null,
        action: 'STAFF_PASSWORD_CHANGED',
        entity: 'Staff',
        entityId: staffId,
        data: { via: 'perfil', sesionesCerradas: true },
        ipAddress: ipDelCliente(req),
        userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
      })
      const orgIdActual = req.authContext?.orgId
      const venueIdActual = req.authContext?.venueId
      if (orgIdActual && venueIdActual && venueIdActual !== 'pending' && !req.authContext?.isImpersonating) {
        try {
          const tokens = await authService.switchVenueForStaff(staffId, orgIdActual, venueIdActual)
          ponerCookiesDeSesion(res, tokens.accessToken, tokens.refreshToken)
        } catch (err) {
          // Sin tokens nuevos la persona vuelve a iniciar sesión: incómodo, nunca inseguro.
          logger.warn('[AUTH] No se pudo renovar la sesión tras cambiar la contraseña', { staffId, err })
        }
      }
    }

    logger.info(`Staff profile updated successfully`, {
      staffId,
      updatedFields: Object.keys(updateFields),
    })

    res.status(200).json({
      success: true,
      message: correoPendiente
        ? `Perfil actualizado. Te enviamos un enlace a ${correoPendiente} para confirmar tu nuevo correo.`
        : 'Perfil actualizado correctamente.',
      user: updatedStaff,
      // Aditivo: el correo nuevo que espera confirmación (null si no se pidió cambio).
      emailChangePending: correoPendiente,
    })
  } catch (error) {
    if (esChoqueDePin(error)) {
      res.status(400).json({ success: false, message: PIN_OCUPADO })
      return
    }
    logger.error('Error updating staff profile:', error)
    next(error)
  }
}

/**
 * Confirma un cambio de correo desde el enlace que llegó al correo NUEVO.
 * PÚBLICO a propósito: se abre desde el correo, con o sin sesión. El enlace es la prueba.
 */
export async function confirmEmailChange(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { token } = req.body as { token: string }
    const { correoNuevo } = await confirmarCambioDeCorreo(token)
    res.status(200).json({ success: true, message: 'Tu correo quedó actualizado.', email: correoNuevo })
  } catch (error) {
    next(error)
  }
}

/**
 * Canjea el boleto de alta (`#boleto=` de la URL que armó la landing) por las cookies de sesión.
 * PÚBLICO a propósito: el boleto firmado de 5 min y de un solo uso es la credencial. Nunca se loguea.
 */
export async function entrarConBoleto(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { accessToken, refreshToken } = await canjearBoletoDeAlta(req.body.boleto, ipDelCliente(req))
    ponerCookiesDeSesion(res, accessToken, refreshToken)
    res.status(200).json({ success: true })
  } catch (error) {
    if (error instanceof GoneError) {
      res.status(410).json({ success: false, code: error.code, message: error.message })
      return
    }
    next(error)
  }
}

/**
 * Request password reset
 * PUBLIC endpoint - no authentication required
 * @param req - Request with email in body
 * @param res - Response
 * @param next - Next function
 */
export const requestPasswordReset = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data: RequestPasswordResetDto = req.body

    const result = await authService.requestPasswordReset(data)

    res.status(200).json({
      success: true,
      ...result,
    })
  } catch (error) {
    logger.error('Error in requestPasswordReset controller:', error)
    next(error)
  }
}

/**
 * Validate reset token
 * PUBLIC endpoint - no authentication required
 * @param req - Request with token in params
 * @param res - Response
 * @param next - Next function
 */
export const validateResetToken = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { token } = req.params

    if (!token) {
      return res.status(400).json({
        success: false,
        message: 'Token no proporcionado.',
      })
    }

    const result = await authService.validateResetToken(token)

    res.status(200).json({
      success: true,
      ...result,
    })
  } catch (error) {
    logger.error('Error in validateResetToken controller:', error)
    next(error)
  }
}

/**
 * Reset password with token
 * PUBLIC endpoint - no authentication required
 * @param req - Request with token and newPassword in body
 * @param res - Response
 * @param next - Next function
 */
export const resetPassword = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const data: ResetPasswordDto = req.body

    const result = await authService.resetPassword(data)

    res.status(200).json({
      success: true,
      ...result,
    })
  } catch (error) {
    logger.error('Error in resetPassword controller:', error)
    next(error)
  }
}
