/**
 * Free-tier seat cap enforcement at the team "direct add" path (TPV-only invite, which
 * creates the StaffVenue immediately) in inviteTeamMember.
 *
 * A Free (non-exempt) venue already at 2 active seats must reject a new TPV-only member
 * with the SEAT_CAP_REACHED 403, and must NOT create the StaffVenue.
 */
import { StaffRole, InvitationStatus } from '@prisma/client'
import { prismaMock } from '../../__helpers__/setup'

jest.mock('../../../src/services/email.service', () => ({
  __esModule: true,
  default: { sendTeamInvitation: jest.fn().mockResolvedValue(true) },
}))
jest.mock('../../../src/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: jest.fn().mockResolvedValue('Mesero'),
}))

import { inviteTeamMember } from '../../../src/services/dashboard/team.dashboard.service'
import { SEAT_CAP_REACHED_CODE } from '../../../src/services/access/seatCap.service'

const VENUE_ID = 'venue-free-1'
const INVITER_ID = 'inviter-1'

const freeVenue = {
  id: VENUE_ID,
  slug: 'free-venue',
  name: 'Free Venue',
  organizationId: 'org-1',
  seatCapExempt: false, // enforced
  organization: { id: 'org-1', name: 'Org' },
}

beforeEach(() => {
  jest.clearAllMocks()
  // El negocio sigue en su organización al guardar (hz:f5c19a81:D1).
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([{ id: 'venue' }])
  prismaMock.venue.findUnique.mockResolvedValue(freeVenue as any)
  prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Boss', lastName: 'Owner' } as any)
  // No PIN conflicts, no existing assignment.
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.findUnique.mockResolvedValue(null)
  prismaMock.invitation.findFirst.mockResolvedValue(null)
  // Seat-cap usage = active seats + pending invitations. Default to 0 pending invites so the
  // existing tests' staffVenue.count value IS the full usage; pending-aware tests override this.
  prismaMock.invitation.count.mockResolvedValue(0)
  prismaMock.invitation.create.mockResolvedValue({
    id: 'inv-1',
    email: 'tpv@free.local',
    role: StaffRole.WAITER,
    status: InvitationStatus.PENDING,
    expiresAt: new Date(),
    createdAt: new Date(),
  } as any)
  prismaMock.staff.create.mockResolvedValue({ id: 'staff-new', email: 'tpv@free.local' } as any)
  prismaMock.staffOrganization.upsert.mockResolvedValue({} as any)
  // No paid base plan → Free.
  prismaMock.venueFeature.findMany.mockResolvedValue([])
})

describe('inviteTeamMember — Free-tier seat cap (TPV-only direct add)', () => {
  it('throws SEAT_CAP_REACHED (403) and does NOT create the StaffVenue when the Free venue is full (2 active seats)', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(2) // at cap

    await expect(
      inviteTeamMember(VENUE_ID, INVITER_ID, {
        firstName: 'New',
        lastName: 'Cajero',
        role: StaffRole.WAITER,
        type: 'tpv-only',
        pin: '4321',
      }),
    ).rejects.toMatchObject({ statusCode: 403, code: SEAT_CAP_REACHED_CODE })

    // Cap reached → no new seat created.
    expect(prismaMock.staffVenue.upsert).not.toHaveBeenCalled()
  })

  it('allows the add when the Free venue is under the cap (1 active seat)', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(1) // under cap
    prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-new' } as any)
    prismaMock.invitation.update.mockResolvedValue({} as any)

    await inviteTeamMember(VENUE_ID, INVITER_ID, {
      firstName: 'New',
      lastName: 'Cajero',
      role: StaffRole.WAITER,
      type: 'tpv-only',
      pin: '4321',
    })

    expect(prismaMock.staffVenue.upsert).toHaveBeenCalledTimes(1)
  })

  it('🔴 a direct add counts and writes the new seat under the venue seat-cap lock (final review #8)', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(1)
    prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-new' } as any)
    prismaMock.invitation.update.mockResolvedValue({} as any)

    await inviteTeamMember(VENUE_ID, INVITER_ID, {
      firstName: 'New',
      lastName: 'Cajero',
      role: StaffRole.WAITER,
      type: 'tpv-only',
      pin: '4321',
    })

    const lock = prismaMock.$queryRaw.mock.calls.findIndex((c: any[]) => c[0].join('?').includes('pg_advisory_xact_lock'))
    expect(prismaMock.$queryRaw.mock.calls[lock].slice(1)).toEqual([[`seat-cap:${VENUE_ID}`]])
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[lock]).toBeLessThan(prismaMock.staffVenue.upsert.mock.invocationCallOrder[0])
  })

  it('🔴 r2 #8: the TPV add counts and INSERTS its reserving invitation under the lock; full → no row is left behind', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(1)
    prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-new' } as any)
    prismaMock.invitation.update.mockResolvedValue({} as any)
    const tpv = { firstName: 'New', lastName: 'Cajero', role: StaffRole.WAITER, type: 'tpv-only', pin: '4321' } as const

    await inviteTeamMember(VENUE_ID, INVITER_ID, tpv)

    const lockAt =
      prismaMock.$queryRaw.mock.invocationCallOrder[
        prismaMock.$queryRaw.mock.calls.findIndex((c: any[]) => c[0].join('?').includes('pg_advisory_xact_lock'))
      ]
    expect(lockAt).toBeLessThan(prismaMock.staffVenue.count.mock.invocationCallOrder[0])
    expect(lockAt).toBeLessThan(prismaMock.invitation.create.mock.invocationCallOrder[0])
    // The later seat check never counts this add's own pending invitation as another seat.
    expect(prismaMock.invitation.count).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: { not: 'inv-1' } }) }),
    )

    // Full venue: refused BEFORE the invitation exists (the restore can never see a stray reservation).
    jest.clearAllMocks()
    prismaMock.staffVenue.count.mockResolvedValue(2)
    await expect(inviteTeamMember(VENUE_ID, INVITER_ID, tpv)).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
    expect(prismaMock.invitation.create).not.toHaveBeenCalled()
  })

  it('does NOT enforce the cap for a grandfathered (exempt) venue even at many seats', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ ...freeVenue, seatCapExempt: true } as any)
    prismaMock.staffVenue.count.mockResolvedValue(99)
    prismaMock.staffVenue.upsert.mockResolvedValue({ id: 'sv-new' } as any)
    prismaMock.invitation.update.mockResolvedValue({} as any)

    await inviteTeamMember(VENUE_ID, INVITER_ID, {
      firstName: 'New',
      lastName: 'Cajero',
      role: StaffRole.WAITER,
      type: 'tpv-only',
      pin: '4321',
    })

    expect(prismaMock.staffVenue.upsert).toHaveBeenCalledTimes(1)
  })
})

