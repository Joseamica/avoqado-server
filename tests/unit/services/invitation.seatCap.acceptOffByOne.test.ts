/**
 * Accept-time seat-cap off-by-one guard.
 *
 * Cap usage = active seats + PENDING invitations. At ACCEPT time, the invite being accepted is
 * still PENDING (it's marked ACCEPTED later in the same transaction). If the defense-in-depth
 * accept-time `assertCanAddSeat` counted that pending row, a legitimate accept on a venue at
 * (cap - 1) active would be double-counted (1 pending + the active seat it becomes) and wrongly
 * 403'd. The accept flow must therefore call `assertCanAddSeat(venueId, { excludeInvitationId })`
 * with the id of the invite being accepted, so it's dropped from the pending count.
 *
 * We assert the WIRING here (assertCanAddSeat is called with the right exclusion) — the math of
 * the exclusion itself is covered by seatCap.service.test.ts.
 */
import { InvitationStatus, StaffRole } from '@prisma/client'

jest.mock('../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const INVITATION = {
  id: 'inv-accept-1',
  token: 'accept-token',
  email: 'newuser@test.com',
  role: StaffRole.WAITER,
  status: InvitationStatus.PENDING,
  expiresAt: new Date(Date.now() + 86400000), // tomorrow — not expired
  organizationId: 'org-1',
  venueId: 'venue-1',
  invitedById: 'inviter-1',
  permissions: null,
  organization: { id: 'org-1', name: 'Test Org' },
  venue: { id: 'venue-1', name: 'Test Venue' },
}

const mockTxInvitationUpdateMany = jest.fn()
const mockTxQueryRaw = jest.fn()
const mockTxStaffVenueCreate = jest.fn()

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // Antes de la transacción se busca la contraseña por comprobar (hz:99e19f75:D13): es una persona nueva, no hay.
    invitation: { findFirst: jest.fn().mockResolvedValue({ email: 'newuser@test.com' }) },
    staff: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (cb: any) => {
      const tx = {
        $queryRaw: mockTxQueryRaw,
        invitation: {
          findFirst: jest.fn().mockResolvedValue(INVITATION),
          updateMany: mockTxInvitationUpdateMany,
        },
        staff: {
          findUnique: jest.fn().mockResolvedValue(null), // brand-new user → StaffVenue.create branch
          create: jest.fn().mockResolvedValue({
            id: 'new-staff-1',
            email: 'newuser@test.com',
            firstName: 'New',
            lastName: 'User',
          }),
        },
        staffVenue: {
          findUnique: jest.fn().mockResolvedValue(null),
          findFirst: jest.fn().mockResolvedValue(null),
          findMany: jest.fn().mockResolvedValue([]), // no existing assignment → new seat (cap checked)
          create: mockTxStaffVenueCreate,
        },
        staffOrganization: {
          create: jest.fn().mockResolvedValue({}),
        },
      }
      return cb(tx)
    }),
  },
}))

jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('hashed-password') }))
jest.mock('../../../src/jwt.service', () => ({
  generateAccessToken: jest.fn().mockReturnValue('mock-access-token'),
  generateRefreshToken: jest.fn().mockReturnValue('mock-refresh-token'),
}))
jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
jest.mock('../../../src/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: jest.fn().mockResolvedValue(null),
}))
jest.mock('../../../src/services/staffOrganization.service', () => ({
  createStaffOrganizationMembership: jest.fn().mockResolvedValue(undefined),
  getPrimaryOrganizationId: jest.fn().mockResolvedValue('org-1'),
  getOrganizationIdFromVenue: jest.fn().mockResolvedValue('org-1'),
}))

// Spy on assertCanAddSeatsBulk so we can assert HOW the accept flow calls it (no-op so the accept
// itself proceeds — proves a legit accept is not blocked).
const assertCanAddSeatsBulk = jest.fn().mockResolvedValue(undefined)
const lockSeatCap = jest.fn().mockResolvedValue(undefined)
jest.mock('../../../src/services/access/seatCap.service', () => ({
  assertCanAddSeatsBulk,
  lockSeatCap,
}))

