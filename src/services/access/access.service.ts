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
import { getFeatureMetadataForVenue, FeatureMetadata } from '@/services/access/feature-metadata.service'

/**
 * Feature access configuration from white-label module config
 */
export interface FeatureAccess {
  allowedRoles: StaffRole[]
  dataScope: 'venue' | 'user-venues' | 'organization'
}

/**
 * Individual feature access result
 */
export interface FeatureAccessResult {
  allowed: boolean
  reason?: 'FEATURE_NOT_ENABLED' | 'ROLE_NOT_ALLOWED' | 'MODULE_DISABLED'
  dataScope: 'venue' | 'user-venues' | 'organization'
}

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
 * Default feature access when not specified in white-label config
 * This is the SINGLE place for these defaults - do not duplicate elsewhere
 */
const DEFAULT_FEATURE_ACCESS: FeatureAccess = {
  allowedRoles: [StaffRole.OWNER, StaffRole.ADMIN, StaffRole.MANAGER],
  dataScope: 'user-venues',
}

/**
 * Map core Avoqado permissions to white-label feature codes
 *
 * CENTRALIZED MAPPING: This is the SINGLE SOURCE OF TRUTH for permission-to-feature mapping.
 * When white-label is enabled, permissions are filtered based on feature access.
 *
 * Example: User has 'tpv:read' permission, but if AVOQADO_TPVS feature is disabled
 * or user's role doesn't have access to it, the permission is removed.
 */
