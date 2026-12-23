/**
 * hz:6ee38407:D1: la autenticación deja en el contexto de la petición el aparato del POS que la manda (`X-Device-ID`), y SÓLO
 * para un token del POS sin serial de TPV (Codex r2 #1): una llegada de cita desde ANDROID por una ruta del panel sí; un pago desde
 * el panel web y un registro desde la TPV, no. Mismo patrón de mocks que `authenticateToken.session.test.ts`.
 */
import { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { buildAuthContextFromPayload } from '@/security'
import { isJtiRevoked } from '@/utils/tokenRevocation'
import { getContext, runWithContext } from '@/observability/executionContext'

jest.mock('jsonwebtoken', () => {
  class TokenExpiredError extends Error {}
  class JsonWebTokenError extends Error {}
  const mod = { verify: jest.fn(), decode: jest.fn(), TokenExpiredError, JsonWebTokenError }
  return { __esModule: true, default: mod, ...mod }
})
jest.mock('@/security', () => ({ buildAuthContextFromPayload: jest.fn() }))
jest.mock('@/utils/tokenRevocation', () => ({ isJtiRevoked: jest.fn() }))
jest.mock('@/services/auth/sessionCache', () => ({ isSessionAliveCached: jest.fn() }))
jest.mock('@/services/liveDemo.service', () => ({ updateLiveDemoActivity: jest.fn().mockResolvedValue(undefined) }))

async function aparatoTrasAutenticar(auth: Record<string, unknown>, headers: Record<string, string>): Promise<string | undefined> {
  ;(jwt.verify as jest.Mock).mockReturnValue({ sub: 'st1', venueId: 'v1', role: 'CASHIER', v: 1 })
  ;(buildAuthContextFromPayload as jest.Mock).mockReturnValue({ userId: 'st1', venueId: 'v1', isImpersonating: false, ...auth })
  ;(isJtiRevoked as jest.Mock).mockResolvedValue(false)
  const req = { cookies: {}, headers: { authorization: 'Bearer valid.jwt.token', ...headers } } as unknown as Request
  const res = { status: jest.fn(), json: jest.fn(), clearCookie: jest.fn() } as unknown as Response
  const next = jest.fn() as NextFunction
  return runWithContext({ correlationId: 'c1', source: 'http', entrypoint: 'POST /prueba' }, async () => {
    await authenticateTokenMiddleware(req, res, next)
    expect(next).toHaveBeenCalledWith()
    return getContext()?.aparatoDelPos
  })
}

describe('authenticateToken · aparato del POS en el contexto', () => {
  beforeEach(() => jest.clearAllMocks())

  it('un token del POS con X-Device-ID deja su aparato (también por una ruta del panel, como la llegada de una cita)', async () => {
    expect(await aparatoTrasAutenticar({ origen: 'POS' }, { 'x-device-id': 'pos-uid-1' })).toBe('pos-uid-1')
  })

  it('el panel web no deja aparato aunque llegue el encabezado', async () => {
    expect(await aparatoTrasAutenticar({}, { 'x-device-id': 'pos-uid-1' })).toBeUndefined()
  })

  it('un token con serial de TPV no deja aparato', async () => {
    expect(await aparatoTrasAutenticar({ origen: 'POS', terminalSerialNumber: 'AVQD-123' }, { 'x-device-id': 'tpv-uid' })).toBeUndefined()
  })

  // Codex código r1 #3: al cambiar de sucursal, la TPV recibe un token con `pos: true` y SIN serial (auth.service.ts, cambio de
  // sucursal). Lo que la deja fuera es que la TPV no manda `X-Device-ID` (avoqado-tpv no lo pone en ninguna petición). Si algún día
  // lo mandara, se anotaría su propio aparato, que sigue siendo el que creó la venta.
  it('la TPV tras cambiar de sucursal (pos sin serial) no manda X-Device-ID: no deja aparato', async () => {
    expect(await aparatoTrasAutenticar({ origen: 'POS' }, {})).toBeUndefined()
  })

  it('se lee igual que el alta del aparato: sin espacios y a lo más 64 caracteres; vacío no cuenta', async () => {
    const largo = 'a'.repeat(70)
    expect(await aparatoTrasAutenticar({ origen: 'POS' }, { 'x-device-id': `  ${largo}  ` })).toBe('a'.repeat(64))
    expect(await aparatoTrasAutenticar({ origen: 'POS' }, { 'x-device-id': '   ' })).toBeUndefined()
    expect(await aparatoTrasAutenticar({ origen: 'POS' }, {})).toBeUndefined()
  })
})
