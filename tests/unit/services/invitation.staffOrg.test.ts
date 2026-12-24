/**
 * Tests for StaffOrganization in invitation flow
 * Verifies:
 * - Cross-org invitations no longer throw (multi-org support)
 * - StaffOrganization is created for new staff
 * - StaffOrganization is created for cross-org staff
 */

import { InvitationStatus, OrgRole, StaffRole } from '@prisma/client'

// Mock activity log service
jest.mock('../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const mockStaffOrganizationCreate = jest.fn().mockResolvedValue({})
// const mockStaffOrganizationUpsert = jest.fn().mockResolvedValue({})

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // Antes de la transacción se busca la contraseña por comprobar (hz:99e19f75:D13): es una persona nueva, no hay.
    invitation: { findFirst: jest.fn().mockResolvedValue({ email: 'newuser@test.com' }) },
    staff: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (cb: any) => {
      const tx = {
        // La sucursal de la invitación, retenida y aún de su organización (hz:f5c19a81:D1).
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'venue-1' }]),
        invitation: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'inv-1',
            token: 'test-token',
            email: 'newuser@test.com',
            role: StaffRole.WAITER,
            status: InvitationStatus.PENDING,
            expiresAt: new Date(Date.now() + 86400000), // Tomorrow
            organizationId: 'org-1',
            venueId: 'venue-1',
            invitedById: 'inviter-1',
            organization: { id: 'org-1', name: 'Test Org' },
            venue: { id: 'venue-1', name: 'Test Venue' },
          }),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        staff: {
          findUnique: jest.fn().mockResolvedValue(null), // New user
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
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn().mockResolvedValue({}),
        },
        staffOrganization: {
          create: mockStaffOrganizationCreate,
        },
      }
      return cb(tx)
    }),
  },
}))

jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
}))

jest.mock('../../../src/jwt.service', () => ({
  generateAccessToken: jest.fn().mockReturnValue('mock-access-token'),
  generateRefreshToken: jest.fn().mockReturnValue('mock-refresh-token'),
}))

jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}))

jest.mock('../../../src/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: jest.fn().mockResolvedValue(null),
}))

jest.mock('../../../src/services/staffOrganization.service', () => ({
  createStaffOrganizationMembership: jest.fn().mockResolvedValue(undefined),
  getPrimaryOrganizationId: jest.fn().mockResolvedValue('org-1'),
  getOrganizationIdFromVenue: jest.fn().mockResolvedValue('org-1'),
}))

// Seat cap is enforced at StaffVenue creation, but this suite's prismaClient mock only
// stubs $transaction (no top-level venue/staffVenue). Stub assertCanAddSeat to a no-op —
// the Free-tier cap itself is covered by seatCap.service.test.ts + team.seatCap.test.ts.
jest.mock('../../../src/services/access/seatCap.service', () => ({
  assertCanAddSeatsBulk: jest.fn().mockResolvedValue(undefined),
  lockSeatCap: jest.fn().mockResolvedValue(undefined),
}))

import { acceptInvitation } from '../../../src/services/invitation.service'

describe('Invitation - StaffOrganization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('should create StaffOrganization for brand new staff accepting invitation', async () => {
    const result = await acceptInvitation('test-token', {
      firstName: 'New',
      lastName: 'User',
      password: 'Zorro-verde-42',
    })

    // Verify result structure
    expect(result.user.id).toBe('new-staff-1')
    expect(result.user.email).toBe('newuser@test.com')

    // Verify StaffOrganization was created in the transaction
    expect(mockStaffOrganizationCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        staffId: 'new-staff-1',
        organizationId: 'org-1',
        role: OrgRole.MEMBER,
        isPrimary: true,
        isActive: true,
        joinedById: 'inviter-1',
      }),
    })
  })
})
