/**
 * hz:4f44541a:D1, Codex r3 #2 — Una invitación como SUPERADMIN que quedó pendiente de antes del arreglo (el alta permitía
 * pedirla) no da acceso de plataforma al aceptarse, salvo que quien la mandó SIGA siendo superadmin de verdad.
 */
import { InvitationStatus, StaffRole } from '@prisma/client'

jest.mock('../../../src/services/dashboard/activity-log.service', () => ({
  logAction: jest.fn(),
}))

const INVITATION = {
  id: 'inv-1',
  token: 'test-token',
  email: 'nueva@negocio.mx',
  role: StaffRole.SUPERADMIN,
  status: InvitationStatus.PENDING,
  expiresAt: new Date(Date.now() + 86400000),
  organizationId: 'org-1',
  venueId: 'venue-1',
  invitedById: 'inviter-1',
  permissions: null,
  requirePin: false,
  organization: { id: 'org-1', name: 'Test Org' },
  venue: { id: 'venue-1', name: 'Test Venue' },
}

// null = cuenta nueva; un objeto = alguien que ya existe en la misma organización.
let mockExistingStaff: unknown = null
// ¿Quien mandó la invitación tiene hoy una fila SUPERADMIN activa?
let mockInvitaEsSuperadmin: unknown = null
const mockStaffCreate = jest.fn()
const mockBcryptCompare = jest.fn()

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // Antes de la transacción se busca la contraseña por comprobar (hz:99e19f75:D13): es una persona nueva, no hay.
    invitation: { findFirst: jest.fn().mockResolvedValue({ email: 'newuser@test.com' }) },
    staff: { findUnique: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (cb: (tx: unknown) => unknown) => {
      const tx = {
        // La sucursal de la invitación, retenida y aún de su organización (hz:f5c19a81:D1).
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'venue-1' }]),
        invitation: { findFirst: jest.fn().mockResolvedValue(INVITATION), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        staff: {
          findUnique: jest.fn().mockImplementation(async () => mockExistingStaff),
          create: (...a: unknown[]) => mockStaffCreate(...a),
          update: jest.fn().mockResolvedValue({ id: 'staff-ana', email: 'newuser@test.com', firstName: 'Ana', lastName: 'Ruiz' }),
        },
        staffVenue: {
          findFirst: jest
            .fn()
            .mockImplementation(async (args: any) =>
              args?.where?.role === 'SUPERADMIN' && args?.where?.staffId === 'inviter-1' ? mockInvitaEsSuperadmin : null,
            ),
          findMany: jest.fn().mockResolvedValue([]),
          create: jest.fn().mockResolvedValue({}),
        },
        staffOrganization: { create: jest.fn().mockResolvedValue({}), update: jest.fn().mockResolvedValue({}) },
      }
      return cb(tx)
    }),
  },
}))

jest.mock('bcrypt', () => ({
  hash: jest.fn().mockResolvedValue('hashed-password'),
  compare: (...a: unknown[]) => mockBcryptCompare(...a),
}))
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
jest.mock('../../../src/services/access/seatCap.service', () => ({
  assertCanAddSeatsBulk: jest.fn().mockResolvedValue(undefined),
  lockSeatCap: jest.fn().mockResolvedValue(undefined),
}))

import { acceptInvitation } from '../../../src/services/invitation.service'

beforeEach(() => {
  jest.clearAllMocks()
  mockExistingStaff = null
  mockInvitaEsSuperadmin = null
  mockStaffCreate.mockResolvedValue({ id: 'new-staff-1', email: 'nueva@negocio.mx', firstName: 'Nueva', lastName: 'Persona' })
})

it('🔴 la invitación SUPERADMIN de alguien que no es superadmin no se acepta: 403, sin cuenta nueva', async () => {
  await expect(acceptInvitation('test-token', { firstName: 'Nueva', lastName: 'Persona', password: 'abcdefgh' })).rejects.toMatchObject({
    statusCode: 403,
    message: 'Esta invitación ya no es válida. Pide una nueva a quien te invitó.',
  })
  expect(mockStaffCreate).not.toHaveBeenCalled()
})

it('si quien la mandó sigue siendo superadmin de verdad, sí se acepta', async () => {
  mockInvitaEsSuperadmin = { id: 'sv-inviter' }
  await acceptInvitation('test-token', { firstName: 'Nueva', lastName: 'Persona', password: 'abcdefgh' }).catch(() => undefined)
  expect(mockStaffCreate).toHaveBeenCalled()
})
