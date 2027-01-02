import { OrgRole } from '@prisma/client'
import prisma from '../../../src/utils/prismaClient'

// Mock dependencies
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staffOrganization: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      upsert: jest.fn(),
    },
    staffVenue: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    venue: {
      findUnique: jest.fn(),
    },
  },
}))

// Import after mocking
import {
  getPrimaryOrganizationId,
  getOrganizationIdFromVenue,
  hasOrganizationAccess,
  userHasVenueAccess,
  createStaffOrganizationMembership,
  esDuenoDeLaOrganizacion,
} from '../../../src/services/staffOrganization.service'

describe('StaffOrganization Service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  describe('getPrimaryOrganizationId', () => {
    it('should return orgId from primary StaffOrganization', async () => {
      ;(prisma.staffOrganization.findFirst as jest.Mock).mockResolvedValueOnce({ organizationId: 'org-primary' })

      const result = await getPrimaryOrganizationId('staff-1')

      expect(result).toBe('org-primary')
      expect(prisma.staffOrganization.findFirst).toHaveBeenCalledWith({
        where: { staffId: 'staff-1', isPrimary: true, isActive: true },
        select: { organizationId: true },
      })
    })

    it('should fallback to any active membership when no primary exists', async () => {
      ;(prisma.staffOrganization.findFirst as jest.Mock)
        .mockResolvedValueOnce(null) // no primary
        .mockResolvedValueOnce({ organizationId: 'org-any' }) // any active

      const result = await getPrimaryOrganizationId('staff-1')

      expect(result).toBe('org-any')
      expect(prisma.staffOrganization.findFirst).toHaveBeenCalledTimes(2)
    })

    it('should throw if no organization membership exists', async () => {
      ;(prisma.staffOrganization.findFirst as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(null)

      await expect(getPrimaryOrganizationId('nonexistent')).rejects.toThrow('Staff has no organization membership: nonexistent')
    })
  })

  describe('getOrganizationIdFromVenue', () => {
    it('should return organizationId from venue', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({
        organizationId: 'org-from-venue',
      })

      const result = await getOrganizationIdFromVenue('venue-1')

      expect(result).toBe('org-from-venue')
      expect(prisma.venue.findUnique).toHaveBeenCalledWith({
        where: { id: 'venue-1' },
        select: { organizationId: true },
      })
    })

    it('should throw if venue not found', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue(null)

      await expect(getOrganizationIdFromVenue('nonexistent')).rejects.toThrow('Venue not found: nonexistent')
    })
  })

  describe('hasOrganizationAccess', () => {
    it('should return true when active membership exists', async () => {
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue({
        isActive: true,
      })

      const result = await hasOrganizationAccess('staff-1', 'org-1')

      expect(result).toBe(true)
    })

    it('should return false when membership is inactive', async () => {
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue({
        isActive: false,
      })

      const result = await hasOrganizationAccess('staff-1', 'org-1')

      expect(result).toBe(false)
    })

    it('should return false when no membership exists', async () => {
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)

      const result = await hasOrganizationAccess('staff-1', 'org-1')

      expect(result).toBe(false)
    })
  })

  describe('createStaffOrganizationMembership', () => {
    it('should upsert a StaffOrganization record', async () => {
      ;(prisma.staffOrganization.upsert as jest.Mock).mockResolvedValue({})

      await createStaffOrganizationMembership({
        staffId: 'staff-1',
        organizationId: 'org-1',
        role: OrgRole.OWNER,
        isPrimary: true,
        joinedById: 'inviter-1',
      })

      expect(prisma.staffOrganization.upsert).toHaveBeenCalledWith({
        where: {
          staffId_organizationId: {
            staffId: 'staff-1',
            organizationId: 'org-1',
          },
        },
        update: {
          isActive: true,
          role: OrgRole.OWNER,
          isPrimary: true,
          leftAt: null,
        },
        create: {
          staffId: 'staff-1',
          organizationId: 'org-1',
          role: OrgRole.OWNER,
          isPrimary: true,
          isActive: true,
          joinedById: 'inviter-1',
        },
      })
    })

    // 🔴 Codex (4th audit): the accept flow calls this inside its transaction; with the global client the membership
    // (even OWNER) survived an aborted accept. It must write through the client it is given.
    it('🔴 writes through the client it receives, so it rolls back with the caller transaction', async () => {
      const tx = { staffOrganization: { upsert: jest.fn().mockResolvedValue({}) } }
      ;(prisma.staffOrganization.upsert as jest.Mock).mockClear()

      await createStaffOrganizationMembership(
        { staffId: 'staff-1', organizationId: 'org-1', role: OrgRole.MEMBER, isPrimary: false },
        tx as never,
      )

      expect(tx.staffOrganization.upsert).toHaveBeenCalledTimes(1)
      expect(prisma.staffOrganization.upsert).not.toHaveBeenCalled()
    })

    it('should handle missing joinedById', async () => {
      ;(prisma.staffOrganization.upsert as jest.Mock).mockResolvedValue({})

      await createStaffOrganizationMembership({
        staffId: 'staff-1',
        organizationId: 'org-1',
        role: OrgRole.MEMBER,
        isPrimary: false,
      })

      expect(prisma.staffOrganization.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            joinedById: undefined,
          }),
        }),
      )
    })
  })

  it('esDuenoDeLaOrganizacion: sólo su membresía OWNER vigente, de una persona activa; ninguna ficha cuenta (hz:0817eb11:D2)', async () => {
    ;(prisma.staffOrganization.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'so-1' }).mockResolvedValueOnce(null)
    expect(await esDuenoDeLaOrganizacion('staff-1', 'org-1')).toBe(true)
    expect(await esDuenoDeLaOrganizacion('staff-1', 'org-2')).toBe(false)
    expect(prisma.staffOrganization.findFirst).toHaveBeenCalledWith({
      where: { staffId: 'staff-1', organizationId: 'org-1', role: 'OWNER', isActive: true, leftAt: null, staff: { active: true } },
      select: { id: true },
    })
    expect(prisma.staffVenue.findFirst).not.toHaveBeenCalled()
  })

  describe('userHasVenueAccess', () => {
    it('grants access on a direct active StaffVenue membership', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'sv-1' })

      const result = await userHasVenueAccess('staff-1', 'venue-1')

      expect(result).toBe(true)
      expect(prisma.staffVenue.findFirst).toHaveBeenCalledWith({
        where: { staffId: 'staff-1', venueId: 'venue-1', active: true },
        select: { id: true },
      })
      // Short-circuits — no need to look at roles/org.
      expect(prisma.staffVenue.findMany).not.toHaveBeenCalled()
    })

    it('grants SUPERADMIN access to any venue (no direct membership)', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'SUPERADMIN' }])

      const result = await userHasVenueAccess('staff-1', 'venue-other')

      expect(result).toBe(true)
      // SUPERADMIN short-circuits before the org lookup.
      expect(prisma.venue.findUnique).not.toHaveBeenCalled()
    })

    it('la dueña del negocio entra a todas sus sucursales, tenga la ficha que tenga', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'MANAGER' }])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ organizationId: 'org-1' })
      ;(prisma.staffOrganization.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'so-1' })

      const result = await userHasVenueAccess('staff-1', 'venue-other')

      expect(result).toBe(true)
      expect(prisma.venue.findUnique).toHaveBeenCalledWith({
        where: { id: 'venue-other' },
        select: { organizationId: true },
      })
    })

    it('una ficha OWNER en otra sucursal no abre ésta (hz:0817eb11:D2)', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'OWNER' }])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ organizationId: 'org-1' })
      ;(prisma.staffOrganization.findFirst as jest.Mock).mockResolvedValueOnce(null)

      const result = await userHasVenueAccess('staff-1', 'venue-foreign')

      expect(result).toBe(false)
    })

    it('denies a non-owner, non-superadmin staff without direct membership', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'ADMIN' }, { role: 'MANAGER' }])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ organizationId: 'org-1' })
      ;(prisma.staffOrganization.findFirst as jest.Mock).mockResolvedValueOnce(null)

      expect(await userHasVenueAccess('staff-1', 'venue-foreign')).toBe(false)
    })
  })
})
