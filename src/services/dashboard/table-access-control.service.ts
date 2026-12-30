/**
 * Table Access Control Service
 *
 * Implements role-based access control (RBAC) for database tables.
 * Prevents unauthorized access to sensitive tables regardless of SQL validity.
 *
 * SECURITY MODEL:
 * - PUBLIC: Available to all authenticated users
 * - RESTRICTED: Requires MANAGER or higher
 * - FORBIDDEN: Only SUPERADMIN (internal system tables)
 *
 * @module TableAccessControlService
 */

import logger from '@/config/logger'
import { SecurityViolationType } from './security-response.service'

/**
 * User roles (from Prisma schema)
 */
export enum UserRole {
  SUPERADMIN = 'SUPERADMIN',
  OWNER = 'OWNER',
  ADMIN = 'ADMIN',
  MANAGER = 'MANAGER',
  CASHIER = 'CASHIER',
  WAITER = 'WAITER',
  KITCHEN = 'KITCHEN',
  HOST = 'HOST',
  VIEWER = 'VIEWER',
}

/**
 * Table access levels
 */
export enum AccessLevel {
  PUBLIC = 'PUBLIC', // All authenticated users
  RESTRICTED = 'RESTRICTED', // MANAGER or higher
  FORBIDDEN = 'FORBIDDEN', // Only SUPERADMIN
}

/**
 * Table access policy
 */
interface TablePolicy {
  table: string
  accessLevel: AccessLevel
  allowedRoles: UserRole[]
  forbiddenColumns?: string[] // Columns that should never be queried
  reason?: string // Why this table is restricted
}

/**
 * Access validation result
 */
export interface AccessValidationResult {
  allowed: boolean
  deniedTables: string[]
  violations: Array<{
    table: string
    reason: string
    requiredRole: string
    userRole: string
  }>
  violationType?: SecurityViolationType
}

/**
 * Table Access Control Service
 */
export class TableAccessControlService {
  /** All roles for PUBLIC tables */
  private static readonly ALL_ROLES = [
    UserRole.SUPERADMIN,
    UserRole.OWNER,
    UserRole.ADMIN,
    UserRole.MANAGER,
    UserRole.CASHIER,
    UserRole.WAITER,
    UserRole.KITCHEN,
    UserRole.HOST,
    UserRole.VIEWER,
  ]

  /** Roles for RESTRICTED tables (MANAGER or higher) */
  private static readonly MANAGER_AND_ABOVE = [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER]

