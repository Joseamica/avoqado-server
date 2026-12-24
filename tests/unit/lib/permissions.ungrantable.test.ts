/**
 * Privilege-escalation guard for permission sets (security fix, 2026-07-02).
 *
 * Audit finding #2: an ADMIN could create/assign a permission set containing `*:*`
 * (or OWNER-only perms) to exceed their own role — the escalation `canAssignRole`
 * already blocks on the ROLE path, but the permission-set path had no ceiling.
 * `ungrantablePermissions(callerRole, requested)` returns the requested permissions the
 * caller may NOT grant (empty = all allowed). This locks the guard's core logic.
 */
import { ungrantablePermissions, DEFAULT_PERMISSIONS, MODIFIABLE_ROLES_BY_LEVEL, resolvePermissions } from '../../../src/lib/permissions'
import { StaffRole } from '@prisma/client'

describe('ungrantablePermissions — permission-set escalation guard', () => {
  it('SUPERADMIN can grant ANYTHING (has *:*)', () => {
    expect(ungrantablePermissions(StaffRole.SUPERADMIN, ['*:*', 'payments:refund', 'commissions:payout', 'weird:thing'])).toEqual([])
  })

  it('🔒 ADMIN cannot grant *:* (the core exploit)', () => {
    expect(ungrantablePermissions(StaffRole.ADMIN, ['*:*'])).toEqual(['*:*'])
  })

  it('🔒 MANAGER cannot grant *:*', () => {
    expect(ungrantablePermissions(StaffRole.MANAGER, ['*:*'])).toEqual(['*:*'])
  })

  it('a role CANNOT grant a permission it does not hold', () => {
    expect(ungrantablePermissions(StaffRole.ADMIN, ['nonexistent:superpower'])).toEqual(['nonexistent:superpower'])
  })

  it('a role CAN grant a concrete permission it holds by default', () => {
    const adminConcrete = DEFAULT_PERMISSIONS[StaffRole.ADMIN].find(p => !p.includes('*'))
    expect(adminConcrete).toBeDefined()
    expect(ungrantablePermissions(StaffRole.ADMIN, [adminConcrete!])).toEqual([])
  })

  it('a resource-wildcard holder can grant that wildcard and its concrete perms', () => {
    const adminWildcard = DEFAULT_PERMISSIONS[StaffRole.ADMIN].find(p => p.endsWith(':*') && p !== '*:*')
    if (!adminWildcard) return // ADMIN has no resource wildcard — skip
    const res = adminWildcard.slice(0, -2)
    expect(ungrantablePermissions(StaffRole.ADMIN, [`${res}:*`, `${res}:read`])).toEqual([])
  })

  it('mixed request returns ONLY the ungrantable ones', () => {
    const adminConcrete = DEFAULT_PERMISSIONS[StaffRole.ADMIN].find(p => !p.includes('*'))!
    const out = ungrantablePermissions(StaffRole.ADMIN, [adminConcrete, '*:*', 'nonexistent:x'])
    expect(out.sort()).toEqual(['*:*', 'nonexistent:x'].sort())
  })
})

// hz:76b83345:D1: «Crear Conjunto» con «Estándar» (la fábrica de CASHIER) le daba 403 al dueño y al administrador, porque algunos
// permisos de operación sólo vienen de fábrica en los puestos de abajo.
describe('techo de conjuntos: lo tuyo y los niveles que ofrece «Crear Conjunto»', () => {
  const NIVELES = { Estándar: StaffRole.CASHIER, Mejorado: StaffRole.MANAGER, Completo: StaffRole.ADMIN }

  it.each(
    [StaffRole.OWNER, StaffRole.ADMIN].flatMap(quien => Object.entries(NIVELES).map(([nivel, puesto]) => [quien, nivel, puesto] as const)),
  )('🔴 %s guarda el nivel «%s» tal como lo manda el panel', (quien, _nivel, puesto) => {
    expect(ungrantablePermissions(quien, DEFAULT_PERMISSIONS[puesto])).toEqual([])
    expect(ungrantablePermissions(quien, [...resolvePermissions(DEFAULT_PERMISSIONS[puesto])])).toEqual([])
  })

  it('🔒 el administrador sigue sin poder dar lo que sólo trae el dueño', () => {
    const soloDelDueno = ['staffpay:close', 'tpv-factory-reset:execute', 'goals:org-manage']
    expect(ungrantablePermissions(StaffRole.OWNER, soloDelDueno)).toEqual([])
    expect(ungrantablePermissions(StaffRole.ADMIN, soloDelDueno)).toEqual(soloDelDueno)
  })

  it('🔒 retirar efectivo de promotores sólo viene de fábrica en mesero, que no es un nivel: el administrador sigue sin poder darlo', () => {
    expect(DEFAULT_PERMISSIONS[StaffRole.WAITER]).toContain('cash-out:withdraw')
    expect(ungrantablePermissions(StaffRole.ADMIN, ['cash-out:withdraw', 'cash-out:view_own'])).toEqual([
      'cash-out:withdraw',
      'cash-out:view_own',
    ])
  })

  it('🔒 el gerente no edita puestos, así que su techo sigue siendo sólo el suyo', () => {
    expect(MODIFIABLE_ROLES_BY_LEVEL[StaffRole.MANAGER]).toEqual([])
    expect(ungrantablePermissions(StaffRole.MANAGER, DEFAULT_PERMISSIONS[StaffRole.ADMIN]).length).toBeGreaterThan(0)
  })

  it('🔒 ni el dueño puede dar el comodín total ni uno que ningún puesto suyo trae', () => {
    expect(ungrantablePermissions(StaffRole.OWNER, ['*:*', 'system:*', '*:read'])).toEqual(['*:*', 'system:*', '*:read'])
  })
})
