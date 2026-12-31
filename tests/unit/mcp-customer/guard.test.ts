import { createGuard, ScopeError, enforceWriteScope } from '../../../src/mcp/guard'
import type { McpScope } from '../../../src/mcp/scope'
import logger from '@/config/logger' // globally mocked in tests/__helpers__/setup.ts

jest.mock('@/services/access/access.service', () => ({
  hasPermission: (a: any, p: string) => (a.corePermissions ?? []).includes(p),
}))

const scope = (ids: string[]): McpScope => ({
  staffId: 's',
  activeOrg: 'o',
  scopes: ['mcp:read', 'mcp:write'],
  allowedVenueIds: ids,
  perVenueAccess: new Map(ids.map(id => [id, { corePermissions: ['venue:read'] } as any])),
})

describe('guard', () => {
  it('venueFilter defaults to all allowed venues', () => {
    expect(createGuard(scope(['A', 'B'])).venueFilter()).toEqual({ venueId: { in: ['A', 'B'] } })
  })
  it('venueFilter for an in-scope venue narrows to it', () => {
    expect(createGuard(scope(['A', 'B'])).venueFilter('A')).toEqual({ venueId: { in: ['A'] } })
  })
  it('venueFilter THROWS for an out-of-scope venue (the leak test)', () => {
    expect(() => createGuard(scope(['A', 'B'])).venueFilter('C')).toThrow(ScopeError)
  })
  it('requirePermission throws when the venue lacks the permission', () => {
    expect(() => createGuard(scope(['A'])).requirePermission('payments:refund', 'A')).toThrow(ScopeError)
  })
  it('redact strips sensitive payment fields', () => {
    const out = createGuard(scope(['A'])).redact([{ amount: 10, maskedPan: '4111****1111' } as any])
    expect(out[0]).toEqual({ amount: 10 })
  })
  it('venueFilter logs an alertable warning on out-of-scope denial', () => {
    expect(() => createGuard(scope(['A'])).venueFilter('C')).toThrow(ScopeError)
    expect(logger.warn).toHaveBeenCalledWith(
      '[MCP] venue out of scope (denied)',
      expect.objectContaining({ mcp: true, staffId: 's', requestedVenueId: 'C' }),
    )
  })
  it('requirePermission logs an alertable warning on permission denial', () => {
    expect(() => createGuard(scope(['A'])).requirePermission('payments:refund', 'A')).toThrow(ScopeError)
    expect(logger.warn).toHaveBeenCalledWith(
      '[MCP] permission denied',
      expect.objectContaining({ mcp: true, staffId: 's', permission: 'payments:refund', venueId: 'A' }),
    )
  })
})

