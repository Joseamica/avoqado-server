/**
 * hz:0817eb11:D6 — `/auth/status` revisa el token él mismo (no pasa por `authenticateTokenMiddleware` ni por su guard de
 * «Ver como»). Si quien actúa en «Ver como» ya no es superadmin en la base, NO debe devolver el perfil de la persona
 * suplantada (nombre, sucursales y PINes): contesta «no autenticado» y borra la cookie.
 */
const staffMock = { findUnique: jest.fn() }
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { staff: staffMock } }))
jest.mock('@/utils/passwordChangeGuard', () => ({
  motivoDeSesionInvalidada: jest.fn(async () => null),
  mensajeDeCorte: jest.requireActual('@/utils/passwordChangeGuard').mensajeDeCorte,
}))
jest.mock('@/services/auth/sessionCache', () => ({ isSessionAliveCached: jest.fn(async () => true) }))
jest.mock('@/utils/tokenRevocation', () => ({ isJtiRevoked: jest.fn(async () => false) }))
jest.mock('@/services/access/rolVigente', () => ({
  esSuperadminDeLaSesion: jest.fn(),
  esSuperadminReal: jest.fn(),
  rolVigente: jest.fn(),
  superadminPorConfirmar: jest.requireActual('@/services/access/rolVigente').superadminPorConfirmar,
}))
jest.mock('@/services/access/sesionDeSuperadmin', () => ({ superadminSinSesion: jest.fn(async () => false) }))

import { StaffRole } from '@prisma/client'
import { generateImpersonationAccessToken } from '@/jwt.service'
import { esSuperadminReal } from '@/services/access/rolVigente'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'

function fakeResponse() {
  const res: any = {}
  res.status = jest.fn().mockReturnValue(res)
  res.json = jest.fn().mockReturnValue(res)
  res.clearCookie = jest.fn().mockReturnValue(res)
  res.cookie = jest.fn().mockReturnValue(res)
  return res
}

const tokenVerComo = () =>
  generateImpersonationAccessToken('staff-objetivo', 'org-1', 'venue-1', StaffRole.WAITER, {
    sub: 'staff-super',
    role: StaffRole.SUPERADMIN,
    mode: 'user',
    expiresAt: Math.floor(Date.now() / 1000) + 600,
    extensionsUsed: 0,
  })
const request = (t: string) => ({ cookies: { accessToken: t } }) as never

beforeEach(() => {
  jest.clearAllMocks()
  staffMock.findUnique.mockResolvedValue({ id: 'staff-objetivo', organizations: [], venues: [] })
})

it('🔴 la persona REAL ya no es superadmin: no autenticado, cookie borrada y NO se busca el perfil de la persona suplantada', async () => {
  jest.mocked(esSuperadminReal).mockResolvedValue(false)
  const res = fakeResponse()

  await getAuthStatus(request(tokenVerComo()), res)

  expect(esSuperadminReal).toHaveBeenCalledWith('staff-super')
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ authenticated: false, user: null }))
  expect(res.clearCookie).toHaveBeenCalledWith('accessToken')
  expect(staffMock.findUnique).not.toHaveBeenCalled()
})

it('regresión: superadmin de verdad en «Ver como»: el flujo sigue a buscar a la persona', async () => {
  jest.mocked(esSuperadminReal).mockResolvedValue(true)
  const res = fakeResponse()

  await getAuthStatus(request(tokenVerComo()), res)

  expect(staffMock.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'staff-objetivo', active: true } }))
})
