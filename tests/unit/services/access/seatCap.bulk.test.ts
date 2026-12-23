/**
 * Batch Free-tier seat cap — assertCanAddSeatsBulk.
 *
 * Mirrors getVenueSeatCap + canAddSeat semantics for a SET of venues in a constant number of
 * queries. This is the path the OWNER `inviteToAllVenues` fan-out uses so the accept transaction
 * stays O(1) round-trips (prod P2028, 2026-06-30). We assert: exempt/paid short-circuits, the
 * Free-tier cap math (active + pending), and the primary-venue off-by-one exclusion.
 */
// Planes libres (B4): sin contratos nuevos, el lector de hoy (el mock de prisma de este archivo no trae sus tablas).
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  contratosNuevosQueMandan: jest.fn(async () => new Map()),
}))
jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findMany: jest.fn() },
    venueFeature: { findMany: jest.fn() },
    staffVenue: { groupBy: jest.fn() },
    invitation: { groupBy: jest.fn(), count: jest.fn() },
    // Plan Básico (Task 3): ningún Básico vigente por default → el tope de Gratis.
    hybridContract: { findMany: jest.fn().mockResolvedValue([]) },
    capabilityGrant: { findMany: jest.fn().mockResolvedValue([]) },
  },
}))

import prisma from '../../../../src/utils/prismaClient'
import { assertCanAddSeatsBulk, SEAT_CAP_REACHED_CODE } from '../../../../src/services/access/seatCap.service'
import { ForbiddenError } from '../../../../src/errors/AppError'

const venueFindMany = (prisma as any).venue.findMany as jest.Mock
const featureFindMany = (prisma as any).venueFeature.findMany as jest.Mock
const svGroupBy = (prisma as any).staffVenue.groupBy as jest.Mock
const invGroupBy = (prisma as any).invitation.groupBy as jest.Mock
const invCount = (prisma as any).invitation.count as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  // Defaults: no paid plans, no active seats, no pending invites.
  featureFindMany.mockResolvedValue([])
  svGroupBy.mockResolvedValue([])
  invGroupBy.mockResolvedValue([])
  invCount.mockResolvedValue(0)
})

describe('assertCanAddSeatsBulk', () => {
  it('empty venueIds → no-op, no queries', async () => {
    await expect(assertCanAddSeatsBulk([], { db: prisma })).resolves.toBeUndefined()
    expect(venueFindMany).not.toHaveBeenCalled()
  })

  it('all venues exempt (grandfathered) → short-circuits after ONE query, never throws', async () => {
    venueFindMany.mockResolvedValue([
      { id: 'v1', seatCapExempt: true },
      { id: 'v2', seatCapExempt: true },
    ])

    await expect(assertCanAddSeatsBulk(['v1', 'v2'], { db: prisma })).resolves.toBeUndefined()

    expect(venueFindMany).toHaveBeenCalledTimes(1)
    // exempt short-circuit: no tier / seat / pending queries
    expect(featureFindMany).not.toHaveBeenCalled()
    expect(svGroupBy).not.toHaveBeenCalled()
  })

  it('unknown venue (not found) → fails open (no cap), never throws', async () => {
    venueFindMany.mockResolvedValue([]) // none of the ids exist
    await expect(assertCanAddSeatsBulk(['ghost'], { db: prisma })).resolves.toBeUndefined()
    expect(featureFindMany).not.toHaveBeenCalled()
  })

  it('paid venue (active PLAN_PRO) → unlimited, never throws, no seat counting', async () => {
    venueFindMany.mockResolvedValue([{ id: 'v1', seatCapExempt: false }])
    featureFindMany.mockResolvedValue([{ venueId: 'v1' }]) // has an active paid plan

    await expect(assertCanAddSeatsBulk(['v1'], { db: prisma })).resolves.toBeUndefined()
    expect(svGroupBy).not.toHaveBeenCalled()
  })

  it('hz:6aeee04e:D1 · Pro por CONTRATO con concesión vigente → sin tope, como getVenueSeatCap (Codex r1 #1)', async () => {
    const grantFindMany = (prisma as any).capabilityGrant.findMany as jest.Mock
    venueFindMany.mockResolvedValue([{ id: 'v1', seatCapExempt: false }])
    grantFindMany.mockResolvedValueOnce([{ venueId: 'v1' }])
    svGroupBy.mockResolvedValue([{ venueId: 'v1', _count: { _all: 2 } }]) // 2 de 2 si fuera Gratis

    await expect(assertCanAddSeatsBulk(['v1'], { db: prisma })).resolves.toBeUndefined()
    expect(grantFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ revokedAt: null, contract: { endedAt: null, planTier: { in: ['PRO', 'PREMIUM'] } } }),
      }),
    )
    expect(svGroupBy).not.toHaveBeenCalled()
  })

  it('Free venue under cap (1 active, 0 pending) → allowed', async () => {
    venueFindMany.mockResolvedValue([{ id: 'v1', seatCapExempt: false }])
    svGroupBy.mockResolvedValue([{ venueId: 'v1', _count: { _all: 1 } }])
    await expect(assertCanAddSeatsBulk(['v1'], { db: prisma })).resolves.toBeUndefined()
  })

  it('Free venue at cap (2 active) → throws SEAT_CAP_REACHED', async () => {
    venueFindMany.mockResolvedValue([{ id: 'v1', seatCapExempt: false }])
    svGroupBy.mockResolvedValue([{ venueId: 'v1', _count: { _all: 2 } }])

    await expect(assertCanAddSeatsBulk(['v1'], { db: prisma })).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
    await expect(assertCanAddSeatsBulk(['v1'], { db: prisma })).rejects.toBeInstanceOf(ForbiddenError)
  })

  it('Free venue at cap via pending (1 active + 1 pending) → throws', async () => {
    venueFindMany.mockResolvedValue([{ id: 'v1', seatCapExempt: false }])
    svGroupBy.mockResolvedValue([{ venueId: 'v1', _count: { _all: 1 } }])
    invGroupBy.mockResolvedValue([{ venueId: 'v1', _count: { _all: 1 } }])
    await expect(assertCanAddSeatsBulk(['v1'], { db: prisma })).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
  })

  it('mixed set: one exempt + one Free-at-cap → throws for the Free one', async () => {
    venueFindMany.mockResolvedValue([
      { id: 'exempt', seatCapExempt: true },
      { id: 'free', seatCapExempt: false },
    ])
    svGroupBy.mockResolvedValue([{ venueId: 'free', _count: { _all: 2 } }])
    await expect(assertCanAddSeatsBulk(['exempt', 'free'], { db: prisma })).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
  })

  it('off-by-one: primary Free venue whose only pending row IS the invite being accepted → allowed', async () => {
    venueFindMany.mockResolvedValue([{ id: 'primary', seatCapExempt: false }])
    svGroupBy.mockResolvedValue([{ venueId: 'primary', _count: { _all: 1 } }]) // 1 active (cap-1)
    invGroupBy.mockResolvedValue([{ venueId: 'primary', _count: { _all: 1 } }]) // groupBy counts the invite itself
    invCount.mockResolvedValue(0) // exclusion query: 0 pending once THIS invite is dropped

    await expect(
      assertCanAddSeatsBulk(['primary'], { db: prisma, primaryVenueId: 'primary', excludeInvitationId: 'inv-1' }),
    ).resolves.toBeUndefined()

    // The exclusion override ran for the primary venue, dropping the invite from the pending count.
    expect(invCount).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: 'primary', id: { not: 'inv-1' } }) }),
    )
  })
})
