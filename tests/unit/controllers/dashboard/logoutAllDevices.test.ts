/**
 * "Cerrar sesión en todos mis dispositivos", hung off the sign-out itself.
 *
 * Square does it here and not as a separate setting: signing out offers "this
 * session" or "all sessions", and "all" reaches the Dashboard, the POS and the
 * KDS alike. Same shape here — one flag on the logout the client already calls.
 *
 * 🔴 The identity MUST come from the token's SIGNATURE, never `jwt.decode`.
 * This route deliberately carries no auth middleware (you have to be able to
 * sign out with an expired token), so a decoded-not-verified `sub` would let
 * anyone post a forged cookie and kill every session of any staff id they can
 * guess — a one-request lockout of the owner.
 */
import { StaffRole } from '@prisma/client'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/utils/passwordChangeGuard', () => ({
  revokeAllSessions: jest.fn().mockResolvedValue(new Date()),
  // 🔴 Sin esta línea el mock devuelve `undefined` para el export nuevo y el controlador truena
  // con un TypeError que el catch se traga: la prueba falla diciendo «allDevices: false», que no
  // menciona por ningún lado lo que en realidad faltaba. Es la trampa del mock con lista fija.
  cerrarSesionesDeStaff: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, default: { disconnectBySession: jest.fn() } }))

import jwt from 'jsonwebtoken'
import prisma from '@/utils/prismaClient'
import { generateAccessToken } from '@/jwt.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { revokeAllSessions } from '@/utils/passwordChangeGuard'
import { dashboardLogoutController } from '@/controllers/dashboard/auth.dashboard.controller'

const mockedRevoke = revokeAllSessions as jest.Mock
const mockedLogAction = logAction as jest.Mock

function fakeResponse() {
  const response: Record<string, unknown> = {}
  response.clearCookie = jest.fn().mockReturnValue(response)
  response.status = jest.fn().mockReturnValue(response)
  response.json = jest.fn().mockReturnValue(response)
  return response as never
}

function request(body: Record<string, unknown>, token?: string) {
  return {
    body,
    cookies: token ? { accessToken: token } : {},
    headers: {},
    ip: '127.0.0.1',
    get: () => 'Jest',
  } as never
}

const validToken = () => generateAccessToken('staff-1', 'org-1', 'venue-1', StaffRole.OWNER)

beforeEach(() => jest.clearAllMocks())

describe('logout with allDevices', () => {
  it('🔴 revokes every session of the signed-in staff', async () => {
    const res = fakeResponse()

    await dashboardLogoutController(request({ allDevices: true }, validToken()), res)

    expect(mockedRevoke).toHaveBeenCalledWith('staff-1')
    expect((res as any).json).toHaveBeenCalledWith(expect.objectContaining({ allDevices: true }))
  })

  it('audits it — revoking access is exactly what an owner audits later', async () => {
    await dashboardLogoutController(request({ allDevices: true }, validToken()), fakeResponse())

    expect(mockedLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'STAFF_SESSIONS_REVOKED', staffId: 'staff-1', entityId: 'staff-1' }),
    )
  })

  it('🔴 ignores a token that does not verify — otherwise a forged cookie locks anyone out', async () => {
    const forged = jwt.sign({ sub: 'the-owner', orgId: 'o', venueId: 'v', role: StaffRole.OWNER }, 'not-the-real-secret', {
      algorithm: 'HS256',
      expiresIn: '1h',
    })
    const res = fakeResponse()

    await dashboardLogoutController(request({ allDevices: true }, forged), res)

    expect(mockedRevoke).not.toHaveBeenCalled()
    expect((res as any).json).toHaveBeenCalledWith(expect.objectContaining({ allDevices: false }))
  })

  it('🔴 never claims it closed everything when the write failed', async () => {
    mockedRevoke.mockRejectedValueOnce(new Error('db down'))
    const res = fakeResponse()

    await dashboardLogoutController(request({ allDevices: true }, validToken()), res)

    // The local sign-out still succeeds — a failure here can never trap someone
    // inside the app — but the answer must not lie about the other devices.
    expect((res as any).status).toHaveBeenCalledWith(200)
    expect((res as any).json).toHaveBeenCalledWith(expect.objectContaining({ allDevices: false }))
  })

  // REGRESSION — the ordinary sign-out is untouched.
  it('does not revoke anything on a plain logout', async () => {
    await dashboardLogoutController(request({}, validToken()), fakeResponse())

    expect(mockedRevoke).not.toHaveBeenCalled()
    expect(mockedLogAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'STAFF_LOGOUT' }))
  })

  it('still signs out when there is no token at all', async () => {
    const res = fakeResponse()

    await dashboardLogoutController(request({ allDevices: true }), res)

    expect(mockedRevoke).not.toHaveBeenCalled()
    expect((res as any).status).toHaveBeenCalledWith(200)
  })
})

// hz:4e87da3e:D11. El caso: alguien se quedó con la llave del panel del DUEÑO; el DUEÑO ya la cerró (revocada) pero la llave
// todavía no vence → ⚠️ con ella se mandaba «Cerrar sesión en todos lados» y el SERVIDOR sacaba al DUEÑO de todos sus aparatos.
describe('hz:4e87da3e:D11 · «en todos lados» sólo con una sesión que seguía viva', () => {
  const tokenConSesion = () => generateAccessToken('staff-1', 'org-1', 'venue-1', StaffRole.OWNER, undefined, { sid: 'ses-1' })

  it('🔴 la sesión de la llave ya estaba cerrada: no se cierra nada más y la respuesta lo dice', async () => {
    ;(prisma.session.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 })
    const res = fakeResponse()

    await dashboardLogoutController(request({ allDevices: true }, tokenConSesion()), res)

    expect(mockedRevoke).not.toHaveBeenCalled()
    expect((res as any).json).toHaveBeenCalledWith(expect.objectContaining({ allDevices: false }))
  })

  it('la sesión seguía viva: sale de todos lados como siempre', async () => {
    ;(prisma.session.updateMany as jest.Mock).mockResolvedValueOnce({ count: 1 })
    const res = fakeResponse()

    await dashboardLogoutController(request({ allDevices: true }, tokenConSesion()), res)

    expect(mockedRevoke).toHaveBeenCalledWith('staff-1')
    expect((res as any).json).toHaveBeenCalledWith(expect.objectContaining({ allDevices: true }))
  })
})