  private static readonly TABLE_POLICIES: TablePolicy[] = [
    // ========================================
    // PUBLIC TABLES - All authenticated users
    // ========================================
    { table: 'Menu', accessLevel: AccessLevel.PUBLIC, allowedRoles: TableAccessControlService.ALL_ROLES },
    { table: 'MenuCategory', accessLevel: AccessLevel.PUBLIC, allowedRoles: TableAccessControlService.ALL_ROLES },
    {
      table: 'Product',
      accessLevel: AccessLevel.PUBLIC,
      allowedRoles: TableAccessControlService.ALL_ROLES,
      // Raw Text-to-SQL bypasses Prisma's global omit; keep H1 provenance
      // internal even while legacy Product remains a public analytics table.
      forbiddenColumns: ['internalCost', 'profitMargin', 'createdById'],
    },
    { table: 'ModifierGroup', accessLevel: AccessLevel.PUBLIC, allowedRoles: TableAccessControlService.ALL_ROLES },
    { table: 'Modifier', accessLevel: AccessLevel.PUBLIC, allowedRoles: TableAccessControlService.ALL_ROLES },
    { table: 'ProductModifierGroup', accessLevel: AccessLevel.PUBLIC, allowedRoles: TableAccessControlService.ALL_ROLES },
    {
      table: 'Inventory',
      accessLevel: AccessLevel.PUBLIC,
      allowedRoles: [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.KITCHEN, UserRole.VIEWER],
    },
    {
      table: 'RawMaterial',
      accessLevel: AccessLevel.PUBLIC,
      allowedRoles: [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.KITCHEN, UserRole.VIEWER],
      forbiddenColumns: ['cost', 'supplierCost'],
    },
    {
      table: 'Recipe',
      accessLevel: AccessLevel.PUBLIC,
      allowedRoles: [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.KITCHEN, UserRole.VIEWER],
    },
    {
      table: 'RecipeLine',
      accessLevel: AccessLevel.PUBLIC,
      allowedRoles: [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.KITCHEN, UserRole.VIEWER],
    },
    {
      table: 'StockBatch',
      accessLevel: AccessLevel.PUBLIC,
      allowedRoles: [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER, UserRole.VIEWER],
    },

    // Restaurant dining tables (for "en qué mesa se pide más" queries)
    { table: 'Table', accessLevel: AccessLevel.PUBLIC, allowedRoles: TableAccessControlService.ALL_ROLES },

    // ========================================
    // RESTRICTED TABLES - MANAGER or higher
    // ========================================
    {
      table: 'Order',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Order data contains financial information',
    },
    {
      table: 'OrderItem',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Order item data is part of transactional financial information',
    },
    {
      table: 'Payment',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      forbiddenColumns: ['stripePaymentIntentId', 'metadata'],
      reason: 'Payment data is highly sensitive financial information',
    },
    {
      table: 'PaymentLink',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Payment links expose collection URLs and payment configuration',
    },
    {
      table: 'Customer',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      forbiddenColumns: ['email', 'phone', 'address', 'password'],
      reason: 'Customer data contains personally identifiable information (PII)',
    },
    {
      table: 'CustomerGroup',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Customer groups reveal customer segmentation for the venue',
    },
    {
      table: 'LoyaltyTransaction',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Loyalty transactions contain customer activity and value history',
    },
    {
      table: 'CreditPack',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit packs expose prepaid product and pricing configuration',
    },
    {
      table: 'CreditPackItem',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit pack items expose prepaid product entitlements',
    },
    {
      table: 'CreditPackItemProduct',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit pack item products expose prepaid product entitlements',
    },
    {
      table: 'CreditPackPurchase',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit pack purchases contain customer purchase history',
    },
    {
      table: 'CreditItemBalance',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit item balances contain customer entitlement balances',
    },
    {
      table: 'CreditItemBalanceProduct',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit item balance products contain customer entitlement data',
    },
    {
      table: 'CreditTransaction',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Credit transactions contain customer redemption and adjustment history',
    },
    {
      table: 'Venue',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      // The governance fence is a server-side rollout control and must never
      // appear in generated prompts or raw query results.
      forbiddenColumns: ['stripeLiveSecretKey', 'stripeTestSecretKey', 'internalSettings', 'catalogGovernanceEnforcedAt'],
      reason: 'Venue configuration contains sensitive API keys',
    },
    {
      table: 'Review',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Reviews may contain customer PII',
    },
    {
      table: 'RawMaterialMovement',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Inventory movements reveal business operations',
    },
    {
      table: 'Shift',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Shift performance data contains staff and operational information',
    },
    {
      table: 'Reservation',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      forbiddenColumns: ['cancelSecret', 'depositProcessorRef'],
      reason: 'Reservation data contains guest PII and deposit details',
    },
    {
      table: 'CommissionSummary',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      // Approval/payment state of the previous flow: nobody writes it since staff pay statements (Pago al personal, Oct 2026).
      forbiddenColumns: ['status', 'approvedAt', 'approvedById'],
      reason: 'Commission summaries contain staff compensation data',
    },
    {
      table: 'CommissionCalculation',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Commission calculations contain staff compensation data',
    },
    {
      table: 'CommissionPayout',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      forbiddenColumns: ['status', 'amount', 'paidAt', 'processedAt'], // previous flow; what is paid lives in staff pay statements
      reason: 'Commission payouts contain staff compensation data',
    },
    {
      table: 'ClassSession',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Class session data contains scheduling and capacity information',
    },

    // ========================================
    // HIGH-SENSITIVITY TABLES
    // ========================================
    {
      table: 'Staff',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      forbiddenColumns: ['password', 'hashedPassword', 'refreshToken', 'resetToken', 'email', 'phone'],
      reason: 'Staff table contains employee and authentication-sensitive data',
    },
    {
      table: 'StaffVenue',
      accessLevel: AccessLevel.RESTRICTED,
      allowedRoles: TableAccessControlService.MANAGER_AND_ABOVE,
      reason: 'Staff-venue relationships are restricted organizational data',
    },
    {
      table: 'Organization',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [UserRole.SUPERADMIN],
      forbiddenColumns: ['apiKeys', 'webhookSecrets', 'internalConfig'],
      reason: 'Organization table contains global configuration and API secrets',
    },
    {
      table: 'User',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [UserRole.SUPERADMIN],
      forbiddenColumns: ['password', 'hashedPassword', 'email', 'refreshToken'],
      reason: 'User table contains authentication credentials',
    },
    {
      table: 'Session',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [UserRole.SUPERADMIN],
      reason: 'Session data contains active authentication tokens',
    },
    {
      table: 'AuditLog',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [UserRole.SUPERADMIN],
      reason: 'Audit logs contain security-sensitive operational data',
    },
    {
      table: 'WebhookEvent',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [UserRole.SUPERADMIN],
      reason: 'Webhook events may contain API secrets and internal system details',
    },

    // ========================================
    // PostgreSQL System Tables - FORBIDDEN
    // ========================================
    {
      table: 'information_schema',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [],
      reason: 'Database schema information is not accessible',
    },
    {
      table: 'pg_catalog',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [],
      reason: 'PostgreSQL system catalog is not accessible',
    },
    {
      table: 'pg_tables',
      accessLevel: AccessLevel.FORBIDDEN,
      allowedRoles: [],
      reason: 'Table metadata is not accessible',
    },
  ]

