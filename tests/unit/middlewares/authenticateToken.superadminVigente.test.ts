/**
 * hz:89b928ef:D1 · el SUPERADMIN del token se confirma en la base en cada petición.
 *
 * El token del panel dura 24 h (30 días en la TPV) y congela el puesto al emitirse: a quien le quitan el superadmin
 * seguía entrando con él a todo lo que se fía de `authContext.role`. «Ver como» lo confirma el guard (D6); aquí va el
 * token SUPERADMIN normal. MASTER_ADMIN (entrada de soporte con código, sin fila en la base) queda exento.
 */
import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { buildAuthContextFromPayload } from '@/security'
import { isJtiRevoked } from '@/utils/tokenRevocation'
import { superadminPorConfirmar } from '@/services/access/rolVigente'
import prisma from '@/utils/prismaClient'

jest.mock('jsonwebtoken', () => {
  class TokenExpiredError extends Error {}
  class JsonWebTokenError extends Error {}
  const mod = { verify: jest.fn(), decode: jest.fn(), TokenExpiredError, JsonWebTokenError }
  return { __esModule: true, default: mod, ...mod }
})

jest.mock('@/security', () => ({
  buildAuthContextFromPayload: jest.fn(),
}))

jest.mock('@/utils/tokenRevocation', () => ({
  isJtiRevoked: jest.fn(),
}))

jest.mock('@/services/liveDemo.service', () => ({
  updateLiveDemoActivity: jest.fn().mockResolvedValue(undefined),
}))

const filaSuperadmin = prisma.staffVenue.findFirst as jest.Mock

describe('superadminPorConfirmar', () => {
  it('«Ver como»: confirma a quien actúa (act.sub), no a la persona suplantada', () => {
    expect(superadminPorConfirmar({ sub: 'cajera', role: 'CASHIER', act: { sub: 'sa1' } })).toBe('sa1')
  })
  it('token SUPERADMIN: confirma al dueño del token', () => {
    expect(superadminPorConfirmar({ sub: 'sa1', role: 'SUPERADMIN' })).toBe('sa1')
  })
  it('MASTER_ADMIN (sin fila en la base) queda exento', () => {
    expect(superadminPorConfirmar({ sub: 'MASTER_ADMIN', role: 'SUPERADMIN' })).toBeNull()
  })
  it('cualquier otro puesto no se confirma (cero consultas)', () => {
    expect(superadminPorConfirmar({ sub: 'st1', role: 'OWNER' })).toBeNull()
    expect(superadminPorConfirmar({ sub: 'st1', role: 'ADMIN' })).toBeNull()
  })
})

describe('authenticateTokenMiddleware · SUPERADMIN vigente', () => {
  let mockReq: Partial<Request>
  let mockRes: Partial<Response>
  let mockNext: NextFunction
  let statusMock: jest.Mock
  let jsonMock: jest.Mock
  let clearCookieMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    jsonMock = jest.fn()
    statusMock = jest.fn(() => mockRes as Response)
    clearCookieMock = jest.fn()
    mockRes = { status: statusMock, json: jsonMock, clearCookie: clearCookieMock }
    mockNext = jest.fn()
    mockReq = { cookies: {}, headers: { authorization: 'Bearer valid.jwt.token' }, method: 'GET', path: '/x' } as any
    ;(buildAuthContextFromPayload as jest.Mock).mockReturnValue({ userId: 'sa1', role: 'SUPERADMIN', isImpersonating: false })
    ;(isJtiRevoked as jest.Mock).mockResolvedValue(false)
  })

  // ── NEW FEATURE ──
  it('ya no es superadmin en la base ⇒ 401 SUPERADMIN_REVOKED con la cookie borrada, sin pasar', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
    filaSuperadmin.mockResolvedValue(null)

    await authenticateTokenMiddleware(mockReq as Request, mockRes as Response, mockNext)

    expect(filaSuperadmin).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ staffId: 'sa1', role: 'SUPERADMIN' }) }),
    )
    expect(statusMock).toHaveBeenCalledWith(401)
    expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ error: 'Unauthorized', code: 'SUPERADMIN_REVOKED' }))
    expect(clearCookieMock).toHaveBeenCalledWith('accessToken')
    expect(mockNext).not.toHaveBeenCalled()
    expect((mockReq as any).authContext).toBeUndefined()
  })

  it('la base no contesta ⇒ 503 sin borrar la cookie (la sesión no se cierra por una falla)', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
    filaSuperadmin.mockRejectedValue(new Error('db down'))

    await authenticateTokenMiddleware(mockReq as Request, mockRes as Response, mockNext)

    expect(statusMock).toHaveBeenCalledWith(503)
    expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ error: 'ServiceUnavailable' }))
    expect(clearCookieMock).not.toHaveBeenCalled()
    expect(mockNext).not.toHaveBeenCalled()
  })

  it('sigue siendo superadmin ⇒ pasa', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'sa1', venueId: 'v1', role: 'SUPERADMIN' })
    filaSuperadmin.mockResolvedValue({ id: 'sv1' })

    await authenticateTokenMiddleware(mockReq as Request, mockRes as Response, mockNext)

    expect(mockNext).toHaveBeenCalledWith()
    expect(statusMock).not.toHaveBeenCalled()
  })

  // ── REGRESIÓN ──
  it('MASTER_ADMIN pasa sin consultar la base', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'MASTER_ADMIN', venueId: 'v1', role: 'SUPERADMIN' })

    await authenticateTokenMiddleware(mockReq as Request, mockRes as Response, mockNext)

    expect(filaSuperadmin).not.toHaveBeenCalled()
    expect(mockNext).toHaveBeenCalledWith()
  })

  it('un token de dueño pasa sin consultar la base', async () => {
    ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'st1', venueId: 'v1', role: 'OWNER' })
    ;(buildAuthContextFromPayload as jest.Mock).mockReturnValue({ userId: 'st1', role: 'OWNER', isImpersonating: false })

    await authenticateTokenMiddleware(mockReq as Request, mockRes as Response, mockNext)

    expect(filaSuperadmin).not.toHaveBeenCalled()
    expect(mockNext).toHaveBeenCalledWith()
  })
})
