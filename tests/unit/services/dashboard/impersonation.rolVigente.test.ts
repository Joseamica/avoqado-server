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
import { extendImpersonation, startImpersonation, stopImpersonation } from '@/services/dashboard/impersonation.service'
import { generateAccessToken, generateImpersonationAccessToken } from '@/jwt.service'
import { revokeJti } from '@/utils/tokenRevocation'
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

const sesion = {
  realUserId: 'staff-super',
  realRole: StaffRole.SUPERADMIN,
  venueId: 'venue-1',
  organizationId: 'org-1',
  currentJti: 'jti-1',
  currentTokenExp: Math.floor(Date.now() / 1000) + 600,
  impersonation: {
    mode: 'role' as const,
    impersonatedUserId: null,
    impersonatedRole: StaffRole.WAITER,
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    extensionsUsed: 0,
    reason: 'Revisar un reporte del cliente',
  },
}

describe('extendImpersonation — sólo si quien actúa sigue siendo superadmin', () => {
  const extend = () => extendImpersonation({ ...sesion, effectiveUserId: 'staff-super', effectiveRole: StaffRole.WAITER } as never)

  it('superadmin de verdad: extiende y firma el token nuevo', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    const out = await extend()
    expect(out.accessToken).toBe('token-ver-como')
  })

  it('🔴 ya no lo es: 403 y no vuelve a firmar nada', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
    await expect(extend()).rejects.toMatchObject({ status: 403, code: IMPERSONATION_ERROR_CODES.NOT_SUPERADMIN })
    expect(generateImpersonationAccessToken).not.toHaveBeenCalled()
  })
})

describe('stopImpersonation — no regala un token normal de 24 h con el puesto viejo', () => {
  it('superadmin de verdad: emite su token normal y revoca el de «Ver como»', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true)
    const out = await stopImpersonation(sesion as never)
    expect(out.accessToken).toBe('token-normal')
    expect(revokeJti).toHaveBeenCalledWith('jti-1', expect.any(Number))
  })

  it('🔴 ya no lo es: revoca el token de «Ver como», 403 y NO emite token normal', async () => {
    jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(false)
    await expect(stopImpersonation(sesion as never)).rejects.toMatchObject({ status: 403, code: IMPERSONATION_ERROR_CODES.NOT_SUPERADMIN })
    expect(revokeJti).toHaveBeenCalledWith('jti-1', expect.any(Number))
    expect(generateAccessToken).not.toHaveBeenCalled()
  })
})

describe('hz:4c6cc82a:D1 · «Ver como» conserva la sesión de quien actúa', () => {
  beforeEach(() => jest.mocked(esSuperadminDeLaSesion).mockResolvedValue(true))

  it('al empezar', async () => {
    await startImpersonation({ ...params, sid: 'sesion-1' })
    expect(jest.mocked(generateImpersonationAccessToken).mock.calls[0][5]).toBe('sesion-1')
  })

  it('al extender', async () => {
    await extendImpersonation({ ...sesion, sid: 'sesion-1', effectiveUserId: 'staff-super', effectiveRole: StaffRole.WAITER } as never)
    expect(jest.mocked(generateImpersonationAccessToken).mock.calls[0][5]).toBe('sesion-1')
  })

  it('al salir', async () => {
    await stopImpersonation({ ...sesion, sid: 'sesion-1' } as never)
    expect(jest.mocked(generateAccessToken).mock.calls[0][5]).toEqual({ sid: 'sesion-1' })
  })
})