export const PERMISSION_TO_FEATURE_MAP: Record<string, string> = {
  // TPV Management
  'tpv:read': 'AVOQADO_TPVS',
  'tpv:write': 'AVOQADO_TPVS',
  'tpv:create': 'AVOQADO_TPVS',
  'tpv:delete': 'AVOQADO_TPVS',

  // Team Management
  'teams:read': 'AVOQADO_TEAM',
  'teams:write': 'AVOQADO_TEAM',
  'teams:invite': 'AVOQADO_TEAM',
  'teams:delete': 'AVOQADO_TEAM',

  // Upsell "¿Algo más?" — sin esto, en modo white-label los permisos de upsell
  // pasarían el filtro de feature access aunque el venue no tenga la función.
  'upsells:read': 'UPSELL',
  'upsells:create': 'UPSELL',
  'upsells:update': 'UPSELL',
  'upsells:delete': 'UPSELL',

  // Delivery (Uber Eats, Rappi, DiDi) — función PREMIUM. Mismo motivo que `upsells:*`
  // de arriba: sin esta entrada, en modo white-label los permisos de delivery pasan el
  // filtro de feature access aunque el venue no tenga la función pagada, y el frontend
  // pinta la pantalla como si la tuviera. `:connect` es SUPERADMIN-only (y SUPERADMIN se
  // salta el filtro), pero se mapea igual: el día que se le dé a otro rol, el candado
  // ya está puesto en vez de faltando.
  'delivery-channels:read': 'DELIVERY_CHANNELS',
  'delivery-channels:manage': 'DELIVERY_CHANNELS',
  'delivery-channels:request': 'DELIVERY_CHANNELS',
  'delivery-channels:connect': 'DELIVERY_CHANNELS',

  // Pases (TotalPass/Wellhub) — función AGGREGATOR_PASSES (Pro). Sin esto, en white-label el permiso pasaría el filtro.
  'reservations:manage-passes': 'AGGREGATOR_PASSES',

  // Tarjetas de regalo — función GIFT_CARDS (Pro). SÓLO vender: cobrar con saldo, consultar y administrar lo ya vendido
  // siguen aunque la función se apague (spec §6: el saldo es una deuda del negocio con su cliente).
  'giftCards:sell': 'GIFT_CARDS',

  // Menu Management
  'menu:read': 'AVOQADO_MENU',
  'menu:write': 'AVOQADO_MENU',
  'menu:create': 'AVOQADO_MENU',
  'menu:delete': 'AVOQADO_MENU',
  'menu:import': 'AVOQADO_MENU',

  // Orders
  'orders:read': 'AVOQADO_ORDERS',
  'orders:write': 'AVOQADO_ORDERS',
  'orders:create': 'AVOQADO_ORDERS',
  'orders:delete': 'AVOQADO_ORDERS',
  // Pedidos en línea: siguen a la función de pedidos de la marca blanca (no hay un código propio en `enabledFeatures`; uno
  // inventado dejaría sin permiso a todos). El plan (`ONLINE_ORDERING`) lo revisa aparte `checkFeatureAccess` en la ruta.
  'online-orders:manage': 'AVOQADO_ORDERS',
  'online-orders:pause': 'AVOQADO_ORDERS',

  // Payments
  'payments:read': 'AVOQADO_PAYMENTS',
  'payments:write': 'AVOQADO_PAYMENTS',
  'payments:refund': 'AVOQADO_PAYMENTS',
  'payments:routing-read': 'AVOQADO_PAYMENTS', // MERCHANT_ROUTING_RULES: ver reglas de enrutamiento
  'payments:routing-manage': 'AVOQADO_PAYMENTS', // MERCHANT_ROUTING_RULES: editar reglas de enrutamiento

  // Inventory
  'inventory:read': 'AVOQADO_INVENTORY',
  'inventory:write': 'AVOQADO_INVENTORY',
  'inventory:create': 'AVOQADO_INVENTORY',
  'inventory:update': 'AVOQADO_INVENTORY',
  'inventory:adjust': 'AVOQADO_INVENTORY',
  // 🔴 AVOQADO_INVENTORY (la función activada en la config white-label), NO INVENTORY_TRACKING
  // (el plan): este mapa filtra contra `config.enabledFeatures`. El plan lo revisa aparte
  // `checkFeatureAccess('INVENTORY_TRACKING')` en la ruta.
  'inventory:log-waste': 'AVOQADO_INVENTORY',
  'inventory:delete': 'AVOQADO_INVENTORY',
  'inventory:org-manage': 'SERIALIZED_INVENTORY',
  'inventory-transfers:read': 'AVOQADO_INVENTORY',
  'inventory-transfers:request': 'AVOQADO_INVENTORY',
  'inventory-transfers:approve': 'AVOQADO_INVENTORY',
  'inventory-transfers:dispatch': 'AVOQADO_INVENTORY',
  'inventory-transfers:receive': 'AVOQADO_INVENTORY',
  'attendance:org-manage': 'STORES_ANALYSIS',

  // Customers
  'customers:read': 'AVOQADO_CUSTOMERS',
  'customers:write': 'AVOQADO_CUSTOMERS',

  // Reviews
  'reviews:read': 'AVOQADO_REVIEWS',
  'reviews:write': 'AVOQADO_REVIEWS',

  // Reports
  'reports:read': 'AVOQADO_REPORTS',
  'reports:export': 'AVOQADO_REPORTS',

  // Shifts
  'shifts:read': 'AVOQADO_SHIFTS',
  'shifts:write': 'AVOQADO_SHIFTS',

  // Commissions
  'commissions:read': 'AVOQADO_COMMISSIONS',
  'commissions:write': 'AVOQADO_COMMISSIONS',
  'commissions:approve': 'AVOQADO_COMMISSIONS',
  'commissions:payout': 'AVOQADO_COMMISSIONS',

  // Promotions (Discounts & Coupons)
  'discounts:read': 'AVOQADO_PROMOTIONS',
  'discounts:write': 'AVOQADO_PROMOTIONS',
  'coupons:read': 'AVOQADO_PROMOTIONS',
  'coupons:write': 'AVOQADO_PROMOTIONS',

  // Balance/Settlements
  'settlements:read': 'AVOQADO_BALANCE',
  'settlements:write': 'AVOQADO_BALANCE',

  // Reservations
  'reservations:read': 'AVOQADO_RESERVATIONS',
  'reservations:write': 'AVOQADO_RESERVATIONS',
  // Fase 1: aprobar clientes es parte de reservaciones, no del CRM. En modo white-label se
  // filtra junto con el resto de reservaciones — si no, el permiso sobreviviría a un venue
  // que no tiene la función y aparecería un botón que no lleva a ningún lado.
  'customers:approve': 'AVOQADO_RESERVATIONS',

  // Referral Program
  'referral:read': 'REFERRAL_PROGRAM',
  'referral:configure': 'REFERRAL_PROGRAM',
  'referral:override-existing-customer': 'REFERRAL_PROGRAM',
  'referral:void-manual': 'REFERRAL_PROGRAM',
  'referral:export-csv': 'REFERRAL_PROGRAM',
  'referral:fulfill-courtesy': 'REFERRAL_PROGRAM',

  // Facturación CFDI (Pro-tier feature)
  'cfdi:configure': 'CFDI',
  'cfdi:issue': 'CFDI',
  'cfdi:view': 'CFDI',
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
 * @throws Error if user has no access to venue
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
    throw new Error(`Venue ${venueId} not found`)
  }

  // Check if user is org-level OWNER for this venue's organization
  const isOrgOwner = ownerOrgs.some(o => o.organizationId === resolvedOrgId)

  // 🔴 H2 (Codex, 2ª pasada): fuera del superadmin (que ya filtra `staff.active`) y de la
  // impersonación (el actor es el superadmin), la PERSONA tiene que seguir activa: la fila de la
  // sucursal o la membresía de dueño activas no bastan si dieron de baja la cuenta.
  if (!isSuperAdmin && !impersonation) {
    const persona = await db.staff.findUnique({ where: { id: userId }, select: { active: true } })
    if (!persona?.active) {
      throw new Error(`User ${userId} has no access to venue ${venueId}`)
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
    throw new Error(`User ${userId} has no access to venue ${venueId}`)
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
  // Priority: VenueModule (explicit override) → OrganizationModule (inherited) → disabled
  let resolvedWhiteLabelModule: { config: any } | null = null
  if (whiteLabelModule) {
    // VenueModule record exists → it's the explicit venue-level setting (wins over org)
    resolvedWhiteLabelModule = whiteLabelModule.enabled ? { config: whiteLabelModule.config } : null
    // If VenueModule.enabled = false, venue explicitly disabled → DON'T fall back to org
  } else if (resolvedOrgId) {
    // No VenueModule → check org-level inheritance
    resolvedWhiteLabelModule = await db.organizationModule.findFirst({
      where: {
        organizationId: resolvedOrgId,
        enabled: true,
        module: { code: 'WHITE_LABEL_DASHBOARD' },
      },
      select: { config: true },
    })
  }

  // Process white-label config
  const whiteLabelEnabled = !!resolvedWhiteLabelModule
  const enabledFeatures: string[] = []
  const featureAccess: Record<string, FeatureAccessResult> = {}

  if (whiteLabelEnabled && resolvedWhiteLabelModule!.config) {
    const config = resolvedWhiteLabelModule!.config as {
      enabledFeatures?: Array<{
        code: string
        source: string
        access?: FeatureAccess
      }>
    }

    if (config.enabledFeatures) {
      for (const feature of config.enabledFeatures) {
        enabledFeatures.push(feature.code)

        // Get access config (use defaults if not specified)
        const accessConfig: FeatureAccess = feature.access || DEFAULT_FEATURE_ACCESS

        // Check if user's role is allowed
        const isRoleAllowed = role === StaffRole.SUPERADMIN || accessConfig.allowedRoles.map(r => String(r)).includes(String(role))

        featureAccess[feature.code] = {
          allowed: isRoleAllowed,
          reason: isRoleAllowed ? undefined : 'ROLE_NOT_ALLOWED',
          dataScope: accessConfig.dataScope,
        }
      }
    }
  }

  // CENTRALIZED PERMISSION FILTERING FOR WHITE-LABEL
  // When white-label is enabled, filter permissions based on feature access.
  // This ensures frontend just calls can('permission') without needing to know about features.
  let finalPermissions = resolvedPermissions

  if (whiteLabelEnabled && role !== StaffRole.SUPERADMIN) {
    finalPermissions = resolvedPermissions.filter(permission => {
      const featureCode = PERMISSION_TO_FEATURE_MAP[permission]

      // If permission doesn't map to a feature, keep it (e.g., system permissions)
      if (!featureCode) {
        return true
      }

      // Check if the feature is enabled AND user has access
      const access = featureAccess[featureCode]
      return access?.allowed === true
    })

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
