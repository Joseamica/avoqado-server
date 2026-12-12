/**
 * hz:0817eb11:D6 — «Ver como» (leer el panel como otra persona) sólo lo abre quien HOY es superadmin en la base, no quien
 * traía el rol en un token de hasta 24 h.
 */
jest.mock('@/config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('@/jwt.service', () => ({
  generateAccessToken: jest.fn().mockReturnValue('token-normal'),
  generateImpersonationAccessToken: jest.fn().mockReturnValue('token-ver-como'),
}))
jest.mock('@/utils/tokenRevocation', () => ({ revokeJti: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/access/rolVigente', () => ({ esSuperadminDeLaSesion: jest.fn(), esSuperadminReal: jest.fn(), rolVigente: jest.fn() }))

import { StaffRole } from '@prisma/client'
import { startImpersonation } from '@/services/dashboard/impersonation.service'
import { generateImpersonationAccessToken } from '@/jwt.service'
import { esSuperadminDeLaSesion } from '@/services/access/rolVigente'
import { IMPERSONATION_ERROR_CODES } from '@/types/impersonation'

const params = {
  realUserId: 'staff-super',
  realRole: StaffRole.SUPERADMIN,
  venueId: 'venue-1',
  organizationId: 'org-1',
  mode: 'role' as const,
  targetRole: StaffRole.WAITER,
  reason: 'Revisar un reporte del cliente',
}

beforeEach(() => jest.clearAllMocks())

describe('startImpersonation — quién puede «Ver como»', () => {
  it('SUPERADMIN confirmado en la base: emite el token de «Ver como»', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)

    const out = await startImpersonation(params)

    expect(esSuperadminDeLaSesion).toHaveBeenCalledWith({ userId: 'staff-super', role: StaffRole.SUPERADMIN })
    expect(out.accessToken).toBe('token-ver-como')
  })

  it('🔴 el token dice SUPERADMIN y la base ya no (baja o cambio de puesto): 403 y no emite nada', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)

    await expect(startImpersonation(params)).rejects.toMatchObject({ status: 403, code: IMPERSONATION_ERROR_CODES.NOT_SUPERADMIN })
    expect(generateImpersonationAccessToken).not.toHaveBeenCalled()
  })

  it('quien trae otro rol en el token (OWNER) sigue sin poder, sin consultar nada', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)

    await expect(startImpersonation({ ...params, realRole: StaffRole.OWNER })).rejects.toMatchObject({ status: 403 })
    expect(generateImpersonationAccessToken).not.toHaveBeenCalled()
  })
})