import { acceptInvitation } from '../../../src/services/invitation.service'

describe('acceptInvitation — accept-time seat-cap off-by-one guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockTxInvitationUpdateMany.mockResolvedValue({ count: 1 })
    mockTxQueryRaw.mockResolvedValue([{ id: 'venue-1' }]) // su sucursal, aún de su organización (hz:f5c19a81:D1)
    mockTxStaffVenueCreate.mockResolvedValue({})
  })

  // 🔴 Codex (5th audit): the Free seat-cap enforcement locks pending invitations BEFORE touching StaffVenue; accept wrote
  // StaffVenue first and the invitation last, so the two could deadlock. Accept now locks its invitation first too.
  it('🔴 locks its invitation BEFORE writing any StaffVenue (same lock order as the seat-cap enforcement)', async () => {
    await acceptInvitation('accept-token', { firstName: 'New', lastName: 'User', password: 'Zorro-verde-42' })

    const sql = (mockTxQueryRaw.mock.calls[0][0] as string[]).join('?')
    expect(sql).toContain('"Invitation"')
    expect(sql).toContain('FOR UPDATE')
    expect(mockTxQueryRaw.mock.invocationCallOrder[0]).toBeLessThan(mockTxStaffVenueCreate.mock.invocationCallOrder[0])
  })

  it('hz:f5c19a81:D1: si su sucursal ya no es de la organización que invitó, 410 y no crea ninguna ficha', async () => {
    mockTxQueryRaw.mockResolvedValue([])

    await expect(
      acceptInvitation('accept-token', { firstName: 'New', lastName: 'User', password: 'Zorro-verde-42' }),
    ).rejects.toMatchObject({
      statusCode: 410,
      message: 'Esta invitación ya no es válida. Pide una nueva a quien te invitó.',
    })
    expect(mockTxStaffVenueCreate).not.toHaveBeenCalled()
  })

  // 🔴 Real race (Codex, 28-sep, reproduced): the invite was read PENDING at the start of the transaction but written
  // ACCEPTED by id at the end — a revocation in between (the Free seat cap revokes invitations that no longer fit, and
  // admins revoke by hand) was silently overwritten. The final write must still find it PENDING, or the accept aborts.
  it('🔴 an invitation revoked while it was being accepted is not overwritten: the accept aborts', async () => {
    mockTxInvitationUpdateMany.mockResolvedValueOnce({ count: 0 })

    await expect(acceptInvitation('accept-token', { firstName: 'New', lastName: 'User', password: 'Zorro-verde-42' })).rejects.toThrow(
      'ya no está disponible',
    )
    expect(mockTxInvitationUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'inv-accept-1', status: InvitationStatus.PENDING } }),
    )
  })

  it('🔴 takes the venue seat-cap lock (shared with restoring seats and creating invites) inside the tx, before counting', async () => {
    await acceptInvitation('accept-token', { firstName: 'New', lastName: 'User', password: 'Zorro-verde-42' })
    expect(lockSeatCap).toHaveBeenCalledWith(expect.anything(), ['venue-1'])
    expect(lockSeatCap.mock.invocationCallOrder[0]).toBeLessThan(assertCanAddSeatsBulk.mock.invocationCallOrder[0])
  })

  it('passes excludeInvitationId of the invite being accepted, so its own pending row never blocks the accept', async () => {
    const result = await acceptInvitation('accept-token', {
      firstName: 'New',
      lastName: 'User',
      password: 'Zorro-verde-42',
    })

    // The accept succeeded (a legit accept is NOT wrongly blocked).
    expect(result.user.id).toBe('new-staff-1')

    // The bulk cap check ran for the target venue, with the primary venue EXCLUDING the very invite
    // being accepted from its pending count (off-by-one guard).
    expect(assertCanAddSeatsBulk).toHaveBeenCalledWith(['venue-1'], {
      primaryVenueId: 'venue-1',
      excludeInvitationId: 'inv-accept-1',
      db: lockSeatCap.mock.calls[0][0], // la misma conexión que el candado (hz:fcd47470:D2)
    })
  })
})