  /**
   * Validate if a user role can access specific tables
   *
   * @param tables - Array of table names to validate
   * @param userRole - User's role
   * @returns Validation result with denied tables and violations
   */
  public static validateAccess(tables: string[], userRole: UserRole): AccessValidationResult {
    const deniedTables: string[] = []
    const violations: AccessValidationResult['violations'] = []

    tables.forEach(table => {
      const policy = this.getTablePolicy(table)

      if (!policy) {
        // DENY BY DEFAULT: unknown tables are blocked until explicitly allowlisted
        logger.error('🚫 Table not in access control allowlist', { table, userRole })
        deniedTables.push(table)
        violations.push({
          table,
          reason: `Table '${table}' is not allowlisted for chatbot access`,
          requiredRole: 'EXPLICIT_ALLOWLIST_REQUIRED',
          userRole,
        })
        return
      }

      if (!policy.allowedRoles.includes(userRole)) {
        deniedTables.push(table)
        violations.push({
          table,
          reason: policy.reason || `Table '${table}' requires higher privileges`,
          requiredRole: this.getMinimumRequiredRole(policy),
          userRole,
        })
      }
    })

    // Determine violation type based on access level of first denied table
    let violationType: SecurityViolationType | undefined
    if (deniedTables.length > 0) {
      const firstDeniedPolicy = this.getTablePolicy(deniedTables[0])
      if (firstDeniedPolicy) {
        if (firstDeniedPolicy.accessLevel === AccessLevel.FORBIDDEN) {
          violationType = SecurityViolationType.SENSITIVE_TABLE_ACCESS
        } else if (firstDeniedPolicy.accessLevel === AccessLevel.RESTRICTED) {
          violationType = SecurityViolationType.UNAUTHORIZED_TABLE
        }
      }
    }

    return {
      allowed: deniedTables.length === 0,
      deniedTables,
      violations,
      violationType,
    }
  }

  /**
   * Get policy for a specific table
   */
  private static getTablePolicy(table: string): TablePolicy | undefined {
    return this.TABLE_POLICIES.find(p => p.table.toLowerCase() === table.toLowerCase())
  }

