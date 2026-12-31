import { resolveScope } from '../../../src/mcp/scope'
import prisma from '@/utils/prismaClient'
import { panelEnSucursales } from '@/services/access/accesoAlPanel'
import { getUserAccess } from '@/services/access/access.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: jest.fn() },
    staffOrganization: { findUnique: jest.fn() },
    venue: { findMany: jest.fn() },
    staffVenue: { findMany: jest.fn(), findFirst: jest.fn() },
  },
}))
// Quién entra al panel se prueba contra Postgres en tests/integration/panel; aquí, sólo qué hace el alcance con la respuesta.
jest.mock('@/services/access/accesoAlPanel', () => ({ panelEnSucursales: jest.fn() }))
jest.mock('@/services/access/access.service', () => ({
  getUserAccess: jest.fn(async (_s: string, venueId: string) => ({ venueId, corePermissions: ['venue:read'] })),
  createAccessCache: jest.fn(() => ({})),
}))

const m = prisma as unknown as {
  staff: { findUnique: jest.Mock }
  staffOrganization: { findUnique: jest.Mock }
  venue: { findMany: jest.Mock }
  staffVenue: { findMany: jest.Mock; findFirst: jest.Mock }
}
const mockGetUserAccess = getUserAccess as jest.Mock

describe('resolveScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    m.staffVenue.findFirst.mockResolvedValue(null) // default: NOT a platform superadmin
    m.staff.findUnique.mockResolvedValue({ active: true })
    ;(panelEnSucursales as jest.Mock).mockResolvedValue(new Map())
    mockGetUserAccess.mockImplementation(async (_s: string, venueId: string) => ({ venueId, corePermissions: ['venue:read'] }))
  })

  it('platform SUPERADMIN -> ALL venues across ALL orgs, wildcard access, isSuperAdmin', async () => {
    m.staffVenue.findFirst.mockResolvedValue({ id: 'sv-super' }) // has a SUPERADMIN StaffVenue
    m.venue.findMany.mockResolvedValue([
      { id: 'A', organizationId: 'org-1' },
      { id: 'B', organizationId: 'org-2' }, // another org — still in scope
    ])
    const scope = await resolveScope('super', 'org-1')

    expect(scope.isSuperAdmin).toBe(true)
    expect(scope.allowedVenueIds.sort()).toEqual(['A', 'B'])
    // synthesized wildcard access — hasPermission short-circuits on role SUPERADMIN
    expect(scope.perVenueAccess.get('B')).toMatchObject({ role: 'SUPERADMIN', corePermissions: ['*:*'], organizationId: 'org-2' })
    // and the org-membership path was never consulted
    expect(m.staffOrganization.findUnique).not.toHaveBeenCalled()
  })

  it('SUPERADMIN detection filters revoked/deactivated (active:true + staff.active in the query)', async () => {
    // A revoked superadmin (StaffVenue.active=false, or Staff.active=false) must NOT keep the global
    // bypass. The DB returns no matching row → not superadmin → falls through to normal resolution.
    m.staffVenue.findFirst.mockResolvedValue(null) // no ACTIVE SUPERADMIN row for this staff
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'ADMIN', isActive: true })
    m.staffVenue.findMany.mockResolvedValue([{ venueId: 'A' }])

    const scope = await resolveScope('ex-super', 'org-1')

    expect(scope.isSuperAdmin).toBeFalsy() // no global access for a revoked superadmin
    // The guard lives in the query itself — assert the active filters are present.
    const where = m.staffVenue.findFirst.mock.calls[0][0].where
    expect(where).toMatchObject({ role: 'SUPERADMIN', active: true, staff: { active: true } })
  })

  // Freno del incidente del 23-sep-2026: el catch por tienda existe para saltar las tiendas SIN acceso.
  // Un corte por tope vencido NO es "sin acceso": tragárselo dejaría un alcance incompleto que parece bueno.
  it('un corte por tope vencido en una tienda NO se confunde con "sin acceso": se propaga', async () => {
    const { RequestCancelledError } = jest.requireActual('@/utils/requestCancellation') as typeof import('@/utils/requestCancellation')
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue([{ id: 'A' }, { id: 'B' }])
    mockGetUserAccess.mockImplementation(async (_s: string, venueId: string) => {
      if (venueId === 'B') throw new RequestCancelledError('timeout', 25_000)
      return { venueId, corePermissions: ['venue:read'] }
    })
    await expect(resolveScope('owner', 'org-1')).rejects.toBeInstanceOf(RequestCancelledError)
  })

  it('REGRESIÓN: una tienda sin acceso se sigue saltando en silencio', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue([{ id: 'A' }, { id: 'B' }])
    mockGetUserAccess.mockImplementation(async (_s: string, venueId: string) => {
      if (venueId === 'B') throw new Error('User owner has no access to venue B')
      return { venueId, corePermissions: ['venue:read'] }
    })
    const scope = await resolveScope('owner', 'org-1')
    expect(scope.allowedVenueIds).toEqual(['A'])
  })

  it('org OWNER -> all venues in the org', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue([{ id: 'A' }, { id: 'B' }])
    const scope = await resolveScope('owner', 'org-1')
    expect(scope.allowedVenueIds.sort()).toEqual(['A', 'B'])
    expect(m.staffVenue.findMany).not.toHaveBeenCalled()
  })

  it('🔴 una sucursal a cuyo panel no entra no sale (hz:e255fb63:D1)', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'MEMBER', isActive: true })
    m.staffVenue.findMany.mockResolvedValue([{ venueId: 'A' }, { venueId: 'B' }])
    ;(panelEnSucursales as jest.Mock).mockResolvedValue(
      new Map([
        ['A', false],
        ['B', true],
      ]),
    )
    expect((await resolveScope('gerente', 'org-1')).allowedVenueIds).toEqual(['B'])
  })

  it('non-OWNER -> only assigned StaffVenue venues', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'ADMIN', isActive: true })
    m.staffVenue.findMany.mockResolvedValue([{ venueId: 'A' }])
    const scope = await resolveScope('admin', 'org-1')
    expect(scope.allowedVenueIds).toEqual(['A'])
    expect(m.venue.findMany).not.toHaveBeenCalled()
  })

  it('negocios demo: la marca sale sólo si TODOS los negocios permitidos son LIVE_DEMO', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue([{ id: 'A', status: 'LIVE_DEMO' }])
    expect((await resolveScope('owner', 'org-1')).soloNegociosDemo).toBe(true)
    m.venue.findMany.mockResolvedValue([
      { id: 'A', status: 'LIVE_DEMO' },
      { id: 'B', status: 'ACTIVE' },
    ])
    expect((await resolveScope('owner', 'org-1')).soloNegociosDemo).toBeUndefined()
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'ADMIN', isActive: true })
    m.staffVenue.findMany.mockResolvedValue([{ venueId: 'A', venue: { status: 'LIVE_DEMO' } }])
    expect((await resolveScope('admin', 'org-1')).soloNegociosDemo).toBe(true)
  })

  it('ADMIN with no StaffVenue -> zero venues', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'ADMIN', isActive: true })
    m.staffVenue.findMany.mockResolvedValue([])
    expect((await resolveScope('admin', 'org-1')).allowedVenueIds).toEqual([])
  })

  it('no org membership but has StaffVenue -> those venues (venue-level owner fallback, e.g. Mindform)', async () => {
    m.staffOrganization.findUnique.mockResolvedValue(null)
    m.staffVenue.findMany.mockResolvedValue([{ venueId: 'V-mindform' }])
    const scope = await resolveScope('venue-owner', 'org-1')
    expect(scope.allowedVenueIds).toEqual(['V-mindform'])
    expect(m.venue.findMany).not.toHaveBeenCalled() // not treated as an org-OWNER
  })

  it('no org membership and no StaffVenue -> empty', async () => {
    m.staffOrganization.findUnique.mockResolvedValue(null)
    m.staffVenue.findMany.mockResolvedValue([])
    expect((await resolveScope('orphan', 'org-1')).allowedVenueIds).toEqual([])
  })

  it('deactivated org membership -> empty (access revoked; no venue fallback)', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: false })
    const scope = await resolveScope('revoked', 'org-1')
    expect(scope.allowedVenueIds).toEqual([])
    expect(m.staffVenue.findMany).not.toHaveBeenCalled()
  })

  it('inactive Staff resolves no organization or venue authority', async () => {
    m.staff.findUnique.mockResolvedValue({ active: false })
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true, leftAt: null })

    const scope = await resolveScope('disabled-owner', 'org-1')

    expect(scope.allowedVenueIds).toEqual([])
    expect(scope.organizationId).toBeUndefined()
    expect(scope.orgRole).toBeUndefined()
  })

  it('retains activeOrg while exposing only a current isActive/leftAt-null organization role', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'ADMIN', isActive: true, leftAt: null })
    m.staffVenue.findMany.mockResolvedValue([{ venueId: 'A' }])

    const scope = await resolveScope('admin', 'org-1')

    expect(scope).toMatchObject({ activeOrg: 'org-1', organizationId: 'org-1', orgRole: 'ADMIN' })
    expect(m.staffOrganization.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ isActive: true, leftAt: true, role: true }),
      }),
    )
    expect(m.staffVenue.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ staffId: 'admin', active: true }) }),
    )
  })

  // Perf-fix regression guards: per-venue access is resolved CONCURRENTLY in bounded batches
  // (was a sequential await-loop → ~45s for an owner with 40 venues → MCP connect timeout).
  it('org OWNER with MANY venues -> ALL resolve across concurrency batches', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue(Array.from({ length: 40 }, (_, i) => ({ id: `V${i}` })))
    const scope = await resolveScope('owner', 'org-1')
    expect(scope.allowedVenueIds).toHaveLength(40)
    expect(scope.perVenueAccess.size).toBe(40)
    expect(mockGetUserAccess).toHaveBeenCalledTimes(40) // one per venue, just batched not serial
  })

  it('a per-venue access failure is isolated (skipped, not fatal to the whole scope)', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue([{ id: 'A' }, { id: 'B' }, { id: 'C' }])
    mockGetUserAccess.mockImplementation(async (_s: string, venueId: string) => {
      if (venueId === 'B') throw new Error('User owner has no access to venue B')
      return { venueId, corePermissions: ['venue:read'] }
    })
    const scope = await resolveScope('owner', 'org-1')
    expect(scope.allowedVenueIds.sort()).toEqual(['A', 'C']) // B skipped, A + C still resolved
  })
  it('un fallo de DB al resolver un venue no entrega un alcance parcial como completo', async () => {
    m.staffOrganization.findUnique.mockResolvedValue({ role: 'OWNER', isActive: true })
    m.venue.findMany.mockResolvedValue([{ id: 'A' }, { id: 'B' }])
    mockGetUserAccess.mockImplementation(async (_s: string, venueId: string) => {
      if (venueId === 'B') throw new Error('Database unavailable')
      return { venueId, corePermissions: ['venue:read'] }
    })
    await expect(resolveScope('owner', 'org-1')).rejects.toThrow('Database unavailable')
  })
})