// OAuth scope enforcement: a mcp:read-only connection can read but not write.
describe('guard — mcp:write scope enforcement', () => {
  const withScope = (scopes: string[] | undefined, perms: string[]): McpScope => ({
    staffId: 's',
    activeOrg: 'o',
    allowedVenueIds: ['A'],
    perVenueAccess: new Map([['A', { corePermissions: perms } as any]]),
    scopes,
  })

  const OLD_ENV = process.env.MCP_ENFORCE_WRITE_SCOPE
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env.MCP_ENFORCE_WRITE_SCOPE
    else process.env.MCP_ENFORCE_WRITE_SCOPE = OLD_ENV
  })

  it.each([undefined, 'false', 'true'])('siempre bloquea escritura sin grant, bandera=%s', flag => {
    if (flag === undefined) delete process.env.MCP_ENFORCE_WRITE_SCOPE
    else process.env.MCP_ENFORCE_WRITE_SCOPE = flag
    const g = createGuard(withScope(['mcp:read'], ['loyalty:adjust']))
    expect(() => g.requirePermission('loyalty:adjust', 'A')).toThrow(/mcp:write/)
  })

  it('ENFORCED (MCP_ENFORCE_WRITE_SCOPE=true): a read-only write throws', () => {
    process.env.MCP_ENFORCE_WRITE_SCOPE = 'true'
    const g = createGuard(withScope(['mcp:read'], ['loyalty:adjust']))
    expect(() => g.requirePermission('loyalty:adjust', 'A')).toThrow(/solo lectura|mcp:write/)
    expect(logger.warn).toHaveBeenCalledWith(
      '[MCP] write blocked: token lacks mcp:write scope',
      expect.objectContaining({ permission: 'loyalty:adjust', enforced: true }),
    )
  })

  it('ALLOWS a write when the token carries mcp:write (regardless of the flag)', () => {
    process.env.MCP_ENFORCE_WRITE_SCOPE = 'true'
    const g = createGuard(withScope(['mcp:read', 'mcp:write'], ['loyalty:adjust']))
    expect(() => g.requirePermission('loyalty:adjust', 'A')).not.toThrow()
  })

  it.each(['sales:view-today', 'cash-drawer:view-expected'])(
    '🔴 %s también es lectura: no pide autorizar escritura (hz:e255fb63:D1)',
    permiso => {
      expect(() => createGuard(withScope(['mcp:read'], [permiso])).requirePermission(permiso, 'A')).not.toThrow()
      expect(() => createGuard(withScope(['mcp:read'], [])).requirePermission(permiso, 'A')).toThrow('Missing permission')
    },
  )
  it('ALLOWS reads (:read / :view / :list) even on a read-only connection', () => {
    const g = createGuard(withScope(['mcp:read'], ['loyalty:read', 'cfdi:view']))
    expect(() => g.requirePermission('loyalty:read', 'A')).not.toThrow()
    expect(() => g.requirePermission('cfdi:view', 'A')).not.toThrow() // :view is a read, not a write
  })

  it('scopes ausentes no autorizan escritura', () => {
    const g = createGuard(withScope(undefined, ['loyalty:adjust']))
    expect(() => g.requirePermission('loyalty:adjust', 'A')).toThrow(/mcp:write/)
  })

  // Regression (2026-07-11 audit I1): ORG-level write gates (saleVerifications'
  // requireOrgPermission, manualSale's requireManualSaleAccess) have no venueId to hand to
  // requirePermission, so they call enforceWriteScope directly. Without it, flipping
  // MCP_ENFORCE_WRITE_SCOPE would block venue writes but let org writes (approve/reopen/edit
  // a sale, record a manual sale) through — the highest-risk actions escaping the kill-switch.
  it('enforceWriteScope (org-level gates): ENFORCED + read-only token → write permission throws', () => {
    process.env.MCP_ENFORCE_WRITE_SCOPE = 'true'
    expect(() => enforceWriteScope(withScope(['mcp:read'], []), 'sale-verifications:review')).toThrow(/solo lectura|mcp:write/)
    expect(() => enforceWriteScope(withScope(['mcp:read'], []), 'manual-sales:create')).toThrow(/solo lectura|mcp:write/)
  })

  it('enforceWriteScope exige grant en las puertas de organización también', () => {
    delete process.env.MCP_ENFORCE_WRITE_SCOPE
    expect(() => enforceWriteScope(withScope(['mcp:read'], []), 'sale-verifications:review')).toThrow(/mcp:write/)
    process.env.MCP_ENFORCE_WRITE_SCOPE = 'true'
    expect(() => enforceWriteScope(withScope(['mcp:read'], []), 'sale-verifications:read')).not.toThrow() // read never gated
    expect(() => enforceWriteScope(withScope(['mcp:read', 'mcp:write'], []), 'sale-verifications:review')).not.toThrow()
  })
  it('una lectura protegida por manage usa el grant de lectura y el mismo permiso del venue', () => {
    const g = createGuard(withScope(['mcp:read'], ['marketing:manage']))
    expect(() => g.requirePermission('marketing:manage', 'A', 'read')).not.toThrow()
    expect(() => g.requirePermission('marketing:manage', 'B', 'read')).toThrow(/Missing permission/)
    expect(() => g.requirePermission('marketing:manage', 'A')).toThrow(/mcp:write/)
  })

  it('un grant vacío tampoco habilita permisos de lectura', () => {
    expect(() => createGuard(withScope([], ['orders:read'])).requirePermission('orders:read', 'A')).toThrow(/mcp:read/)
  })
})
