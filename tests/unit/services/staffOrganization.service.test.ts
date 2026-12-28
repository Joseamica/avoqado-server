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

  describe('esDuenoDeLaOrganizacion', () => {
    const SE_FUE = new Date('2026-12-01T12:00:00Z')
    // Quien se queda en la primera lectura deja la segunda preparada: sin esto le tocaría a la prueba siguiente.
    afterEach(() => (prisma.staffVenue.findFirst as jest.Mock).mockReset())
    it.each([
      ['dueño de la organización', { isActive: true, role: 'OWNER', leftAt: null }, false, true],
      ['cuenta vieja: miembro y dueño de una sucursal suya', { isActive: true, role: 'MEMBER', leftAt: null }, true, true],
      ['miembro sin sucursal propia', { isActive: true, role: 'MEMBER', leftAt: null }, false, false],
      ['🔴 dueño que ya se fue, con la membresía todavía activa', { isActive: true, role: 'OWNER', leftAt: SE_FUE }, true, false],
      ['🔴 cuenta vieja que ya se fue', { isActive: true, role: 'MEMBER', leftAt: SE_FUE }, true, false],
      ['membresía apagada', { isActive: false, role: 'OWNER', leftAt: null }, true, false],
      ['sin membresía', null, true, false],
    ])('%s', async (_caso, membresia, tieneSucursalPropia, esperado) => {
      // Como la base: sólo vienen los campos que se piden.
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockImplementationOnce(
        async ({ select }: { select: Record<string, boolean> }) =>
          membresia && Object.fromEntries(Object.entries(membresia).filter(([campo]) => select[campo])),
      )
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(tieneSucursalPropia ? { id: 'sv-1' } : null)
      expect(await esDuenoDeLaOrganizacion('staff-1', 'org-1')).toBe(esperado)
    })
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

    it('grants OWNER access to a venue of an org they belong to', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'OWNER' }])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ organizationId: 'org-1' })
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValueOnce({ isActive: true })

      const result = await userHasVenueAccess('staff-1', 'venue-other')

      expect(result).toBe(true)
      expect(prisma.venue.findUnique).toHaveBeenCalledWith({
        where: { id: 'venue-other' },
        select: { organizationId: true },
      })
    })

    it('denies OWNER access to a venue of an org they do NOT belong to', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'OWNER' }])
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValueOnce({ organizationId: 'org-foreign' })
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValueOnce(null)

      const result = await userHasVenueAccess('staff-1', 'venue-foreign')

      expect(result).toBe(false)
    })

    it('denies a non-owner, non-superadmin staff without direct membership', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce(null)
      ;(prisma.staffVenue.findMany as jest.Mock).mockResolvedValueOnce([{ role: 'ADMIN' }, { role: 'MANAGER' }])

      const result = await userHasVenueAccess('staff-1', 'venue-foreign')

      expect(result).toBe(false)
      // ADMIN/MANAGER are not OWNER/SUPERADMIN → no org-level fallback.
      expect(prisma.venue.findUnique).not.toHaveBeenCalled()
    })
  })
})
