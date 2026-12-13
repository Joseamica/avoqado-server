/**
 * Access Service
 *
 * Unified service for checking user permissions and feature access.
 * This is the SINGLE SOURCE OF TRUTH for permission resolution.
 *
 * Key responsibilities:
 * 1. Resolve core permissions (VenueRolePermission + defaults)
 * 2. Check white-label feature access
 * 3. Provide request-level caching to avoid duplicate queries
 *
 * @see docs/PERMISSIONS_SYSTEM.md for architecture details
 */
import { StaffRole, OrgRole, type Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { resolveStaffVenuePermissions } from '@/lib/resolveEffectivePermissions'
import { SELECT_FILA_DE_ROL, esListaExacta } from '@/lib/permisosDelRol'
import logger from '@/config/logger'
// Un «no tienes acceso» es 403 y una sucursal que no existe es 404, no un 500 (hz:e2ddd08c:D2). El mensaje no cambia: varios lo leen.
import { ForbiddenError, NotFoundError } from '@/errors/AppError'
import { getFeatureMetadataForVenue, FeatureMetadata } from '@/services/access/feature-metadata.service'
import { accesoPorFuncion, apagadosAlPuesto, filtrarPorMarcaBlanca, moduloDeMarcaBlanca, type FeatureAccessResult } from './marcaBlanca'

// La regla de marca blanca vive en `marcaBlanca.ts` (pura); se re-exporta para quien ya la importaba de aquí.
export { PERMISSION_TO_FEATURE_MAP } from './marcaBlanca'
export type { FeatureAccess, FeatureAccessResult } from './marcaBlanca'

/**
 * Complete user access information for a specific venue
 */
export interface UserAccess {
  userId: string
  venueId: string
  organizationId: string
  role: StaffRole
  /** Resolved core permissions (merged defaults + custom from VenueRolePermission) */
  corePermissions: string[]
  /**
   * Aditivo: true SÓLO cuando `corePermissions` salió de una fila exacta de `VenueRolePermission` (no de fábrica, fila heredada ni
   * Conjunto de Permisos). Quien lo lee evalúa con `permissionListGrants` (sin volver a sumar dependencias).
   */
  listaExacta?: boolean
  /**
   * Aditivo, sólo con «Todos los permisos» (`*:*`) en una sucursal cuya marca blanca le apaga algo al puesto: lo apagado. Su lista
   * abierta ya trae todo lo que concede; el asistente no le vuelve a sumar esto por dependencia (`concedeElAsistente`, hz:1d10e3f9:D5).
   */
  apagadosPorMarcaBlanca?: string[]
  /** Whether WHITE_LABEL_DASHBOARD module is enabled for this venue */
  whiteLabelEnabled: boolean
  /** List of enabled feature codes (if white-label is enabled) */
  enabledFeatures: string[]
  /** Access status for each enabled feature */
  featureAccess: Record<string, FeatureAccessResult>
  /** Metadata for all globally active features (for paywall/upsell UI) */
  featureMetadata: Record<string, FeatureMetadata>
}

/**
 * Request-level cache type
 * Use Map<string, UserAccess> to cache access per userId:venueId
 */
export type AccessCache = Map<string, UserAccess>

/**
 * Create a new access cache for a request
 * Attach this to req object to reuse across middlewares
 */
export function createAccessCache(): AccessCache {
  return new Map()
}

/**
 * Optional override used when resolving access during a SUPERADMIN impersonation session.
 *
 * - `isImpersonating=true` means the SUPERADMIN bypass is disabled for this resolution.
 * - `forcedRole` is only honored in 'role'-mode impersonation (where `userId` would still
 *   resolve to the SUPERADMIN's staffId). In 'user'-mode we pass the impersonated user's
 *   id directly and `forcedRole` should be omitted so the per-venue role is resolved normally.
 */
export interface ImpersonationAccessOverride {
  isImpersonating: true
  mode: 'user' | 'role'
  forcedRole?: StaffRole
}

/**
 * Get user access for a specific venue
 *
 * This function:
 * 1. Fetches user's role in the target venue
 * 2. Fetches custom permissions from VenueRolePermission
 * 3. Fetches white-label module config
 * 4. Resolves all permissions and feature access
 *
 * Uses request-level cache to avoid duplicate queries within same request.
 *
 * @param userId - Staff member ID
 * @param venueId - Target venue ID
 * @param cache - Optional request-level cache (recommended for performance)
 * @returns Complete UserAccess object
 * @throws ForbiddenError (403) if user has no access to venue; NotFoundError (404) if the venue does not exist
 */
export async function getUserAccess(
  userId: string,
  venueId: string,
  cache?: AccessCache,
  impersonation?: ImpersonationAccessOverride,
  /** A transaction reads every row through itself; the feature metadata (global reads) then stays empty. */
  db: Prisma.TransactionClient = prisma,
): Promise<UserAccess> {
  // Don't share impersonation-scoped results with normal resolutions.
  const cacheKey = impersonation
    ? `${userId}:${venueId}:imp:${impersonation.mode}:${impersonation.forcedRole ?? ''}`
    : `${userId}:${venueId}`

  // Check cache first
  if (cache?.has(cacheKey)) {
    logger.debug(`accessService.getUserAccess: Cache hit for ${cacheKey}`)
    return cache.get(cacheKey)!
  }

  logger.debug(`accessService.getUserAccess: Fetching access for user ${userId} in venue ${venueId}`)

  // First, check if user is SUPERADMIN (they have access to ALL venues)
  // SUPERADMIN is determined by having ANY StaffVenue with role = SUPERADMIN
  //
  // IMPERSONATION: when a SUPERADMIN is impersonating, the bypass is disabled so
  // that the access they see matches the target's effective access, not their own.
  // WHY active filters: a revoked superadmin (StaffVenue.active=false, e.g. role pulled at that venue)
  // or a disabled account (Staff.active=false) must NOT keep the platform-wide SUPERADMIN bypass.
  // Without these, deactivating a superadmin leaves them with full access everywhere.
  const superAdminVenue = impersonation
    ? null
    : await db.staffVenue.findFirst({
        where: {
          staffId: userId,
          role: StaffRole.SUPERADMIN,
          active: true,
          staff: { active: true },
        },
        select: { id: true },
      })

  const isSuperAdmin = !!superAdminVenue

  // Parallel queries for performance
  const [staffVenueData, venueData, whiteLabelModule, rolePermissions, ownerOrgs] = await Promise.all([
    // 1. Get user's role in this venue (may be null for SUPERADMIN or org-level OWNER)
    db.staffVenue.findUnique({
      where: {
        staffId_venueId: {
          staffId: userId,
          venueId: venueId,
        },
      },
      select: {
        role: true,
        active: true,
        permissionSetId: true,
        permissionSet: true,
        venue: {
          select: {
            organizationId: true,
          },
        },
      },
    }),

    // 2. Get venue's organizationId (needed for SUPERADMIN and org-level OWNER fallback)
    db.venue.findUnique({
      where: { id: venueId },
      select: { organizationId: true },
    }),

    // 3. Get white-label venue module (check existence regardless of enabled state,
    //    so we can distinguish "explicitly disabled" from "no override → inherit from org")
    db.venueModule.findFirst({
      where: {
        venueId: venueId,
        module: {
          code: 'WHITE_LABEL_DASHBOARD',
        },
      },
      select: {
        enabled: true,
        config: true,
      },
    }),

    // 4. Get custom permissions for this venue+role combo
    // Note: We query by venueId first, then filter by role after we know it
    db.venueRolePermission.findMany({
      where: {
        venueId: venueId,
      },
      select: { role: true, ...SELECT_FILA_DE_ROL },
    }),

    // 5. Get organizations where user is OWNER (for org-level OWNER override)
    db.staffOrganization.findMany({
      where: {
        staffId: userId,
        role: OrgRole.OWNER,
        isActive: true,
      },
      select: { organizationId: true },
    }),
  ])

  // Determine role and organizationId
  let role: StaffRole
  let organizationId: string

  // Resolve organizationId from either source
  const resolvedOrgId = staffVenueData?.venue?.organizationId || venueData?.organizationId || ''

  if (!resolvedOrgId) {
    throw new NotFoundError(`Venue ${venueId} not found`)
  }

  // Check if user is org-level OWNER for this venue's organization
  const isOrgOwner = ownerOrgs.some(o => o.organizationId === resolvedOrgId)

  // 🔴 H2 (Codex, 2ª pasada): fuera del superadmin (que ya filtra `staff.active`) y de la
  // impersonación (el actor es el superadmin), la PERSONA tiene que seguir activa: la fila de la
  // sucursal o la membresía de dueño activas no bastan si dieron de baja la cuenta.
  if (!isSuperAdmin && !impersonation) {
    const persona = await db.staff.findUnique({ where: { id: userId }, select: { active: true } })
    if (!persona?.active) {
      throw new ForbiddenError(`User ${userId} has no access to venue ${venueId}`)
    }
  }

  if (isSuperAdmin) {
    // SUPERADMIN has access to all venues
    role = StaffRole.SUPERADMIN
    organizationId = resolvedOrgId
  } else if (impersonation?.mode === 'role' && impersonation.forcedRole) {
    // Role-mode impersonation: the SUPERADMIN stays as the sub but the effective role
    // is forced to the target. The SUPERADMIN bypass above was already disabled.
    role = impersonation.forcedRole
    organizationId = resolvedOrgId
  } else if (isOrgOwner) {
    // Org-level OWNER always gets OWNER role in all venues of their org,
    // regardless of StaffVenue.role or StaffVenue.active
    role = StaffRole.OWNER
    organizationId = resolvedOrgId
  } else if (staffVenueData && staffVenueData.active) {
    // Regular user with active StaffVenue record — use per-venue role
    role = staffVenueData.role
    organizationId = resolvedOrgId
  } else {
    // No access: either no StaffVenue, or StaffVenue.active = false
    throw new ForbiddenError(`User ${userId} has no access to venue ${venueId}`)
  }

  // 🔴 Los permisos EFECTIVOS con la MISMA función que usa `checkPermission` para autorizar
  // (`resolveStaffVenuePermissions`): el Conjunto de Permisos si hay uno; si no, el rol con lo que el
  // venue le agregó y le quitó, ya resuelto. Antes aquí se le volvía a pasar `resolvePermissions` al
  // resultado, y esa segunda vuelta de dependencias devolvía lo que el recorte de exclusiones había
  // quitado (VIEWER + `orders:*` excluyendo `orders:print` recuperaba `inventory:read`; auditoría de
  // Codex, 15-oct). Esta lista la leen el dashboard, las apps y el guard del MCP: no se vuelve a
  // expandir. Fijado en tests/unit/services/access/getUserAccess.quitarNuncaConcede.test.ts.
  const customPerms = rolePermissions.find(rp => rp.role === role)
  const resolvedPermissions = resolveStaffVenuePermissions(
    { role, permissionSetId: staffVenueData?.permissionSetId, permissionSet: staffVenueData?.permissionSet },
    customPerms,
  )

  const usaConjunto = !!(staffVenueData?.permissionSetId && staffVenueData?.permissionSet)
  const listaExacta = role !== StaffRole.SUPERADMIN && !usaConjunto && esListaExacta(customPerms)

  // Resolve white-label module with organization-level inheritance
  // Priority: VenueModule (explicit override) → OrganizationModule (inherited) → disabled (`moduloDeMarcaBlanca`)
  const moduloDeLaOrg =
    !whiteLabelModule && resolvedOrgId
      ? await db.organizationModule.findFirst({
          where: {
            organizationId: resolvedOrgId,
            enabled: true,
            module: { code: 'WHITE_LABEL_DASHBOARD' },
          },
          select: { config: true },
        })
      : null

  // Process white-label config, and filter permissions by feature access (one rule: `marcaBlanca.ts`).
  // This ensures frontend just calls can('permission') without needing to know about features.
  const { whiteLabelEnabled, enabledFeatures, featureAccess } = accesoPorFuncion(moduloDeMarcaBlanca(whiteLabelModule, moduloDeLaOrg), role)
  const finalPermissions = filtrarPorMarcaBlanca(resolvedPermissions, role, { whiteLabelEnabled, featureAccess })
  const apagadosPorMarcaBlanca = resolvedPermissions.includes('*:*') ? apagadosAlPuesto(role, { whiteLabelEnabled, featureAccess }) : []

  if (whiteLabelEnabled && role !== StaffRole.SUPERADMIN) {
    logger.debug(`accessService.getUserAccess: Filtered permissions for white-label`, {
      original: resolvedPermissions.length,
      filtered: finalPermissions.length,
      removed: resolvedPermissions.length - finalPermissions.length,
    })
  }

  const access: UserAccess = {
    userId,
    venueId,
    organizationId,
    role,
    corePermissions: finalPermissions,
    listaExacta,
    ...(apagadosPorMarcaBlanca.length ? { apagadosPorMarcaBlanca } : {}),
    whiteLabelEnabled,
    enabledFeatures,
    featureAccess,
    featureMetadata: {},
  }

  try {
    if (db === prisma) access.featureMetadata = await getFeatureMetadataForVenue(venueId)
  } catch (error) {
    logger.warn('accessService.getUserAccess: Failed to resolve feature metadata, returning empty metadata', {
      venueId,
      userId,
      error: error instanceof Error ? error.message : 'Unknown error',
    })
  }

  // Store in cache
  if (cache) {
    cache.set(cacheKey, access)
  }

  logger.debug(`accessService.getUserAccess: Resolved access for ${cacheKey}`, {
    role,
    permissionCount: resolvedPermissions.length,
    whiteLabelEnabled,
    featureCount: enabledFeatures.length,
    featureMetadataCount: Object.keys(access.featureMetadata).length,
  })

  return access
}

/**
 * Check if user has a specific core permission
 *
 * @param access - UserAccess object from getUserAccess()
 * @param permission - Permission to check (e.g., 'tpv:read')
 * @returns true if user has permission
 */
export function hasPermission(access: UserAccess, permission: string): boolean {
  // SUPERADMIN always has all permissions
  if (access.role === StaffRole.SUPERADMIN) {
    return true
  }

  // Check for wildcard
  if (access.corePermissions.includes('*:*')) {
    return true
  }

  // Check exact permission
  if (access.corePermissions.includes(permission)) {
    return true
  }

  // Check wildcard patterns (e.g., 'tpv:*' matches 'tpv:create')
  const [resource, action] = permission.split(':')
  if (access.corePermissions.includes(`${resource}:*`)) return true
  if (access.corePermissions.includes(`*:${action}`)) return true

  return false
}

/**
 * Check if user can access a white-label feature
 *
 * @param access - UserAccess object from getUserAccess()
 * @param featureCode - Feature code to check (e.g., 'STORES_ANALYSIS')
 * @returns FeatureAccessResult with allowed status and reason
 */
export function canAccessFeature(access: UserAccess, featureCode: string): FeatureAccessResult {
  // SUPERADMIN always has access
  if (access.role === StaffRole.SUPERADMIN) {
    return {
      allowed: true,
      dataScope: 'organization',
    }
  }

  // If white-label is not enabled, all features are accessible (normal Avoqado behavior)
  if (!access.whiteLabelEnabled) {
    return {
      allowed: true,
      dataScope: 'venue',
    }
  }

  // Check if feature is in enabled list
  if (!access.enabledFeatures.includes(featureCode)) {
    return {
      allowed: false,
      reason: 'FEATURE_NOT_ENABLED',
      dataScope: 'venue',
    }
  }

  // Return the computed access for this feature
  return (
    access.featureAccess[featureCode] || {
      allowed: false,
      reason: 'FEATURE_NOT_ENABLED',
      dataScope: 'venue',
    }
  )
}

/**
 * Get the data scope for a feature
 * Falls back to 'venue' if feature not found or white-label not enabled
 *
 * @param access - UserAccess object from getUserAccess()
 * @param featureCode - Feature code
 * @returns DataScope for the feature
 */
export function getFeatureDataScope(access: UserAccess, featureCode: string): 'venue' | 'user-venues' | 'organization' {
  if (!access.whiteLabelEnabled) {
    return 'venue'
  }

  return access.featureAccess[featureCode]?.dataScope || 'venue'
}

/**
 * Export for use in other services
 */
export const accessService = {
  getUserAccess,
  hasPermission,
  canAccessFeature,
  getFeatureDataScope,
  createAccessCache,
}