describe('inviteTeamMember — Free-tier seat cap enforced at email invite SEND time (GAP 2)', () => {
  beforeEach(() => {
    // staff.findUnique is used twice: (1) inviter lookup by id → must return a record, and
    // (2) invitee lookup by email → null (brand-new invitee, skips the "already a member" branch).
    prismaMock.staff.findUnique.mockImplementation((args: any) =>
      Promise.resolve(args?.where?.id ? ({ firstName: 'Boss', lastName: 'Owner' } as any) : null),
    )
    prismaMock.staffVenue.findUnique.mockResolvedValue(null as any)
    prismaMock.invitation.findFirst.mockResolvedValue(null as any)
    prismaMock.staffOrganization.create.mockResolvedValue({} as any)
  })

  const emailRequest = {
    email: 'newhire@example.com',
    firstName: 'New',
    lastName: 'Hire',
    role: StaffRole.WAITER,
  }

  it('throws SEAT_CAP_REACHED (403) and creates NO Invitation row when the Free venue is full (2 active seats)', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(2) // at cap

    await expect(inviteTeamMember(VENUE_ID, INVITER_ID, emailRequest)).rejects.toMatchObject({
      statusCode: 403,
      code: SEAT_CAP_REACHED_CODE,
    })

    // Blocked at SEND time → no Invitation row and no Staff created.
    expect(prismaMock.invitation.create).not.toHaveBeenCalled()
    expect(prismaMock.staff.create).not.toHaveBeenCalled()
  })

  it('allows the email invite (creates the Invitation row) when the Free venue is under the cap (1 active + 0 pending)', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(1) // under cap
    prismaMock.invitation.count.mockResolvedValue(0) // no pending invites
    prismaMock.staff.create.mockResolvedValue({ id: 'staff-new', email: emailRequest.email } as any)

    await inviteTeamMember(VENUE_ID, INVITER_ID, emailRequest)

    expect(prismaMock.invitation.create).toHaveBeenCalledTimes(1)
  })

  it('🔴 counts and inserts under the venue seat-cap lock shared with restoring seats and accepting (final review #8)', async () => {
    prismaMock.staffVenue.count.mockResolvedValue(1)
    prismaMock.invitation.count.mockResolvedValue(0)
    prismaMock.staff.create.mockResolvedValue({ id: 'staff-new', email: emailRequest.email } as any)

    await inviteTeamMember(VENUE_ID, INVITER_ID, emailRequest)

    const lock = prismaMock.$queryRaw.mock.calls.findIndex((c: any[]) => c[0].join('?').includes('pg_advisory_xact_lock'))
    expect(lock).toBeGreaterThanOrEqual(0)
    expect(prismaMock.$queryRaw.mock.calls[lock].slice(1)).toEqual([[`seat-cap:${VENUE_ID}`]])
    const lockedAt = prismaMock.$queryRaw.mock.invocationCallOrder[lock]
    expect(lockedAt).toBeLessThan(prismaMock.staffVenue.count.mock.invocationCallOrder[0])
    expect(lockedAt).toBeLessThan(prismaMock.invitation.create.mock.invocationCallOrder[0])
  })

  it('THROWS and creates NO Invitation row when the Free venue is full via 1 active + 1 PENDING invite (the founder bug)', async () => {
    // 1 active seat + 1 outstanding invitation = 2 = the Free cap. A 2nd invite must be blocked
    // at SEND time, not deferred to a confusing accept-time 403.
    prismaMock.staffVenue.count.mockResolvedValue(1) // 1 active
    prismaMock.invitation.count.mockResolvedValue(1) // 1 outstanding (pending) invite

    await expect(inviteTeamMember(VENUE_ID, INVITER_ID, emailRequest)).rejects.toMatchObject({
      statusCode: 403,
      code: SEAT_CAP_REACHED_CODE,
    })

    expect(prismaMock.invitation.create).not.toHaveBeenCalled()
    expect(prismaMock.staff.create).not.toHaveBeenCalled()
  })

  it('does NOT block the email invite for a grandfathered (exempt) venue even when over the cap', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ ...freeVenue, seatCapExempt: true } as any)
    prismaMock.staffVenue.count.mockResolvedValue(99)
    prismaMock.staff.create.mockResolvedValue({ id: 'staff-new', email: emailRequest.email } as any)

    await inviteTeamMember(VENUE_ID, INVITER_ID, emailRequest)

    expect(prismaMock.invitation.create).toHaveBeenCalledTimes(1)
  })
})
