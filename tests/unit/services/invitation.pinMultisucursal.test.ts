/**
 * Reinvitar a una persona que ya tiene asignaciones NO borra ni revive PINs:
 * - activa: conserva su PIN (principal sin PIN nuevo, o secundaria)
 * - dada de baja: se queda sin PIN (un PIN viejo no revive)
 * - baja por tope de plazas (deactivatedBySeatCap): conserva su PIN a propósito
 * - el PIN repetido ignora la fila de la propia persona y cuenta activas e inactivas de OTRAS
 */

import { InvitationStatus, StaffRole } from '@prisma/client'

jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const mockStaffVenueUpdate = jest.fn().mockResolvedValue({})
const mockStaffVenueFindFirst = jest.fn()
const mockStaffVenueFindMany = jest.fn()
const mockVenueFindMany = jest.fn()
let mockInvitationPermissions: any = null

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(async (cb: any) =>
      cb({
        $queryRaw: jest.fn().mockResolvedValue([]),
        invitation: {
          findFirst: jest.fn().mockImplementation(async () => ({
            id: 'inv-1',
            token: 'tok',
            email: 'ana@test.com',
            role: StaffRole.WAITER,
            status: InvitationStatus.PENDING,
            expiresAt: new Date(Date.now() + 86400000),
            organizationId: 'org-1',
            venueId: 'venue-1',
            invitedById: 'inviter-1',
            permissions: mockInvitationPermissions,
            organization: { id: 'org-1', name: 'Org' },
            venue: { id: 'venue-1', name: 'Sucursal' },
          })),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        staff: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'staff-1',
            email: 'ana@test.com',
            password: 'hash',
            firstName: 'Ana',
            lastName: 'López',
            venues: [],
            organizations: [{ organizationId: 'org-1' }],
          }),
          update: jest.fn().mockResolvedValue({ id: 'staff-1', email: 'ana@test.com', firstName: 'Ana', lastName: 'López' }),
        },
        venue: { findMany: mockVenueFindMany },
        staffVenue: {
          findFirst: mockStaffVenueFindFirst,
          findMany: mockStaffVenueFindMany,
          update: mockStaffVenueUpdate,
          create: jest.fn().mockResolvedValue({}),
        },
        staffOrganization: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
      }),
    ),
  },
}))

jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('h'), compare: jest.fn().mockResolvedValue(true) }))
jest.mock('../../../src/jwt.service', () => ({
  generateAccessToken: jest.fn().mockReturnValue('a'),
  generateRefreshToken: jest.fn().mockReturnValue('r'),
}))
jest.mock('../../../src/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
jest.mock('../../../src/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: jest.fn().mockResolvedValue(null),
}))
jest.mock('../../../src/services/staffOrganization.service', () => ({
  createStaffOrganizationMembership: jest.fn().mockResolvedValue(undefined),
  getPrimaryOrganizationId: jest.fn().mockResolvedValue('org-1'),
  getOrganizationIdFromVenue: jest.fn().mockResolvedValue('org-1'),
}))
jest.mock('../../../src/services/access/seatCap.service', () => ({
  assertCanAddSeatsBulk: jest.fn().mockResolvedValue(undefined),
  lockSeatCap: jest.fn().mockResolvedValue(undefined),
}))

import { acceptInvitation } from '../../../src/services/invitation.service'

const fila = (venueId: string, extra: Record<string, any> = {}) => ({
  id: `sv-${venueId}`,
  staffId: 'staff-1',
  venueId,
  role: StaffRole.WAITER,
  active: true,
  pin: null,
  deactivatedBySeatCap: false,
  ...extra,
})

const aceptar = (pin?: string) => acceptInvitation('tok', { password: 'Zorro-verde-42', ...(pin ? { pin } : {}) })
const pinEscrito = (venueId: string) =>
  mockStaffVenueUpdate.mock.calls.find(c => c[0].where.id === `sv-${venueId}`)?.[0].data.pin

describe('Invitación: PINs de asignaciones existentes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockInvitationPermissions = null
    mockStaffVenueFindFirst.mockResolvedValue(null)
    mockStaffVenueFindMany.mockResolvedValue([])
  })

  it('(a) principal activa con PIN y aceptación sin PIN: conserva el suyo', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar()
    expect(pinEscrito('venue-1')).toBe('4821')
  })

  it('(b) principal activa que reescribe su mismo PIN: sin conflicto, conserva 4821', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar('4821')
    expect(mockStaffVenueFindFirst.mock.calls[0][0].where).toMatchObject({ staffId: { not: 'staff-1' } })
    expect(mockStaffVenueFindFirst.mock.calls[0][0].where).not.toHaveProperty('active')
    expect(pinEscrito('venue-1')).toBe('4821')
  })

  it('(c) secundaria activa con PIN: lo conserva al reinvitar a todas', async () => {
    mockInvitationPermissions = { inviteToAllVenues: true }
    mockVenueFindMany.mockResolvedValue([{ id: 'venue-1' }, { id: 'venue-2' }])
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1'), fila('venue-2', { pin: '5555' })])
    await aceptar()
    expect(pinEscrito('venue-2')).toBe('5555')
  })

  it('(d) secundaria dada de baja con PIN viejo que se reactiva: queda sin PIN', async () => {
    mockInvitationPermissions = { inviteToAllVenues: true }
    mockVenueFindMany.mockResolvedValue([{ id: 'venue-1' }, { id: 'venue-2' }])
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1'), fila('venue-2', { active: false, pin: '7777' })])
    await aceptar()
    expect(pinEscrito('venue-2')).toBeNull()
  })

  it('(e) principal con PIN nuevo: se escribe', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar('9090')
    expect(pinEscrito('venue-1')).toBe('9090')
  })

  it('baja por tope de plazas conserva su PIN al reactivarse (a propósito)', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false, deactivatedBySeatCap: true, pin: '4821' })])
    await aceptar()
    expect(pinEscrito('venue-1')).toBe('4821')
  })

  it('principal que fue baja real y no trae PIN nuevo: null', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false, pin: '4821' })])
    await aceptar()
    expect(pinEscrito('venue-1')).toBeNull()
  })

  it('PIN de otra persona (activa o inactiva) en la sucursal: 409', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1')])
    mockStaffVenueFindFirst.mockResolvedValue({ id: 'otra', staffId: 'staff-2', active: false })
    await expect(aceptar('1234')).rejects.toMatchObject({ statusCode: 409 })
  })
})