  /**
   * Get minimum required role for a table policy
   */
  private static getMinimumRequiredRole(policy: TablePolicy): string {
    if (policy.allowedRoles.includes(UserRole.VIEWER)) return 'VIEWER'
    if (policy.allowedRoles.includes(UserRole.HOST)) return 'HOST'
    if (policy.allowedRoles.includes(UserRole.KITCHEN)) return 'KITCHEN'
    if (policy.allowedRoles.includes(UserRole.WAITER)) return 'WAITER'
    if (policy.allowedRoles.includes(UserRole.CASHIER)) return 'CASHIER'
    if (policy.allowedRoles.includes(UserRole.MANAGER)) return 'MANAGER'
    if (policy.allowedRoles.includes(UserRole.ADMIN)) return 'ADMIN'
    if (policy.allowedRoles.includes(UserRole.OWNER)) return 'OWNER'
    return 'SUPERADMIN'
  }

  /**
   * Check if a specific column is forbidden for a table
   *
   * @param table - Table name
   * @param column - Column name
   * @returns true if column is forbidden
   */
  public static isColumnForbidden(table: string, column: string): boolean {
    const policy = this.getTablePolicy(table)
    if (!policy || !policy.forbiddenColumns) return false

    return policy.forbiddenColumns.some(col => col.toLowerCase() === column.toLowerCase())
  }

  /**
   * Get all forbidden columns for a table
   *
   * @param table - Table name
   * @returns Array of forbidden column names
   */
  public static getForbiddenColumns(table: string): string[] {
    const policy = this.getTablePolicy(table)
    return policy?.forbiddenColumns || []
  }

  /**
   * Get access level for a table
   *
   * @param table - Table name
   * @returns Access level or undefined if table not in policy
   */
  public static getAccessLevel(table: string): AccessLevel | undefined {
    const policy = this.getTablePolicy(table)
    return policy?.accessLevel
  }

  /**
   * Get all tables accessible by a role
   *
   * @param userRole - User's role
   * @returns Array of accessible table names
   */
  public static getAccessibleTables(userRole: UserRole): string[] {
    return this.TABLE_POLICIES.filter(policy => policy.allowedRoles.includes(userRole)).map(policy => policy.table)
  }

  /**
   * Get all allowlisted table names for the chatbot schema context.
   * Returns PUBLIC + RESTRICTED tables (not FORBIDDEN or system tables).
   * The role-based ACL check happens at query execution time, not at schema generation.
   */
  public static getChatbotAllowlistedTables(): string[] {
    return this.TABLE_POLICIES.filter(p => p.accessLevel !== AccessLevel.FORBIDDEN).map(p => p.table)
  }

  /**
   * Check if role can access ANY restricted or forbidden tables
   *
   * @param userRole - User's role
   * @returns true if user can access sensitive tables
   */
  public static canAccessSensitiveTables(userRole: UserRole): boolean {
    return [UserRole.SUPERADMIN, UserRole.OWNER, UserRole.ADMIN, UserRole.MANAGER].includes(userRole)
  }

  /**
   * Generate human-readable access denied message
   *
   * @param validation - Access validation result
   * @param language - Language for message (es or en)
   * @returns Formatted error message
   */
  public static formatAccessDeniedMessage(validation: AccessValidationResult, language: 'es' | 'en' = 'es'): string {
    if (validation.allowed) {
      return ''
    }

    const header =
      language === 'es'
        ? `No tienes permisos para acceder a las siguientes tablas:`
        : `You do not have permission to access the following tables:`

    const violationMessages = validation.violations.map(v => {
      return language === 'es'
        ? `• ${v.table}: ${v.reason} (Requiere rol: ${v.requiredRole}, tu rol: ${v.userRole})`
        : `• ${v.table}: ${v.reason} (Required role: ${v.requiredRole}, your role: ${v.userRole})`
    })

    const suggestion =
      language === 'es'
        ? `\n\nContacta a tu administrador si necesitas acceso a esta información.`
        : `\n\nContact your administrator if you need access to this information.`

    return `${header}\n${violationMessages.join('\n')}${suggestion}`
  }
}
