import { hasPermission } from '@/services/access/access.service'
import logger from '@/config/logger'
import type { McpScope } from './scope'
import { ScopeError } from './errors'
import {
  ATTACH_CUSTOMER_PERMISSION,
  hasHistoricalCustomerAuthority,
  type CustomerAttributionActor,
} from '../services/shared/customerAttributionPolicy'

export { ScopeError }

const SENSITIVE_PAYMENT_FIELDS = ['maskedPan', 'referenceNumber', 'authorizationNumber'] as const

/** Writes require an explicit OAuth grant, in addition to the user's current venue permission. */
export function enforceWriteScope(scope: McpScope, permission: string, operation?: 'read'): void {
  const isRead = operation === 'read' || /:(read|view|list)$/.test(permission)
  if (isRead && !(scope.scopes ?? ['mcp:read']).includes('mcp:read')) {
    throw new ScopeError('Esta conexión no tiene el scope mcp:read. Vuelve a conectar y autoriza lectura.')
  }
  if (!isRead && !scope.scopes?.includes('mcp:write')) {
    logger.warn('[MCP] write blocked: token lacks mcp:write scope', {
      mcp: true,
      staffId: scope.staffId,
      activeOrg: scope.activeOrg,
      permission,
      grantedScopes: scope.scopes ?? [],
      enforced: true,
    })
    throw new ScopeError(
      `Esta conexión es de solo lectura (falta el scope mcp:write); "${permission}" requiere volver a conectar y autorizar escritura.`,
    )
  }
}

/**
 * H1 catalog writes are never observe-only. Catalog preview/confirm tokens can
 * authorize bulk organization changes, so an absent legacy scope is not
 * equivalent to a write grant at this boundary.
 */
export function requireCatalogWriteScope(scope: McpScope): void {
  if (!scope.scopes?.includes('mcp:write')) {
    logger.warn('[MCP] catalog write blocked: token lacks mcp:write scope', {
      mcp: true,
      staffId: scope.staffId,
      activeOrg: scope.activeOrg,
      grantedScopes: scope.scopes ?? [],
    })
    throw new ScopeError('Esta conexión no puede modificar el catálogo (falta el scope mcp:write).')
  }
}

export function createGuard(scope: McpScope) {
  return {
    customerAttributionActor(venueId: string): CustomerAttributionActor {
      const access = scope.perVenueAccess.get(venueId)
      return {
        staffId: scope.staffId,
        canAssignHistorical: !!access && hasHistoricalCustomerAuthority(access.role, hasPermission(access, ATTACH_CUSTOMER_PERMISSION)),
        canAttachAtReceipt: !!access && hasPermission(access, 'payments:create'),
      }
    },
    /** The venue filter EVERY query must spread into its `where`. Throws on out-of-scope. */
    venueFilter(requestedVenueId?: string): { venueId: { in: string[] } } {
      if (requestedVenueId) {
        if (!scope.allowedVenueIds.includes(requestedVenueId)) {
          // Visible-in-logs (alertable) denial. The MCP is LLM-driven, so a spike of
          // out-of-scope venue attempts = probing worth surfacing. Not persisted to
          // ActivityLog on purpose (hot path; would flood the audit trail).
          logger.warn('[MCP] venue out of scope (denied)', {
            mcp: true,
            staffId: scope.staffId,
            activeOrg: scope.activeOrg,
            requestedVenueId,
          })
          throw new ScopeError(
            `Venue ${requestedVenueId} is not in your scope. Esta conexión está limitada a tu organización activa — usa list_my_organizations para ver tus organizaciones; si el venue pertenece a otra, desconecta y vuelve a conectar eligiéndola. NO uses otro venue como sustituto.${scope.sinPanel ? ` Además, esta cuenta no entra al panel de ${scope.sinPanel} de sus sucursales: si es una de ésas, su administrador puede activarlo en Roles y permisos.` : ''}`,
          )
        }
        return { venueId: { in: [requestedVenueId] } }
      }
      return { venueId: { in: scope.allowedVenueIds } }
    },
    /**
     * ¿Tiene el permiso? Consulta sin lanzar ni registrar denegación — para decidir qué
     * INCLUIR en una respuesta, no si dejar pasar. Nace del conteo ciego del cajón: la
     * herramienta se responde igual, pero sin el efectivo esperado para quien no puede
     * verlo. Usa el MISMO `hasPermission` que `requirePermission` para que no puedan
     * contestar cosas distintas.
     */
    tienePermiso(permission: string, venueId: string): boolean {
      const access = scope.perVenueAccess.get(venueId)
      return !!access && hasPermission(access, permission)
    },
    /** Gate an action by permission, evaluated for a SPECIFIC venue (roles differ per venue). */
    requirePermission(permission: string, venueId: string, operation?: 'read'): void {
      enforceWriteScope(scope, permission, operation)
      const access = scope.perVenueAccess.get(venueId)
      if (!access || !hasPermission(access, permission)) {
        // Visible-in-logs (alertable) denial; a spike = an LLM probing for access.
        // Winston only (not ActivityLog) — hot path, keep the audit trail clean.
        logger.warn('[MCP] permission denied', {
          mcp: true,
          staffId: scope.staffId,
          activeOrg: scope.activeOrg,
          permission,
          venueId,
        })
        throw new ScopeError(`Missing permission ${permission} for venue ${venueId}`)
      }
    },
    /** Strip sensitive payment fields before any result leaves for the LLM vendor. */
    redact<T>(rows: T[]): T[] {
      return rows.map(row => {
        const copy = { ...(row as Record<string, unknown>) }
        for (const f of SENSITIVE_PAYMENT_FIELDS) delete copy[f]
        return copy as T
      })
    },
  }
}
