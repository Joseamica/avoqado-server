import jwt from 'jsonwebtoken'
import { ACCESS_TOKEN_SECRET } from '@/config/env'
// La revocación (sesión cerrada, corte, JTI) la decide el middleware real; aquí se simula su veredicto.
let mockSesionViva = true
jest.mock('@/middlewares/autenticacionOpcional.middleware', () => ({
  autenticacionOpcional: async (req: any, _res: unknown, next: () => void) => {
    // El contexto se arma como el middleware real (origen, terminal, sucursal), para que la prueba vea lo mismo que producción.
    if (mockSesionViva)
      req.authContext = require('@/security').buildAuthContextFromPayload(require('jsonwebtoken').decode(req.cookies.accessToken))
    next()
  },
}))

import { staffIdFromDashboardSession, sesionDelDashboard } from '../../../src/mcp/oauth/session'

beforeEach(() => {
  mockSesionViva = true
})

const sign = (payload: object, opts?: jwt.SignOptions) => jwt.sign(payload, ACCESS_TOKEN_SECRET, { algorithm: 'HS256', ...opts })

describe('staffIdFromDashboardSession', () => {
  it('returns the staffId (sub) from a valid dashboard session cookie', async () => {
    const token = sign({ sub: 'staff-1', orgId: 'o1', venueId: 'v1', role: 'OWNER' })
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBe('staff-1')
  })

  it('returns null when there is no cookie', async () => {
    expect(await staffIdFromDashboardSession({})).toBeNull()
    expect(await staffIdFromDashboardSession({ cookies: {} })).toBeNull()
  })

  it('returns null for an impersonation session (act claim) — never SSO as the impersonated user', async () => {
    const token = sign({ sub: 'victim', act: { sub: 'admin' }, role: 'OWNER' })
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBeNull()
  })

  it('returns null for a token signed with the wrong secret (tampered)', async () => {
    const token = jwt.sign({ sub: 'staff-1' }, 'a-totally-different-secret-1234567890', { algorithm: 'HS256' })
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBeNull()
  })

  it('returns null for an expired token', async () => {
    const token = sign({ sub: 'staff-1' }, { expiresIn: '-1s' })
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBeNull()
  })

  it('returns null for a malformed token', async () => {
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: 'not.a.jwt' } })).toBeNull()
  })

  it('🔴 una sesión CERRADA (o cortada por cambio de contraseña) ya no conecta el MCP aunque el token no haya vencido', async () => {
    mockSesionViva = false
    const token = sign({ sub: 'staff-1', orgId: 'o1', venueId: 'v1', role: 'OWNER' })
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBeNull()
  })
})

describe('Codex ronda 9 — la sesión entrega la hora en que se emitió', () => {
  it('🔴 la conexión de un clic hereda la hora de la sesión del dashboard, no la de hoy', async () => {
    const iat = Math.floor(Date.now() / 1000) - 3600
    const token = sign({ sub: 'staff-1', orgId: 'o1', venueId: 'v1', role: 'OWNER', iat })
    expect(await sesionDelDashboard({ cookies: { accessToken: token } })).toEqual({
      staffId: 'staff-1',
      verificadoEn: new Date(iat * 1000),
    })
  })

  it('una sesión cerrada no entrega nada', async () => {
    mockSesionViva = false
    const token = sign({ sub: 'staff-1', orgId: 'o1', venueId: 'v1', role: 'OWNER' })
    expect(await sesionDelDashboard({ cookies: { accessToken: token } })).toBeNull()
  })
})

describe('hz:d37ead4e:D2 — sólo una sesión del PANEL conecta el asistente con un clic', () => {
  const base = { sub: 'staff-1', orgId: 'o1', venueId: 'v1', role: 'OWNER' }

  it.each([
    ['abierta con PIN o correo en el POS (origen POS)', { ...base, origen: 'POS' }],
    ['de la terminal (serial firmado)', { ...base, terminalSerialNumber: 'AVQD-0000000001' }],
    ['de la ayuda por WhatsApp (support-personal)', { ...base, orgId: 'support-personal', venueId: 'support-personal', role: 'VIEWER' }],
    ['«Ver como» (act)', { ...base, act: { sub: 'admin-1', role: 'SUPERADMIN' } }],
  ])('🔴 una sesión %s no conecta: cae al inicio de sesión', async (_caso, payload) => {
    const token = sign(payload)
    expect(await sesionDelDashboard({ cookies: { accessToken: token } })).toBeNull()
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBeNull()
  })

  it('la sesión normal del panel sigue conectando', async () => {
    const token = sign(base)
    expect(await staffIdFromDashboardSession({ cookies: { accessToken: token } })).toBe('staff-1')
  })
})
